import { isDeadReference } from './dead-key.js';
import { isApiKeyFieldName, redactVaultSecrets } from './vault.js';
import type { VaultProvider } from './vault.js';

export interface SquireGrantSource {
  credentials: { grant(reference: string): Promise<{ base_url: string; token: string }> };
  stagedGrant?(provider: string): { base_url: string; token: string } | undefined;
  withStagedCapture?<T>(provider: string, work: () => Promise<T>): Promise<T>;
  materializeDirectVaultGrant?(
    provider: VaultProvider,
    reference: string,
    options?: {
      directory?: string;
      origin?: string;
      field?: string;
      reason?: string;
      onApproval?: (info: { approvalId: string; approvalUrl: string }) => Promise<void> | void;
      waitForApproval?: boolean;
      pollIntervalMs?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
      // Return the approved key without writing the local vault, so the caller can verify it first.
      stage?: boolean;
    }
  ): Promise<{ base_url: string; token: string }>;
}

export interface ProvisionInput {
  service: string;
  plan: string;
  project_name: string;
  category: string;
  cost_cents: number;
  recurrence: 'one_time' | 'monthly' | 'yearly' | 'none';
  idempotency_key?: string;
}

export interface SquireCredential {
  service: string | null;
  reference: string;
  label?: string;
  field_names: string[];
  auth_strategy?: string | null;
}

export interface SquireCredentialSummary {
  reference: string;
  service?: string;
  label?: string;
  field_names?: string[];
  allowed_hosts?: string[];
  auth_strategy?: string | null;
}

export type SquireDiagnostic = {
  question?: string;
  confidence?: number;
  reason?: string;
};

export interface SquireRun {
  run: { id: string; state: string };
  decision: 'silent' | 'needs_approval' | 'reject' | 'drop';
  approval_url?: string;
  reason?: string;
  diagnostic?: SquireDiagnostic;
  ownerAction?: true;
}

export type SquireCredentialExportResult =
  | { status: 'credential_fetched'; fields: Record<string, unknown> }
  | { status: 'approval_pending'; approval_id: string; approval_url: string; expires_at?: string }
  | { status: 'refused'; reason: string };

export interface SetupSquire extends SquireGrantSource {
  credentials: {
    list(): Promise<SquireCredential[]>;
    grant(reference: string): Promise<{ base_url: string; token: string }>;
  };
  runs: {
    start(input: ProvisionInput): Promise<SquireRun>;
    get(id: string): Promise<{ state: string; approval_url?: string; reason?: string; diagnostic?: SquireDiagnostic; ownerAction?: true }>;
    timeout?(id: string): Promise<void>;
  };
  cancelSignup?(provider: string): Promise<void>;
}

export interface SquireBrowserCapabilities {
  call(name: string, args: Record<string, unknown>, connectionCheck?: boolean): Promise<Record<string, unknown>>;
  signup(service: string, url: string, goal: string, facts?: Record<string, string>, signal?: AbortSignal): Promise<void>;
}

export type SquireSetupClient = SetupSquire & {
  call?: SquireBrowserCapabilities['call'];
  signup?: SquireBrowserCapabilities['signup'];
  cancelSignup?(provider: string): Promise<void>;
};

/**
 * The API key field of a saved Squire credential for `service`, if it holds
 * one. `acceptsField` narrows the field names a caller trusts; by default any
 * `isApiKeyFieldName` field qualifies.
 */
export function matchApiKeyCredential(
  credential: { service?: string | null | undefined; auth_strategy?: string | null | undefined; field_names?: readonly unknown[] | undefined },
  service: string,
  acceptsField: (field: string) => boolean = field => isApiKeyFieldName(field, service)
): string | undefined {
  if (credential.service?.trim().toLowerCase() !== service.trim().toLowerCase()) return undefined;
  if (credential.auth_strategy != null && credential.auth_strategy !== 'api_key') return undefined;
  if (!Array.isArray(credential.field_names)) return undefined;
  return credential.field_names.find((field): field is string => typeof field === 'string' && acceptsField(field));
}

export function sanitizeSquireReason(value: string): string {
  return redactVaultSecrets(value)
    .replace(/[A-Za-z0-9_+/-]{32,}={0,2}/g, '[redacted]')
    .replace(/\p{Cc}|\p{Cf}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface SquireApiKeyLookup {
  service: string;
  label: string;
  host: string;
  exactHost?: boolean;
  displayName?: string;
  rejectMalformedMessage?: string;
  directory?: string;
}

export async function listSquireApiKeyCredentials(
  squire: Pick<SquireSetupClient, 'call' | 'stagedGrant'>,
  lookup: SquireApiKeyLookup
): Promise<SquireCredentialSummary[]> {
  const displayName = lookup.displayName ?? lookup.service;
  if (!squire.call) throw new Error(`${displayName} requires service-scoped vault lookup`);
  const result = await squire.call('list_credentials', { service: lookup.service, fields: 'summary' });
  if (!Array.isArray(result.credentials)) throw new Error(`${displayName} vault lookup did not complete`);
  const isValid = (item: SquireCredentialSummary) => typeof item.reference === 'string'
    && item.reference.startsWith('vault://')
    && Array.isArray(item.allowed_hosts)
    && (lookup.exactHost
      ? item.allowed_hosts.length === 1 && item.allowed_hosts[0] === lookup.host
      : item.allowed_hosts[0] === lookup.host)
    && item.field_names?.length === 1
    && matchApiKeyCredential(item, lookup.service, field => /^(value|api_?key|token|key)$/i.test(field)) !== undefined;
  const labeled = (result.credentials as SquireCredentialSummary[]).filter(item =>
    item?.service?.trim().toLowerCase() === lookup.service && item.label === lookup.label
  );
  if (lookup.rejectMalformedMessage && labeled.some(item => !isValid(item))) {
    throw new Error(lookup.rejectMalformedMessage);
  }
  const valid = labeled.filter(isValid);
  if (!lookup.directory) return valid;
  const stagedGrant = squire.stagedGrant?.(lookup.service);
  const alive: SquireCredentialSummary[] = [];
  for (const item of valid) {
    if (await isDeadReference(lookup.directory, lookup.service, item.reference, { stagedGrant })) continue;
    alive.push(item);
  }
  return alive;
}
