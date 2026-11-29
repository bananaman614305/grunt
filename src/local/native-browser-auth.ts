import { bundledRegistry } from '../registry.js';

// Use the shipped login targets even when the routing feed changes.
export function nativeBrowserAuth(id: string) {
  const auth = bundledRegistry.nativeBrowserAuth?.[id];
  if (!auth) throw new Error(`${id} browser pairing is not configured`);
  return auth;
}

export function nativeBrowserUrl(id: string, raw: string): URL | undefined {
  const auth = nativeBrowserAuth(id);
  if (!URL.canParse(raw)) return;
  const url = new URL(raw);
  if (`${url.origin}${url.pathname}` !== auth.url || url.username || url.password || url.hash) return;
  if (auth.query) {
    const { field, only, pattern } = auth.query;
    const value = url.searchParams.get(field);
    if (!value || only && url.searchParams.size !== 1 || pattern && !new RegExp(pattern).test(value)) return;
  }
  return url;
}
