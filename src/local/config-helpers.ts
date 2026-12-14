export type ConfigChange = { changed: boolean; backup?: string | undefined };

export function objectOrEmpty(value: unknown, what: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${what}`);
  return value as Record<string, unknown>;
}

export function combine(...changes: ConfigChange[]): ConfigChange {
  const written = changes.filter(change => change.changed);
  return written.length ? { changed: true, backup: written.find(change => change.backup)?.backup } : { changed: false };
}
