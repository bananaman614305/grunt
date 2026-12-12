import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { OpenClientSessionOptions, SquireClientSession } from '@trusty-squire/mcp/client';
import { BrowserSquire } from '../setup.js';
import { SignupModels } from '../signup-models.js';
import type { ModelRequest, ToolCall } from '../source-contract.js';
import type { Registry } from '../../registry.js';

export async function signupPlanner(options: {
  directory?: string;
  registry?: () => Registry;
  signedUp?: (id: string, ok: boolean) => void;
  signal?: AbortSignal;
  action?: Record<string, unknown> | ((turn: number) => Record<string, unknown>);
  url?: string;
  controls?: string[];
} = {}) {
  const directory = options.directory ?? await mkdtemp(join(tmpdir(), 'grunt-signup-planner-test-'));
  const click = vi.fn(async (_target: unknown) => ({ ok: true, result: {} }));
  const requests: ModelRequest[] = [];
  const openSession = vi.fn(async (input: OpenClientSessionOptions) => {
    const isAccountChooser = input.url === 'https://accounts.google.com/AccountChooser';
    const url = new URL(isAccountChooser ? 'https://accounts.google.com/signin' : options.url ?? input.url);
    return {
      currentPage: async () => ({ ok: true, result: { contextId: 'context', pageId: 'page', docGen: 1, origin: url.origin, url: url.href } }),
      pages: async () => ({ ok: true, result: [] }),
      observe: async () => ({ ok: true, result: { elements: options.controls?.map((label, index) => ({
        ref: String(index + 1), tag: 'button', role: 'button', ariaLabel: label, visible: true,
      })) ?? [] } }),
      click,
      close: async () => {},
    } as unknown as SquireClientSession;
  });
  const choose = vi.spyOn(SignupModels.prototype, 'choose').mockImplementation(async request => {
    requests.push(request);
    const action = typeof options.action === 'function' ? options.action(requests.length) : options.action;
    const call = {
      id: 'step', type: 'function',
      function: { name: 'browser_step', arguments: JSON.stringify(action ?? { action: 'blocked', wall: 'other' }) },
    } satisfies ToolCall;
    return { call, source: 'fixture', model: 'fixture' };
  });
  const squire = new BrowserSquire({
    directory, signupRuntime: { connect: async () => ({ state: 'existing', openSession }) },
    ...(options.registry ? { registry: options.registry } : {}),
    ...(options.signedUp ? { signedUp: options.signedUp } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return {
    squire, requests, openSession, click,
    async close() {
      choose.mockRestore();
      await squire.close();
      if (!options.directory) await rm(directory, { recursive: true, force: true });
    },
  };
}
