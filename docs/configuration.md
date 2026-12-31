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

A class can set `requiredHostTools` to a list of host or class MCP server names, such as `["posthog", "linear-app"]`, or `["*"]` to require every tool. The list is empty by default. On Codex and OpenCode Go, if a required server fails to start, the attempt ends before processing the prompt. Switchboard records the server name and follows the class's fallback settings.

When a Switchboard MCP sign-in needs renewal, attempts skip that server. If the
class requires the server, the run stops before its first attempt until you sign in again.

### Fusion

A class can set `fusion` to get advice from two read-only members before the lead works, or to have one read-only reviewer check the work afterwards. See [Fusion](./fusion.md).

### Class tools

Add servers to the optional top-level `toolServers` list. A class can reference a server directly or reference a named group from `toolSets`. This example adds a set and a command server to a class.

```json
{
  "version": 1,
  "accounts": [{ "id": "claude", "provider": "claude", "home": "claude-home" }],
  "toolServers": [
    { "name": "search", "type": "http", "url": "https://search.example.test/mcp" },
    { "name": "docs", "type": "stdio", "command": "docs-mcp", "args": ["--stdio"] }
  ],
  "toolSets": [{ "name": "research", "servers": ["search"] }],
  "classes": [{
    "name": "coding",
    "routes": [{ "account": "claude", "model": "haiku", "effort": null }],
    "tools": [{ "set": "research" }, { "server": "docs" }]
  }]
}
```

Sets expand in listed order. If a server is listed more than once, its first position is used. Editing a set affects every class that references it. The limits are 30 servers, 20 sets, 30 servers per set and 30 references per class. Server and set names share a namespace.

HTTP tool URLs require HTTPS or loopback HTTP, without a query, fragment or credentials. In Switchboard, paste an MCP URL into Add a tool and use Check to detect OAuth, key, or open access. Sign in or enter the key when prompted, review the tool list, then confirm the classes or sets. The same canonical URL shares one credential across classes.

On macOS, a saved API key supports Bearer, another single-word scheme, or one raw custom header. Switchboard encrypts it with AES-256-GCM in `<state>/mcp-auth/keys/*.json` and stores the encryption key in the `switchboard.mcp-key` Keychain service. A process running as your user can read both while Keychain is unlocked. Sign-out removes the local key. Revoke it at the vendor to invalidate it.

URLs you paste, and those copied from host settings or Switchboard, can reach private and loopback addresses after **Check anyway**. Agent-pasted URLs and registry results require public addresses. Link-local, cloud metadata and other blocked addresses are refused.

Review and trust the exact argv before confirming any new local command. In pasted and registry-generated npx or uvx commands, Switchboard inserts `--` before the package or its entry point.

For command tools, use an absolute executable path or a bare command name. Bare names resolve through the same restricted `PATH` used by provider launches. Specify an absolute `cwd` to choose the working directory. Otherwise the tool runs in Switchboard's private `mcp-tools` state directory, outside the job workspace. Arguments are saved in plain text in `config.json` and passed to each provider's MCP settings. Keep credentials out of arguments.

Runs combine the class tools with the host's tools. A class HTTP tool replaces a host tool of the same name only if both target the same canonical URL and the class tool is signed in. A class command tool can replace a matching host command when its command, arguments, directory and environment match. Otherwise the host keeps its tool, and `switchboard log` records the name conflict. Rename the class tool to use both. A class tool waiting for sign-in is withheld, with any same-name host tool preserved. Antigravity runs skip class tools, and routes that cannot run a required class tool are skipped.

For an HTTP gateway server that serves several apps under `<app>_<tool>` names, a class tool reference or tool-set member can pick a single app as `"gw/alpha"` (app IDs use lowercase letters, digits, and dashes). Including a plain `"gw"` reference anywhere in the class selects the whole server and overrides per-app picks. Per-app references are delivered fail closed through Switchboard's MCP proxy with an `<app>_` prefix filter: if the server is not signed in or open, it is withheld instead of falling back to plain HTTP, and `resources`, `prompts`, and `completions` capabilities are disabled while filtered. Any other host copy targeting the same canonical URL is dropped from the run so it cannot bypass the filter, and the gateway's own `<p>_*` tools are included only when the class selects the whole server (since tools such as `<p>_call_read` or `<p>_call_write` can reach any app). To keep gateway tools out, the proxy lists the server's tools itself before filtering, refuses tools under any prefix that defines both `<q>_list_apps` and `<q>_search_tools`, and refuses any tool name it did not list; per-app picks require a server with at most 10 pages and 1,000 tools and fail closed if the listing fails or exceeds those limits. Discovery reports a server past either limit as not a gateway, so no apps are offered for it. Because prefix matching cannot distinguish overlapping app IDs from tool names alone, a hand-written pick of `alpha` also passes tools of an app named `alpha_beta`; app discovery never offers such overlapping picks. `switchboard log` records `apps <server>: alpha, beta` and `narrowed host <names>` on the `class tools:` line.

### Connect apps

**Connect apps** is one universal page for connecting host apps, signing in to MCP servers, and saving API keys—one sign-in serves every app and class, with no page-level class filter (steps whose terminal command takes a class name provide a local class chooser right on that step). Which tools and gateway apps a class receives is chosen only in **Classes** and **Tool sets**. When a signed-in server is a gateway (such as `gw` at `https://gw.example/mcp`), Connect apps lists its apps (`alpha`, `beta`, `gamma`) underneath with their live status (`Connected`, `Needs setup` with a setup link when available, or `No tools`), tool count, and read-only usage.

### Add tools by name, from the CLI or from an agent

```sh
switchboard tools add posthog --set Marketing
switchboard tools pending --json
```

Switchboard looks for the name in its catalog, past runs, Claude Code, Codex and OpenCode settings, then the official MCP Registry. Open `switchboard ui` and select **Add a tool** to review the waiting add, choose between matches, check the server, sign in or enter a key, and confirm it. Confirming the add creates any new target set.

To prepare adds from an agent, configure a local stdio MCP server in the host app with command `switchboard` and argument `mcp`. To make it available through a Switchboard class, add the following entry to `toolServers` and add `{"server":"switchboard-tools"}` to the class's `tools` list.

```json
{ "name": "switchboard-tools", "type": "stdio", "command": "switchboard", "args": ["mcp"] }
```

The MCP server exposes `prepare_tool_add` and `list_tool_adds`. Agents can prepare waiting adds. Checking servers, signing in, entering keys and applying adds require the settings UI. Agent-written URLs must be public. Agent-written package commands require pinned `npx -y <package>@<version>` or `uvx <package>==<version>` forms. Other package runners, shells and containers are refused. This is a product control. A process running as your user can read the settings secret and call the local API directly.

### Add tools by chat

Try “Add PostHog and Linear to the Marketing set” to prepare a waiting card for each server. Confirm each card to add its server. Put keys in the card's key field. If Switchboard needs the chosen model class to interpret your message, it uses Claude routes with tools disabled and skips the other routes in that class. Run logs omit the message and the model's answer.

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

## Adaptive Thinking (beta)

Adaptive Thinking uses one mode per class. Each saved route, including each fallback, compares its saved thinking level with a neighbour from its own catalog. Every class starts **Off**. In **Classes**, select a saved class to see what it can use and why. **History** is available even while Off. Reading the page does not enroll a class or rewrite its adaptive state. Upgrading from the original High/XHigh trials turns adaptation Off and keeps earlier results and feedback for review.

**Experiment and Automatic** are available on eligible direct Codex routes with Codex CLI 0.177.4 or later and direct OpenCode Go routes with OpenCode 1.19.5 or later in version 1, or 2.5.1 or later in version 2. Switchboard checks the CLI version when listing models, before assigning a job and again when the job runs. A newer version alone doesn’t pause a trial. Every job must still report a matching model and level to count. A missing, empty or conflicting report, or a reroute to another model, leaves the job unconfirmed and pauses the trial. Older, pre-release and unreadable versions can use Recommend and History only. Claude Code routes, Claude groups and Antigravity routes run trials on the level Switchboard requested, marked **Unconfirmed**.

Switchboard reads the model lists for all saved routes when the settings server starts, including after an install or upgrade. It checks again when you save a route, update a provider CLI or set All classes to Experiment or Automatic. Classes share one catalog per account, including each member of a group. Switchboard reuses fresh lists for six hours and refreshes them while the server runs. These model-list commands don’t spend plan usage, request usage readings or open a sign-in. **Couldn’t check models** shows the reason and when Switchboard will retry. The first retry is after one minute. The wait doubles after each failure up to one hour.

- **Off** runs the saved level, with no suggestions or trials.
- **Recommend** runs the saved level and suggests one from past runs. Choosing it for All classes ends running trials and reverts applied winners.
- **Experiment** runs a trial. Eligible jobs run in pairs: one at the saved level and one at the other level, in random order. Each job runs once.
- **Automatic** chooses comparisons and uses a winner only after it passes every check. Confirm once per class or through All classes. No prior evidence is required.

A group occupies one route position. The position, connection or ordered group, model and saved effort identify the route, so even duplicate targets have independent trials. A route can wait for runs, pause, finish without a winner or adopt a winner while another route in the same class keeps collecting. The mode picker retains the configured choice throughout. Existing trials stay on the primary. Each eligible fallback starts with zero jobs.

### How Automatic chooses a trial

Each primary and fallback has its own cycle. The saved level stays the baseline. Each immediate lower or higher neighbour must be adjacent for every member. Switchboard checks the last eligible winner first, then a suggestion from 30 days of confirmed history, then the lower neighbour, then the higher. A pin limits the cycle to that pair. Removing it restores only untested options. A closed or invalid pair counts even if you reload, stop and re-enable Automatic, or save the same settings again.

**Waiting** means the next eligible job starts the comparison. **Queued** means another comparison holds an account the route needs. Only a trial that tests a level higher than the saved one holds an account, on any route position. An open higher-level trial, including a paused or manual Experiment trial, blocks new higher-level Automatic starts on all its members. Trials that test a lower level share accounts and never wait. A queued card names the trial holding the account and estimates when it frees up from the pace of its finished pairs, with its deadline as the latest date. **Testing** assigns only the two compared levels. **Finishing** waits for outstanding jobs until the trial deadline. Pending jobs never count as losses. **Paused** uses the saved level until the checks pass. **Unavailable** means the route or pinned pair lacks support. **Excluded** keeps the saved level until you explicitly include the route again.

After a comparison closes, **Cooldown** lasts at least 24 hours before another comparison can start. A qualified winner runs outside trials. If both neighbours win, the greater proportional time saving per acceptance wins, with ties going to the lower rank. A valid saved-level hold requires complete sampling, coverage, both arms in each group and complete timing, plus a measured first-pass loss or insufficient time savings after the quality checks pass.

After all allowed comparisons, **Settled** means a winner qualified or the saved level held. **No clear winner** means only invalid or inconclusive results, so the saved level runs. Both wait for a re-test trigger. Switchboard uses the first applicable reason below and starts at most one new cycle.

| Reason | When Switchboard re-tests |
| --- | --- |
| Model or catalog | A successful check changes the exact model, usable ordered levels, shared neighbours or evidence basis. The old decision retires immediately. Labels and refresh dates do not count. |
| First-pass decline | The latest 10 evaluated winner jobs fall at least 10 percentage points below the saved trial rate. Switchboard reverts immediately. For a retained saved level, compare the latest 10 evaluated jobs with the preceding 20. |
| Workload mix | Total variation between the last 20 completed eligible jobs and the preceding 20 reaches 25%. This is half the sum of absolute share changes across platform, agent, size and member combinations. |
| Age | 90 full days after the last comparison closed, even with sparse traffic. |

Rolling checks use distinct attributable tasks in completion order and require full windows. Saved-level decline and workload checks use jobs since the cycle’s last close. A workload or age review retains a qualified winner until a fresh comparison starts. History records each start and stop, even without a winner. Automatic never generates extra traffic or edits the saved effort.

### All classes

At the top of **Classes**, choose a mode and review the list before confirming. This sets the default for existing and future classes. A setting you choose on an individual class is **Custom**. **Keep their settings** preserves those choices. **Set them to {Mode} too** makes them follow All classes again. Cancelling leaves everything unchanged.

Open **Experiment** or **Automatic**, including the active mode, to choose which classes follow it. **Include all** and **Exclude all** affect just their group. Only checked classes can start a new trial. If you select only waiting classes, no trial starts now. Include at least one class to confirm.

Unchecking a class makes it **Custom**. It keeps Off or Recommend and won’t start a trial when it becomes eligible. Excluding a running trial or winner that follows All classes ends the trial or restores the saved level and turns that class Off. Review **Changes** before confirming. Existing Custom classes start unchecked and keep their individual settings, including independent trials and winners. Check one to make it follow the default again, or use **Set them to {Mode} too** to include all Custom classes.

When trials are available, **Experiment** proposes the lower neighbour when possible. You can change each new pair before confirming. Saving again preserves existing trials and invalid results. **Automatic** gives standing permission to apply each trial winner without an extra click. Automatic waits for an eligible job after the catalog and capacity checks pass. The same confirmation, capacity and quality checks apply to every job.

**Analytics → Automatic changes** shows switches and reversals. **Undo** restores only the selected route’s saved level and marks the class Custom. **Stop & revert all** turns the default and every class Off, including Custom classes. Running jobs finish as they are. If a stop fails, **Still on** identifies the affected class. **Try again** retries only outstanding stops. An individual stop, Undo, a new choice on that class or a confirmed All classes change retires the old retry.

### Individual classes

For a direct Codex route, Switchboard uses the model's supported levels in the order Low, Medium, High, XHigh, Max. With all five levels, Medium can be compared with Low or High, and Max only with XHigh. With just two ordered levels each is the other's neighbour. A default, unknown rank or lone level has no comparison. Ultra can delegate work and Persistent can continue long tasks, so both are excluded.

For a direct Claude Code route or a Claude group, Switchboard reads each saved account’s catalog. Switchboard resolves aliases to an exact model and compares neighbours in Low, Medium, High, XHigh, Max order where supported. Every group member must resolve the same model and list the candidate immediately next to the saved level. Manual and Auto keep their normal account order. History labels accounts by their position in the saved group. A task that moves between accounts cannot count toward a comparison.

In two successful turns with Claude Code 2.1.348, Switchboard requested Low and Medium on the same exact model. The root assistant confirmed the model in both turns, but neither stream included `system/init.effort` or `result.effort`. A saved route, a child session and a usage summary cannot confirm what ran. Group comparisons pair jobs within each account and share one budget of 100 pairs. A capacity pause requires a fresh reading from the affected account, including its shared and matching model-family limits.

Antigravity (`agy`) supports trials on adjustable models. Switchboard reads the levels that `/effort` lists for each adjustable model. A fixed level, a default, an unknown rank or a single listed level has no comparison.

Two successful Gemini turns on agy 1.5.31 requested `high` and `xhigh` on the same model. Both streams included `init.model`, `step_update.usage.thinking_tokens` and `result.usage.thinking_tokens`. Neither reported the effort that ran. Token counts, the earlier `/model` lookup and the requested `--effort` cannot confirm execution. The available 1.5.30 records also lacked independent confirmation. History shows unconfirmed jobs separately and excludes them from suggestions.

Gemini capacity uses the **Gemini Models** pool and any shared limits. A Claude or GPT model routed through agy uses the **Claude and GPT models** pool instead. A missing pool leaves capacity unknown. Trials require a fresh reading above 20% for the selected pool and all shared limits. The existing risk acceptance and zero-credit checks still apply.

For **OpenCode Go**, Switchboard compares only neighbouring reasoning variants listed for the same `opencode-go/` model. The order is Low, Medium, High, XHigh, Max where listed. A model with Low, High and Max can compare Max only with High. Other variant IDs stay available for ordinary routing. Extra Usage must be off. The rolling, weekly and monthly windows must each report more than 20% remaining. A rate limit in any one window caps the route.

- OpenCode 1.19.5 root assistant `message.updated` events and stored assistant records agreed on `providerID`, `modelID` and `variant` at Low and Max on one exact model. Switchboard matches assistant IDs to the current user turn and checks the export against the stream. A user’s requested variant or a saved setting cannot confirm execution.
- OpenCode 2.5.1 root `session.step.started` events and the current prompt’s exported assistant records agreed on `model.providerID`, `model.id` and `model.variant` at High and Max on one exact model. OpenCode 2.7.0 reported the same fields at the same two levels. Switchboard matches the session and assistant IDs and ignores the user’s requested variant. Earlier v2 versions offer **Recommend** and **History** only. Unconfirmed levels are counted separately.

### Unconfirmed trials

Claude and agy can compare **requested** levels in Experiment and Automatic. Switchboard pins the exact model, ordered neighbours, evidence basis and accounts in saved order. Each successful root turn must accept the flag and identify the exact model. A missing version, a version change between preflight and execution, local effort override, rejected flag, inconsistent report, wrong model or missing or changed signal pauses the trial. A missing or changed version and a local override resume by themselves once a check passes. The others wait for **Resume**, and a changed signal needs a new trial. Confirmed trials (including Codex and Go) still require independent evidence of execution. A provider that supports confirmation uses it for new trials. Evidence from different bases never mixes.

Use the final root result’s current-turn `usage.thinking_tokens`, a nonnegative safe integer. Only Claude may use `usage.output_tokens` when the separate count is absent. Pin the first valid signal kind. Output length is a proxy that can reflect verbosity. Even a passing test cannot confirm executed effort.

Normal routing chooses the account first. Within each account (saved position), platform, agent and input size, fill the oldest open pair or randomize the order for a new pair. Pool these within-account pairs under one 100-pair budget. Count a pair for separation only after two distinct original jobs finish successfully on this route with valid signals. Count each original once regardless of feedback. Reservations, reruns, fixes, ambiguous chains, cancellations, reviews and errors add no samples. Assignment and quality denominators stay unchanged.

Use a one-sided [exact paired sign test](https://www.itl.nist.gov/div898/software/dataplot/refman1/auxillar/signtest.htm). H and L are the signals at the higher and lower catalog ranks, even when the saved level is higher. Across N complete pairs let w count H > L and n count H ≠ L. Under the null that the higher level wins at most half of non-ties, compute `p = sum(C(n,k), k=w..n) / 2^n` (1 when n = 0). Require **p ≤ 0.05** and **median((H − L) / max(1,L)) ≥ 0.10** before rounding. Include ties in N and the median, averaging the middle two for even N. The 10% floor rejects tiny consistent changes. The p threshold applies per check, with no adjustment for repeated checks.

Separation is pending below 10 complete pairs. From 10 onward check cumulatively at every completed pair in log order and every gate evaluation. Before the first pass, allow failures through 19. Failure at 20 or loss of either condition at any check after a pass permanently marks the trial **No clear difference**, and the saved level stays. Switchboard records the first pass and any invalidation, reverses even a manually applied level and runs the saved level. In-flight jobs can finish. History remains available. A trial with no clear difference cannot resume, take slots, suggest or apply a winner, or restart from All classes. In Experiment, confirm **Restart** on that route to try the same pair or another supported neighbour. The old result stays in the prior summary. The new trial uses a fresh ID and starts at zero without changing the class policy or any other route. A pass only unlocks the usual gates below.

For example, High can produce 27% more output at the median yet win only 13 of 20 pairs without ties. That fails the consistency check (p ≈ 0.132, with 15 wins needed). The proxy did not reliably distinguish the requested levels on that workload. It cannot tell whether internal effort differed. If the catalog offers another immediate neighbour common to every member, Automatic checks it after cooldown.

### Trial results and recovery

When trials are available, select **Experiment**, choose one neighbour and confirm **Start experiment**. Adaptive Thinking never changes models, reorders routes or requests a fallback to collect evidence. Only a route reached through ordinary routing after preflight can reserve a slot. Overrides, resumed sessions, internal jobs and handoffs (including transferred read-only context) take no trial slot. A skipped attempt reserves nothing. A started failure keeps its assignment without a replacement. Only the completing route can earn feedback, acceptance and a signal. Its cost uses that attempt’s time and tokens, plus same-job retries and linked rework counted once. A trial stops at 100 pairs or 30 days of active time, whichever comes first. Time paused for usage or checks extends the deadline up to 60 calendar days from the start. A trial that ends before 100 pairs has no winner.

Mark each finished run in **Runs**: **Worked**, **Needed fixes** (link and accept the later fix run), or **Failed**. A fix run belongs to one job. To link it to another, unlink it from the first. A linked fix counts toward time until you unlink it, even if you later mark the job **Worked**. If you clear the feedback or the evidence conflicts, First pass is Unknown: the job and its fix are left out of the totals, and the fix stays linked. **Analytics → Adaptive Thinking** shows the result. A level wins only when the trial reaches 100 pairs, feedback covers at least 90% of each level, coverage differs by 5 points or less, its first-pass rate is no lower overall or in any group of jobs with the same platform, agent (when known) and input size, the worst-case 95% gap is −5 points or better, and time per accepted job falls by at least 15%. Otherwise there's no winner. When a level wins, **Apply** it in **Analytics → Adaptive Thinking → Trial**, or choose **Set up Automatic** on the class in **Classes**. An individual Automatic opt-in requires confirmation. Only a route with its own qualifying result can switch. Manual Apply affects just that route.

**Recommend** checks the last 30 days of successful jobs on that saved route with a confirmed model and level. Comparisons stay within one class, provider, exact model and account. Group members are evaluated separately. Trial jobs, ambiguous older multi-attempt runs, handoffs and linked fixes are excluded. Older single-attempt records contribute only to primary history. Reruns of one task count once. History shows missing confirmations separately. Each neighbour must pass the quality and timing checks independently with 100 runs per level. The greatest qualifying time saving wins, with ties going to the lower level. Observational results alone can never authorize a switch. **Analytics → Adaptive Thinking → Trial** keeps the recorded provider, model and pair even after the route changes.

A cap, missing or low capacity, a changed model list, lost confirmation or a 10-point first-pass decline after 10 evaluated jobs per level pauses a trial. A job missing the evidence required by its trial is excluded without retry. The saved level applies while paused. Usage pauses and check pauses resume automatically, for both Custom classes and classes following All classes. A check pause means Switchboard couldn't confirm the trial's levels: the model list changed or couldn't be read, the CLI version was unreadable or changed during launch, or a local setting could change the level. A job that Switchboard refuses because of its own project’s Claude settings doesn’t pause the trial. Switchboard checks when routing next reaches the paused route. While Settings is running, it also checks at the reported reset and every 15 minutes. For Antigravity, scheduled usage checks use only fresh readings already in Settings, and a check pause waits for the next job. A route resumes from check pauses up to 3 times in 24 hours, then waits until the oldest of those is a day old. A first-pass decline, a different or unconfirmed model or level, a rejected level, a conflicting report and a missing token count wait for you to choose **Resume**. You can also resume a usage or check pause yourself once its checks pass.

CLI updates alone preserve active trials, applied winners, settled results and their schedules. Each pair records the checked CLI version for each root job (the executing server or version check for confirmed jobs). Unknown historical versions stay empty. Retries keep the original version. If the executable changes during launch, Switchboard refuses that attempt. The trial resumes by itself after a fresh compatible check, without downgrading.

### Recover a trial stopped by a CLI update

Preview a single primary from an explicitly named private v2 backup in the state directory.

```sh
switchboard adaptive restore --backup adaptive.json.bak-example --class coding --json
```

Add `--apply` to write. The backup must be an owner-only regular file (0600), at most 16 MiB. Preview and apply use local records only. A matching Automatic CLI stop, unchanged route and comparison, unexpired trial and matching root logs are required. A compatible Automatic successor keeps its slots and receives the old pairs with their original log coordinates. The original start and actual usage and check pauses count toward the 30 active day and 60 calendar day limits. Conflicts, including more than 100 combined pairs, exit nonzero. The report includes pair and job counts and, on a write, a private rollback filename. Repeating an included import leaves state unchanged. Dispatch still requires fresh checks.

Both kinds of resume require the original route, pair and compatible catalog, plus a fresh successful check of the same connection showing more than 20% remaining in every applicable account and model window. A failed or stale check invalidates an older reading. A reset time alone cannot resume a trial.

A later correction that disqualifies the winner withdraws the suggestion. A level you applied by hand keeps running, with a warning and **Undo**. Automatic pauses and goes back to the saved level. **Undo** restores the saved level and excludes that route from Automatic until you include it again. **Stop & revert** goes back to the saved level and turns the class Off. Changing, moving or removing a route ends that position’s trial and discards its applied level. Unchanged siblings keep their progress. A class following All classes inherits the default for the changed position. Custom Automatic keeps its policy but discards the edited binding’s trials and pin. An edited Custom Experiment stays Off even if you restore the old route.

Adaptive state lives in the private state directory as `adaptive.json`, beside `runs.jsonl`. It never changes `config.json`.

## CLI updates

Switchboard checks the installed Claude, Codex, OpenCode, and Antigravity CLI
executables used by saved accounts. It gets release versions from npm for npm
installs and native Claude installs, and from Homebrew for formulae and casks.
Antigravity reports failures through its own updater status. The **Update**
action runs the provider's updater and reports the installed version and result.
Switchboard asks for confirmation before an update to a tested major version.
Untested major upgrades show a manual command.

A failed update shows the updater's output without terminal escape codes. For
a Homebrew install, the row shows Homebrew's own error line. If the updater's
output doesn't include it, Switchboard runs `brew info` (read-only) to get it.
When Homebrew refuses a formula from an untrusted tap, the row names the tap
and offers `brew trust <tap>` to copy. Switchboard never runs `brew trust`
itself. A Homebrew update reads Homebrew's settings from the `XDG_CONFIG_HOME`
Switchboard started with (or `~/.homebrew` when it's unset), not from the
OpenCode account folder, so a tap you trust in Terminal is trusted for the
update too.

When Switchboard runs are using that provider, **Update** lists them and asks
when to update:

- **Update when runs finish** holds the update until the provider has had no
  Switchboard runs for about 30 seconds, then installs it. You can close the
  page. The row shows **Waiting**, with **Cancel** and **Update now**. The wait
  continues after the settings server restarts, but nothing is installed while
  the server is stopped.
- **Update anyway** starts now. Running tasks continue, and new attempts on the
  provider wait for the update.

**Update all** leaves a CLI with Switchboard runs waiting in the same way and
moves on to the next. A tested major version is confirmed before the wait
starts. If a different major version comes out during the wait, the wait ends
without installing it. An untested major version is never installed.

CLIs started outside Switchboard are outside this check.

## Settings server environment

`switchboard ui` keeps running after the shell or agent session that started it,
so it doesn't keep that session's environment. Before it starts listening, it
restarts itself in place (same process ID and terminal) with only these
variables:

- Account and locale: `HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `TMPDIR`,
  `TZ`, `LANG` and every `LC_*` variable.
- Where Switchboard and the provider CLIs keep config, state and sign-ins:
  `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`,
  `XDG_RUNTIME_DIR`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`.
- Network and certificates: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
  `NO_PROXY` (and their lowercase forms), `NODE_EXTRA_CA_CERTS`,
  `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_USE_ENV_PROXY`, `NODE_OPTIONS`,
  `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `HOSTALIASES`, `LOCALDOMAIN`
  and `RES_OPTIONS`. They stay so update checks work behind a proxy, and so
  the settings page can still name one that blocks MCP sign-ins.
- Platform: `__CF_USER_TEXT_ENCODING` (macOS), `WSL_DISTRO_NAME` and
  `WSL_INTEROP` (WSL), and `SystemRoot`, `windir`, `ComSpec`, `PATHEXT`,
  `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP` and `TMP` (Windows, matched
  in any case).

An empty value counts as unset. Everything else is dropped, including tokens
and keys such as `MULTICA_TOKEN`, `CLAUDE_CODE_OAUTH_*` and `*_API_KEY`. Where
the platform can't restart a process in place (Windows), Switchboard removes
the other variables from its own environment instead, so the CLIs it starts
never receive them. The provider CLIs that the settings server starts get a smaller set
again, chosen per provider. The list lives in `src/server-env.ts`.

## Settings screen integration

The package exports `loadConfig()`, `validateConfig(config)`, `saveConfig(config)`, `listModels(accountId)`, `doctor()`, `discoverAccounts(existing)`, `readRuns(limit)` and `listTemplates()`. Discovery only probes folders that already hold the CLI's own config or sign-in file. Missing config returns `null` from `loadConfig()`. Validation throws an error with a `path` property. `listTemplates()` returns one version-1 config per template and `readRuns()` returns newest first.
