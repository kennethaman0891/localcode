# LocalCode

A **local-first, cloud-hybrid** coding agent platform with **one shared core engine** powering two surfaces:
- **Terminal (`@localcode/cli`)** — fast ANSI TUI + headless task runner
- **Desktop (`@localcode/desktop`)** — 3-pane React + Vite + Tauri v2 app

## Quick Start

### 1. Terminal (Interactive)
```bash
localcode
# or pick a model directly:
localcode --model ollama/qwen3.5:9b-mlx
```
Inside the terminal:
- `@file` — attach files directly (skips slow repo search)
- `/model` — interactive picker (Local Fast / Local Medium / Local Heavy / Cloud 9Router)
- `/mode lean|full` — switch between lean local prompts and full cloud prompts
- `/plan` — view `PLAN.md` tasks
- `/undo` — revert last checkpoint
- `/escalate` — jump to `9router/auto-coding`
- `/clear` — start a fresh context

### 2. Headless Task Runner (for `PLAN.md` loops)
```bash
localcode run --plan PLAN.md --task T1 --model ollama/qwen3.5:9b-mlx --verify "python3 -m unittest -v"
```

### 3. Desktop App (with Core Daemon)
Start both the Core daemon (`ws://127.0.0.1:4319`) and Desktop UI (`http://localhost:1420`):
```bash
# Terminal 1: Core daemon
localcode daemon

# Terminal 2: Desktop web UI (or Tauri native window via `cargo tauri dev` inside apps/desktop/src-tauri)
cd ~/localcode && npm run dev:desktop
```

## Development
```bash
cd ~/localcode
npm run build
npm test
```
