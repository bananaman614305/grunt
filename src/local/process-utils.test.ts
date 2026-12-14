import { expect, it } from 'vitest';
import { runProcessGroup } from './process-utils.js';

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
