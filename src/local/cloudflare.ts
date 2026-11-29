import { constants } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { configRoot } from '../brand.js';
import { readDataSharingConsent } from './data-sharing.js';
import { FreeApi } from './free-api.js';
import type { FreeApiGrant } from './free-api.js';
import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { validateProviderGrant } from './provider-grant.js';
import { calendarQuotaDelay } from './quota-policy.js';
import { SourceError } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { readVaultGrant } from './vault.js';

export const CLOUDFLARE_GEMMA = '@cf/google/gemma-4-26b-a4b-it';
export const CLOUDFLARE_ORIGIN = 'https://api.cloudflare.com';
const ACCOUNT_ID = /^[a-f0-9]{32}$/;
// Workers AI code 3036: the account used its daily free Neuron allocation.
const DAILY_ALLOCATION_USED = 3036;

export interface CloudflareGrant extends FreeApiGrant { account_id: string }
export const isCloudflareAccountId = (value: unknown): value is string => typeof value === 'string' && ACCOUNT_ID.test(value);
// The Workers AI OpenAI-compatible base for one account under an API or Squire egress base.
export const cloudflareAccountBase = (base: string, account: string) => `${base.replace(/\/$/, '')}/client/v4/accounts/${account}/ai`;

function validate(value: unknown): CloudflareGrant {
  const grant = value as Partial<CloudflareGrant> | null;
  if (!grant || !isCloudflareAccountId(grant.account_id)) throw new Error('Cloudflare Workers AI account is not configured');
  return { ...validateProviderGrant(grant), account_id: grant.account_id };
}

// The receipt names the account. The key is in the local Grunt vault, or for a
// Squire egress grant, in the receipt itself as other providers keep theirs.
export async function readCloudflareGrant(location = configRoot(), env: NodeJS.ProcessEnv = process.env): Promise<CloudflareGrant> {
  const file = await openPrivateFile(join(location, 'cloudflare.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  let saved: Record<string, unknown>;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600)) throw new Error('Unsafe Cloudflare grant file');
    saved = JSON.parse(await file.readFile('utf8')) as Record<string, unknown>;
  } finally { await file.close(); }
  if (saved?.token === undefined) {
    const vaulted = await readVaultGrant('cloudflare', location, env);
    if (!vaulted) throw new Error('Cloudflare Workers AI access is not configured');
    return validate({ base_url: vaulted.base_url, token: vaulted.token, account_id: saved?.account_id });
  }
  return validate(saved);
}

export async function writeCloudflareGrant(grant: CloudflareGrant | { account_id: string }, location = configRoot()) {
  if (!isCloudflareAccountId(grant.account_id)) throw new Error('Cloudflare Workers AI account is not configured');
  const value = 'token' in grant ? validate(grant) : { account_id: grant.account_id };
  await mkdir(location, { recursive: true, mode: 0o700 });
  const temporary = join(location, `cloudflare.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temporary, join(location, 'cloudflare.json'));
  } finally { await rm(temporary, { force: true }); }
}

// A daily-allocation 429 carries no Retry-After. Give it the 00:00 UTC reset so the
// route rests until then; other 429s, such as busy capacity, keep normal handling.
function dailyAllocationFetch(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetcher(input, init);
    if (response.status !== 429 || response.headers.has('Retry-After')) return response;
    const body = await response.clone().json().catch(() => undefined) as { errors?: { code?: unknown }[] } | undefined;
    if (!body?.errors?.some(error => error?.code === DAILY_ALLOCATION_USED)) return response;
    await response.body?.cancel();
    return new Response(null, { status: 429, headers: { 'Retry-After': String(calendarQuotaDelay('cloudflare') ?? 3600) } });
  };
}

export class Cloudflare implements Source {
  readonly inferenceOnly = true;
  readonly reportsOutput = true;
  readonly reportsProgress = true;
  readonly id = 'cloudflare';
  readonly supportsFunctionTools = true;
  private source: FreeApi;
  private location: string;
  constructor(private options: { directory?: string; fetcher?: typeof fetch; timeout?: number; loadGrant?: () => Promise<CloudflareGrant> } = {}) {
    this.location = options.directory ?? configRoot();
    this.source = new FreeApi('cloudflare', {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      fetcher: dailyAllocationFetch(options.fetcher ?? fetch),
      verifyModel: model => model === CLOUDFLARE_GEMMA,
      loadGrant: async () => {
        const grant = await this.grant();
        return { base_url: cloudflareAccountBase(grant.base_url, grant.account_id), token: grant.token };
      }
    });
  }
  private approved = async () => (await readDataSharingConsent(this.location, [this.id])).includes(this.id);
  private grant() { return (this.options.loadGrant?.() ?? readCloudflareGrant(this.location)).then(validate); }
  // Local configuration only; a live request costs Neurons from the daily allocation.
  async available() {
    if (!await this.approved()) return false;
    try { await this.grant(); return true; } catch { return false; }
  }
  async complete(request: ModelRequest, signal: AbortSignal, output?: () => void) {
    signal.throwIfAborted();
    if (!await this.approved()) throw new SourceError('refused', 'Cloudflare Workers AI data sharing is not approved; rerun usegrunt setup');
    return this.source.complete({ ...request, model: this.id }, signal, output);
  }
  async close() { await this.source.close(); }
}
