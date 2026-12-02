# Failover and worktree handoff

## Failover and local state

Switchboard checks the next eligible route before starting a turn. A usage cap or temporary outage can move the run to the next route. A capped route with an unknown reset becomes eligible for another check after 15 minutes. A running CLI with no output for ten minutes is treated as an outage. Read-only preflight avoids spending a model turn.

When an attempt edits the working tree, the backup receives the same working directory and a handoff with observed changes. Commands and tools whose effects cannot be established are recorded as unverified actions. `safeCommands` lets a class recognize additional local commands or tools you trust. Use this only for actions that are safe to retry after a partial run.

When a provider fails partway through a run (it crashes, exits non-zero, or hits its usage cap) and the working directory is inside a Git worktree, Switchboard hands the run to the next route. The handoff lists changed files, a `git diff --stat` against the commit the run started from, new commits, the commands that ran, and any unverified actions. It tells the next provider to check whether each unverified action already took effect, such as a push, a pull request or a posted comment, before repeating it. The next attempt is marked `handoff` in `switchboard log` and shows a Hand-off chip in the UI. A failed attempt with unverified actions stops for review instead when the working directory is not inside a Git worktree, when the host cancelled the run, when the provider can't confirm what it executed (for example, an OpenCode Go prompt that may still be running), or when no later route finishes the run after a hand-off. A failed attempt that started work also stops for review when Switchboard can't read the Git state of the working directory or of a repository inside it (for example, Git is missing or times out), because it can't tell what changed.

An attempt counts as having edited the working tree when anything Git can show there changed while it ran: the checked-out commit, the index, or the content or mode of a tracked file or of an untracked file that isn't ignored. This includes files that were already modified or untracked before the run started. Switchboard checks the repository the run started in and repositories up to two folders below it. It does not look at Git-ignored files or at files marked `skip-worktree` or `assume-unchanged`.

After Claude returns matching results for recognized read-only tools, Switchboard passes bounded excerpts to the eligible fallback with the original request. It redacts recognized credential patterns in the tool action and output. Simple Bash reads can qualify. Outside a Git worktree, shell expansion, arbitrary scripts, and unconfirmed tool completion still require review. A review stop tells you to inspect the original tool results and worktree before resuming the unfinished steps.

Config is stored in `${XDG_CONFIG_HOME:-$HOME/.config}/switchboard/config.json`. State is stored in `${XDG_STATE_HOME:-$HOME/.local/state}/switchboard/`. Run logs record route outcomes, reported resets, worktree handoffs and actions that need review. Switchboard keeps these files private. Handoffs can contain snippets of provider output and command text.

## Run history

The local settings page lists completed runs by start time, newest first. Timelines live in
`$XDG_STATE_HOME/switchboard/timelines/` (default `~/.local/state/switchboard/timelines/`) and include
provider attempts, failovers, tool calls and results, assistant text, and Multica origin when available.
Version 2 adds a `usage` event just before each `attempt_end` with the account, a hashed provider
session ID, and the UTF-8 byte length of the submitted prompt when available. Token counts carry
`final`, `partial`, or `none` provenance. Missing counters are omitted. Antigravity keeps its native
counters and labels session-wide totals separately from attempt totals. Its generation-call count
comes from distinct traces in the provider log. Request ID lists are bounded by the timeline size limit.
Switchboard omits the prompt and credential-file tool output, redacts known token formats and secret
environment values, and truncates large fields. Switchboard redacts Antigravity debug logs before
keeping the last 512 KiB. Logs over 16 MiB and older tails without a verifiable prefix are omitted.

Timelines are capped at 1 MiB each. Timelines and Antigravity logs share limits of 500 runs,
14 days and 100 MiB total. Run summaries live separately in `runs.jsonl`.
