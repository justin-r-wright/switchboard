# Agent Host Integration

Switchboard lets agent hosts invoke your configured Switchboard model classes (such as `coding`, `review`, and `fast`) using your existing AI subscriptions. Each host selects a class name; Switchboard's router chooses the provider, model, thinking level, and fallbacks.

## Entry-Point Contract

Switchboard provides three supported host entry points:

### 1. ACP stdio agent (`switchboard acp [class]`)

Recommended for any host with a custom ACP client over stdio.

- **Invocation:**
  - `switchboard acp` (recommended for hosts with a model picker) advertises every configured Switchboard class on a single ACP connection.
  - `switchboard acp <class>` (legacy fixed-class form) binds the connection to one class for hosts that ignore model lists. Use a wrapper for hosts that add arguments.
- **Startup validation:**
  - Without `<class>`, checks that Switchboard config exists and defines at least one class; exits `1` with `No Switchboard classes configured` on stderr if none are configured.
  - With `<class>`, checks that `<class>` exists in Switchboard config before accepting work; exits `1` with an error on stderr (`Unknown Switchboard class: <class>`) if not found.
- **Transport:** Line-delimited JSON-RPC 2.0 over stdin/stdout (no diagnostic logs on stdout).
- **Supported methods:**
  - `initialize` — negotiates `protocolVersion: 1`, advertises agent info and prompt capabilities.
  - `authenticate` — returns success immediately (subscription sign-in lives outside ACP).
  - `session/new` — validates `cwd` exists and is a directory and creates a session. When started without `<class>`, reloads Switchboard config so added or removed classes appear on the next session, defaults to `coding` when present (otherwise the first configured class), and returns both ACP `configOptions` (`id: "model"`, `category: "model"`, `type: "select"`) and legacy `models` (`currentModelId`, `availableModels` with `_meta.supportsReasoningEffort: false`). When started with `<class>`, binds the session to `<class>` and omits `configOptions` and `models`.
  - `session/set_config_option` — switches the session's active Switchboard class when `configId` is `"model"` in multi-class mode and returns the updated `configOptions`. Rejects unknown classes (`-32602`), fixed-class mode (`-32602`), or calls while a prompt is running (`-32000`).
  - `session/set_model` — switches the session's active Switchboard class to `modelId` in multi-class mode and returns `{}`. Rejects unknown classes (`-32602`), changes in fixed-class mode (`-32602`), or calls while a prompt is running (`-32000`).
  - `session/prompt` — rejects concurrent prompts on the same session (`-32000`), extracts `text` and `resource_link` content blocks, runs the Switchboard router for the session's current class with `platform: "acp"` and sanitized `origin.agentName` (`clientInfo.title ?? clientInfo.name`), streams redacted `agent_message_chunk`, `tool_call`, and `tool_call_update` notifications, returns `{ stopReason }`, and keeps provider session state for subsequent prompts on the same ACP session.
  - `session/cancel` — cancels an active turn in progress.
- **Error codes:** `-32700` (parse error), `-32602` (invalid params), `-32601` (unknown method), `-32603` (internal error).
- **Permissions and MCP:** Each provider uses its own permission settings. Host MCP servers stay with the host.
- **Clean shutdown:** Closes active runs cleanly when stdin reaches EOF.

### 2. Claude shim (`switchboard-claude --model <class>`)

For hosts that launch a Claude Code CLI binary using Multica's stream-json print contract.

- **Invocation:** `switchboard-claude [flags] --model <class>`
- **Supported flags:**
  - Boolean flags: `-p`, `--print`, `--verbose`, `--strict-mcp-config`, `--include-partial-messages`, `--version`, `-v`
  - Value flags: `--model <class>`, `--effort`, `--max-turns`, `--resume`, `--settings`, `--mcp-config`, `--disallowedTools`, `--permission-mode`, `--input-format`, `--output-format`
  - Forwarded directly to Claude attempts: `--max-turns`, `--disallowedTools`
  - Validated and snapshotted into private attempt files: `--settings`, `--mcp-config`
  - Enforced by Switchboard on every Claude print process (redundant host `--strict-mcp-config` is consumed): `--strict-mcp-config`
- **Contract rules:**
  - `--input-format` and `--output-format` must be `stream-json` when supplied.
  - `--permission-mode` must be `bypassPermissions` when supplied.
  - Unrecognized long flags (`--...`) are ignored with a diagnostic on stderr.
  - Responds to `list_models` control requests and handles one user stream-json prompt per invocation.

Claude routes require Claude Code **2.1.333** or a newer stable **2.1** patch on macOS or Linux and a stored, unmanaged Claude Pro or Max subscription with Extra Usage and spend disabled. Set `CLAUDE_CONFIG_DIR` to the selected account directory when signing in with `claude auth login`. Switchboard keeps Claude's stored OAuth enabled and uses private launch settings to pin the account directory, direct Anthropic HTTPS, and disabled API key and proxy helpers. It sets `disableAllHooks: true` at startup and verifies it before every prompt, including a resumed turn. The hook lock persists across settings reloads. Switchboard also checks the executable, the account reported by sign-in and the print process, and the allowance. If Claude's route policy refuses an account at preflight, Switchboard tries the next eligible account or route in the saved order.

Supply at most one `--settings` option with a JSON object or a regular JSON file up to 256 KiB. Relative paths resolve within the job directory. An explicitly supplied absolute file is supported. Switchboard rejects symlinks for `--settings` and snapshots the validated settings into a private file. An account's `settings.json` can link to a regular JSON file you own under your home directory with group and other write access disabled. Claude loads workspace `CLAUDE.md`, `.claude/skills/`, and supported host flags natively. Remove provider, endpoint, credential, proxy, custom header, CA or TLS overrides and MCP server settings (`mcpServers`, `enableAllProjectMcpServers`, `enabledMcpjsonServers`, `disabledMcpjsonServers`) from host, account, project, and local settings, including the main checkout Claude resolves for a linked worktree. Remove `hooks` from host, project, and local settings. You can keep `hooks` in your account's `settings.json`. Switchboard keeps them disabled during its runs. Use an unmanaged account and environment if Claude reports a managed policy.

Switchboard refuses a Claude route if it cannot verify the main checkout Claude resolves for a linked worktree. If shared Git metadata is not named `.git`, check that Git's `core.worktree` resolves to the main checkout and that the checkout points back to that metadata.

Switchboard passes `--strict-mcp-config` on every Claude print process (preflight probes, first turns, and resumed turns, even when the host passes no flags) so ambient workspace `.mcp.json` files are ignored. Preflight probes always use `{"mcpServers":{}}`. Supply at most one `--mcp-config` option (up to 256 KiB): empty configs are accepted from inline JSON or a regular file without symlinks; nonempty server maps require inline JSON or an explicitly supplied absolute, operator-owned regular file in a private (`0700`) host directory outside the workspace and outside any Git checkout or Git directory. Accepted MCP configs are snapshotted once into a private mode-`0600` file for that turn only.

### 3. One-shot CLI (`switchboard run <class>`)

For hosts that launch a subprocess once per prompt without a persistent session protocol.

- **Invocation:** `switchboard run <class> [--cwd DIR] -- <prompt>`
- **Behavior:** Executes a single Switchboard run in `DIR` (default `.`). It prints the final reply to stdout on success and exits with a nonzero status on failure.

---

## Updating connected hosts

Use the managed install's `bin/switchboard` and `bin/switchboard-claude` for host configurations. Put that `bin` directory first in the PATH used by any host that launches by command name, or use the absolute launcher path where supported. **Connect apps** shows the managed launcher path when settings is opened from a managed install, even if the directory is off PATH. For an existing npm link or a host pointing to a raw `dist` file, update the host command or wrapper once. Build from a separate checkout if existing workers are still using the old checkout's `dist` files.

Each launch resolves one release. Verify and activate the new checkout as described in the [README](../README.md#update-or-recover). Releases share the normal configuration and state directories. Keep a previous release on disk while a running process may still read from it.

Switchboard doctor and settings report live ACP connections on older managed builds. The run log marks runs served by an older build. An idle connection with build reporting asks the host to reconnect when it requests a new session. Existing sessions keep their state, and a connection with a prompt in progress continues to accept sessions on its original build. For connections opened before build reporting, doctor and settings ask you to let work finish and then restart the host. The restart opens a connection on the current build. If the original host name or build is unavailable, the warning gives the ACP worker's PID.

| Host | What happens during an update | Continuing a conversation |
| --- | --- | --- |
| Multica | The in-flight print shim completes on the original build. The next daemon launch uses the new build, including previously queued work the daemon has yet to launch. Multica owns the queue and transcript. | A later turn can resume an existing `sb_…` conversation when the saved class, account, provider and conversation match. |
| OpenBot | A resident ACP child keeps its build for turns in existing sessions. An idle stale connection asks for a reconnect on a new session request. OpenBot can reuse a child for the same agent and folder. | Let the current turn and host queue drain, then release and reopen the connection to use the new build. Create a fresh ACP session with the host tools. Preserve the host transcript and provide a handoff for unfinished work. |
| Orca chat and other ACP clients | The host owns pending messages and history. A resident ACP child keeps running on its original build until the host replaces the process. | Keep the original connection to continue its sessions. A replacement connection requires `session/new` with fresh tool configuration. ACP `session/load` is unavailable. |
| Orca Source Control AI and direct CLI | Each new one-shot invocation uses the new build. The caller owns any queued invocations, output and history. | These invocations have no conversation handle. |

After an interruption, use `switchboard recover <run-id> --json`. A terminal summary takes precedence over a leftover checkpoint. Reconcile a terminal outcome with the host's history, since the worker can record an outcome before the host receives it. For an interrupted run, start with the host result, tool receipts, original worktree, and any timeline or handoff. A missing timeline or a saved session ID alone cannot establish what the previous prompt did. Continue the confirmed unfinished steps in a later turn with a matching host/provider binding where available, or with a handoff in a fresh session. A live report means the recorded PID is still present, so check the original host connection. The recovery command never dispatches work.

## Per-Host Setup and Undo

`switchboard ui` shows these steps in **Connect apps** (header button), with this machine's paths filled in and Copy buttons.

### Multica

<!-- generated:host multica -->
#### Setup

1. On the machine that runs your Multica runtime, create a Switchboard runtime profile once:

   ```sh
   multica runtime profile create --display-name "Switchboard" --command-name switchboard-claude --protocol-family claude
   ```

2. Note your agent's current runtime, model and thinking level. You need them to undo.
3. Point the agent at the new profile and choose a class. The class sets the thinking level.

   ```sh
   multica agent update <agent-id> --runtime-id <switchboard-runtime-id> --model <class> --thinking-level ""
   ```

#### Undo

1. Put the agent back on its original runtime, model and thinking level:

   ```sh
   multica agent update <agent-id> --runtime-id <original-runtime-id> --model <original-model> --thinking-level <original-thinking-level>
   ```
<!-- /generated:host multica -->

The class assigns the thinking level. Claude uses Multica's stream protocol, enforces strict MCP mode and disabled hooks via Switchboard policy, forwards `--max-turns` and `--disallowedTools`, and validates and snapshots `--settings` and `--mcp-config`. Non-Claude providers emit text and tool activity summaries.

Multica's host MCP servers reach Claude, Codex, and OpenCode Go routes. Codex and OpenCode Go accept HTTP and stdio entries and record unsupported entries in the run log. Antigravity (`agy`) cannot use host servers. If a supplied server matches `requiredHostTools` by name or through `*`, Switchboard skips Antigravity before probing it and tries the next route in order. Otherwise Antigravity can run and records any supplied servers as unavailable.

On Multica turns, Codex loads the task's `CLAUDE.md` as global `AGENTS.md` and links bound `.claude/skills/` bundles into `skills/` in its temporary `CODEX_HOME`. The overlay keeps account guidance, personal skills, and subscription sign-in, with copied configuration and sessions stored under Switchboard's state directory. Repository instruction overrides still apply to the project layer.

Antigravity keeps the task checkout as its working directory and loads an additional private directory with `--add-dir`. That directory supplies `AGENTS.md` and a workspace skill plugin so bound skills retain their native names and relative resources alongside repository skills.

Both routes prepare a fresh directory for each attempt, including resumed sessions. If native exposure fails, Switchboard points the model to the affected task files. OpenCode Go uses pointers to `./CLAUDE.md` and `./.claude/skills/`. Generated context stays outside the checkout, Git metadata, and account home, and Switchboard removes each attempt directory after exit (including SIGHUP, SIGINT, and SIGTERM; an uncatchable `SIGKILL` can leave temporary files or a child process behind).

The shim accepts `--include-partial-messages` and emits complete messages. It ignores unrecognized long options and reports their names on stderr. Use the supported settings for the chosen Switchboard route when configuring provider behavior.

---

### OpenBot

OpenBot supports user-defined custom ACP agents over stdio and lists every advertised class in its chat-header model picker. Verified end-to-end against OpenBot `0.81.3` (multi-class `switchboard acp`, including mid-chat class switching) and `0.78.0` / `0.79.0` (single-class `switchboard acp <class>`).

<!-- generated:host openbot -->
#### Setup

1. Open OpenBot → **Settings → Providers**. Either scroll down to **Custom agents** and click **Add agent**, or open **Custom provider → Add** and pick **Custom ACP agent** under **Agents** (not Ollama, LM Studio, or OpenAI-compatible endpoint). Both open the same form.
2. Fill in:
   - **Display name:** `Switchboard`
   - **Agent ID:** `switchboard`
   - **Command:** `/absolute/path/to/switchboard` The full path, so OpenBot finds Switchboard even when it was opened from Finder.
   - **Arguments:** `acp` Or `acp <class>` for a separate entry locked to one class.
   - **Environment variable name:** `PATH`
   - **Environment variable value:** `<your login shell PATH>` Lets Switchboard find `node` and provider commands such as `codex` and `claude`.
3. Click **Check agent**. OpenBot should list your classes (for example `2 models: coding, fast`). Click **Add agent** to save. No sign-in needed.
4. In a chat, open the model picker in the header, choose **Custom**, and pick a class under **Switchboard**. Switch classes any time; the next message uses the new one.

#### Undo

1. If you created a temporary test agent: open that agent's chat, open **View agent settings → Advanced**, click **Delete** under **Delete agent**, and confirm **Delete**.
2. Open **Settings → Providers**, scroll down to the **Custom agents** section, click **Delete** for `<display name>`, and confirm **Remove**.
<!-- /generated:host openbot -->

Host MCP servers forwarded to Codex or OpenCode Go are optional by default. If one fails to start, the turn continues and Switchboard shows a `Switchboard: continuing without <name> (<cause>)` notice in the reply. `switchboard doctor` lists the server until a later run starts it. To reconnect an OpenBot app, open **Marketplace → Apps**, reconnect the account, then start a new turn. If you list the server in `requiredHostTools`, the attempt ends when that server fails to start and Switchboard follows the class's fallback settings.

---

### Orca chat

Orca `1.4.274` supports only built-in agent IDs for worktree sessions (`orca worktree create --agent` and `orca agent launch --agent` reject unknown IDs). However, built-in ACP chat agents accept a per-agent binary override (`agentCmdOverrides` under **Settings → Agents**), so you can temporarily borrow an unused built-in ACP chat slot (for example `cline`, if you do not have `cline` installed) to run Switchboard inside Orca's native `chat` surface. Verified end-to-end against Orca `1.4.274`.

> [!NOTE]
> Only borrow a built-in slot that you do not already use, and undo the override afterward so normal Orca behavior is unaffected.

<!-- generated:host orca-chat -->
#### Setup

1. Pick a built-in ACP chat slot you don't use (for example `cline`, when `command -v cline` prints nothing and the slot has no **Command** override).
2. Save this wrapper script outside your repositories (for example in your personal `bin` folder), then make it executable with `chmod +x <path-to-wrapper>`.

   ```sh
   #!/bin/sh
   # Orca probes the version and appends its own launch arguments.
   case " $* " in *" --version "*) echo switchboard; exit 0 ;; esac
   export PATH='<your login shell PATH>'
   exec '/absolute/path/to/switchboard' acp <class>
   ```

3. In Orca, open **Settings → Agents**, expand the borrowed agent (for example `cline`), and set its **Command** field to the wrapper's path. Orca shows the borrowed agent's name and reports its version as unknown.
4. Start a **Chat** session with the borrowed agent in a worktree. From the CLI:

   ```sh
   orca agent launch --agent <slot> --surface chat --worktree <worktree> --prompt "Reply with the single word ok"
   ```

#### Undo

1. Open **Settings → Agents**, expand **`<slot>`**, clear the **Command** field completely, and close Settings.
2. Remove any temporary test project or worktree from Orca (**Remove Project**) and delete your wrapper script.
<!-- /generated:host orca-chat -->

---

### Orca Source Control AI

Orca `1.4.274` includes a custom subprocess hook in the **Source Control AI defaults** section of **Settings → Git & Source Control** (**Custom command**, `customAgentCommand`), used exclusively for Source Control AI text-generation recipes (commit messages, pull requests, branch names, chat names, and dictation cleanup). This is `documented, not verified` with Switchboard.

<!-- generated:host orca-scm -->
#### Setup

1. Open **Settings → Git & Source Control** and scroll down to the **Source Control AI defaults** section.
2. Turn on **Show Source Control AI actions** if it is off, then select **Custom command** on the recipe you want under **Action recipes**.
3. In the **Custom command** field that appears below, set:
   - **Custom command:** `/absolute/path/to/switchboard run <class> -- {prompt}` Leave extra recipe arguments empty; Orca inserts them between `--` and `{prompt}`.

#### Undo

1. Open **Settings → Git & Source Control**, scroll down to **Source Control AI defaults**, clear the **Custom command** field, and switch the recipe back to its original provider.
<!-- /generated:host orca-scm -->

---

## Host Compatibility Survey

Summary of all 16 surveyed hosts across the three Switchboard entry points (sources checked against host releases and documentation):

- **ACP (`switchboard acp [class]`):** 7 integrations (OpenBot `verified`, Orca borrowed ACP chat slot `verified`, plus 5 `documented, not verified`: Zed, JetBrains AI Assistant, OpenHands Agent Canvas & SDK, CodeCompanion.nvim, `agent-shell`)
- **Claude shim (`switchboard-claude --model <class>`):** 1 integration (Multica `verified`)
- **One-shot (`switchboard run <class>`):** 1 integration (Orca Source Control AI `documented, not verified`)
- **Not supported without an HTTP endpoint or full protocol changes:** 8 hosts (Vibe Kanban, Cursor, Cline, Roo Code, Continue, Aider, Goose, Conductor)

| Host | How it launches agents | Switchboard entry point | Setup sketch | Status | Source |
| --- | --- | --- | --- | --- | --- |
| **Multica** | Claude-compatible CLI binary over stream-json in print mode via a runtime profile | **Claude shim** (`switchboard-claude --model <class>`) | Create a `claude`-family runtime with `switchboard-claude`, assign it to an agent, and set `--model <class>`. See [#multica](#multica). | `verified` | Switchboard `README.md`, `src/shim/claude.ts` |
| **OpenBot** (`0.81.3`) | Built-in Claude via `@anthropic-ai/claude-agent-sdk`, Codex via `codex app-server --listen stdio://`, built-in ACP agents, and user-defined **custom ACP agents** over stdio | **ACP** (`switchboard acp`, or `switchboard acp <class>` for one class) | **Settings → Providers**, either scroll to **Custom agents** and click **Add agent** or open **Custom provider → Add** and pick **Custom ACP agent** under **Agents**, Command `switchboard`, Arguments `acp`, then **Check agent**. Exposes every configured class in the chat-header model picker under **Custom** and switches classes via `session/set_config_option`. See [#openbot](#openbot). | `verified` | OpenBot `0.81.3` bundle (`app.asar`: `CustomAcpAgentsClient`, `AcpConfiguration.applyConfig`, `modelsFromSessionSetup`, `routedModels`, `ProviderModelPicker`) |
| **Orca chat (borrowed ACP slot)** (`1.4.274`) | Built-in ACP chat transport for 23 built-in `chat` agent IDs; `agentCmdOverrides` overrides a built-in agent's executable app-wide | **ACP** via wrapper on an unused built-in ACP slot (`switchboard acp <class>`) | Point an unused built-in ACP slot's **Command** under **Settings → Agents** to an ACP wrapper around `switchboard acp <class>` and launch with `--surface chat`. Temporary borrow only; clear afterward. See [#orca-chat](#orca-chat). | `verified` | Orca `1.4.274` bundle (`TUI_AGENT_CONFIG_SOURCE`, `NATIVE_CHAT_AGENTS`, `handleTransport: 'acp'`, `agentCmdOverrides`) |
| **Orca Source Control AI** (`1.4.274`) | Headless one-shot `customAgentCommand` subprocess (`{prompt}` in argv or stdin) for commit/PR/branch/chat/dictation recipes only; not available for worktree coding sessions | **One-shot** (`switchboard run <class> -- {prompt}`) | In **Settings → Git & Source Control** (**Source Control AI defaults** section), select **Custom command** on a recipe and set **Custom command** to `switchboard run <class> -- {prompt}`. See [#orca-source-control-ai](#orca-source-control-ai). | `documented, not verified` | Orca `1.4.274` bundle (`CommitMessageAiPane`, `customAgentCommand`, `parseCliAgent`) |
| **Zed** | Native **ACP** client over stdio (`agent_servers`) | **ACP** (`switchboard acp` or `switchboard acp <class>`) | In Zed `settings.json`, add `"agent_servers": { "Switchboard": { "type": "custom", "command": "switchboard", "args": ["acp"] } }`. Documented to support ACP session `configOptions` (`category: "model"`) and `session/set_config_option` for in-panel model selection (`["acp", "<class>"]` also works for a fixed class). | `documented, not verified` | [Zed External Agents](https://zed.dev/docs/ai/external-agents) |
| **JetBrains AI Assistant** | Native **ACP** client over stdio (`agent_servers` in `acp.json`) | **ACP** (`switchboard acp` or `switchboard acp <class>`) | In JetBrains `acp.json` (or AI Chat selector → **Add Custom Agent**), add `"agent_servers": { "Switchboard": { "command": "switchboard", "args": ["acp"] } }`. Documented to support ACP session `configOptions` (`category: "model"`) and `session/set_config_option` for IDE model selection (`["acp", "<class>"]` also works for a fixed class). | `documented, not verified` | [JetBrains ACP Docs](https://www.jetbrains.com/help/ai-assistant/acp.html) |
| **OpenHands (Agent Canvas & SDK)** | Native **ACP** client (Agent Canvas **Custom** ACP server and SDK `ACPAgent`) plus LiteLLM HTTP providers | **ACP** (`switchboard acp` or `switchboard acp <class>`) | In Agent Canvas **Settings → Agent → Custom**, set launch command to `switchboard acp` (or in SDK: `ACPAgent(acp_command=["switchboard", "acp"])`). Documented to read ACP `configOptions` for runtime model discovery and switch via `session/set_config_option` (`["switchboard", "acp", "<class>"]` also works for a fixed class). | `documented, not verified` | [OpenHands ACP Agents](https://docs.openhands.dev/openhands/usage/agent-canvas/acp-agents), [OpenHands SDK ACP Guide](https://docs.openhands.dev/sdk/guides/agent-acp) |
| **CodeCompanion.nvim (Neovim)** | Native **ACP** client (`adapters.acp`) plus HTTP adapters | **ACP** (`switchboard acp` or `switchboard acp <class>`) | Under `adapters.acp` in `require("codecompanion").setup({...})`, add a custom adapter using the custom ACP template (`name`, `formatted_name`, `type = "acp"`, `roles`, `defaults`, `parameters` with `protocolVersion = 1`, `handlers`) and `commands = { default = { "switchboard", "acp" } }`. Documented to populate model choices from ACP `configOptions` (`category: "model"`) and switch via `session/set_config_option` (`{ "switchboard", "acp", "<class>" }` also works for a fixed class). | `documented, not verified` | [CodeCompanion Custom ACP Adapters](https://codecompanion.olimorris.dev/configuration/adapters-acp#creating-custom-acp-adapters) |
| **agent-shell (Emacs)** | Native **ACP** client over stdio (`agent-shell-agent-configs`) | **ACP** (`switchboard acp` or `switchboard acp <class>`) | Add an entry to `agent-shell-agent-configs` via `agent-shell-make-agent-config` with `:client-maker (lambda (buffer) (agent-shell--make-acp-client :command "switchboard" :command-params '("acp") :context-buffer buffer))`. (`agent-shell--make-acp-client` is internal and may change.) Documented to support ACP `configOptions` (`session/set_config_option`) as well as model lists (`'("acp" "<class>")` also works for a fixed class). | `documented, not verified` | [agent-shell.el (`7c107f2`)](https://github.com/xenodium/agent-shell/blob/7c107f28293b02d058b622e4df6dc565b202be7a/agent-shell.el#L529), [agent-shell-goose.el (`7c107f2`)](https://github.com/xenodium/agent-shell/blob/7c107f28293b02d058b622e4df6dc565b202be7a/agent-shell-goose.el#L109-L146) |
| **Vibe Kanban** | Fixed built-in executors (`CLAUDE_CODE` control protocol, `OPENCODE` HTTP `serve`, `CODEX`, ACP built-ins) and registry `AcpServer`; `base_command_override` preserves built-in/registry flags | **None** | Not supported cleanly without modifying built-in/registry entries. | `not supported` | [Vibe Kanban Agent Config](https://www.vibekanban.com/docs/configuration-customisation/agent-configurations), [`command.rs`](https://github.com/BloopAI/vibe-kanban/blob/main/crates/executors/src/command.rs), [`acp_server.rs`](https://github.com/BloopAI/vibe-kanban/blob/main/crates/executors/src/executors/acp_server.rs) |
| **Cursor** (`3.27.22`) | Built-in models or an **OpenAI-compatible HTTP endpoint** (BYOK OpenAI key + **Override OpenAI Base URL** → **Base URL**); Cursor CLI (`agent acp`) is an ACP server, not a client | **None** | Not supported without an OpenAI-compatible HTTP endpoint. | `not supported` | Cursor `3.27.22` bundle (`openAIBaseUrl`), [Cursor API Keys](https://cursor.com/help/models-and-usage/api-keys), [Cursor CLI ACP](https://cursor.com/docs/cli/acp) |
| **Cline** (`@cline/llms` `0.2.1`) | Provider HTTP APIs (`@cline/llms`) plus optional `ai-sdk-provider-claude-code` (`@anthropic-ai/claude-agent-sdk`, `permissionMode: "acceptEdits"`); Cline CLI (`cline --acp`) is an ACP server, not a client | **None** | Not supported: requires HTTP APIs or full Claude Agent SDK control protocol (`switchboard-claude` rejects non-`bypassPermissions` modes). | `not supported` | [`@cline/llms` package.json](https://github.com/cline/cline/blob/main/sdk/packages/llms/package.json), [`community.ts`](https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/vendors/community.ts), [Cline ACP](https://docs.cline.bot/usage/acp) |
| **Roo Code** (post-`v3.42.0`) | Provider HTTP APIs (OpenAI-compatible, LiteLLM, VS Code LM API, Codex OAuth HTTP); legacy Claude Code CLI provider removed in `v3.42.0` | **None** | Not supported without an OpenAI-compatible HTTP endpoint. | `not supported` | [Roo Code `v3.42.0`](https://github.com/RooCodeInc/Roo-Code/releases/tag/v3.42.0), [Roo Code Providers](https://github.com/RooCodeInc/Roo-Code/tree/main/src/api/providers) |
| **Continue** | OpenAI-compatible / provider HTTP APIs (`config.yaml` with `provider: openai`, `apiBase`) plus MCP servers for tools | **None** | Not supported without an OpenAI-compatible HTTP endpoint. | `not supported` | [Continue Configuration](https://docs.continue.dev/customize/deep-dives/configuration), [Continue OpenAI Provider](https://docs.continue.dev/customize/model-providers/top-level/openai) |
| **Aider** | OpenAI-compatible / LiteLLM HTTP APIs (`OPENAI_API_BASE`, `OPENAI_API_KEY`, `--model openai/<name>`) | **None** | Not supported without an OpenAI-compatible HTTP endpoint. | `not supported` | [Aider OpenAI-compatible APIs](https://aider.chat/docs/llms/openai-compat.html) |
| **Goose** | HTTP LLM providers, ACP *server* (`goose acp`), 4 configurable CLI providers (`CLAUDE_CODE_COMMAND`, `CURSOR_AGENT_COMMAND`, `CODEX_COMMAND`, `GEMINI_CLI_COMMAND`), and 5 fixed-binary ACP adapters (`claude-acp`, `codex-acp`, `amp-acp`, `pi-acp`, `copilot-acp`) | **None** | Not supported: CLI providers expect persistent/provider-specific protocols and `--system-prompt-file` / control `initialize`; fixed ACP adapters hard-code binary names and flags. | `not supported` | [Goose CLI Providers](https://goose-docs.ai/docs/guides/cli-providers/), [Goose ACP Providers](https://goose-docs.ai/docs/guides/acp-providers/), [`claude_code.rs` (`8256b9a`)](https://github.com/aaif-goose/goose/blob/8256b9ac9ffae7d19ef1db1f57e37f84c44915bd/crates/goose/src/providers/claude_code.rs#L255-L258), [`copilot_acp.rs` (`8256b9a`)](https://github.com/aaif-goose/goose/blob/8256b9ac9ffae7d19ef1db1f57e37f84c44915bd/crates/goose/src/providers/copilot_acp.rs#L58-L79) |
| **Conductor** | Four built-in harnesses (Claude Code, Codex, Cursor, OpenCode); `claude_code_executable_path` replaces Claude globally for every session | **None** | Not supported cleanly: no custom ACP client and no documented CLI subset matching `switchboard-claude`. | `not supported` | [Conductor Harnesses](https://www.conductor.build/docs/reference/harnesses), [Claude Code Harness](https://www.conductor.build/docs/reference/harnesses/claude-code), [Managed Settings](https://www.conductor.build/docs/reference/settings/managed#supported-keys) |


## Signing in to MCP servers

A model class can supply its own [MCP tools](./configuration.md#class-tools) alongside those forwarded by Multica or OpenBot. Class tools follow the class through fallback. When a host and class tool share a name, the host keeps its tool unless the targets match and any required class OAuth sign-in is active. `switchboard log` shows the tools the class requested and whether a class tool replaced a host tool, was withheld, or was skipped by Antigravity.

Switchboard can share an OAuth sign-in across Claude, Codex and OpenCode Go on
macOS, including after failover. A server qualifies when its URL uses HTTPS or
loopback HTTP and has no query, fragment, user information or Authorization
header. Its protected-resource metadata must name the exact canonical server
URL. The authorization server must support dynamic client registration and
PKCE with S256. When a run uses OpenBot's forwarded entry, that entry can still
use the sign-in stored by OpenBot.

The macOS Keychain holds one encryption key per server. Switchboard encrypts
the tokens on disk with that key, so copying the state directory alone gives
you no usable credentials. Any process running as your user can read the key,
just as it can read Claude Code's and Codex's stored credentials.

**Sign in again** means Switchboard needs renewed access. Runs skip that server
until you sign in again in Connect apps, unless the class requires it. Signing
out removes the key and encrypted tokens and asks the server to revoke the
tokens when it supports revocation. An already issued access token can keep
working on the server until it expires if revocation fails or is unavailable.

Switchboard refuses OAuth connections when a TLS, resolver or proxy override is
set. Settings identifies the variable. Unset it in the environment that
launches Switchboard and restart Settings before trying again.
