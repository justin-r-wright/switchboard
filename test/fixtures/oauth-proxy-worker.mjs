import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { runProxy } = await import(pathToFileURL(process.argv[2]));
const env = process.env;
const store = {
  async getKey(id) {
    const keys = JSON.parse(readFileSync(join(dirname(env.XDG_STATE_HOME), 'fixture-keys.json'), 'utf8'));
    return keys[id] && Buffer.from(keys[id], 'hex');
  },
  async deleteKey() { throw new Error('Unexpected credential removal'); },
};
await runProxy({ stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
  url: env.SWITCHBOARD_MCP_URL, name: env.SWITCHBOARD_MCP_NAME, headers: env.SWITCHBOARD_MCP_HEADERS, store, fetch, env });
