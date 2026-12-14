export const POSTHOG_QUERY_URL = 'https://us.posthog.com/api/projects/440416/query/';

export async function queryPostHog(key, payload) {
  const response = await fetch(POSTHOG_QUERY_URL, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!response.ok) throw new Error(`PostHog query failed (HTTP ${response.status})`);
  return response.json();
}
