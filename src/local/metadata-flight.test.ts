import { afterEach, expect, it, vi } from 'vitest';
import { MetadataFlights } from './metadata-flight.js';

afterEach(() => vi.useRealTimers());

it('shares overlapping reads but never reuses completed access evidence', async () => {
  const flights = new MetadataFlights(); let release!: (value: string) => void;
  const read = vi.fn(() => new Promise<string>(resolve => { release = resolve; }));
  const first = flights.run('same-private-grant', read), second = flights.run('same-private-grant', read);
  await Promise.resolve(); expect(read).toHaveBeenCalledOnce(); release('first');
  expect(await Promise.all([first, second])).toEqual(['first', 'first']);
  const fresh = flights.run('same-private-grant', read); await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(2); release('fresh'); expect(await fresh).toBe('fresh');
});

it('does not let one cancelled waiter cancel another waiter or its shared fetch', async () => {
  const flights = new MetadataFlights(); let release!: (value: string) => void, underlying!: AbortSignal;
  const read = vi.fn((signal: AbortSignal) => { underlying = signal; return new Promise<string>(resolve => { release = resolve; }); });
  const caller = new AbortController(), first = flights.run('grant', read, caller.signal), second = flights.run('grant', read);
  const cancelled = expect(first).rejects.toThrow('owner cancelled'); await Promise.resolve();
  caller.abort(new Error('owner cancelled')); await cancelled;
  expect(underlying.aborted).toBe(false); release('allowed'); expect(await second).toBe('allowed');
  expect(read).toHaveBeenCalledOnce();
});

it('aborts underlying work when its final waiter leaves', async () => {
  const flights = new MetadataFlights(); let underlying!: AbortSignal;
  const caller = new AbortController();
  const result = flights.run('grant', signal => new Promise((_resolve, reject) => {
    underlying = signal; signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), caller.signal);
  const cancelled = expect(result).rejects.toThrow('cancelled'); await Promise.resolve();
  caller.abort(new Error('cancelled')); await cancelled; expect(underlying.aborted).toBe(true);
});

it('releases a cooperatively aborted read before admitting a fresh caller', async () => {
  const flights = new MetadataFlights(), caller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const read = vi.fn((signal: AbortSignal) => new Promise<string>((_resolve, reject) => {
    started(); signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const first = flights.run('grant', read, caller.signal), cancelled = expect(first).rejects.toThrow('cancelled');
  await ready; caller.abort(new Error('cancelled')); await cancelled;
  // Let the actual fetch rejection settle; cancellation alone is not proof it stopped.
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(await flights.run('grant', async () => 'fresh evidence')).toBe('fresh evidence');
  expect(read).toHaveBeenCalledOnce();
});

it('bounds waiter lifetime and does not relaunch an uncooperative timed-out read', async () => {
  vi.useFakeTimers(); const flights = new MetadataFlights(50); let release!: (value: string) => void;
  const read = vi.fn(() => new Promise<string>(resolve => { release = resolve; }));
  const pending = flights.run('grant', read), deadline = expect(pending).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(50); await deadline;
  await expect(flights.run('grant', read)).rejects.toMatchObject({ code: 'timeout' });
  expect(read).toHaveBeenCalledOnce(); release('late'); await vi.advanceTimersByTimeAsync(0);
  const fresh = flights.run('grant', read); await Promise.resolve(); release('new'); expect(await fresh).toBe('new');
  expect(read).toHaveBeenCalledTimes(2);
});

it('separates changed credentials and stops admission after close', async () => {
  const flights = new MetadataFlights(), read = vi.fn(async () => 'allowed');
  expect(await Promise.all([flights.run('old-grant', read), flights.run('new-grant', read)])).toEqual(['allowed', 'allowed']);
  expect(read).toHaveBeenCalledTimes(2); flights.close();
  await expect(flights.run('old-grant', read)).rejects.toMatchObject({ code: 'cancelled' });
  expect(read).toHaveBeenCalledTimes(2);
});

it('releases rejected reads instead of retaining failed access evidence', async () => {
  const flights = new MetadataFlights(), read = vi.fn<() => Promise<string>>()
    .mockRejectedValueOnce(undefined).mockResolvedValueOnce('fresh');
  await expect(flights.run('grant', read)).rejects.toBeUndefined();
  expect(await flights.run('grant', read)).toBe('fresh'); expect(read).toHaveBeenCalledTimes(2);
});

it('bounds flight lifetime independently of staggered same-budget callers and recovers on a fresh probe', async () => {
  vi.useFakeTimers();
  const flights = new MetadataFlights(50);
  const signals: AbortSignal[] = [];
  const read = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    if (signals.length === 1) {
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return Promise.resolve('recovered');
  });

  const first = flights.run('grant', read);
  const firstRejected = expect(first).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(30);

  const second = flights.run('grant', read);
  const secondRejected = expect(second).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(20);

  await firstRejected;
  await secondRejected;
  expect(signals[0]?.aborted).toBe(true);
  expect(read).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(0);
  expect(await flights.run('grant', read)).toBe('recovered');
  expect(read).toHaveBeenCalledTimes(2);
});

it('recomputes the shared deadline when a longer-budget waiter cancels without restarting remaining callers', async () => {
  vi.useFakeTimers();
  const flights = new MetadataFlights(50);
  const signals: AbortSignal[] = [];
  const read = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    if (signals.length === 1) {
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return Promise.resolve('recovered');
  });

  const shortFirst = flights.run('grant', read, undefined, 50);
  const shortFirstRejected = expect(shortFirst).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(10);

  const longAc = new AbortController();
  const longerWaiter = flights.run('grant', read, longAc.signal, 500);
  const longerCancelled = expect(longerWaiter).rejects.toThrow('maint cancelled');
  await vi.advanceTimersByTimeAsync(10);

  longAc.abort(new Error('maint cancelled'));
  await longerCancelled;
  await vi.advanceTimersByTimeAsync(10);

  // Staggered same-budget caller at t=30ms must still inherit the original t=50ms deadline.
  const shortSecond = flights.run('grant', read, undefined, 50);
  const shortSecondRejected = expect(shortSecond).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(19);
  expect(signals[0]?.aborted).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await shortFirstRejected;
  await shortSecondRejected;
  expect(signals[0]?.aborted).toBe(true);
  expect(read).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(0);
  expect(await flights.run('grant', read, undefined, 50)).toBe('recovered');
  expect(read).toHaveBeenCalledTimes(2);
});

it('registers onRelease only once when creating a flight instead of retaining a callback per retry on a hung probe', async () => {
  vi.useFakeTimers();
  const flights = new MetadataFlights(50);
  let releaseHung!: (value: string) => void;
  let releaseCallbacks = 0;
  const read = vi.fn(() => new Promise<string>(resolve => { releaseHung = resolve; }));

  const first = expect(flights.run('grant', read, undefined, 50, undefined, () => { releaseCallbacks++; }))
    .rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(50);
  await first;

  for (let i = 0; i < 80; i++) {
    await expect(flights.run('grant', read, undefined, 50, undefined, () => { releaseCallbacks++; }))
      .rejects.toMatchObject({ code: 'timeout' });
  }
  expect(read).toHaveBeenCalledOnce();

  releaseHung('late');
  await vi.advanceTimersByTimeAsync(0);
  expect(releaseCallbacks).toBe(1);
});

it('settles a joining waiter when deadline recalculation aborts the flight synchronously after a clock stall', async () => {
  vi.useFakeTimers();
  const start = new Date('2026-12-14T00:00:00.000Z').getTime();
  vi.setSystemTime(start);
  const flights = new MetadataFlights(50);
  const read = vi.fn(() => new Promise<string>(() => {}));

  const first = flights.run('grant', read, undefined, 50);
  const firstRejected = expect(first).rejects.toMatchObject({ code: 'timeout' });
  await Promise.resolve();

  // Simulate an event-loop stall past the deadline before timers fire.
  vi.setSystemTime(start + 60);
  const second = flights.run('grant', read, undefined, 50);
  const secondRejected = expect(second).rejects.toMatchObject({ code: 'timeout' });

  // Both waiters reject via microtasks without waiting on second's 50ms timer.
  await firstRejected;
  await secondRejected;
  expect(read).toHaveBeenCalledOnce();
});
