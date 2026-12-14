import { isDeepSeekV41Model } from './free-api.js';
import type { DeclarativeCompatibleApi } from '../registry.js';

export function servedModelCheck(config: DeclarativeCompatibleApi): ((model: unknown) => boolean) | undefined {
  const aliases = config.servedModelAliases;
  if (aliases) return model => typeof model === 'string' && aliases.includes(model.toLowerCase());
  return config.modelAttestation === 'deepseek-v4.1' ? isDeepSeekV41Model : undefined;
}
