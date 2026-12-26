import { expect, it } from 'vitest';
import { editCall, verifyEdit, wrongPatch } from '../../scripts/coding-fixture.js';
import { verifiedWork } from '../../scripts/verified-work.js';

const attempt = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 9 };
const missing = { inputTokens: null, cachedInputTokens: null, outputTokens: null };

it('charges every request to its trial and counts a verified repair once', () => {
  const failedEdit = { function: { ...editCall.function, arguments: JSON.stringify({ path: 'src/pages.js', content: wrongPatch }) } };
  expect(verifyEdit(failedEdit)).toBe(false);
  expect(verifyEdit(editCall)).toBe(true);
  const trialId = '17/pages';
  const work = verifiedWork([
    { trialId, verified: verifyEdit(failedEdit), attempts: [attempt, attempt] }, // failed first edit and retry
    { trialId, verified: false, attempts: [attempt] }, // summary for handoff
    { trialId, verified: verifyEdit(editCall), attempts: [attempt] }, // repair
    { trialId, verified: true, attempts: [] }, // repeated verification
    { trialId: '17/abandoned', verified: false, attempts: [attempt] }
  ], 60_000);
  expect(work).toMatchObject({
    tasks: 2, verified: 1, failures: 1, passFraction: .5, verifiedPerElapsedHour: 60,
    inputTokens: 500, cachedInputTokens: 200, uncachedInputTokens: 300, outputTokens: 45, verifiedPerMillionInput: 2000
  });
});

it('separates known zeros and missing input, output and cache reports', () => {
  const summarize = (attempts: Parameters<typeof verifiedWork>[0][number]['attempts']) =>
    verifiedWork([{ trialId: '17/pages', verified: true, attempts }], 100);
  expect(summarize([{ ...missing, rejectedBeforeProcessing: true }, { ...missing, inputTokens: 0 }]))
    .toMatchObject({ knownZeroInputAttempts: 2, missingInputUsage: 0, missingOutputUsage: 1, verifiedPerMillionInput: null });
  expect(summarize([{ ...attempt, cachedInputTokens: null }]))
    .toMatchObject({ inputTokens: 100, cachedInputTokens: null, uncachedInputTokens: null, verifiedPerMillionInput: 10_000 });
  expect(summarize([attempt, missing])).toMatchObject({ verifiedPerMillionInput: null, estimatedVerifiedPerMillionInput: null });
  expect(summarize([attempt, { ...missing, estimatedInputTokens: 300 }]))
    .toMatchObject({ verifiedPerMillionInput: null, estimatedVerifiedPerMillionInput: 2500, outputTokens: null });
});
