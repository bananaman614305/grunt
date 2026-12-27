import { pathToFileURL } from 'node:url';
import { createCodingTasks, runCodingTrial, runVirtualTestCode } from './qualify-tool-route.mjs';

export const arms = ['direct', 'pinned', 'openrouter', 'auto', 'excluded'];
const tasks = createCodingTasks();
const defaults = { maxTokens: 8192, maxAttempts: 2, latencyLimitMs: 120000, maxRetryWaitMs: 30000 };
const synthetic = Symbol('offline');
const requireThat = (ok, reason) => { if (!ok) throw new Error(reason); };

function random(seed) {
  let n = seed >>> 0;
  return () => {
    n ^= n << 13;
    n ^= n >>> 17;
    n ^= n << 5;
    return (n >>> 0) / 2 ** 32;
  };
}

function shuffle(items, rng) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export function schedule(seed, windows = 3) {
  requireThat(Number.isInteger(seed) && seed > 0 && seed <= 0xffffffff, 'Invalid seed');
  requireThat(Number.isInteger(windows) && windows >= 3 && windows <= 100, 'Invalid window count');
  const rng = random(seed);
  const reverse = rng() < 0.5;
  return Array.from({ length: windows }, (_, window) => {
    const cases = shuffle(Array.from({ length: 10 }, (_, n) => tasks[(window + n) % tasks.length].name), rng);
    return cases.map((scenario, index) => {
      const pair = Boolean(index % 2) === reverse ? ['direct', 'pinned'] : ['pinned', 'direct'];
      const order = shuffle([pair, 'auto', 'excluded', 'openrouter'], rng).flat();
      return { window, index, scenario, order };
    });
  });
}

function validate(config) {
  const { directModel, routerModel, upstream, routerProvider, pinnedSource, adapter, ports, leader } = config;
  for (const id of [directModel, routerModel, upstream, routerProvider, pinnedSource, leader,
    config.build, config.settingsId, config.pricingId, config.routerResponseModel ?? routerModel,
    config.directResponseModel ?? directModel]) {
    requireThat(typeof id === 'string' && /^[a-z0-9][a-z0-9._:/ -]{0,99}$/i.test(id), 'Missing benchmark identity');
  }
  requireThat(leader !== pinnedSource && /^[a-f0-9]{64}$/.test(adapter), 'Invalid pin');
  const local = ['pinned', 'auto', 'excluded'].map(arm => ports[arm]);
  requireThat(new Set(local).size === 3 && local.every(n => Number.isInteger(n) && n >= 1024 && n <= 65535 && n !== 8788),
    'Provide three isolated loopback daemons');
  requireThat(config.sameEndpointAccountTier === true && config.matchingBuild === true &&
    config.isolated === true && config.matchedSettings === true && config.leaderDisabled === true,
  'Unverified comparison conditions');
}

async function trial(config, transport, block, arm) {
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const direct = arm === 'direct';
  const router = arm === 'openrouter';
  const model = direct ? config.directModel : router ? config.routerModel : 'grunt';
  const expected = router ? config.routerResponseModel ?? model : config.directResponseModel ?? config.directModel;
  const baseUrl = direct ? 'https://api.deepseek.com/v1' : router ? 'https://openrouter.ai/api/v1'
    : `http://127.0.0.1:${config.ports[arm]}/v1`;
  const attempts = [];
  let stopped;
  let attempt;
  let waits = 0;
  const stop = reason => { stopped = reason; throw new Error(reason); };
  const fetcher = async (url, init) => {
    if (stopped) stop(stopped);
    const body = JSON.parse(init.body);
    body.stream_options = { include_usage: true };
    if (router) body.provider = { only: [config.upstream], allow_fallbacks: false, require_parameters: true };
    const meta = { arm, window: block.window, index: block.index, attempt: attempts.length };
    let permitted;
    try { permitted = await transport.reserve(meta, init.signal); } catch { stop('Preflight unavailable'); }
    if (permitted !== true || init.signal.aborted) stop('No budget reservation or route on hold');
    attempt = {};
    attempts.push(attempt);
    let response;
    try {
      response = await transport.send(meta, url, { ...init, body: JSON.stringify(body) });
    } catch (error) {
      attempt.timeout = init.signal.aborted || ['TimeoutError', 'AbortError'].includes(error?.name);
      throw error;
    }
    attempt.status = response.status;
    if (response.status === 429) stopped = 'Quota hold';
    if (response.ok && !direct && !router) {
      const source = response.headers.get('x-grunt-source');
      const served = response.headers.get('x-grunt-model');
      if (!source || !served || (arm === 'excluded' && source.toLowerCase() === config.leader.toLowerCase())) stop('Unverified route or excluded leader served');
      if (arm === 'pinned' && (source !== config.pinnedSource || served !== expected ||
        response.headers.get('x-grunt-adapter-sha256') !== config.adapter)) stop('Pin mismatch');
    }
    return response;
  };
  const observe = frame => {
    if (!frame || typeof frame !== 'object' || frame.error) {
      if (String(frame?.error?.code) === '429') {
        attempt.status = 429;
        stop('Quota hold');
      }
      stop('Unverified stream');
    }
    if (direct || router) {
      if (frame.model != null && frame.model !== expected) stop('Served model mismatch');
      if (frame.model === expected) attempt.model = true;
      if (router && frame.provider != null && frame.provider !== config.routerProvider) stop('Upstream mismatch');
      if (router && frame.provider === config.routerProvider) attempt.provider = true;
    }
    const delta = frame.choices?.[0]?.delta;
    if (delta && (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls?.length)) {
      attempt.first ??= elapsed();
      attempt.last = elapsed();
    }
    if (frame.usage) attempt.usage = frame.usage;
  };
  const result = await runCodingTrial(block.scenario, {
    ...defaults, baseUrl, model, source: arm === 'pinned' ? config.pinnedSource : undefined,
    fetcher, sleep: async ms => {
      if (stopped) stop(stopped);
      waits += ms;
      await new Promise(resolve => setTimeout(resolve, ms));
    }
  }, observe, () => { if (attempt) attempt.streamTimeout = true; });
  const elapsedMs = elapsed();
  if (stopped && stopped !== 'Quota hold') throw new Error(stopped);
  const responses = attempts.filter(a => a.first != null);
  if ((direct || router) && responses.some(a => !a.model || (router && !a.provider))) stop('Missing stream identity');
  if (result.scenario.failure?.includes('sandbox')) stop('Sandbox unavailable');
  const usage = field => attempts.every(a => Number.isFinite(a.usage?.[field]) && a.usage[field] >= 0)
    ? sum(attempts, a => a.usage[field]) : null;
  const generation = responses.filter(a => a.last > a.first && Number.isSafeInteger(a.usage?.completion_tokens) && a.usage.completion_tokens > 1);
  return {
    arm, verdict: result.verdict,
    reason: result.verdict === 'pass' ? null : stopped ? 'quota' :
      attempt.timeout || attempt.streamTimeout ? 'timeout' : attempt.status >= 400 ? 'http-' + attempt.status :
        result.scenario.failure?.startsWith('Hidden specification') ? 'hidden' : result.scenario.errorKind ?? 'unknown',
    elapsedMs, ttftMs: responses[0]?.first ?? null,
    usefulMs: result.scenario.firstUsefulToolMs ?? null,
    passingMs: result.verdict === 'pass' ? elapsedMs : null,
    retries: attempts.length - result.turns.length, waits, requests: attempts.length,
    timeouts: attempts.filter(a => a.timeout || a.streamTimeout).length, limits: attempts.filter(a => a.status === 429).length,
    inputTokens: usage('prompt_tokens'), usd: usage('cost'),
    generationMs: sum(generation, a => a.last - a.first),
    generated: sum(generation, a => a.usage.completion_tokens - 1), measuredStreams: generation.length
  };
}

export async function runWindow(config, window, transport) {
  validate(config);
  const plan = schedule(config.seed, config.windows)[window];
  requireThat(plan && typeof transport.send === 'function' && typeof transport.reserve === 'function', 'Invalid run');
  requireThat(!runVirtualTestCode({}, 'check.js', '').sandboxUnavailable, 'Sandbox unavailable');
  const blocks = [];
  const started = Date.now();
  for (const block of plan) {
    const results = [];
    for (const arm of block.order) {
      const row = await trial(config, transport, block, arm);
      results.push(row);
      if (row.limits) {
        await transport.onHold?.({ ...block, results });
        throw new Error('Stopped on 429. Keep partial observations separate.');
      }
    }
    blocks.push({ ...block, results });
    await transport.checkpoint?.(blocks.at(-1));
  }
  const { seed, directModel, routerModel, upstream, routerProvider, pinnedSource, adapter, leader } = config;
  const protocol = { seed, build: config.build, settingsId: config.settingsId, pricingId: config.pricingId,
    directResponseModel: config.directResponseModel ?? directModel, routerResponseModel: config.routerResponseModel ?? routerModel,
    windows: config.windows ?? 3, directModel, routerModel, upstream, routerProvider, pinnedSource, adapter, leader, ...defaults };
  return { synthetic: transport[synthetic] === true, protocol, window, started, ended: Date.now(), blocks };
}

const sum = (rows, get) => rows.reduce((total, row) => total + get(row), 0);
function quantile(values, q) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * q) - 1] ?? null;
}
function rates(rows) {
  const verified = rows.filter(r => r.verdict === 'pass').length;
  return { verifiedPerHour: verified * 3600000 / sum(rows, r => r.elapsedMs), completion: verified / rows.length, verified };
}
function summary(rows) {
  const totals = key => rows.every(r => Number.isFinite(r[key])) ? sum(rows, r => r[key]) : null;
  const metrics = rates(rows);
  const latencies = key => {
    const values = rows.map(r => r[key]).filter(Number.isFinite);
    return { n: values.length, median: quantile(values, .5), p90: quantile(values, .9) };
  };
  return { ...metrics, trials: rows.length, elapsedMs: totals('elapsedMs'),
    failures: rows.filter(r => r.verdict === 'fail').length,
    reasons: Object.fromEntries([...new Set(rows.map(r => r.reason).filter(Boolean))].map(reason =>
      [reason, rows.filter(r => r.reason === reason).length])),
    inconclusive: rows.filter(r => r.verdict === 'inconclusive').length,
    ttftMs: latencies('ttftMs'), firstUsefulToolMs: latencies('usefulMs'), passingMs: latencies('passingMs'),
    requests: totals('requests'), retries: totals('retries'), retryWaitMs: totals('waits'),
    timeouts: totals('timeouts'), http429: totals('limits'), inputTokens: totals('inputTokens'),
    generationTokensPerSecond: totals('generationMs') ? totals('generated') * 1000 / totals('generationMs') : null,
    measuredStreams: totals('measuredStreams'),
    usdPerVerified: metrics.verified && totals('usd') !== null ? totals('usd') / metrics.verified : null };
}

export function summarize(windows) {
  const { protocol, synthetic } = windows[0];
  const plan = schedule(protocol.seed, protocol.windows);
  requireThat(windows.length === plan.length, 'Incomplete pilot');
  for (const [i, run] of windows.entries()) {
    requireThat(run.window === i && run.synthetic === synthetic && JSON.stringify(run.protocol) === JSON.stringify(protocol)
      && run.blocks.length === 10 && run.started <= run.ended && (!i || run.started >= windows[i - 1].ended), 'Unmatched window');
    for (const [j, block] of run.blocks.entries()) {
      const expected = plan[i][j];
      requireThat(block.scenario === expected.scenario && block.window === i && block.index === j &&
        block.results.length === arms.length && block.results.every((r, k) => r.arm === expected.order[k] &&
          ['pass', 'fail', 'inconclusive'].includes(r.verdict) && Number.isFinite(r.elapsedMs) && r.elapsedMs > 0),
      'Unmatched trial');
    }
  }
  const rng = random(protocol.seed ^ 0x77777777 || 1);
  const draw = items => items[Math.floor(rng() * items.length)];
  const groups = windows.map(run => run.blocks.map(block => Object.fromEntries(block.results.map(row => [row.arm, row]))));
  const all = groups.flat();
  const byArm = Object.fromEntries(arms.map(arm => [arm, summary(all.map(pair => pair[arm]))]));
  const paired = {};
  for (const arm of arms.slice(1)) {
    const difference = sample => {
      const a = rates(sample.map(pair => pair[arm]));
      const b = rates(sample.map(pair => pair.direct));
      return { verifiedPerHour: a.verifiedPerHour - b.verifiedPerHour, completion: a.completion - b.completion,
        elapsedMs: sum(sample, pair => pair[arm].elapsedMs - pair.direct.elapsedMs) / sample.length };
    };
    const estimate = difference(all);
    const draws = Array.from({ length: 2000 }, () => difference(groups.flatMap(() => {
      const group = draw(groups);
      return group.map(() => draw(group));
    })));
    paired[arm] = Object.fromEntries(Object.keys(estimate).map(key => {
      const values = draws.map(d => d[key]);
      return [key, { estimate: estimate[key], lower95: quantile(values, .025), upper95: quantile(values, .975) }];
    }));
  }
  return { synthetic, scope: synthetic ? 'OFFLINE FIXTURE ONLY. No provider measurements.' : 'Repeated coding-v1 pilot',
    protocol, distinctTasks: tasks.length, byArm, pairedMinusDirect: paired,
    intervals: '2000 paired bootstrap draws, resampling windows then matched trials within each sampled window. Exploratory only.' };
}

// Exercise native tool streams, edit application and the real visible + hidden sandbox checks.
function fixtureSteps(task) {
  const steps = Object.keys(task.files).map(path => ['read_file', { path, start_line: 1, end_line: 30 }]);
  const edit = (file, fix) => {
    const path = 'src/' + file + '.js';
    const old_text = task.files[path];
    steps.push(['apply_edit', { path, old_text, new_text: fix(old_text) }]);
  };
  if (task === tasks[0]) {
    edit('ranges', s => s.replace('ranges.sort()', 'ranges.map(pair => [...pair]).sort((a,b) => a[0]-b[0])')
      .replace('start < last[1]', 'start <= last[1] + 1').replace('last[1] = end', 'last[1] = Math.max(last[1], end)'));
  } else if (task === tasks[1]) {
    edit('window', s => s.replace('<= windowMs);', '< windowMs);'));
    edit('limiter', s => s.replace('\n      active.push(nowMs);', '').replace('active[active.length - 1]', 'active[0]'));
  } else {
    edit('graph', s => s.replace('indegree.set(task.id, task.deps.length);',
      "if (indegree.has(task.id)) throw Error('Duplicate task ID'); indegree.set(task.id, new Set(task.deps).size);")
      .replace('of task.deps)', 'of new Set(task.deps))')
      .replace('if (dependents.has(dep))', "if (!dependents.has(dep)) throw Error('Unknown dependency');"));
    edit('scheduler', s => s.replace('ready.shift()', 'ready.sort().shift()')
      .replace('return order;', "if (order.length !== tasks.length) throw Error('cycle'); return order;"));
  }
  return [...steps, ['run_tests', { paths: [task.testPath], bail: false }]];
}

export async function fixture(seed = 20261226) {
  const config = { seed, build: 'fixture', settingsId: 'offline', pricingId: 'synthetic', directModel: 'fixture', routerModel: 'fixture/model', upstream: 'fixture',
    routerProvider: 'Fixture', pinnedSource: 'fixture', leader: 'fixture-leader', adapter: 'a'.repeat(64),
    ports: { auto: 11001, pinned: 11002, excluded: 11003 }, matchedSettings: true, matchingBuild: true,
    leaderDisabled: true, sameEndpointAccountTier: true, isolated: true };
  const transport = {
    [synthetic]: true, reserve: () => true,
    send({ arm, attempt }, url, init) {
      const body = JSON.parse(init.body);
      const task = tasks.find(entry => entry.prompt === body.messages[0].content);
      const step = fixtureSteps(task)[attempt];
      const delta = step ? { tool_calls: [{ index: 0, type: 'function', id: 'tool' + attempt,
        function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { content: 'Fixed and checked.' };
      const frame = { model: body.model, provider: 'Fixture', choices: [{ index: 0, delta, finish_reason: step ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: {
        'content-type': 'text/event-stream', 'x-grunt-source': arm === 'auto' ? config.leader : 'fixture',
        'x-grunt-model': 'fixture', 'x-grunt-adapter-sha256': config.adapter
      } });
    }
  };
  const windows = [];
  for (let i = 0; i < 3; i++) windows.push(await runWindow(config, i, transport));
  const report = summarize(windows);
  requireThat(arms.every(arm => report.byArm[arm].verified === 30), 'Offline hidden checks failed');
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  requireThat(process.argv.length === 3 && process.argv[2] === '--fixture', 'Usage: node scripts/matched-provider-benchmark.mjs --fixture');
  console.log(JSON.stringify(await fixture(), null, 2));
}
