import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gruntEnv } from './brand.js';

// Isolate Vitest runs from the host user's live private-file lock cache.
export default async function setup(): Promise<(() => Promise<void>) | void> {
  if (gruntEnv('PRIVATE_FILE_LOCK_DIR') !== undefined) return;
  const dir = await mkdtemp(join(resolve(tmpdir()), 'grunt-vitest-locks-'));
  try {
    if (process.platform !== 'win32') await chmod(dir, 0o700);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  process.env.GRUNT_PRIVATE_FILE_LOCK_DIR = dir;
  return async () => {
    if (process.env.GRUNT_PRIVATE_FILE_LOCK_DIR === dir) {
      delete process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
    }
    await rm(dir, { recursive: true, force: true });
  };
}
