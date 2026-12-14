import { expect, it } from 'vitest';
import { isPublicResolvedAddress } from './ip-safety.js';
import { isPublicResolvedAddress as reExportedIsPublic } from './http-transport.js';

it('rejects obsolete ::/96 IPv4-compatible IPv6 addresses alongside private, loopback, and non-IP inputs', () => {
  expect(reExportedIsPublic).toBe(isPublicResolvedAddress);

  for (const publicIp of [
    '93.184.216.34',
    '::ffff:93.184.216.34',
    '2001:4860:4860::8888'
  ]) {
    expect(isPublicResolvedAddress(publicIp), publicIp).toBe(true);
  }

  for (const nonPublicIp of [
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '::1',
    '::',
    '::127.0.0.1',
    '::10.0.0.1',
    '::8.8.8.8',
    '::7f00:1',
    '::a00:1',
    '0:0:0:0:0:0:127.0.0.1',
    '0:0:0:0:0:0:10.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    'fe80::1',
    'fc00::1',
    '2001:db8::1',
    'example.com',
    ''
  ]) {
    expect(isPublicResolvedAddress(nonPublicIp), nonPublicIp).toBe(false);
  }
});
