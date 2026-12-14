import { parseTOML, type AST } from 'toml-eslint-parser';

export type Value = string | boolean | number | string[];
const simple = /^[A-Za-z0-9_-]+$/;

// Index only paths that the adapter can edit. Never serialize the whole document:
// comments, dates, large integers, arrays of tables and unknown keys stay byte-for-byte.
export class Document {
  readonly fields = new Map<string, AST.TOMLKeyValue>();
  readonly tables = new Map<string, AST.TOMLTable>();
  private readonly firstTable: number;

  constructor(readonly text: string) {
    let ast: AST.TOMLProgram;
    try {
      ast = parseTOML(text);
    } catch {
      throw new Error('Invalid TOML. Check the configuration before editing.');
    }
    this.firstTable = text.length;
    for (const node of ast.body[0].body) {
      if (node.type === 'TOMLKeyValue') this.index([], node);
      else {
        this.firstTable = Math.min(this.firstTable, node.range[0]);
        if (node.kind === 'array' || !node.resolvedKey.every(k => typeof k === 'string' && simple.test(k))) continue;
        const path = node.resolvedKey as string[];
        this.tables.set(path.join('.'), node);
        for (const field of node.body) this.index(path, field);
      }
    }
  }

  private index(parent: string[], field: AST.TOMLKeyValue) {
    const keys = field.key.keys.map(k => k.type === 'TOMLBare' ? k.name : k.value);
    if (keys.every(k => simple.test(k))) this.fields.set([...parent, ...keys].join('.'), field);
  }

  has(path: string): boolean {
    return [...this.fields.keys(), ...this.tables.keys()].some(key => key === path || key.startsWith(path + '.'));
  }

  value(path: string): Value | undefined {
    const v = this.fields.get(path)?.value;
    if (v?.type === 'TOMLValue' && !(v.value instanceof Date)) return v.value;
    if (v?.type === 'TOMLArray') return v.elements.map(e => {
      if (e.type !== 'TOMLValue' || e.kind !== 'string') throw new Error('Expected a string array.');
      return e.value;
    });
    if (v) throw new Error(`Unsupported value for ${path}.`);
  }

  set(path: string, value: Value | undefined): Document {
    const parts = path.split('.');
    if (!parts.every(k => simple.test(k))) throw new Error('Invalid configuration key.');
    const field = this.fields.get(path);
    const literal = JSON.stringify(value)?.replace(/\x7f/g, '\\u007f');
    if (field) {
      if (value !== undefined && JSON.stringify(this.value(path)) === JSON.stringify(value)) return this;
      const [start, end] = value === undefined ? field.range : field.value.range;
      return new Document(this.text.slice(0, start) + (literal ?? '') + this.text.slice(end));
    }
    if (value === undefined) return this;
    const newline = this.text.includes('\r\n') ? '\r\n' : '\n';
    const key = parts.pop()!;
    const parent = parts.join('.');
    const table = this.tables.get(parent);
    let at = this.firstTable;
    let line = `${key} = ${literal}`;
    if (table) {
      const end = this.text.indexOf('\n', table.range[1]);
      at = end < 0 ? this.text.length : end + 1;
    } else if (parent && this.has(parent)) {
      line = `${parent}.${line}`;
    } else if (parent) {
      at = this.text.length;
      line = `[${parent}]${newline}${line}`;
    }
    const before = this.text.slice(0, at);
    const separator = before && !before.endsWith('\n') ? newline : '';
    return new Document(before + separator + line + newline + this.text.slice(at));
  }
}
