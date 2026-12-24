# Changelog

## Unreleased

**Breaking:** cc-switch now requires Node.js 26 or newer.

## 4.2.0

### Added
- Native Codex accounts with stable homes, independent login, parallel launch, shell integration and a terminal menu.
- Format-preserving native profile edits, Responses providers, models, feature flags and permission presets.
- Selective instructions, preference and MCP sync with local override preservation, diagnostics and reversible account removal.

### Fixed
- Applying or clearing a Claude provider drops the previous gateway's `customHeadersHelper`. Parallel sync follows the profile's helper.

## 4.1.0

### Added
- Parallel profiles: `--run <name> [-- claude args]` starts Claude Code under a profile in its own `CLAUDE_CONFIG_DIR` (`~/.cc-switch/parallel/<name>`), without changing the active profile. Each directory has its own settings, claude.ai login, sessions and projects, so profiles (Bedrock, Enterprise, personal, Z.ai, OpenRouter, ...) can run side by side.
- `--shell-env <name>` (`--shell posix|fish|powershell`), `--sync [name]` (`--force`), `--list-isolated` (`--json`) and `--clean <name>` (`--purge`).
- `CC_SWITCH_CLAUDE_BIN` selects the Claude Code executable for `--run`.

### Fixed
- cc-switch refuses to treat an isolated directory as the main config when `CLAUDE_CONFIG_DIR` points at one without the outer location, instead of overwriting a saved profile.
- A parallel sync that overlapped a global switch could copy the incoming profile's settings, key and managed paths into the outgoing profile's isolated directory. Switches, creates, renames, deletes, profile edits and syncs now share a lock (`~/.cc-switch/switch.lock`), so a sync always sees a finished switch.
- Editing the active profile (`--set-key`, models, `--refresh`) while a switch was in progress could write into the next profile's live settings.
- Settings changed inside a parallel session (permission rules, hooks, ...) were kept by the first `--sync` but dropped by the next one. They now survive every sync until `--sync --force`.
- With a relative `CLAUDE_CONFIG_DIR`, shared links (CLAUDE.md, skills, ...) in an isolated directory pointed nowhere; they now use the absolute path.

## 4.0.0

**Breaking:** requires Node.js 22.12 or newer (Node 20 is end-of-life). `--list` prints a table; use `--list --json` in scripts.

### Added
- 40+ provider templates written from each provider's own Claude Code docs, with regional and plan variants (`--endpoint`). v3 template names still work.
- Guided interactive create and edit: searchable providers, hidden key entry, model choice, review, optional live test.
- Commands `--show`, `--test`, `--set-key`, `--refresh`, `--providers`, plus `--verify`, `--json`, `--model`, `--opus-model`, `--sonnet-model`, `--haiku-model`, `--env`, `--base-url`, `--auth-style`.
- Safer key input: `--api-key-env`, `--api-key-stdin`, `CC_SWITCH_API_KEY`, hidden prompt.
- Full profiles can manage `rules`, `commands`, `output-styles`, `workflows` and `keybindings` (defaults now include `rules` and `commands`).
- Honors `CLAUDE_CONFIG_DIR`; `CC_SWITCH_HOME` relocates cc-switch's data.

### Fixed
- A failed or interrupted switch or create now restores the previous profile; before, a retry could overwrite its saved settings.
- A new profile can no longer take the active profile's name (including the implicit `default`), which overwrote your original settings.
- Creating a profile now moves managed paths like a switch, so edits are not silently discarded later.
- Applying a template no longer removes values you own; the `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` opt-out is never removed.
- Creating a profile now always saves the profile you were using (v3 only did with a template).
- The state file is written atomically (v3 wrote a temp file but never renamed it).

### Security
- Settings, state and profile files are written `0600` (directories `0700`); symlinked settings files are updated in place.
- The connection test never follows redirects, redacts keys, and strips terminal control characters from server text.
- Base URLs are validated; `--env` cannot set the endpoint or credentials; corrupt `state.json` is rejected.

### Tooling
- TypeScript 7, tsup 9, commander 15, @clack/prompts 1.8; vitest and picocolors added. `pnpm audit` is clean (v3 had 2 high and 1 moderate advisories in build tooling).
- 136 tests; CI on Linux, macOS and Windows (Node 22 and 24); weekly audit; Dependabot; npm provenance.

## 3.2.0 and earlier

See the git history.
