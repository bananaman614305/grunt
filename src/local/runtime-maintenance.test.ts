import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bundledRuntimeRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { Sources } from './source.js';
import { createSourceMaintenance } from './runtime-maintenance.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { readSetupSession, type SetupSessionState } from './setup-session.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

const directories: string[] = [], queues: ReturnType<typeof createSourceMaintenance>[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime('2026-11-20T12:00:00Z'); });
afterEach(async () => {
  await Promise.all(queues.splice(0).map(queue => queue.close())); vi.useRealTimers();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});
async function fixture(
  ids = ['numes'],
  refreshSession?: () => Promise<SetupSessionState | undefined>,
  registry?: () => Registry
) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-runtime-maintenance-')); directories.push(directory);
  const sources = new Sources(ids.map(id => ({ id, available: async () => true, complete: async () => ({ text: 'synthetic' }) })));
  const check = vi.spyOn(sources, 'check').mockResolvedValue({ outcome: 'passed', evidence: 'reply' });
  const queue = createSourceMaintenance(sources, {
    directory,
    ...(refreshSession ? { refreshSession } : {}),
    ...(registry ? { registry } : {})
  });
  queues.push(queue);
  return { directory, sources, check, queue };
}
async function settled(test: () => boolean) {
  for (let attempt = 0; attempt < 2000; attempt++) { if (test() && vi.getTimerCount() === 1) return; await delay(1); }
  throw new Error('Maintenance did not settle');
}

it('covers every installed vetted source including additional runtime sources and keeps custom sources excluded', async () => {
  const ids = ['nous', 'kenari', 'numes', 'goedel', 'antseed-vikey', 'reflection-beam'];
  const f = await fixture([...ids, 'apinex', 'custom']); await f.queue.start();
  expect(Object.keys(f.queue.snapshot())).toEqual(ids);
  expect(f.sources.status().sources.find(source => source.id === 'numes')?.maintenance).toBeDefined();
  expect(f.check).not.toHaveBeenCalled();
});

it('keeps the setup opt-out in shared custom runtime wiring', async () => {
  const f = await fixture();
  await withDataSharingOptOut(async () => {
    await f.queue.start(); await vi.advanceTimersByTimeAsync(0);
    await settled(() => f.queue.snapshot().numes?.outcome === 'deferred');
    expect(f.queue.snapshot().numes).toMatchObject({ code: 'consent' }); expect(f.check).not.toHaveBeenCalled();
  });
  await vi.advanceTimersByTimeAsync(5 * 60000);
  await settled(() => f.queue.snapshot().numes?.outcome === 'passed');
  expect(f.check).toHaveBeenCalledExactlyOnceWith('numes', expect.any(AbortSignal));
});

it('defers when foreground setup claims the provider during consent evaluation, using one session refresh per tick', async () => {
  let claimPath: string | undefined;
  let claimOnConsent = true;
  let directory = '';
  const refresh = vi.fn(() => readSetupSession(directory));
  const f = await fixture(['numes'], refresh, () => {
    if (claimOnConsent && directory && !claimPath) {
      const claimId = randomUUID();
      claimPath = join(directory, `.setup-session-${process.pid}-${claimId}`);
      mkdirSync(claimPath, { mode: 0o700 });
      writeFileSync(join(claimPath, 'state.json'), JSON.stringify({
        version: 1,
        id: claimId,
        pid: process.pid,
        expires: Date.now() + 90000,
        owned: ['numes'],
        pending: ['numes'],
        verifying: []
      }), { mode: 0o600 });
    }
    return bundledRuntimeRegistry;
  });
  directory = f.directory;
  await recordDataSharingConsent(f.directory, ['numes']);
  await f.queue.start(); await vi.advanceTimersByTimeAsync(0);
  await settled(() => f.queue.snapshot().numes?.outcome === 'deferred');
  expect(f.queue.snapshot().numes).toMatchObject({ code: 'foreground' });
  expect(refresh).toHaveBeenCalledOnce();
  expect(f.check).not.toHaveBeenCalled();

  claimOnConsent = false;
  await rm(claimPath!, { recursive: true, force: true });
  await vi.advanceTimersByTimeAsync(5 * 60000);
  await settled(() => f.queue.snapshot().numes?.outcome === 'passed');
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(f.check).toHaveBeenCalledExactlyOnceWith('numes', expect.any(AbortSignal));
});

it('gives a foreground setup claim precedence over a data-sharing opt-out with a single session refresh', async () => {
  let directory = '';
  const refresh = vi.fn(() => readSetupSession(directory));
  const f = await fixture(['numes'], refresh);
  directory = f.directory;
  const claimId = randomUUID();
  const claimPath = join(f.directory, `.setup-session-${process.pid}-${claimId}`);
  mkdirSync(claimPath, { mode: 0o700 });
  writeFileSync(join(claimPath, 'state.json'), JSON.stringify({
    version: 1,
    id: claimId,
    pid: process.pid,
    expires: Date.now() + 90000,
    owned: ['numes'],
    pending: ['numes'],
    verifying: []
  }), { mode: 0o600 });

  await withDataSharingOptOut(async () => {
    await f.queue.start();
    await vi.advanceTimersByTimeAsync(0);
    await settled(() => f.queue.snapshot().numes?.outcome === 'deferred');
    expect(f.queue.snapshot().numes).toMatchObject({ code: 'foreground' });
    expect(refresh).toHaveBeenCalledOnce();
    expect(f.check).not.toHaveBeenCalled();

    await rm(claimPath, { recursive: true, force: true });
    await vi.advanceTimersByTimeAsync(5 * 60000);
    await settled(() => f.queue.snapshot().numes?.code === 'consent');
    expect(f.queue.snapshot().numes).toMatchObject({ outcome: 'deferred', code: 'consent' });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(f.check).not.toHaveBeenCalled();
  });
});
