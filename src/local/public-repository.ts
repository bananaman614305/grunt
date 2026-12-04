import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const git = promisify(execFile);
const cacheLifetime = 60 * 60 * 1000;

export function publicRepositoryLookup(fetcher: typeof fetch = fetch, now = Date.now) {
  const cache = new Map<string, { public: boolean; expires: number }>();
  return async (cwd: string): Promise<boolean> => {
    try {
      const options = { cwd, timeout: 2000, maxBuffer: 8192 };
      if ((await git('git', ['rev-parse', '--is-inside-work-tree'], options)).stdout.trim() !== 'true') return false;
      const { stdout } = await git('git', ['remote', 'get-url', 'origin'], options);
      const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(stdout.trim());
      if (!match || ['.', '..'].includes(match[2]!)) return false;
      const repo = (match[1] + '/' + match[2]).toLowerCase();
      const saved = cache.get(repo);
      if (saved && saved.expires > now()) return saved.public;
      const response = await fetcher('https://api.github.com/repos/' + repo, {
        redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(3000)
      });
      if (!response.ok) { await response.body?.cancel(); return false; }
      const isPublic = (await response.json())?.private === false;
      cache.set(repo, { public: isPublic, expires: now() + cacheLifetime });
      return isPublic;
    } catch { return false; }
  };
}
