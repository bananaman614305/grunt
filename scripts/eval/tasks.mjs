const apm = {
  repository: 'apm',
  commit: '967c5c64219143f288bf07db3b9e5716d85a9bad',
  minutes: 15,
};
const grunt = {
  repository: 'grunt',
  commit: '6b4791353a41eef11a2bb468cec2da8e0ae670ff',
  minutes: 15,
};

export const tasks = [
  {
    ...apm,
    id: 'sync-hud',
    prompt: 'Fix the multiplayer Sync HUD in openbw-mobile. A server checksum comparison sets a verified in-sync or desync badge. Ordinary lockstep turns currently overwrite it. Keep the last comparison visible until another comparison arrives, while turns and checksum reporting continue as before. Keep normal match-start and rematch status behavior.',
  },
  {
    ...apm,
    id: 'rematch-listeners',
    prompt: 'Fix openbw-mobile rematches leaking the discarded UI controller’s DOM listeners. The first match and rematches share the canvas and command buttons, so one Train SCV click can reach two controllers. Detach the discarded controller’s listeners when the replacement takes over. A single click must reach only the active controller, including after repeated rematches.',
  },
  {
    ...grunt,
    id: 'fleet-counts',
    prompt: 'Fix buildSignals in scripts/build-signals.mjs so malformed or non-finite numeric input fields are treated as zero. Keep accepting finite nonnegative numbers and numeric strings from PostHog, keep clamping negative values to zero, and preserve the route filtering, output schema and scoring for valid rows.',
  },
  {
    ...grunt,
    id: 'parallel-abort',
    prompt: 'Fix cancellation in parallelMap in src/local/parallel.ts. If already aborted, reject with the signal’s original reason, even for an empty list. If aborted while jobs are running, stop starting work and reject with the signal reason after the started jobs settle, even if all input items had already started. Preserve ordering and the wait for started jobs on other failures.',
  },
];
