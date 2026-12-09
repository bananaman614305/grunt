import { createHash } from 'node:crypto';
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const legacyPaths = ['registry.json', ...[2, 3, 4, 5, 6, 7].map(version => `v${version}/registry.json`)];
const header = index => `X-Grunt-V${index + 1}-Publication`;

// Pages deploys the headers with the site. Reading the current feed also reads
// the publication floors, including for endpoints withdrawn in that deployment.
export async function preparePages(directory, fetchFeed) {
  const current = await fetchFeed('v8/registry.json');
  if (!current.ok && current.status !== 404) throw new Error(`Previous v8 feed returned HTTP ${current.status}`);
  const initial = { published: new Date().toISOString() };
  const previous = current.ok ? await current.json() : initial;
  if (!Number.isFinite(Date.parse(previous.published))) throw new Error('Invalid previous v8 publication');
  await writeFile(join(directory, 'v8/registry.json'), JSON.stringify(previous));
  const currentOpenAi = await fetchFeed('v9/registry.json');
  if (!currentOpenAi.ok && currentOpenAi.status !== 404) throw new Error(`Previous v9 feed returned HTTP ${currentOpenAi.status}`);
  const previousOpenAi = currentOpenAi.ok ? await currentOpenAi.json() : previous;
  if (!Number.isFinite(Date.parse(previousOpenAi.published))) throw new Error('Invalid previous v9 publication');
  await writeFile(join(directory, 'v9/registry.json'), JSON.stringify(previousOpenAi));
  const currentTrials = await fetchFeed('v10/registry.json');
  if (!currentTrials.ok && currentTrials.status !== 404) throw new Error(`Previous v10 feed returned HTTP ${currentTrials.status}`);
  const previousTrials = currentTrials.ok ? await currentTrials.json() : previousOpenAi;
  if (!Number.isFinite(Date.parse(previousTrials.published))) throw new Error('Invalid previous v10 publication');
  await writeFile(join(directory, 'v10/registry.json'), JSON.stringify(previousTrials));

  await Promise.all(legacyPaths.map(async (path, index) => {
    const recorded = current.headers.get(header(index));
    let floor;
    if (recorded) {
      const [published, sha256] = recorded.split(' ');
      if (Number.isFinite(Date.parse(published)) && /^[a-f0-9]{64}$/.test(sha256)) floor = { published, sha256 };
    }
    // Bootstrap deployments made before the current feed carried these headers.
    if (!floor) {
      try {
        const response = await fetchFeed(path);
        if (response.ok) floor = await response.json();
        else if (response.status !== 404) throw new Error(`HTTP ${response.status}`);
        if (floor && !Number.isFinite(Date.parse(floor.published))) throw new Error('invalid timestamp');
      } catch (error) {
        console.warn(`Previous ${path} unavailable during bootstrap: ${error.message}`);
        floor = undefined;
      }
    }
    const bootstrap = { published: new Date(Math.max(Date.parse(previous.published), Date.parse(initial.published))).toISOString() };
    await writeFile(join(directory, path), JSON.stringify(floor ?? bootstrap));
  }));
}

export async function finishPages(directory) {
  const headers = ['/v8/registry.json'];
  for (const [index, path] of legacyPaths.entries()) {
    const file = join(directory, path);
    const bytes = await readFile(file);
    const feed = JSON.parse(bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    headers.push(`  ${header(index)}: ${feed.published} ${digest}`);
    if (index < 3 && !feed.adapters.length) {
      await rm(file);
      if (index === 0) await rm(join(directory, 'v1/registry'));
    }
  }
  await appendFile(join(directory, '_headers'), headers.join('\n') + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, directory] = process.argv;
  if (action === 'prepare') {
    const nonce = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
    await preparePages(directory, path => fetch(`https://grunt.run/${path}?publication=${nonce}`, {
      redirect: 'error', signal: AbortSignal.timeout(10000)
    }));
  } else if (action === 'finish') await finishPages(directory);
  else throw new Error('Expected prepare or finish');
}
