import { object } from './config.js';
import { readOnlyShell } from './shell-reads.js';
import type { ToolEvent } from './types.js';

const readTools = new Set(['read', 'readfile', 'glob', 'grep', 'webfetch', 'websearch', 'list', 'listfiles', 'search', 'searchfiles', 'viewfile', 'viewfileoutline', 'grepsearch', 'listdirectory', 'viewcodeitem', 'searchweb', 'readurlcontent']);
const writeTools = new Set(['edit', 'multiedit', 'write', 'apply_patch', 'applypatch', 'notebookedit', 'writefile', 'replacetext', 'replacefilecontent', 'multireplacefilecontent']);
const shellTools = new Set(['bash', 'shell', 'exec_command', 'commandexecution', 'run_command', 'runcommand', 'terminal', 'terminalexec']);
const safe = [
  'ls', 'cat', 'head', 'tail', 'rg', 'grep', 'find', 'wc', 'diff',
  'git status', 'git diff', 'git log', 'git show', 'git add', 'git commit', 'git switch', 'git checkout -b', 'git restore',
  ...['npm', 'pnpm', 'yarn'].flatMap(tool => ['test', 'run', 'ci', 'install'].map(command => `${tool} ${command}`)),
  ...['build', 'test', 'check', 'clippy', 'fmt'].map(command => `cargo ${command}`),
  'go build', 'go test', 'go vet', 'pytest', 'tsc', 'eslint', 'prettier', 'make test',
];
const quotedShellText = /'[^']*'|"(?:[^"\\$`]|\\.)*"/g;
const shellWord = new RegExp(`(?:${quotedShellText.source}|[^\\s'"])+`, 'g');

// A wrapper shell from Codex supplies the command as the final argv element.
// Classify only simple commands. Shell substitutions, chaining and redirection
// can launch a separate program even if the prefix is on the allowlist.
function commandEffect(command: string, safeCommands: string[]): 'local' | 'uncertain' {
  const simple = command.replace(quotedShellText, ' ');
  if (/[*?\[]/.test(simple)) return 'uncertain';
  if (safeCommands.includes(command)) return 'local';
  if (/[|;&<>`$\\\n\r()'"]/.test(simple)) return 'uncertain';
  if (/^find\s/.test(simple) && /(?:^|\s)-(?:exec(?:dir)?|ok(?:dir)?|delete|fprint(?:f|0)?|fls)(?:\s|$)/.test(simple)) return 'uncertain';
  if (/^git\s/.test(simple) && /(?:^|\s)--(?:ext-diff|output)(?:\s|=|$)/.test(simple)) return 'uncertain';
  // A Codex wrapper can leave leading whitespace in its shell script.
  // Inspect whole shell words because preprocessor options can be quoted too.
  if (/^rg\s/.test(simple.trimStart()) && command.match(shellWord)?.some(word =>
    /^--pre(?:-glob)?(?:=|$)/.test(word.replace(quotedShellText, quoted => quoted.slice(1, -1))),
  )) return 'uncertain';
  const normalized = simple.trim().replace(/\s+/g, ' ');
  return [...safe, ...safeCommands].some(prefix => normalized === prefix || normalized.startsWith(prefix + ' '))
    ? 'local' : 'uncertain';
}

export function sideEffect(tool: ToolEvent, safeCommands: string[] = [], multicaCli = false) {
  const name = tool.name.toLowerCase();
  const args = object(tool.input);
  const raw = tool.command ?? args.command ?? args.CommandLine ?? args.cmd;
  let command = typeof raw === 'string' ? raw.trim() : undefined;
  if (command && tool.providerKind === 'codex') {
    const wrapped = /^(?:\S*\/)?(?:bash|zsh|sh) -[a-z]*c (['"])([\s\S]*)\1$/.exec(command);
    if (wrapped) command = wrapped[2];
  }
  const action = command ?? tool.name;
  if (tool.providerKind === 'claude' && !tool.verifiedCompletion) return { effect: 'uncertain', action } as const;
  if (tool.providerKind === 'claude' && tool.name === 'Bash' && command && readOnlyShell(command, multicaCli)) {
    return { effect: 'none', action } as const;
  }
  if (readTools.has(name) || tool.providerKind === 'webSearch') return { effect: 'none', action } as const;
  if (writeTools.has(name)) return { effect: 'local', action } as const;
  if (command && shellTools.has(name)) return { effect: commandEffect(command, safeCommands), action };
  return { effect: safeCommands.includes(tool.name) ? 'local' : 'uncertain', action } as const;
}

export function reviewAction(tool: ToolEvent) {
  if (shellTools.has(tool.name.toLowerCase())) return 'Shell command';
  if (tool.providerKind === 'claude' && !tool.verifiedCompletion) return 'Tool with unverified completion';
  return 'Unclassified tool';
}
