import { randomInt } from 'node:crypto';
import { drawPosterior, HALF_LIFE } from './bandit.js';
import { ROUTING_HISTORY_TTL_MS, localRequestRefusal, outputTruncation } from './routing-history.js';
import type { RoutingWorkload } from './routing-history.js';
import { SourceError, estimatedInputTokens } from './source-contract.js';
import type { Completion, ModelRequest } from './source-contract.js';

const MAX_PROFILES = 256;
const MAX_ATTEMPT_MS = 5 * 60_000;
const FAILURE_PRIOR_MS = 15_000;
const MIN_EFFECTIVE_SAMPLES = 2.5;
const MIN_EFFECTIVE_SUCCESSES = 1.5;

interface CostEvidence {
  at: number;
  successes: number;
  failures: number;
  usableMs: number;
  failureMs: number;
}

interface AttemptObservation {
  startedAt: number;
  usableAt?: number;
  completed?: boolean;
}

function profileFor(workload: RoutingWorkload, request: ModelRequest) {
  const input = estimatedInputTokens(request);
  const inputBand = input <= 8_192 ? 'small' : input <= 49_152 ? 'medium' : 'large';
  const budgetBand = request.maxTokens !== undefined && request.maxTokens <= 512 ? 'short' : 'ordinary';
  return `${workload}:${request.stream ? 'stream' : 'buffered'}:${inputBand}:${budgetBand}`;
}

/** Local, in-memory evidence for a counterfactual draw. It has no dispatch authority. */
export class UsableOutputShadow {
  private readonly profiles = new Map<string, CostEvidence>();

  constructor(private readonly random = () => randomInt(2 ** 32) / 2 ** 32,
    private readonly monotonicNow = () => performance.now()) {}

  private evidence(key: string, now: number): CostEvidence {
    const stored = this.profiles.get(key);
    if (!stored || now - stored.at > ROUTING_HISTORY_TTL_MS) {
      return { at: now, successes: 0, failures: 0, usableMs: 0, failureMs: 0 };
    }
    const factor = 2 ** (-Math.max(0, now - stored.at) / HALF_LIFE);
    return { at: now, successes: stored.successes * factor, failures: stored.failures * factor,
      usableMs: stored.usableMs * factor, failureMs: stored.failureMs * factor };
  }

  private record(key: string, succeeded: boolean, durationMs: number) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const sample = this.evidence(key, this.monotonicNow());
    const boundedMs = Math.max(1, Math.min(MAX_ATTEMPT_MS, durationMs));
    if (succeeded) {
      sample.successes++;
      sample.usableMs += boundedMs;
    } else {
      sample.failures++;
      sample.failureMs += boundedMs;
    }
    this.profiles.delete(key);
    this.profiles.set(key, sample);
    if (this.profiles.size > MAX_PROFILES) this.profiles.delete(this.profiles.keys().next().value!);
  }

  request(workload: RoutingWorkload, request: ModelRequest, signal: AbortSignal) {
    const profile = profileFor(workload, request);
    const key = (source: string) => `${source}:${profile}`;
    const attempts = new Map<string, AttemptObservation>();
    const recordSuccess = (source: string, attempt: AttemptObservation) => {
      if (!attempt.completed || attempt.usableAt === undefined) return;
      attempts.delete(source);
      this.record(key(source), true, attempt.usableAt - attempt.startedAt);
    };

    return {
      delivered: ({ source, at }: { source: string; at: number }) => {
        const attempt = attempts.get(source);
        if (!attempt || signal.aborted || !Number.isFinite(at) || at < attempt.startedAt) return;
        attempt.usableAt ??= at;
        recordSuccess(source, attempt);
      },
      track: async (source: string, attemptSignal: AbortSignal, dispatch: () => Promise<Completion>) => {
        if (signal.aborted || attemptSignal.aborted) return dispatch();
        const attempt: AttemptObservation = { startedAt: this.monotonicNow() };
        attempts.set(source, attempt);
        try {
          const result = await dispatch();
          if (result.finishReason === 'length' || signal.aborted || attemptSignal.aborted) attempts.delete(source);
          else {
            attempt.completed = true;
            recordSuccess(source, attempt);
          }
          return result;
        } catch (error) {
          attempts.delete(source);
          const failure = attemptSignal.aborted ? attemptSignal.reason : error;
          // Quota, admission refusals, cancellation, and a shared turn deadline are not route failures.
          if (!signal.aborted && (failure instanceof SourceError
            ? !localRequestRefusal(failure) && !outputTruncation(failure)
              && (failure.code === 'upstream' || (failure.code === 'timeout' && failure.retryReason !== 'recovery_timeout'))
            : !attemptSignal.aborted)) {
            this.record(key(source), false, this.monotonicNow() - attempt.startedAt);
          }
          throw error;
        }
      },
      draw: <T>(routes: T[], describe: (route: T) => { source: string; metadataPenalty?: number }, tools: boolean): T | undefined => {
        if (routes.length < 2) return undefined;
        const now = this.monotonicNow();
        const candidates = routes.map(route => {
          const { source, metadataPenalty } = describe(route);
          return { route, metadataPenalty, evidence: this.evidence(key(source), now) };
        });
        if (candidates.some(({ evidence }) => evidence.successes < MIN_EFFECTIVE_SUCCESSES
          || evidence.successes + evidence.failures < MIN_EFFECTIVE_SAMPLES)) return undefined;

        return drawPosterior(candidates, ({ metadataPenalty, evidence }) => ({
          prior: undefined,
          ...(metadataPenalty === undefined ? {} : { metadataPenalty }),
          local: { wins: evidence.successes, losses: evidence.failures,
            speedCount: evidence.successes + evidence.failures, logTtft: 0, logTps: 0 },
          usableOutputCost: {
            usableMs: evidence.usableMs / evidence.successes,
            failureMs: (evidence.failureMs + FAILURE_PRIOR_MS) / (evidence.failures + 1)
          }
        }), tools, this.random).route;
      }
    };
  }
}
