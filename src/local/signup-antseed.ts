import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readBoundedText } from './http-transport.js';
import { killProcessGroup } from './process-utils.js';
import { asRecord } from './plain-object.js';
import { logRecoveredError } from './debug-log.js';
import { resolveNpmCommand } from './isolated-npm.js';
import { withNamedLock } from './vault.js';

export interface SignupOffer {
  model: string;
  endpoint: string;
  headers: Record<string, string>;
  /** Least time between requests to this offer's endpoint. */
  minIntervalMs?: number;
}

const seeds = [
  { seller: 'Open Forge', model: 'glm-5.3-flash' },
  { seller: 'Super Seeder', model: 'google-gemma-4-31b-it' },
];
const buyerEntry = 'buyer.mjs';
const NATIVE_BUYER_MODULES = ['better-sqlite3', 'node-datachannel'];
const buyerScript = `
import { AntseedNode } from '@antseed/node';
import { OFFICIAL_BOOTSTRAP_NODES } from '@antseed/node/discovery';
import localRouter from '@antseed/router-local';
import { BuyerProxy } from './node_modules/@antseed/cli/dist/proxy/buyer-proxy.js';

const [dataDir, port] = process.argv.slice(2);
const maxPricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
const router = await localRouter.createRouter({
  ANTSEED_MIN_REPUTATION: '0',
  ANTSEED_MAX_PRICING_JSON: JSON.stringify({ defaults: maxPricing }),
});
const node = new AntseedNode({ role: 'buyer', bootstrapNodes: OFFICIAL_BOOTSTRAP_NODES, dataDir });
node.setRouter(router);
await node.start();
const proxy = new BuyerProxy({ port: Number(port), node, dataDir, maxPricing });
for (const name of ['SIGTERM', 'SIGINT']) {
  process.once(name, async () => {
    try { await proxy.stop(); } finally { await node.stop(); }
  });
}
await proxy.start();
`;
const run = promisify(execFile);

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('Could not reserve a signup buyer port');
  return address.port;
}

export class SignupAntseed {
  private buyer: Promise<{ endpoint: string; process: ChildProcess } | undefined> | undefined;
  private running: Awaited<NonNullable<SignupAntseed['buyer']>> | null;
  private reachable = false;
  private readonly shutdown = new AbortController();

  constructor(private readonly configDirectory: string) {}

  start() {
    this.buyer ??= this.startBuyer().then(buyer => this.running = buyer).catch(error => {
      logRecoveredError('setup', 'antseed buyer', error);
      this.running = null;
      return undefined;
    });
  }

  private async runtime() {
    const directory = join(this.configDirectory, 'signup-antseed-runtime');
    return withNamedLock(this.configDirectory, 'signup-antseed-install', async () => {
      if (await access(join(directory, buyerEntry)).then(() => true, () => false)) return directory;
      this.shutdown.signal.throwIfAborted();
      const temporary = await mkdtemp(join(this.configDirectory, '.signup-antseed-install-'));
      try {
        const userConfig = join(temporary, 'user.npmrc');
        const globalConfig = join(temporary, 'global.npmrc');
        await Promise.all([writeFile(userConfig, '', { mode: 0o600 }), writeFile(globalConfig, '', { mode: 0o600 })]);
        const env = { PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}` };
        const npm = async (args: string[]) => {
          const command = await resolveNpmCommand([...args, '--prefix', temporary, '--registry=https://registry.npmjs.org',
            '--userconfig', userConfig, '--globalconfig', globalConfig], { env });
          await run(command.binary, command.args, { cwd: temporary, timeout: 120000, maxBuffer: 65536, signal: this.shutdown.signal, env });
        };
        await npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact',
          '@antseed/cli@0.1.279', '@antseed/router-local@0.1.54']);
        // The buyer loads these native modules; only their install scripts fetch the binaries.
        await npm(['rebuild', ...NATIVE_BUYER_MODULES]);
        await writeFile(join(temporary, buyerEntry), buyerScript, { mode: 0o600 });
        await rename(temporary, directory);
        return directory;
      } finally { await rm(temporary, { recursive: true, force: true }); }
    }, { timeoutMs: 120000 });
  }

  private async startBuyer() {
    await mkdir(this.configDirectory, { recursive: true, mode: 0o700 });
    const runtime = await this.runtime();
    this.shutdown.signal.throwIfAborted();
    const port = await unusedPort();
    const directory = join(this.configDirectory, 'signup-antseed-state');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    this.shutdown.signal.throwIfAborted();
    const child = spawn(process.execPath, [join(runtime, buyerEntry), directory, String(port)], {
      cwd: directory, detached: process.platform !== 'win32', stdio: 'ignore',
      env: { PATH: process.env.PATH, ANTSEED_ENABLE_SETTLEMENT: 'false' },
    });
    await once(child, 'spawn');
    return { endpoint: `http://127.0.0.1:${port}`, process: child };
  }

  async offers(signal: AbortSignal): Promise<SignupOffer[]> {
    signal.throwIfAborted();
    if (!this.buyer) return [];
    // The child publishes its HTTP endpoint after it has started peer discovery.
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.reachable ? 3500 : 12000)]);
    try {
      while (!deadline.aborted) {
        const buyer = this.running;
        if (buyer === null || (buyer && (buyer.process.exitCode !== null || buyer.process.signalCode !== null))) return [];
        if (buyer) {
          const offers = await this.readOffers(buyer.endpoint, deadline);
          if (offers) {
            this.reachable = true;
            return offers;
          }
          if (this.reachable) break;
        }
        await delay(750, undefined, { signal: deadline });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!deadline.aborted) logRecoveredError('setup', 'antseed offers', error);
    }
    signal.throwIfAborted();
    return [];
  }

  private async readOffers(endpoint: string, signal: AbortSignal): Promise<SignupOffer[] | undefined> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
    const read = async (path: string) => {
      const response = await fetch(endpoint + path, { signal: deadline, redirect: 'error' });
      if (!response.ok) { await response.body?.cancel(); return; }
      return JSON.parse(await readBoundedText(response, deadline, 4 * 1024 * 1024)) as unknown;
    };
    try {
      const [catalog, directory] = await Promise.all([read('/v1/models'), read('/_antseed/peers')]);
      const listings = asRecord(catalog)?.data;
      const peers = Array.isArray(directory) ? directory : asRecord(directory)?.peers;
      if (!Array.isArray(listings) || !Array.isArray(peers)) return;
      return seeds.flatMap(({ seller, model }) => {
        const matching = peers.map(asRecord).filter(peer => peer?.displayName === seller);
        const peerId = matching.length === 1 ? matching[0]?.peerId : undefined;
        if (typeof peerId !== 'string' || !/^[a-f0-9]{40}$/i.test(peerId)) return [];
        const verified = listings.map(asRecord).flatMap(entry => Array.isArray(entry?.peers) ? entry.peers.map(asRecord) : [])
          .find(offer => offer?.peerId === peerId && offer.serviceId === model && offer.type === 'text'
            && offer.inputUsdPerMillion === 0 && offer.outputUsdPerMillion === 0 && (offer.cachedInputUsdPerMillion ?? 0) === 0);
        return verified ? [{ model, endpoint: endpoint + '/v1/chat/completions', headers: { 'x-antseed-pin-peer': peerId } }] : [];
      });
    } catch (error) {
      signal.throwIfAborted();
      logRecoveredError('setup', 'antseed offers', error);
    }
  }

  async close() {
    this.shutdown.abort();
    const buyer = await this.buyer;
    if (!buyer) return;
    if (buyer.process.exitCode === null && buyer.process.pid) {
      const exit = once(buyer.process, 'exit');
      killProcessGroup(buyer.process.pid, 'SIGTERM');
      await Promise.race([exit, delay(5000, undefined, { ref: false })]);
    }
  }
}
