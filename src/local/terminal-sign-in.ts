import { setTimeout as delay } from 'node:timers/promises';
import type { DeclarativeAppAuth } from '../registry.js';
import { terminalPasteText } from './multiplexer.js';
import type { openSandboxPane } from './multiplexer.js';
import { stripAnsi } from './process-utils.js';

type TerminalAuth = Extract<DeclarativeAppAuth, { type: 'terminal' }>;
type SignInPane = Pick<Awaited<ReturnType<typeof openSandboxPane>>, 'screen' | 'state' | 'submit'>;
export const DEFAULT_TERMINAL_SIGN_IN_TIMEOUT_MS = 30000;

export async function runTerminalSignIn(
  id: string,
  auth: TerminalAuth,
  pane: SignInPane,
  signal: AbortSignal,
  readKey: (key: string) => Promise<string | undefined>,
  openBrowser: (screen: string, match: RegExpExecArray) => boolean
): Promise<void> {
  const errorPattern = auth.errorPattern && new RegExp(auth.errorPattern, 'im');
  const unreadable = () => {
    signal.throwIfAborted();
    throw new Error(`${id} could not read the sign-in terminal`);
  };
  for (const [index, step] of auth.steps.entries()) {
    const pattern = new RegExp(step.waitFor, 'm');
    const deadline = performance.now() + (auth.stepTimeoutMs ?? DEFAULT_TERMINAL_SIGN_IN_TIMEOUT_MS);
    const { type, submit } = step;
    let wait = 50;
    while (true) {
      signal.throwIfAborted();
      const state = await pane.state().catch(unreadable);
      const sample = await pane.screen({ scrollback: false }).catch(unreadable);
      const screen = stripAnsi(sample).replaceAll('\r', '');
      // A CLI may echo what was pasted. Only report fixed messages and step numbers.
      if (errorPattern && errorPattern.test(screen)) throw new Error(`${id} terminal rejected sign-in`);
      const match = pattern.exec(screen);
      if (match) {
        if (step.openBrowser) {
          if (openBrowser(screen, match)) break;
        } else if (!type && submit !== true) {
          break;
        } else if (!state.exited) {
          const text = !type ? '' : 'text' in type ? type.text : await readKey(type.vault);
          if (text === undefined) throw new Error(`${id} needs its local vault key. Run: usegrunt vault set ${id}`);
          const input = terminalPasteText(text, true);
          if (type && 'vault' in type && !input) throw new Error(`${id} local vault key is empty`);
          signal.throwIfAborted();
          // tmux errors can carry captured output. Keep the input and pane text out of setup diagnostics.
          await pane.submit(input, submit ?? true).catch(() => { throw new Error(`${id} could not type into the sign-in terminal`); });
          break;
        }
      }
      if (state.exited) throw new Error(`${id} terminal exited before confirming sign-in`);
      if (performance.now() >= deadline) throw new Error(`${id} terminal sign-in timed out waiting for step ${index + 1}`);
      await delay(Math.min(wait, Math.max(0, deadline - performance.now())), undefined, { signal });
      wait = Math.min(wait * 2, 500);
    }
  }
}
