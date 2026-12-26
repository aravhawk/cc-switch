# Contributing

Bug reports and pull requests are welcome. Security issues are the exception: follow [SECURITY.md](SECURITY.md) and never open a public issue or pull request for them. Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

You need Node.js 26+ and pnpm (the version is pinned in `package.json`). Use pnpm, not npm or yarn, to manage dependencies.

```bash
git clone https://github.com/aravhawk/cc-switch.git
cd cc-switch
pnpm install
```

## Commands

```bash
pnpm dev          # rebuild on change
pnpm build        # compile src/ to dist/
pnpm typecheck    # tsc --noEmit
pnpm test         # vitest
pnpm check        # typecheck, test and build
pnpm audit        # dependency advisories; CI fails on moderate and above
node dist/index.js --help
```

CI runs typecheck, tests, build and `node test/codex-smoke.mjs` on Linux, macOS and Windows with Node 26, so run `pnpm check` before opening a pull request.

## Trying changes by hand

Never test against your real config. Point cc-switch at a throwaway directory:

```bash
tmp="$(mktemp -d)"
echo '{"env":{}}' > "$tmp/settings.json"
pnpm build
CLAUDE_CONFIG_DIR="$tmp" CC_SWITCH_HOME="$tmp/store" node dist/index.js --create t --template ollama --model qwen3.5
CLAUDE_CONFIG_DIR="$tmp" CC_SWITCH_HOME="$tmp/store" node dist/index.js --list
rm -rf "$tmp"
```

Automated tests do the same through `test/helpers.ts`.

## Guidelines

- [CLAUDE.md](CLAUDE.md) describes the module layout and the invariants to preserve (switch order, locking, file writes, secret handling). Read it before changing profile operations.
- Add or update a test for any behavior you change.
- Keep code and CLI output ASCII, and keep runtime dependencies minimal.
- A provider template must be written from that provider's own Claude Code or Anthropic-compatibility documentation, linked in `docsUrl`, and its ID added to the provider list in the README.
- Keep pull requests focused and fill in the pull request template.

Contributions are licensed under the [MIT License](LICENSE).
