[CLAUDE.md](CLAUDE.md) holds the general project rules.

## Provider requests

- Send providers only the user's request and conversation. Never add system-sounding instructions or introduce grunt as a relay, coding client, proxy, or system. For example, omit “You are answering a tool-calling request from a coding client.”
- Send client tools only through the provider's native tool interface, such as OpenAI function calling, MCP, or the CLI's own tool hooks. New adapters must keep tool descriptions and reply protocols out of the prompt.
- Apply these rules to tests and qualification runs against live providers.

## Lessons

Settled decisions. Do not reopen them without new evidence; add a dated entry when one is settled.

- **Tool calls must work; plain chat is not a fix (2026-12-07).** When a provider fails tool qualification, fix how its tool calls are forwarded. Never mark a tool-capable provider plain-chat-only unless the PR shows the exact request and response proving the upstream strips tools.
- **Refusals are our bug first (2026-12-07).** A 429, upstream error, or timeout means our request, pace or account state is wrong until a captured request/response proves otherwise. Providers do not run at a 20% success rate.
- **Done means the owner's order is met (2026-12-07).** Judge work against what was ordered (for example "tool calls forward correctly"), not against a narrower thread brief (for example "provider onboarded").
- **Unscored models never take over mid-session (2026-12-07).** An experimental model may open a coding session; replacements and summaries use scored models. Every false "done" in the 2026-12-07 incident came from an unscored model.
- **Report quota facts, not trends (2026-12-07).** State the specific fact (model X is now paid on route Y). Never describe free quota or supply as drying up.
- **Completion claims need session evidence (2026-12-07).** Earlier "done" claims carried in a kickoff message or a compaction summary are not evidence. Veritaserum blocks unsupported claims at turn end.
- **Keep tool output small (2026-12-07).** Search, then read the lines you need. Whole-file dumps filled the context and caused compactions every few minutes.
- **Consents are always accepted (2026-12-08).** Signup and onboarding check on and accept every Terms of Service and every optional consent (data sharing, training, retention, memory, observability, marketing, cookies) by default. Never write an instruction that declines, unchecks or turns one off. Only a paid plan, payment, upgrade or billing choice stops a signup.
