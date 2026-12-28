<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/banner-light.svg">
  <img src="./docs/assets/banner-light.svg" alt="Switchboard: local subscription router for coding agents" width="1280">
</picture>

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <a href="https://github.com/justin-r-wright/switchboard/actions/workflows/ci.yml"><img src="https://github.com/justin-r-wright/switchboard/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="Node.js 22+"></a>
</p>

</div>

Switchboard lets developers route coding agent runs across their existing AI subscriptions—Claude, Codex (ChatGPT), OpenCode Go, and Antigravity—through stable model classes such as `coding`, `review`, and `fast`. Configure each agent host once with a class name, then manage accounts, models, thinking levels, and fallback order locally.

## Why Switchboard

- **One class name for every agent host:** Point any supported host at a Switchboard class once and change underlying routes without reconfiguring your tools.
- **Ordered failover:** Switchboard tries the next eligible route after a subscription usage cap, a temporary provider outage, or a provider failure after work starts in a Git worktree.
- **No API-key billing or paid overage:** Runs through official provider CLI subscription sign-ins, strips API-key environment variables, and checks overage and credit settings before running.

<p align="center">
  <img src="./docs/assets/settings-ui.png" alt="Switchboard local settings UI showing model classes and ordered subscription routes" width="840">
</p>
<p align="center"><em>Local settings UI (<code>switchboard ui</code>) showing model classes, ordered routes, and subscription usage.</em></p>

## Quickstart

**Requirements:** Node.js 22 or newer, and the official CLI for each subscription provider you want to use, signed in through those CLIs.

### Supported platforms

- **macOS** is supported.
- **Linux** is expected to work. CI runs the test suite on Ubuntu. A real Linux install and run are still unverified. The OpenBot setup status check is macOS-only, so it shows “Can't check” on Linux.
- **Windows** is currently unsupported. The installer and normal commands rely on Unix user IDs to verify file ownership, including config and state files. Node.js on Windows has no Unix user ID.
- If Switchboard detects **Windows Subsystem for Linux (WSL)**, it refuses Claude routes because it can't verify Claude's managed settings there. Codex, OpenCode Go, and Antigravity routes use the same checks as on Linux and are unverified on WSL.

### Install from source

```sh
git clone https://github.com/justin-r-wright/switchboard.git
cd switchboard
npm ci
node scripts/activate-gateway.mjs --from . --prefix "$HOME/.local/switchboard"
export PATH="$HOME/.local/switchboard/bin:$PATH"
```

Add the PATH export to your shell startup file for later terminals. Check `command -v switchboard` if you also have the unrelated `switchboard-router` package or an old npm link.

### Update or recover

Build the desired checkout with `npm ci`, then rerun the activation command with the same prefix. Activation verifies a copy of the build and switches future launches to it. Existing workers keep their original build. If verification fails, the previous build stays selected. To roll back, pass the retained `<install-root>/releases/<build-id>` directory as `--from`. Keep prior releases while any process may still use them.

If a job loses its worker, run `switchboard recover --json` to list unresolved run IDs, or `switchboard recover <run-id> --json` to inspect one run. Recovery reports what was recorded and how to reconcile it with the host. It never submits a prompt or repeats a tool action.

See [updating connected hosts](./docs/hosts.md#updating-connected-hosts) for the one-time migration from npm-linked or raw `dist` paths and the behavior of existing conversations.

Launchers start `node` from the first absolute PATH entry outside the current checkout. The first activation after upgrading replaces launchers written by earlier builds. Run rollbacks with the current checkout's activation script.

### First run

Start the local settings page (`127.0.0.1:24719` by default, or `--port N`):

```sh
switchboard ui
```

1. Open the link printed by `switchboard ui` to let this browser in. After that, visit `http://127.0.0.1:24719` directly. Run `switchboard ui` again for the link, or `switchboard ui --stop` to stop settings. If you started it with `--port N`, use the same port for these commands.
2. On the **Accounts** tab, click **Find accounts**, then **Add N accounts** (for example, **Add 1 account**).
3. On the **Classes** tab, click **Use** on the `coding` template, then click **Save** to save the account and class.
4. If a route shows **Model not offered**, click the route, select a model from the list, then click **Done** and **Save**.
5. In a second terminal in the cloned directory, check account status, run a prompt, and inspect the run log.

   ```sh
   switchboard doctor
   switchboard run coding --cwd . -- "Reply with the single word ok"
   switchboard log --last 1 --json
   ```

## Supported providers

| Provider | Account `home` | Requirements and billing guard |
| --- | --- | --- |
| `claude` | `CLAUDE_CONFIG_DIR` directory | Claude Code **2.1.333** or newer stable **2.1** patch on macOS or Linux outside WSL; unmanaged Claude Pro/Max sign-in, Extra Usage and spend disabled, direct Anthropic HTTPS. |
| `codex` | `CODEX_HOME` directory | ChatGPT sign-in with ordinary usage available (Standard service tier). Keep **Automatic reload** off in ChatGPT Settings → Usage. |
| `opencode-go` | Isolated root with `data`, `config`, `cache`, `state` | OpenCode Go credential and `opencode-go/<model>` route. Turn Extra Usage off, verify a $0 balance, and set `overageOffConfirmed: true`. |
| `agy` | Account `HOME` directory | Consumer subscription sign-in, `useG1Credits` disabled, zero AI credits, and `riskAccepted: true` (opt-in; blocked globally on ToS suspension). |

See [Accounts and billing](./docs/configuration.md#accounts-and-billing) for sign-in steps and provider-specific checks.

For a Claude route policy refusal, remove hooks from host, project, and local settings and move any intentional MCP servers into an explicit host `--mcp-config`. Switchboard disables hooks from your Claude account settings during its runs. [Claude host settings requirements](docs/hosts.md#2-claude-shim-switchboard-claude---model-class)

## Supported hosts

| Host | Entry point | Protocol | Status |
| --- | --- | --- | --- |
| **OpenBot** | `switchboard acp` | ACP over stdio | Verified ([setup](./docs/hosts.md#openbot)) |
| **Multica** | `switchboard-claude --model <class>` | Claude stream-json print shim | Verified ([setup](./docs/hosts.md#multica)) |
| **Orca (chat)** | `switchboard acp <class>` (via wrapper) | Borrowed built-in ACP chat slot | Verified ([setup](./docs/hosts.md#orca-chat)) |
| **Orca (Source Control AI)** | `switchboard run <class> -- {prompt}` | One-shot CLI subprocess | Documented, not verified ([setup](./docs/hosts.md#orca-source-control-ai)) |
| **Zed, JetBrains AI Assistant, OpenHands, CodeCompanion.nvim, agent-shell** | `switchboard acp` | ACP over stdio | Documented, not verified ([survey](./docs/hosts.md#host-compatibility-survey)) |

Open `switchboard ui` → **Connect apps** for step-by-step setup with your machine's binary paths, or see [Agent Host Integration](./docs/hosts.md) for the full entry-point contract, setup and undo steps, and the 16-host survey.

## Reference

### Configuration

Edit the configuration to set up classes and order routes. See [Configuration](./docs/configuration.md#configuration).

### Accounts and billing

Switchboard uses provider subscription sign-ins. See [Accounts and billing](./docs/configuration.md#accounts-and-billing) for each provider's setup and eligibility.

### Failover and local state

Usage caps, temporary outages and failures after known local edits in a Git worktree can move a run to the next eligible route. A failed run stops for review instead if it ran a command or tool whose effects Switchboard cannot verify, even in a Git worktree. See [Failover and local state](./docs/failover.md#failover-and-local-state) for worktree handoffs and state locations.

### Priority groups

A class route can try a named group of accounts from the same provider. See [Priority groups](./docs/priority-groups.md#priority-groups) for manual and automatic ordering.

Priority groups rotate across **your own** accounts at your own risk. OpenCode prohibits using multiple accounts to circumvent limits. Google permits unmodified Antigravity headless CLI use and restricts raw model proxies, credentials outside its official runtime, and sharing entitlements across users. Rotating your own Claude accounts is a gray area under Anthropic's terms. See [provider terms and risk](./docs/priority-groups.md#terms-and-risk).

### Fusion

A class can use more than one model per job. In **Panel**, two read-only models give advice before the lead does the work. In **Review**, a read-only model checks the lead's work and the lead fixes problems once. Fusion is off by default and uses more of your subscriptions per run. See [Fusion](./docs/fusion.md) for when to use it and what each model can see.

### CLI updates

The settings page checks for updates to provider CLIs used by saved accounts. See [CLI updates](./docs/configuration.md#cli-updates).

### Run history

The settings page shows completed runs and their timelines. See [Run history](./docs/failover.md#run-history) for what is recorded and how long it is kept.

### Settings screen integration

The package exposes settings and run-history functions for integrations. See [Settings screen integration](./docs/configuration.md#settings-screen-integration).

## Contributing, security, and license

- [Contributing](./CONTRIBUTING.md)
- [Security](./SECURITY.md)
- [MIT License](./LICENSE)
- [Third-party notices](./THIRD_PARTY_NOTICES.md)
