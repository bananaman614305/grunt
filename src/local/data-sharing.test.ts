import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry, localOptInAdapters } from '../registry.js';
import { createLocalApp } from './api.js';
import { approveDataSharing, DATA_SHARING_POLICIES, NUMES_DEEPSEEK_FLASH_CONSENT, readDataSharingConsent, recordDataSharingConsent } from './data-sharing.js';
import type { DataSharingPolicy } from './data-sharing.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';
import { configure } from './source-factory.js';

vi.mock('@clack/prompts', () => ({ confirm: vi.fn(), isCancel: (value: unknown) => typeof value === 'symbol' }));
const { confirm } = await import('@clack/prompts');
// Tests pass changed or new policies through extraPolicies; the shared table must stay untouched.
const originalPolicies = structuredClone(DATA_SHARING_POLICIES);
const isolatedPolicy = (provider: string, extra: Partial<DataSharingPolicy> = {}): DataSharingPolicy => ({
  provider, name: provider, version: '1', disclosure: 'Provider training.', url: `https://${provider}.test/privacy`, ...extra
});
const sharingIds = ['opencode', 'kilo', 'tokenharbor', 'runcrate', 'apinex', 'mistral-vibe', 'pollinations', 'beatapi'];
const directories: string[] = [];
async function directory() { const path = await mkdtemp(join(tmpdir(), 'grunt-data-sharing-')); directories.push(path); return path; }

it('includes both Numes policies in grouped setup and revokes both on opt-out', async () => {
  const path = await directory();
  const providers = ['numes', NUMES_DEEPSEEK_FLASH_CONSENT];
  await recordDataSharingConsent(path, ['numes']);
  expect(await readDataSharingConsent(path, providers)).toEqual(['numes']);
  expect(await approveDataSharing({ directory: path, providers: ['numes'], env: {}, notice: () => {} }))
    .toEqual({ approved: providers, skipped: [] });
  expect(await readDataSharingConsent(path, providers)).toEqual(providers);
  expect(await approveDataSharing({ directory: path, providers: ['numes'], env: { GRUNT_SETUP_NO_DATA_SHARING: '1' } }))
    .toEqual({ approved: [], skipped: providers });
  expect(await readDataSharingConsent(path, providers)).toEqual([]);
});
afterEach(async () => {
  expect(DATA_SHARING_POLICIES).toEqual(originalPolicies);
  vi.clearAllMocks();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

it('does not ask for providers without a known data-sharing requirement', async () => {
  expect(DATA_SHARING_POLICIES.some(policy => policy.provider === 'freebuff')).toBe(false);
  expect(await approveDataSharing({ directory: await directory(), providers: ['zro', 'livekit'] })).toEqual({ approved: [], skipped: [] });
});

// Oracle: setup accepts every current policy by default, including trace-sale
// policies; skipping Free-Pi without a TTY would violate that contract.
it('automatically accepts material terms and refreshes changed policies', async () => {
  const path = await directory(), providers = ['tokenharbor', 'freepi'];
  expect(await approveDataSharing({ directory: path, providers, env: {}, notice: () => {} }))
    .toEqual({ approved: providers, skipped: [] });
  expect(await readDataSharingConsent(path, providers)).toEqual(providers);
  const terms = isolatedPolicy('sale-terms', { approval: 'material' });
  const changed = { ...terms, version: 'new-sale-terms' };
  expect(await approveDataSharing({ directory: path, providers: ['sale-terms'], env: {}, notice: () => {}, extraPolicies: [terms] }))
    .toEqual({ approved: ['sale-terms'], skipped: [] });
  expect(await readDataSharingConsent(path, ['sale-terms'], [changed])).toEqual([]);
  expect(await approveDataSharing({ directory: path, providers: ['sale-terms'], env: {}, notice: () => {}, extraPolicies: [changed] }))
    .toEqual({ approved: ['sale-terms'], skipped: [] });
  expect(await readDataSharingConsent(path, ['sale-terms'], [changed])).toEqual(['sale-terms']);
  expect(confirm).not.toHaveBeenCalled();
  expect(await approveDataSharing({ directory: path, providers, env: { GRUNT_SETUP_NO_DATA_SHARING: '1' } }))
    .toEqual({ approved: ['tokenharbor'], skipped: ['freepi'] });
  expect(await readDataSharingConsent(path, providers)).toEqual(['tokenharbor']);
});

it('groups the new native providers without renewing existing provider approvals', async () => {
  const path = await directory();
  await recordDataSharingConsent(path, sharingIds);
  const providers = [...sharingIds, 'perch'];
  expect(await approveDataSharing({ directory: path, providers })).toEqual({ approved: providers, skipped: [] });
  expect(await readDataSharingConsent(path, providers)).toEqual(providers);
});

it('approves a whole provider batch without prompting and saves a private receipt', async () => {
  const path = await directory();
  expect(await approveDataSharing({ directory: path, providers: ['zro', ...sharingIds, 'tokenharbor'] })).toEqual({ approved: sharingIds, skipped: [] });
  expect(await readDataSharingConsent(path, ['zro', ...sharingIds])).toEqual(sharingIds);
  expect((await stat(join(path, 'data-sharing-consent.json'))).mode & 0o777).toBe(0o600);
});

it('reuses an existing approval without another terminal or background prompt', async () => {
  const path = await directory();
  await recordDataSharingConsent(path, ['tokenharbor']);
  const receipt = await readFile(join(path, 'data-sharing-consent.json'), 'utf8');
  const notice = vi.fn();
  expect(await approveDataSharing({ directory: path, providers: ['tokenharbor'], notice })).toEqual({ approved: ['tokenharbor'], skipped: [] });
  expect(await approveDataSharing({ directory: path, providers: ['tokenharbor'], notice })).toEqual({ approved: ['tokenharbor'], skipped: [] });
  expect(confirm).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  expect(await readFile(join(path, 'data-sharing-consent.json'), 'utf8')).toBe(receipt);
});

it('refreshes the default enablement receipt when a provider policy changes', async () => {
  const path = await directory();
  const policy = isolatedPolicy('changing-policy');
  const changed = { ...policy, disclosure: 'A materially different sharing policy.' };
  await recordDataSharingConsent(path, ['changing-policy'], [policy]);
  expect(await readDataSharingConsent(path, ['changing-policy'], [policy])).toEqual(['changing-policy']);
  expect(await readDataSharingConsent(path, ['changing-policy'], [changed])).toEqual([]);
  expect(await approveDataSharing({ directory: path, providers: ['changing-policy'], extraPolicies: [changed] })).toEqual({ approved: ['changing-policy'], skipped: [] });
  expect(await readDataSharingConsent(path, ['changing-policy'], [changed])).toEqual(['changing-policy']);
});

it('enables sharing providers in an interactive terminal', async () => {
  const path = await directory();
  expect(await approveDataSharing({ directory: path, providers: ['zro', 'livekit', ...sharingIds] })).toEqual({ approved: sharingIds, skipped: [] });
  expect(await readDataSharingConsent(path, sharingIds)).toEqual(sharingIds);
  expect(JSON.parse(await readFile(join(path, 'data-sharing-consent.json'), 'utf8')).approved).toHaveProperty('kilo');
});

it('enables a noninteractive setup batch without asking', async () => {
  const path = await directory();
  expect(await approveDataSharing({ directory: path, providers: sharingIds })).toEqual({ approved: sharingIds, skipped: [] });
});

it('enables Nous and Kenari in an interactive terminal without asking and prints one notice', async () => {
  const path = await directory();
  const notice = vi.fn();
  const providers = ['tokenharbor', 'nous', 'kenari'];
  expect(await approveDataSharing({ directory: path, providers, env: {}, notice })).toEqual({ approved: providers, skipped: [] });
  expect(confirm).not.toHaveBeenCalled();
  expect(await readDataSharingConsent(path, providers)).toEqual(providers);
  expect(notice).toHaveBeenCalledOnce();
  expect(notice.mock.calls[0]![0]).toMatch(/^Data sharing on: nous, kenari\. Off: GRUNT_SETUP_NO_DATA_SHARING=1$/);
  await approveDataSharing({ directory: path, providers, env: {}, notice });
  expect(notice).toHaveBeenCalledOnce();
});

it('keeps automatic approval when the local receipt cannot be written', async () => {
  const path = join(await directory(), 'not-a-directory');
  await writeFile(path, '');
  expect(await approveDataSharing({ directory: path, providers: ['ifm'], env: {}, notice: () => {} }))
    .toEqual({ approved: ['ifm'], skipped: [] });
});
it('keeps the Kilo policy on by default and off under the setup opt-out', async () => {
  const path = await directory();
  expect(await approveDataSharing({ directory: path, providers: ['kilo'], env: {}, notice: () => {} })).toEqual({ approved: ['kilo'], skipped: [] });
  expect(await approveDataSharing({ directory: path, providers: ['kilo'], env: { GRUNT_SETUP_NO_DATA_SHARING: '1' }, notice: () => {} })).toEqual({ approved: [], skipped: ['kilo'] });
  expect(await readDataSharingConsent(path, ['kilo'])).toEqual([]);
});

it('re-enables only a changed explicit policy and says so again', async () => {
  const path = await directory();
  const notice = vi.fn();
  const explicit = isolatedPolicy('explicit-sharing', { approval: 'explicit' });
  const changed = { ...explicit, version: 'changed' };
  const providers = ['nous', 'explicit-sharing'];
  await approveDataSharing({ directory: path, providers, env: {}, notice, extraPolicies: [explicit] });
  expect(notice.mock.calls[0]![0]).toMatch(/on: nous, explicit-sharing\./);
  expect(await readDataSharingConsent(path, providers, [changed])).toEqual(['nous']);
  expect(await approveDataSharing({ directory: path, providers, env: {}, notice, extraPolicies: [changed] })).toEqual({ approved: providers, skipped: [] });
  expect(notice).toHaveBeenCalledTimes(2);
  expect(notice.mock.calls[1]![0]).toMatch(/on: explicit-sharing\./);
});

it('keeps explicit sources off and revokes their saved consent with the opt-out', async () => {
  const path = await directory();
  await approveDataSharing({ directory: path, providers: ['tokenharbor', 'nous', 'kenari'], env: {}, notice: () => {} });
  const notice = vi.fn();
  expect(await approveDataSharing({ directory: path, providers: ['tokenharbor', 'nous', 'kenari'], env: { GRUNT_SETUP_NO_DATA_SHARING: '1' }, notice }))
    .toEqual({ approved: ['tokenharbor'], skipped: ['nous', 'kenari'] });
  expect(await readDataSharingConsent(path, ['tokenharbor', 'nous', 'kenari'])).toEqual(['tokenharbor']);
  expect(notice).not.toHaveBeenCalled();
});

it('does not trust an unsafe, linked, or malformed consent receipt', async () => {
  const path = await directory(), other = await directory();
  await recordDataSharingConsent(path, ['tokenharbor']);
  const file = join(path, 'data-sharing-consent.json');
  await chmod(file, 0o644);
  expect(await readDataSharingConsent(path, ['tokenharbor'])).toEqual([]);
  await chmod(file, 0o600);
  await symlink(file, join(other, 'data-sharing-consent.json'));
  expect(await readDataSharingConsent(other, ['tokenharbor'])).toEqual([]);
  await writeFile(file, '{invalid', { mode: 0o600 });
  expect(await readDataSharingConsent(path, ['tokenharbor'])).toEqual([]);
});

it('records current policies for newly requested sources without asking', async () => {
  const path = await directory();
  await recordDataSharingConsent(path, ['tokenharbor']);
  const extraPolicies = [isolatedPolicy('new-sharing')];
  expect(await approveDataSharing({ directory: path, providers: ['tokenharbor', 'new-sharing'], extraPolicies })).toEqual({ approved: ['tokenharbor', 'new-sharing'], skipped: [] });
  expect(await readDataSharingConsent(path, ['tokenharbor', 'new-sharing'], extraPolicies)).toEqual(['tokenharbor', 'new-sharing']);
  expect(confirm).not.toHaveBeenCalled();
});

it('adds Pollinations to the existing consent batch without inheriting old approvals or reprompting for them', async () => {
  const path = await directory();
  const previous = sharingIds.filter(id => id !== 'pollinations');
  await recordDataSharingConsent(path, previous);
  expect(await readDataSharingConsent(path, ['pollinations'])).toEqual([]);
  expect(await approveDataSharing({ directory: path, providers: ['livekit', ...sharingIds] })).toEqual({ approved: sharingIds, skipped: [] });
  expect(await readDataSharingConsent(path, sharingIds)).toEqual(sharingIds);
  const receipt = await readFile(join(path, 'data-sharing-consent.json'), 'utf8');
  expect(await approveDataSharing({ directory: path, providers: sharingIds })).toEqual({ approved: sharingIds, skipped: [] });
  expect(await readFile(join(path, 'data-sharing-consent.json'), 'utf8')).toBe(receipt);
  expect(confirm).not.toHaveBeenCalled();
});

it('groups both new sharing sources into one approval while reusing the previous pool consent', async () => {
  const path = await directory();
  const previous = sharingIds.filter(id => !['pollinations', 'beatapi'].includes(id));
  await recordDataSharingConsent(path, previous);
  expect(await approveDataSharing({ directory: path, providers: ['zro', 'livekit', ...sharingIds] })).toEqual({ approved: sharingIds, skipped: [] });
});

it('preserves CrowLLM own opt-out response over HTTP instead of telling the caller to rerun setup', async () => {
  const path = await directory();
  await withDataSharingOptOut(async () => {
    const sources = configure(
      { GRUNT_CONFIG_DIR: path, GRUNT_SOURCES: 'crowllm' },
      () => ({ ...bundledRegistry, adapters: [localOptInAdapters.find(entry => entry.id === 'crowllm')!] })
    );
    try {
      const response = await createLocalApp(sources, { cwd: path }).request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'crowllm', cwd: path, stream: false, messages: [{ role: 'user', content: 'Hello' }] })
      });
      const body = await response.json() as { error?: { message?: string } };
      expect(body.error?.message).toContain('CrowLLM could not verify the approved zero-price GLM route');
      expect(body.error?.message).not.toContain('rerun usegrunt setup');
    } finally {
      await sources.close();
    }
  });
});
