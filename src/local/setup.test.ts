import { afterEach, expect, it, vi } from 'vitest';
import { squireEnvironment } from './setup.js';

afterEach(() => vi.unstubAllEnvs());

it('uses primary Squire home overrides, resolves Squire profile defaults, and ignores unrelated environment overrides', () => {
  vi.stubEnv('OTHER_SQUIRE_HOME', '/other-squire');
  vi.stubEnv('GRUNT_SQUIRE_HOME', '/grunt-squire');
  vi.stubEnv('GRUNT_SQUIRE_XDG_CONFIG_HOME', '/grunt-config');
  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', '   ');
  expect(squireEnvironment()).toMatchObject({
    HOME: '/grunt-squire',
    XDG_CONFIG_HOME: '/grunt-config',
    TRUSTY_SQUIRE_AGENT_IDENTITY: 'grunt setup',
    TRUSTY_SQUIRE_PROFILE: 'grunt'
  });
  vi.stubEnv('GRUNT_SQUIRE_HOME', undefined);
  vi.stubEnv('GRUNT_SQUIRE_XDG_CONFIG_HOME', undefined);
  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', 'testing');
  expect(squireEnvironment().HOME).not.toBe('/other-squire');
  expect(squireEnvironment().TRUSTY_SQUIRE_PROFILE).toBe('testing');
  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', 'default');
  expect(squireEnvironment().TRUSTY_SQUIRE_PROFILE).toBe('default');
});
