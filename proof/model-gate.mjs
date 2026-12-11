// Model gate proof through Grunt's built API and `usegrunt status`.
// One shipped route is pinned to OrcaRouter's DeepSeek spelling, which is in no
// alias list, and one to an unnamed CLI house model. Provider replies are local
// stubs; routing, registry grading, the HTTP API and the status command are real.
// Usage: node scripts/build.mjs && node proof/model-gate.mjs [package-root]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';

const root = resolve(process.argv[2] || '.');
const load = name => import(pathToFileURL(join(root, 'dist', `${name}.js`)).href);
const { admittedModels, bundledModels, bundledRegistry, modelGrades, validateRegistry } = await load('registry');
const { noteServedContext } = await load('model-gate');
const routeGrade = (adapter, registry) => modelGrades(adapter, registry)[0].verdict;
const { Sources } = await load('local/source');
const { createLocalApp } = await load('local/api');

const shipped = id => bundledRegistry.adapters.find(adapter => adapter.id === id);
const orca = { ...shipped('zro'), model: 'deepseek/deepseek-v4.1-flash-free', weight: 0.4 };
const { modelFamilies: _runcrateFamilies, ...runcrate } = shipped('runcrate');
const house = { ...runcrate, model: 'qoder-auto', weight: 0.4 };
assert(!bundledModels.some(record => record.aliases?.includes(orca.model)), 'the OrcaRouter spelling must not be a listed alias');
const registry = validateRegistry({ ...bundledRegistry, adapters: [orca, house] });
console.log(JSON.stringify({ orca: { admittedModels: admittedModels(orca, registry), grade: routeGrade(orca, registry).grade },
  house: { admittedModels: admittedModels(house, registry), grade: routeGrade(house, registry).grade } }));

// Runcrate's model list would publish the house model's context; promotion needs it.
noteServedContext('runcrate', house.model, 262144);
// Like real adapters, the stubs report the model each reply came from.
const servedBy = { zro: orca.model, runcrate: house.model };
const stub = id => ({ id, available: async () => true, complete: async () => ({ text: `${id} ok`, servedModel: servedBy[id] }) });
const sources = new Sources([stub('zro'), stub('runcrate')], { registry: () => registry });
let app;
const server = serve({ fetch: (request, env) => app.fetch(request, env), port: 0, hostname: '127.0.0.1' });
await new Promise(done => server.once('listening', done));
const port = server.address().port;
app = createLocalApp(sources, { port, cwd: process.cwd() });
const status = async () => (await promisify(execFile)(process.execPath, [join(root, 'dist/local/main.js'), 'status', '--port', String(port)])).stdout;
const ask = async i => {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': `model-gate-${i}` },
    body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: `request ${i}` }] })
  });
  assert.equal(response.status, 200);
  await response.text();
  return response.headers.get('x-grunt-source');
};
try {
  // 1) Before any live evidence the unnamed model routes, but only on the trial share.
  const before = await status();
  console.log(before);
  assert.match(before, /zro · \w+ · admitted \(terminal-bench 38\.5/);
  assert.match(before, /runcrate · \w+ · trial share \(no public coding benchmark score\)/);

  // 2) Real requests until the trial route has the 20 outcomes promotion needs.
  const counts = { zro: 0, runcrate: 0 };
  let requests = 0;
  while (counts.runcrate < 20) counts[await ask(requests++)]++;
  console.log(JSON.stringify({ requests, served: counts, trialShare: counts.runcrate / requests }));
  assert(counts.runcrate / requests < 0.1, 'the trial route stays on a small bounded share');

  // 3) Its success and tool-fault rates match the admitted route, so it is promoted.
  const after = await status();
  console.log(after);
  assert.match(after, /runcrate · \w+ · admitted \(promoted: success 100% vs 100%, tool faults 0% vs 0% over 20 requests\)/);
} finally {
  server.close();
  await sources.close();
}
