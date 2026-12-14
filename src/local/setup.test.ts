import { afterEach, expect, it, vi } from 'vitest';
import { squireEnvironment } from './setup.js';

afterEach(() => vi.unstubAllEnvs());

it('uses primary Squire home overrides, resolves Squire profile defaults, and ignores unrelated environment overrides', () => {
  vi.stubEnv('OTHER_SQUIRE_HOME', '/other-squire');
  vi.stubEnv('GRUNT_SQUIRE_HOME', '/grunt-squire');
  vi.stubEnv('GRUNT_SQUIRE_XDG_CONFIG_HOME', '/grunt-config');
  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', '   ');
  vi.stubEnv('TRUSTY_SQUIRE_ACCOUNT_ID', 'acc_personal');
  vi.stubEnv('TRUSTY_SQUIRE_PROFILE_DIR', '/personal-profile');
  const defaultEnv = squireEnvironment();
  expect(defaultEnv).toMatchObject({
    HOME: '/grunt-squire',
    XDG_CONFIG_HOME: '/grunt-config',
    TRUSTY_SQUIRE_AGENT_IDENTITY: 'grunt setup',
    TRUSTY_SQUIRE_PROFILE: 'grunt'
  });
  expect(defaultEnv.TRUSTY_SQUIRE_ACCOUNT_ID).toBeUndefined();
  expect(defaultEnv.TRUSTY_SQUIRE_PROFILE_DIR).toBeUndefined();

  vi.stubEnv('GRUNT_SQUIRE_HOME', undefined);
  vi.stubEnv('GRUNT_SQUIRE_XDG_CONFIG_HOME', undefined);
  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', 'testing');
  expect(squireEnvironment().HOME).not.toBe('/other-squire');
  expect(squireEnvironment().TRUSTY_SQUIRE_PROFILE).toBe('testing');
  expect(squireEnvironment().TRUSTY_SQUIRE_ACCOUNT_ID).toBeUndefined();

  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', 'default');
  expect(squireEnvironment().TRUSTY_SQUIRE_PROFILE).toBe('default');
  expect(squireEnvironment().TRUSTY_SQUIRE_ACCOUNT_ID).toBe('acc_personal');
});
