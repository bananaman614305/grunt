# Standard OpenAI-Compatible Provider Recipe (Registry-Only)

Grunt supports adding a brand-new standard OpenAI-compatible free API provider solely through a registry entry, with zero changes to Grunt's wizard, source factory, local vault tables, installer tables (`PROVIDERS`, `FALLBACK_SPECS`), or migration mappings (`openAiMigrations`, `declarativeMigrations`).

This path is verified end-to-end by [standard-provider-e2e.test.ts](../../src/local/standard-provider-e2e.test.ts).

## When this recipe applies

Use this recipe when the provider:
- Exposes a standard OpenAI-compatible Chat Completions endpoint over public HTTPS (`POST <baseUrl><apiPath>`), returning plain JSON or SSE (`stream: true`).
- Authenticates with a standard `Authorization: Bearer <api_key>` header captured from a public HTTPS signup/key page via Trusty Squire.
- Serves text completions and native OpenAI function tool calls with a qualified model (`effectiveModelScore >= 0` and served context `>= 128000` tokens).
- Proves zero-price access through a live `/v1/models` catalog (`zeroPriceCheck: "models_catalog"`), or—when no catalog pricing endpoint exists—has provider terms and free-tier pricing verified separately before using `zeroPriceCheck: "none"`.

Providers that need custom binary installers, device-code CLIs, non-OpenAI wire protocols, or custom account/billing receipt flows are outside this zero-code recipe (see [adapter-migration.md](adapter-migration.md)).

## Minimal canonical registry entry (catalog-backed)

Add one entry to `adapters` in `registry/adapters.json` (and advance the top-level `published` UTC timestamp). Canonical entries must pass `validateLegacyRegistry` (`catalogPolicyErrors` + `adapterErrors`):
- Do not include legacy `tier`, `weight`, or `modelFamilies` fields (rejected in canonical files; `--publish-v10` synthesizes compatibility fields at publish time).
- Active catalog-backed entries (those that set `declarative.modelsEndpoint`) **must omit `model` and `models`** so Grunt selects the highest-scoring eligible free offer dynamically from the live catalog.
- Active fixed-model entries (those without `declarative.modelsEndpoint`) **must declare `model`** as a literal upstream model ID.

```json
{
  "id": "acme-free",
  "kind": "model",
  "modalities": ["text"],
  "install": "declarative:openai",
  "signup": "https://acme.example/signup",
  "hints": "On /signup press 'Continue with Google'. On /keys press 'Create key', type grunt, press 'Copy API key'.",
  "expires": "2026-12-31",
  "declarative": {
    "baseUrl": "https://api.acme.example",
    "apiPath": "/v1/chat/completions",
    "modelsEndpoint": "/v1/models",
    "zeroPriceCheck": "models_catalog",
    "stream": true,
    "disclosure": "Prompts, code, and tool context pass through Acme Free API and its upstream inference host.",
    "policyVersion": "2026-12-01",
    "policyUrl": "https://acme.example/privacy",
    "name": "Acme Free",
    "minContextLength": 128000,
    "verifyToolSchema": true
  }
}
```

## Exact field requirements

Validated by `adapterErrors`, `declarativeErrors`, and `catalogPolicyErrors` (`validateLegacyRegistry`) in `src/registry.ts`:

### Top-level adapter fields
- **`id`** (required): Lowercase slug matching `^[a-z][a-z0-9-]{0,63}$`, distinct from all existing, retired, and disabled IDs.
- **`kind`** (required): Must be `"model"`.
- **`modalities`** (required): Must be `["text"]` for new `declarative:openai` entries.
- **`install`** (required): Must be `"declarative:openai"`.
- **`model` / `models`**:
  - **Catalog-backed (`declarative.modelsEndpoint` set):** omit both `model` and `models` on active entries (`catalogPolicyErrors` rejects hardcoded model lists on active catalog-backed entries). Grunt dynamically picks the highest-scoring eligible free model from the live catalog.
  - **Fixed-model (`declarative.modelsEndpoint` omitted):** `model` is required and must pass `effectiveModelScore(id, model, modelScores) >= 0`.
- **`signup`** (required): Public `https://` URL without credentials, IP literal, port, or private/local host.
- **`hints`** (required): Non-blank browser signup guidance (at most 2,000 characters, `HINTS_MAX`).
- **`expires`** (required): Hard UTC promotion cutoff day (`YYYY-MM-DD`). Grunt stops both setup and routing immediately at `00:00:00Z` the day after `expires`.
- **`status`** (optional): `"active"`, `"expiring"`, or `"inactive"`. Setting `"inactive"` or `"expiring"`, or moving the ID to top-level `retired`, immediately blocks routing and setup on the next registry sync.

### `declarative` fields
- **`baseUrl`** (required): Public `https://` origin only (no path, port, credentials, query, fragment, IP literal, or private/local host).
- **`apiPath`** (required): Normalized absolute path starting with `/` (for example `"/v1/chat/completions"`).
- **`zeroPriceCheck`** (required): `"models_catalog"` (recommended) or `"none"`.
  - `"models_catalog"` requires `modelsEndpoint` and positive zero-price proof on every eligible catalog offer (`is_free: true`, `free: true`, or zero `pricing` / `price` / `cost`), with zero non-zero monetary fields anywhere in the row.
  - `"none"` skips positive catalog price verification: when `modelsEndpoint` is configured, catalog rows are still rejected if they carry `is_free: false`, `free: false`, or any non-zero monetary field, while completion responses and SSE frames reject any non-zero reported monetary field (such as `cost`, `total_cost`, or `cost_usd`). Any evidence from provider terms or free-tier documentation must be verified separately before enabling `"none"`.
- **`modelsEndpoint`** (required when `zeroPriceCheck` is `"models_catalog"`): Normalized absolute path (for example `"/v1/models"`). Each eligible catalog row must have a unique `id`, pass zero-price checks, have `capabilities.tool_calling !== false`, and meet the served context floor.
- **`stream`** (optional boolean): Set `true` for SSE streaming transport with live incremental text/reasoning emission (`reportsProgress` and `reportsOutput` both become `true`), or `false` / omitted for plain JSON responses.
- **`disclosure`** (required): Plain-language data-sharing notice (at most 1,500 characters, `DISCLOSURE_MAX`, no control characters).
- **`policyVersion`** (required): Version identifier matching `^[A-Za-z0-9._-]{1,64}$` (for example `"2026-12-01"`). Bump this whenever terms change so consent receipts update.
- **`policyUrl`** (required): Public `https://` URL to the provider's privacy policy or terms.
- **`name`** (optional): Human-readable display name shown in notices and consent records (at most 100 characters).
- **`minContextLength`** (optional integer): Minimum required catalog context length (`1` to `10000000`; `128000` matches Grunt's shared served-context floor `MIN_SERVED_CONTEXT`).
- **`verifyToolSchema`** (optional boolean): Enables pre-dispatch tool conversation/schema validation and strict post-response schema checking inside `DeclarativeApi` in addition to `Sources`' universal live tool-call gate (`guardToolCalls`).
- **Additional bounded optional fields**: `catalog`, `account`, `dailyQuota`, `dailyQuotaError`, `quotaPolicy`, `reasoning` (`{ history, param }`), `setupInstructions`, `setupKeyName`, `reuseAccountKey`, `requirePrimaryHost`, `vaultHosts`, `streamFallback`, `relaxedStreamFinish`, `strictJsonFinish`, `timeoutMs`, `maxRequestBytes`, `verifyTokenUsage`, `rejectResponseHeaders`, `publicContextOnly`, `directKeyPrefix`.
- **Reserved fields (forbidden for new providers)**: `implicitConsent`, `vaultService`, `legacyCredential`, `compatibleApi`, `freeOfferGate`, and `anonymousGateway` are reserved for migrated built-in receipts and are rejected by `adapterErrors` on unknown IDs.

## Model qualification

- Benchmark scores live in `registry/models.json`. A model must have `effectiveModelScore >= 0` to be eligible.
- Served context must meet Grunt's shared floor (`MIN_SERVED_CONTEXT = 128000` tokens). Catalog rows reporting a smaller `context_length` / `context_window` are automatically filtered out.
- During completion, Grunt verifies that the returned response `model` matches the selected free model (preventing silent paid-model substitution).

## Consent disclosure

- `registryDataSharingPolicies(registry)` automatically synthesizes an explicit `DataSharingPolicy` from `declarative.name`, `disclosure`, `policyVersion`, and `policyUrl`.
- Both `usegrunt setup` (automatic discovery) and `usegrunt add <id>` (explicit add) record consent in `<GRUNT_CONFIG_DIR>/data-sharing-consent.json` automatically unless the user sets `GRUNT_SETUP_NO_DATA_SHARING=1`, which blocks setup and routing before any provider request is made.

## Signup, key capture, and grant storage

- Automatic discovery (`wizard()` / `setupFallbacks()`) discovers the entry directly from the effective registry via `isSupportedAdapter` without any `FALLBACK_SPECS` or `PROVIDERS` entry.
- Explicit add (`usegrunt add <id>` / `wizard(id)`) resolves the ID dynamically via `supportedAddIds(effectiveRegistry)`.
- `BrowserSquire` opens `signup` with a `caller_sink` capture destination whose allowed capture origins are derived from `signup` and `declarative.baseUrl`.
- Captured keys flow through `persistCapturedCredential` (in-memory during setup) -> `list_credentials` -> `grant_app_access` -> catalog verification -> normal mode-`0o600` grant file at `<GRUNT_CONFIG_DIR>/<id>.json` (`{ "base_url": "<baseUrl>", "token": "<key>" }`). No entry in `PROVIDER_DIRECT_ORIGINS` (`vault.json`) is required.
- Repeat setup checks the saved `0o600` grant first and returns `"reused"` with zero extra browser sessions.
- Background daemon restarts never trigger new browser signups for unconfigured declarative providers (`background: true` requires a saved grant or explicit `usegrunt add <id>`).

## Trust and safety invariants

Every zero-code `declarative:openai` provider automatically inherits all runtime guards:
1. **Origin & DNS pinning (SSRF protection):** `createPublicHttpsFetcher` resolves DNS at connection time via `declarativeTransport.lookup`, rejects empty answers or any non-unicast/private/loopback/link-local IP (IPv4 or IPv6), pins the HTTPS connection to the verified public IP with TLS `servername` and `Host` set to the registry host, and rejects HTTP redirects.
2. **TOCTOU & retirement checks:** Expiry (`expires`), `status`, and entry identity are rechecked immediately before opening each outbound socket. Flipping `status: "inactive"` / `"expiring"`, adding the ID to `retired`, or passing `expires` blocks both routing and setup with zero outbound calls.
3. **Zero-cost enforcement:** With `zeroPriceCheck: "models_catalog"`, catalog offers require positive zero-price proof and absence of non-zero monetary fields (with `"none"`, positive catalog price verification is skipped and provider terms must be verified separately); in all modes, every completion response and SSE frame rejects any non-zero usage cost field.
4. **Live tool-call validation:** Every tool-call reply (plain JSON and SSE) passes `guardToolCalls` (and `verifyToolSchema` when enabled), rejecting invalid JSON arguments, undeclared tool names, duplicate/reused IDs, and schema violations before the client sees them.
5. **No unsafe replay after partial output:** Streaming adapters (`stream: true`) advertise `reportsOutput: true` and emit verified text deltas via `emitStreamText`. Once visible text has been emitted, mid-stream errors or socket drops are marked `replay = "unsafe"` (`canReplay === false`) so `Sources` never replays the request.
6. **Clean cancellation and quota handling:** `AbortSignal` cancels in-flight setup probes, browser signups (leaving no partial grant file), and completions. HTTP `429` maps to `quota` with `Retry-After` preserved without deleting or marking the valid saved grant dead.

## Verification checklist

Before publishing a new registry-only OpenAI-compatible provider:
1. Validate the registry entry and canonical registry document with `adapterErrors(entry)` (`[]`), `catalogPolicyErrors(registry)` (`[]`), and `validateLegacyRegistry(registry)`.
2. Confirm the provider ID does not need entries in `knownAdapters`, `PROVIDERS`, `FALLBACK_SPECS`, `PROVIDER_DIRECT_ORIGINS`, `DATA_SHARING_POLICIES`, or migration tables.
3. Prove clean-profile automatic discovery (`wizard()`) and explicit add (`wizard(id)` / `usegrunt add <id>`) write `<GRUNT_CONFIG_DIR>/<id>.json` with mode `0o600`, pass `checkFallbackServices` without landing in `unavailable`, and complete a live multi-turn tool call through the daemon started by each wizard path.
4. Verify multi-turn tool calling (declared tool -> validated tool call -> `role: "tool"` result -> final answer) for both plain JSON and SSE streaming as applicable.
5. Verify failure boundaries: malformed tool call rejection, no replay after partial streamed output (both SSE error event and upstream socket destroy after first delta), setup/completion cancellation, HTTP 429 quota classification without losing the grant, repeat-setup grant reuse, and immediate retirement.
6. Run `pnpm lint`, `TMPDIR=/tmp pnpm test`, `pnpm build`, and `node scripts/smoke-daemon.mjs`.
