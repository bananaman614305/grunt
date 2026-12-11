import { migratedAdapter } from './declarative-transport.js';
import { bundledDeclarativeEntry, setupAccountPath } from '../declarative-api.js';
import type { FreeApiGrant } from '../free-api.js';
import { checkGrantProof, newGrantProof, verifyBillingGrant } from '../grant-verification.js';
import { accountIdentifier, readAccountGrant, readGrantReceipt, validateProviderGrant, writeDeclarativeProviderGrant, writeGrantReceipt } from '../provider-grant.js';
import { providerDirectOrigins, providerVerificationOrigins } from '../vault.js';

const zro = bundledDeclarativeEntry('zro')!;
const runcrate = bundledDeclarativeEntry('runcrate')!;
const cloudflare = migratedAdapter('cloudflare');
const zroReceipt = zro.declarative.compatibleApi!.receipt!;
const runcrateReceipt = runcrate.declarative.compatibleApi!.receipt!;

export const ZRO_DEEPSEEK = zro.model;
export const RUNCRATE_DEEPSEEK = 'deepseek-ai/DeepSeek-V4.1-Flash';
export const TOKENHARBOR_DEEPSEEK = bundledDeclarativeEntry('tokenharbor')!.model;
export const CLOUDFLARE_GEMMA = cloudflare.model;
export const RUNCRATE_ORIGIN = providerDirectOrigins('runcrate')[0]!;
export const RUNCRATE_BILLING_ORIGIN = providerVerificationOrigins('runcrate')[0]!;
export { GrantVerificationError as RuncrateVerificationError } from '../grant-verification.js';

export const readZroGrant = (directory: string, env?: NodeJS.ProcessEnv) => readGrantReceipt('zro', zroReceipt, directory, env);
export const readRuncrateGrant = (directory: string, env?: NodeJS.ProcessEnv) => readGrantReceipt('runcrate', runcrateReceipt, directory, env);
export const writeZroGrant = (grant: FreeApiGrant, directory: string, env?: NodeJS.ProcessEnv) =>
  writeGrantReceipt('zro', zroReceipt, { ...grant, ...newGrantProof(zro, validateProviderGrant(grant)) }, directory, env ? { env } : {});
export const writeRuncrateGrant = async (grant: FreeApiGrant, directory: string, options?: { verification: unknown }) =>
  writeGrantReceipt('runcrate', runcrateReceipt, checkGrantProof(runcrate, validateProviderGrant(grant), options?.verification), directory);
export const writeTokenHarborGrant = (grant: FreeApiGrant, directory: string) =>
  writeDeclarativeProviderGrant('tokenharbor', validateProviderGrant(grant), directory);
export const readCloudflareGrant = (directory: string, env?: NodeJS.ProcessEnv) => readAccountGrant('cloudflare', 'account_id', directory, env);
export const writeCloudflareGrant = async (grant: FreeApiGrant & { account_id: string }, directory: string) =>
  writeDeclarativeProviderGrant('cloudflare', { ...validateProviderGrant(grant), account_id: accountIdentifier(grant.account_id) }, directory);

type BillingOptions = Omit<Parameters<typeof verifyBillingGrant>[2], 'transport'>;
export const verifyRuncrateDirectGrant = (grant: FreeApiGrant, options: BillingOptions = {}) =>
  verifyBillingGrant(runcrate, grant, { ...options, transport: 'direct' });
export const verifyRuncrateSquireGrant = (grant: FreeApiGrant, options: BillingOptions = {}) =>
  verifyBillingGrant(runcrate, grant, { ...options, transport: 'egress' });
export const setupCloudflare = (options: Parameters<typeof setupAccountPath>[1]) => setupAccountPath(cloudflare, options);
