import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClientRpcReply, OpenClientSessionOptions, PageCapture, SquireClientSession } from '@trusty-squire/mcp/client';
import { isDiagnosticModel } from './diagnostic-types.js';
import { hasOwnerMode, writePrivateFileAtomic } from './private-file.js';
import { isAccountRefusalText } from './provider-refusal.js';
import { SetupRefusal } from './setup-failure.js';
import { guardedSignupChoice } from './signup-mcp.js';
import type { GuardedSignupChoiceOptions } from './signup-mcp.js';
import type { SignupModelChoice } from './signup-models.js';
import type { ModelRequest } from './source-contract.js';
import { redactVaultSecrets } from './vault.js';

type Browser = Pick<SquireClientSession, 'currentPage' | 'pages' | 'observe' | 'click' | 'type' | 'select' | 'scroll' | 'vaultCaptureFromPage' | 'vaultOtp' | 'rpc'>;
type Element = PageCapture['elements'][number];
type Page = { contextId: string; pageId: string; docGen: number; origin: string; url?: string };
type Action = 'click' | 'type' | 'select' | 'capture' | 'otp' | 'email_otp' | 'verify_email' | 'scroll' | 'wait' | 'done' | 'blocked';
type SignupPhase = 'reading browser state' | 'observing the signup page' | 'waiting for the signup page to change'
  | 'waiting for browser verification' | 'waiting for a signup model' | 'waiting for a broker action';
type SignupDiagnosticDetail = { waitingFor?: SignupPhase; blocker?: 'other' | 'missing reason' | 'unsupported reason'; blockerReason?: string | undefined };
type DiagnosticModelChoice = { source: string; model: string | undefined; action?: Action; blockerReason?: string | undefined;
  control?: number; rejection?: 'invalid_control' | 'missing_fact' | 'unknown_fact' | 'incompatible_fact' | 'already_filled' };
const verificationWaitMs = 15_000;
const verificationPollMs = 1_000;
export type OpenSignupBrowser = (options: OpenClientSessionOptions) => Promise<SquireClientSession>;

function signupActionTool(factNames: string[]) {
  return {
    type: 'function',
    function: {
      name: 'browser_step',
      description: [
        'Take one action on the current signup page. Use only a current control number.',
        'When a page notice says the account already exists, follow the site’s key recovery or sign-in path for that account.',
        'Use verify_email to open an emailed recovery or verification link the site has sent, email_otp for an emailed code, and otp for an authenticator code.',
        'For an API key copy button or visible key field, use capture. For type, supply both the control number and the exact fact name.',
        'Stop at phone or payment. If a human-verification widget is visible, choose wait or continue with the signup form when its controls are ready.',
      ].join(' '),
      parameters: {
        type: 'object', additionalProperties: false, required: ['action'],
        properties: {
          action: { type: 'string', enum: ['click', 'type', 'select', 'capture', 'otp', 'email_otp', 'verify_email', 'scroll', 'wait', 'done', 'blocked'] },
          control: { type: 'integer', minimum: 1 },
          option: { type: 'integer', minimum: 1 },
          fact: { type: 'string', ...(factNames.length ? { enum: factNames } : {}),
            description: 'The name of the known form fact to type. Use account_email for the signup email when available.' },
          wall: { type: 'string', enum: ['phone', 'payment', 'quota', 'other'] },
          reason: { type: 'string', description: 'For blocked, briefly describe what is preventing signup without including account details or secrets.' },
        },
      },
    },
  };
}

function getResult<T>(reply: ClientRpcReply<T>): T {
  if (!reply.ok || reply.result === undefined) {
    const code = reply.error?.code;
    const reason = code && /^[a-z_]{1,32}$/.test(code) ? `Squire browser request failed (${code})` : 'Squire browser response was missing';
    throw new SetupRefusal(reason, reason);
  }
  return reply.result;
}

function pageState(result: Record<string, unknown>): Page {
  const { contextId, pageId, docGen, origin } = result;
  if (typeof contextId !== 'string' || typeof pageId !== 'string' || typeof docGen !== 'number' || typeof origin !== 'string') {
    throw new Error('Squire did not return a current browser page');
  }
  return { contextId, pageId, docGen, origin, ...(typeof result.url === 'string' ? { url: result.url } : {}) };
}

function safeLabel(value: string) {
  return redactVaultSecrets(value)
    .replace(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi, '[email omitted]')
    .replace(/https?:\/\/\S+/gi, '[link omitted]')
    .replace(/\b[A-Za-z0-9_+=/-]{24,}\b/g, '[value omitted]')
    .replace(/\p{C}/gu, ' ')
    .trim().slice(0, 160);
}

function publicGoal(goal: string, facts: Readonly<Record<string, string>>) {
  const safe = Object.entries(facts).reduce((text, [name, value]) => value && !['key_name', 'project_name', 'plan'].includes(name)
    ? text.replaceAll(value, name) : text, goal);
  return redactVaultSecrets(safe).replace(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi, '[email omitted]')
    .replace(/https?:\/\/[^\s]+/gi, raw => URL.canParse(raw) ? new URL(raw).origin : '[link omitted]');
}

function publicPagePath(url: string | undefined) {
  if (!url || !URL.canParse(url)) return '/';
  return new URL(url).pathname.split('/').map(part => /^[a-z-]{0,22}$/i.test(part) ? part : '[page]').join('/');
}

function rawControlLabel(control: Element) {
  const button = control.role === 'button' || control.role === 'link' || ['a', 'button'].includes(control.tag);
  const accessible = control.compactNames;
  const candidate = control.ariaLabel || control.labelText || control.placeholder
    || accessible?.ariaLabel || accessible?.labelledByText || accessible?.labelText
    || (button ? accessible?.accessibleName || accessible?.visibleText || control.visibleText : '') || control.title || control.name || '';
  return candidate === control.value ? '' : candidate;
}

const diagnosticPathParts = new Set(['account', 'accountchooser', 'api-keys', 'auth', 'confirm', 'consent', 'dashboard', 'google',
  'github', 'login', 'masuk', 'oauth', 'overview', 'recover', 'register', 'settings', 'sign-in', 'signin', 'sign-up', 'signup', 'verify']);
const diagnosticReceiptCodes = new Set(['binding_mismatch', 'broker_execution_failed', 'broker_lost', 'cancelled', 'invalid_arguments',
  'otp_ambiguous', 'otp_expired', 'otp_unavailable', 'outcome_unknown', 'stale_doc_gen', 'stale_lease', 'target_occluded', 'target_stale']);
const diagnosticReceiptStatuses = new Set(['ok', 'refused', 'aborted', 'outcome_unknown', 'needs_owner_action']);

function diagnosticTextScrubber(observation: PageCapture, facts: SignupBrowserInput['facts']) {
  const secrets = [...new Set([...Object.values(facts), ...observation.elements.map(control => control.value)]
    .filter((value): value is string => typeof value === 'string' && value.length > 0))].sort((a, b) => b.length - a.length);
  return (value: string) => safeLabel(secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), value)
    .replace(/\b(?:password|passcode|token|api[ _-]?key|verification code|secret)(?:\s*[:=]|\s+is\s+).*/gi, '[redacted]')
    .replace(/\b\d+(?:[ -]\d+)*\b/g, '[number omitted]'));
}

function diagnosticObservation(page: Page, observation: PageCapture, scrub: ReturnType<typeof diagnosticTextScrubber>) {
  const path = publicPagePath(page.url).split('/').map(part => !part || diagnosticPathParts.has(part) ? part : '[page]').join('/');
  let number = 0;
  const controls = observation.elements.flatMap(control => {
    if (!control.ref || !control.visible) return [];
    const label = rawControlLabel(control);
    const disabled = control.disabled === true;
    const type = control.inputType ?? control.role ?? control.tag;
    const actionable = !disabled && Boolean(safeLabel(label));
    return [{ ...(actionable ? { number: ++number } : {}), type: /^[a-z-]{1,24}$/.test(type) ? type : 'control',
      label: scrub(label), disabled }];
  });
  return { url: `${page.origin}${path}`, controls, notices: (observation.notices ?? []).slice(0, 12).map(notice => scrub(notice.text)) };
}

function verificationWidget(observation: PageCapture) {
  const notices = observation.notices ?? [];
  if (notices.some(({ text }) => /\bverif(?:y|ying) (?:that )?you are human\b/i.test(text))) return 'pending';
  const frames = new Set(observation.elements.filter(({ frameOrigin }) => frameOrigin === 'https://challenges.cloudflare.com')
    .map(({ framePath }) => framePath));
  for (const notice of notices) {
    if (notice.framePath && /\b(?:cloudflare|turnstile)\b/i.test(notice.text)) frames.add(notice.framePath);
  }
  if (notices.some(({ text, framePath }) => framePath && frames.has(framePath) && /\bsuccess!(?:\s|$)/i.test(text))) return 'succeeded';
  if (frames.size) return 'pending';
}

function diagnosticAction(action: Action, reply: ClientRpcReply<unknown>, control?: number) {
  const code = reply.error?.code ?? reply.receipt?.code;
  const status = reply.receipt?.status;
  return { action, control, receipt: {
    ok: reply.ok, status: status && diagnosticReceiptStatuses.has(status) ? status : undefined,
    code: code && diagnosticReceiptCodes.has(code) ? code : undefined,
    openedTabs: reply.receipt?.openedPages?.length,
    closedTabs: reply.receipt?.closedPages?.length,
  } };
}

async function writeSignupDiagnostic(directory: string, progress: SignupProgress, detail?: SignupDiagnosticDetail) {
  const folder = resolve(directory, 'diagnostics');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const info = await lstat(folder);
  if (!info.isDirectory() || !hasOwnerMode(info, 0o700)) return;
  const canonical = await realpath(folder);
  if (process.platform === 'win32' ? canonical.toLowerCase() !== folder.toLowerCase() : canonical !== folder) return;
  const file = join(canonical, `signup-stall-${randomUUID()}.json`);
  const { observations, lastAction, modelChoices } = progress;
  await writePrivateFileAtomic(file, `${JSON.stringify({ observations, lastAction: lastAction ?? null, modelChoices, ...detail }, null, 2)}\n`);
  return file;
}

export function signupEmailAddress(value: string | undefined) {
  const email = value?.trim().toLowerCase();
  return email && /^[\w.+%-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email) ? email : undefined;
}

function signedInEmail(control: Element, label = rawControlLabel(control)) {
  const field = ['textbox', 'combobox', 'searchbox'].includes(control.role ?? '')
    || ['text', 'search', 'email', 'password'].includes(control.inputType ?? '');
  if (field) return;
  const emails = new Set(label.toLowerCase().match(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/g));
  return emails.size === 1 ? [...emails][0] : undefined;
}

export async function readSignupEmail(open: OpenSignupBrowser, signal: AbortSignal): Promise<string | undefined> {
  const call = { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) };
  let browser: SquireClientSession | undefined;
  try {
    browser = await open({ url: 'https://accounts.google.com/AccountChooser', background: true, ...call });
    for (let attempt = 0; attempt < 3; attempt++) {
      const { contextId, pageId, docGen, origin, url } = pageState(getResult(await browser.currentPage(call)));
      if (origin !== 'https://accounts.google.com' || !/\/accountchooser$/i.test(publicPagePath(url))) return;
      const reply = await browser.observe({ contextId, pageId, docGen, mode: 'ax', settlePage: true, maxElements: 60 }, call);
      if (reply.ok) {
        const entries = getResult(reply).elements.filter(control => control.ref && control.visible && !control.disabled);
        for (const control of entries) {
          const label = rawControlLabel(control);
          if (/\bsigned out\b/i.test(label)) continue;
          const email = signupEmailAddress(signedInEmail(control, label));
          if (email) return email;
        }
      } else if (!changedTarget(reply)) return;
      await delay(650, undefined, call);
    }
  } catch {
    signal.throwIfAborted();
  } finally {
    await browser?.close({ signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
}

function consentControl(control: Element, label: string) {
  const consent = /\b(?:terms|privacy|consent|cookies?|data sharing|marketing|training|observability|retention|optional)\b/i;
  return guardedSignupChoice('', label) && ((control.role === 'checkbox' || control.type === 'checkbox')
    ? control.checked === false && consent.test(label)
    : /^(?:accept|allow|agree to) all(?: cookies)?[.!]?$/i.test(label));
}

function canTypeFact(control: Element, label: string, fact: string, value: string) {
  const type = control.inputType ?? '';
  return (['text', 'search', 'textarea'].includes(type) || (type === 'email' && /(?:^|_)email$/.test(fact))
    || (type === 'number' && value === '0'))
    && (fact !== 'account_email' || type === 'email' || /\be-?mail\b|이메일/i.test(label))
    && !/\b(?:password|passcode|token|secret|credit card|phone|payment|billing)\b/i.test(label);
}

const createKeyLabel = /^\W*(?:add|create|generate|new)(?:\s+(?:a|an|new|api|access|secret))*\s+key\W*$/i;
const keyNamePrompt = /\b(?:key\s+name|name\s+(?:(?:for|of|the|your|this|new|api)\s+)+key)\b/i;

async function answerKeyNamePrompt(browser: Browser, scope: Pick<Page, 'contextId' | 'pageId' | 'docGen'>,
  keyName: string, call: { signal: AbortSignal }) {
  const pending = await browser.rpc<{ dialogs: { id?: unknown; message?: unknown; type?: unknown }[] }>('page.dialogs', scope, call);
  const dialogs = pending.ok ? pending.result?.dialogs : undefined;
  if (!Array.isArray(dialogs) || dialogs.length !== 1) return;
  const [dialog] = dialogs;
  if (dialog?.type !== 'prompt' || typeof dialog.id !== 'string' || typeof dialog.message !== 'string'
    || !keyNamePrompt.test(dialog.message) || !guardedSignupChoice('', dialog.message)) return;
  return browser.rpc('page.answerDialog', { ...scope, action: 'accept', dialogId: dialog.id, promptText: keyName }, call);
}

function visiblePageText(node: PageCapture['root'] | undefined, pattern: RegExp): boolean {
  return Boolean(node && ((node.visible && node.nodeType === 3 && pattern.test(node.value.trim()))
    || node.children?.some(child => visiblePageText(child, pattern))));
}

const identityOrigin = (origin: string) => origin === 'https://accounts.google.com' || origin === 'https://github.com';
function changedTarget(reply: ClientRpcReply<unknown>) {
  if (reply.ok) return false;
  const code = reply.error?.code ?? reply.receipt?.code ?? '';
  const message = reply.error?.message ?? reply.receipt?.message ?? '';
  // Squire may wrap driver errors in a generic RPC error.
  return /^(?:target_occluded|target_stale|stale_doc_gen|stale_document|document_changed|stale_page_handle)$/.test(code)
    || (code === 'broker_execution_failed' && /^(?:target_occluded|target_stale|stale_doc_gen):/.test(message));
}

export interface SignupBrowserInput {
  browser: Browser;
  provider: string;
  goal: string;
  directory: string;
  providerOrigins: ReadonlySet<string>;
  signinOrigins?: ReadonlySet<string>;
  facts: Readonly<Record<string, string>>;
  signupEmail?: string;
  replacementKeyNames?: readonly string[];
  expectsKey: boolean;
  oauth?: 'google' | 'github';
  choose(request: ModelRequest, signal: AbortSignal): Promise<SignupModelChoice>;
  onSlow?(phase: SignupPhase, file: string | undefined): void;
  signal: AbortSignal;
}

type SignupProgress = {
  waitingFor: SignupPhase;
  observations: ReturnType<typeof diagnosticObservation>[];
  lastAction?: ReturnType<typeof diagnosticAction>;
  modelChoices: DiagnosticModelChoice[];
};

export async function driveSignupBrowser(input: SignupBrowserInput): Promise<{ captured?: true; stopped?: string; refused?: true }> {
  const progress: SignupProgress = { waitingFor: 'reading browser state', observations: [], modelChoices: [] };
  const report = input.onSlow;
  let running = true;
  const timer = report && setTimeout(() => {
    const phase = progress.waitingFor;
    void writeSignupDiagnostic(input.directory, progress, { waitingFor: phase })
      .catch(() => undefined).then(file => { if (running) report(phase, file); }).catch(() => {});
  }, 120000).unref();
  try { return await driveSignupSteps(input, progress); }
  finally { running = false; clearTimeout(timer); }
}

async function driveSignupSteps(input: SignupBrowserInput, progress: SignupProgress): Promise<{ captured?: true; stopped?: string; refused?: true }> {
  const { browser, signal } = input;
  const call = { signal };
  const signupEmail = signupEmailAddress(input.signupEmail ?? input.facts.account_email);
  const gmail = signupEmail ? { recipient: signupEmail, since: Date.now() } : undefined;
  const formFacts = signupEmail && input.signupEmail && !Object.hasOwn(input.facts, 'account_email')
    ? { ...input.facts, account_email: signupEmail } : input.facts;
  const goal = publicGoal(input.goal, formFacts);
  const facts = Object.entries(formFacts);
  const factNames = Object.keys(formFacts);
  const knownFacts = factNames.join(', ') || 'none';
  const actionTool = signupActionTool(factNames);
  const choiceOptions: GuardedSignupChoiceOptions = input.replacementKeyNames?.length
    ? { allowKeyReplacement: true, replacementKeyNames: input.replacementKeyNames } : {};
  const oauthLabel = input.oauth
    ? new RegExp(`^(?:(?:continue|sign in|sign up|log in|register) with )?${input.oauth}(?: ${input.oauth})?$`, 'i') : undefined;
  let prior = '';
  let repeated = 0;
  let feedback = '';
  let reportedDone = false;
  let previousPassiveAction: 'scroll' | 'wait' | undefined;
  let previousSubmission: string | undefined;
  let selectedGooglePage: string | undefined;
  let clickScope = '';
  let verificationWait: { page: string; deadline: number } | undefined;
  let lastVerifiedDocument: string | undefined;
  const successfulClicks = new Set<number>();
  const automaticClicks = new Set<string>();
  const { observations } = progress;
  const recordAction = <T>(action: Action, result: ClientRpcReply<T>, control?: number) => {
    progress.lastAction = diagnosticAction(action, result, control);
    return result;
  };
  const reobserveAfterChange = async (reply: ClientRpcReply<unknown>) => {
    if (!changedTarget(reply)) return false;
    feedback = 'The page or control changed. Choose an action from the latest observation.';
    await delay(750, undefined, call);
    return true;
  };
  const stopWithDiagnostic = async (message: string, detail?: SignupDiagnosticDetail) => {
    const file = await writeSignupDiagnostic(input.directory, progress, detail).catch(() => undefined);
    const reason = `${message} (${observations.at(-1)?.url})`;
    return { stopped: file ? `${reason}. Diagnostic file ${JSON.stringify(file)}` : reason };
  };
  const waitForVerification = async (deadline: number) => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    progress.waitingFor = 'waiting for browser verification';
    await delay(Math.min(verificationPollMs, remaining), undefined, call);
    return true;
  };
  while (true) {
    signal.throwIfAborted();
    progress.waitingFor = 'reading browser state';
    const currentReply = await browser.currentPage(call);
    if (await reobserveAfterChange(currentReply)) continue;
    const current = pageState(getResult(currentReply));
    const pagesReply = await browser.pages(call);
    if (await reobserveAfterChange(pagesReply)) continue;
    const pages = getResult(pagesReply);
    const popup = pages.find(page => page.openerPageId === current.pageId
      && typeof page.origin === 'string' && identityOrigin(page.origin));
    const page = popup ? pageState(popup) : current;
    const scope = { contextId: page.contextId, pageId: page.pageId, docGen: page.docGen };
    const capturePage = input.providerOrigins.has(page.origin);
    const providerPage = capturePage || input.signinOrigins?.has(page.origin) === true;
    if (!providerPage && !identityOrigin(page.origin)) return { stopped: 'The browser left the provider sign-in origins' };
    const path = publicPagePath(page.url);
    const googlePage = page.origin === 'https://accounts.google.com';
    const googleConsent = googlePage && /\/oauth\/(?:legacy\/)?consent(?:\/|$)/.test(path);
    const tokenHarborKeys = capturePage && input.expectsKey && input.provider === 'tokenharbor'
      && page.origin === 'https://tokenharbor.ai' && path === '/dashboard/api-keys';
    progress.waitingFor = 'observing the signup page';
    const observationReply = await browser.observe({ ...scope, mode: googleConsent || tokenHarborKeys ? 'full' : 'ax', settlePage: true, maxElements: 100, maxFieldBytes: 300 }, call);
    if (await reobserveAfterChange(observationReply)) continue;
    const observation = getResult(observationReply);
    const scrub = diagnosticTextScrubber(observation, formFacts);
    if (observations.length === 2) observations.shift();
    observations.push(diagnosticObservation(page, observation, scrub));
    const query = page.url && URL.canParse(page.url) ? [...new URL(page.url).searchParams.values()] : [];
    const notices = observation.notices ?? [];
    if (providerPage && (query.some(isAccountRefusalText) || notices.some(({ text }) => isAccountRefusalText(text)))) {
      return { stopped: 'Provider refused the account', refused: true };
    }
    const widget = verificationWidget(observation);
    const document = JSON.stringify(scope);
    const verificationPage = JSON.stringify([page.contextId, page.pageId]);
    const justVerified = widget === 'succeeded' || lastVerifiedDocument === document;
    lastVerifiedDocument = widget === 'succeeded' ? document : undefined;
    if (verificationWait?.page !== verificationPage || widget === 'succeeded') verificationWait = undefined;
    // The empty-state text and the key dialog are missing from Token Harbor's AX view.
    const emptyKeyList = tokenHarborKeys && visiblePageText(observation.root, /^no keys yet\b/i);
    const controls = observation.elements.flatMap(control => {
      const rawLabel = rawControlLabel(control);
      const label = safeLabel(rawLabel);
      return control.ref && control.visible && !control.disabled && label
        ? [{ control, label, rawLabel, ref: control.ref }] : [];
    });
    const table = controls.map(({ control, label }, index) => [index + 1,
      control.inputType ?? (control.type === 'submit' ? 'submit' : control.role ?? control.tag),
      providerPage ? label : 'Sign-in control', control.checked,
      providerPage ? control.selectOptions?.map(option => safeLabel(option.text)) : undefined,
      providerPage && ['text', 'email', 'number', 'search', 'textarea'].includes(control.inputType ?? '') ? Boolean(control.value) : undefined]);
    const snapshot = JSON.stringify([page.origin, path, table]);
    const providerNotices = providerPage
      ? notices.filter(notice => !notice.framePath).slice(0, 12).map(notice => scrub(notice.text)).filter(Boolean) : [];
    const progressSnapshot = JSON.stringify([snapshot, providerNotices]);
    const currentClickScope = JSON.stringify([page.pageId, page.docGen, snapshot]);
    if (currentClickScope !== clickScope) {
      clickScope = currentClickScope;
      successfulClicks.clear();
    }
    repeated = progressSnapshot === prior ? repeated + 1 : 0;
    prior = progressSnapshot;
    if (widget === 'pending' && (verificationWait || repeated >= 5)) {
      verificationWait ??= { page: verificationPage, deadline: performance.now() + verificationWaitMs };
      if (await waitForVerification(verificationWait.deadline)) {
        prior = '';
        continue;
      }
      return stopWithDiagnostic('Provider human-verification did not pass in Squire', {
        blockerReason: progress.modelChoices.at(-1)?.blockerReason,
      });
    }
    if (repeated >= 5) {
      if (reportedDone) return { stopped: `Signup completed without capturing a key (${page.origin}${path})` };
      return stopWithDiagnostic('Signup page stopped progressing');
    }
    const click = async (item: { ref: string; label: string }) => {
      const control = controls.findIndex(control => control.ref === item.ref) + 1;
      if (successfulClicks.has(control)) {
        feedback = 'That click already succeeded and the same document and controls are still visible.';
        return false;
      }
      progress.waitingFor = 'waiting for a broker action';
      const result = recordAction('click', await browser.click({ kind: 'ref', ref: item.ref }, scope, call), control);
      if (await reobserveAfterChange(result)) return false;
      getResult(result);
      const keyName = formFacts.key_name;
      if (capturePage && input.expectsKey && keyName && createKeyLabel.test(item.label)) {
        // Native prompts block DOM observation until they are answered.
        const answer = await answerKeyNamePrompt(browser, scope, keyName, call);
        if (answer) getResult(recordAction('type', answer, control));
      }
      successfulClicks.add(control);
      feedback = providerPage ? `The last action clicked ${JSON.stringify(item.label)}.` : 'The account sign-in step was clicked.';
      return true;
    };

    const clickKey = (label: string) => JSON.stringify([page.pageId, page.origin, path, label]);
    const available = providerPage ? controls.filter(({ label }) => !automaticClicks.has(clickKey(label))) : [];
    const tokenHarborKeyName = emptyKeyList ? input.facts.key_name : undefined;
    const tokenHarborKeyNamed = tokenHarborKeyName && controls.some(({ control }) =>
      control.tag === 'input' && control.inputType === 'text' && control.value === tokenHarborKeyName);
    const tokenHarborKeyButton = tokenHarborKeyNamed ? /^\W*create key\W*$/i : /^\W*new key\W*$/i;
    const automatic = available.find(({ control, label }) => consentControl(control, label))
      ?? available.find(({ control, label }) => oauthLabel?.test(label) && ['button', 'link'].includes(control.role ?? control.tag))
      ?? (emptyKeyList ? available.find(({ control, label }) => control.tag === 'button' && tokenHarborKeyButton.test(label)) : undefined);
    if (automatic) {
      if (await click(automatic)) automaticClicks.add(clickKey(automatic.label));
      continue;
    }
    if (!providerPage) {
      const identities = controls.flatMap(item => {
        const address = signedInEmail(item.control, item.rawLabel);
        return address ? [[address, item] as const] : [];
      });
      const continuation = controls.find(({ label }) => /^(?:continue|allow|authorize(?: [\w -]{1,60})?|approve|grant access)$/i.test(label));
      const emails = new Set(identities.map(([address]) => address));
      let target = continuation ?? (emails.size === 1 ? identities[0]?.[1] : undefined);
      if (googlePage && signupEmail) {
        if (googleConsent) {
          if (emails.size && (emails.size !== 1 || !emails.has(signupEmail))) {
            return { stopped: 'Google sign-in account does not match the signup email' };
          }
          target = emails.has(signupEmail) || selectedGooglePage === page.pageId ? continuation : undefined;
        } else {
          target = identities.find(([address]) => address === signupEmail)?.[1];
        }
      } else if (googlePage && !googleConsent && emails.size > 0) {
        target = emails.size === 1 ? identities[0]?.[1] : undefined;
      }
      if (!target && googleConsent && repeated < 2) {
        await delay(1500, undefined, { signal });
        continue;
      }
      if (!target || !guardedSignupChoice('', target.label)) {
        return { stopped: googleConsent ? 'Google consent controls unavailable' : 'Google or GitHub sign-in needs verification' };
      }
      if (await click(target) && googlePage && !googleConsent && signupEmail) selectedGooglePage = page.pageId;
      continue;
    }
    const unchangedAfterAction = repeated > 0 && previousPassiveAction
      ? `The same controls are visible after the previous ${previousPassiveAction}. Choose an available control or wait for browser verification.` : '';
    const unchangedAfterClick = successfulClicks.size && progress.lastAction?.action === 'click'
      ? 'The same document and controls are still visible after the last click. Do not repeat that click.' : '';
    const filledFields = controls.flatMap(({ control, label }, index) => facts.some(([fact, value]) =>
      value && control.value === value && canTypeFact(control, label, fact, value)) ? [index + 1] : []);
    const filledFeedback = filledFields.length
      ? `Already filled controls: ${filledFields.join(', ')}. Submit or continue when the form is ready.` : '';
    const content = [goal, `Current page: ${page.origin}${path}`, feedback, unchangedAfterAction, unchangedAfterClick, filledFeedback,
      widget === 'pending' ? 'Browser verification is in progress.' : justVerified ? 'Browser verification reports success.' : '',
      emptyKeyList ? 'The provider reports that this account has no keys yet.' : '',
      providerNotices.length ? `Visible page notices: ${JSON.stringify(providerNotices)}` : '',
      `Known form facts: ${knownFacts}`,
      `Visible browser controls: ${JSON.stringify(table)}`].filter(Boolean).join('\n');
    progress.waitingFor = 'waiting for a signup model';
    const selected = await input.choose({ model: 'signup', cwd: input.directory, messages: [{ role: 'user', content }],
      tools: [actionTool], expectedFunctionCall: { name: actionTool.function.name }, maxTokens: 384, stream: false }, signal);
    const choice: DiagnosticModelChoice = { source: selected.source, model: isDiagnosticModel(selected.model) ? selected.model : undefined };
    progress.modelChoices.push(choice);
    let args: { action?: Action; control?: number; option?: number; fact?: string; wall?: string; reason?: string };
    try { args = JSON.parse(selected.call.function.arguments) ?? {}; }
    catch { feedback = 'The previous action was invalid.'; continue; }
    if (args.action && actionTool.function.parameters.properties.action.enum.includes(args.action)) choice.action = args.action;
    if (args.action === 'blocked' && typeof args.reason === 'string') choice.blockerReason = scrub(args.reason) || undefined;
    previousPassiveAction = undefined;
    const target = Number.isSafeInteger(args.control) ? controls[args.control! - 1] : undefined;
    const ref = target ? { kind: 'ref' as const, ref: target.ref } : undefined;
    const label = target?.label ?? '';
    feedback = '';
    const verificationReported = args.wall === 'captcha' || args.wall === 'verification';
    const verificationPending = widget === 'pending';
    const verificationBlocked = args.action === 'blocked' && (verificationPending || (verificationReported && !justVerified));
    if (verificationBlocked || (args.action === 'wait' && verificationPending)) {
      verificationWait ??= { page: verificationPage, deadline: performance.now() + verificationWaitMs };
      if (await waitForVerification(verificationWait.deadline)) {
        prior = '';
        continue;
      }
      return stopWithDiagnostic('Signup page stopped progressing after waiting for browser verification', { blockerReason: choice.blockerReason });
    }
    // A passed widget can remain visible during form submission. Use the page
    // progress check while the provider processes the form.
    const staleVerificationBlocker = args.action === 'blocked' && justVerified && (args.wall === 'other' || verificationReported);
    if (args.action === 'wait' || staleVerificationBlocker) {
      progress.waitingFor = 'waiting for the signup page to change';
      await delay(2000, undefined, call);
      previousPassiveAction = 'wait';
      continue;
    }
    if (args.action === 'blocked') {
      if (args.wall === 'phone' || args.wall === 'payment' || args.wall === 'quota') {
        const message = `Provider requires ${args.wall}`;
        return choice.blockerReason ? stopWithDiagnostic(message, { blockerReason: choice.blockerReason }) : { stopped: message };
      }
      const blocker = args.wall === 'other' ? 'other' : args.wall == null ? 'missing reason' : 'unsupported reason';
      return stopWithDiagnostic('Signup driver reported a blocker without a supported reason', { blocker, blockerReason: choice.blockerReason });
    }
    if (!verificationPending) verificationWait = undefined;
    if (args.action === 'done') {
      if (!input.expectsKey) return {};
      reportedDone = true;
      feedback = 'The browser must capture a key to finish signup.';
      continue;
    }
    progress.waitingFor = 'waiting for a broker action';
    if (args.action === 'scroll') {
      const result = recordAction('scroll', await browser.scroll('down', scope, call));
      if (await reobserveAfterChange(result)) continue;
      getResult(result);
      previousPassiveAction = 'scroll';
      continue;
    }
    if (args.action === 'click' && target && guardedSignupChoice('', label, choiceOptions)) {
      const submit = target.control.inputType === 'submit' || target.control.type === 'submit';
      const submission = submit ? JSON.stringify([page.pageId, page.docGen, snapshot, label]) : undefined;
      if (submission !== undefined && submission === previousSubmission) {
        feedback = 'The form was already submitted with these controls. Wait for its response or choose a different control.';
      } else if (await click(target) && submit) {
        previousSubmission = submission;
      }
      continue;
    }
    if (args.action === 'type') {
      if (!ref || !target) {
        choice.rejection = 'invalid_control';
        feedback = `Type rejected because the control number is missing or unavailable. Choose a current control number. Available fact names: ${knownFacts}.`;
        continue;
      }
      const control = args.control!;
      choice.control = control;
      const requested = typeof args.fact === 'string' ? args.fact : undefined;
      const fact = requested === 'signupEmail' && !Object.hasOwn(formFacts, requested) ? 'account_email' : requested;
      const validFacts = facts.filter(([name, value]) => canTypeFact(target.control, label, name, value));
      const match = validFacts.find(([name]) => name === fact);
      if (!match) {
        const [rejection, reason] = !fact ? ['missing_fact', 'the fact name was missing'] as const
          : !Object.hasOwn(formFacts, fact) ? ['unknown_fact', 'the fact name is unknown'] as const
            : ['incompatible_fact', 'the fact does not match the field'] as const;
        choice.rejection = rejection;
        const validNames = validFacts.map(([name]) => name).join(', ') || 'none';
        feedback = `Type rejected for control ${control} because ${reason}. Valid fact names for this control: ${validNames}.`;
        continue;
      }
      const [, value] = match;
      if (target.control.value === value) {
        choice.rejection = 'already_filled';
        feedback = `${JSON.stringify(label)} is already filled. Submit or continue when the form is ready.`;
        continue;
      }
      const result = recordAction('type', await browser.type(ref, value, scope, call), control);
      if (await reobserveAfterChange(result)) continue;
      getResult(result);
      previousSubmission = undefined;
      successfulClicks.clear();
      feedback = `The last action filled ${JSON.stringify(label)}.`;
      continue;
    }
    if (args.action === 'select' && ref && target && Number.isSafeInteger(args.option)) {
      const option = target.control.selectOptions?.[args.option! - 1];
      if (option && guardedSignupChoice('', label) && guardedSignupChoice('', option.text)) {
        const result = recordAction('select', await browser.select(ref, option.text, scope, call), args.control);
        if (await reobserveAfterChange(result)) continue;
        getResult(result);
        previousSubmission = undefined;
        successfulClicks.clear();
        continue;
      }
    }
    if ((args.action === 'otp' || args.action === 'email_otp') && providerPage && ref && target
      && (/\b(?:verification|one.time|otp|code)\b|인증번호/i.test(label) || target.control.autocomplete === 'one-time-code')) {
      if (args.action === 'email_otp' && !gmail) return { stopped: 'Signup email required for Gmail verification' };
      const params = { ...scope, topOrigin: page.origin, target: ref, ...(args.action === 'email_otp' && gmail ? { gmail } : {}) };
      const result = recordAction(args.action, await browser.vaultOtp(params, call), args.control);
      if (await reobserveAfterChange(result)) continue;
      if (result.ok && result.result?.injected === false) return { stopped: 'Provider verification code unavailable' };
      if (result.receipt.status === 'needs_owner_action') return { stopped: 'Provider requires verification' };
      getResult(result);
      successfulClicks.clear();
      continue;
    }
    if (args.action === 'verify_email' && providerPage) {
      if (!gmail) return { stopped: 'Signup email required for Gmail verification' };
      const result = recordAction('verify_email', await browser.rpc<{ opened: boolean }>('vault.verifyEmail', { ...scope, topOrigin: page.origin, gmail }, call));
      if (await reobserveAfterChange(result)) continue;
      if (result.ok && result.result?.opened === false) return { stopped: 'Provider verification link unavailable' };
      if (result.receipt.status === 'needs_owner_action') return { stopped: 'Provider requires verification' };
      getResult(result);
      successfulClicks.clear();
      continue;
    }
    if (args.action === 'capture' && input.expectsKey && capturePage && ref
      && /\b(?:copy|api key|access token|reveal|secret key)\b/i.test(label) && guardedSignupChoice('', label)) {
      const reply = recordAction('capture', await browser.vaultCaptureFromPage({ ...scope, expectedOrigin: page.origin, target: ref,
        strategy: /\bcopy\b/i.test(label) ? 'copy_click' : 'element', name: input.provider, fieldName: 'api_key',
        operationId: randomUUID(), kind: 'api_key' }, call), args.control);
      if (await reobserveAfterChange(reply)) continue;
      if (reply.ok && reply.result?.captured && reply.result.stored) return { captured: true };
    }
    feedback = 'The previous action was unavailable. Choose a current safe control.';
  }
}
