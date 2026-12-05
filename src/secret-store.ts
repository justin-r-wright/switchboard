import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';

export type SecretStore = {
  getKey(id: string): Promise<Buffer | undefined>;
  setKey(id: string, key: Buffer): Promise<void>;
  deleteKey(id: string): Promise<void>;
};

export class SecretStoreError extends Error {
  readonly code = 'keychain_unavailable';

  constructor() {
    super('keychain_unavailable');
  }
}

export function keychainStore({ securityPath = '/usr/bin/security', timeoutMs = 5000,
  service = 'switchboard.mcp-oauth' }: { securityPath?: string; timeoutMs?: number;
  service?: 'switchboard.mcp-oauth' | 'switchboard.mcp-key' } = {}): SecretStore {
  const validate = (id: string) => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new SecretStoreError();
  };

  function run(args: string[], input?: string, allowMissing = false): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(securityPath, args, {
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          env: { HOME: userInfo().homedir, PATH: '/usr/bin:/bin' },
        });
      } catch {
        reject(new SecretStoreError());
        return;
      }
      let failed = false;
      let stdout = Buffer.alloc(0);
      let stderrSize = 0;
      const abort = () => {
        failed = true;
        child.kill('SIGKILL');
      };
      const timer = setTimeout(abort, timeoutMs);
      child.stdout!.on('data', (chunk: Buffer) => {
        if (stdout.length + chunk.length > 4096) abort();
        else stdout = Buffer.concat([stdout, chunk]);
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderrSize += chunk.length;
        if (stderrSize > 4096) abort();
      });
      child.on('error', () => { failed = true; });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (failed || signal || (code !== 0 && !(allowMissing && code === 44))) reject(new SecretStoreError());
        else resolve(code === 44 ? undefined : stdout.toString('utf8'));
      });
      if (child.stdin) {
        child.stdin.on('error', abort);
        child.stdin.end(input);
      }
    });
  }

  async function getKey(id: string) {
    validate(id);
    const value = await run(['find-generic-password', '-s', service, '-a', id, '-w'], undefined, true);
    if (value === undefined) return;
    if (!/^[0-9a-f]{64}(?:\n)?$/i.test(value) || value.length > 65) throw new SecretStoreError();
    return Buffer.from(value.trim(), 'hex');
  }

  return {
    getKey,
    async setKey(id, key) {
      validate(id);
      if (key.length !== 32) throw new SecretStoreError();
      const encoded = Buffer.from(key.toString('hex'), 'ascii').toString('hex');
      await run(['-i'], `add-generic-password -U -s ${service} -a ${id} -l "Switchboard MCP sign-in" -X ${encoded}\n`);
      // Interactive security can exit successfully even when its command fails.
      const saved = await getKey(id);
      if (!saved?.equals(key)) throw new SecretStoreError();
    },
    async deleteKey(id) {
      validate(id);
      await run(['delete-generic-password', '-s', service, '-a', id], undefined, true);
    },
  };
}
