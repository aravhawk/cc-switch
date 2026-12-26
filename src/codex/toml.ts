import { parseTOML, type AST } from 'toml-eslint-parser';

export type Value = string | boolean | number | string[];
const simple = /^[A-Za-z0-9_-]+$/;

// Index only paths that the adapter can edit. Never serialize the whole document:
// comments, dates, large integers, arrays of tables and unknown keys stay byte-for-byte.
export class Document {
  readonly fields = new Map<string, AST.TOMLKeyValue>();
  readonly tables = new Map<string, AST.TOMLTable>();
  readonly arrayTables = new Set<string>();
  private readonly firstTable: number;
  private readonly tokens: AST.TOMLProgram['tokens'];

  constructor(readonly text: string) {
    let ast: AST.TOMLProgram;
    try {
      ast = parseTOML(text);
    } catch {
      throw new Error('Invalid TOML. Check the configuration before editing.');
    }
    this.tokens = ast.tokens;
    this.firstTable = text.length;
    for (const node of ast.body[0].body) {
      if (node.type === 'TOMLKeyValue') this.index([], node);
      else {
        this.firstTable = Math.min(this.firstTable, node.range[0]);
        const keys = node.kind === 'array' ? node.resolvedKey.slice(0, -1) : node.resolvedKey;
        if (!keys.every(k => typeof k === 'string' && simple.test(k))) continue;
        if (node.kind === 'array') {
          this.arrayTables.add(keys.join('.'));
          continue;
        }
        const path = keys as string[];
        this.tables.set(path.join('.'), node);
        for (const field of node.body) this.index(path, field);
      }
    }
  }

  private index(parent: string[], field: AST.TOMLKeyValue) {
    const keys = field.key.keys.map(k => k.type === 'TOMLBare' ? k.name : k.value);
    if (!keys.every(k => simple.test(k))) return;
    const path = [...parent, ...keys];
    this.fields.set(path.join('.'), field);
    if (field.value.type === 'TOMLInlineTable') {
      for (const child of field.value.body) this.index(path, child);
    }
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
      if (value === undefined && field.parent.type === 'TOMLInlineTable') {
        // Remove one adjacent separator, leaving comments and other values intact.
        const next = this.tokens.find(token => token.range[0] >= end);
        const comma = next?.value === ',' ? next : this.tokens.findLast(token => token.range[1] <= start);
        if (comma?.value === ',') {
          const at = comma.range[0] < start ? comma.range[0] : comma.range[0] - (end - start);
          const remaining = this.text.slice(0, start) + this.text.slice(end);
          return new Document(remaining.slice(0, at) + remaining.slice(at + 1));
        }
      }
      return new Document(this.text.slice(0, start) + (literal ?? '') + this.text.slice(end));
    }
    if (value === undefined) return this;
    // Inline tables are closed to later headers. Insert the remaining dotted
    // key inside the nearest inline ancestor, even for a new provider.
    for (let i = parts.length - 1; i > 0; i--) {
      const inline = this.fields.get(parts.slice(0, i).join('.'))?.value;
      if (inline?.type !== 'TOMLInlineTable') continue;
      const at = inline.range[0] + 1;
      const line = `${parts.slice(i).join('.')} = ${literal}`;
      return new Document(this.text.slice(0, at) + line + (inline.body.length ? ',' : '') + this.text.slice(at));
    }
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
