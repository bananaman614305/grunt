import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const [id, checkout] = process.argv.slice(2);
const load = path => import(pathToFileURL(resolve(checkout, path)).href);

// Run the actual page module and UIController with a headless DOM, synthetic
// engine and fake transport. The same listeners and rematch path run in the app.
async function openApm() {
  const root = resolve(checkout, 'openbw-mobile/src');
  const html = await readFile(resolve(root, 'index.html'), 'utf8');
  const source = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(source, 'Missing APM page module');

  class Element extends EventTarget {
    style = {};
    classes = new Set();
    classList = {
      add: (...names) => names.forEach(name => this.classes.add(name)),
      remove: (...names) => names.forEach(name => this.classes.delete(name)),
      contains: name => this.classes.has(name),
      toggle: (name, force = !this.classes.has(name)) => {
        if (force) this.classes.add(name);
        else this.classes.delete(name);
        return Boolean(force);
      },
    };
    getContext() { return {}; }
  }

  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const events = new Map();
  let appliedTurns = 0;
  let checksumReports = 0;
  let nextTurn;
  class Net {
    connected = true;
    onEvent(name, fn) { events.set(name, fn); }
    create() {}
    stage() { return true; }
    stagedCommands = null;
    takeTurn() { return nextTurn; }
    reportChecksum() { checksumReports++; }
  }
  class Renderer {
    render() {}
    renderMinimap() {}
  }
  const context = vm.createContext({
    AbortController, EventTarget, Event, Uint8Array, performance,
    document: Object.assign(new EventTarget(), { getElementById: element }),
    window: Object.assign(new EventTarget(), { location: {} }),
    setTimeout: () => 1, clearTimeout() {},
    setInterval: () => 1, clearInterval() {},
    requestAnimationFrame() {},
  });
  const units = [{ id: 1, owner: 0, type: 106 }, { id: 2, owner: 1, type: 106 }];
  const synthetic = {
    './harness.js': {
      ...await load('openbw-mobile/src/harness.js'),
      boot: async () => ({ Mod: { _get_minerals: () => 50, _get_player_data: () => 0, HEAP32: [0, 0, 0, 10] }, fileCount: 0 }),
      withTerranStart: bytes => bytes,
      loadMap() {},
      getPlayerUnitIds: () => [],
      getAllUnits: () => units,
      step: () => ++appliedTurns,
      worldChecksum: () => 'test-checksum',
    },
    './sprites.js': { SpriteAtlas: { load: async () => ({ preloadUnitTypes() {} }) } },
    './terrain.js': { parseChkTerrain: () => ({}), renderTerrainRGBA() {}, renderMinimapRGBA() {} },
    './renderer.js': { BattlefieldRenderer: Renderer },
    './net.js': { ...await load('openbw-mobile/src/net.js'), Net },
    '/wasm/openbw.js': { default() {} },
  };
  const moduleFor = async (name, parent) => {
    const exports = synthetic[name] ?? await import(new URL(name, parent.identifier));
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
  };
  const page = new vm.SourceTextModule(source + '\nexport { doBoot, connectRoom, ui };', {
    context,
    identifier: pathToFileURL(resolve(root, 'index.html')).href,
    importModuleDynamically: async (name, parent) => {
      const dependency = await moduleFor(name, parent);
      await dependency.link(moduleFor);
      await dependency.evaluate();
      return dependency;
    },
  });
  await page.link(moduleFor);
  await page.evaluate();
  const app = page.namespace;
  await app.doBoot([], 'fixture.chk', new Uint8Array(), '1v1');
  app.connectRoom(null, 0);
  return {
    app, element,
    emit: (event, data) => events.get(event)(data),
    turn(number) {
      nextTurn = { turn: number, commands: [[], []] };
      events.get('turn')(nextTurn);
    },
    appliedTurns: () => appliedTurns,
    checksumReports: () => checksumReports,
  };
}

const checks = {
  async 'sync-hud'() {
    const game = await openApm();
    const badge = game.element('sync-ind');
    game.emit('start');
    assert.equal(badge.textContent, 'started');
    game.emit('sync', { frame: 48 });
    game.turn(25);
    assert.match(badge.textContent, /in sync.*48/i, 'ordinary turn erased the verified sync');
    game.emit('desync', { desyncCount: 2 });
    game.turn(26);
    assert.match(badge.textContent, /desync.*2/i, 'ordinary turn erased the verified desync');
    assert.ok(badge.classList.contains('desync'));
    game.turn(48);
    assert.equal(game.checksumReports(), 1);
    game.emit('sync', { frame: 96 });
    game.turn(49);
    assert.match(badge.textContent, /in sync.*96/i);
    assert.ok(!badge.classList.contains('desync'));
    assert.equal(game.appliedTurns(), 4);
  },

  async 'rematch-listeners'() {
    const game = await openApm();
    const calls = [];
    const watch = number => {
      const controller = game.app.ui;
      controller.trainUnit = unit => calls.push([number, unit]);
      return controller;
    };
    const click = () => game.element('cmd-trainscv').dispatchEvent(new Event('click'));
    let controller = watch(0);
    click();
    for (const number of [1, 2]) {
      await game.emit('rematch');
      // The event callback starts the async boot without returning its promise.
      for (let tries = 0; game.app.ui === controller && tries < 20; tries++) await setImmediate();
      assert.notEqual(game.app.ui, controller, 'rematch did not replace the UI controller');
      controller = watch(number);
      click();
    }
    assert.deepEqual(calls, [[0, 7], [1, 7], [2, 7]], 'a Train SCV click reached a discarded controller');
  },

  async 'fleet-counts'() {
    const { buildSignals } = await load('scripts/build-signals.mjs');
    const row = {
      route: 'test', ok: Infinity, transientFail: 'Infinity', fastLatency: -4,
      cost: 'NaN', weekOk: '4', weekFail: '5', okTool: '12', toolFault: 3, toolInstalls: 3,
    };
    const now = new Date(0);
    const report = buildSignals([row, { route: 'unlisted', ok: 1 }], new Set(['test']), now);
    const expected = buildSignals([{ ...row, ok: 0, transientFail: 0, fastLatency: 0, cost: 0 }], new Set(['test']), now);
    assert.deepEqual(Object.keys(report.routes), ['test']);
    assert.deepEqual(report, expected);
    assert.equal(report.routes.test.fast.okTool, 12);
    assert.equal(report.routes.test.slow7d.okRate, 0.5);
  },

  async 'parallel-abort'() {
    const { parallelMap } = await load('src/local/parallel.ts');
    const reason = new Error('cancelled fixture');
    assert.deepEqual(await parallelMap([1, 2], async n => n * 2), [2, 4]);
    await assert.rejects(parallelMap([], async () => {}, 2, AbortSignal.abort(reason)), error => error === reason);

    for (const items of [[1, 2], [1, 2, 3]]) {
      const abort = new AbortController();
      const started = [];
      const jobs = [Promise.withResolvers(), Promise.withResolvers()];
      const result = parallelMap(items, n => {
        started.push(n);
        return jobs[n - 1].promise;
      }, 2, abort.signal);
      let finished = false;
      const rejected = assert.rejects(result, error => error === reason).finally(() => { finished = true; });
      abort.abort(reason);
      jobs[0].resolve(1);
      await setImmediate();
      assert.equal(finished, false, 'returned before the started jobs settled');
      jobs[1].resolve(2);
      await rejected;
      assert.deepEqual(started, [1, 2]);
    }
  },
};

try {
  await checks[id]();
} catch (error) {
  console.error(error);
  // Distinguish a red assertion from a broken fixture during baseline validation.
  process.exitCode = error instanceof assert.AssertionError ? 1 : 2;
}
