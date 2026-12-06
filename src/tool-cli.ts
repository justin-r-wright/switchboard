import { parseArgs } from 'node:util';
import { settingsSnapshot } from './config.js';
import { listToolAdds, prepareToolAdd, ToolAddError, type ToolAddDeps } from './tool-adds.js';
import { agentView, toolAddErrorMessage, toolAddSummary, waitingToolAdds } from './tool-agent-view.js';

export const toolsUsage = `switchboard tools add <name|url|command> [--class <c>]... [--set <s>]... [--name <n>] [--note <text>] [--json]
  switchboard tools pending [--json]`;

export async function runToolsCli([command, ...args]: string[], deps: ToolAddDeps = {}): Promise<number> {
  if (command === '--help' || command === '-h') {
    console.log(toolsUsage);
    return 0;
  }
  if (command === 'pending' && (args.length === 0 || (args.length === 1 && args[0] === '--json'))) {
    let adds;
    try { adds = waitingToolAdds(listToolAdds(deps)); }
    catch {
      console.error('Could not read waiting adds.');
      return 5;
    }
    if (args.length) console.log(JSON.stringify(adds));
    else if (adds.length) for (const add of adds) console.log(toolAddSummary(add));
    else console.log('No tools waiting to add.');
    return 0;
  }
  if (command !== 'add') {
    console.error(toolsUsage);
    return 5;
  }

  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: {
        class: { type: 'string', multiple: true }, set: { type: 'string', multiple: true },
        name: { type: 'string' }, note: { type: 'string' }, json: { type: 'boolean' },
      },
    });
    if (positionals.length !== 1) throw new ToolAddError(400, 'invalid_input');
    const targets = { classes: values.class ?? [], sets: values.set ?? [] };
    const add = agentView(await prepareToolAdd(positionals[0], {
      origin: 'cli', name: values.name, note: values.note, targets,
    }, deps));
    console.log(values.json ? JSON.stringify(add) : toolAddSummary(add));
    if (add.status === 'not-found') return 3;
    if (add.status === 'failed') return 5;
    const sets = settingsSnapshot({ readOnly: true }).config.toolSets ?? [];
    for (const set of add.targets.sets) {
      if (!sets.some(existing => existing.name === set)) console.error(`${set} will be created when you add it.`);
    }
    return 0;
  } catch (error) {
    const refusal = error instanceof ToolAddError;
    console.error(refusal ? toolAddErrorMessage(error) : 'Could not prepare a tool add. Check the usage and your Switchboard configuration.');
    if (refusal && error.code === 'unknown_class') return 2;
    if (refusal && error.code === 'limit') return 4;
    return 5;
  }
}
