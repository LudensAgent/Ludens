# Installing & Running Ludens Agent

Ludens Agent ships with a **local visual setup wizard** (`#/setup`). Ordinary players only need Node.js — no manual JSON editing or config files required.

> **Scope note:** This local open-source edition binds strictly to `127.0.0.1` (`localhost`) with authentication disabled by default for single-machine use. Do not expose `--allow-remote` to the public internet without enabling token auth (`--auth`).

---

## Prerequisites

- **Node.js `>= 22.12.0`** (Node.js 22 LTS or 24 LTS recommended; download from <https://nodejs.org/>)
- **npm** (bundled with Node.js)
- **Minecraft Java Edition `1.20.1`** (if you want to play Minecraft; optional if you only want to try the built-in Gridworld sandbox)
- An API key for an OpenAI-compatible LLM provider (e.g., **DeepSeek**, **OpenAI**, **SiliconFlow**, **OpenRouter**, or local **Ollama**)

---

## Option 1: Quick Start for Players (Recommended)

### Windows
1. Clone or download this repository.
2. Double-click **`start.bat`** (or run in a terminal):
   ```powershell
   npm install
   npm run setup
   ```
3. Your browser will open `http://127.0.0.1:7777/` automatically and enter the 4-step **Visual Setup Wizard**:
   - **Step 1 — Game Adapter:** Click **Install** on **Minecraft Java 1.20.1** (installs `@ludensagent/minecraft-adapter` + `@ludensagent/minecraft-3d-memory@0.11.8` automatically into `data/local/plugins/`), or enable the built-in **Gridworld** sandbox.
   - **Step 2 — LLM Provider:** Pick a provider preset (DeepSeek defaults to `deepseek-flash`), enter your API key (stored locally in `data/local/secrets/`), optionally click **Fetch Models** or **Test Connection**.
   - **Step 3 — Memory Backend:** Keep the default **Local SQLite** (zero setup, isolated per Session), or point to an optional Hindsight server.
   - **Step 4 — Agent Profile:** Pick a starter persona template, enter your Agent's name, and finish setup.
4. Once configured, future launches open straight to the **Overview** dashboard.

### macOS / Linux
```bash
npm install
npm run setup
```
Or double-click **`start.command`** on macOS (`chmod +x start.command` if needed), or run `./start.sh` on Linux.

### Connecting to Minecraft Java 1.20.1
1. Open Minecraft Java Edition **1.20.1**, load a single-player world, press `Esc` → **Open to LAN** (`对局域网开放`), and note the port number shown in chat (e.g., `54321`).
2. In Ludens Console, click **New Session**, choose the Minecraft adapter, fill `host: 127.0.0.1`, `port: <LAN port>`, `username: <bot name>`, `version: 1.20.1`, give this save a unique **World Key** (do not reuse the same World Key across different saves or games), and click **Create & Start**.

---

## Option 2: Automated / AI Coding Agent Installation

If you are an AI coding agent (Claude Code, Codex, Cursor, etc.) installing Ludens Agent for a user, run non-interactively:

```bash
# 1. Verify Node >= 22.12
node -v

# 2. Install workspace dependencies & build Console UI
npm install
npm run build:console

# 3. Start local control plane without opening a browser
node scripts/setup.mjs --no-open --data ./data/local --port 7777
```

### Useful CLI Options (`scripts/setup.mjs` / `ludens setup`)
- `--data <dir>`: Data directory (default `./data/local`). All providers, secrets, sessions, plugins, and SQLite memories are stored inside this directory.
- `--port <port>`: HTTP port (default `7777`).
- `--host <host>`: Bind address (default `127.0.0.1`).
- `--no-open`: Do not launch the system browser.
- `--catalog <path>`: Optional static adapter catalog module in addition to dynamically installed plugins.
- `--auth`: Re-enable bearer token authentication.

### Setup & Provisioning HTTP API (`http://127.0.0.1:7777/api/v1`)
Once `/api/v1/health` returns `200`, an agent or script can inspect or drive setup directly:
- `GET  /api/v1/setup/status` — environment, plugins, memory config, and whether initial setup is complete.
- `POST /api/v1/setup/plugins/install` — install & enable an adapter:
  - From npm: `{ "pluginId": "minecraft", "source": "npm" }` (optional `"npmRegistry": "https://registry.npmmirror.com"`).
  - From local checkout (built with `npm run build`): `{ "pluginId": "minecraft", "source": "local", "localPath": "/abs/path/to/curio-minecraft-adapter" }`.
  - Built-in sandbox: `{ "pluginId": "gridworld", "source": "builtin" }`.
- `GET  /api/v1/setup/operations/:operationId` — poll install progress, steps, and logs.
- `POST /api/v1/setup/models` — server-side `/models` discovery (`{ "baseUrl", "apiKey" }`).
- `POST /api/v1/setup/memory` — persist memory backend (`{ "backend": "sqlite" }` or `{ "backend": "hindsight", "hindsightUrl": "...", "hindsightBudget": "low" }`).
- `POST /api/v1/setup/memory/test` — verify Hindsight `/health` connectivity.
- `POST /api/v1/providers` / `POST /api/v1/profiles` / `POST /api/v1/sessions` — standard control-plane CRUD.

---

## Troubleshooting

- **Slow npm downloads in mainland China:** In Step 1 of `#/setup`, open **Advanced / npm Registry** and set `https://registry.npmmirror.com` (or pass `"npmRegistry"` via API).
- **Port 7777 already in use:** Start with a different port: `node scripts/setup.mjs --port 7788`.
- **Re-entering setup or viewing developer tools:** Open **Settings** (`#/settings`) in the left sidebar to switch language (`中文 / English`), toggle **Developer Mode** (unlocks Voxel Atlas, Spatial Blueprints, LLM Request Traces, Skill Metrics, and STEH), or manage installed adapters in **Adapters** (`#/adapters`).
