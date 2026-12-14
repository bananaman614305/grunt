import { expect, it, vi } from 'vitest';
import { listSquireApiKeyCredentials } from './setup-squire.js';

const lookup = { service: 'beatapi', label: 'grunt', host: 'api.beatapi.io' };
const credential = (reference: string, field: unknown) => ({
  service: 'beatapi', label: 'grunt', reference, field_names: [field], allowed_hosts: ['api.beatapi.io']
});

it('accepts only its existing API key field names and rejects non-string fields', async () => {
  const call = vi.fn(async () => ({
    credentials: [
      credential('vault://secret', 'secret'),
      credential('vault://access-token', 'access_token'),
      credential('vault://prefixed', 'BEATAPI_API_KEY'),
      credential('vault://number', 42),
      credential('vault://object', { toLowerCase: () => 'apikey' }),
      credential('vault://api-key', 'api_key'),
      credential('vault://value', 'value')
    ]
  }));
  const found = await listSquireApiKeyCredentials({ call }, lookup);
  expect(found.map(item => item.reference)).toEqual(['vault://api-key', 'vault://value']);
});
