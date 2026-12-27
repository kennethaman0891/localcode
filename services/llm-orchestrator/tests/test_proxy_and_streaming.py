"""Tests for routing precedence, fallbacks, SSE streaming metrics, /v1/messages, and disconnect cleanup."""

from __future__ import annotations

import asyncio
from pathlib import Path

import httpx
import uvicorn

from orchestrator.proxy import create_app
from tests.conftest import get_free_ports, make_healthy_memory_monitor, make_test_config


async def _start_live_proxy(app, host: str, port: int):
    config = uvicorn.Config(app, host=host, port=port, log_level="error")
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    base = f"http://{host}:{port}"
    async with httpx.AsyncClient() as client:
        for _ in range(50):
            try:
                r = await client.get(f"{base}/health", timeout=0.5)
                if r.status_code == 200:
                    break
            except Exception:
                pass
            await asyncio.sleep(0.05)
    return server, task, base


async def test_routing_streaming_messages_and_metrics(tmp_path: Path) -> None:
    p_mlx, p_llama, p_broken = get_free_ports(3)
    cfg = make_test_config(
        tmp_path,
        models=[
            {
                "id": "mlx-primary",
                "backend": "vllm_mlx",
                "source": "mock/mlx-primary",
                "estimated_memory_gb": 5.0,
                "capabilities": ["chat", "coding", "anthropic_messages"],
                "priority": 80,
                "port": p_mlx,
            },
            {
                "id": "llama-embed",
                "backend": "llama_server",
                "source": "mock/embed.gguf",
                "estimated_memory_gb": 1.0,
                "capabilities": ["embeddings", "chat"],
                "priority": 90,
                "port": p_llama,
                "parallel_slots": 2,
            },
            {
                "id": "broken-primary",
                "backend": "vllm_mlx",
                "source": "mock/broken",
                "estimated_memory_gb": 3.0,
                "capabilities": ["chat"],
                "priority": 50,
                "port": p_broken,
                "env": {"MOCK_CRASH_ON_STARTUP": "1"},
            },
        ],
        routes=[
            {"match": {"alias": "coding"}, "target_model": "mlx-primary"},
            {"match": {"alias": "flaky"}, "target_model": "broken-primary", "fallback_models": ["mlx-primary"]},
            {"match": {"capability": "embeddings"}, "target_model": "llama-embed"},
            {"match": {"header": {"X-Orchestrator-Route": "embed-chat"}}, "target_model": "llama-embed"},
        ],
    )

    app = create_app(cfg, memory_monitor=make_healthy_memory_monitor())
    server, task, base = await _start_live_proxy(
        app, cfg.global_config.proxy_host, cfg.global_config.proxy_port
    )
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            # 1. /v1/models lists all declared models with status & estimated_memory_gb
            models_resp = await client.get(f"{base}/v1/models")
            assert models_resp.status_code == 200
            ids = {m["id"] for m in models_resp.json()["data"]}
            assert ids == {"mlx-primary", "llama-embed", "broken-primary"}

            # 2. Streaming SSE chat via alias "coding"
            chunks = []
            async with client.stream(
                "POST",
                f"{base}/v1/chat/completions",
                json={"model": "coding", "stream": True, "messages": [{"role": "user", "content": "hi"}]},
            ) as resp:
                assert resp.status_code == 200
                assert resp.headers["x-orchestrator-model"] == "mlx-primary"
                async for line in resp.aiter_lines():
                    if line.startswith("data:"):
                        chunks.append(line)
            assert any("[DONE]" in c for c in chunks)

            # 3. Fallback chain: "flaky" -> broken-primary crashes -> falls back to mlx-primary
            fb_resp = await client.post(
                f"{base}/v1/chat/completions",
                json={"model": "flaky", "messages": [{"role": "user", "content": "fallback"}]},
            )
            assert fb_resp.status_code == 200
            assert fb_resp.headers["x-orchestrator-model"] == "mlx-primary"

            # 4. Embeddings routed by capability to llama-embed
            emb_resp = await client.post(
                f"{base}/v1/embeddings",
                json={"model": "auto", "input": "hello"},
            )
            assert emb_resp.status_code == 200
            assert emb_resp.headers["x-orchestrator-model"] == "llama-embed"
            assert len(emb_resp.json()["data"][0]["embedding"]) == 4

            # 5. Anthropic /v1/messages passes through on vllm_mlx, returns 501 on llama_server
            anth_ok = await client.post(
                f"{base}/v1/messages",
                headers={"anthropic-version": "2023-06-01"},
                json={"model": "mlx-primary", "max_tokens": 32, "messages": [{"role": "user", "content": "hi"}]},
            )
            assert anth_ok.status_code == 200
            assert anth_ok.json()["type"] == "message"

            anth_501 = await client.post(
                f"{base}/v1/messages",
                json={"model": "llama-embed", "max_tokens": 32, "messages": [{"role": "user", "content": "hi"}]},
            )
            assert anth_501.status_code == 501
            assert anth_501.json()["error"]["type"] == "not_supported_error"

            # 6. Metrics endpoint records TTFT & tokens/sec
            metrics_json = (await client.get(f"{base}/orchestrator/metrics")).json()
            assert metrics_json["models"]["mlx-primary"]["ttft_ms"]["last"] is not None
            assert metrics_json["models"]["mlx-primary"]["tokens_per_sec"]["last"] is not None
    finally:
        server.should_exit = True
        await task


async def test_streaming_client_disconnect_releases_permits_and_inflight(tmp_path: Path) -> None:
    (p_stream,) = get_free_ports(1)
    cfg = make_test_config(
        tmp_path,
        global_overrides={"global_max_concurrent_requests": 1},
        models=[
            {
                "id": "slow-stream",
                "backend": "vllm_mlx",
                "source": "mock/slow-stream",
                "estimated_memory_gb": 5.0,
                "capabilities": ["chat"],
                "port": p_stream,
                "parallel_slots": 1,
                "max_concurrent_requests": 1,
            }
        ],
    )

    app = create_app(cfg, memory_monitor=make_healthy_memory_monitor())
    server, task, base = await _start_live_proxy(
        app, cfg.global_config.proxy_host, cfg.global_config.proxy_port
    )
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            # Open a very slow stream (50 tokens x 150ms = 7.5s), read 2 chunks, then abort!
            async with client.stream(
                "POST",
                f"{base}/v1/chat/completions",
                json={
                    "model": "slow-stream",
                    "stream": True,
                    "mock_tokens": 50,
                    "mock_delay_ms": 150,
                    "messages": [{"role": "user", "content": "stream"}],
                },
            ) as resp:
                assert resp.status_code == 200
                seen = 0
                async for line in resp.aiter_lines():
                    if line.startswith("data:"):
                        seen += 1
                        if seen >= 2:
                            break  # Abruptly close client connection mid-stream

            # Within 1s, orchestrator must have released global permit, model permit, and in_flight
            cleaned = False
            for _ in range(20):
                st = (await client.get(f"{base}/orchestrator/status")).json()
                g_active = st["concurrency"]["global"]["active"]
                m_inflight = st["models"][0]["in_flight"]
                if g_active == 0 and m_inflight == 0:
                    cleaned = True
                    break
                await asyncio.sleep(0.05)

            assert cleaned, "Permits and in_flight were not released promptly after client disconnect"
    finally:
        server.should_exit = True
        await task
