# cc-switch

Switch [Claude Code](https://code.claude.com) between providers, and keep separate [Codex CLI accounts](#codex-cli-accounts), from one terminal command.

Keep one profile for your Claude subscription, one for Kimi, one for a local Ollama model and one for work on Bedrock. Move between them without editing `settings.json`, or run several at once, each in its own terminal. It ships templates for [40+ providers](#providers), including model labs, gateways, local servers and cloud platforms.

```bash
cc-switch --create kimi --template kimi    # new profile from a provider template
cc-switch work                             # switch back to "work"
cc-switch --run kimi                       # start Claude Code with "kimi" without switching
```

> Anthropic does not support running Claude Code against non-Claude models. Each template follows the provider's own Claude Code documentation, and that provider is who supports it.

## Install

```bash
npm install -g @aravhawk/cc-switch     # or: pnpm add -g @aravhawk/cc-switch
```

Needs Node.js 26+ and the CLI you want to manage (`claude`, `codex` or both). For Claude Code, run it once so `~/.claude/settings.json` exists. Releases are on [npm](https://www.npmjs.com/package/@aravhawk/cc-switch).

### Agent setup prompt

To set it up from source instead, paste this into Claude Code, Codex, Grok Bot or another coding agent:

```text
Set up cc-switch from source and verify it works.

1. Check that `node --version` is 26 or newer and that `pnpm` is installed. If
   either is missing, tell me before installing anything system-wide.
2. git clone https://github.com/aravhawk/cc-switch.git && cd cc-switch
3. pnpm install --frozen-lockfile
4. pnpm check    (typecheck, tests, build)
5. Smoke test without touching my real config: make a temp directory holding a
   settings.json that contains {"env":{}}, set CLAUDE_CONFIG_DIR to it and
   CC_SWITCH_HOME to a subdirectory of it, then run
     node dist/index.js --create smoke --template ollama --model qwen3.5
     node dist/index.js --list
   Unset both variables and delete the temp directory afterwards.
6. npm link, then check that `cc-switch --version` prints a version.

No environment variables are required. The optional ones are CLAUDE_CONFIG_DIR
(default ~/.claude), CC_SWITCH_HOME (default ~/.cc-switch), CC_SWITCH_API_KEY,
CC_SWITCH_CLAUDE_BIN and NO_COLOR. Don't set any permanently or create a real
profile unless I ask. Never put an API key in a command argument or a repo file.
```

## Quick start

Run `cc-switch` with no arguments for a guided menu: pick a provider, enter your key (hidden), accept or change the models, and optionally test the connection. Or script it:

```bash
cc-switch --create glm   --template zai    --api-key-env ZAI_API_KEY
cc-switch --create local --template ollama --model qwen3.5
cc-switch --create gcp   --template vertex --env ANTHROPIC_VERTEX_PROJECT_ID=my-project

cc-switch --test      # send one tiny request to check endpoint, key and model
cc-switch glm         # switch
cc-switch --list
```

Creating a profile makes it active and saves the profile you were on.

## API keys

Keys are stored in plain text in the profile's `settings.json`, where Claude Code reads them. cc-switch writes its files privately (`0600`), never prints a key (`--show` masks it), and only sends it to the profile's own base URL. Keep keys out of shell history:

```bash
cc-switch --create glm --template zai --api-key-env ZAI_API_KEY
pass show zai | cc-switch --create glm --template zai --api-key-stdin
cc-switch --create glm --template zai          # prompts, input hidden
```

`CC_SWITCH_API_KEY` is used when no key option is given. `--api-key <key>` also works, but lands in your history.

## Providers

`cc-switch --providers` lists every template with its `--endpoint` choices (region or plan; the first is the default). Add `--json` for scripts.

- **Anthropic:** `anthropic` (claude.ai login), `anthropic-api` (API key)
- **Model labs:** `zai` (Z.ai GLM), `moonshot-api` (Moonshot Kimi API), `kimi-code` (Kimi Code membership), `minimax`, `deepseek`, `alibaba` (Qwen), `xiaomi-mimo`, `stepfun`, `volcengine` (Volcengine Ark / BytePlus), `tencent`, `baidu-qianfan`, `longcat`
- **Local:** `ollama`, `lmstudio`, `llama-cpp`, `vllm`, `sglang`, `docker-model-runner`
- **Gateways and routers:** `openrouter`, `vercel`, `huggingface`, `zenmux`, `aihubmix`, `requesty`, `opencode`, `litellm`, `custom`
- **Inference hosts:** `ollama-cloud`, `fireworks`, `deepinfra`, `sambanova`, `novita`, `siliconflow`, `atlas-cloud`, `synthetic`
- **Cloud platforms:** `bedrock`, `vertex`, `foundry`, `anthropic-aws`

Notes:

- Gateways, local servers and some hosts serve many models, so they need `--model <id>`. Others come with recommended models; override them with `--model` (every tier) or `--opus-model`, `--sonnet-model`, `--haiku-model`.
- `custom` works with any Anthropic Messages-compatible URL: `cc-switch --create gw --template custom --base-url https://llm.example.com --model my-model`.
- Cloud platforms use your AWS, Google or Azure login, so no key is required. The template sets the switches Claude Code reads (`CLAUDE_CODE_USE_BEDROCK`, ...).
- Model names change quickly. After upgrading cc-switch, `cc-switch --refresh <profile>` applies the newest recommended models and keeps your key.
- Applying a template replaces everything tied to the previous provider. Permissions, hooks, your own `env` values and the `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` opt-out are left alone.

## Commands

| Command | What it does |
| --- | --- |
| `cc-switch` | Interactive menu |
| `cc-switch <name>` | Switch to a profile (same as `--switch <name>`) |
| `--create <name>` | Create a profile from your current settings or a `--template` |
| `--list`, `--current` | List profiles / print the active one |
| `--show [name]` | Provider, models and masked key of a profile |
| `--test [name]` | Check endpoint, key and model |
| `--set-key <name>` | Replace the API key |
| `--refresh <name>` | Re-apply the provider's latest recommended models |
| `--rename <old> <new>`, `--delete <name>` | Rename / delete (the active profile cannot be deleted) |
| `--providers` | List templates |
| `--run <name> [-- args]` | Start Claude Code under a profile in its own config directory ([parallel profiles](#parallel-profiles)) |
| `--shell-env <name>` | Print commands that point `claude` at a profile's directory (`--shell posix\|fish\|powershell`) |
| `--sync [name]` | Create or refresh isolated directories (`--force` replaces changes made in a session) |
| `--list-isolated` | List isolated directories |
| `--clean <name>` | Remove cc-switch's files from an isolated directory; `--purge` deletes all of it |

`--create` also accepts `--template`, `--endpoint`, `--model`, `--opus-model`, `--sonnet-model`, `--haiku-model`, `--base-url`, `--auth-style token|api-key` (custom only), `--env NAME=VALUE` (repeatable, for cloud region or project), `--full`, `--include` and `--verify` (test right after creating). `--json` works on `--list`, `--current`, `--show`, `--test`, `--providers` and `--list-isolated`. See `cc-switch --help`.

Profile names use letters, numbers, `-` and `_`, up to 64 characters. `help` and `version` are reserved.

## Full profiles

A normal profile swaps `settings.json`. A **full** profile also swaps files you choose, so each provider can have its own instructions, agents and skills:

```bash
cc-switch --create kimi --template kimi --full                      # CLAUDE.md, agents, skills, rules, commands
cc-switch --create kimi --template kimi --full --include CLAUDE.md,skills
```

Choices: `CLAUDE.md`, `agents`, `skills`, `rules`, `commands`, `output-styles`, `workflows`, `keybindings`, `plugins`, `teams`.

When you switch, the outgoing profile's files are saved first. Files the previous profile managed and the next one doesn't are removed from `~/.claude` (they stay in the old profile, and cc-switch tells you). Files no profile manages are never touched.

If a managed path such as `skills` is a symlink, cc-switch copies its target and restores a regular file or directory when you switch back. Links inside a managed directory stay links. A broken link at a managed path stops the switch so you can restore its target.

## Parallel profiles

`cc-switch <name>` changes the active profile for every Claude Code window. To use several profiles at the same time, start each with `--run`. It sets [`CLAUDE_CONFIG_DIR`](https://code.claude.com/docs/en/env-vars) to `~/.cc-switch/parallel/<name>`, so each window has its own settings, login, session history and projects. The active profile, `~/.claude` and `state.json` are not touched.

```bash
# One-time setup
cc-switch --create work     --template anthropic    # claude.ai login (Team / Enterprise)
cc-switch --create personal --template anthropic    # claude.ai login (Pro / Max)
cc-switch --create glm      --template zai --api-key-env ZAI_API_KEY
cc-switch --create bedrock  --template bedrock --env AWS_REGION=us-east-1

# Then, each in its own terminal
cc-switch --run work                        # first time: /login with your company account
cc-switch --run personal                    # first time: /login with your own account
cc-switch --run glm -- --resume             # arguments after -- go to claude
AWS_PROFILE=work cc-switch --run bedrock
```

- **Logins stay separate.** Claude Code keeps the claude.ai login per config directory (a Keychain entry on macOS, `.credentials.json` on Linux and Windows), so log in once per profile. Claude Code's docs note that Console logins without an API key are stored outside the directory; use an API key profile for those.
- **Keys and endpoints** come from the profile. Its `settings.json` is copied and refreshed before every `--run`, so `--set-key` and `--refresh` apply the next time you start it. Settings changed inside the session (permission rules, hooks, `/model`) are kept; the provider, endpoint, key and login settings always come from the profile. `--sync <name> --force` replaces the copy entirely.
- **Instructions, skills and agents are shared.** Paths the profile doesn't manage (`CLAUDE.md`, `skills`, `agents`, `commands`, `plugins`, ...) are linked to `~/.claude`. A [full profile](#full-profiles) gets its own copies of the paths it manages.
- **Not shared:** Claude Code's `.claude.json` (onboarding, trusted folders, user-level MCP servers) is per directory, so the first run asks the first-run questions again.
- **Your own `claude`.** `eval "$(cc-switch --shell-env glm)"` makes `claude` in that shell use the profile (`--shell fish` or `--shell powershell` for other shells). It prints only paths, never a key.
- **cc-switch inside a parallel session** still manages your main config: `--run` records it in `CC_SWITCH_OUTER_CLAUDE_CONFIG_DIR`, and `CC_SWITCH_PROFILE` names the running profile (handy for status lines).
- **Cleaning up.** `--clean <name>` removes the settings copy (with the key), links and unchanged copies, and keeps sessions, projects, history and login. Adding `--purge` deletes the whole directory and, on macOS, its Keychain login. Deleting or renaming a profile leaves its directory; `--list-isolated` shows it as missing its profile.

`--run` starts `claude` from your `PATH`; set `CC_SWITCH_CLAUDE_BIN` to use another executable.

## Codex CLI accounts

`cc-switch codex` manages separate Codex accounts using the `codex` already on your `PATH`; it never installs or updates Codex. Native configuration profiles require [Codex 0.134 or newer](https://developers.openai.com/codex/config-advanced/).

```bash
cc-switch codex --create work     # new account (does not switch to it)
cc-switch codex --login work      # Codex handles sign-in
cc-switch codex work              # select for future launches
cc-switch codex --run             # start Codex with the selected account
cc-switch codex --run default -- --version
cc-switch codex --status work
cc-switch codex --list --json
cc-switch codex --doctor work
cc-switch codex --menu
```

- Each account gets a persistent `CODEX_HOME` under `~/.cc-switch/codex/homes/<id>`. `default` is your unmanaged `~/.codex`.
- [Login and logout](https://developers.openai.com/codex/auth/) are done by Codex (`--logout <name>` to sign out). For an API key, pipe it on stdin to `cc-switch codex --login work --with-api-key`; never pass it as an argument.
- Selection affects future launches; running sessions keep their account. Use `--run <name>` in separate terminals to use accounts in parallel.
- Running `cc-switch codex` alone opens the menu, unless you have a Claude profile named `codex`; then it switches to that profile, so use `--menu`. The Claude and Codex registries are independent.

### Shell integration

To make bare `codex` follow your selection, add the matching line to your shell startup file:

```sh
# bash or zsh
eval "$(cc-switch codex --shell-init --shell posix)"
# fish
cc-switch codex --shell-init --shell fish | source
# PowerShell
Invoke-Expression (cc-switch codex --shell-init --shell powershell | Out-String)
```

To pin one account in a single shell, use `eval "$(cc-switch codex --shell-env work --shell posix)"`, which also unsets conflicting variables there.

The launcher filters inherited API keys, known provider overrides and `CODEX_SQLITE_HOME` from the Codex process only, and managed homes reject `sqlite_home` settings. Check project configuration, provider-specific variables and forwarded Codex arguments yourself. Separate homes isolate Codex state but do not sandbox child processes.

### Native profiles and providers

```bash
cc-switch codex --config work --model MODEL_ID --effort high
cc-switch codex --config work --profile review --permissions :read-only --feature shell_tool=true
cc-switch codex --profiles work
cc-switch codex --run work -- --profile review
cc-switch codex --config work --provider gateway --base-url https://gateway.example.com/v1 --env-key WORK_API_KEY
cc-switch codex --run work --pass-env WORK_API_KEY
cc-switch codex --config work --provider openai
```

- Replace `MODEL_ID` and the gateway with values your provider supports.
- Edits go to `config.toml`, or to `review.config.toml` with `--profile review`.
- Custom providers must implement the Responses API. Give each endpoint its own provider ID and key variable; `--pass-env` passes that variable to one launch.
- Permission presets are `:read-only`, `:workspace`, `:danger-full-access` and names under `[permissions.NAME]`. Resolve legacy `sandbox_mode` or `[sandbox_workspace_write]` settings before setting one. Administrative restrictions still apply.
- See the [Codex configuration reference](https://developers.openai.com/codex/config-reference/) for model and feature support.

### Sharing and cleanup

`cc-switch codex --shared-dir` creates and prints the shared source directory. Its `AGENTS.md` syncs to managed homes on launch (a home-local `AGENTS.override.md` still takes precedence). Put only nonsecret preferences and MCP definitions in its `config.toml`:

```toml
model_reasoning_effort = "high"
[mcp_servers.docs]
url = "https://developers.openai.com/mcp"
enabled = false
```

```bash
cc-switch codex --sync work --prefs model_reasoning_effort --mcp docs
cc-switch codex --sync work       # repeat the saved selection
cc-switch codex --clean work
cc-switch codex --rename work team
cc-switch codex default
cc-switch codex --remove team
cc-switch codex --restore team
```

- `--prefs` takes a comma-separated list of `model`, `model_reasoning_effort`, `model_verbosity`, `personality`, `service_tier`, `web_search` or `features.NAME`. `--prefs -` or `--mcp -` stops tracking that group and keeps the current values.
- Sync is a three-way merge: local changes and deletions win, and each MCP table merges as one unit. Environment and header tables are excluded.
- OS keyring MCP logins may be shared across homes. For strict separation, set `mcp_oauth_credentials_store = "file"` in each home, which stores credentials in plaintext.
- `--clean` removes unchanged synced content and resets selections; shared instructions return on the next launch. `--rename` keeps the directory and Keychain identity. `--remove` hides an inactive account until `--restore`. None of these migrates or deletes logins, project trust, sessions, history or databases.

## How it works

```
~/.cc-switch/
  state.json                  active profile
  profiles/<name>/
    settings.json             that profile's settings
    profile.json + files      full profiles only
  parallel/<name>/            CLAUDE_CONFIG_DIR for --run (Claude Code's own data lives here too)
  codex/                      Codex accounts
```

- A switch checks both settings files, saves the live settings into the active profile, writes the target's settings, then updates `state.json`. Symlinked `settings.json` files are updated in place.
- A failed switch or create restores the previous profile. Ctrl-C during a switch, create or rename lets it finish or roll back, then exits with status 130. A hard kill (SIGKILL, power loss) mid-switch is not covered.
- Claude Code reads `env` from `settings.json`, but variables exported in your shell can conflict, so cc-switch warns about exported provider variables such as `ANTHROPIC_BASE_URL` or `CLAUDE_CODE_USE_BEDROCK`.
- Applying or clearing a provider removes the previous gateway's `customHeadersHelper`. Organization login policies still apply, and Claude Code may ask before resuming another account's conversation or refuse a noninteractive resume. Checked with Claude Code 2.1.346.

Environment variables: `CLAUDE_CONFIG_DIR` (default `~/.claude`), `CC_SWITCH_HOME` (default `~/.cc-switch`), `CC_SWITCH_API_KEY`, `CC_SWITCH_CLAUDE_BIN` (default `claude`), `NO_COLOR`.

## Upgrading from v3

- Existing profiles keep working. Run `cc-switch --refresh <profile>` to move to the new provider defaults.
- `--template moonshot` / `kimi` still mean Kimi Code; the Moonshot platform API is `moonshot-api`.
- `--list` is now a table; use `--list --json` in scripts. `--current` is unchanged.

Full list in the [changelog](CHANGELOG.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
