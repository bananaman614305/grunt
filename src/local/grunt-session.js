// Managed by Grunt: loads the typed Pi session runtime for this generation.
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const runtimeBase = './';
function registerRuntime() {
  if (runtimeBase === './') return true;
  try {
    writeFileSync(new URL(runtimeBase + '.readers/.grunt-session-' + process.pid, import.meta.url),
      '// Managed by Grunt: active Pi session', { mode: 0o600, flag: 'wx' });
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}
const registeredRuntime = registerRuntime();

export default function gruntSessionExtension(pi) {
  const nativePiPromise = import('@earendil-works/pi-coding-agent').catch(() => undefined);
  if (!registeredRuntime) {
    const active = new URL('./grunt-session.js', import.meta.url);
    try {
      const script = readFileSync(active, 'utf8');
      if (script.startsWith('// Managed by Grunt:') && !script.includes(`const runtimeBase = '${runtimeBase}';`)) {
        active.searchParams.set('reload', randomUUID());
        return nativePiPromise.then(nativePi => import(active.href).then(module => module.default(pi, nativePi)));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return nativePiPromise.then(nativePi => import(runtimeBase + '__PI_SESSION_MODULE_FILE__').then(module => module.default(pi, nativePi)));
}
