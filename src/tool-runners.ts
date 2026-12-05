import { basename } from 'node:path';

type PackageEcosystem = 'npm' | 'pypi';
const exactVersion = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/;
const packageTag = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function packageSpec(ecosystem: PackageEcosystem, spec: string) {
  if (/\s/.test(spec)) return;
  const npm = ecosystem === 'npm';
  const separator = npm ? '@' : '==';
  const position = spec.lastIndexOf(separator);
  const name = position > 0 ? spec.slice(0, position) : spec;
  const tag = position > 0 ? spec.slice(position + separator.length) : undefined;
  const namePattern = npm ? /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
    : /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
  if (name.length > (npm ? 214 : 128) || !namePattern.test(name)) return;
  const pinned = tag !== undefined && tag.length <= 64 && exactVersion.test(tag);
  if (tag !== undefined && (npm ? !packageTag.test(tag) : !pinned)) return;
  return { name, spec, pinned };
}

export function parsePackageRunner([command, ...args]: string[]) {
  if (!command) return;
  const program = basename(command).toLowerCase();
  if (program !== 'npx' && program !== 'uvx') return;
  const npm = program === 'npx';
  const from = !npm && args[0] === '--from';
  const start = from ? 2 : npm && ['-y', '--yes'].includes(args[0]) ? 1 : 0;
  const position = args[start] === '--' ? start + 1 : start;
  const target = from ? args[1] : args[position];
  const pkg = target && packageSpec(npm ? 'npm' : 'pypi', target);
  if (!pkg || (from && (!args[position] || /\s/.test(args[position]) || !packageTag.test(args[position])))) return;
  return {
    ...pkg, kind: 'package' as const, target: pkg.spec,
    argv: [command, ...(npm ? ['-y'] : from ? ['--from', target] : []), '--', ...args.slice(position)],
  };
}

const shells = new Set('sh bash zsh dash fish ksh csh tcsh pwsh osascript env xargs sudo nohup'.split(' '));
const interpreters = new Set('node python python3 ruby perl php deno bun'.split(' '));
const evalFlag = /^(?:-[cep].*|--(?:eval|print)(?:=|$))/;
const containers = new Set(['docker', 'podman', 'nerdctl']);
const packagePrograms = new Set(['npx', 'uvx', 'bunx']);

export type Runner = { kind: 'package' | 'container' | 'shell' | 'program'; target: string; pinned: boolean };

export function classifyCommand([command, ...args]: [string, ...string[]], agent: boolean) {
  const executable = basename(command);
  const program = executable.toLowerCase();
  const pkg = parsePackageRunner([command, ...args]);
  const packageProgram = packagePrograms.has(program) || (program === 'pipx' && args[0] === 'run') ||
    (['pnpm', 'yarn'].includes(program) && args[0] === 'dlx');
  const interpreter = interpreters.has(program);
  const shell = shells.has(program) || (interpreter && args.some(arg => evalFlag.test(arg)));
  const script = interpreter && args.some((arg, i) => arg === '-' || !arg.startsWith('-') ||
    (arg === '--' && i + 1 < args.length) || /[\\/]/.test(arg) ||
    /^(?:-r.+|--(?:require|import|loader|experimental-loader)(?:=|$))/.test(arg));
  const container = containers.has(program);
  if (agent && packageProgram && !pkg?.pinned) return {
    reason: 'Agents can prepare packages only as `npx -y <package>@<version>` or `uvx <package>==<version>`. Paste other commands yourself in Add a tool.',
  };
  if (agent && (shell || container || script)) {
    return { reason: 'Paste shell, interpreter, or container commands yourself in Add a tool.' };
  }
  if (pkg) return {
    args: pkg.argv.slice(1), basename: basename(pkg.name), runner: { kind: pkg.kind, target: pkg.target, pinned: pkg.pinned } satisfies Runner,
  };
  if (container && args[0] === 'run') {
    // Options that take arguments consume their value before the image.
    const valueOptions = new Set(['-v', '-p', '-e', '-w', '-u', '-h', '-l', '--volume', '--mount', '--publish', '--env',
      '--workdir', '--user', '--hostname', '--label', '--name', '--network', '--entrypoint', '--env-file', '--platform']);
    let i = 1;
    while (args[i]?.startsWith('-') && args[i] !== '--') i += valueOptions.has(args[i]) ? 2 : 1;
    const image = args[args[i] === '--' ? i + 1 : i] ?? executable;
    const leaf = basename(image);
    const pinned = /@sha256:[a-fA-F0-9]{64}$/.test(image) || (leaf.includes(':') && !leaf.endsWith(':latest'));
    return { args, basename: executable, runner: { kind: 'container', target: image, pinned } satisfies Runner };
  }
  return { args, basename: executable, runner: { kind: shell || packageProgram ? 'shell' : 'program', target: executable, pinned: false } satisfies Runner };
}

export function splitCommand(input: string): string[] | undefined {
  if (/[|;&<>`]|\$\(/.test(input)) return;
  const words: string[] = [];
  let word = '';
  let open = false;
  let quote: string | undefined;
  for (let i = 0; i < input.length; i++) {
    const character = input[i];
    if (character === quote) { quote = undefined; continue; }
    if (!quote && (character === '"' || character === "'")) { quote = character; open = true; continue; }
    if (!quote && /\s/.test(character)) {
      if (open) words.push(word);
      open = false;
      word = '';
      continue;
    }
    if (character === '\\' && quote !== "'") {
      if (++i === input.length) return;
      word += input[i];
    } else word += character;
    open = true;
  }
  if (quote) return;
  if (open) words.push(word);
  return words;
}
