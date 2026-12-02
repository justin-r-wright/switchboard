# Account rotation

## Terms and risk

Priority groups rotate across **your own** subscription accounts at your own risk. Check each provider's terms before grouping accounts.

- **OpenCode Go** — OpenCode's [Terms of Service](https://opencode.ai/legal/terms-of-service) prohibit using multiple accounts to circumvent limits.
- **Antigravity** — Google's [Antigravity FAQ](https://antigravity.google/docs/faq/) and [Additional Terms of Service (§6)](https://antigravity.google/terms) permit running the unmodified `agy` CLI in headless mode (`agy -p`) from another harness. Google prohibits using Antigravity credentials outside the official runtime, repurposing the harness as a raw model proxy, and sharing, pooling, or reselling entitlements across users. Violations can result in suspension of Antigravity access. The FAQ leaves rotation among your own accounts unaddressed.
- **Claude** — Rotating your own Claude accounts is a gray area under [Anthropic's consumer terms](https://www.anthropic.com/legal/consumer-terms). Review your plan terms before grouping Claude accounts.

## Priority groups

A class route can use a named group of accounts from the same provider. Each member uses the route's model and effort. If a member hits a usage cap or temporary outage, Switchboard tries the next member, then continues with the class's remaining routes. Changes to a group take effect on the next run for every class that uses it.

Manual is the default and follows the saved member order. Set `"mode": "auto"` on a group to check quota on each run and try the member with quota left whose longest window resets soonest. Ties keep the saved order. Dragging a member to reorder it in settings switches the group back to Manual.

```json
{
  "version": 1,
  "accounts": [
    { "id": "claude-a", "provider": "claude", "home": "~/claude-a" },
    { "id": "claude-b", "provider": "claude", "home": "~/claude-b" },
    { "id": "codex-a", "provider": "codex", "home": "~/codex-a" },
    { "id": "codex-b", "provider": "codex", "home": "~/codex-b" }
  ],
  "groups": [
    { "name": "claude", "accounts": ["claude-a", "claude-b"] },
    { "name": "codex", "accounts": ["codex-a", "codex-b"], "mode": "auto" }
  ],
  "classes": [
    { "name": "planning", "routes": [
      { "group": "claude", "model": "opus", "effort": "high" },
      { "account": "codex-a", "model": "gpt-5", "effort": "high" }
    ] }
  ]
}
```
