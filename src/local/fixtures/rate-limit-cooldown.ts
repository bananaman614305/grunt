import { vi } from 'vitest';
import { bundledRegistry } from '../../registry.js';
import { StickyRouter } from '../routing.js';
import { SourceStatus } from '../source-status.js';
import type { SourceError } from '../source.js';

// Seconds a router benches `id` after each failure in turn, letting each pause run out first.
export async function cooldownsAfter(id: string, failures: SourceError[]) {
  let now = 1_000_000;
  const status = new SourceStatus([id], () => now);
  const adapter = { ...bundledRegistry.adapters.find(a => a.id === id)!, weight: 1 };
  const router = new StickyRouter([{ id, available: async () => true, complete: vi.fn(async () => ({ text: 'ok' })) }],
    { registry: () => ({ ...bundledRegistry, adapters: [adapter] }), observation: status, now: () => now, random: () => 0 });
  const seen: number[] = [];
  try {
    for (const failure of failures) {
      const at = now;
      await router.recordFailure(id, failure);
      const seconds = ((router.cooldown(id)?.until ?? at) - at) / 1000;
      seen.push(seconds);
      now += seconds * 1000 + 1;
    }
  } finally { await router.close(); }
  return seen;
}
