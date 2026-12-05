[CLAUDE.md](CLAUDE.md) holds the general project rules.

## Provider requests

- Send providers only the user's request and conversation. Never add system-sounding instructions or introduce grunt as a relay, coding client, proxy, or system. For example, omit “You are answering a tool-calling request from a coding client.”
- Send client tools only through the provider's native tool interface, such as OpenAI function calling, MCP, or the CLI's own tool hooks. New adapters must keep tool descriptions and reply protocols out of the prompt.
- If a provider refuses a request on policy grounds, report the policy refusal and stop. Never reword, reframe, or retry a prompt to get past policy or abuse checks.
- Apply these rules to tests and qualification runs against live providers.

The existing bridge in `src/local/json-tool-bridge.ts:117-130` builds a prompt that violates these rules. Its callers include `declarative-app.ts:440`, `opencode.ts:187`, `mistral-vibe.ts:205`, `perch.ts:317`, and `pollinations.ts:284`. Do not use this bridge for new sources. Replacing it is tracked in `no-injected-prompts`.
