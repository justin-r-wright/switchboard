# Failover and worktree handoff

## Failover and local state

Switchboard checks the next eligible route before starting a turn. A usage cap or temporary outage can move the run to the next route. A capped route with an unknown reset becomes eligible for another check after 15 minutes. A running CLI with no output for ten minutes is treated as an outage. Read-only preflight avoids spending a model turn.

If an attempt fails after a command or tool whose effects Switchboard cannot verify, the run stops for review before trying another route. This applies even inside a Git worktree where the attempt also made local edits, because a Git diff cannot show whether a push, a pull request or a posted comment went through. `safeCommands` lists extra commands, command prefixes or tool names that a class treats as local edits, so a failure after them can hand off instead of stopping. Add only actions that are safe to repeat after a partial run.

When the only changes are known local edits, a usage cap or temporary outage passes the run to the backup with the same working directory and a handoff. Inside a Git worktree, a provider crash or nonzero exit does the same. The handoff lists changed files, a `git diff --stat` against the starting commit, new commits and recorded local commands. The next attempt is marked `handoff` in `switchboard log` and shows a Hand-off chip in the UI. Inside a Git worktree, if no later route finishes the run after a handoff, it stops for review. A failed attempt that started work also stops for review when Switchboard cannot confirm what the provider ran (for example, an OpenCode Go prompt that may still be running) or cannot read the Git state of the workspace or a repository inside it (for example, Git is missing or times out).

An attempt counts as having edited the working tree when anything Git can show there changed while it ran: the checked-out commit, the index, or the content or mode of a tracked file or of an untracked file that isn't ignored. This includes files that were already modified or untracked before the run started. Switchboard checks the repository the run started in and repositories up to two folders below it. It does not look at Git-ignored files or at files marked `skip-worktree` or `assume-unchanged`.

After Claude returns matching results for recognized read-only tools, Switchboard passes bounded excerpts to the eligible fallback with the original request. It redacts recognized credential patterns in the tool action and output. Simple Bash reads can qualify. Shell expansion, arbitrary scripts and unconfirmed tool completion can still require review. A review stop tells you to inspect the original tool results and worktree before resuming the unfinished steps.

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
