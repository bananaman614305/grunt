// Live hello proof through Grunt's API using its packaged OpenCode adapter.
// Usage: node proof/opencode-model-pool.mjs [package-root]
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(process.argv[2] || '.');
const load = name => import(pathToFileURL(join(root, 'dist', `${name}.js`)).href);
const { configRoot } = await load('brand');
const { openCodeApp } = await load('local/opencode-app');
const { catalogModelOrder } = await load('local/model-catalog');
const { readOpenCodeCatalog } = await load('local/opencode-catalog');
const { Sources } = await load('local/source');
const { createLocalApp } = await load('local/api');
const cwd = await mkdtemp(join(tmpdir(), 'grunt-opencode-pool-'));
const catalog = await readOpenCodeCatalog(AbortSignal.timeout(15000));
const models = catalogModelOrder('opencode', Object.keys(catalog.models));
assert(models.length, 'OpenCode offers no eligible free model');
let model = models[0];
const source = openCodeApp(configRoot(), () => [model]);
const sources = new Sources([source]);
const app = createLocalApp(sources);
const results = [];
const started = Date.now();
try {
  for (let i = 0; i < models.length; i++) {
    model = models[i];
    const prompt = `Hello check ${i + 1}: say hello in one short sentence. Do not use tools, run commands, or edit files.`;
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'opencode', cwd, max_tokens: 64,
        messages: [{ role: 'user', content: prompt }], tools: [] })
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-grunt-source'), 'opencode');
    assert.equal(response.headers.get('x-grunt-model'), model);
    assert(body.choices[0].message.content);
    results.push({ model, status: response.status,
      source: response.headers.get('x-grunt-source'), reply: body.choices[0].message.content });
    console.log(JSON.stringify(results.at(-1)));
  }
  const proof = { passed: true, checkedAt: new Date().toISOString(),
    elapsedMs: Date.now() - started, results, persistentSettingsChanged: false };
  await mkdir('.local-proof', { recursive: true });
  await writeFile('.local-proof/opencode-model-pool.json', JSON.stringify(proof, null, 2));
} finally { await sources.close(); }
