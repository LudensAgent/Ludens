# @ludensagent/ludens

Game-agnostic autonomous game Agent framework — CLI launcher, local Control Plane, and Visual Web Console.

> **Security Warning:** This local edition does not include a built-in authentication component by default. Keep it bound to `127.0.0.1` (`localhost`) and never expose it directly to the public internet.

## Quick Start

Requires **Node.js 24+** (`>=22.15.0`).

```bash
npm install -g @ludensagent/ludens
ludens
```

Or run directly without a global install:

```bash
npx @ludensagent/ludens
```

On first interactive launch, `ludens` prompts once for a data storage directory (default `~/.ludens`) and saves your preference to `~/.ludens/launcher.json`. Override anytime with `--data <dir>` or `LUDENS_DATA_DIR`.

Your browser will open `http://127.0.0.1:7777/` into the 4-step **Visual Setup Wizard** where you can:
1. Install **Minecraft Java 1.20.1** (`@ludensagent/minecraft-adapter`, with automatic version-isolated companion dependencies such as `@ludensagent/minecraft-3d-memory`) or enable the built-in **Gridworld** demo sandbox.
2. Configure an LLM provider (**DeepSeek**, **OpenAI**, **OpenRouter**, **SiliconFlow**, **Ollama**, or any OpenAI-compatible endpoint).
3. Select the memory backend (**Local SQLite** out of the box or optional **Hindsight**).
4. Create your first autonomous Agent profile and start playing.

## CLI Usage

```bash
ludens                                         # Launch Visual Setup Wizard & Console
ludens setup --data D:\LudensData --port 7777  # Custom data directory and port
ludens setup --no-open --no-prompt             # Non-interactive launch
ludens --help                                  # Full subcommand usage (setup/serve/supervise/daemon)
```

## Paper, Source Repository & License

- Paper: [Ludens: A Game-Agnostic, Autonomy-Preserving Runtime for Long-Horizon Real-Time LLM Agents](https://doi.org/10.2139/ssrn.7799520) (DOI: `10.2139/ssrn.7799520`)
- Repository: <https://github.com/LudensAgent/Ludens>
- License: **Apache License 2.0** (see `LICENSE` and `NOTICE`)
