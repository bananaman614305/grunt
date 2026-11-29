import { DeclarativeApi } from './declarative-api.js';
import { RUNCRATE_DEEPSEEK, writeRuncrateGrant, TOKENHARBOR_DEEPSEEK, writeTokenHarborGrant } from './fixtures/compatible-api.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { Sources } from './source.js';
import type { Source } from './source.js';
import { credentialFingerprint } from './vault.js';

const paths: string[] = [];
afterEach(async () => { await Promise.all(paths.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const grant = { base_url: 'https://grant.test/route', token: 'synthetic-grant' };
const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } };
const tool = { type: 'function', function: { name: 'record_code', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } } };
const body = {
  model: 'grunt', max_tokens: 512, tools: [tool],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Record the code in this image.' }, image] }]
};
const call = { id: 'call_1', type: 'function', function: { name: 'record_code', arguments: '{"code":"K7Q4"}' } };

const routes: [string, string, (path: string, fetcher: typeof fetch) => Promise<Source>][] = [
  ['tokenharbor', TOKENHARBOR_DEEPSEEK, async (path, fetcher) => {
    await recordDataSharingConsent(path, ['tokenharbor']); await writeTokenHarborGrant(grant, path);
    return new DeclarativeApi('tokenharbor', { directory: path, fetcher });
  }],
  ['runcrate', RUNCRATE_DEEPSEEK, async (path, fetcher) => {
    await recordDataSharingConsent(path, ['runcrate']);
    await writeRuncrateGrant(grant, path, { verification: { free_account_verified: true, key_topups_disabled: true,
      credential_sha256: credentialFingerprint(grant), verified_at: new Date().toISOString() } });
    return new DeclarativeApi('runcrate', { directory: path, fetcher });
  }]
];

it.each(routes)('routes an image with a client function tool to %s and returns its tool call', async (id, model, create) => {
  const path = await mkdtemp(join(tmpdir(), 'grunt-image-route-')); paths.push(path);
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/free-tier')
    ? Response.json({ models_enabled: true, exhausted: false })
    : String(url).endsWith('/models') ? Response.json({ data: [{ id: model }] })
    : Response.json({ model, choices: [{ message: { content: '', tool_calls: [call] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 505, completion_tokens: 40 } }));
  const sources = new Sources([await create(path, fetcher)], { registry: () => bundledRegistry });
  try {
    const response = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe(id);
    const reply = await response.json() as { choices: { message: { tool_calls?: unknown[] }; finish_reason: string }[] };
    expect(reply.choices[0]!.message.tool_calls).toEqual([expect.objectContaining({ function: call.function })]);
    expect(reply.choices[0]!.finish_reason).toBe('tool_calls');
    const sent = JSON.parse(String(fetcher.mock.calls.find(([url]) => String(url).endsWith('/chat/completions'))![1]?.body));
    expect(sent).toMatchObject({ model, tools: [tool] });
    expect(sent.messages.at(-1).content).toContainEqual(image);
  } finally { await sources.close(); }
});
