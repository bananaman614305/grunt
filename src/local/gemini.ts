import { constants } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readDataSharingConsent } from './data-sharing.js';
import { FreeApi, FREE_API_PROVIDERS } from './free-api.js';
import type { FreeApiGrant } from './free-api.js';
import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { credentialFingerprint, defaultProviderOrigin, readVaultGrant, validateDirectOrigin, withNamedLock, writeVaultEntry } from './vault.js';

import type { ModelRequest, ToolCall } from './source-contract.js';

const id = 'gemini';
export const GEMINI_STORE = { service: id, label: 'grunt', api_hosts: [new URL(defaultProviderOrigin(id)).hostname], auth_shape: 'bearer' };

async function verifiedGrant(directory: string): Promise<FreeApiGrant> {
  if (!(await readDataSharingConsent(directory, [id])).includes(id)) throw new Error(`${id} requires data-sharing approval`);
  const grant = await readVaultGrant(id, directory);
  if (!grant || grant.source !== 'squire') throw new Error(`${id} requires a free account connected through Squire`);
  const file = await openPrivateFile(join(directory, `${id}-free.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.size > 1024) throw new Error('Unsafe free account receipt');
    const receipt = JSON.parse(await file.readFile('utf8'));
    if (receipt?.credential_sha256 !== credentialFingerprint(grant)) throw new Error(`${id} key does not match the free account receipt`);
    return grant;
  } finally { await file.close(); }
}

type SignedToolCall = ToolCall & { extra_content?: { google?: { thought_signature?: unknown } } };
const MAX_SIGNATURES = 256;
const MAX_SIGNATURE_LENGTH = 64 * 1024;
// Official Gemini sentinel for replaying tool calls that originated from another
// provider, predated a restart, or aged out of the in-memory signature cache.
export const GEMINI_SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

export class GeminiApi extends FreeApi {
  // Grunt's three client APIs all preserve tool IDs. Keep the provider's opaque
  // signature in memory so clients can replay the call through any of them.
  private signatures = new Map<string, { id: string; signature: string }>();

  constructor(directory: string, options: { fetcher?: typeof fetch; loadGrant?: () => Promise<FreeApiGrant> } = {}) {
    // Gemini's upstream SSE can omit the tool-call fragment index. Grunt can
    // still send a streamed client response from the complete upstream reply.
    super(id, {
      ...options, expectedModel: FREE_API_PROVIDERS.gemini.model, allowStream: false,
      loadGrant: options.loadGrant ?? (() => verifiedGrant(directory))
    });
  }

  private restore(call: ToolCall): SignedToolCall {
    const saved = this.signatures.get(call.id);
    return saved ? { ...call, id: saved.id, extra_content: { google: { thought_signature: saved.signature } } } : call;
  }

  private restoreCalls(calls: ToolCall[]): SignedToolCall[] {
    const restored = calls.map(call => this.restore(call));
    if (!restored.length) return restored;
    const first = restored[0]!;
    const signature = first.extra_content?.google?.thought_signature;
    if (typeof signature !== 'string' || !signature.length) {
      restored[0] = {
        ...first,
        extra_content: {
          ...first.extra_content,
          google: { ...first.extra_content?.google, thought_signature: GEMINI_SKIP_THOUGHT_SIGNATURE }
        }
      };
    }
    return restored;
  }

  private remember({ extra_content, ...call }: SignedToolCall): ToolCall {
    const signature = extra_content?.google?.thought_signature;
    if (typeof signature !== 'string' || !signature.length || signature.length > MAX_SIGNATURE_LENGTH) return call;
    const id = `call_grunt_${randomUUID()}`;
    if (this.signatures.size >= MAX_SIGNATURES) this.signatures.delete(this.signatures.keys().next().value!);
    this.signatures.set(id, { id: call.id, signature });
    return { ...call, id };
  }

  override async complete(request: ModelRequest, caller: AbortSignal, output?: () => void) {
    const messages = request.messages.map(message => {
      const saved = message.tool_call_id && this.signatures.get(message.tool_call_id);
      if (saved) return { ...message, tool_call_id: saved.id };
      if (Array.isArray(message.tool_calls)) return { ...message, tool_calls: this.restoreCalls(message.tool_calls) };
      return message;
    });
    const result = await super.complete({ ...request, messages }, caller, output);
    if (result.calls) result.calls = result.calls.map(call => this.remember(call));
    return result;
  }

  override async close() {
    await super.close();
    this.signatures.clear();
  }
}

export async function setupGemini(signupUrl: string, options: {
  directory: string;
  notify(line: string): void;
  signup(goal: string): Promise<FreeApiGrant>;
  background?: boolean;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}) {
  const { directory, notify, signal } = options;
  signal?.throwIfAborted();
  if (!(await readDataSharingConsent(directory, [id])).includes(id)) throw new Error(`${id} requires data-sharing approval`);
  if (await verifiedGrant(directory).catch(() => undefined)) {
    notify(`${id}: saved free account reused`);
    return 'reused' as const;
  }
  if (options.background) throw new Error(`${id} has no verified free account`);
  const store = GEMINI_STORE;
  const goal = `Use the user's Squire-connected identity at ${signupUrl}. Reuse their free account or create one ordinary free account if needed. Verify in the console that the project or organization for this key is on the Free tier and has no active billing or payment method. If you cannot verify Free, stop without capturing. Never activate billing, enter payment details, top up, start a paid trial, or change the billing settings. Reuse a visible working key or create one key named grunt under that verified free project or organization. Capture it directly with service ${id}, label ${store.label}, api_hosts ${JSON.stringify(store.api_hosts)}, auth_shape bearer. Never include the key in the result. Finish after the free tier check and key capture.`;
  const grant = await options.signup(goal);
  const origin = validateDirectOrigin(id, grant.base_url);
  const source = new GeminiApi(directory, { loadGrant: async () => grant, ...(options.fetcher ? { fetcher: options.fetcher } : {}) });
  try {
    const probeSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(60000)]);
    const reply = await source.complete({ model: id, cwd: directory, messages: [{ role: 'user', content: 'Reply with one word: ready' }],
      tools: [], stream: false, maxTokens: 256 }, probeSignal);
    probeSignal.throwIfAborted();
    if (!reply.text.trim()) throw new Error(`${id} returned no text in the free account probe`);
  } finally { await source.close(); }
  await withNamedLock(directory, `${id}-free-account`, async () => {
    signal?.throwIfAborted();
    const receipt = join(directory, `${id}-free.json`);
    const temporary = join(directory, `${id}-free.${randomUUID()}.tmp`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, JSON.stringify({ credential_sha256: credentialFingerprint(grant) }), { mode: 0o600, flag: 'wx' });
      await writeVaultEntry(id, { api_key: grant.token, origin, source: 'squire' }, directory);
      await rename(temporary, receipt);
    } finally { await rm(temporary, { force: true }); }
  });
  notify(`${id}: verified free account connected through the local Grunt vault`);
}
