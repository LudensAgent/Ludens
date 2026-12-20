# Game Persona & Profile Examples

This directory contains ready-to-use Agent persona and `AgentProfileDraft` examples for specific games.

Keeping game-specific personas here preserves Ludens's core boundary: `packages/core` and `packages/composition` stay game-agnostic, while operators can customize identity, temperament, judgment heuristics, and reasoning budgets per game.

## Included games

| Game | Persona text (copy into Web Console) | Complete `AgentProfileDraft` JSON |
| --- | --- | --- |
| Minecraft (Java 1.20.1) | [`minecraft/persona.md`](minecraft/persona.md) | [`minecraft/profile.json`](minecraft/profile.json) |
| Stellaris (群星 4.x) | [`stellaris/persona.md`](stellaris/persona.md) | [`stellaris/profile.json`](stellaris/profile.json) |

## How to use

1. **Web Console (`Management -> Profiles`)**: copy the body of `persona.md` into the Persona field (the Web Console already pre-fills the matching game-agnostic `thinkingGuidance` defaults).
2. **Control Plane API / CLI**: submit `profile.json` to `POST /api/v1/profiles` after adjusting `models.provider.providerId`, `models.fast`, and `models.deliberate` to match your configured provider.

> Note: These personas describe temperament, risk/cost trade-offs, and tool/pacing habits — not rigid walkthroughs. The Agent remains free to choose its own goals, methods, and progression path.
