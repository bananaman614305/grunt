import * as squireConnect from './squire-connect.js';
import { DeclarativeApi } from './declarative-api.js';
import { RUNCRATE_BILLING_ORIGIN, RUNCRATE_DEEPSEEK, RUNCRATE_ORIGIN, RuncrateVerificationError, readRuncrateGrant, writeRuncrateGrant, readZroGrant, writeZroGrant } from './fixtures/compatible-api.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BeatAPI, BEATAPI_MODEL, BEATAPI_MODELS, BEATAPI_ORIGIN, beatapiGrantPath, readBeatAPIGrant, writeBeatAPIGrant } from './beatapi.js';
import type { BeatAPIGrant } from './beatapi.js';
import { setupBeatAPI } from './beatapi-setup.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { DiagnosticsStore } from './diagnostics.js';
import { withDiagnosticContext } from './diagnostic-types.js';
import { readFreeApiGrant } from './free-api.js';
import {
  Pollinations,
  POLLINATIONS_MODEL,
  POLLINATIONS_ORIGIN,
  POLLINATIONS_RETURNED_MODEL,
  pollinationsGrantPath,
  readPollinationsGrant,
  writePollinationsGrant
} from './pollinations.js';
import type { PollinationsGrant } from './pollinations.js';
import { setupPollinations } from './pollinations-setup.js';
import { materializeDirectGrant, readPrivateProviderGrant, validatePinnedProviderGrant, writePrivateProviderGrant } from './provider-grant.js';
import { BrowserSquire, setup, setupProviders } from './setup.js';
import { wizard } from './wizard.js';
import { SQUIRE_EGRESS_ORIGIN } from '../registry.js';
import {
  credentialFingerprint,
  deleteVaultEntry,
  listVaultEntries,
  providerAllowedRequestOrigins,
  readTerminalVaultKey,
  readVaultEntry,
  readVaultEnvGrant,
  readVaultGrant,
  redactVaultSecrets,
  validateDirectOrigin,
  validateProviderEndpoint,
  validateProviderRequestUrl,
  validateVerificationOrigin,
  vaultEnvKeyName,
  vaultLockPath,
  vaultPath,
  withVaultLock,
  writeVaultEntry
} from './vault.js';
import { vaultCommand } from './vault-cli.js';

const execFileAsync = promisify(execFile);

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-vault-test-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it('releases a stored terminal key only to the matching app and pinned package version', async () => {
  const unpinned = { type: 'npm', package: '@ccode-si/cli', bin: 'ccode' } as const;
  const installer = { ...unpinned, version: '1.12.3' } as const;
  const api_key = 'local-terminal-fixture-key';
  vi.stubEnv('GRUNT_VAULT_CCODE_KEY', 'environment-fixture-key');
  await expect(readTerminalVaultKey('ccode', 'ccode', installer, directory)).resolves.toBeUndefined();
  await writeVaultEntry('ccode', { api_key }, directory);
  await expect(readTerminalVaultKey('ccode', 'ccode', installer, directory)).resolves.toBe(api_key);
  await expect(readTerminalVaultKey('ccode', 'ccode', unpinned, directory)).rejects.toThrow('is not authorized');
  await expect(readTerminalVaultKey('ccode', 'ccode', { ...installer, version: '1.12.2' }, directory)).rejects.toThrow('is not authorized');
  await expect(readTerminalVaultKey('other', 'ccode', installer, directory)).rejects.toThrow('is not authorized');
  await expect(readTerminalVaultKey('ccode', 'ccode', { ...installer, package: 'other' }, directory)).rejects.toThrow('is not authorized');
});

async function startFakeUpstream(
  handler: (req: { method: string; url: string; authorization: string | undefined; body: string }) => { status?: number; headers?: Record<string, string>; body: unknown }
) {
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const url = req.url ?? '/';
      const method = req.method ?? 'GET';
      const authorization = req.headers.authorization;
      seen.push({ method, url, authorization });
      const reply = handler({ method, url, authorization, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...reply.headers });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  };
}

function directBridgeFetcher(expectedOrigin: string, localServerOrigin: string): typeof fetch {
  return async (input, init) => {
    const requested = String(input);
    const parsed = new URL(requested);
    expect(parsed.origin).toBe(expectedOrigin);
    expect(requested).not.toContain('trusty-squire-api.fly.dev');
    return fetch(`${localServerOrigin}${parsed.pathname}${parsed.search}`, init);
  };
}

it('stores local vault entries with 0700 dir, 0600 file, atomic writes, and serialized updates', async () => {
  const nested = join(directory, 'private-config');
  await Promise.all([
    writeVaultEntry('beatapi', { api_key: 'sk-beatapi-synthetic-secret-1', source: 'local' }, nested),
    writeVaultEntry('pollinations', { api_key: 'sk-pollinations-synthetic-secret-2', source: 'import' }, nested),
    writeVaultEntry('darus', { api_key: 'sk-darus-synthetic-secret-3', source: 'squire' }, nested)
  ]);

  expect((await stat(nested)).mode & 0o777).toBe(0o700);
  expect((await stat(vaultPath(nested))).mode & 0o777).toBe(0o600);
  expect((await stat(vaultLockPath(nested))).mode & 0o777).toBe(0o600);
  expect((await readdir(nested)).sort()).toEqual(['.vault-lock.db', 'vault.json']);

  expect(await readVaultEntry('beatapi', nested)).toMatchObject({
    api_key: 'sk-beatapi-synthetic-secret-1',
    origin: BEATAPI_ORIGIN,
    source: 'local'
  });
  expect(await readVaultEntry('pollinations', nested)).toMatchObject({
    api_key: 'sk-pollinations-synthetic-secret-2',
    origin: POLLINATIONS_ORIGIN,
    source: 'import'
  });
  expect(await readVaultEntry('darus', nested)).toMatchObject({
    api_key: 'sk-darus-synthetic-secret-3',
    origin: 'https://gtw.ai.id',
    source: 'squire'
  });

  // Listing returns metadata only and never exposes secrets.
  const summaries = await listVaultEntries(nested, {});
  expect(summaries.map(item => item.provider)).toEqual(['beatapi', 'darus', 'pollinations']);
  const serialized = JSON.stringify(summaries);
  expect(serialized).not.toContain('sk-beatapi-synthetic-secret-1');
  expect(serialized).not.toContain('sk-pollinations-synthetic-secret-2');
  expect(serialized).not.toContain('sk-darus-synthetic-secret-3');

  expect(await deleteVaultEntry('darus', nested)).toBe(true);
  expect(await deleteVaultEntry('darus', nested)).toBe(false);
  expect(await readVaultEntry('darus', nested)).toBeUndefined();
});

it('keeps other local keys usable when a saved Darus key is scoped to the former gateway', async () => {
  const path = vaultPath(directory);
  await writeVaultEntry('darus', { api_key: 'sk-darus-old-origin' }, directory);
  await writeVaultEntry('beatapi', { api_key: 'sk-beatapi-local' }, directory);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  saved.providers.darus.origin = 'https://gateway.darusalfatah.id';
  await writeFile(path, JSON.stringify(saved));
  const oldEnv = { GRUNT_VAULT_DARUS_KEY: 'sk-darus-old-env', GRUNT_VAULT_DARUS_ORIGIN: `${saved.providers.darus.origin}/` };

  await expect(readVaultGrant('beatapi', directory, {})).resolves.toMatchObject({ base_url: BEATAPI_ORIGIN });
  await expect(readVaultGrant('darus', directory, oldEnv)).resolves.toBeUndefined();
  await expect(listVaultEntries(directory, oldEnv)).resolves.toContainEqual(expect.objectContaining({
    provider: 'darus', origin: saved.providers.darus.origin
  }));
  await expect(writeVaultEntry('darus', { api_key: 'sk-darus-readded', origin: saved.providers.darus.origin }, directory))
    .rejects.toThrow('Untrusted direct HTTPS origin');
  await writeVaultEntry('darus', { api_key: 'sk-darus-readded' }, directory);
  await expect(readVaultGrant('darus', directory, oldEnv)).resolves.toMatchObject({ base_url: 'https://gtw.ai.id', token: 'sk-darus-readded' });
});

it('serializes concurrent vault updates across independent OS processes and recovers cleanly after SIGKILL with multiple contenders', async () => {
  const providers = ['beatapi', 'pollinations', 'darus', 'ifm', 'crowllm', 'goedel'] as const;
  const vaultModule = pathToFileURL(join(process.cwd(), 'src/local/vault.ts')).href;
  const tsxArgs = (code: string) => ['--import', 'tsx', '--input-type=module', '-e', code];
  const writerScript = `import { writeVaultEntry } from ${JSON.stringify(vaultModule)};
    await writeVaultEntry(process.env.VAULT_TEST_PROVIDER, { api_key: process.env.VAULT_TEST_KEY, source: 'import' }, process.env.VAULT_TEST_DIR);`;

  await Promise.all(providers.map(provider =>
    execFileAsync(process.execPath, tsxArgs(writerScript), {
      timeout: 15_000,
      env: { ...process.env, VAULT_TEST_PROVIDER: provider, VAULT_TEST_KEY: `sk-proc-${provider}-secret`, VAULT_TEST_DIR: directory }
    })
  ));

  expect((await readdir(directory)).sort()).toEqual(['.vault-lock.db', 'vault.json']);
  expect((await stat(vaultPath(directory))).mode & 0o777).toBe(0o600);
  expect((await stat(vaultLockPath(directory))).mode & 0o777).toBe(0o600);
  for (const provider of providers) {
    expect(await readVaultEntry(provider, directory)).toMatchObject({ api_key: `sk-proc-${provider}-secret` });
  }

  // Multi-contender recovery after SIGKILL of a process holding the OS lock:
  // none of the contenders can steal or unlink the lock while the owner is alive,
  // and once the owner is SIGKILLed all contenders serialize with zero lost updates.
  const recoveryDir = await mkdtemp(join(tmpdir(), 'grunt-vault-sigkill-'));
  const holderScript = `import { withVaultLock } from ${JSON.stringify(vaultModule)};
    await withVaultLock(process.env.VAULT_TEST_DIR, async () => {
      process.stdout.write('locked\\n');
      for await (const _chunk of process.stdin) { /* hold the lock while the parent keeps the pipe open */ }
    });`;

  try {
    await writeVaultEntry('kilo', { api_key: 'sk-seed-kilo', source: 'local' }, recoveryDir);
    const holder = spawn(process.execPath, tsxArgs(holderScript), {
      env: { ...process.env, VAULT_TEST_DIR: recoveryDir },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let holderOut = '';
    holder.stdout.on('data', chunk => { holderOut += String(chunk); });
    const holderExited = once(holder, 'exit');
    let contenders: Promise<unknown>[] = [];

    try {
      await vi.waitFor(() => expect(holderOut).toContain('locked'), { timeout: 10_000 });
      contenders = providers.map(provider =>
        execFileAsync(process.execPath, tsxArgs(writerScript), {
          timeout: 15_000,
          env: { ...process.env, VAULT_TEST_PROVIDER: provider, VAULT_TEST_KEY: `sk-recovered-${provider}`, VAULT_TEST_DIR: recoveryDir }
        })
      );

      // While holder is alive, contenders must remain blocked without mutating vault.json.
      await expect(withVaultLock(recoveryDir, async () => 'stolen', { timeoutMs: 250 }))
        .rejects.toThrow('Timed out waiting for local Grunt vault lock');
      expect((await listVaultEntries(recoveryDir, {})).map(item => item.provider)).toEqual(['kilo']);

      expect(holder.kill('SIGKILL')).toBe(true);
      await expect(holderExited).resolves.toEqual([null, 'SIGKILL']);
      await Promise.all(contenders);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
      await holderExited;
      await Promise.allSettled(contenders);
    }

    expect((await readdir(recoveryDir)).sort()).toEqual(['.vault-lock.db', 'vault.json']);
    expect(await readVaultEntry('kilo', recoveryDir)).toMatchObject({ api_key: 'sk-seed-kilo' });
    for (const provider of providers) {
      expect(await readVaultEntry(provider, recoveryDir)).toMatchObject({ api_key: `sk-recovered-${provider}` });
    }
  } finally {
    await rm(recoveryDir, { recursive: true, force: true });
  }
}, 25_000);

it('never evicts a live vault lock owner while contenders wait or time out', async () => {
  const vaultModule = pathToFileURL(join(process.cwd(), 'src/local/vault.ts')).href;
  const tsxArgs = (code: string) => ['--import', 'tsx', '--input-type=module', '-e', code];
  const contendersList = ['beatapi', 'pollinations', 'darus', 'ifm'] as const;
  const liveHolderScript = `import { readFile, rename, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { withVaultLock, vaultPath } from ${JSON.stringify(vaultModule)};
    const dir = process.env.VAULT_TEST_DIR;
    await withVaultLock(dir, async () => {
      const store = JSON.parse(await readFile(vaultPath(dir), 'utf8'));
      process.stdout.write('locked\\n');
      for await (const _chunk of process.stdin) { /* wait until parent releases */ }
      store.providers.zro = {
        api_key: 'sk-live-holder-zro',
        origin: 'https://zro.moonmath.ai',
        source: 'local',
        updated_at: new Date().toISOString()
      };
      const tmp = join(dir, '.vault-holder.tmp');
      await writeFile(tmp, JSON.stringify(store, null, 2), { flag: 'wx', mode: 0o600 });
      await rename(tmp, vaultPath(dir));
    });`;
  const writerScript = `import { writeVaultEntry } from ${JSON.stringify(vaultModule)};
    await writeVaultEntry(process.env.VAULT_TEST_PROVIDER, { api_key: process.env.VAULT_TEST_KEY, source: 'import' }, process.env.VAULT_TEST_DIR);`;

  await writeVaultEntry('kilo', { api_key: 'sk-seed-live', source: 'local' }, directory);
  const holder = spawn(process.execPath, tsxArgs(liveHolderScript), {
    env: { ...process.env, VAULT_TEST_DIR: directory },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let holderOut = '';
  holder.stdout.on('data', chunk => { holderOut += String(chunk); });
  const holderExited = once(holder, 'exit');
  let contenders: Promise<unknown>[] = [];

  try {
    await vi.waitFor(() => expect(holderOut).toContain('locked'), { timeout: 10_000 });
    contenders = contendersList.map(provider =>
      execFileAsync(process.execPath, tsxArgs(writerScript), {
        timeout: 15_000,
        env: { ...process.env, VAULT_TEST_PROVIDER: provider, VAULT_TEST_KEY: `sk-after-live-${provider}`, VAULT_TEST_DIR: directory }
      })
    );

    // A short-timeout contender must fail cleanly without evicting the live holder.
    await expect(withVaultLock(directory, async () => 'stolen', { timeoutMs: 250 })).rejects.toThrow('Timed out waiting for local Grunt vault lock');
    expect((await listVaultEntries(directory, {})).map(item => item.provider)).toEqual(['kilo']);

    // Release the live holder so it commits its own write, then all waiting contenders serialize after it.
    holder.stdin.end();
    const [holderCode] = await holderExited;
    expect(holderCode).toBe(0);
    await Promise.all(contenders);
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
    await holderExited;
    await Promise.allSettled(contenders);
  }

  expect(await readVaultEntry('kilo', directory)).toMatchObject({ api_key: 'sk-seed-live' });
  expect(await readVaultEntry('zro', directory)).toMatchObject({ api_key: 'sk-live-holder-zro' });
  for (const provider of contendersList) {
    expect(await readVaultEntry(provider, directory)).toMatchObject({ api_key: `sk-after-live-${provider}` });
  }
}, 25_000);

it('rejects insecure vault permissions, symlinks, broad directories, FIFOs, and unsafe lockfiles', async () => {
  await writeVaultEntry('beatapi', { api_key: 'sk-beatapi-secret' }, directory);

  await chmod(vaultPath(directory), 0o644);
  await expect(readVaultGrant('beatapi', directory, {})).rejects.toThrow('Unsafe local vault file');

  await chmod(vaultPath(directory), 0o600);
  await chmod(directory, 0o755);
  await expect(readVaultGrant('beatapi', directory, {})).rejects.toThrow('Unsafe local vault directory');
  await chmod(directory, 0o700);

  // The directory is checked before an existing vault is read or parsed.
  const saved = await readFile(vaultPath(directory));
  await writeFile(vaultPath(directory), '{not json', { mode: 0o600 });
  await chmod(directory, 0o770);
  await expect(readVaultGrant('beatapi', directory, {})).rejects.toThrow('Unsafe local vault directory');
  await chmod(directory, 0o700);
  await expect(readVaultGrant('beatapi', directory, {})).rejects.toThrow('Invalid local vault format');
  await writeFile(vaultPath(directory), saved, { mode: 0o600 });

  // Unsafe lockfile permissions, symlinks, and FIFOs fail closed without touching targets.
  await chmod(vaultLockPath(directory), 0o644);
  await expect(writeVaultEntry('beatapi', { api_key: 'sk-beatapi-secret-2' }, directory)).rejects.toThrow('Unsafe local vault lockfile');
  await rm(vaultLockPath(directory));

  const lockTarget = join(directory, 'protected-lock-target');
  await writeFile(lockTarget, 'preserved', { mode: 0o600 });
  await symlink(lockTarget, vaultLockPath(directory));
  await expect(writeVaultEntry('beatapi', { api_key: 'sk-beatapi-secret-2' }, directory)).rejects.toThrow('Unsafe local vault lockfile');
  expect(await readFile(lockTarget, 'utf8')).toBe('preserved');
  await rm(vaultLockPath(directory));

  if (process.platform !== 'win32') {
    execFileSync('mkfifo', ['-m', '600', vaultLockPath(directory)]);
    await expect(writeVaultEntry('beatapi', { api_key: 'sk-beatapi-secret-2' }, directory)).rejects.toThrow('Unsafe local vault lockfile');
    await rm(vaultLockPath(directory));
  }

  const target = join(directory, 'real-vault.json');
  await writeFile(target, await readFile(vaultPath(directory), 'utf8'), { mode: 0o600 });
  await rm(vaultPath(directory));
  await symlink(target, vaultPath(directory));
  await expect(readVaultGrant('beatapi', directory, {})).rejects.toThrow('Unsafe local vault file');
  await rm(vaultPath(directory));

  if (process.platform !== 'win32') {
    execFileSync('mkfifo', ['-m', '600', vaultPath(directory)]);
    await expect(readVaultGrant('beatapi', directory, {})).rejects.toThrow('Unsafe local vault file');
  }
});

it('enforces strict per-provider HTTPS host pinning and rejects untrusted URLs', async () => {
  expect(validateDirectOrigin('beatapi', 'https://api.beatapi.io/')).toBe('https://api.beatapi.io');
  expect(validateDirectOrigin('aperture-ai', 'https://aperture-ai.run')).toBe('https://aperture-ai.run');
  expect(validateProviderEndpoint('beatapi', 'https://api.beatapi.io')).toEqual({
    base_url: 'https://api.beatapi.io',
    transport: 'direct'
  });
  expect(validateProviderEndpoint('beatapi', `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'a'.repeat(24)}`)).toEqual({
    base_url: `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'a'.repeat(24)}`,
    transport: 'egress'
  });

  for (const untrusted of [
    'http://api.beatapi.io',
    'https://attacker.invalid',
    'https://api.beatapi.io.evil.test',
    'https://api.beatapi.io:8443',
    'https://api.beatapi.io/v1',
    'https://user:pass@api.beatapi.io',
    'https://api.beatapi.io?token=leak',
    'https://api.beatapi.io#frag',
    'https://gen.pollinations.ai',
    `${SQUIRE_EGRESS_ORIGIN}/v1/egress/short`
  ]) {
    expect(() => validateProviderEndpoint('beatapi', untrusted)).toThrow();
    await expect(writeVaultEntry('beatapi', { api_key: 'sk-secret', origin: untrusted }, directory)).rejects.toThrow('Untrusted direct HTTPS origin');
  }

  expect(() => validatePinnedProviderGrant('pollinations', { base_url: 'https://evil.invalid', token: 'sk-secret' })).toThrow();

  // Runcrate separates its inference origin (api.runcrate.ai) from its vault-pinned verification origin (www.runcrate.ai).
  expect(providerAllowedRequestOrigins('runcrate')).toEqual([RUNCRATE_ORIGIN, RUNCRATE_BILLING_ORIGIN]);
  expect(() => validateDirectOrigin('runcrate', RUNCRATE_BILLING_ORIGIN)).toThrow('Untrusted direct HTTPS origin');
  expect(validateVerificationOrigin('runcrate', RUNCRATE_BILLING_ORIGIN)).toBe(RUNCRATE_BILLING_ORIGIN);
  expect(() => validateVerificationOrigin('runcrate', RUNCRATE_ORIGIN)).toThrow('Untrusted verification HTTPS origin');
  expect(() => validateVerificationOrigin('runcrate', 'https://evil.runcrate.ai')).toThrow('Untrusted verification HTTPS origin');
  expect(() => validateVerificationOrigin('beatapi', 'https://www.runcrate.ai')).toThrow('Untrusted verification HTTPS origin');
  expect(validateProviderRequestUrl('runcrate', `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/balance`, 'verification'))
    .toBe(`${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/balance`);
  expect(validateProviderRequestUrl('runcrate', `${RUNCRATE_ORIGIN}/v1/models`, 'direct'))
    .toBe(`${RUNCRATE_ORIGIN}/v1/models`);
  expect(() => validateProviderRequestUrl('runcrate', `${RUNCRATE_BILLING_ORIGIN}/v1/models`, 'direct')).toThrow();
  expect(() => validateProviderRequestUrl('runcrate', 'https://evil.invalid/api/v1/billing/balance', 'verification')).toThrow();
});

it('supports safe env-var overrides with strict origin pinning and precedence over vault.json', async () => {
  await writeVaultEntry('beatapi', { api_key: 'sk-file-key' }, directory);
  const env = { [vaultEnvKeyName('beatapi')]: 'sk-env-override-key' };

  expect(readVaultEnvGrant('beatapi', env)).toEqual({
    base_url: BEATAPI_ORIGIN,
    token: 'sk-env-override-key',
    source: 'env'
  });
  expect(await readVaultGrant('beatapi', directory, env)).toEqual({
    base_url: BEATAPI_ORIGIN,
    token: 'sk-env-override-key',
    source: 'env'
  });

  // Untrusted env origin fails closed instead of sending keys to an arbitrary host.
  expect(() => readVaultEnvGrant('beatapi', {
    [vaultEnvKeyName('beatapi')]: 'sk-env-override-key',
    GRUNT_VAULT_BEATAPI_ORIGIN: 'https://evil.example'
  })).toThrow('Untrusted direct HTTPS origin');

  // Allowlisted secondary origin works.
  expect(readVaultEnvGrant('aperture-ai', {
    [vaultEnvKeyName('aperture-ai')]: 'sk-aperture-key',
    GRUNT_VAULT_APERTURE_AI_ORIGIN: 'https://aperture-ai.run'
  })).toEqual({
    base_url: 'https://aperture-ai.run',
    token: 'sk-aperture-key',
    source: 'env'
  });
});

it('requires an explicit GatewayAI origin for a Darus environment key', async () => {
  const keyOnly = { GRUNT_VAULT_DARUS_KEY: 'sk-existing-darus-env' };
  expect(readVaultEnvGrant('darus', keyOnly)).toBeUndefined();
  expect(readVaultEnvGrant('darus', { ...keyOnly, GRUNT_VAULT_DARUS_ORIGIN: '' })).toBeUndefined();
  await expect(readVaultGrant('darus', directory, keyOnly)).resolves.toBeUndefined();

  const gateway = { GRUNT_VAULT_DARUS_KEY: 'sk-gateway-darus-env', GRUNT_VAULT_DARUS_ORIGIN: 'https://gtw.ai.id' };
  await expect(readVaultGrant('darus', directory, gateway)).resolves.toEqual({
    base_url: 'https://gtw.ai.id', token: 'sk-gateway-darus-env', source: 'env'
  });
});

it('redacts explicit vault secrets and common credential shapes', () => {
  const raw = 'Failed calling https://user:pw@api.beatapi.io with Authorization: Bearer topsecret123 and custom-raw-secret-999 and sk-abc123456789';
  const cleaned = redactVaultSecrets(raw, ['custom-raw-secret-999']);
  expect(cleaned).not.toContain('pw');
  expect(cleaned).not.toContain('topsecret123');
  expect(cleaned).not.toContain('custom-raw-secret-999');
  expect(cleaned).not.toContain('sk-abc123456789');
  expect(cleaned).toContain('[redacted]');
});

it('supports vault CLI set/list/remove without echoing secrets or accepting keys in argv', async () => {
  const lines: string[] = [];
  const secret = 'sk-cli-imported-secret-value';

  await expect(vaultCommand(['set', 'beatapi', secret], { directory, env: {}, log: l => lines.push(l) })).rejects.toThrow('never in argv');
  await expect(vaultCommand(['set', 'beatapi', '--origin', 'https://evil.test'], {
    directory, env: {}, log: l => lines.push(l), readSecret: async () => secret
  })).rejects.toThrow('Untrusted direct HTTPS origin');

  await vaultCommand(['set', 'beatapi'], {
    directory, env: {}, log: l => lines.push(l), readSecret: async () => secret
  });
  await vaultCommand(['list', '--json'], { directory, env: {}, log: l => lines.push(l) });
  await vaultCommand(['remove', 'beatapi'], { directory, env: {}, log: l => lines.push(l) });

  const combined = lines.join('\n');
  expect(combined).not.toContain(secret);
  expect(combined).toContain('https://api.beatapi.io');
  expect(combined).toContain('removed from local Grunt vault');
});

it('dispatches BeatAPI directly via local vault without copying raw keys into beatapi.json, and revokes on vault remove or key swap', async () => {
  await recordDataSharingConsent(directory, ['beatapi']);
  const secret = 'sk-beatapi-direct-secret-key-42';
  await writeVaultEntry('beatapi', { api_key: secret, source: 'import' }, directory);

  const server = await startFakeUpstream(req => {
    expect(req.authorization).toBe(`Bearer ${secret}`);
    if (req.url === '/v1/usage') {
      return { body: { data: { object: 'usage', credit_balance: 0, credits_settled: 0, lifetime_paid: 0, payment_method_present: false, auto_recharge: false } } };
    }
    if (req.url === '/v1/models') {
      return { body: { data: BEATAPI_MODELS.map(id => ({ id })) } };
    }
    if (req.url === '/v1/chat/completions') {
      const frames = [
        { model: BEATAPI_MODEL, choices: [{ index: 0, delta: { content: 'direct-beatapi-ok' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } }
      ];
      return { headers: { 'Content-Type': 'text/event-stream' }, body: frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n' };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  const fetcher = directBridgeFetcher(BEATAPI_ORIGIN, server.origin);
  const squire = {
    signup: vi.fn(async () => { throw new Error('Squire signup must not run when local vault key verifies'); }),
    call: vi.fn(async () => { throw new Error('Squire vault lookup must not run'); }),
    credentials: { list: vi.fn(async () => []), grant: vi.fn(async () => { throw new Error('Squire egress grant must not run'); }) },
    approveDataSharing: vi.fn()
  };
  const notify = vi.fn();
  const diagnostics = await DiagnosticsStore.open({ directory: join(await realpath(directory), 'diagnostics'), runtimeVersion: '0.10.16' });
  const source = new BeatAPI({ directory, fetcher });

  try {
    await setupBeatAPI({ directory, squire, fetcher, notify });
    expect(squire.signup).not.toHaveBeenCalled();
    expect(squire.credentials.grant).not.toHaveBeenCalled();
    expect(JSON.stringify(notify.mock.calls)).not.toContain(secret);

    // Receipt on disk stores metadata + fingerprint only, never the raw API key.
    const rawReceiptText = await readFile(beatapiGrantPath(directory), 'utf8');
    expect(rawReceiptText).not.toContain(secret);
    const rawReceipt = JSON.parse(rawReceiptText) as Record<string, unknown>;
    expect(rawReceipt).not.toHaveProperty('token');
    expect(rawReceipt.credential_source).toBe('vault');
    expect(rawReceipt.credential_sha256).toBe(credentialFingerprint({ base_url: BEATAPI_ORIGIN, token: secret }));

    const saved = await readBeatAPIGrant(directory, {});
    expect(saved.base_url).toBe(BEATAPI_ORIGIN);
    expect(saved.version).toBe(2);

    await withDiagnosticContext({ requestId: randomUUID(), kind: 'user', attemptId: randomUUID(), sink: diagnostics }, async () => {
      const reply = await source.complete({ model: 'beatapi', cwd: directory, messages: [{ role: 'user', content: 'hi' }], tools: [], stream: false }, AbortSignal.timeout(5000));
      expect(reply.text).toBe('direct-beatapi-ok');
    });

    const events = JSON.stringify((await diagnostics.list({ includeDetails: true })).events);
    expect(events).not.toContain(secret);
    expect(events).not.toContain('trusty-squire-api.fly.dev');
    expect(server.seen.map(call => call.url)).toEqual(['/v1/usage', '/v1/models', '/v1/usage', '/v1/models', '/v1/chat/completions', '/v1/usage']);

    // Removing the key from the vault immediately revokes BeatAPI access (no fallback key in receipt).
    await vaultCommand(['remove', 'beatapi'], { directory, env: {}, log: () => {} });
    await expect(readBeatAPIGrant(directory, {})).rejects.toMatchObject({ code: 'logged_out' });
    expect(await source.available()).toBe(false);

    // Replacing with a different unverified key also fails closed until setup re-verifies.
    await writeVaultEntry('beatapi', { api_key: 'sk-beatapi-replacement-unverified', source: 'import' }, directory);
    await expect(readBeatAPIGrant(directory, {})).rejects.toMatchObject({ code: 'logged_out' });
    expect(await source.available()).toBe(false);
    expect(server.seen).toHaveLength(6);
  } finally {
    await source.close();
    await diagnostics.close();
    await server.close();
  }
});

it('dispatches Pollinations directly via local vault without copying raw keys into pollinations.json, and revokes on vault remove or key swap', async () => {
  await recordDataSharingConsent(directory, ['pollinations']);
  const secret = 'sk-pollinations-direct-secret-key-99';
  await writeVaultEntry('pollinations', { api_key: secret, source: 'import' }, directory);

  const server = await startFakeUpstream(req => {
    expect(req.authorization).toBe(`Bearer ${secret}`);
    if (req.url === '/account/key') {
      return { body: { valid: true, type: 'secret', expiresAt: null, pollenBudget: 0, questPollenOnly: true, permissions: { models: [POLLINATIONS_MODEL], account: ['usage'] } } };
    }
    if (req.url === '/account/balance') {
      return { body: { balance: 0, accountBalance: { total: 0.5, tier: 0.5, paid: 0 } } };
    }
    if (req.url === `/v1/models/${POLLINATIONS_MODEL}`) {
      return { body: { id: POLLINATIONS_MODEL, object: 'model', owned_by: 'OSAII', category: 'text', community: true, paid_only: false, pricing: { currency: 'pollen' }, supported_endpoints: ['/v1/chat/completions'] } };
    }
    if (req.url === '/v1/chat/completions') {
      return {
        headers: { 'x-model-requested': POLLINATIONS_MODEL, 'x-model-used': POLLINATIONS_MODEL },
        body: {
          model: POLLINATIONS_RETURNED_MODEL,
          choices: [{ message: { content: 'direct-pollinations-ok', tool_calls: [] }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 6 }
        }
      };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  const fetcher = directBridgeFetcher(POLLINATIONS_ORIGIN, server.origin);
  const squire = {
    signup: vi.fn(async () => { throw new Error('Squire signup must not run'); }),
    credentials: { list: vi.fn(async () => []), grant: vi.fn(async () => { throw new Error('Squire egress grant must not run'); }) },
    approveDataSharing: vi.fn()
  };
  const notify = vi.fn();
  const diagnostics = await DiagnosticsStore.open({ directory: join(await realpath(directory), 'diagnostics'), runtimeVersion: '0.10.16' });
  const source = new Pollinations({ directory, fetcher });

  try {
    await setupPollinations({ directory, squire, fetcher, notify });
    expect(squire.signup).not.toHaveBeenCalled();
    expect(squire.credentials.grant).not.toHaveBeenCalled();
    expect(JSON.stringify(notify.mock.calls)).not.toContain(secret);

    // Receipt on disk stores metadata + fingerprint only, never the raw API key.
    const rawReceiptText = await readFile(pollinationsGrantPath(directory), 'utf8');
    expect(rawReceiptText).not.toContain(secret);
    const rawReceipt = JSON.parse(rawReceiptText) as Record<string, unknown>;
    expect(rawReceipt).not.toHaveProperty('token');
    expect(rawReceipt.credential_source).toBe('vault');
    expect(rawReceipt.credential_sha256).toBe(credentialFingerprint({ base_url: POLLINATIONS_ORIGIN, token: secret }));

    const saved = await readPollinationsGrant(directory, {});
    expect(saved.base_url).toBe(POLLINATIONS_ORIGIN);

    await withDiagnosticContext({ requestId: randomUUID(), kind: 'user', attemptId: randomUUID(), sink: diagnostics }, async () => {
      const reply = await source.complete({ model: 'pollinations', cwd: directory, messages: [{ role: 'user', content: 'hi' }], tools: [], stream: false }, AbortSignal.timeout(5000));
      expect(reply.text).toBe('direct-pollinations-ok');
    });

    const events = JSON.stringify((await diagnostics.list({ includeDetails: true })).events);
    expect(events).not.toContain(secret);
    expect(events).not.toContain('trusty-squire-api.fly.dev');

    const countBeforeRevoke = server.seen.length;
    await vaultCommand(['remove', 'pollinations'], { directory, env: {}, log: () => {} });
    await expect(readPollinationsGrant(directory, {})).rejects.toMatchObject({ code: 'logged_out' });
    expect(await source.available()).toBe(false);

    await writeVaultEntry('pollinations', { api_key: 'sk-pollinations-replacement-unverified', source: 'import' }, directory);
    await expect(readPollinationsGrant(directory, {})).rejects.toMatchObject({ code: 'logged_out' });
    expect(await source.available()).toBe(false);
    expect(server.seen).toHaveLength(countBeforeRevoke);
  } finally {
    await source.close();
    await diagnostics.close();
    await server.close();
  }
});

it('binds Runcrate key_topups_disabled and Zro receipts to the verified credential fingerprint and invalidates on key replacement', async () => {
  await recordDataSharingConsent(directory, ['runcrate']);
  const verifiedKey = 'sk-runcrate-verified-key-1';
  const replacementKey = 'sk-runcrate-replacement-key-2';
  const verifiedGrant = { base_url: 'https://api.runcrate.ai', token: verifiedKey };
  await writeVaultEntry('runcrate', { api_key: verifiedKey, source: 'import' }, directory);
  await expect(writeRuncrateGrant(verifiedGrant, directory)).rejects.toBeInstanceOf(RuncrateVerificationError);
  await writeRuncrateGrant(verifiedGrant, directory, {
    verification: {
      free_account_verified: true,
      key_topups_disabled: true,
      credential_sha256: credentialFingerprint(verifiedGrant),
      verified_at: new Date().toISOString()
    }
  });

  // Direct receipt stores fingerprint only, never the raw key.
  const rawText = await readFile(join(directory, 'runcrate.json'), 'utf8');
  expect(rawText).not.toContain(verifiedKey);
  expect(JSON.parse(rawText)).toMatchObject({
    credential_source: 'vault',
    credential_sha256: credentialFingerprint(verifiedGrant),
    key_topups_disabled: true
  });

  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: RUNCRATE_DEEPSEEK }] }));
  const source = new DeclarativeApi('runcrate', { directory, fetcher });
  expect(await source.available()).toBe(true);
  expect(fetcher).toHaveBeenCalledOnce();
  fetcher.mockClear();

  // Replacing the key in vault.json invalidates the old key_topups_disabled receipt.
  await writeVaultEntry('runcrate', { api_key: replacementKey, source: 'import' }, directory);
  await expect(readRuncrateGrant(directory, {})).rejects.toThrow('does not match');
  expect(await source.available()).toBe(false);
  await expect(source.complete({ model: 'runcrate', cwd: directory, messages: [{ role: 'user', content: 'hi' }], tools: [], stream: false }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'logged_out' });
  expect(fetcher).not.toHaveBeenCalled();

  // Replacing via env var also invalidates the old receipt.
  await writeVaultEntry('runcrate', { api_key: verifiedKey, source: 'import' }, directory);
  expect(await readRuncrateGrant(directory, {})).toMatchObject({ token: verifiedKey, key_topups_disabled: true });
  await expect(readRuncrateGrant(directory, { [vaultEnvKeyName('runcrate')]: replacementKey })).rejects.toThrow('does not match');

  // Removing from vault also revokes the vault-backed receipt immediately.
  await deleteVaultEntry('runcrate', directory);
  await expect(readRuncrateGrant(directory, {})).rejects.toThrow('Invalid runcrate vault-backed verification receipt');

  // Legacy egress Runcrate receipt never substitutes an unverified local vault key; it keeps using only its verified egress token.
  const legacyEgress = { base_url: `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'r'.repeat(24)}`, token: 'synthetic-egress-runcrate' };
  await rm(join(directory, 'runcrate.json'), { force: true });
  await writeRuncrateGrant(legacyEgress, directory, {
    verification: {
      free_account_verified: true,
      key_topups_disabled: true,
      credential_sha256: credentialFingerprint(legacyEgress),
      verified_at: new Date().toISOString()
    }
  });
  expect(await readRuncrateGrant(directory, {})).toMatchObject({ ...legacyEgress, key_topups_disabled: true });
  await writeVaultEntry('runcrate', { api_key: replacementKey, source: 'import' }, directory);
  expect(await readRuncrateGrant(directory, {})).toMatchObject({ ...legacyEgress, key_topups_disabled: true });
  await source.close();

  // Zro receipts are likewise bound to the verified credential fingerprint.
  const zroKey = 'sk-zro-verified-1';
  await writeVaultEntry('zro', { api_key: zroKey, source: 'import' }, directory);
  await writeZroGrant({ base_url: 'https://zro.moonmath.ai', token: zroKey }, directory);
  expect(await readFile(join(directory, 'zro.json'), 'utf8')).not.toContain(zroKey);
  expect(await readZroGrant(directory, {})).toMatchObject({ base_url: 'https://zro.moonmath.ai', token: zroKey });
  await writeVaultEntry('zro', { api_key: 'sk-zro-unverified-2', source: 'import' }, directory);
  await expect(readZroGrant(directory, {})).rejects.toThrow('verification is missing');
});

it('verifies Runcrate replacement keys and refreshed Squire egress grants through normal CLI setup, rejecting unverified refreshed grants before inference', async () => {
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  await recordDataSharingConsent(directory, ['runcrate']);
  const verifiedKey = 'sk-runcrate-initial-verified-key';
  const safeReplacementKey = 'sk-runcrate-safe-replacement-key';
  const unsafeReplacementKey = 'sk-runcrate-unsafe-topup-key';
  const envReplacementKey = 'sk-runcrate-safe-env-key';
  const oldEgressUrl = `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'1'.repeat(24)}`;
  const newEgressUrl = `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'2'.repeat(24)}`;
  const oldEgressToken = 'synthetic-egress-runcrate-old';
  const newEgressToken = 'synthetic-egress-runcrate-new';

  const verifiedGrant = { base_url: RUNCRATE_ORIGIN, token: verifiedKey };
  const safeGrant = { base_url: RUNCRATE_ORIGIN, token: safeReplacementKey };
  const envGrant = { base_url: RUNCRATE_ORIGIN, token: envReplacementKey };

  await writeVaultEntry('runcrate', { api_key: verifiedKey, source: 'import' }, directory);
  await writeRuncrateGrant(verifiedGrant, directory, {
    verification: {
      free_account_verified: true,
      key_topups_disabled: true,
      credential_sha256: credentialFingerprint(verifiedGrant),
      verified_at: new Date().toISOString()
    }
  });

  const server = await startFakeUpstream(req => {
    const auth = req.authorization;
    if (req.url === '/api/v1/billing/balance') {
      return { body: { data: { creditsBalance: 0, activeUsageCost: 0, floating_balance_usd: 0 } } };
    }
    if (req.url === '/api/v1/billing/auto-recharge') {
      return { body: { data: { enabled: auth === `Bearer ${unsafeReplacementKey}` } } };
    }
    if (req.url === '/api/v1/billing/payment-methods') {
      return { body: { data: [] } };
    }
    if (req.url === '/v1/models' || req.url.endsWith('/v1/models')) {
      if (auth === `Bearer ${oldEgressToken}`) return { status: 401, body: { error: 'expired' } };
      return { body: { data: [{ id: RUNCRATE_DEEPSEEK }] } };
    }
    if (req.url === '/v1/chat/completions' || req.url.endsWith('/v1/chat/completions')) {
      if (auth === `Bearer ${oldEgressToken}`) return { status: 401, body: { error: 'expired' } };
      return { body: { model: RUNCRATE_DEEPSEEK, choices: [{ message: { content: 'ready' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } } };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const requested = String(input);
    const parsed = new URL(requested);
    expect([...providerAllowedRequestOrigins('runcrate'), SQUIRE_EGRESS_ORIGIN]).toContain(parsed.origin);
    return realFetch(`${server.origin}${parsed.pathname}${parsed.search}`, init);
  });

  let squireBillingState: { creditsBalance: number; autoRechargeEnabled: boolean; paymentMethods: unknown[] } = {
    creditsBalance: 0,
    autoRechargeEnabled: false,
    paymentMethods: []
  };
  let squireCredentials = [
    { service: 'runcrate', reference: 'vault://runcrate-squire', field_names: ['api_key'], allowed_hosts: ['api.runcrate.ai', 'www.runcrate.ai'] }
  ];
  const squireCalls = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'list_credentials') {
      return { credentials: squireCredentials };
    }
    if (name === 'grant_app_access') {
      return { base_url: newEgressUrl, token: newEgressToken };
    }
    if (name === 'use_credential') {
      const credential = squireCredentials.find(item => item.reference === args.reference);
      expect(credential).toBeDefined();
      const http = args.http as { method: string; url: string; headers: Record<string, string> };
      expect(http.method).toBe('GET');
      expect(http.headers.Authorization).toBe('Bearer ${SECRET}');
      const targetUrl = new URL(http.url);
      if (!credential!.allowed_hosts.includes(targetUrl.hostname)) {
        throw new Error(`Host ${targetUrl.hostname} is not in credential allowed_hosts`);
      }
      expect(targetUrl.origin).toBe(RUNCRATE_BILLING_ORIGIN);
      if (http.url.endsWith('/api/v1/billing/balance')) {
        return { response: { status: 200, headers: {}, body: JSON.stringify({ data: { creditsBalance: squireBillingState.creditsBalance, activeUsageCost: 0 } }), truncated: false } };
      }
      if (http.url.endsWith('/api/v1/billing/auto-recharge')) {
        return { response: { status: 200, headers: {}, body: JSON.stringify({ data: { enabled: squireBillingState.autoRechargeEnabled } }), truncated: false } };
      }
      if (http.url.endsWith('/api/v1/billing/payment-methods')) {
        return { response: { status: 200, headers: {}, body: JSON.stringify({ data: squireBillingState.paymentMethods }), truncated: false } };
      }
      return { response: { status: 404, headers: {}, body: '{}', truncated: false } };
    }
    throw new Error(`Unexpected Squire call: ${name}`);
  });

  const runCliAddRuncrate = () => wizard('runcrate', {
    chooseHarness: async () => undefined,
    preflight: async () => {},
    connectSquire: async () => ({}),
    createSquire: () => {
      const squire = new BrowserSquire();
      vi.spyOn(squire, 'connect').mockResolvedValue();
      vi.spyOn(squire, 'close').mockResolvedValue();
      vi.spyOn(squire, 'call').mockImplementation(async (name, args) => squireCalls(name, args));
      return squire;
    },
    approveDataSharing: async () => ({ approved: ['runcrate'], skipped: [] }),
    installService: async () => {},
    checkService: async () => {},
    checkFallbackServices: async () => {},
    smokeTest: async () => {},
    resumeBackground: async () => {},
    setupFallbacks: async () => ({ unavailable: [] }),
    setup
  });

  try {
    // 1. Safe local vault replacement key verified through normal CLI setup without injecting verifyRuncrateGrant.
    await vaultCommand(['set', 'runcrate'], { directory, env: {}, log: () => {}, readSecret: async () => safeReplacementKey });
    await runCliAddRuncrate();
    expect(squireCalls).not.toHaveBeenCalled();
    expect(server.seen.map(item => `${item.method} ${item.url}`)).toEqual([
      'GET /api/v1/billing/balance',
      'GET /api/v1/billing/auto-recharge',
      'GET /api/v1/billing/payment-methods',
      'GET /v1/models',
      'GET /v1/models',
      'POST /v1/chat/completions'
    ]);
    const savedDirectText = await readFile(join(directory, 'runcrate.json'), 'utf8');
    expect(savedDirectText).not.toContain(safeReplacementKey);
    expect(JSON.parse(savedDirectText)).toMatchObject({
      credential_source: 'vault',
      credential_sha256: credentialFingerprint(safeGrant),
      free_account_verified: true,
      key_topups_disabled: true
    });
    expect(await readRuncrateGrant(directory, {})).toMatchObject({ ...safeGrant, key_topups_disabled: true });

    // 2. Unsafe local vault replacement key (auto-recharge enabled) is rejected and normal CLI falls back cleanly to Squire egress verified via use_credential (never calling fetch_credential).
    server.seen.length = 0;
    squireCalls.mockClear();
    await vaultCommand(['set', 'runcrate'], { directory, env: {}, log: () => {}, readSecret: async () => unsafeReplacementKey });
    await runCliAddRuncrate();
    expect(server.seen.some(item => item.authorization === `Bearer ${unsafeReplacementKey}` && item.url.includes('/chat/completions'))).toBe(false);
    expect(squireCalls.mock.calls.some(([name]) => name === 'fetch_credential')).toBe(false);
    expect(squireCalls.mock.calls.some(([name]) => name === 'grant_app_access')).toBe(true);
    expect(squireCalls.mock.calls.filter(([name]) => name === 'use_credential')).toHaveLength(3);
    expect(await readRuncrateGrant(directory, {})).toMatchObject({
      base_url: newEgressUrl,
      token: newEgressToken,
      credential_sha256: credentialFingerprint({ base_url: newEgressUrl, token: newEgressToken }),
      key_topups_disabled: true
    });
    expect(await new DeclarativeApi('runcrate', { directory }).available()).toBe(true);

    // 3. Refreshed Squire egress grant is REJECTED before writing runcrate.json or probing inference when billing verification fails.
    await deleteVaultEntry('runcrate', directory);
    const oldEgressGrant = { base_url: oldEgressUrl, token: oldEgressToken };
    await writeRuncrateGrant(oldEgressGrant, directory, {
      verification: {
        free_account_verified: true,
        key_topups_disabled: true,
        credential_sha256: credentialFingerprint(oldEgressGrant),
        verified_at: new Date().toISOString()
      }
    });
    squireBillingState = { creditsBalance: 0, autoRechargeEnabled: true, paymentMethods: [] };
    server.seen.length = 0;
    squireCalls.mockClear();
    await expect(runCliAddRuncrate()).rejects.toBeInstanceOf(RuncrateVerificationError);
    expect(squireCalls.mock.calls.some(([name]) => name === 'fetch_credential')).toBe(false);
    expect(squireCalls.mock.calls.filter(([name]) => name === 'use_credential')).toHaveLength(3);
    expect(server.seen.some(item => item.authorization === `Bearer ${newEgressToken}` && item.url.includes('/chat/completions'))).toBe(false);
    expect(await readRuncrateGrant(directory, {})).toMatchObject({
      ...oldEgressGrant,
      credential_sha256: credentialFingerprint(oldEgressGrant)
    });

    // 4. Refreshed Squire egress grant fails closed if the credential's allowed_hosts excludes www.runcrate.ai.
    squireBillingState = { creditsBalance: 0, autoRechargeEnabled: false, paymentMethods: [] };
    squireCredentials = [
      { service: 'runcrate', reference: 'vault://runcrate-squire', field_names: ['api_key'], allowed_hosts: ['api.runcrate.ai'] }
    ];
    server.seen.length = 0;
    squireCalls.mockClear();
    await expect(runCliAddRuncrate()).rejects.toBeInstanceOf(RuncrateVerificationError);
    expect(server.seen.some(item => item.authorization === `Bearer ${newEgressToken}` && item.url.includes('/chat/completions'))).toBe(false);
    expect(await readRuncrateGrant(directory, {})).toMatchObject({
      ...oldEgressGrant,
      credential_sha256: credentialFingerprint(oldEgressGrant)
    });

    // 5. Refreshed Squire egress grant with allowlisted ["api.runcrate.ai", "www.runcrate.ai"] and passing billing verification replaces an expired egress receipt cleanly through normal CLI setup.
    squireCredentials = [
      { service: 'runcrate', reference: 'vault://runcrate-squire', field_names: ['api_key'], allowed_hosts: ['api.runcrate.ai', 'www.runcrate.ai'] }
    ];
    server.seen.length = 0;
    squireCalls.mockClear();
    await runCliAddRuncrate();
    expect(squireCalls.mock.calls.some(([name]) => name === 'fetch_credential')).toBe(false);
    expect(squireCalls.mock.calls.some(([name]) => name === 'grant_app_access')).toBe(true);
    expect(squireCalls.mock.calls.filter(([name]) => name === 'use_credential')).toHaveLength(3);
    expect(await readRuncrateGrant(directory, {})).toMatchObject({
      base_url: newEgressUrl,
      token: newEgressToken,
      credential_sha256: credentialFingerprint({ base_url: newEgressUrl, token: newEgressToken })
    });
    expect(await new DeclarativeApi('runcrate', { directory }).available()).toBe(true);

    // 6. Safe env-var replacement key also verifies end-to-end through normal CLI setup.
    vi.stubEnv(vaultEnvKeyName('runcrate'), envReplacementKey);
    server.seen.length = 0;
    squireCalls.mockClear();
    await runCliAddRuncrate();
    expect(squireCalls).not.toHaveBeenCalled();
    expect(await readRuncrateGrant(directory)).toMatchObject({ ...envGrant, key_topups_disabled: true });
  } finally {
    await server.close();
  }
});

it('keeps backwards compatibility with existing Squire egress grants and rejects tampered raw-key direct receipts', async () => {
  const egressBeat: BeatAPIGrant = {
    version: 1,
    base_url: `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'b'.repeat(24)}`,
    token: 'synthetic-egress-beat-token',
    upstream_origin: BEATAPI_ORIGIN,
    model: BEATAPI_MODEL,
    verified_at: new Date().toISOString(),
    free_account_verified: true,
    lifetime_paid: 0,
    payment_method_present: false,
    auto_recharge: false,
    credit_provenance: 'zero',
    baseline_balance: 0
  };
  await writeBeatAPIGrant(egressBeat, directory);
  expect(await readBeatAPIGrant(directory, {})).toEqual(egressBeat);

  // Tampered beatapi.json embedding a raw direct token without vault source is rejected.
  await writeFile(beatapiGrantPath(directory), JSON.stringify({ ...egressBeat, base_url: BEATAPI_ORIGIN, token: 'sk-raw-in-receipt' }), { mode: 0o600 });
  await expect(readBeatAPIGrant(directory, {})).rejects.toMatchObject({ code: 'logged_out' });

  // Legacy Pollinations egress grant works seamlessly without a vault entry.
  const egressPoll: PollinationsGrant = {
    version: 1,
    base_url: `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'c'.repeat(24)}`,
    token: 'synthetic-egress-poll-token',
    upstream_origin: POLLINATIONS_ORIGIN,
    model: POLLINATIONS_MODEL,
    verified_at: new Date().toISOString(),
    free_account_verified: true,
    key_zero_budget_verified: true,
    quest_pollen_only: true
  };
  await writePollinationsGrant(egressPoll, directory);
  expect(await readPollinationsGrant(directory, {})).toEqual(egressPoll);

  // Legacy Darus egress grant works via readPrivateProviderGrant until local vault overrides it.
  const egressDarus = { base_url: `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'d'.repeat(24)}`, token: 'synthetic-egress-darus' };
  await writePrivateProviderGrant('darus', egressDarus, directory);
  expect(await readPrivateProviderGrant('darus', directory, {})).toEqual(egressDarus);

  await materializeDirectGrant('darus', { token: 'sk-direct-darus', source: 'local' }, directory);
  expect(await readPrivateProviderGrant('darus', directory, {})).toEqual({
    base_url: 'https://gtw.ai.id',
    token: 'sk-direct-darus'
  });

  // readFreeApiGrant also resolves local vault directly.
  await writeVaultEntry('tokenharbor', { api_key: 'sk-direct-tokenharbor' }, directory);
  expect(await readFreeApiGrant('tokenharbor', directory, {})).toEqual({
    base_url: 'https://tokenharbor.ai',
    token: 'sk-direct-tokenharbor'
  });
});

it('keeps default silent setupProviders non-blocking (never calling fetch_credential) and supports opt-in passkey export with egress fallback', async () => {
  const squire = new BrowserSquire();
  const secret = 'sk-groq-passkey-exported-secret';
  const egressUrl = `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'e'.repeat(24)}`;
  const callSpy = vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    if (name === 'list_credentials') return { credentials: [{ service: 'groq', reference: 'vault://groq', field_names: ['api_key'] }] };
    if (name === 'fetch_credential') throw new Error('default silent setup must never call fetch_credential');
    if (name === 'grant_app_access') return { base_url: egressUrl, token: 'synthetic-egress-default' };
    return { args };
  });

  const added: { platform: string; grant: { base_url: string; token: string } }[] = [];
  const notifications: string[] = [];
  await setupProviders(squire, {
    addGrant: async (platform, grant) => { added.push({ platform, grant }); }
  }, { providers: ['groq'], notify: line => notifications.push(line), directory });

  expect(added).toEqual([{ platform: 'groq', grant: { base_url: egressUrl, token: 'synthetic-egress-default' } }]);
  expect(callSpy.mock.calls.some(([name]) => name === 'fetch_credential')).toBe(false);
  expect(notifications.join('\n')).toContain('connected through Squire grant');
  expect(notifications.join('\n')).not.toContain('synthetic-egress-default');

  // Opt-in exportToVault: true invokes passkey-approved export and stores the key in vault.json.
  added.length = 0;
  notifications.length = 0;
  callSpy.mockClear();
  callSpy.mockImplementation(async (name, args) => {
    if (name === 'list_credentials') return { credentials: [{ service: 'groq', reference: 'vault://groq', field_names: ['api_key'] }] };
    if (name === 'fetch_credential' && args.action === 'start') {
      return { status: 'approval_pending', approval_id: 'apr_groq', approval_url: 'https://trusty-squire.example/approve/apr_groq' };
    }
    if (name === 'fetch_credential' && args.action === 'resume') {
      return { status: 'credential_fetched', fields: { api_key: secret } };
    }
    if (name === 'grant_app_access') throw new Error('must not mint egress grant when opt-in passkey export succeeds');
    return {};
  });
  vi.spyOn(squire, 'materializeDirectVaultGrant').mockImplementationOnce((provider, reference, opts) =>
    BrowserSquire.prototype.materializeDirectVaultGrant.call(squire, provider, reference, { ...opts, pollIntervalMs: 50 })
  );

  await setupProviders(squire, {
    addGrant: async (platform, grant) => { added.push({ platform, grant }); }
  }, { providers: ['groq'], notify: line => notifications.push(line), directory, exportToVault: true });

  expect(added).toEqual([{ platform: 'groq', grant: { base_url: 'https://api.groq.com', token: secret } }]);
  expect(await readVaultEntry('groq', directory)).toMatchObject({ api_key: secret, origin: 'https://api.groq.com', source: 'squire' });
  expect(callSpy.mock.calls.some(([name]) => name === 'grant_app_access')).toBe(false);
  expect(notifications.join('\n')).toContain('confirm Squire passkey export');
  expect(notifications.join('\n')).toContain('connected through local Grunt vault');
  expect(notifications.join('\n')).not.toContain(secret);

  // When opt-in passkey export is declined, setupProviders cleanly falls back to Squire egress.
  await deleteVaultEntry('groq', directory);
  added.length = 0;
  notifications.length = 0;
  const declinedSquire = new BrowserSquire();
  vi.spyOn(declinedSquire, 'call').mockImplementation(async name => {
    if (name === 'list_credentials') return { credentials: [{ service: 'groq', reference: 'vault://groq-declined', field_names: ['api_key'] }] };
    if (name === 'fetch_credential') return { status: 'credential_fetch_refused', reason: 'user_denied' };
    if (name === 'grant_app_access') return { base_url: egressUrl, token: 'synthetic-egress-fallback' };
    return {};
  });
  await setupProviders(declinedSquire, {
    addGrant: async (platform, grant) => { added.push({ platform, grant }); }
  }, { providers: ['groq'], notify: line => notifications.push(line), directory, exportToVault: true });

  expect(added).toEqual([{ platform: 'groq', grant: { base_url: egressUrl, token: 'synthetic-egress-fallback' } }]);
  expect(notifications.join('\n')).toContain('connected through Squire grant');
  expect(notifications.join('\n')).not.toContain('synthetic-egress-fallback');

  // Explicit CLI opt-in `usegrunt vault export <provider>` exports a key into vault.json without echoing secrets.
  const cliLines: string[] = [];
  callSpy.mockImplementation(async (name, args) => {
    if (name === 'list_credentials') return { credentials: [{ service: 'groq', reference: 'vault://groq', field_names: ['api_key'] }] };
    if (name === 'fetch_credential' && args.action === 'start') {
      return { status: 'credential_fetched', fields: { api_key: secret } };
    }
    return {};
  });
  await vaultCommand(['export', 'groq'], { directory, env: {}, log: l => cliLines.push(l), squire });
  expect(await readVaultEntry('groq', directory)).toMatchObject({ api_key: secret, origin: 'https://api.groq.com', source: 'squire' });
  expect(cliLines.join('\n')).toContain('exported from Trusty Squire into local Grunt vault');
  expect(cliLines.join('\n')).not.toContain(secret);
});

it('keeps default setupBeatAPI and setupPollinations non-blocking on Squire egress and supports opt-in passkey export', async () => {
  await recordDataSharingConsent(directory, ['beatapi', 'pollinations']);
  const beatSecret = 'sk-beat-exported-via-signup';
  const pollSecret = 'sk-poll-exported-via-signup';
  const beatEgressUrl = `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'a'.repeat(24)}`;
  const pollEgressUrl = `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'b'.repeat(24)}`;
  const squire = new BrowserSquire();
  vi.spyOn(squire, 'signup').mockResolvedValue();

  // Default signup uses Squire egress without calling fetch_credential.
  const callSpy = vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    if (name === 'list_credentials') {
      return {
        credentials: [
          { service: 'beatapi', label: 'grunt', reference: 'vault://beatapi-new', field_names: ['value'], allowed_hosts: ['api.beatapi.io'] },
          { service: 'pollinations', label: 'grunt-free-pollinations', reference: 'vault://poll-new', field_names: ['api_key'], allowed_hosts: ['gen.pollinations.ai'] }
        ]
      };
    }
    if (name === 'fetch_credential') throw new Error('default setup must never invoke fetch_credential');
    if (name === 'grant_app_access') {
      return args.reference === 'vault://beatapi-new'
        ? { base_url: beatEgressUrl, token: 'synthetic-beat-egress' }
        : { base_url: pollEgressUrl, token: 'synthetic-poll-egress' };
    }
    return {};
  });

  const defaultBeatFetcher = vi.fn<typeof fetch>(async url => {
    expect(String(url).startsWith(beatEgressUrl)).toBe(true);
    return String(url).endsWith('/v1/models')
      ? Response.json({ data: BEATAPI_MODELS.map(id => ({ id })) })
      : Response.json({ data: { object: 'usage', credit_balance: 0, credits_settled: 0 } });
  });
  await setupBeatAPI({ directory, squire, fetcher: defaultBeatFetcher });
  expect(callSpy.mock.calls.some(([name]) => name === 'fetch_credential')).toBe(false);
  expect(await readBeatAPIGrant(directory, {})).toMatchObject({ base_url: beatEgressUrl, token: 'synthetic-beat-egress', version: 2 });

  const defaultPollFetcher = vi.fn<typeof fetch>(async url => {
    expect(String(url).startsWith(pollEgressUrl)).toBe(true);
    const route = String(url).slice(pollEgressUrl.length);
    if (route === '/account/key') return Response.json({ valid: true, type: 'secret', expiresAt: null, pollenBudget: 0, questPollenOnly: true, permissions: { models: null, account: ['usage'] } });
    if (route === '/account/balance') return Response.json({ balance: 0, accountBalance: { total: 0.25, tier: 0.25, paid: 0 } });
    return Response.json({ id: POLLINATIONS_MODEL, object: 'model', owned_by: 'OSAII', category: 'text', community: true, paid_only: false, pricing: { currency: 'pollen' }, supported_endpoints: ['/v1/chat/completions'] });
  });
  await setupPollinations({ directory, squire, fetcher: defaultPollFetcher });
  expect(callSpy.mock.calls.some(([name]) => name === 'fetch_credential')).toBe(false);
  expect(await readPollinationsGrant(directory, {})).toMatchObject({ base_url: pollEgressUrl, token: 'synthetic-poll-egress' });

  // Explicit opt-in exportToVault: true exports into vault.json and writes vault-backed receipts.
  await rm(beatapiGrantPath(directory), { force: true });
  await rm(pollinationsGrantPath(directory), { force: true });
  callSpy.mockImplementation(async (name, args) => {
    if (name === 'list_credentials') {
      return {
        credentials: [
          { service: 'beatapi', label: 'grunt', reference: 'vault://beatapi-new', field_names: ['value'], allowed_hosts: ['api.beatapi.io'] },
          { service: 'pollinations', label: 'grunt-free-pollinations', reference: 'vault://poll-new', field_names: ['api_key'], allowed_hosts: ['gen.pollinations.ai'] }
        ]
      };
    }
    if (name === 'fetch_credential' && args.action === 'start') {
      const secret = args.reference === 'vault://beatapi-new' ? beatSecret : pollSecret;
      return { status: 'credential_fetched', fields: { api_key: secret } };
    }
    if (name === 'grant_app_access') throw new Error('must not call grant_app_access when opt-in export succeeds');
    return {};
  });

  const beatFetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url).startsWith(BEATAPI_ORIGIN)).toBe(true);
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${beatSecret}`);
    return String(url).endsWith('/v1/models')
      ? Response.json({ data: BEATAPI_MODELS.map(id => ({ id })) })
      : Response.json({ data: { object: 'usage', credit_balance: 0, credits_settled: 0 } });
  });
  await setupBeatAPI({ directory, squire, fetcher: beatFetcher, exportToVault: true });
  expect(await readVaultEntry('beatapi', directory)).toMatchObject({ api_key: beatSecret, origin: BEATAPI_ORIGIN, source: 'squire' });
  expect(await readFile(beatapiGrantPath(directory), 'utf8')).not.toContain(beatSecret);
  expect(await readBeatAPIGrant(directory, {})).toMatchObject({ base_url: BEATAPI_ORIGIN, token: beatSecret, version: 2 });

  const pollFetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url).startsWith(POLLINATIONS_ORIGIN)).toBe(true);
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${pollSecret}`);
    const route = String(url).slice(POLLINATIONS_ORIGIN.length);
    if (route === '/account/key') return Response.json({ valid: true, type: 'secret', expiresAt: null, pollenBudget: 0, questPollenOnly: true, permissions: { models: null, account: ['usage'] } });
    if (route === '/account/balance') return Response.json({ balance: 0, accountBalance: { total: 0.25, tier: 0.25, paid: 0 } });
    return Response.json({ id: POLLINATIONS_MODEL, object: 'model', owned_by: 'OSAII', category: 'text', community: true, paid_only: false, pricing: { currency: 'pollen' }, supported_endpoints: ['/v1/chat/completions'] });
  });
  await setupPollinations({ directory, squire, fetcher: pollFetcher, exportToVault: true });
  expect(await readVaultEntry('pollinations', directory)).toMatchObject({ api_key: pollSecret, origin: POLLINATIONS_ORIGIN, source: 'squire' });
  expect(await readFile(pollinationsGrantPath(directory), 'utf8')).not.toContain(pollSecret);
  expect(await readPollinationsGrant(directory, {})).toMatchObject({ base_url: POLLINATIONS_ORIGIN, token: pollSecret });

  // With opt-in exportToVault: true, background mode stops at the pending passkey approval without polling
  // and never substitutes a Squire egress grant.
  await deleteVaultEntry('beatapi', directory);
  await rm(beatapiGrantPath(directory), { force: true });
  const egressUrl = `${SQUIRE_EGRESS_ORIGIN}/v1/egress/g_${'f'.repeat(24)}`;
  callSpy.mockImplementation(async name => {
    if (name === 'list_credentials') {
      return { credentials: [{ service: 'beatapi', label: 'grunt', reference: 'vault://beatapi-bg', field_names: ['value'], allowed_hosts: ['api.beatapi.io'] }] };
    }
    if (name === 'fetch_credential') {
      return { status: 'approval_pending', approval_id: 'apr_bg', approval_url: 'https://trusty-squire.example/approve/apr_bg' };
    }
    if (name === 'grant_app_access') return { base_url: egressUrl, token: 'synthetic-bg-egress-token' };
    return {};
  });
  const bgFetcher = vi.fn<typeof fetch>(async url => {
    expect(String(url).startsWith(egressUrl)).toBe(true);
    return String(url).endsWith('/v1/models')
      ? Response.json({ data: BEATAPI_MODELS.map(id => ({ id })) })
      : Response.json({ data: { object: 'usage', credit_balance: 0, credits_settled: 0 } });
  });
  callSpy.mockClear();
  await expect(setupBeatAPI({ directory, squire, fetcher: bgFetcher, background: true, exportToVault: true })).rejects.toThrow();
  expect(callSpy.mock.calls.some(([name]) => name === 'fetch_credential')).toBe(true);
  expect(callSpy.mock.calls.some(([name]) => name === 'grant_app_access')).toBe(false);
  expect(bgFetcher).not.toHaveBeenCalled();
  await expect(readBeatAPIGrant(directory, {})).rejects.toThrow('missing or expired');
});

it('materializes a direct local vault grant from Squire passkey-approved credential export and handles refusal safely', async () => {
  const squire = new BrowserSquire();
  const secret = 'sk-squire-exported-beatapi-key';
  const approvals: { approvalId: string; approvalUrl: string }[] = [];
  vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    expect(name).toBe('fetch_credential');
    if (args.action === 'start') {
      return {
        status: 'approval_pending',
        approval_id: 'apr_123',
        approval_url: 'https://trusty-squire.example/approve/apr_123'
      };
    }
    if (args.action === 'resume' && args.approval_id === 'apr_123') {
      return {
        status: 'credential_fetched',
        fields: { api_key: secret }
      };
    }
    return { status: 'credential_fetch_refused', reason: 'denied' };
  });

  const grant = await squire.materializeDirectVaultGrant('beatapi', 'vault://beatapi', {
    directory,
    pollIntervalMs: 50,
    onApproval: info => { approvals.push(info); }
  });
  expect(approvals).toEqual([{ approvalId: 'apr_123', approvalUrl: 'https://trusty-squire.example/approve/apr_123' }]);
  expect(grant).toEqual({ base_url: BEATAPI_ORIGIN, token: secret });
  expect(await readVaultEntry('beatapi', directory)).toMatchObject({
    api_key: secret,
    origin: BEATAPI_ORIGIN,
    source: 'squire'
  });

  vi.spyOn(squire, 'call').mockResolvedValueOnce({ status: 'credential_fetch_refused', reason: `denied ${secret}` });
  const error = await squire.materializeDirectVaultGrant('beatapi', 'vault://beatapi', { directory }).then(() => null, e => e as Error);
  expect(error?.message).toContain('Could not export beatapi key to local Grunt vault');
  expect(error?.message).not.toContain(secret);
});

it('exports the remote key over an existing local entry in the selected config directory', async () => {
  const selected = await mkdtemp(join(directory, 'selected-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  await writeVaultEntry('groq', { api_key: 'sk-existing', origin: 'https://api.groq.com', source: 'squire' }, selected);
  const call = vi.fn(async (name: string) => name === 'list_credentials'
    ? { credentials: [
      { service: 'other' },
      { service: 'groq', reference: 42, field_names: ['api_key'] },
      { service: 'groq', reference: '  ', field_names: ['api_key'] },
      { service: 'groq', reference: 'vault://groq', field_names: ['api_key'] }
    ] }
    : { status: 'credential_fetched', fields: { api_key: 'sk-replacement' } });
  const connect = vi.spyOn(squireConnect, 'connectSignupBrowser').mockResolvedValue({
    state: 'existing', openSession: vi.fn(), openVault: async () => ({ call, close: vi.fn() })
  });
  await vaultCommand(['export', 'groq'], { env: { GRUNT_CONFIG_DIR: selected }, log: vi.fn() });
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ directory: selected }));
  expect(call).toHaveBeenCalledWith('fetch_credential', expect.objectContaining({ reference: 'vault://groq' }));
  expect(await readVaultEntry('groq', selected)).toMatchObject({ api_key: 'sk-replacement' });
});
