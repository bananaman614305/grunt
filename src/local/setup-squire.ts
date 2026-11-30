import type { SquireGrantSource } from './provider-grant.js';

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
  field_names: string[];
  auth_strategy?: string | null;
}

export interface SquireCredentialSummary {
  reference: string;
  service?: string;
  label?: string;
  field_names?: string[];
  allowed_hosts?: string[];
  auth_strategy?: string;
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
}

export type SquireCredentialExportResult =
  | { status: 'credential_fetched'; fields: Record<string, unknown> }
  | { status: 'approval_pending'; approval_id: string; approval_url: string; expires_at?: string }
  | { status: 'refused'; reason: string };

// The browser adapter implements this narrow setup contract. It does not use
// the SDK's legacy runs API: signup is driven by local operate_drive calls.
export interface SetupSquire extends SquireGrantSource {
  credentials: {
    list(): Promise<SquireCredential[]>;
    grant(reference: string): Promise<{ base_url: string; token: string }>;
  };
  runs: {
    start(input: ProvisionInput): Promise<SquireRun>;
    get(id: string): Promise<{ state: string; approval_url?: string; reason?: string; diagnostic?: SquireDiagnostic }>;
    timeout?(id: string): Promise<void>;
  };
}

export interface SquireBrowserCapabilities {
  call(name: string, args: Record<string, unknown>, connectionCheck?: boolean): Promise<Record<string, unknown>>;
  signup(service: string, url: string, goal: string, facts?: Record<string, string>): Promise<void>;
}

export type SquireSetupClient = SetupSquire & {
  call?: SquireBrowserCapabilities['call'];
  signup?: SquireBrowserCapabilities['signup'];
};
