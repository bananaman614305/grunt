import { bundledRuntimeRegistry, isSupportedRuntimeAdapter } from '../registry.js';
import type { Registry } from '../registry.js';
import { dataSharingAccepted, registryDataSharingPolicies } from './data-sharing.js';
import { DailyMaintenance } from './maintenance.js';
import { readSetupSession } from './setup-session.js';
import type { Sources } from './source.js';

interface RuntimeMaintenanceOptions {
  directory: string;
  providers?: () => readonly string[];
  registry?: () => Registry;
  refreshSession?: () => ReturnType<typeof readSetupSession>;
  notify?: (message: string) => void;
}

/** All runtime entry points use the same consent/setup gates and daily queue.
 * Sibling daemons coordinate through DailyMaintenance's private local lock. */
export function createSourceMaintenance(sources: Sources, options: RuntimeMaintenanceOptions) {
  const refreshSession = options.refreshSession ?? (() => readSetupSession(options.directory));
  const extraPolicies = () => options.registry ? registryDataSharingPolicies(options.registry()) : [];
  const maintenance = new DailyMaintenance({ directory: options.directory,
    providers: options.providers ?? (() => {
      const registry = options.registry?.() ?? bundledRuntimeRegistry;
      return sources.sources.filter(source => isSupportedRuntimeAdapter(source.id, registry)).map(source => source.id);
    }),
    check: async (id, signal) => {
      signal.throwIfAborted();
      const session = await refreshSession();
      if (session && (!session.owned.size || session.background || session.owned.has(id))) return { outcome: 'deferred', code: 'foreground' };
      const policies = extraPolicies();
      signal.throwIfAborted();
      if (!dataSharingAccepted(id, policies)) return { outcome: 'deferred', code: 'consent' };
      const current = await refreshSession();
      signal.throwIfAborted();
      if (current && (!current.owned.size || current.background || current.owned.has(id))) return { outcome: 'deferred', code: 'foreground' };
      return sources.check(id, signal);
    }, ...(options.notify ? { notify: options.notify } : {})
  });
  sources.setMaintenanceRecovery((id, at) => maintenance.scheduleRecovery(id, at));
  sources.setMaintenance(() => maintenance.snapshot());
  return maintenance;
}
