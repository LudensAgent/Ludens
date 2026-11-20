# F5 console screenshots (2026-11-20)

Captured headlessly from the running control plane (`--no-auth`, gridworld,
scripted OpenAI-compatible provider) after the T5 smoke flow and its
execution-triggered Run. Edge was driven over the DevTools protocol; no
Playwright or other dependency was added.

Pages:

- `overview.png` — overview cards, token usage, run durations, recent activity
- `sessions.png` — session list
- `session.png` — session observatory, run timeline, selected run, world panel
- `session-llm.png` — LLM trace with Run/call correlation and durations
- `adapters.png` — enabled gridworld package detail and lifecycle steps
- `models.png` — provider view with no stored key
- `profiles.png` — profile list
- `audit.png` — redacted audit entries

These are visual evidence, not interaction tests. Click/input behavior is
covered by the component tests under `apps/console/test`.
