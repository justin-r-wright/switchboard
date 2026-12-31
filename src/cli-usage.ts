export const toolsUsage = `switchboard tools add <name|url|command> [--class <c>]... [--set <s>]... [--name <n>] [--note <text>] [--json]
  switchboard tools pending [--json]`;

export const usage = `Usage:
  switchboard run <class> [--cwd DIR] -- "<prompt>"
  switchboard acp [class]
  switchboard ui [--port N] [--stop]
  switchboard adaptive restore --backup <basename> --class <name> --json [--apply]
  switchboard doctor [--json]
  switchboard log [--last N] [--json]
  switchboard recover [<run-id>] --json
  switchboard models <account> [--json]
  ${toolsUsage}
  switchboard mcp`;
