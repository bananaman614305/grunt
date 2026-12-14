export const DAY_PATTERN = /^\d{4}-\d\d-\d\d$/;
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
export const MAX_DATE_MS = 8_640_000_000_000_000;

// JSON object key order is insignificant in tool arguments, schema definitions, and adapter fingerprints.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(item => item === undefined ? 'null' : canonicalJson(item)).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().flatMap(key => obj[key] === undefined ? [] : [JSON.stringify(key) + ':' + canonicalJson(obj[key])]).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

export const httpsUrl = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
};

export function exactDayValid(value: unknown): boolean {
  if (typeof value !== 'string' || !DAY_PATTERN.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}
