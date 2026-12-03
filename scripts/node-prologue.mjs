// tsc keeps `#!/usr/bin/env node` on the package bins; swap in the trusted-node prologue.
import { readFileSync, writeFileSync } from 'node:fs';
import { gatewayEntries, nodePrologue } from '../dist/gateway.js';

const shebang = '#!/usr/bin/env node\n';
for (const entry of Object.values(gatewayEntries)) {
  const path = new URL(`../${entry}`, import.meta.url);
  const source = readFileSync(path, 'utf8');
  if (!source.startsWith(shebang)) throw new Error(`Expected ${shebang.trim()} at the top of ${entry}`);
  writeFileSync(path, nodePrologue + source.slice(shebang.length));
}
