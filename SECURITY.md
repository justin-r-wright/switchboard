# Security Policy

## Supported versions

Security fixes apply to the latest `main` branch and the `0.x` release line.

## Reporting a vulnerability

Please report vulnerabilities privately using GitHub's **Report a vulnerability** button on the repository's **Security** tab (private vulnerability reporting). Do not open a public issue for security reports.

## Scope

Reports covering the following areas are in scope:

- Credential handling and secret storage or forwarding
- Redaction in logs, timelines, handoffs, and shims
- Bypasses of the subscription-only and overage guards
- The local settings server (`switchboard ui`)

## Adding MCP tools

- Switchboard encrypts each saved API key with AES-256-GCM in `<state>/mcp-auth/keys/*.json`. The macOS Keychain service `switchboard.mcp-key` holds the encryption key. Any process running as your user can read both while Keychain is unlocked. Revoke an API key at the vendor. OAuth revocation is best-effort.
- Staged requests refuse redirects. Every request checks resolved addresses for blocked ranges, including link-local and cloud metadata addresses. Private or loopback access requires explicit confirmation for a URL you typed or a URL from local configuration. Agent-pasted and registry URLs must resolve to public addresses.
- Switchboard does not pin the checked address to the connection. DNS can resolve again during the connection, so the preflight check does not prevent DNS rebinding.
- Each new local command requires a trust confirmation showing its exact argv. Fixed npx and uvx forms insert `--` before the package or entry point. Agent-prepared packages must have an exact version. Prepare-only access is a product control. A same-user process can read the settings secret and call the API.

## Response timeline

Expect an acknowledgement in about 7 days on a best-effort basis.
