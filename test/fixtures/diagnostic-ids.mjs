import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';

// Give each diagnostic subprocess its own UUID sequence so short privacy
// fragments can't match unrelated random identifiers.
let serial = 0;
const processId = String(process.pid).padStart(8, '0');
crypto.randomUUID = () => {
  const suffix = String(++serial).padStart(4, '0');
  return `00000000-0000-4000-8000-${processId}${suffix}`;
};
syncBuiltinESMExports();
