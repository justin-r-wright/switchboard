import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { readFileSync } from 'node:fs';
import { fixtureLookup } from './tool-discovery.mjs';

const require = createRequire(import.meta.url);
require('node:dns/promises').lookup = async hostname => {
  assert.equal(hostname, 'registry.modelcontextprotocol.io');
  return fixtureLookup();
};
syncBuiltinESMExports();

globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  assert.equal(url.origin + url.pathname, 'https://registry.modelcontextprotocol.io/v0.1/servers');
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'error');
  assert.equal(url.searchParams.get('version'), 'latest');
  assert.equal(url.searchParams.get('limit'), '30');
  return Response.json(JSON.parse(readFileSync(process.env.TOOL_REGISTRY_FIXTURE, 'utf8')));
};
