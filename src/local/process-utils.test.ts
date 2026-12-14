import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { runProcessGroup } from './process-utils.js';

const execFileAsync = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

it('captures stdout, stdin, and trailing stderr within configured byte bounds', async () => {
  const result = await runProcessGroup(
    process.execPath,
    ['-e', 'process.stdin.on("data", d => process.stdout.write(d)); process.stderr.write("0123456789abcdef");'],
    { input: 'hello group', maxStderrBytes: 6 }
  );
  expect(result).toMatchObject({
    code: 0,
    stdout: 'hello group',
    stderr: 'abcdef',
    oversized: false,
    timedOut: false,
    aborted: false
  });
});

it('flags oversized stdout and terminates the process group promptly', async () => {
  const result = await runProcessGroup(
    process.execPath,
    ['-e', 'process.stdout.write("x".repeat(4096)); setTimeout(() => {}, 10000);'],
    { maxStdoutBytes: 512, killGraceMs: 100 }
  );
  expect(result.oversized).toBe(true);
  expect(result.stdout).toBe('');
});

it('escalates from SIGTERM to SIGKILL and reaps stubborn child processes in the detached group', async () => {
  const controller = new AbortController();
  const chunks: string[] = [];
  let childPid = 0;
  const running = runProcessGroup(
    process.execPath,
    [
      '-e',
      [
        'const { spawn } = require("node:child_process");',
        'process.on("SIGTERM", () => {});',
        'const sub = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        'process.stdout.write(String(sub.pid) + "\\n");',
        'setInterval(() => {}, 1000);'
      ].join(' ')
    ],
    {
      signal: controller.signal,
      killGraceMs: 150,
      onStdout: chunk => {
        chunks.push(chunk.toString('utf8'));
        const parsed = Number(chunks.join('').trim());
        if (Number.isSafeInteger(parsed) && parsed > 0 && !childPid) {
          childPid = parsed;
          controller.abort();
        }
      }
    }
  );
  const result = await running;
  expect(result.aborted).toBe(true);
  expect(childPid).toBeGreaterThan(0);
  expect(() => process.kill(childPid, 0)).toThrow();
});

it('keeps the escalation timer referenced in a standalone caller after the group leader handles SIGTERM', async () => {
  const moduleUrl = new URL('./process-utils.ts', import.meta.url).href;
  const tsxLoader = pathToFileURL(requireFromHere.resolve('tsx')).href;
  const standaloneScript = [
    `import { runProcessGroup } from ${JSON.stringify(moduleUrl)};`,
    'const controller = new AbortController();',
    'let subPid = 0;',
    'let buf = "";',
    'const leader = [',
    '  "const { spawn } = require(\\"node:child_process\\");",',
    '  "const sub = spawn(process.execPath, [\\"-e\\", \\"process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);\\"], { stdio: \\"ignore\\" });",',
    '  "process.on(\\"SIGTERM\\", () => process.exit(0));",',
    '  "process.stdout.write(String(sub.pid) + \\"\\\\n\\");",',
    '  "setInterval(() => {}, 1000);"',
    '].join(" ");',
    'const res = await runProcessGroup(process.execPath, ["-e", leader], {',
    '  signal: controller.signal,',
    '  killGraceMs: 150,',
    '  onStdout: chunk => {',
    '    buf += chunk.toString("utf8");',
    '    const parsed = Number(buf.trim());',
    '    if (Number.isSafeInteger(parsed) && parsed > 0 && !subPid) {',
    '      subPid = parsed;',
    '      controller.abort();',
    '    }',
    '  }',
    '});',
    'process.stdout.write(JSON.stringify({ settled: true, subPid, aborted: res.aborted }) + "\\n");'
  ].join('\n');

  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', tsxLoader, '--input-type=module', '-e', standaloneScript],
    { encoding: 'utf8', timeout: 10_000 }
  );
  const parsed = JSON.parse(stdout.trim()) as { settled: boolean; subPid: number; aborted: boolean };
  expect(parsed).toMatchObject({ settled: true, aborted: true });
  expect(parsed.subPid).toBeGreaterThan(0);
  expect(() => process.kill(parsed.subPid, 0)).toThrow();
});

it('defaults maxStdoutBytes from maxOutputBytes and supports ignoreStdout/ignoreStderr', async () => {
  const nineMiB = 9 * 1024 * 1024;
  const large = await runProcessGroup(
    process.execPath,
    ['-e', `process.stdout.write(Buffer.alloc(${nineMiB}, 97));`],
    { maxOutputBytes: 12 * 1024 * 1024 }
  );
  expect(large.code).toBe(0);
  expect(large.oversized).toBe(false);
  expect(large.stdout.length).toBe(nineMiB);

  const ignored = await runProcessGroup(
    process.execPath,
    ['-e', 'process.stdout.write("hidden-out"); process.stderr.write("hidden-err");'],
    { ignoreStdout: true, ignoreStderr: true }
  );
  expect(ignored).toMatchObject({
    code: 0,
    stdout: '',
    stderr: '',
    oversized: false,
    timedOut: false,
    aborted: false
  });
});

it('reaps background group members before resolving when the leader exits normally', async () => {
  const result = await runProcessGroup(
    process.execPath,
    [
      '-e',
      [
        'const { spawn } = require("node:child_process");',
        'const sub = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        'process.stdout.write(String(sub.pid));',
        'process.exit(0);'
      ].join(' ')
    ]
  );
  const orphanPid = Number(result.stdout.trim());
  expect(orphanPid).toBeGreaterThan(0);
  expect(() => process.kill(orphanPid, 0)).toThrow();
});
