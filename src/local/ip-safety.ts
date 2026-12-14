import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

const IPV4_COMPATIBLE_PREFIX = ipaddr.IPv6.parse('::');

export function isPublicResolvedAddress(address: string): boolean {
  const version = isIP(address);
  if (!version) return false;
  try {
    // Normalize IPv6 forms (including ::x.y.z.w, which ipaddr.js misparses as ::ffff:x.y.z.w)
    // and reject the obsolete ::/96 IPv4-compatible prefix that ipaddr.js marks as unicast.
    const canonical = version === 6
      ? new URL(`http://[${address}]/`).hostname.slice(1, -1)
      : address;
    const parsed = ipaddr.process(canonical);
    return parsed.range() === 'unicast'
      && !(parsed instanceof ipaddr.IPv6 && parsed.match(IPV4_COMPATIBLE_PREFIX, 96));
  } catch {
    return false;
  }
}
