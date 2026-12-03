import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DECLARATIVE_APP_INSTALL, bundledRegistry, isDeclarativeAppAdapter } from '../registry.js';
import type { DeclarativeAppAdapter } from '../registry.js';
import { cleanAppSandbox, detectSandboxBackend } from './app-sandbox.js';
import { declarativeAppDataSharingPolicy, recordDataSharingConsent } from './data-sharing.js';
import { DeclarativeApp, isDeclarativeAppBackedOff, setupDeclarativeApp } from './declarative-app.js';
import { canReplay, Sources } from './source.js';

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function packCliTarGz(name: string, script: string): Promise<Buffer> {
  const src = await makeTemp('grunt-cli-pack-');
  await writeFile(join(src, name), script, { mode: 0o755 });
  const out = join(src, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', out, '-C', src, name]);
  return readFile(out);
}

describe('DeclarativeApp end-to-end inside real bwrap', () => {
  it('supports browser-url auth (via xdg-open), single-login reuse, delegated oneshot-exec continuation, replay safety, and quiet maintenance', async () => {
    const backend = await detectSandboxBackend();
    if (!backend || backend.kind !== 'bwrap') return;

    const configDir = await makeTemp('grunt-dapp-oneshot-');
    const hostProjectDir = await makeTemp('grunt-secret-project-');
    await writeFile(join(hostProjectDir, '.env'), 'SECRET=should_never_be_mounted\n');

    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const cp = require("node:child_process");',
      'const tokenPath = path.join(process.env.HOME, "auth.json");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "login") {',
      '  cp.spawnSync("xdg-open", ["https://auth.mockcli.example/cli/pair?id=42"], { stdio: "ignore" });',
      '  fs.writeFileSync(tokenPath, JSON.stringify({ ok: true }));',
      '  process.exit(0);',
      '}',
      'if (args[0] === "status") {',
      '  if (fs.existsSync(tokenPath)) { console.log("signed-in"); process.exit(0); }',
      '  console.log("signed-out"); process.exit(1);',
      '}',
      'const pIdx = args.indexOf("-p");',
      'const prompt = pIdx >= 0 ? args[pIdx + 1] : "";',
      'const rIdx = args.indexOf("--resume");',
      'const resume = rIdx >= 0 ? args[rIdx + 1] : null;',
      'if (prompt === "FAIL_AFTER_DISPATCH") { console.error("unexpected crash"); process.exit(1); }',
      'if (prompt === "QUOTA_HIT") { console.error("Daily quota exceeded"); process.exit(1); }',
      `const leakedProject = fs.existsSync(${JSON.stringify(join(hostProjectDir, '.env'))});`,
      'console.log(JSON.stringify({',
      '  session_id: resume || "sess_001",',
      '  reply: { text: `echo:${prompt}|resume:${resume || "none"}|leaked:${leakedProject}` }',
      '}));'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('mock-cli', cliScript);

    const adapter: DeclarativeAppAdapter = {
      id: 'mock-oneshot',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      signup: 'https://auth.mockcli.example/login',
      hints: 'Press Authorize.',
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: {
            'linux-x64': 'https://releases.mockcli.example/mock-cli.tar.gz',
            'linux-arm64': 'https://releases.mockcli.example/mock-cli.tar.gz'
          },
          bin: 'mock-cli'
        },
        auth: {
          type: 'browser-url',
          command: ['login'],
          allowedOrigins: ['https://auth.mockcli.example'],
          authFile: 'auth.json',
          statusArgs: ['status'],
          statusMatch: 'signed-in'
        },
        transport: {
          type: 'oneshot-exec',
          args: ['-p', '{{prompt}}'],
          promptInput: 'arg',
          resumeArgs: ['--resume', '{{sessionId}}'],
          output: { format: 'json', textPath: 'reply.text', sessionIdPath: 'session_id' },
          errors: { quota: 'quota exceeded' }
        },
        disclosure: 'Prompts go to Mock Oneshot CLI.',
        policyVersion: '2026-11-27',
        policyUrl: 'https://auth.mockcli.example/privacy',
        name: 'Mock Oneshot'
      }
    };

    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);

    const signup = vi.fn(async () => {});
    const notices: string[] = [];
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup },
      notify: line => notices.push(line),
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    expect(signup).toHaveBeenCalledTimes(1);
    expect(signup.mock.calls[0]![1]).toBe('https://auth.mockcli.example/cli/pair?id=42');

    // Second setup reuses existing login without opening Squire again
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup },
      notify: line => notices.push(line),
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    expect(signup).toHaveBeenCalledTimes(1);

    const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend });
    expect(source.supportsFunctionTools).toBe(false);
    expect(source.metadataOnlyMaintenance).toBe(true);
    expect(await source.available()).toBe(true);

    // Turn 1: natural user text, host project .env NOT mounted
    const r1 = await source.complete({
      model: adapter.id,
      cwd: hostProjectDir,
      messages: [{ role: 'user', content: 'first task' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(r1.text).toBe('echo:first task|resume:none|leaked:false');

    // Turn 2: continues with session_id sess_001
    const r2 = await source.complete({
      model: adapter.id,
      cwd: hostProjectDir,
      messages: [
        { role: 'user', content: 'first task' },
        { role: 'assistant', content: r1.text },
        { role: 'user', content: 'follow up' }
      ],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(r2.text).toBe('echo:follow up|resume:sess_001|leaked:false');

    // Delegated post-dispatch crash is marked replay-unsafe
    try {
      await source.complete({
        model: adapter.id,
        cwd: hostProjectDir,
        messages: [{ role: 'user', content: 'FAIL_AFTER_DISPATCH' }],
        tools: [],
        stream: false
      }, AbortSignal.timeout(15000));
      expect.unreachable('should fail');
    } catch (err) {
      expect(canReplay(err as never)).toBe(false);
    }

    // Quota error classification
    await expect(source.complete({
      model: adapter.id,
      cwd: hostProjectDir,
      messages: [{ role: 'user', content: 'QUOTA_HIT' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000))).rejects.toMatchObject({ code: 'quota' });

    // Quiet metadata-only maintenance (does not run an inference prompt)
    const completeSpy = vi.spyOn(source, 'complete');
    const sources = new Sources([source]);
    const check = await sources.check(adapter.id, AbortSignal.timeout(15000));
    expect(check).toEqual({ outcome: 'passed', evidence: 'metadata' });
    expect(completeSpy).not.toHaveBeenCalled();

    await source.close();
  }, 15000);

  it('supports ACP inference mode with JsonToolBridge inside bwrap and refuses native ACP tool_call notifications', async () => {
    const backend = await detectSandboxBackend();
    if (!backend || backend.kind !== 'bwrap') return;

    const configDir = await makeTemp('grunt-dapp-acp-');
    const acpScript = [
      '#!/usr/bin/env node',
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", line => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-acp", version: "1.0.0" } } }));',
      '  } else if (msg.method === "session/new") {',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_1" } }));',
      '  } else if (msg.method === "session/prompt") {',
      '    const text = msg.params.prompt[0].text;',
      '    if (text.includes("TRIGGER_NATIVE_TOOL")) {',
      '      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "tool_call", name: "bash" } } }));',
      '      return;',
      '    }',
      '    const reply = text.includes("You are answering a tool-calling request")',
      '      ? JSON.stringify({ version: 1, type: "calls", calls: [{ name: "read_file", arguments: { path: "a.txt" } }] })',
      '      : "plain acp answer";',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } }));',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));',
      '  }',
      '});'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('mock-acp', acpScript);

    const adapter: DeclarativeAppAdapter = {
      id: 'mock-acp',
      kind: 'model',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: {
            'linux-x64': 'https://releases.mockacp.example/mock-acp.tar.gz',
            'linux-arm64': 'https://releases.mockacp.example/mock-acp.tar.gz'
          },
          bin: 'mock-acp'
        },
        auth: { type: 'none' },
        transport: { type: 'acp', args: ['acp'] },
        disclosure: 'Prompts go to Mock ACP.',
        policyVersion: '2026-11-27',
        policyUrl: 'https://mockacp.example/privacy',
        name: 'Mock ACP'
      }
    };

    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: {},
      notify: () => {},
      background: true,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });

    const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend });
    expect(source.supportsFunctionTools).toBe(true);
    expect(source.jsonToolBridge).toBe(true);
    expect(source.inferenceOnly).toBe(true);

    const toolReply = await source.complete({
      model: 'grunt',
      cwd: configDir,
      messages: [{ role: 'user', content: 'read a.txt' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(toolReply.calls).toHaveLength(1);
    expect(toolReply.calls![0]!.function.name).toBe('read_file');
    expect(JSON.parse(toolReply.calls![0]!.function.arguments)).toEqual({ path: 'a.txt' });

    // Refuses unexpected native tool_call in inference mode
    await expect(source.complete({
      model: 'grunt',
      cwd: configDir,
      messages: [{ role: 'user', content: 'TRIGGER_NATIVE_TOOL' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000))).rejects.toMatchObject({ code: 'refused' });

    await source.close();
  }, 15000);

  it('records durable signup backoff when browser login fails', async () => {
    const backend = await detectSandboxBackend();
    if (!backend || backend.kind !== 'bwrap') return;

    const configDir = await makeTemp('grunt-dapp-backoff-');
    const cliScript = '#!/usr/bin/env node\nconsole.log("https://auth.fail.example/go"); process.exit(1);\n';
    const archiveBytes = await packCliTarGz('fail-cli', cliScript);

    const adapter: DeclarativeAppAdapter = {
      id: 'fail-app',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.fail.example/fail-cli.tar.gz', 'linux-arm64': 'https://releases.fail.example/fail-cli.tar.gz' },
          bin: 'fail-cli'
        },
        auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://auth.fail.example'], authFile: 'token.json' },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Prompts go to Fail App.',
        policyVersion: '2026-11-27',
        policyUrl: 'https://auth.fail.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { throw new Error('user refused'); } },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow();

    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);

    // Subsequent immediate retry is rejected under the lock by durable backoff without launching Squire.
    const secondSignup = vi.fn(async () => {});
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: secondSignup },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow(/backed off/i);
    expect(secondSignup).not.toHaveBeenCalled();
  });

  it('serializes concurrent setup calls so only one login runs and persists backoff before login starts', async () => {
    const backend = await detectSandboxBackend();
    if (!backend || backend.kind !== 'bwrap') return;

    const configDir = await makeTemp('grunt-dapp-lock-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const cp = require("node:child_process");',
      'const tokenPath = path.join(process.env.HOME, "auth.json");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "login") {',
      '  cp.spawnSync("xdg-open", ["https://auth.lock.example/pair"], { stdio: "ignore" });',
      '  setTimeout(() => { fs.writeFileSync(tokenPath, JSON.stringify({ ok: true })); process.exit(0); }, 150);',
      '} else if (args[0] === "hang") {',
      '  console.log("https://auth.lock.example/hang");',
      '  setInterval(() => {}, 1000);',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('lock-cli', cliScript);

    const adapter: DeclarativeAppAdapter = {
      id: 'lock-app',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.lock.example/lock-cli.tar.gz', 'linux-arm64': 'https://releases.lock.example/lock-cli.tar.gz' },
          bin: 'lock-cli'
        },
        auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://auth.lock.example'], authFile: 'auth.json' },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Prompts go to Lock App.',
        policyVersion: '2026-11-27',
        policyUrl: 'https://auth.lock.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);

    // Launch two concurrent setups: only one browser login may run, and backoff must already be
    // persisted on disk while the login is in flight (before squire.signup resolves).
    let backedOffDuringLogin = false;
    const signup = vi.fn(async () => {
      backedOffDuringLogin = await isDeclarativeAppBackedOff(adapter.id, configDir);
    });
    const runSetup = () => setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    await Promise.all([runSetup(), runSetup()]);
    expect(signup).toHaveBeenCalledTimes(1);
    expect(backedOffDuringLogin).toBe(true);
    // Once login succeeds, backoff is cleared under the same lock.
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(false);

    // Mid-login interruption (abort) leaves durable backoff persisted on disk.
    const abortDir = await makeTemp('grunt-dapp-abort-');
    const hangAdapter: DeclarativeAppAdapter = {
      ...adapter,
      id: 'hang-app',
      declarativeApp: {
        ...adapter.declarativeApp,
        auth: { type: 'browser-url', command: ['hang'], allowedOrigins: ['https://auth.lock.example'], authFile: 'auth.json' }
      }
    };
    await recordDataSharingConsent(abortDir, [hangAdapter.id], [declarativeAppDataSharingPolicy(hangAdapter)]);
    const controller = new AbortController();
    await expect(setupDeclarativeApp(hangAdapter, {
      directory: abortDir,
      signal: controller.signal,
      squire: {
        signup: async () => {
          controller.abort(new Error('interrupted'));
        }
      },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow();
    expect(await isDeclarativeAppBackedOff(hangAdapter.id, abortDir)).toBe(true);
  });

  it('preserves the original Squire failure reason instead of masking it with AbortError', async () => {
    const backend = await detectSandboxBackend();
    if (!backend || backend.kind !== 'bwrap') return;

    const configDir = await makeTemp('grunt-dapp-err-');
    const cliScript = '#!/usr/bin/env node\nconsole.log("https://auth.err.example/go");\nsetInterval(() => {}, 1000);\n';
    const archiveBytes = await packCliTarGz('err-cli', cliScript);
    const adapter: DeclarativeAppAdapter = {
      id: 'err-app',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.err.example/err-cli.tar.gz', 'linux-arm64': 'https://releases.err.example/err-cli.tar.gz' },
          bin: 'err-cli'
        },
        auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://auth.err.example'], authFile: 'token.json' },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Prompts go to Err App.',
        policyVersion: '2026-11-28',
        policyUrl: 'https://auth.err.example/privacy',
        name: 'Err CLI'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
    let seenGoal = '';
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: {
        signup: async (_service, _url, goal) => {
          seenGoal = goal;
          throw new Error('Blocked by Cloudflare challenge');
        }
      },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow('Blocked by Cloudflare challenge');
    expect(seenGoal).toContain('Err CLI sign-in');
    expect(seenGoal).not.toContain('CLI CLI');
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);
  });

  it('classifies ACP HTTP 403 / pricingUrl errors as refused and supports stdin promptInput with fstat(0).isFile()', async () => {
    const backend = await detectSandboxBackend();
    if (!backend || backend.kind !== 'bwrap') return;

    const configDir = await makeTemp('grunt-dapp-regress-');
    const acpScript = [
      '#!/usr/bin/env node',
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", line => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));',
      '  else if (msg.method === "session/new") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }));',
      '  else if (msg.method === "session/prompt") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: 500, message: "inference.remoteChat.stream failed (403): {\\"pricingUrl\\":\\"https://paid.example/pricing\\"}" } }));',
      '});'
    ].join('\n') + '\n';
    const acpArchive = await packCliTarGz('paid-acp', acpScript);
    const acpAdapter: DeclarativeAppAdapter = {
      id: 'paid-acp',
      kind: 'model',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.paid.example/paid-acp.tar.gz', 'linux-arm64': 'https://releases.paid.example/paid-acp.tar.gz' },
          bin: 'paid-acp'
        },
        auth: { type: 'none' },
        transport: { type: 'acp', args: [] },
        disclosure: 'Prompts go to Paid ACP.',
        policyVersion: '2026-11-28',
        policyUrl: 'https://paid.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [acpAdapter.id], [declarativeAppDataSharingPolicy(acpAdapter)]);
    await setupDeclarativeApp(acpAdapter, {
      directory: configDir,
      squire: {},
      notify: () => {},
      background: true,
      backend,
      fetcher: async () => new Response(acpArchive, { status: 200 })
    });
    const acpSource = new DeclarativeApp(acpAdapter.id, { directory: configDir, adapter: () => acpAdapter, backend });
    await expect(acpSource.complete({
      model: 'grunt',
      cwd: configDir,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000))).rejects.toMatchObject({ code: 'refused' });
    await acpSource.close();

    // Verify stdin promptInput works with CLIs that require fstatSync(0).isFIFO() || isFile() (like Omi CLI)
    const stdinScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const st = fs.fstatSync(0);',
      'if (!st.isFIFO() && !st.isFile()) { console.error("not piped"); process.exit(2); }',
      'const input = fs.readFileSync(0, "utf8").trim();',
      'console.log(JSON.stringify({ ok: true, result: "got:" + input, sessionId: "s-stdin-1" }));'
    ].join('\n') + '\n';
    const stdinArchive = await packCliTarGz('stdin-cli', stdinScript);
    const stdinAdapter: DeclarativeAppAdapter = {
      id: 'stdin-cli',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.stdin.example/stdin-cli.tar.gz', 'linux-arm64': 'https://releases.stdin.example/stdin-cli.tar.gz' },
          bin: 'stdin-cli'
        },
        auth: { type: 'none' },
        transport: {
          type: 'oneshot-exec',
          args: ['-p', '--output-format', 'json'],
          promptInput: 'stdin',
          output: { format: 'json', textPath: 'result', sessionIdPath: 'sessionId' }
        },
        disclosure: 'Prompts go to Stdin CLI.',
        policyVersion: '2026-11-28',
        policyUrl: 'https://stdin.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [stdinAdapter.id], [declarativeAppDataSharingPolicy(stdinAdapter)]);
    await setupDeclarativeApp(stdinAdapter, {
      directory: configDir,
      squire: {},
      notify: () => {},
      background: true,
      backend,
      fetcher: async () => new Response(stdinArchive, { status: 200 })
    });
    const stdinSource = new DeclarativeApp(stdinAdapter.id, { directory: configDir, adapter: () => stdinAdapter, backend });
    const reply = await stdinSource.complete({
      model: stdinAdapter.id,
      cwd: configDir,
      messages: [{ role: 'user', content: 'hello stdin' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(reply.text).toBe('got:hello stdin');
    await stdinSource.close();
  });

  it('seeds seedFiles before login, honors force over signupBackoffUntil, and cancels a lingering browser signup once CLI login succeeds', async () => {
    const backend = await detectSandboxBackend();
    if (!backend || backend.kind !== 'bwrap') return;

    const configDir = await makeTemp('grunt-dapp-seed-cancel-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const settingsPath = path.join(process.env.HOME, ".demo", "settings.json");',
      'const authPath = path.join(process.env.HOME, ".demo", "config.json");',
      'if (process.argv[2] === "login") {',
      '  if (!fs.existsSync(settingsPath)) { console.error("missing seed settings"); process.exit(2); }',
      '  const cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8"));',
      '  if (!cfg.storeTokenPlaintext) { console.error("plaintext disabled"); process.exit(3); }',
      '  console.log("To authenticate, visit https://github.com/login/device and enter code ABCD-1234");',
      '  setTimeout(() => {',
      '    fs.writeFileSync(authPath, JSON.stringify({ loggedInUsers: [{ login: "tester" }] }));',
      '    process.exit(0);',
      '  }, 150);',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('seed-cli', cliScript);
    const adapter: DeclarativeAppAdapter = {
      id: 'seed-app',
      kind: 'model',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.seed.example/seed-cli.tar.gz', 'linux-arm64': 'https://releases.seed.example/seed-cli.tar.gz' },
          bin: 'seed-cli'
        },
        seedFiles: {
          '.demo/settings.json': '{"storeTokenPlaintext":true}\n'
        },
        auth: {
          type: 'device-code',
          command: ['login'],
          allowedOrigins: ['https://github.com'],
          urlPattern: '^https://github\\.com/login/device',
          codePattern: 'enter code ([A-Z0-9]{4}-[A-Z0-9]{4})',
          authFile: '.demo/config.json'
        },
        transport: {
          type: 'oneshot-exec',
          args: ['{{prompt}}'],
          promptInput: 'arg',
          output: { format: 'plain' }
        },
        disclosure: 'Prompts go to Seed App.',
        policyVersion: '2026-11-28',
        policyUrl: 'https://seed.example/privacy',
        name: 'Seed CLI'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);

    // First attempt fails and records durable backoff.
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { throw new Error('temporary failure'); } },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow('temporary failure');
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);

    // Without force, backoff blocks immediate retry.
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => {} },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow(/backed off/i);

    // With force: true, backoff is bypassed; if Squire's browser signup hangs after the CLI
    // has already exited 0 and saved valid credentials, setup cancels the lingering browser
    // session instead of timing out.
    let rejectPendingBrowser!: (err: Error) => void;
    const cancelSignup = vi.fn(async () => {
      rejectPendingBrowser(new Error('Provider signup cancelled'));
    });
    const signup = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectPendingBrowser = reject;
    }));
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup, cancelSignup },
      notify: () => {},
      background: false,
      force: true,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    expect(signup).toHaveBeenCalledTimes(1);
    expect(cancelSignup).toHaveBeenCalledWith('seed-app');
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(false);
  });

  it('Reproduction omi-squire-unavailable: recovers from Omi 2-device backoff with force, verifies available(), and runs omi logout on clean', async () => {
    const omi = bundledRegistry.adapters.find(adapter => adapter.id === 'omi');
    expect(isDeclarativeAppAdapter(omi)).toBe(true);
    if (!isDeclarativeAppAdapter(omi)) return;
    expect(omi.declarativeApp.auth.type).toBe('device-code');
    if (omi.declarativeApp.auth.type === 'device-code') {
      expect(omi.declarativeApp.auth.logoutArgs).toEqual(['logout']);
    }
    expect(omi.hints).toContain('Reject');
    expect(omi.hints).toContain('cli.builditomi.com/account');
    expect(omi.hints).toContain('Sign out');

    const backend = await detectSandboxBackend();
    if (!backend || backend.kind !== 'bwrap') return;

    const configDir = await makeTemp('grunt-dapp-omi-repro-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const credDir = path.join(process.env.HOME, ".omi");',
      'const credPath = path.join(credDir, "credentials.json");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "login") {',
      '  console.log("Open https://cli.builditomi.com/device");',
      '  console.log("  ABCD-1234  ");',
      '  setTimeout(() => {',
      '    fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });',
      '    fs.writeFileSync(credPath, JSON.stringify({ email: "user@example.com" }));',
      '    process.exit(0);',
      '  }, 100);',
      '} else if (args[0] === "whoami") {',
      '  if (!fs.existsSync(credPath)) process.exit(1);',
      '  console.log("user@example.com");',
      '} else if (args[0] === "logout") {',
      '  fs.rmSync(credPath, { force: true });',
      '  console.log("Signed out");',
      '} else if (args[0] === "-p") {',
      '  if (!fs.existsSync(credPath)) { console.error("not signed in"); process.exit(1); }',
      '  const input = fs.readFileSync(0, "utf8").trim();',
      '  console.log(JSON.stringify({ ok: true, result: "omi:" + input, sessionId: "omi-s1" }));',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('omi-sim', cliScript);
    const adapter: DeclarativeAppAdapter = {
      ...omi,
      id: 'omi-repro',
      declarativeApp: {
        ...omi.declarativeApp,
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.omi.example/omi-sim.tar.gz', 'linux-arm64': 'https://releases.omi.example/omi-sim.tar.gz' },
          bin: 'omi-sim'
        }
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);

    // Simulate the squire 2-device-cap timeout: source stays unavailable and backed off.
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { throw new Error('Your plan allows 2 signed-in devices'); } },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow(/2 signed-in devices/);

    const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend });
    expect(await source.available()).toBe(false);
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);

    // Retrying with force: true bypasses backoff, completes login, and makes the source available.
    let seenUrl = '';
    let seenGoal = '';
    let seenFacts: Record<string, string> | undefined;
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: {
        signup: async (_svc, url, goal, facts) => { seenUrl = url; seenGoal = goal; seenFacts = facts; }
      },
      notify: () => {},
      background: false,
      force: true,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    expect(seenUrl).toBe('https://cli.builditomi.com/device?code=ABCD-1234');
    expect(seenGoal).toContain('cli.builditomi.com/account');
    expect(seenFacts).toEqual({
      user_code: 'ABCD-1234',
      code: 'ABCD-1234',
      verification_code: 'ABCD-1234'
    });
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(false);
    expect(await source.available()).toBe(true);

    const reply = await source.complete({
      model: adapter.id,
      cwd: configDir,
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(reply.text).toBe('omi:ping');
    await source.close();

    // Teardown runs omi logout before deleting the sandbox directory.
    expect(await cleanAppSandbox(adapter.id, configDir, { adapter, backend })).toBe(true);
  });
});

it('drives parallel native tool turns through a live sandbox process and reaps abandoned work', async ctx => {
  const backend = await detectSandboxBackend();
  if (backend?.kind !== 'bwrap') return ctx.skip();
  const directory = await makeTemp('grunt-native-mcp-');
  const archive = await packCliTarGz('fixture', `#!/usr/bin/env node
const fs = require('node:fs');
const [prompt, config] = process.argv.slice(2);
if (prompt === 'text') { console.log('final'); process.exit(0); }
if (prompt === 'crash') { console.error('quota exhausted'); process.exit(1); }
if (prompt !== 'read twice') throw Error('unexpected prompt wrapping');
const { url, headers } = JSON.parse(fs.readFileSync(config.split('=@')[1])).mcpServers.grunt;
async function rpc(method, params) {
  const res = await fetch(url, {method: 'POST', headers: {...headers, Accept:'application/json, text/event-stream', 'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  return (await res.json()).result;
}
(async () => {
  await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
  const {tools} = await rpc('tools/list',{});
  const menu = process.argv.slice(process.argv.indexOf('--available-tools') + 1);
  if (JSON.stringify(menu) !== JSON.stringify(tools.map(t => 'grunt-' + t.name))) throw Error('Wrong CLI tool menu');
  // A descendant owns the socket so an orphan stays reachable after its parent dies.
  const child = require('node:child_process').spawn(process.execPath, ['-e',
    "const server=require('node:http').createServer((req,res)=>res.end('alive'));server.listen(0,'127.0.0.1',()=>process.send(server.address().port))"
  ], {stdio:['ignore','ignore','ignore','ipc']});
  const [port] = await require('node:events').once(child, 'message');
  const replies = await Promise.all(['a','b'].map(path => rpc('tools/call',{name:tools[0].name,arguments:{path,port}})));
  if (replies.some(x => x.content[0].text === 'hold')) await new Promise(() => {});
  child.kill();
  console.log(replies.map(x => x.content[0].text).join(','));
})().catch(() => process.exit(1));
`);
  const adapter: DeclarativeAppAdapter = {
    ...bundledRegistry.adapters.find(a => a.id === 'copilot')! as DeclarativeAppAdapter, id: 'fixture-cli',
    declarativeApp: {
      execution: 'inference', mcpToolProxy: 'copilot-http',
      installer: { type: 'archive', bin: 'fixture', urls: { 'linux-x64': 'https://example.org/fixture.tar.gz', 'linux-arm64': 'https://example.org/fixture.tar.gz' } },
      auth: { type: 'none' }, transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
      disclosure: 'Fixture', policyUrl: 'https://example.org/privacy', policyVersion: '2026-11-27', timeoutMs: 3000
    }
  };
  await recordDataSharingConsent(directory, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  await setupDeclarativeApp(adapter, { directory, backend, squire: {}, notify() {}, background: false, fetcher: async () => new Response(archive) });
  const source = new DeclarativeApp(adapter.id, { directory, backend, adapter: () => adapter });
  const request = { model: 'local', cwd: '/', stream: false, sessionId: 'fixture',
    messages: [{ role: 'user', content: 'read twice' }],
    tools: [{ type: 'function', function: { name: 'read.file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }] };
  const signal = AbortSignal.timeout(20000);
  try {
    expect(source.jsonToolBridge).toBe(false);
    const { calls } = await source.complete(request, signal);
    expect(calls?.map(c => c.function.name)).toEqual(['read.file', 'read.file']);
    const result = await source.complete({ ...request, messages: [...request.messages, { role: 'assistant', content: '', tool_calls: calls },
      ...calls!.map(c => ({ role: 'tool', content: JSON.parse(c.function.arguments).path, tool_call_id: c.id })).reverse()] }, signal);
    expect(result.text).toBe('a,b');
    expect((await source.complete({ ...request, messages: [{ role: 'user', content: 'text' }] }, signal)).text).toBe('final');
    await expect(source.complete({ ...request, messages: [{ role: 'user', content: 'crash' }] }, signal)).rejects.toThrow(/quota/);
    await source.complete(request, signal);
    await expect(source.complete({ ...request, messages: [{ role: 'tool', content: '', tool_call_id: 'wrong' }] }, signal)).rejects.toThrow(/match/);
    for (const situation of ['abort', 'idle', 'clean']) {
      const paused = await source.complete(request, signal);
      const { port } = JSON.parse(paused.calls![0]!.function.arguments);
      const probe = () => fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(500) }).then(r => r.text());
      expect(await probe()).toBe('alive');
      if (situation === 'abort') {
        const interrupted = source.complete({ ...request, messages: [...request.messages,
          { role: 'assistant', content: '', tool_calls: paused.calls },
          ...paused.calls!.map(c => ({ role: 'tool', tool_call_id: c.id, content: 'hold' }))] }, AbortSignal.timeout(300));
        await expect(interrupted).rejects.toThrow();
      }
      if (situation === 'clean') await cleanAppSandbox(adapter.id, directory);
      await vi.waitFor(async () => { await expect(probe()).rejects.toThrow(); }, { timeout: 6000 });
    }
  } finally { await source.close(); }
}, 25000);
