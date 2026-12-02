// Recognize a small grammar of literal read commands from Claude's Bash tool.
// Anything outside this grammar goes through the ordinary side-effect checks.
const readOptions = new Map<string, Set<string>>([
  ['cat', new Set(['-b', '-n'])],
  ['head', new Set(['-n'])],
  ['tail', new Set(['-n'])],
  ['ls', new Set(['-a', '-l', '-la'])],
  ['wc', new Set(['-c', '-l', '-w'])],
  ['grep', new Set(['-F', '-i', '-l', '-n', '-r', '-rn', '-in'])],
  ['rg', new Set(['--no-config', '--files', '--fixed-strings', '--ignore-case', '--line-number', '-F', '-i', '-l', '-n'])],
]);
const commentListOptions = new Set(['--roots-only', '--summary', '--compact']);

function isRead(words: string[], multicaCli: boolean) {
  const [command, ...args] = words;
  const operands = args.map(word => /^['"]/.test(word) ? word.slice(1, -1) : word);
  if (command === '"$MULTICA_CLI_PATH"' && multicaCli) {
    const verb = operands[1] === 'comment' ? operands.slice(1, 3).join(' ') : operands[1];
    const rest = operands.slice(verb === 'comment list' ? 3 : 2);
    const options = rest.slice(1, -2);
    return operands[0] === 'issue' && ['get', 'children', 'comment list'].includes(verb) &&
      /^(?:[A-Za-z][A-Za-z0-9]*-[0-9]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(rest[0]) &&
      rest.length >= 3 && rest.at(-2) === '--output' && rest.at(-1) === 'json' &&
      (verb === 'comment list' ? options.every(option => commentListOptions.has(option)) : !options.length);
  }
  if (command === 'echo') return true;
  const options = readOptions.get(command);
  if (!options) return false;
  // Ripgrep can load options from a config file supplied by the shell.
  if (command === 'rg' && operands[0] !== '--no-config') return false;
  const endOfOptions = operands.indexOf('--');
  return operands.slice(0, endOfOptions === -1 ? undefined : endOfOptions)
    .every(arg => !arg.startsWith('-') || arg === '-' || options.has(arg));
}

export function readOnlyShell(command: string, multicaCli: boolean): boolean {
  // Quote whole arguments only. Reject expansion, concatenated quoted words,
  // pipes, redirection, scripts, and shell operators other than && and ;.
  const token = /[ \t]*(&&|;|"\$MULTICA_CLI_PATH"|'[^'\r\n]*'|"[^"\\$`\r\n]*"|[\w./:@%+,=-]+)(?=[ \t;&]|$)/gy;
  let offset = 0;
  let words: string[] = [];
  for (const match of command.matchAll(token)) {
    offset = match.index + match[0].length;
    const value = match[1];
    if (value === '&&' || value === ';') {
      if (!isRead(words, multicaCli)) return false;
      words = [];
    } else {
      // The sole expansion we accept is the daemon's CLI in command position.
      if (value === '"$MULTICA_CLI_PATH"' && words.length) return false;
      words.push(value);
    }
  }
  return offset === command.length && isRead(words, multicaCli);
}
