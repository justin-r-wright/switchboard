#!/usr/bin/env node
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const dir = dirname(process.argv[1]);
const mode = readFileSync(join(dir, 'mode'), 'utf8');
const service = process.argv[4];
const account = process.argv[6];
const itemPath = (service, account) => join(dir, service === 'switchboard.mcp-key' ? `fixture-mcp-key-${account}` : 'fixture-key');
const path = itemPath(service, account);
// macOS may add this variable itself when it launches a new process.
const inherited = Object.keys(process.env).filter(name => name !== '__CF_USER_TEXT_ENCODING').sort();
if (JSON.stringify(inherited) !== JSON.stringify(['HOME', 'PATH'])) process.exit(2);
if (mode === 'hang') {
  const key = readFileSync(path, 'utf8');
  console.error(key);
  writeFileSync(join(dir, 'pid'), String(process.pid));
  // A missing timeout must fail the test even if this fixture eventually exits.
  setTimeout(() => console.log(key), 30_000);
} else if (mode === 'malformed') {
  console.error(readFileSync(path, 'utf8'));
  console.log('not-a-key');
} else if (process.argv[2] === '-i') {
  const command = readFileSync(0, 'utf8');
  const match = /^add-generic-password -U -s (switchboard\.mcp-(?:oauth|key)) -a ([a-f0-9]{64}) -l "Switchboard MCP sign-in" -X ([a-f0-9]{128})\n$/.exec(command);
  if (process.argv.length !== 3 || !match) process.exit(2);
  writeFileSync(itemPath(match[1], match[2]), Buffer.from(match[3], 'hex'));
  if (mode === 'block-write') mkdirSync(readFileSync(join(dir, 'block-target'), 'utf8'), { recursive: true, mode: 0o700 });
} else {
  try {
    if (process.argv[2] === 'find-generic-password') console.log(readFileSync(path, 'utf8'));
    else if (process.argv[2] === 'delete-generic-password') {
      if (mode === 'fail-delete') process.exit(2);
      unlinkSync(path);
    }
    else process.exit(2);
  } catch (error) { process.exit(error.code === 'ENOENT' ? 44 : 2); }
}
