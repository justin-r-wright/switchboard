#!/usr/bin/env node
import { resolve } from 'node:path';
import { usage } from './cli-usage.js';

const version = '0.1.0';

// Some agent hosts hand child processes an empty SSL_CERT_FILE. Node builds that use the system
// OpenSSL (Homebrew's) then trust no certificates, so every HTTPS request fails. Treat an empty
// path as unset before anything opens a TLS connection.
for (const name of ['SSL_CERT_FILE', 'SSL_CERT_DIR']) {
  if (process.env[name] === '') delete process.env[name];
}

function parsePort(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error('Invalid --port value: expected an integer between 1 and 65535');
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    throw new Error('Invalid --port value: expected an integer between 1 and 65535');
  }
  return port;
}

async function main(args: string[]) {
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || !command) {
    console.log(usage);
    return;
  }
  if (command === '--version') {
    console.log(`switchboard ${version}`);
    return;
  }
  if (command === 'adaptive' && rest[0] === 'restore') {
    const { restore } = await import('./adaptive-restore.js');
    const result = await restore(rest.slice(1));
    console.log(JSON.stringify(result));
    if (result.decision === 'conflict') process.exitCode = 1;
    return;
  }
  if (command === 'tools') {
    const { runToolsCli } = await import('./tool-cli.js');
    process.exitCode = await runToolsCli(rest);
    return;
  }
  if (command === 'mcp' && !rest.length) {
    const { serveToolMcp } = await import('./tool-mcp.js');
    await serveToolMcp(version);
    return;
  }
  if (command === 'ui') {
    const stop = rest[0] === '--stop' || rest.at(-1) === '--stop';
    const flags = rest[0] === '--stop' ? rest.slice(1) : stop ? rest.slice(0, -1) : rest;
    let port: number | undefined;
    if (flags.length === 1 && flags[0] === '--port') {
      throw new Error('Invalid --port value: expected an integer between 1 and 65535');
    }
    if (flags.length === 1 && flags[0].startsWith('--port=')) {
      port = parsePort(flags[0].slice('--port='.length));
    } else if (flags.length === 2 && flags[0] === '--port') {
      port = parsePort(flags[1]);
    } else if (flags.length) {
      throw new Error(usage);
    }
    if (!stop) {
      // The settings server outlives the shell or agent session that starts it, so drop that session's variables.
      const { useServerEnvironment } = await import('./server-env.js');
      useServerEnvironment();
    }
    const { startUi, stopUi } = await import('./ui/server.js');
    if (stop) await stopUi(port);
    else await startUi({ port });
    return;
  }
  if (command === 'acp' && rest.length <= 1) {
    const { serveAcp } = await import('./acp.js');
    await serveAcp(rest[0]);
    return;
  }
  if (command === 'run') {
    const [className, ...options] = rest;
    const split = options.indexOf('--');
    const flags = options.slice(0, split);
    if (!className || split < 0 || options.length !== split + 2 ||
        (flags.length !== 0 && (flags.length !== 2 || flags[0] !== '--cwd' || !flags[1]))) {
      throw new Error(usage);
    }
    const { runClass, runSignal } = await import('./router.js');
    const { allAttempts } = await import('./state.js');
    const result = await runClass(className, {
      cwd: resolve(flags[1] ?? process.cwd()), platform: 'cli', prompt: options[split + 1], signal: runSignal(),
    });
    for (const attempt of allAttempts(result.log).filter(attempt => attempt.alarm)) {
      console.error(`Switchboard alarm (${attempt.provider}/${attempt.account}): ${attempt.reason}`);
    }
    if (result.log.outcome === 'ok') console.log(result.message);
    else {
      console.error(result.message);
      process.exitCode = 1;
    }
    return;
  }
  const asJson = rest.includes('--json');
  const options = rest.filter(argument => argument !== '--json');
  if (command === 'recover' && asJson && options.length <= 1 && rest.length === options.length + 1) {
    const { recoverRuns } = await import('./state.js');
    console.log(JSON.stringify(options.length ? recoverRuns(options[0]) : recoverRuns(), null, 2));
    return;
  }
  if (command === 'doctor' && !options.length) {
    const { doctor } = await import('./index.js');
    const result = await doctor();
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else {
      for (const warning of result.warnings) console.log(`Warning: ${warning}`);
      if (!result.configured) console.log(`No config exists yet at ${result.configPath}`);
      for (const { name, host, cause, lastFailed, run, required } of result.hostTools) {
        const action = required ? ' Required by the class on Codex routes.' : '';
        console.log(`Host tool ${name}${host ? ` (${host})` : ''}: unavailable (${cause}), last failed ${lastFailed} in run ${run}. Reconnect it in the host app, then start a new turn.${action}`);
      }
      for (const { resource, names, status } of result.mcpSignIns) {
        if (status === 'sign-in-again') console.log(`MCP server ${resource ?? names.join(', ')} needs you to sign in again in Switchboard → Connect apps.`);
      }
      for (const account of result.accounts) {
        const status = account.blocked ? 'blocked' : account.usable ? 'ready' : account.reason ?? 'unavailable';
        console.log(`${account.id} (${account.provider}): ${status}; subscription: ${account.subscription ?? 'unknown'}; overage guard: ${account.overageGuard}`);
        for (const cap of account.caps) {
          const reset = cap.scope === 'blocked' ? '' : `; resets ${cap.resetAt ?? 'unknown'}`;
          console.log(`  ${cap.scope}: ${cap.reason}${reset}`);
        }
        for (const window of account.windows) console.log(`  ${window.name}: ${window.remainingPercent ?? 'unknown'}% remaining; resets ${window.resetAt ?? 'unknown'}`);
      }
    }
    return;
  }
  if (command === 'log' && (!options.length || (options.length === 2 && options[0] === '--last' && /^\d+$/.test(options[1])))) {
    const [{ readRuns }, { fusionLines }] = await Promise.all([import('./state.js'), import('./fusion.js')]);
    const runs = readRuns(options.length ? Number(options[1]) : undefined);
    if (asJson) console.log(JSON.stringify(runs, null, 2));
    else for (const run of runs) {
      console.log(`${run.started} ${run.class} (${run.platform}) ${run.outcome}`);
      if (run.build && run.outdatedBy) {
        console.log(`  Outdated Switchboard build ${run.build.slice(0, 8)}; current was ${run.outdatedBy.slice(0, 8)}`);
      }
      for (const line of fusionLines(run)) console.log(`  ${line}`);
      const tools = run.tools;
      if (tools?.class.length) {
        const details = [
          ...(tools.apps ?? []).map(({ name, apps }) => `apps ${name}: ${apps.join(', ')}`),
          ...(tools.narrowed?.length ? [`narrowed host ${tools.narrowed.join(', ')}`] : []),
          ...(tools.replaced ?? []).map(name => `replaced host ${name}`),
          ...(tools.withheld ?? []).map(({ name, cause }) => `withheld ${name}: ${cause}`),
          ...(tools.skipped ?? []).map(({ name, provider }) => `${provider} skipped ${name}`),
        ];
        console.log(`  class tools: ${tools.class.join(', ')}${details.length ? ` (${details.join('; ')})` : ''}`);
      }
      for (const attempt of run.attempts) {
        console.log(`  ${attempt.provider}/${attempt.account}/${attempt.modelRan ?? attempt.model} ${attempt.effortRan ?? attempt.effort ?? 'default'} — ${attempt.outcome}: ${attempt.reason}${attempt.resetAt ? ` (resets ${attempt.resetAt})` : ''}${attempt.handoff ? ' [hand-off]' : ''}${attempt.fusionPass ? ' [after review]' : ''}`);
        if (attempt.hostTools?.unavailable?.length) {
          const tools = attempt.hostTools.unavailable.map(tool => `${tool.name} (${tool.cause})${tool.required ? ' [required]' : ''}`);
          console.log(`    host tools unavailable: ${tools.join(', ')}`);
        }
        if (attempt.claudeUsageDiagnostic) console.log(`    Claude get_usage: ${attempt.claudeUsageDiagnostic}`);
      }
    }
    return;
  }
  if (command === 'models' && options.length === 1) {
    const { listModels } = await import('./index.js');
    const models = await listModels(options[0]);
    if (asJson) console.log(JSON.stringify(models, null, 2));
    else for (const model of models) console.log(`${model.id}\t${model.label}\t${model.efforts.join(', ') || 'default'}`);
    return;
  }
  throw new Error(usage);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Switchboard failed');
  process.exitCode = 1;
});
