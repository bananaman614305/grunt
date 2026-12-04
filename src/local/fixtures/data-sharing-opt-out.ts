// Runs a check with the setup data-sharing opt-out on, then restores the environment.
export async function withDataSharingOptOut<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.GRUNT_SETUP_NO_DATA_SHARING;
  process.env.GRUNT_SETUP_NO_DATA_SHARING = '1';
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.GRUNT_SETUP_NO_DATA_SHARING;
    else process.env.GRUNT_SETUP_NO_DATA_SHARING = previous;
  }
}
