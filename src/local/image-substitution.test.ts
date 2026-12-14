import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import { admitListed } from './fixtures/admitted-models.js';
import { createLocalApp, decode } from './api.js';
import { rememberImageLabel, textOnlyImageHistory } from './image-input.js';
import { RequestError, SourceError, Sources } from './source.js';
import type { ImageContentPart, ModelRequest, Source } from './source.js';

const png = 'AAAA'; // three bytes
const NOTE = '[image omitted (image/png, 3 bytes): no free source on this route accepts images; inspect it with tools instead]';
const FRESH_NOTE = '[an image was not shown to you. Do not guess its contents; use the look tool if available, or say you cannot see it.]';
const freshNote = (label: string) => `[image ${label} was not shown to you. Do not guess its contents; use the look tool if available, or say you cannot see it.]`;
const pools: Sources[] = [];
afterEach(async () => { await Promise.all(pools.splice(0).map(pool => pool.close())); vi.useRealTimers(); });
const source = (id: string): Source => ({ id, supportsFunctionTools: true, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: `${id} done` })) });
function pool(options: { image?: string[]; ids?: string[]; now?: () => number; fixedChain?: boolean; useModelGrades?: boolean; attemptAcceptanceMs?: number; fit?: 'great' | 'possible' | 'poor' } = {}) {
  const items = (options.ids ?? ['kilo', 'runcrate']).map(source);
  const base = { ...legacyKiloRegistry, adapters: items.map(item => ({ ...legacyKiloRegistry.adapters.find(a => a.id === item.id)!, weight: 1,
    ...(options.fit ? { fit: options.fit } : {}),
    modalities: options.image?.includes(item.id) ? ['text', 'image'] as const : ['text'] as const })) } as typeof legacyKiloRegistry;
  const registry = options.useModelGrades ? base : admitListed(base);
  const routing = { registry: () => registry, random: () => 0, ...(options.now ? { now: options.now } : {}),
    ...(options.attemptAcceptanceMs === undefined ? {} : { attemptAcceptanceMs: options.attemptAcceptanceMs }) };
  const sources = new Sources(items, options.fixedChain ? undefined : routing);
  if (options.fixedChain) sources.setChainRegistry(routing.registry);
  pools.push(sources);
  return { items, sources, app: createLocalApp(sources) };
}
const read = { name: 'Read', description: 'read', input_schema: { type: 'object' } };
const post = (app: ReturnType<typeof createLocalApp>, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(`http://localhost:8788/v1/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const seen = (item: Source) => vi.mocked(item.complete).mock.calls.map(call => call[0] as ModelRequest);

const messagesBody = (content: unknown, extra: Record<string, unknown> = {}) => ({ model: 'grunt', max_tokens: 100, tools: [read], messages: [{ role: 'user', content }], ...extra });
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } };
const chatImage = { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } };
const responsesImage = { type: 'input_image', image_url: `data:image/png;base64,${png}` };

it('replaces an image block by a deterministic note with no data, URL or path, in every wire format', () => {
  const messages = decode({ model: 'grunt', messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, image] }] }, 'messages', '/tmp', { omitImages: true });
  expect(messages.messages).toEqual([{ role: 'user', content: `look\n${NOTE}` }]);
  expect(messages.imageInput).toBeUndefined();
  const chat = decode({ model: 'grunt', messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, chatImage] }] }, 'chat', '/tmp', { omitImages: true });
  expect(chat.messages).toEqual([{ role: 'user', content: `look\n${NOTE}` }]);
  const responses = decode({ model: 'grunt', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, responsesImage] }] }, 'responses', '/tmp', { omitImages: true });
  expect(responses.messages).toEqual([{ role: 'user', content: `look\n${NOTE}` }]);
  const again = decode({ model: 'grunt', messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, image] }] }, 'messages', '/tmp', { omitImages: true });
  expect(again.messages).toEqual(messages.messages);
  // A remote URL or file reference gives a note without any detail, never the address.
  const remote = decode({ model: 'grunt', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://private.example/secret/photo.png' } }] }] }, 'chat', '/tmp', { omitImages: true });
  expect(remote.messages).toEqual([{ role: 'user', content: '[image omitted: no free source on this route accepts images; inspect it with tools instead]' }]);
});

it('handles an image inside a tool result, mixed text, several images and an earlier turn of the history', () => {
  const body = { model: 'grunt', messages: [
    { role: 'user', content: [{ type: 'text', text: 'first' }, image, image] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/home/someone/shot.png', type: 'image' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'shot.png' }, image] }, { type: 'text', text: 'what is in it?' }] }] };
  const kept = decode(body, 'messages', '/tmp'), omitted = decode(body, 'messages', '/tmp', { omitImages: true });
  expect(kept.imageInput).toBe(true); expect(omitted.imageInput).toBeUndefined();
  expect(omitted.messages).toEqual([
    { role: 'user', content: `first\n${NOTE}\n${NOTE}` },
    { role: 'assistant', content: '', tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/home/someone/shot.png","type":"image"}' } }] },
    { role: 'tool', content: `shot.png\n${NOTE}`, tool_call_id: 'toolu_1' },
    { role: 'user', content: 'what is in it?' }]);
  // The task key is the user's own words, so it is the same with or without the note.
  expect(omitted.userMessages).toEqual(kept.userMessages);
  expect(JSON.stringify(omitted)).not.toContain(png.repeat(2));
  // A tool argument that merely says "image" is not an image: nothing is flagged or changed once the images are replaced.
  const argument = decode({ model: 'grunt', messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: { type: 'image' } }] }] }, 'messages', '/tmp', { omitImages: true });
  expect(argument.imageInput).toBeUndefined(); expect(argument.messages[0]!.tool_calls![0]!.function.arguments).toBe('{"type":"image"}');
});

it('replaces images in a Responses function result and a Chat tool message', () => {
  const responses = decode({ model: 'grunt', input: [
    { type: 'function_call', call_id: 'c1', name: 'view', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'ok' }, responsesImage] }] }, 'responses', '/tmp', { omitImages: true });
  expect(responses.messages.at(-1)).toEqual({ role: 'tool', content: `ok\n${NOTE}`, tool_call_id: 'c1' });
  const chat = decode({ model: 'grunt', messages: [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'view', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: [chatImage] }] }, 'chat', '/tmp', { omitImages: true });
  expect(chat.messages.at(-1)).toEqual({ role: 'tool', content: NOTE, tool_call_id: 'c1' });
});

it.each([
  ['messages', 'messages', (blocks: unknown[]) => messagesBody([{ type: 'text', text: 'describe' }, ...blocks]), image],
  ['chat', 'chat/completions', (blocks: unknown[]) => ({ model: 'grunt', tools: [{ type: 'function', function: { name: 'Read', parameters: {} } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, ...blocks] }] }), chatImage],
  ['responses', 'responses', (blocks: unknown[]) => ({ model: 'grunt', tools: [{ type: 'function', name: 'Read', parameters: {} }], input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'describe' }, ...blocks] }] }), responsesImage]
] as const)('substitutes a fresh user image with a not-viewable note and an earlier user image with omitted (%s)', async (_api, path, build, block) => {
  const { items, app } = pool();
  const fresh = build([block]);
  const current = await post(app, path, fresh);
  expect(current.status).toBe(200);
  const currentRequest = items.flatMap(seen)[0]!;
  expect(currentRequest.imageInput).toBeUndefined();
  expect(currentRequest.messages).toEqual([
    { role: 'user', content: `describe\n${FRESH_NOTE}` }
  ]);

  const followUp = { role: 'user', content: 'continue' };
  const history = 'input' in fresh
    ? { ...fresh, input: [...fresh.input, { type: 'message', ...followUp }] }
    : { ...fresh, messages: [...fresh.messages, followUp] };
  const response = await post(app, path, history);
  expect(response.status).toBe(200);
  const request = items.flatMap(seen)[1]!;
  expect(request.imageInput).toBeUndefined();
  expect(request.messages).toEqual([
    { role: 'user', content: 'describe\n[image omitted]' },
    { role: 'user', content: 'continue' }
  ]);
});

it('delivers original pixels when an image-capable adapter is selected', async () => {
  const { items, app } = pool({ ids: ['runcrate', 'kilo'], image: ['runcrate'] });
  const response = await post(app, 'messages', messagesBody([{ type: 'text', text: 'describe' }, image]));
  expect(response.status).toBe(200);
  const request = items.flatMap(seen)[0]!;
  expect(request.imageInput).toBe(true);
  expect(request.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'describe' }, chatImage] }]);
  expect(JSON.stringify(request.messages)).not.toContain('was not shown to you');
  expect(JSON.stringify(request.messages)).not.toContain('image omitted');
  expect(items.find(item => item.id === 'runcrate')!.complete).toHaveBeenCalledOnce();
});

it('chooses the answering model by text quality tier even when a weak last-resort route supports images', async () => {
  const { items, app } = pool({ ids: ['cloudflare', 'zro'], image: ['cloudflare'], useModelGrades: true });
  const response = await post(app, 'messages', messagesBody([{ type: 'text', text: 'describe' }, { ...image, filename: 'screen.png' }]));
  expect(response.status).toBe(200);
  expect(response.headers.get('x-grunt-source')).toBe('zro');
  expect(items.find(item => item.id === 'cloudflare')!.complete).not.toHaveBeenCalled();
  const request = seen(items.find(item => item.id === 'zro')!)[0]!;
  expect(request.imageInput).toBeUndefined();
  expect(request.messages).toEqual([{ role: 'user', content: `describe\n${freshNote('screen.png')}` }]);
});

it('replays the 22:47 fresh tool-result screenshot shape when only text routes are healthy', async () => {
  const skipped: Array<{ source: string; reason: string }> = [];
  const textIds = ['opencode', 'zro', 'mistral-vibe', 'livekit', 'pollinations', 'beatapi', 'nous'];
  const imageIds = ['kilo', 'runcrate'];
  const items = [...imageIds, ...textIds].map(source);
  for (const id of imageIds) {
    vi.mocked(items.find(item => item.id === id)!.complete).mockRejectedValue(new SourceError('quota', 'exhausted', 3600));
  }
  const registry = admitListed({ ...legacyKiloRegistry, adapters: items.map(item => ({ ...legacyKiloRegistry.adapters.find(a => a.id === item.id)!, weight: 1,
    modalities: imageIds.includes(item.id) ? ['text', 'image'] as const : ['text'] as const })) } as typeof legacyKiloRegistry);
  const sources = new Sources(items, {
    registry: () => registry,
    random: () => 0,
    observe: (id, reason, isSkipped) => { if (isSkipped) skipped.push({ source: id, reason }); }
  });
  pools.push(sources);
  const app = createLocalApp(sources);

  const messages = [
    { role: 'user', content: 'check the OpenRA screenshots' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_openra', name: 'Read', input: { path: 'openra.png' } }] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_openra', content: [{ type: 'text', text: 'Read image file [image/png]' }, { ...image, filename: 'openra.png' }] }
    ] }
  ];
  const response = await post(app, 'messages', messagesBody('', { messages }));
  expect(response.status).toBe(200);
  const winner = response.headers.get('x-grunt-source')!;
  expect(textIds).toContain(winner);
  expect(skipped.some(entry => entry.reason === 'input_unsupported')).toBe(false);
  const sent = seen(items.find(item => item.id === winner)!)[0]!;
  expect(sent.imageInput).toBeUndefined();
  expect(sent.messages[2]).toEqual({
    role: 'tool',
    tool_call_id: 'toolu_openra',
    content: `Read image file [image/png]\n${freshNote('openra.png')}`
  });
});

it('serves a fresh user image with tools on a tool-capable text route while still requiring vision for system images', async () => {
  const items = [source('kilo'), { ...source('runcrate'), supportsFunctionTools: false }];
  const registry = admitListed({ ...legacyKiloRegistry, adapters: items.map(item => ({ ...legacyKiloRegistry.adapters.find(a => a.id === item.id)!, weight: 1, modalities: item.id === 'runcrate' ? ['text', 'image'] : ['text'] })) } as typeof legacyKiloRegistry);
  const sources = new Sources(items, { registry: () => registry, random: () => 0 }); pools.push(sources);
  const app = createLocalApp(sources);
  const userWithTools = await post(app, 'messages', messagesBody([image]));
  expect(userWithTools.status).toBe(200);
  expect(seen(items[0]!)[0]!.messages[0]!.content).toBe(FRESH_NOTE);

  const systemPayload = {
    model: 'grunt',
    tools: [{ type: 'function', function: { name: 'Read', parameters: {} } }],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'reference' }, chatImage] },
      { role: 'user', content: 'describe' }
    ]
  };
  const blocked = await post(app, 'chat/completions', systemPayload);
  expect(blocked.status).toBe(400);
  expect(seen(items[0]!)).toHaveLength(1);
  const withoutTools = await post(app, 'chat/completions', { ...systemPayload, tools: undefined });
  expect(withoutTools.status).toBe(200);
  expect(items[1]!.complete).toHaveBeenCalledOnce();
});

it('uses a healthy text route for fresh user images while keeping quota waits for system images and imageInput-only requests', async () => {
  let now = 1_000_000;
  const { items, sources, app } = pool({ image: ['runcrate'], now: () => now });
  const imageOnlyRequest = { model: 'grunt', messages: [{ role: 'user', content: 'x' }], tools: [], cwd: '/tmp', stream: false, imageInput: true as const };
  const capable = items.find(item => item.id === 'runcrate')!;
  const systemBody = {
    model: 'grunt',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'reference' }, chatImage] },
      { role: 'user', content: 'describe' }
    ]
  };
  // Short quota wait on the only image route: system images still wait (429), while fresh user images answer via the healthy text route.
  vi.mocked(capable.complete).mockRejectedValue(new SourceError('quota', 'limit', 45));
  await sources.complete({ ...imageOnlyRequest, messages: [{ role: 'user', content: 'prime' }] }, AbortSignal.timeout(2000)).catch(() => undefined);
  const systemWait = await post(app, 'chat/completions', systemBody);
  expect(systemWait.status).toBe(429); expect(Number(systemWait.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(Number(systemWait.headers.get('retry-after'))).toBeLessThanOrEqual(60);
  const userServed = await post(app, 'messages', messagesBody([{ type: 'text', text: 'describe' }, image], { tools: undefined }));
  expect(userServed.status).toBe(200);
  expect(seen(items[0]!)[0]!.messages[0]!.content).toBe(`describe\n${FRESH_NOTE}`);

  // Long cooldown: system images fail with 429, while user images and old history still answer via the healthy text route.
  now += 200_000;
  vi.mocked(capable.complete).mockRejectedValue(new SourceError('quota', 'daily limit', 6 * 3600));
  await sources.complete({ ...imageOnlyRequest, messages: [{ role: 'user', content: 'prime again' }] }, AbortSignal.timeout(2000)).catch(() => undefined);
  const systemExhausted = await post(app, 'chat/completions', systemBody);
  expect(systemExhausted.status).toBe(429);
  const freshUser = await post(app, 'messages', messagesBody([image]));
  expect(freshUser.status).toBe(200);
  expect(seen(items[0]!).at(-1)!.messages[0]!.content).toBe(FRESH_NOTE);
  const history = messagesBody([image]);
  const next = await post(app, 'messages', { ...history, messages: [...history.messages, { role: 'user', content: 'continue' }] });
  expect(next.status).toBe(200);
  expect(seen(items[0]!).at(-1)!.messages[0]!.content).toBe('[image omitted]');
});

it.each([false, true])('passes original history to a named vision source and uses a label on a named text source (fixed chain: %s)', async fixedChain => {
  const { items, app } = pool({ image: ['runcrate'], fixedChain });
  const history = messagesBody([{ type: 'text', text: 'describe' }, { ...image, filename: 'diagram.png' }]);
  history.messages.push({ role: 'user', content: 'continue' });
  const capable = await post(app, 'messages', { ...history, model: 'runcrate' });
  expect(capable.status).toBe(200);
  expect(seen(items[1]!)[0]).toMatchObject({
    imageInput: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, chatImage] }, { role: 'user', content: 'continue' }]
  });
  const plain = await post(app, 'messages', { ...history, model: 'kilo' });
  expect(plain.status).toBe(200);
  expect(seen(items[0]!)[0]!.imageInput).toBeUndefined();
  expect(seen(items[0]!)[0]!.messages[0]!.content).toBe('describe\n[image omitted: diagram.png]');
});

it('sends pixels for a fresh tool result to an image route, a not-viewable note to a text route, and omitted once an assistant has acted on it', async () => {
  const { items, app } = pool({ image: ['runcrate'] });
  const messages = [
    { role: 'user', content: 'inspect the image' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'screenshot' }, image] },
      { type: 'text', text: 'use it for the report' }
    ] }
  ];
  const vision = await post(app, 'messages', messagesBody('', { model: 'runcrate', messages }));
  expect(vision.status).toBe(200);
  expect(seen(items[1]!)[0]!.imageInput).toBe(true);
  expect(seen(items[1]!)[0]!.messages[2]).toEqual({ role: 'tool', tool_call_id: 'toolu_1', content: [{ type: 'text', text: 'screenshot' }, chatImage] });

  const textCurrent = await post(app, 'messages', messagesBody('', { model: 'kilo', messages }));
  expect(textCurrent.status).toBe(200);
  expect(seen(items[0]!)[0]!.imageInput).toBeUndefined();
  expect(seen(items[0]!)[0]!.messages[2]).toEqual({ role: 'tool', tool_call_id: 'toolu_1', content: `screenshot\n${FRESH_NOTE}` });

  const next = await post(app, 'messages', messagesBody('', { model: 'kilo', messages: [
    ...messages, { role: 'assistant', content: 'The screenshot shows a chart' }, { role: 'user', content: 'summarize your findings' }
  ] }));
  expect(next.status).toBe(200);
  expect(seen(items[0]!)[1]!.messages[2]).toEqual({ role: 'tool', tool_call_id: 'toolu_1', content: 'screenshot\n[image omitted]' });
});

it('keeps system and developer images (and imageInput without message parts) returning undefined in textOnlyImageHistory', () => {
  const base: ModelRequest = { model: 'grunt', messages: [], tools: [], cwd: '/tmp', stream: false, imageInput: true };
  expect(textOnlyImageHistory({ ...base, messages: [{ role: 'user', content: 'no parts' }] })).toBeUndefined();
  expect(textOnlyImageHistory({ ...base, messages: [{ role: 'system', content: [{ type: 'text', text: 'sys' }, chatImage] }, { role: 'user', content: 'hi' }] })).toBeUndefined();
  expect(textOnlyImageHistory({ ...base, messages: [{ role: 'developer', content: [chatImage] }, { role: 'user', content: 'hi' }] })).toBeUndefined();

  const labeled: ImageContentPart = { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } };
  rememberImageLabel(labeled, 'shot.png');
  const converted = textOnlyImageHistory({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, labeled] }] });
  expect(converted).toEqual({
    model: 'grunt',
    messages: [{ role: 'user', content: `look\n${freshNote('shot.png')}` }],
    tools: [],
    cwd: '/tmp',
    stream: false
  });
});

it('uses the text-only history on same-request failover from a vision source', async () => {
  const { items, app } = pool({ image: ['kilo'], fit: 'possible' });
  vi.mocked(items[0]!.complete).mockRejectedValue(new SourceError('quota', 'hourly limit', 3600));
  const body = messagesBody([image]);
  body.messages.push({ role: 'user', content: 'continue' });
  const response = await post(app, 'messages', body);
  expect(response.status).toBe(200);
  expect(seen(items[0]!)[0]!.messages[0]!.content).toEqual([chatImage]);
  expect(seen(items[1]!)[0]!.messages[0]!.content).toBe('[image omitted]');
});

it.each(['kilo', 'runcrate'])('chooses the history per route on pre-acceptance timeout failover to %s', async backup => {
  const ids = backup === 'kilo' ? ['runcrate', 'kilo'] : ['kilo', 'runcrate'];
  const { items: [primary, secondary], app } = pool({ ids, image: ['kilo'], attemptAcceptanceMs: 10, fit: 'possible' });
  vi.mocked(primary!.complete).mockImplementation((_request, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const body = messagesBody([image]);
  body.messages.push({ role: 'user', content: 'continue' });
  const response = await post(app, 'messages', body);
  expect(response.status).toBe(200);
  expect(response.headers.get('x-grunt-source')).toBe(backup);
  for (const item of [primary!, secondary!]) {
    expect(seen(item)[0]!.messages[0]!.content).toEqual(item.id === 'kilo' ? [chatImage] : '[image omitted]');
  }
});

it('answers an image request that reaches the router unchanged with an invalid-request error, not a quota error', async () => {
  const { sources } = pool();
  const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'x' }], tools: [], cwd: '/tmp', stream: false, imageInput: true };
  const failure = await sources.complete(request, AbortSignal.timeout(2000)).catch(error => error);
  expect(failure).toBeInstanceOf(RequestError);
  expect(failure.message).toMatch(/no source on this route accepts image input/);
});

it('still reports a real quota wait as quota when nothing is wrong with the modality', async () => {
  const { items, sources } = pool({ ids: ['kilo'] });
  vi.mocked(items[0]!.complete).mockRejectedValue(new SourceError('quota', 'limit', 90));
  const failure = await sources.complete({ model: 'grunt', messages: [{ role: 'user', content: 'x' }], tools: [], cwd: '/tmp', stream: false }, AbortSignal.timeout(2000)).catch(error => error);
  expect(failure).toMatchObject({ code: 'quota' }); expect(failure).not.toBeInstanceOf(RequestError);
});

it('preserves structured image content parts across Chat Completions, Responses, and Anthropic Messages when omitImages is false', () => {
  const chat = decode({ model: 'grunt', messages: [
    { role: 'user', content: 'plain text stays a string' },
    { role: 'user', content: [{ type: 'text', text: 'inspect' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail: 'high' } }, { type: 'image_url', image_url: 'https://example.com/diagram.png' }] }
  ] }, 'chat', '/tmp');
  expect(chat.imageInput).toBe(true);
  expect(chat.messages).toEqual([
    { role: 'user', content: 'plain text stays a string' },
    { role: 'user', content: [
      { type: 'text', text: 'inspect' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail: 'high' } },
      { type: 'image_url', image_url: { url: 'https://example.com/diagram.png' } }
    ] }
  ]);

  const responses = decode({ model: 'grunt', input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'plain only' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'see this' }, { type: 'input_image', image_url: `data:image/png;base64,${png}`, detail: 'low' }] },
    { type: 'function_call', call_id: 'c1', name: 'capture', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'captured' }, responsesImage] }
  ] }, 'responses', '/tmp');
  expect(responses.imageInput).toBe(true);
  expect(responses.messages).toEqual([
    { role: 'user', content: 'plain only' },
    { role: 'user', content: [
      { type: 'text', text: 'see this' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail: 'low' } }
    ] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'capture', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: [
      { type: 'text', text: 'captured' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }
    ] }
  ]);

  const messages = decode({ model: 'grunt', messages: [
    { role: 'user', content: [image] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'a.png' } }] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'shot' }, image] },
      { type: 'image', source: { type: 'url', url: 'https://example.com/photo.jpg' } }
    ] }
  ] }, 'messages', '/tmp');
  expect(messages.imageInput).toBe(true);
  expect(messages.messages).toEqual([
    { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'Read', arguments: '{"path":"a.png"}' } }] },
    { role: 'tool', tool_call_id: 'toolu_1', content: [{ type: 'text', text: 'shot' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/photo.jpg' } }] }
  ]);

  // Tool arguments containing {"type":"image"} never flag imageInput even when omitImages is false.
  const toolArg = decode({ model: 'grunt', messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: { type: 'image' } }] }] }, 'messages', '/tmp');
  expect(toolArg.imageInput).toBeUndefined();
});

it('substitutes unforwardable image block references with deterministic notes on both image-capable and text-only routes', async () => {
  const unsupported = { type: 'input_image', file_id: 'file_123' };
  const payload = { model: 'grunt', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, unsupported] }] };
  expect(decode(payload, 'responses', '/tmp').messages).toEqual([{ role: 'user', content: 'look' }]);
  for (const p of [pool({ image: ['kilo'] }), pool()]) {
    const ok = await post(p.app, 'responses', payload);
    expect(ok.status).toBe(200);
    expect(p.items.flatMap(seen)[0]!.messages[0]!.content).toContain('[image omitted:');
    expect(p.items.flatMap(seen)[0]!.imageInput).toBeUndefined();
  }
});

it('requires an image-capable route when requireImage is set and skips text-only fallback', () => {
  const request: ModelRequest = {
    model: 'grunt',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'are the units drawn on the road?' }, chatImage] }],
    tools: [],
    cwd: '/tmp',
    stream: false,
    imageInput: true,
    requireImage: true
  };
  expect(textOnlyImageHistory(request)).toBeUndefined();
});

it('routes X-Grunt-Require-Image: 1 only to image-capable routes with normal failover and leaves session pinning on text-only primary untouched', async () => {
  // Only Kilo and Runcrate accept images in this pool.
  const { items, app } = pool({ ids: ['zro', 'kilo', 'runcrate'], image: ['kilo', 'runcrate'], fit: 'possible' });
  const zro = items.find(item => item.id === 'zro')!;
  const runcrate = items.find(item => item.id === 'runcrate')!;
  const kilo = items.find(item => item.id === 'kilo')!;

  // 1. Main coding session pins to zro with X-Grunt-Session-Id.
  const sessionTurn1 = await post(app, 'chat/completions', {
    model: 'grunt',
    messages: [{ role: 'user', content: 'build the minimap' }]
  }, { 'X-Grunt-Session-Id': 'pi-session-1' });
  expect(sessionTurn1.status).toBe(200);
  expect(sessionTurn1.headers.get('x-grunt-source')).toBe('zro');

  // 2. First vision route (kilo) fails -> fails over to second image route (runcrate), never touches text-only zro.
  vi.mocked(kilo.complete).mockRejectedValueOnce(new SourceError('quota', 'limit', 3600));
  vi.mocked(runcrate.complete).mockResolvedValueOnce({ text: 'Yes, three units are drawn on the road.' });
  const lookResponse = await post(app, 'chat/completions', {
    model: 'grunt',
    stream: false,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'are the units drawn on the road?' }, chatImage] }]
  }, { 'X-Grunt-Require-Image': '1' });
  expect(lookResponse.status).toBe(200);
  expect(lookResponse.headers.get('x-grunt-source')).toBe('runcrate');
  expect(await lookResponse.json()).toMatchObject({
    choices: [{ message: { content: 'Yes, three units are drawn on the road.' } }]
  });
  expect(seen(kilo)).toHaveLength(1);
  expect(seen(runcrate)).toHaveLength(1);
  expect(seen(runcrate)[0]).toMatchObject({ imageInput: true, requireImage: true });
  expect(seen(runcrate)[0]!.messages[0]).toEqual({
    role: 'user',
    content: [{ type: 'text', text: 'are the units drawn on the road?' }, chatImage]
  });

  // 3. Main coding session stays pinned to zro after the look call.
  const sessionTurn2 = await post(app, 'chat/completions', {
    model: 'grunt',
    messages: [
      { role: 'user', content: 'build the minimap' },
      { role: 'assistant', content: 'zro done' },
      { role: 'user', content: 'great, keep going' }
    ]
  }, { 'X-Grunt-Session-Id': 'pi-session-1' });
  expect(sessionTurn2.status).toBe(200);
  expect(sessionTurn2.headers.get('x-grunt-source')).toBe('zro');
  expect(seen(zro)).toHaveLength(2);
});

it('rejects X-Grunt-Require-Image: 1 when no image-capable route is available instead of falling back to text-only', async () => {
  // Pool with only text-only routes -> HTTP 400 RequestError.
  const textOnly = pool({ ids: ['zro', 'runcrate'] });
  const noVision = await post(textOnly.app, 'chat/completions', {
    model: 'grunt',
    stream: false,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'are the units drawn on the road?' }, chatImage] }]
  }, { 'X-Grunt-Require-Image': '1' });
  expect(noVision.status).toBe(400);
  expect(textOnly.items.flatMap(seen)).toHaveLength(0);

  // Pool where the only image-capable route is exhausted -> HTTP 429, healthy text-only route is never tried.
  const exhausted = pool({ ids: ['zro', 'kilo'], image: ['kilo'] });
  vi.mocked(exhausted.items.find(item => item.id === 'kilo')!.complete).mockRejectedValue(new SourceError('quota', 'daily limit', 6 * 3600));
  const blocked = await post(exhausted.app, 'chat/completions', {
    model: 'grunt',
    stream: false,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'are the units drawn on the road?' }, chatImage] }]
  }, { 'X-Grunt-Require-Image': '1' });
  expect(blocked.status).toBe(429);
  expect(seen(exhausted.items.find(item => item.id === 'zro')!)).toHaveLength(0);
});
