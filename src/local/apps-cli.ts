import { configRoot } from '../brand.js';
import { ID_PATTERN, isDeclarativeAppAdapter } from '../registry.js';
import { cleanAppSandbox, listInstalledApps } from './app-sandbox.js';
import { readEffectiveRegistry } from './registry.js';

export async function appsCommand(args: string[], directory = configRoot()): Promise<void> {
  const sub = args[0] ?? 'list';
  if (sub === 'list') {
    const installed = await listInstalledApps(directory);
    if (!installed.length) {
      console.log('No sandboxed declarative apps installed.');
      return;
    }
    for (const app of installed) {
      console.log(`${app.id}${app.state ? ` (installed ${app.state.installedAt})` : ' (partial)'}`);
    }
    return;
  }
  if (sub === 'clean') {
    const registry = readEffectiveRegistry(directory);
    const adapterFor = (id: string) => {
      const candidate = registry.adapters.find(adapter => adapter.id === id);
      return isDeclarativeAppAdapter(candidate) ? candidate : undefined;
    };
    const target = args[1];
    if (!target || target === '--all') {
      const installed = await listInstalledApps(directory);
      if (!installed.length) { console.log('No sandboxed declarative apps to remove.'); return; }
      for (const app of installed) {
        const adapter = adapterFor(app.id);
        await cleanAppSandbox(app.id, directory, adapter ? { adapter } : undefined);
      }
      console.log(`Removed ${installed.length} sandboxed app(s): ${installed.map(a => a.id).join(', ')}`);
      return;
    }
    if (!ID_PATTERN.test(target)) throw new Error(`Invalid app id: ${target}. Run: usegrunt apps list`);
    const adapter = adapterFor(target);
    const removed = await cleanAppSandbox(target, directory, adapter ? { adapter } : undefined);
    console.log(removed ? `Removed sandboxed app ${target}.` : `Sandboxed app ${target} is not installed.`);
    return;
  }
  throw new Error('Usage: usegrunt apps <list | clean [<id> | --all]>');
}
