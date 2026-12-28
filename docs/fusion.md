# Fusion

Fusion lets a class ask two models for advice before a third does the work. It's off by default, and you turn it on per class.

In **Panel** mode, two members work on your first message at the same time. Neither sees the other's answer. The lead then gets your message and both answers, compares them, and does the job. Only the lead can change files or use the class's tools.

## Turn it on

1. In settings, open the class and find **Fusion**, below its routes.
2. Choose **Panel**. Switchboard fills the team from the class's routes: the first route leads, and the members are your first Claude or Codex route and the first route on the other provider.
3. Select Member A, Member B or the lead to change its account, model or thinking level.
4. Save. To turn it off, choose **Off** and save.

The class keeps its saved routes, which become the lead's backups. A route that matches the lead is marked **Same as lead** and isn't tried twice.

You can also add `fusion` to a class in `config.json`:

```json
{
  "name": "review",
  "routes": [{ "account": "claude", "model": "claude-opus-5-6", "effort": "high" }],
  "fusion": {
    "mode": "panel",
    "lead": { "account": "claude", "model": "claude-opus-5-6", "effort": "high" },
    "members": [
      { "account": "claude", "model": "claude-opus-5-6", "effort": "high" },
      { "account": "codex", "model": "gpt-6.3-astra", "effort": "high" }
    ]
  }
}
```

- Members must use Claude or Codex, because those are the providers Switchboard can hold to read-only. A member can be a priority group on either one.
- The lead can use any provider.
- Both members can be the same model. They still work separately.
- Remove `fusion` to turn it off.

If the lead caps or is unavailable, the run moves through the class's saved routes in order, as usual. The members' answers go with it.

## When the team runs

**The team runs on the first message of a conversation.** Follow-ups go to the lead alone, which already has the conversation. Their log says `solo` with the reason `Follow-up message`.

Each member has 15 minutes. A member that caps, fails, times out or returns nothing is left out:

| Answers | Result in the log | What the lead gets |
| --- | --- | --- |
| Two | `full` | Your message and both answers |
| One | `partial` | Your message and one answer |
| None | `solo` | Your message, unchanged |

Cancelling stops both members, and the lead doesn't start.

## What members can and can't do

| | Claude member | Codex member |
| --- | --- | --- |
| Read and search files | Yes | Yes |
| Search the web | Yes | Only through Codex's built-in search, if it's available |
| Run commands | No | Yes, in a read-only sandbox with no network |
| Change files | No | No |
| Use the class's tools or the host's tools | No | No |
| See your personal Codex or Claude tool servers | No | No |

Members read the same files the lead can, so what they read goes to their provider. If the CLI doesn't confirm its read-only limits, Switchboard stops that member and records an alarm.

Members can't run the Multica CLI. For a Multica task, Switchboard gives them the issue, its parent and recent comments, up to 64 KiB. That text stays out of Switchboard's logs and timelines. A member's answer or a Codex error can quote it, so for these runs:

- The members' answers go to the lead but aren't saved, so they don't appear in Runs.
- A Codex failure is recorded without Codex's own error message.

The lead's own messages and tool results are recorded as in any other run, including any issue text in them.

## Cost

A Panel run uses three turns instead of one, all from your subscriptions. The lead also reads both answers. It takes as long as the slower member plus the lead.

- `switchboard log` shows each member's model, thinking level, outcome, time and tokens. Analytics counts them too.
- Multica's own token count covers only the lead.
- Adaptive Thinking skips Fusion runs. An existing trial keeps its pairs and carries on when you turn Fusion off.

## When not to use it

- Small edits and quick questions. The extra turns cost more than they add.
- Work that depends on the class's tools, such as a database or an issue tracker. Members can't reach them.

## Turning it off mid-conversation

Follow-ups resume the lead's session. If you turn Fusion off and the class's first saved route is a different account, the next message can start there without the earlier messages. Finish the conversation first, or make the lead your first saved route.
