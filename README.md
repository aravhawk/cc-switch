# cc-switch

Manage [Codex CLI accounts](#codex-cli) and Claude Code profiles from one terminal command.

Switch [Claude Code](https://code.claude.com) between providers with one command. Keep a profile for your Claude subscription, one for Kimi, one for a local Ollama model, one for work on Bedrock, and move between them without editing `settings.json` by hand. Or run several of them at the same time, each in its own terminal.

```bash
cc-switch --create kimi --template kimi    # new profile from a provider template
cc-switch work                             # switch back to "work"
cc-switch --run kimi                       # start Claude Code with "kimi" without switching
```

Supports 40+ providers: Anthropic, open-model labs (Z.ai GLM, Kimi, DeepSeek, MiniMax, Qwen, ...), gateways (OpenRouter, LiteLLM, ...), local servers (Ollama, LM Studio, vLLM, ...) and cloud platforms (Bedrock, Google Cloud, Foundry).

> Anthropic does not support running Claude Code against non-Claude models. Each template follows the provider's own Claude Code documentation, and that provider is who supports it.

## Install

```bash
npm install -g @aravhawk/cc-switch     # or: pnpm add -g @aravhawk/cc-switch
```

Needs Node.js 26+ and the CLI you use. For Claude Code, run it once so `~/.claude/settings.json` exists.

### Claude Code compatibility

Checked with Claude Code 2.1.346. Applying or clearing a provider removes the previous gateway's `customHeadersHelper`. Parallel sessions refresh this helper from their profile on sync. Organization login policies still apply. Claude Code may ask before resuming another account's conversation or refuse a noninteractive resume. See the [Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md).

## Codex CLI

Use the existing `codex` executable on your PATH, including the standalone installer. cc-switch never installs or updates Codex. Native configuration profiles require [Codex 0.134 or newer](https://developers.openai.com/codex/config-advanced/).

```bash
cc-switch codex --menu
cc-switch codex --create work
cc-switch codex --login work
cc-switch codex --status work
cc-switch codex work
cc-switch codex --run
cc-switch codex --run default -- --version
cc-switch codex --list --json
cc-switch codex --doctor work
```

Each account gets a persistent `CODEX_HOME` under `$CC_SWITCH_HOME/codex/homes/<id>` (normally `~/.cc-switch/codex/homes/<id>`). Creation does not switch accounts. `default` always refers to your unmanaged `~/.codex`. Only Codex itself handles [login and logout](https://developers.openai.com/codex/auth/). To use API-key login, pipe the key directly to `cc-switch codex --login work --with-api-key` on stdin. Never put the key in arguments. Use `cc-switch codex --logout work` to sign out.

`cc-switch codex` opens the terminal menu unless you have a Claude profile named `codex`, in which case the shorthand still switches to that profile. Use `--menu` explicitly in that case. The Claude and Codex registries are independent.

### Shell integration

Selection affects future launches. Existing sessions keep their account. Use `--run NAME` in separate terminals for parallel accounts. To make bare `codex` follow selection, add the matching line to your shell startup file.

```sh
# bash or zsh
eval "$(cc-switch codex --shell-init --shell posix)"
# fish
cc-switch codex --shell-init --shell fish | source
# PowerShell
Invoke-Expression (cc-switch codex --shell-init --shell powershell | Out-String)
```

For a fixed home in a fresh shell without the function, use `eval "$(cc-switch codex --shell-env work --shell posix)"`. This unsets conflicting variables in that shell. The launcher filters inherited API keys, known provider overrides and `CODEX_SQLITE_HOME` in its child only. Managed homes reject explicit `sqlite_home` settings. Review project configuration, provider-specific environment variables and forwarded Codex arguments separately. Homes isolate Codex state but do not sandbox child processes.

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

Replace the model and gateway with values supported by your provider. Custom providers must implement the Responses API. Supply the name of a dedicated key variable. `--pass-env` explicitly enables it for one launch. Use a new provider ID for a different endpoint. Check your [Codex configuration](https://developers.openai.com/codex/config-reference/) for model and feature support.

Edits target `config.toml` or a separate `review.config.toml`. Permission presets include `:read-only`, `:workspace`, `:danger-full-access` and names defined under `[permissions.NAME]`. Resolve legacy `sandbox_mode` or `[sandbox_workspace_write]` settings before setting `default_permissions`. Administrative restrictions still apply.

### Sharing and cleanup

Run `cc-switch codex --shared-dir` to create and print the shared source directory. Put trusted global instructions in its `AGENTS.md`. They sync to managed homes on launch. A home-local `AGENTS.override.md` still takes precedence. Put only nonsecret preferences and MCP definitions in the shared `config.toml`, for example

```toml
model_reasoning_effort = "high"
[mcp_servers.docs]
url = "https://developers.openai.com/mcp"
enabled = false
```

```bash
cc-switch codex --sync work --prefs model_reasoning_effort --mcp docs
cc-switch codex --sync work
cc-switch codex --clean work
cc-switch codex --rename work team
cc-switch codex default
cc-switch codex --remove team
cc-switch codex --restore team
```

Selections persist per account. Use a comma-separated list of `model`, `model_reasoning_effort`, `model_verbosity`, `personality`, `service_tier`, `web_search` or `features.NAME`. Use `--prefs -` or `--mcp -` to stop tracking that group and keep its current values. The three-way merge compares local values and the shared source with hashes of the last synced values. Local changes and deletions win. Each selected MCP table is merged as a unit. Keep credentials out of commands, URLs and arguments. Environment and header tables are excluded. OS keyring MCP logins may be shared across homes. For strict separation, Codex supports `mcp_oauth_credentials_store = "file"` in each home, which stores credentials in plaintext.

Cleanup removes unchanged synced content and resets selections. Shared instructions return on the next launch. Rename keeps the directory and Keychain identity. Removal hides an inactive account until restored. None of these operations migrates or deletes logins, project trust, sessions, history or databases.

## Claude Code quick start

Run `cc-switch` with no arguments for a guided menu: pick a provider from a searchable list, enter your key (hidden), accept or change the models, and optionally test the connection. Or script it:

```bash
cc-switch --create glm   --template zai    --api-key-env ZAI_API_KEY
cc-switch --create local --template ollama --model qwen3.5
cc-switch --create gcp   --template vertex --env ANTHROPIC_VERTEX_PROJECT_ID=my-project

cc-switch --test      # send one tiny request to check endpoint, key and model
cc-switch glm         # switch
cc-switch --list
```

Creating a profile makes it active and saves the profile you were on, so nothing is lost.

## Providers

`cc-switch --providers` prints this list (`--json` for scripts). Providers with several regions or plans take `--endpoint <id>`; the first is the default.

**Anthropic**

| Template | Provider | `--endpoint` choices |
| --- | --- | --- |
| `anthropic` | Anthropic |  |
| `anthropic-api` | Anthropic API key |  |

**Model labs**

| Template | Provider | `--endpoint` choices |
| --- | --- | --- |
| `zai` | Z.ai (GLM) | `global`, `china` |
| `moonshot-api` | Moonshot Kimi (API) | `global`, `china` |
| `kimi-code` | Kimi Code (membership) | `global`, `china` |
| `minimax` | MiniMax | `global`, `china` |
| `deepseek` | DeepSeek |  |
| `alibaba` | Alibaba Cloud Qwen | `payg-intl`, `payg-china`, `coding-plan`, `coding-plan-china`, `token-plan` |
| `xiaomi-mimo` | Xiaomi MiMo | `payg`, `token-plan-cn`, `token-plan-sgp`, `token-plan-eu` |
| `stepfun` | StepFun | `step-plan`, `step-plan-china`, `api` |
| `volcengine` | Volcengine Ark / BytePlus ModelArk | `byteplus`, `volcengine` |
| `tencent` | Tencent Cloud TokenHub | `token-plan`, `token-plan-china`, `payg` |
| `baidu-qianfan` | Baidu Qianfan | `personal`, `team` |
| `longcat` | Meituan LongCat |  |

**Local**

| Template | Provider | `--endpoint` choices |
| --- | --- | --- |
| `ollama` | Ollama (local) |  |
| `lmstudio` | LM Studio |  |
| `llama-cpp` | llama.cpp server |  |
| `vllm` | vLLM |  |
| `sglang` | SGLang |  |
| `docker-model-runner` | Docker Model Runner |  |

**Gateways and routers**

| Template | Provider | `--endpoint` choices |
| --- | --- | --- |
| `openrouter` | OpenRouter |  |
| `vercel` | Vercel AI Gateway |  |
| `huggingface` | Hugging Face |  |
| `zenmux` | ZenMux |  |
| `aihubmix` | AIHubMix |  |
| `requesty` | Requesty | `global`, `eu` |
| `opencode` | OpenCode Zen and Go | `zen`, `go` |
| `litellm` | LiteLLM proxy |  |
| `custom` | Custom endpoint |  |

**Inference hosts**

| Template | Provider | `--endpoint` choices |
| --- | --- | --- |
| `ollama-cloud` | Ollama Cloud |  |
| `fireworks` | Fireworks AI |  |
| `deepinfra` | DeepInfra |  |
| `sambanova` | SambaNova |  |
| `novita` | Novita AI |  |
| `siliconflow` | SiliconFlow | `global`, `china` |
| `atlas-cloud` | Atlas Cloud |  |
| `synthetic` | Synthetic |  |

**Cloud platforms**

| Template | Provider | `--endpoint` choices |
| --- | --- | --- |
| `bedrock` | Amazon Bedrock | `invoke`, `mantle` |
| `vertex` | Google Cloud (Vertex AI) |  |
| `foundry` | Microsoft Foundry |  |
| `anthropic-aws` | Claude Platform on AWS |  |

- Gateways, local servers and some hosts serve many models, so they need `--model <id>`. Others come with recommended models; override with `--model` (every tier) or `--opus-model`, `--sonnet-model`, `--haiku-model`.
- `custom` works with any Anthropic Messages-compatible URL: `cc-switch --create gw --template custom --base-url https://llm.example.com --model my-model`.
- Cloud platforms store no secret. They set the switches Claude Code reads (`CLAUDE_CODE_USE_BEDROCK`, ...) and use your AWS, Google or Azure login.
- Model names change quickly. After upgrading cc-switch, run `cc-switch --refresh <profile>` to apply the newest recommended models (your key is kept).
- Templates replace everything tied to the previous provider so settings never leak between providers. Permissions, hooks, your own `env` values and the `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` opt-out are left alone.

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
| `--shell-env <name>` | Print `export` lines that point `claude` at a profile's directory (`--shell posix\|fish\|powershell`) |
| `--sync [name]` | Create or refresh isolated directories (`--force` replaces changes made in a session) |
| `--list-isolated` | List isolated directories |
| `--clean <name>` | Remove cc-switch's files from an isolated directory; `--purge` deletes all of it |

`--create` options: `--template`, `--endpoint`, `--model`, `--opus-model`, `--sonnet-model`, `--haiku-model`, `--base-url`, `--auth-style token|api-key` (custom only), `--env NAME=VALUE` (repeatable, for cloud region/project), `--full`, `--include`, `--verify` (test right after creating). `--json` works on `--list`, `--current`, `--show`, `--test`, `--providers` and `--list-isolated`. See `cc-switch --help`.

Profile names: letters, numbers, `-` and `_`, up to 64 characters; `help` and `version` are reserved.

## API keys

Keys are stored in plain text in the profile's `settings.json`, where Claude Code reads them. cc-switch writes every file privately (`0600`), never prints a key (`--show` masks it), and only ever sends it to the profile's own base URL. Avoid putting keys in shell history:

```bash
cc-switch --create glm --template zai --api-key-env ZAI_API_KEY
pass show zai | cc-switch --create glm --template zai --api-key-stdin
cc-switch --create glm --template zai          # prompts, input hidden
```

`CC_SWITCH_API_KEY` is used when no key option is given. `--api-key <key>` still works.

## Full profiles

A normal profile swaps `settings.json`. A **full** profile also swaps files you choose, so each provider can have its own instructions, agents and skills:

```bash
cc-switch --create kimi --template kimi --full                      # CLAUDE.md, agents, skills, rules, commands
cc-switch --create kimi --template kimi --full --include CLAUDE.md,skills
```

Choices: `CLAUDE.md`, `agents`, `skills`, `rules`, `commands`, `output-styles`, `workflows`, `keybindings`, `plugins`, `teams`.

When you switch, the outgoing profile's files are saved first. Files the next profile doesn't manage but the previous one did are removed from `~/.claude` (they stay in the old profile, and cc-switch tells you). Files no profile manages are never touched.

If a managed path such as `skills` is a symlink, cc-switch copies its target and restores a regular file or directory when you switch back. Links inside a managed directory stay links. A broken link at the managed path stops the switch so you can restore its target.

## Parallel profiles

`cc-switch <name>` changes the one active profile for every Claude Code window. To use several profiles at the same time, start each with `--run`. It runs Claude Code with [`CLAUDE_CONFIG_DIR`](https://code.claude.com/docs/en/env-vars) set to a directory of its own (`~/.cc-switch/parallel/<name>`), so each window has its own settings, login, session history and projects. The active profile, `~/.claude` and `state.json` are not touched.

```bash
# One-time setup
cc-switch --create bedrock    --template bedrock    --env AWS_REGION=us-east-1
cc-switch --create enterprise --template anthropic  # claude.ai login (Team / Enterprise)
cc-switch --create personal   --template anthropic  # claude.ai login (Pro / Max)
cc-switch --create glm        --template zai        --api-key-env ZAI_API_KEY
cc-switch --create gw         --template custom     --base-url https://llm.example.com --model my-model --api-key-env GW_KEY
cc-switch --create or         --template openrouter --api-key-env OPENROUTER_API_KEY

# Then, each in its own terminal
AWS_PROFILE=work cc-switch --run bedrock
cc-switch --run enterprise                  # first time: /login with your company account
cc-switch --run personal                    # first time: /login with your own account
cc-switch --run glm
cc-switch --run or -- --resume              # arguments after -- go to claude
```

- **Logins stay separate.** Claude Code keeps the claude.ai login per config directory (macOS: a Keychain entry keyed to the directory; Linux and Windows: `.credentials.json` inside it), so `enterprise` and `personal` stay signed in to different accounts. Log in once per profile with `/login`. (Claude Code's docs note that Console logins without an API key are stored outside the directory; use an API key profile for those.)
- **Keys and endpoints** come from the profile. Its `settings.json` is copied (`0600`, directory `0700`) and refreshed before every `--run`, so `--set-key` or `--refresh` take effect the next time you start it. Settings changed inside the session (permission rules, hooks, `/model`) are kept on every later sync; the provider, endpoint, key and login settings always come from the profile. `--sync <name> --force` replaces the copy entirely. A sync never overlaps a global switch, so it always copies the profile you named.
- **Your instructions, skills and agents are shared.** Paths the profile doesn't manage (`CLAUDE.md`, `skills`, `agents`, `commands`, `plugins`, ...) are linked to `~/.claude`. A [full profile](#full-profiles) gets its own copies of the paths it manages.
- **Not shared:** Claude Code's `.claude.json` (onboarding, trusted folders, user-level MCP servers) is per directory, so the first run asks the first-run questions again.
- **Your own `claude`.** `eval "$(cc-switch --shell-env glm)"` makes `claude` in that shell use the profile (`--shell fish` or `--shell powershell` for other shells). It prints only paths, never a key.
- **cc-switch inside a parallel session** still manages your main config: `--run` records it in `CC_SWITCH_OUTER_CLAUDE_CONFIG_DIR`, and `CC_SWITCH_PROFILE` names the running profile (handy for status lines).
- **Cleaning up.** `--clean <name>` removes the settings copy (with the key), links and unchanged copies, and keeps sessions, projects, history and login. `--clean <name> --purge` deletes the whole directory and, on macOS, its Keychain login. Deleting or renaming a profile leaves its directory; `--list-isolated` shows it as missing its profile.

`--run` starts `claude` from your `PATH`; set `CC_SWITCH_CLAUDE_BIN` to use another executable.

## How it works

```
~/.cc-switch/
  state.json                  active profile
  profiles/<name>/
    settings.json             that profile's settings
    profile.json + files      full profiles only
  parallel/<name>/            CLAUDE_CONFIG_DIR for --run (Claude Code's own data lives here too)
```

Switching checks both settings files before saving the live settings into the active profile, writing the target's settings, and updating `state.json`. Symlinked `settings.json` files are updated in place. A failed switch or create restores the previous profile. Once a switch, create, or rename holds the lock, Ctrl-C lets it finish or roll back before exiting with status 130. A hard kill (SIGKILL, power loss) mid-switch is not covered.

Claude Code reads `env` from `settings.json`, but variables exported in your shell can conflict, so cc-switch warns if `ANTHROPIC_*` or `CLAUDE_CODE_USE_*` are exported.

Environment variables: `CLAUDE_CONFIG_DIR` (default `~/.claude`), `CC_SWITCH_HOME` (default `~/.cc-switch`), `CC_SWITCH_API_KEY`, `NO_COLOR`.

## Upgrading from v3

- Requires Node.js 26+.
- Existing profiles keep working. Run `cc-switch --refresh <profile>` to move to the new provider defaults.
- `--template moonshot` / `kimi` still mean Kimi Code; the Moonshot platform API is `moonshot-api`.
- `--list` is now a table; use `--list --json` in scripts. `--current` is unchanged.

Full list in the [changelog](CHANGELOG.md).

## Development

```bash
pnpm install
pnpm check       # typecheck + tests + build
```

Tests use throwaway directories and never touch your real config. The provider catalog is `src/providers/catalog.ts`; each entry links the docs it was written from. See [CLAUDE.md](CLAUDE.md) for contribution rules.

## License

[MIT](LICENSE)
