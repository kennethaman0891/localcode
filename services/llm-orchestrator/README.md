# Local LLM Orchestrator (`vllm-mlx` + `llama-server` • 24 GB M5 Pro)

A memory-aware local LLM orchestration layer for macOS Apple Silicon (24 GB unified memory) that coordinates **`vllm-mlx`** (native MLX/Metal server) and **`llama-server`** (`llama.cpp` HTTP server) behind a single localhost (`127.0.0.1`) OpenAI + Anthropic-compatible proxy.

## Architecture

- **Unified Memory Budget (24 GB M5 Pro):** Reserves 7.0 GB for macOS/IDE/browser and caps active inference at 16.5 GB (`weights + KV cache + compute overhead`). Supports a single-heavy-model default plus an optional co-resident lightweight/embedding tier.
- **Declarative Config (`config/models.yaml`):** Validated by Pydantic v2 (`extra="forbid"`) with loopback enforcement, port collision checks, memory budget sanity checks, and declarative alias/capability/header routing with fallbacks.
- **Memory-Aware Supervisor (`orchestrator/supervisor.py`):** Pre-flight macOS memory pressure checks (`sysctl`, `vm_stat`, `memory_pressure`, `psutil`), priority + LRU eviction of idle models, in-flight request protection (`503 + Retry-After`), async load-lock deduplication, idle unloading, crash backoff, and orphan-free process-group teardown.
- **Terminal Concurrency Limits (`orchestrator/concurrency.py`):** Per-model semaphores (strictly matching `--parallel` for `llama-server` and `max_concurrent_requests` for `vllm-mlx`), global concurrency cap (default `2`), and bounded queues returning HTTP `429 Too Many Requests + Retry-After`.
- **Unified Routing Proxy (`orchestrator/proxy.py`):** Streaming (SSE) & non-streaming forwarding for `/v1/models`, `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, and `/v1/messages`, plus `/orchestrator/status` and `/orchestrator/metrics` with immediate upstream cancellation on client disconnect.

## Installation

```bash
cd services/llm-orchestrator
uv sync --extra dev
```

## CLI Usage

```bash
# Validate schema, memory budget, and host environment
uv run orchestrator validate -c config/models.yaml

# Start in foreground or background daemon (bound strictly to 127.0.0.1:8400)
uv run orchestrator start -c config/models.yaml
uv run orchestrator start -c config/models.yaml --daemon

# Inspect live unified memory, loaded models, PIDs, and concurrency queues
uv run orchestrator status -c config/models.yaml

# Graceful shutdown (drains requests and terminates all child process groups)
uv run orchestrator stop -c config/models.yaml
```

## Running Automated Tests

Tests use a lightweight mocked backend (`tests/fixtures/mock_backend.py`) mimicking both `vllm-mlx` and `llama-server` without requiring model weights:

```bash
uv run pytest -v
```

## End-to-End `curl` Smoke Tests

```bash
# 1. List declared models with live loaded/unloaded status & estimated memory
curl -s http://127.0.0.1:8400/v1/models | jq .

# 2. Streaming chat completion via alias ("coding")
curl -N -s http://127.0.0.1:8400/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"coding","stream":true,"messages":[{"role":"user","content":"Hello from M5 Pro!"}]}'

# 3. Embeddings (routed by capability to llama-server)
curl -s http://127.0.0.1:8400/v1/embeddings \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","input":"unified memory orchestration"}' | jq .

# 4. Anthropic /v1/messages pass-through (vllm-mlx)
curl -s http://127.0.0.1:8400/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{"model":"qwen3.5-9b-mlx","max_tokens":64,"messages":[{"role":"user","content":"Hi"}]}' | jq .

# 5. Live observability endpoints
curl -s http://127.0.0.1:8400/orchestrator/status | jq .
curl -s http://127.0.0.1:8400/orchestrator/metrics | jq .
```
