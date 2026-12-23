<div align="center">
  <img src="plugin/assets/logo.svg" alt="Limit Pace logo" width="96" height="96" />

  <h1>Limit Pace for Antigravity</h1>

  <p>
    Live model quota tracking (<strong>Gemini</strong> and <strong>Claude</strong>, weekly <strong>7d</strong> and <strong>5h</strong> windows) against an even pace, with burn-rate forecasts and context auto-compact.
  </p>

  <p>
    <a href="https://github.com/AlexWayfer/antigravity-limit-pace/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/AlexWayfer/antigravity-limit-pace/ci.yml?branch=main&amp;style=flat-square&amp;label=CI" /></a>
    <a href="https://depfu.com/repos/AlexWayfer/antigravity-limit-pace"><img alt="Depfu" src="https://img.shields.io/depfu/AlexWayfer/antigravity-limit-pace.svg?style=flat-square" /></a>
    <img alt="Antigravity 2.0 Plugin" src="https://img.shields.io/badge/Antigravity-2.0_Plugin-3fb950?style=flat-square" />
    <img alt="Node.js 22+" src="https://img.shields.io/badge/Node.js-22%2B-64748b?style=flat-square" />
    <img alt="Local only" src="https://img.shields.io/badge/Network-Local_only-3b82f6?style=flat-square" />
  </p>
</div>

---

## Features

- **Even-pace quota tracking** — compares **Gemini** and **Claude** pools (`7d` weekly and `5h` rolling windows) against an even burn rate through each active reset window.
- **Burn-rate forecasts** — shows projected usage at reset (`57% at reset`), time until exhaustion (`Runs out in Xh Ym`), or a `Forecast in Xh Ym` countdown before 2% of the window has elapsed.
- **Live context meter & manual `/compact`** — tracks current conversation token usage (`1M` Gemini / `200K` Claude) and triggers native `/compact` right from the widget.
- **Threshold-based auto-compact** — runs native `/compact` automatically after a turn finishes cleanly past `Compact at, K` (default `150K`).
- **Auto-sync across restarts** — lightweight `ls_sync` sidecar and hooks keep Language Server connection details updated automatically.
- **Local-only** — reads directly from your local Antigravity Language Server and persists settings on disk. Nothing is sent over the network.

## Easiest Install

### Option 1: Ask your Antigravity agent (recommended)

Paste this prompt into any Antigravity chat:

```text
Install the Limit Pace plugin from https://github.com/AlexWayfer/antigravity-limit-pace by cloning it to a temporary folder, running `npm ci`, `npm run build`, and `node scripts/install.mjs`, and verifying that it works.
```

When run inside Antigravity, `scripts/install.mjs` copies the plugin to `~/.gemini/config/plugins/limit-pace`, seeds the Language Server connection, refreshes MCP servers live, and runs a smoke test immediately.

### Option 2: Manual install

Requires **Node.js 22+** and **Antigravity 2.0**.

```bash
git clone https://github.com/AlexWayfer/antigravity-limit-pace.git
cd antigravity-limit-pace
npm ci
npm run build
node scripts/install.mjs
```

Restart Antigravity (or refresh MCP servers) to load **Limit Pace**.

### Updating

```bash
cd antigravity-limit-pace
git pull
npm ci
npm run build
node scripts/install.mjs
```

### Uninstall

Remove `~/.gemini/config/plugins/limit-pace` (on Windows: `%USERPROFILE%\.gemini\config\plugins\limit-pace`) and restart Antigravity.

## Surfaces

- **Side Pane (`Aux Pane`)** — open **Limit Pace** from the `+` menu in the right-hand auxiliary pane beside any conversation, or ask the agent to open it.
- **Left Sidebar (`Global`)** — click **Limit Pace** directly in the left sidebar.
- **Inline** — ask *"How much of my quota is left vs even pace?"* in chat.

## Settings (`⚙`)

Click `⚙` in the widget header to customize:

| Setting | Options / Range | Default | Description |
| --- | --- | --- | --- |
| **Gemini / Claude** | `Always`, `When close`, `Never` | `Always` | When to show each model family (`When close` = yellow or red only) |
| **Close within, %** | `0`–`100` | `0` | Symmetric margin (`±%`) around even pace where status turns yellow |
| **Figures** | `Used / pace`, `Deviation`, `Used + deviation`, `Used only` | `Used / pace` | Format of quota numbers shown on each row |
| **Indicator** | `Bar`, `Ring`, `Both`, `None` | `Bar` | Progress indicator style |
| **Forecast** | On / Off | `On` | Show `57% at reset` / `Runs out in Xh Ym` (or countdown before 2% elapsed) |
| **Reset time** | On / Off | `On` | Show `Resets in Xh Ym` |
| **Context** | On / Off | `On` | Show live conversation token meter and manual `/compact` button |
| **Compact at, K** | `0`–`1000` | `150` | Context token threshold in thousands (`0` disables the threshold) |
| **Auto-compact** | On / Off | `On` | Auto-run native `/compact` after a finished turn crosses `Compact at, K` |
| **Compaction count** | On / Off | `On` | Show how many times the active session has been compacted (`Compacted N times`, hidden at `0`) |

All settings persist locally on disk across conversations and restarts.

## Development

```bash
npm install
npm run build         # Bundles dist/app.html, dist/server.mjs, hook & sidecar
npm test              # Runs unit and integration tests (node --test)
npm run install-plugin # Installs plugin to ~/.gemini/config/plugins/limit-pace
```

### Project layout

```text
plugin/          Plugin manifest, MCP config, hooks config, and logo (hook/sidecar bundles generated by build)
src/             Source modules for server, UI client/template, quota, context & auto-compact
dist/            Generated by `npm run build` (gitignored)
scripts/         Build (esbuild) and install scripts
test/            Node test suite and fixtures
```

## License

[MIT](LICENSE)

