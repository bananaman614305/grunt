export interface AttemptUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  estimatedInputTokens?: number;
  // Only for a known local or simulated rejection before any processing.
  rejectedBeforeProcessing?: boolean;
}

interface WorkEntry {
  trialId: string;
  verified: boolean;
  attempts: readonly AttemptUsage[];
}

// A trial can span multiple requests. Include summary, handoff and repair
// requests under its original ID, even when no final edit arrived.
export function verifiedWork(entries: readonly WorkEntry[], elapsedMs: number) {
  const tasks = new Set(entries.map(entry => entry.trialId)).size;
  const verified = new Set(entries.filter(entry => entry.verified).map(entry => entry.trialId)).size;
  let observedInputTokens = 0, observedOutputTokens = 0, observedCachedInputTokens = 0, observedUncachedInputTokens = 0;
  let missingInputUsage = 0, missingOutputUsage = 0, missingCacheUsage = 0, knownZeroInputAttempts = 0;
  let estimatedMissingInput = 0, unestimated = 0;
  for (const { attempts } of entries) {
    for (const attempt of attempts) {
      const input = attempt.inputTokens ?? (attempt.rejectedBeforeProcessing ? 0 : null);
      const output = attempt.outputTokens ?? (attempt.rejectedBeforeProcessing ? 0 : null);
      if (output === null) missingOutputUsage++;
      else observedOutputTokens += output;
      if (input === null) {
        missingInputUsage++;
        missingCacheUsage++;
        if (attempt.estimatedInputTokens === undefined) unestimated++;
        else estimatedMissingInput += attempt.estimatedInputTokens;
        continue;
      }
      observedInputTokens += input;
      if (!input) { knownZeroInputAttempts++; continue; }
      const cached = attempt.cachedInputTokens;
      if (cached === null || cached < 0 || cached > input) missingCacheUsage++;
      else {
        observedCachedInputTokens += cached;
        observedUncachedInputTokens += input - cached;
      }
    }
  }
  const inputTokens = missingInputUsage ? null : observedInputTokens;
  const estimatedInputTokens = unestimated ? null : observedInputTokens + estimatedMissingInput;
  const rate = (tokens: number | null) => tokens ? verified * 1_000_000 / tokens : null;
  return {
    tasks, verified, failures: tasks - verified, elapsedMs, passFraction: tasks ? verified / tasks : null,
    verifiedPerElapsedHour: elapsedMs ? verified * 3_600_000 / elapsedMs : null,
    inputTokens, outputTokens: missingOutputUsage ? null : observedOutputTokens,
    cachedInputTokens: missingCacheUsage ? null : observedCachedInputTokens,
    uncachedInputTokens: missingCacheUsage ? null : observedUncachedInputTokens,
    observedInputTokens, observedOutputTokens, observedCachedInputTokens, observedUncachedInputTokens,
    missingInputUsage, missingOutputUsage, missingCacheUsage, knownZeroInputAttempts,
    verifiedPerMillionInput: rate(inputTokens), estimatedInputTokens, estimatedVerifiedPerMillionInput: rate(estimatedInputTokens)
  };
}
