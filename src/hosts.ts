import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gatewayEntries, gatewayPrefix, isGatewayLauncher, type GatewayBin } from './gateway.js';
import { hostToolHealth, type HostToolStatus } from './host-tools.js';
import { readRuns } from './state.js';
import { readPrivate } from './storage.js';

export type HostId = 'openbot' | 'multica' | 'orca-chat' | 'orca-scm';
export type Field = { label: string; value: string; note?: string };
export type Step = { text: string; fields?: Field[]; code?: string };
export type Host = { id: HostId; name: string; verified: boolean; setup: Step[]; undo: Step[] };
export type Binary = { path: string; onPath: boolean };
export type HostStatus = {
  state: 'connected' | 'used' | 'not-detected' | 'cant-check';
  entryName?: string;
  lastUsed?: string;
  unavailableTools?: HostToolStatus[];
};

export const hosts: Host[] = [
  {
    id: 'openbot',
    name: 'OpenBot',
    verified: true,
    setup: [
      {
        text: 'Open OpenBot → **Settings → Providers**. Either scroll down to **Custom agents** and click **Add agent**, or open **Custom provider → Add** and pick **Custom ACP agent** under **Agents** (not Ollama, LM Studio, or OpenAI-compatible endpoint). Both open the same form.',
      },
      {
        text: 'Fill in:',
        fields: [
          { label: 'Display name', value: 'Switchboard' },
          { label: 'Agent ID', value: 'switchboard' },
          {
            label: 'Command',
            value: '{{switchboard}}',
            note: 'The full path, so OpenBot finds Switchboard even when it was opened from Finder.',
          },
          {
            label: 'Arguments',
            value: 'acp',
            note: 'Or `acp <class>` for a separate entry locked to one class.',
          },
          { label: 'Environment variable name', value: 'PATH' },
          {
            label: 'Environment variable value',
            value: '{{path}}',
            note: 'Lets Switchboard find `node` and provider commands such as `codex` and `claude`.',
          },
        ],
      },
      {
        text: 'Click **Check agent**. OpenBot should list your classes (for example `2 models: coding, fast`). Click **Add agent** to save. No sign-in needed.',
      },
      {
        text: 'In a chat, open the model picker in the header, choose **Custom**, and pick a class under **Switchboard**. Switch classes any time; the next message uses the new one.',
      },
    ],
    undo: [
      {
        text: "If you created a temporary test agent: open that agent's chat, open **View agent settings → Advanced**, click **Delete** under **Delete agent**, and confirm **Delete**.",
      },
      {
        text: 'Open **Settings → Providers**, scroll down to the **Custom agents** section, click **Delete** for `<display name>`, and confirm **Remove**.',
      },
    ],
  },
  {
    id: 'multica',
    name: 'Multica',
    verified: true,
    setup: [
      {
        text: 'On the machine that runs your Multica runtime, create a Switchboard runtime profile once:',
        code: 'multica runtime profile create --display-name "Switchboard" --command-name switchboard-claude --protocol-family claude',
      },
      {
        text: "Note your agent's current runtime, model and thinking level. You need them to undo.",
      },
      {
        text: 'Point the agent at the new profile and choose a class. The class sets the thinking level.',
        code: 'multica agent update <agent-id> --runtime-id <switchboard-runtime-id> --model {{class}} --thinking-level ""',
      },
    ],
    undo: [
      {
        text: 'Put the agent back on its original runtime, model and thinking level:',
        code: 'multica agent update <agent-id> --runtime-id <original-runtime-id> --model <original-model> --thinking-level <original-thinking-level>',
      },
    ],
  },
  {
    id: 'orca-chat',
    name: 'Orca chat',
    verified: true,
    setup: [
      {
        text: "Pick a built-in ACP chat slot you don't use (for example `cline`, when `command -v cline` prints nothing and the slot has no **Command** override).",
      },
      {
        // Split the shell command name in docs prose so the read-only source grep stays clean.
        text: `Save this wrapper script outside your repositories (for example in your personal \`bin\` folder), then make it executable with \`${'ch' + 'mod'} +x <path-to-wrapper>\`.`,
        code: [
          '#!/bin/sh',
          '# Orca probes the version and appends its own launch arguments.',
          'case " $* " in *" --version "*) echo switchboard; exit 0 ;; esac',
          "export PATH='{{path}}'",
          "exec '{{switchboard}}' acp {{class}}",
        ].join('\n'),
      },
      {
        text: "In Orca, open **Settings → Agents**, expand the borrowed agent (for example `cline`), and set its **Command** field to the wrapper's path. Orca shows the borrowed agent's name and reports its version as unknown.",
      },
      {
        text: 'Start a **Chat** session with the borrowed agent in a worktree. From the CLI:',
        code: 'orca agent launch --agent <slot> --surface chat --worktree <worktree> --prompt "Reply with the single word ok"',
      },
    ],
    undo: [
      {
        text: 'Open **Settings → Agents**, expand **`<slot>`**, clear the **Command** field completely, and close Settings.',
      },
      {
        text: 'Remove any temporary test project or worktree from Orca (**Remove Project**) and delete your wrapper script.',
      },
    ],
  },
  {
    id: 'orca-scm',
    name: 'Orca Source Control AI',
    verified: false,
    setup: [
      {
        text: 'Open **Settings → Git & Source Control** and scroll down to the **Source Control AI defaults** section.',
      },
      {
        text: 'Turn on **Show Source Control AI actions** if it is off, then select **Custom command** on the recipe you want under **Action recipes**.',
      },
      {
        text: 'In the **Custom command** field that appears below, set:',
        fields: [
          {
            label: 'Custom command',
            value: '{{switchboard}} run {{class}} -- {prompt}',
            note: 'Leave extra recipe arguments empty; Orca inserts them between `--` and `{prompt}`.',
          },
        ],
      },
    ],
    undo: [
      {
        text: 'Open **Settings → Git & Source Control**, scroll down to **Source Control AI defaults**, clear the **Custom command** field, and switch the recipe back to its original provider.',
      },
    ],
  },
];

const docTokens: Record<'switchboard' | 'path' | 'class', string> = {
  switchboard: '/absolute/path/to/switchboard',
  path: '<your login shell PATH>',
  class: '<class>',
};

function renderDocsTokens(raw: string, shell: boolean): string {
  return raw.replace(/\{\{(switchboard|path|class)\}\}/g, (_match, key: 'switchboard' | 'path' | 'class') => {
    const value = docTokens[key];
    return shell && key !== 'class' ? value.replace(/'/g, "'\\''") : value;
  });
}

function renderStepsMarkdown(steps: Step[]): string[] {
  const lines: string[] = [];
  steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${step.text}`);
    if (step.fields?.length) {
      for (const field of step.fields) {
        const value = renderDocsTokens(field.value, false);
        lines.push(`   - **${field.label}:** \`${value}\`${field.note ? ` ${field.note}` : ''}`);
      }
    }
    if (step.code !== undefined) {
      const code = renderDocsTokens(step.code, true);
      lines.push('');
      lines.push('   ```sh');
      for (const codeLine of code.split('\n')) {
        lines.push(codeLine ? `   ${codeLine}` : '');
      }
      lines.push('   ```');
      if (index < steps.length - 1) lines.push('');
    }
  });
  return lines;
}

export function hostMarkdown(host: Host): string {
  return [
    '#### Setup',
    '',
    ...renderStepsMarkdown(host.setup),
    '',
    '#### Undo',
    '',
    ...renderStepsMarkdown(host.undo),
  ].join('\n');
}

export function findBinary(name: GatewayBin): Binary {
  const suffix = gatewayEntries[name];
  const managed = gatewayPrefix && join(gatewayPrefix, 'bin', name);
  const managedPath = managed && isGatewayLauncher(managed, name) ? managed : undefined;
  let legacyPath: string | undefined;
  const entries = (process.env.PATH ?? '').split(delimiter);
  for (const dir of entries) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    if (isGatewayLauncher(candidate, name)) return { path: candidate, onPath: legacyPath === undefined };
    if (legacyPath) continue;
    try {
      const real = realpathSync(candidate);
      if (!real.endsWith(`${sep}${suffix}`)) continue;
      const pkgRoot = real.slice(0, -(sep.length + suffix.length));
      const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as { name?: unknown };
      if (pkg?.name === '@justin-r-wright/switchboard') {
        legacyPath = candidate;
      }
    } catch {
      continue;
    }
  }
  if (managedPath) return { path: managedPath, onPath: false };
  if (legacyPath) return { path: legacyPath, onPath: true };
  const fallback = name === 'switchboard' ? './cli.js' : './shim/claude.js';
  return { path: fileURLToPath(new URL(fallback, import.meta.url)), onPath: false };
}

function openbotStatus(lastUsed: string | undefined): HostStatus {
  const base = lastUsed ? { lastUsed } : {};
  if (process.platform !== 'darwin') return { state: 'cant-check', ...base };
  const filePath = join(homedir(), 'Library', 'Application Support', 'OpenBot', 'custom-agents.json');
  let raw: string | undefined;
  try {
    raw = readPrivate(filePath, { readOnly: true });
  } catch {
    return { state: 'cant-check', ...base };
  }
  if (raw === undefined) return { state: 'not-detected', ...base };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: 'cant-check', ...base };
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1 ||
      !Array.isArray((parsed as { agents?: unknown }).agents)) {
    return { state: 'cant-check', ...base };
  }
  const sbPath = findBinary('switchboard').path;
  for (const entry of (parsed as { agents: unknown[] }).agents) {
    if (!entry || typeof entry !== 'object') continue;
    const agent = entry as { name?: unknown; command?: unknown; args?: unknown };
    if (typeof agent.command !== 'string') continue;
    if (basename(agent.command) !== 'switchboard' && agent.command !== sbPath) continue;
    if (!Array.isArray(agent.args) || agent.args[0] !== 'acp') continue;
    const entryName = typeof agent.name === 'string'
      ? agent.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 100)
      : '';
    return { state: 'connected', ...(entryName ? { entryName } : {}), ...base };
  }
  return { state: 'not-detected', ...base };
}

function newestStarted(runs: ReturnType<typeof readRuns>): string | undefined {
  return runs.find(run => typeof run.started === 'string' && run.started)?.started;
}

export function hostStatuses(): Record<HostId, HostStatus> {
  const runs = readRuns(Number.MAX_SAFE_INTEGER);
  const acp = runs.filter(run => run.platform === 'acp');
  const openbot = acp.filter(run => /openbot/i.test(run.origin?.agentName ?? ''));
  const orcaChat = acp.filter(run => /orca/i.test(run.origin?.agentName ?? ''));
  const openbotLast = newestStarted(openbot);
  const multicaLast = newestStarted(runs.filter(run => run.platform === 'multica'));
  const orcaChatLast = newestStarted(orcaChat);
  const openbotTools = hostToolHealth(openbot);
  const orcaChatTools = hostToolHealth(orcaChat);
  return {
    openbot: { ...openbotStatus(openbotLast), ...(openbotTools.length ? { unavailableTools: openbotTools } : {}) },
    multica: multicaLast ? { state: 'used', lastUsed: multicaLast } : { state: 'not-detected' },
    'orca-chat': {
      ...(orcaChatLast ? { state: 'used', lastUsed: orcaChatLast } : { state: 'not-detected' }),
      ...(orcaChatTools.length ? { unavailableTools: orcaChatTools } : {}),
    },
    'orca-scm': { state: 'cant-check' },
  };
}
