# Fusion

Fusion lets a class use more than one model for a job. It's off by default, and you turn it on per class.

- **Panel:** two members work on your first message at the same time. Neither sees the other's answer. The lead then gets your message and both answers, compares them, and does the job.
- **Review:** the lead does the job first. A reviewer checks the answer and the changes, then the lead fixes each problem or says why it's wrong. There is one round of fixes and no second review.

In both modes, only the lead can change files or use the class's tools.

## Turn it on

1. In settings, open the class and find **Fusion**, below its routes.
2. Choose **Panel** or **Review**. Switchboard fills the team from the class's routes, and the first route leads.
   - Panel's members are your first Claude or Codex route and the first route on the other provider.
   - Review's reviewer is your first Claude or Codex route on a different provider from the lead. If there isn't one, it's your first Claude or Codex route.
3. Select the lead, a member or the reviewer to change its account, model or thinking level. Switching between Panel and Review keeps the lead.
4. Save. To turn it off, choose **Off** and save.

The class keeps its saved routes. With Fusion on, they move below the team as **Backups** and only run, in order, if the lead is capped or down. You don't need to remove them. A route that matches the lead is marked **Same as lead** and isn't tried twice.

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

For Review, set one `reviewer` instead of `members`:

```json
"fusion": {
  "mode": "review",
  "lead": { "account": "claude", "model": "claude-opus-5-6", "effort": "high" },
  "reviewer": { "account": "codex", "model": "gpt-6.3-astra", "effort": "high" }
}
```

- Members and reviewers must use Claude or Codex, because those are the providers Switchboard can hold to read-only. Either can be a priority group.
- The lead can use any provider.
- Two seats can be the same model on the same account. They still work separately.
- Remove `fusion` to turn it off.

If the lead caps or is unavailable, the run moves through the class's saved routes in order, as usual. In Panel, the members' answers go with it. In Review, whichever route finished the work also makes the fixes.

## When the team runs

**The team runs on the first message of a conversation.** Follow-ups go to the lead alone, which already has the conversation. Their log says `solo` with the reason `Follow-up message`.

Each member or reviewer has 15 minutes.

### Panel

A member that caps, fails, times out or returns nothing is left out:

| Answers | Result in the log | What the lead gets |
| --- | --- | --- |
| Two | `full` | Your message and both answers |
| One | `partial` | Your message and one answer |
| None | `solo` | Your message, unchanged |

Cancelling stops both members, and the lead doesn't start.

### Review

The reviewer gets your message, the last 24 KiB of the lead's answer, and up to 96 KiB of Git changes since the run started, committed or not. It can read the files for the rest. New files that Git isn't tracking are listed by name. Changes you made before the run can be included, because Git can't tell them apart. In a folder without Git, the reviewer gets the answer and can read the files.

| What happens | Result in the log | What you get |
| --- | --- | --- |
| The reviewer finds no problems | `full` | The lead's first answer |
| The reviewer finds problems, or doesn't give a clear verdict | `full` | The lead's answer after fixing them |
| The reviewer caps, fails or times out | `solo` | The lead's first answer |
| The lead can't start or finish the fixes, and changed nothing | `partial` | The lead's first answer |
| The lead stops partway through the fixes | `partial` | The usual [handoff](./failover.md) to the next route, or a stop for review if it's unclear what was done |
| The lead doesn't finish its first turn | `solo` | The same as a run without Fusion |

Cancelling stops whichever model is working.

The review is another model's text, and the lead can change files. Switchboard labels it as advice to check, but that label isn't a security barrier.

### Review in Multica

The lead normally posts its result, opens the pull request and updates the issue during the job. That would happen before the review, so in Multica Switchboard asks the lead to hold those steps until its last turn.

- **The last turn always runs**, even when the reviewer finds nothing or isn't available. If the lead can't run it, the class's saved routes take over in order.
- **This is a request about order, not a permission limit.** The lead still has all its tools during the first turn and could post early. The last turn is told to check what's already been done first.

## What members and reviewers can and can't do

| | Claude | Codex |
| --- | --- | --- |
| Read and search files | Yes | Yes |
| Search the web | Yes | Only through Codex's built-in search, if it's available |
| Run commands, such as `git diff` | No | Yes, in a read-only sandbox with no network |
| Change files | No | No |
| Use the class's tools or the host's tools | No | No |
| See your personal Codex or Claude tool servers | No | No |

Members and reviewers read the same files the lead can, so what they read goes to their provider. In Review, so do the Git changes, **including any secrets in them**. If the CLI doesn't confirm its read-only limits, Switchboard stops that model and records an alarm.

They can't run the Multica CLI. For a Multica task, Switchboard gives them the issue, its parent and recent comments, up to 64 KiB. That text, and the Git changes given to a reviewer, stay out of Switchboard's logs and timelines, and neither CLI saves a member's or reviewer's conversation. An answer or a Codex error can quote them, so when a model was given either:

- Its answer goes to the lead but isn't saved, so it doesn't appear in Runs. For Review, that's any run that changed files in Git. Runs still says whether the reviewer found problems.
- A Codex failure is recorded without Codex's own error message.

The lead's own messages and tool results are recorded as in any other run, including anything they quote.

## Cost

All turns come from your subscriptions.

- **Panel** uses three turns instead of one. The lead also reads both answers. It takes as long as the slower member plus the lead.
- **Review** uses two turns when the reviewer finds nothing and three when it finds problems. In Multica it's always three. The turns run one after another, so the times add up.

To see what a run used:

- `switchboard log` shows each member's or reviewer's model, thinking level, outcome, time and tokens. Analytics counts them too.
- Multica's own token count covers only the lead.
- Adaptive Thinking skips Fusion runs. An existing trial keeps its pairs and carries on when you turn Fusion off.

## When not to use it

- Small edits and quick questions. The extra turns cost more than they add.
- Work that depends on the class's tools, such as a database or an issue tracker. Members and reviewers can't reach them.
- **Review** for work with steps you can't take back, such as sending email or deploying. Outside Multica, the lead does them before the review.
- **Review** for repositories whose changes shouldn't go to the reviewer's provider.

## Turning it off mid-conversation

Follow-ups resume the lead's session. If you turn Fusion off and the class's first saved route is a different account, the next message can start there without the earlier messages. Finish the conversation first, or make the lead your first saved route.
