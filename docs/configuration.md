# Configuration and accounts

## Configuration

To configure Switchboard from a text editor, create the config directory and a private config file.

```sh
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/switchboard"
mkdir -p "$config_dir"
touch "$config_dir/config.json"
chmod 600 "$config_dir/config.json"
```

Edit `config.json` by hand. Here's a one-route example. Set `home` to the Claude configuration directory you used to sign in. Add routes in the order you want Switchboard to try them.

```json
{
  "version": 1,
  "accounts": [
    { "id": "claude-example", "provider": "claude", "home": "~/.claude" }
  ],
  "classes": [
    {
      "name": "coding",
      "routes": [
        { "account": "claude-example", "model": "haiku", "effort": null }
      ]
    }
  ]
}
```

The next run reads the current file. `templates/` contains nine examples with placeholder accounts. Copy the routes you want and map each account to your own sign-in location. `null` uses the model's default thinking level. A class may set `requires`, such as `["browser"]`, to match the capabilities you list in each account's `provides`. `bin` can point to a custom executable. Switchboard looks up `bin` and the default CLI names, and Git, only in absolute `PATH` entries outside the job's checkout. Empty and relative entries are ignored. If no trusted executable is found, the run stops with a setup error and does not fall back.

A class can set `requiredHostTools` to a list of host MCP server names, such as `["posthog", "linear-app"]`, or `["*"]` to require every forwarded server. The list is empty by default and applies to Codex and OpenCode Go routes. If a required server fails to start, the attempt ends before processing the prompt. Switchboard records the server name and follows the class's fallback settings. The requirement is checked for servers forwarded to the provider.

When a Switchboard MCP sign-in needs renewal, attempts skip that server. If the
class lists the server in `requiredHostTools`, or uses `["*"]` to require every
host server, the run stops before its first attempt until you sign in again.

## Accounts and billing

| Provider | Account `home` | Eligibility |
| --- | --- | --- |
| `claude` | Claude Code configuration directory, set as `CLAUDE_CONFIG_DIR` | Claude Code **2.1.333** or a newer stable **2.1** patch on macOS or Linux with an unmanaged Claude Pro or Max sign-in, Extra Usage and spend disabled, and direct Anthropic HTTPS. Use a different signed-in directory for each subscription. |
| `codex` | Codex configuration directory, set as `CODEX_HOME` | A ChatGPT sign-in with ordinary usage available. Switchboard uses the Standard service tier. |
| `opencode-go` | An isolated root containing `data`, `config`, `cache` and `state` directories | A Go credential and an `opencode-go/<model>` route. Turn Extra Usage off and verify a $0 balance in the console, then set `overageOffConfirmed: true` for the account. The CLI cannot verify that console setting. |
| `agy` | The account's `HOME` directory | A consumer subscription sign-in, `useG1Credits` disabled, zero AI credits and `riskAccepted: true`. |

Codex uses the included allowance first and can then spend credits already on the account. Keep **Automatic reload** off in ChatGPT Settings → Usage to prevent automatic purchases of additional credits. The Codex CLI cannot read that setting, so `switchboard doctor` reports Codex's overage guard as `unknown`. [OpenAI's credits guide](https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans)

For Claude sign-in or identity errors, run `CLAUDE_CONFIG_DIR=/path/to/account claude auth login` with the verified CLI. Remove provider, credential, proxy, custom header, TLS, and MCP server overrides from Claude settings before retrying. Remove `hooks` from host, project, and local settings. Hooks in your account's `settings.json` can stay in place and are disabled during Switchboard runs. Provide intentional MCP servers through an explicit host `--mcp-config` using inline JSON or a private operator-owned absolute file outside the workspace and any Git checkout or Git directory. Switchboard checks the actual print process before sending each prompt, including on resume. Claude loads native workspace `CLAUDE.md` and `.claude/skills/`. [Host settings requirements](./hosts.md#2-claude-shim-switchboard-claude---model-class)

To sign an isolated OpenCode Go account in, start the official OpenCode CLI with its XDG directories set to the same layout Switchboard uses, then use `/connect` and choose OpenCode Go.

```sh
go_account="$HOME/.config/opencode-go-account"
XDG_DATA_HOME="$go_account/data" XDG_CONFIG_HOME="$go_account/config" \
XDG_CACHE_HOME="$go_account/cache" XDG_STATE_HOME="$go_account/state" opencode
```

OpenCode's [terms](https://opencode.ai/legal/terms-of-service) prohibit using multiple accounts to circumvent limits. Keep Extra Usage off if you later change your console settings.

See [Antigravity terms and risk](./priority-groups.md#terms-and-risk) for Google's current guidance on supported headless CLI use, credential handling, and account sharing.

<details>
<summary>Superseded wording from the previous Switchboard README</summary>

Google's [Antigravity FAQ](https://antigravity.google/docs/faq/) states:

> Wrapping `agy` inside third-party coding agents or applications, or automating account rotation, is not supported under consumer plans.

Google can suspend accounts for this use.

</details>

Antigravity is opt-in. If Antigravity reports a Terms of Service suspension, Switchboard blocks all Antigravity routes, including accounts added later.

## CLI updates

Switchboard checks the installed Claude, Codex, OpenCode, and Antigravity CLI
executables used by saved accounts. It gets release versions from npm for npm
installs and native Claude installs, and from Homebrew for formulae and casks.
Antigravity reports failures through its own updater status. The **Update**
action runs the provider's updater and reports the installed version and result.
Switchboard asks for confirmation before an update to a tested major version.
Untested major upgrades show a manual command.

Switchboard asks for confirmation when a Switchboard run is using that provider.
Running tasks continue, and new attempts on the provider wait for the update.
CLIs started outside Switchboard are outside this check.

## Settings screen integration

The package exports `loadConfig()`, `validateConfig(config)`, `saveConfig(config)`, `listModels(accountId)`, `doctor()`, `discoverAccounts(existing)`, `readRuns(limit)` and `listTemplates()`. Discovery only probes folders that already hold the CLI's own config or sign-in file. Missing config returns `null` from `loadConfig()`. Validation throws an error with a `path` property. `listTemplates()` returns one version-1 config per template and `readRuns()` returns newest first.
