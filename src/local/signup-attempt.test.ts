import { describe, expect, it, vi } from 'vitest';
import { runSignupAttempt } from './signup-attempt.js';

function lease() {
  const controller = new AbortController();
  return { signal: controller.signal, verify: vi.fn(async () => {}), release: vi.fn(async () => {}), hold: vi.fn(async () => {}) };
}

describe('runSignupAttempt', () => {
  it('preserves reused access when verification fails and holds the lease', async () => {
    const session = lease();
    const rollback = vi.fn(async () => {});
    const result = await runSignupAttempt({ id: 'zro', session, acquire: async () => ({ reused: true, rollback }), verify: async () => { throw new Error('temporary'); } });
    expect(result).toMatchObject({ status: 'failed', reused: true, stage: 'verify' });
    expect(rollback).not.toHaveBeenCalled();
    expect(session.verify).toHaveBeenCalledWith('zro');
    expect(session.hold).toHaveBeenCalledWith('zro');
  });

  it('rolls back staged credentials and releases browser work after verification failure', async () => {
    const session = lease();
    const rollback = vi.fn(async () => {}), cancel = vi.fn(async () => {});
    const result = await runSignupAttempt({ id: 'zro', session, acquire: async () => ({ rollback }), cancel, verify: async () => { throw new Error('temporary'); } });
    expect(result.status).toBe('failed');
    expect(rollback).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith('zro');
    expect(session.hold).toHaveBeenCalledWith('zro');
  });

  it('cancels browser acquisition before credential staging', async () => {
    const controller = new AbortController();
    const session = lease(), cancel = vi.fn(async () => {});
    let entered!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const pending = runSignupAttempt({ id: 'zro', session, signal: controller.signal, cancel,
      acquire: async () => { entered(); await blocked; }
    });
    await started;
    controller.abort(new Error('signup stopped'));
    finish();
    const result = await pending;
    expect(result.status).toBe('cancelled');
    expect(cancel).toHaveBeenCalledWith('zro');
    expect(session.hold).toHaveBeenCalledWith('zro');
  });

  it('rolls back a staged credential and frees browser work when cancellation lands during verification', async () => {
    const controller = new AbortController(), session = lease();
    let entered!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const rollback = vi.fn(async () => {}), cancel = vi.fn(async () => {});
    const pending = runSignupAttempt({ id: 'zro', session, signal: controller.signal, cancel,
      acquire: async ({ registerRollback }) => { registerRollback(rollback); },
      verify: async () => { entered(); await blocked; }
    });
    await started;
    controller.abort(new Error('signup stopped'));
    finish();
    const result = await pending;
    expect(result.status).toBe('cancelled');
    expect(rollback).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith('zro');
    expect(session.hold).toHaveBeenCalledWith('zro');
  });

  it('returns an explicit reused outcome after a successful verification', async () => {
    const session = lease();
    const result = await runSignupAttempt({ id: 'zro', session,
      acquire: async () => ({ reused: true }), verify: async () => {}
    });
    expect(result).toMatchObject({ id: 'zro', status: 'reused', reused: true, stage: 'commit' });
    expect(session.release).toHaveBeenCalledWith('zro');
  });

  it('classifies approval stops as owner action and sanitizes the reason', async () => {
    const result = await runSignupAttempt({ id: 'zro', acquire: async () => { throw new Error('approval required with token abcdefghijklmnopqrstuvwxyz123456'); } });
    expect(result).toMatchObject({ status: 'owner_action', stage: 'acquire', reason: 'owner action required' });
  });
});
