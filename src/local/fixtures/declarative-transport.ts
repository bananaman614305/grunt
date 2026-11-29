import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { vi } from 'vitest';
import { bundledRegistry, isDeclarativeAdapter, resolveRegistryMigrations } from '../../registry.js';
import { declarativeTransport } from '../declarative-api.js';

export function migratedAdapter(id: string) {
  const adapter = resolveRegistryMigrations(bundledRegistry).adapters.find(entry => entry.id === id);
  if (!isDeclarativeAdapter(adapter)) throw new Error(`Missing declarative adapter ${id}`);
  return adapter;
}

// Exercise the production HTTPS path without connecting to a provider.
export function mockDeclarativeFetch(fetcher: typeof fetch) {
  vi.spyOn(declarativeTransport, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
  vi.spyOn(declarativeTransport, 'request').mockImplementation(((options: {
    servername: string; path: string; method: string; headers: Record<string, string>; signal?: AbortSignal;
  }, callback: (response: Readable) => void) => {
    const request = new EventEmitter();
    return Object.assign(request, {
      destroy() {},
      end(body?: Buffer) {
        void fetcher(`https://${options.servername}${options.path}`, {
          method: options.method,
          headers: options.headers,
          redirect: 'error',
          ...(options.signal ? { signal: options.signal } : {}),
          ...(body ? { body: body.toString() } : {})
        }).then(response => {
          const headers: Record<string, string> = {};
          response.headers.forEach((value, key) => { headers[key] = value; });
          const stream = response.body
            ? Readable.from(response.body as unknown as AsyncIterable<Uint8Array>) : Readable.from([]);
          callback(Object.assign(stream, {
            statusCode: response.status,
            headers
          }));
        }).catch(error => { request.emit('error', error); });
      }
    });
  }) as never);
}
