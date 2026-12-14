import { readBoundedJson } from './http-transport.js';
import { bundledRuntimeRegistry, type DeclarativeAdapter, type DeclarativeBillingCheck, type Registry } from '../registry.js';
import { diagnosticFetch } from './diagnostic-types.js';
import type { FreeApiGrant } from './free-api.js';
import { isCompatibleCatalogOffer } from './declarative-api.js';
import { preferredLiveModel } from './model-catalog.js';
import { extractCatalogTokenLimits, SourceError } from './source-contract.js';
import { validateGrantReceipt, validateProviderGrant } from './provider-grant.js';
import { credentialFingerprint, isVaultProvider, providerVerificationOrigins, validateDirectOrigin, validateProviderRequestUrl } from './vault.js';

export interface GrantContext {
  reference?: string;
  secretPlaceholder?: string;
}
type SquireCaller = { call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> };
export class GrantVerificationError extends Error {}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function passesBillingCheck(raw: unknown, check: DeclarativeBillingCheck) {
  const root = object(raw);
  const data = (check.unwrapData && object(root?.data)) || root;
  if (!data && !Array.isArray(raw)) return false;
  if (check.requireOne && !check.requireOne.some(field => data?.[field] !== undefined)) return false;
  if (check.zeroIfPresent?.some(field => data?.[field] !== undefined && data[field] !== 0)) return false;
  if (check.equals && !Object.entries(check.equals).every(([field, expected]) =>
    field.split('.').reduce<unknown>((value, part) => object(value)?.[part], data) === expected)) return false;
  if (!check.emptyArrayAt) return true;
  const entries = check.emptyArrayAt.map(field => field ? data?.[field] : raw).find(Array.isArray);
  return entries?.length === 0;
}

export function newGrantProof(adapter: DeclarativeAdapter, grant: FreeApiGrant) {
  const config = adapter.declarative.compatibleApi?.receipt;
  if (!config) throw new Error(`${adapter.id} does not use a verification receipt`);
  return {
    ...Object.fromEntries(config.requiredTrue.map(field => [field, true])),
    verified_at: new Date().toISOString(),
    credential_sha256: credentialFingerprint(grant)
  };
}

export function checkGrantProof(adapter: DeclarativeAdapter, grant: FreeApiGrant, proof: unknown) {
  const config = adapter.declarative.compatibleApi?.receipt;
  if (!config) throw new Error(`${adapter.id} does not use a verification receipt`);
  try { return validateGrantReceipt(adapter.id, config, { ...object(proof), ...grant }, true); }
  catch { throw new GrantVerificationError(`${adapter.id} needs free-account verification matching the exact credential`); }
}

// Billing hosts are pinned independently of the inference grant. For Squire
// egress, the browser vault credential stays inside use_credential.
export async function verifyBillingGrant(adapter: DeclarativeAdapter, input: FreeApiGrant, options: GrantContext & {
  transport: 'direct' | 'egress';
  squire?: SquireCaller;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  registry?: Registry;
}) {
  const { id } = adapter;
  const { billingChecks, catalogAvailabilityPath } = adapter.declarative.compatibleApi ?? {};
  if (!isVaultProvider(id) || !billingChecks || !catalogAvailabilityPath) throw new GrantVerificationError(`${id} billing checks are missing`);
  const origin = providerVerificationOrigins(id)[0];
  if (!origin) throw new GrantVerificationError(`${id} billing origin is missing`);
  const direct = options.transport === 'direct';
  const grant = validateProviderGrant(input);
  if (direct) {
    try { validateDirectOrigin(id, grant.base_url); }
    catch { throw new GrantVerificationError(`${id} direct verification requires its pinned inference origin`); }
  } else if (!options.reference?.trim() || !options.squire) {
    throw new GrantVerificationError(`${id} Squire billing verification requires a Squire credential reference`);
  }
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(15000)]);
  const fetcher = options.fetcher ?? fetch;
  const rejectHttp = (status: number, endpoint: 'account' | 'models', rejectedStatuses: number[]) => {
    if (rejectedStatuses.includes(status)) {
      throw new SourceError(status === 401 ? 'logged_out' : 'refused', `${id} returned HTTP ${status}`, undefined, undefined,
        { httpStatus: status, transport: 'http', httpMethod: 'GET', endpointLabel: endpoint });
    }
    throw new GrantVerificationError(`${id} ${endpoint} verification returned HTTP ${status}`);
  };
  const read = async (url: string, endpoint: 'account' | 'models', rejectedStatuses: number[] = []): Promise<unknown> => {
    const response = await diagnosticFetch(fetcher, id, endpoint)(url, {
      headers: { Authorization: `Bearer ${grant.token}` }, redirect: 'error', signal
    });
    if (!response.ok) {
      await response.body?.cancel();
      rejectHttp(response.status, endpoint, rejectedStatuses);
    }
    return readBoundedJson(response, signal, 4 * 1024 * 1024);
  };
  const readBilling = async (path: string): Promise<unknown> => {
    const url = validateProviderRequestUrl(id, `${origin}${path}`, 'verification');
    if (direct) return read(url, 'account');
    signal.throwIfAborted();
    const result = await options.squire!.call('use_credential', {
      reference: options.reference,
      http: { method: 'GET', url, headers: { Authorization: 'Bearer ' + (options.secretPlaceholder ?? '${SECRET}') } }
    });
    signal.throwIfAborted();
    const response = object(result.response);
    if (typeof response?.status !== 'number' || !Number.isInteger(response.status) || typeof response.body !== 'string' || response.truncated === true) {
      throw new GrantVerificationError(`${id} Squire billing verification returned an invalid response`);
    }
    if (response.status < 200 || response.status >= 300) rejectHttp(response.status, 'account', [401]);
    return JSON.parse(response.body);
  };
  try {
    const reports: unknown[] = [];
    for (const check of billingChecks) reports.push(await readBilling(check.path));
    if (!billingChecks.every((check, index) => passesBillingCheck(reports[index], check))) {
      throw new GrantVerificationError(`${id} free-account and top-ups-disabled verification failed`);
    }
    const url = `${grant.base_url}${catalogAvailabilityPath}`;
    const models = object(await read(direct ? validateProviderRequestUrl(id, url, 'direct') : url, 'models', direct ? [] : [401, 403]))?.data;
    const rows = Array.isArray(models) ? models.flatMap(entry => {
      const row = object(entry);
      return row && isCompatibleCatalogOffer(adapter, row) ? [row] : [];
    }) : [];
    const offered = rows.map(row => String(row.id));
    const contexts = Object.fromEntries(rows.flatMap(row => {
      const tokens = extractCatalogTokenLimits(row)?.contextWindow;
      return tokens === undefined ? [] : [[String(row.id), tokens]];
    }));
    const activeRegistry = options.registry ?? bundledRuntimeRegistry;
    if (!preferredLiveModel(adapter, undefined, offered, activeRegistry, contexts)) {
      throw new GrantVerificationError(`${id} key does not have access to ${adapter.model ?? 'an eligible catalog model'}`);
    }
    return newGrantProof(adapter, grant);
  } catch (error) {
    if (error instanceof GrantVerificationError || error instanceof SourceError) throw error;
    options.signal?.throwIfAborted();
    throw new GrantVerificationError(`${id} billing verification failed`);
  }
}
