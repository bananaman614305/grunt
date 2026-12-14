import createOpenCodeRuntimePlugin from './opencode-runtime-plugin.mjs';
import type { OpenCodeRuntimeHelpers } from './opencode-runtime-plugin.mjs';

export type {
  OpenCodeErrorDetail,
  OpenCodeErrorFields,
  OpenCodeJsonScannerResult,
  OpenCodePluginConfig,
  OpenCodeResponsePrefix,
  OpenCodeRuntimeHelpers,
  OpenCodeRuntimePluginInstance,
  OpenCodeRuntimePluginOptions,
  OpenCodeWireUsageState
} from './opencode-runtime-plugin.mjs';

const helpersSymbol = Symbol.for('grunt.opencodeRuntimeHelpers');
const helpers = (createOpenCodeRuntimePlugin as unknown as Record<symbol, OpenCodeRuntimeHelpers>)[helpersSymbol]!;

export { createOpenCodeRuntimePlugin };
export const {
  ACP_NATIVE_TOOL_NAMES,
  OPENCODE_RUNTIME_READY_FILE,
  nonNegInt,
  formatAcpUsageLine,
  reportUsage,
  extractWireUsage,
  extractEventTokens,
  createJsonScanner,
  peekPrefix,
  extractJsonErrorFieldsFromObject,
  extractJsonErrorFields,
  isStreamOptionsRejection
} = helpers;
export default createOpenCodeRuntimePlugin;
