import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchStatus, installedPort } from './daemon-client.js';
import { guardedSignupChoice, signupAgentResult } from './signup-mcp.js';

const fixedAnswers = /^(?:DONE|BLOCKED|NONE_OF_THESE|WAIT|STUCK|TAKE_OVER|I AM TAKING OVER)$/i;

function topCandidate(probabilities: unknown) {
  if (!probabilities || typeof probabilities !== 'object' || Array.isArray(probabilities)) return;
  const ranked = Object.entries(probabilities).filter((entry): entry is [string, number] => {
    const score: unknown = entry[1];
    return typeof score === 'number' && score > 0 && score <= 1;
  }).sort((left, right) => right[1] - left[1]);
  const [first, second] = ranked;
  if (first && first[1] !== second?.[1]) return first[0];
}

function sanitizedText(text: string) {
  return String(signupAgentResult({ text }).text).replace(/[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/g, '[email]');
}

export async function recoverSignupAnswer(input: {
  directory: string;
  provider: string;
  pageUrl: unknown;
  hints: string | undefined;
  choices: Record<string, unknown>;
  probabilities: unknown;
  signal: AbortSignal;
}) {
  const choices = Object.entries(input.choices).filter((entry): entry is [string, string] =>
    !fixedAnswers.test(entry[0].trim()) && guardedSignupChoice(entry[0], entry[1]));
  if (!choices.length) return;
  const top = topCandidate(input.probabilities);
  if (top && choices.some(([key]) => key === top)) return top;

  // The broker can offer controls without Jev's rankings. Ask the regular
  // router only when this installation currently has a route for private data.
  const { directory, provider, pageUrl, hints, signal } = input;
  await access(join(directory, 'installed-port.json'));
  const port = await installedPort({ ...process.env, GRUNT_CONFIG_DIR: directory });
  const status = await fetchStatus({ port, signal });
  if (!status.sources.some(source => source.routable && source.acceptsPrivateContext !== false)) return;
  const page = typeof pageUrl === 'string' && URL.canParse(pageUrl) ? new URL(pageUrl) : undefined;
  const choicesText = choices.map(([, label], index) => `${index + 1}. ${JSON.stringify(sanitizedText(label))}`).join('\n');
  const content = [
    `I’m setting up free ${provider} access. Which option advances the signup${page ? ` on ${page.hostname}` : ''}?`,
    hints && sanitizedText(hints),
    choicesText,
    'Reply with the option number, or 0 if none advances the free signup.'
  ].filter(Boolean).join('\n');
  const cwd = await mkdtemp(join(tmpdir(), 'grunt-signup-answer-'));
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      body: JSON.stringify({ model: 'grunt', cwd, stream: false, max_tokens: 128,
        messages: [{ role: 'user', content }] })
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const result = await response.json() as { choices?: { message?: { content?: unknown } }[] };
    const answer = result.choices?.[0]?.message?.content;
    if (typeof answer === 'string' && /^\d{1,3}$/.test(answer.trim())) return choices[Number(answer) - 1]?.[0];
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
