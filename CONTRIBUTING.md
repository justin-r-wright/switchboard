# Contributing

## Development setup

```sh
npm ci
npm run lint
npm test
```

The test suite uses fake provider CLIs in `test/fake-cli/` and never needs real provider subscriptions.
It runs up to four test files at a time because many fixtures launch their own subprocesses.

## Project rules

- Keep the zero-runtime-dependency posture (`dependencies` must stay empty in `package.json`).
- Do not add API-key billing or paid overage paths. Every route must stay on subscription sign-ins without paid overage.
- Do not put personal data (home-directory paths, personal account names, email addresses, workspace IDs, or private issue links) in tracked files. `test/hygiene.test.mjs` enforces this on staged and tracked files.

## Pull requests

Open one PR per change, and include tests covering the behavior you added or fixed.
