import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Preserve frozen feeds through v10. Stage v11's previous publication to keep
// increasing its timestamp, seeding it from v10 on the first deployment.
export async function freezePages(directory, fetchFeed) {
  const feeds = ['registry.json', ...Array.from({ length: 10 }, (_, index) => `v${index + 2}/registry.json`)];
  const staged = await Promise.all(feeds.map(async path => {
    const response = await fetchFeed(path);
    if (['v10/registry.json', 'v11/registry.json'].includes(path) && response.status === 404) return false;
    if (!response.ok) throw new Error(`Previous ${path} returned HTTP ${response.status}`);
    const bytes = await response.text();
    const data = JSON.parse(bytes);
    if (!Number.isFinite(Date.parse(data.published)) || !Array.isArray(data.adapters)) {
      throw new Error(`Invalid previous ${path} publication`);
    }
    await writeFile(join(directory, path), bytes);
    return true;
  }));
  if (!staged.at(-2)) await copyFile(join(directory, 'v9/registry.json'), join(directory, 'v10/registry.json'));
  if (!staged.at(-1)) await copyFile(join(directory, 'v10/registry.json'), join(directory, 'v11/registry.json'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, directory] = process.argv;
  if (action !== 'freeze') throw new Error('Expected freeze');
  const nonce = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  await freezePages(directory, path => fetch(`https://grunt.run/${path}?publication=${nonce}`, {
    redirect: 'error', signal: AbortSignal.timeout(10000)
  }));
}
