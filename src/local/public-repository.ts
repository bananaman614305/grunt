import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const git = promisify(execFile);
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
      const options = { cwd, timeout: 2000, maxBuffer: 8192 };
      if ((await git('git', ['rev-parse', '--is-inside-work-tree'], options)).stdout.trim() !== 'true') return false;
      const configured = await git('git', ['config', '--get-all', 'remote.origin.url'], options);
      const repo = githubRepository(configured.stdout);
      if (!repo) return false;
      const effective = await git('git', ['remote', 'get-url', 'origin'], options);
      if (githubRepository(effective.stdout) !== repo) return false;
      const saved = cache.get(repo);
      if (saved && saved.expires > now()) return saved.public;
      const response = await fetcher('https://api.github.com/repos/' + repo, {
        redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(3000)
      });
      if (!response.ok) { await response.body?.cancel().catch(() => {}); return false; }
      const isPublic = (await response.json())?.private === false;
      cache.set(repo, { public: isPublic, expires: now() + cacheLifetime });
      return isPublic;
    } catch {
      // Fail closed: treat any unverified git or GitHub state as private.
      return false;
    }
  };
}
