import { runSafeGit } from './git.js';
import { readBoundedJson } from './http-transport.js';

function git(cwd: string, ...args: string[]) {
  return runSafeGit(args, { cwd, timeoutMs: 2000, maxBufferBytes: 8192, optionalLocks: false });
}
const cacheLifetime = 60 * 60 * 1000;

function githubRepository(url: string) {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (!match || ['.', '..'].includes(match[2]!)) return undefined;
  return (match[1] + '/' + match[2]).toLowerCase();
}

export function publicRepositoryLookup(fetcher: typeof fetch = fetch, now = Date.now) {
  const cache = new Map<string, { public: boolean; expires: number }>();
  return async (cwd: string): Promise<boolean> => {
    try {
      if ((await git(cwd, 'rev-parse', '--is-inside-work-tree')).stdout.trim() !== 'true') return false;
      const configured = await git(cwd, 'config', '--get-all', 'remote.origin.url');
      const repo = githubRepository(configured.stdout);
      if (!repo) return false;
      const effective = await git(cwd, 'remote', 'get-url', 'origin');
      if (githubRepository(effective.stdout) !== repo) return false;
      const saved = cache.get(repo);
      if (saved && saved.expires > now()) return saved.public;
      const signal = AbortSignal.timeout(3000);
      const response = await fetcher('https://api.github.com/repos/' + repo, {
        redirect: 'error', credentials: 'omit', signal
      });
      if (!response.ok) { await response.body?.cancel().catch(() => {}); return false; }
      const isPublic = (await readBoundedJson(response, signal, 256 * 1024)).private === false;
      cache.set(repo, { public: isPublic, expires: now() + cacheLifetime });
      return isPublic;
    } catch {
      return false;
    }
  };
}
