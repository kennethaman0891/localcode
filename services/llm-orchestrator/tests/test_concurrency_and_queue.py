"""Tests for per-backend/global concurrency semaphores and HTTP 429 bounded queue overflow."""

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


async def test_per_model_semaphore_global_cap_and_429_queue_overflow(tmp_path: Path) -> None:
    (p_model,) = get_free_ports(1)
    cfg = make_test_config(
        tmp_path,
        global_overrides={
            "global_max_concurrent_requests": 2,
            "max_queue_size": 1,
            "queue_timeout_s": 5.0,
        },
        models=[
            {
                "id": "m-conc",
                "backend": "llama_server",
                "source": "mock/conc.gguf",
                "estimated_memory_gb": 5.0,
                "capabilities": ["chat"],
                "port": p_model,
                "parallel_slots": 2,
            }
        ],
    )

    app = create_app(cfg, memory_monitor=make_healthy_memory_monitor())
    server, task, base = await _start_live_proxy(
        app, cfg.global_config.proxy_host, cfg.global_config.proxy_port
    )
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            # Warm up model first so startup doesn't skew concurrency timing
            warm = await client.post(
                f"{base}/v1/chat/completions",
                json={"model": "m-conc", "messages": [{"role": "user", "content": "hi"}], "mock_delay_ms": 10},
            )
            assert warm.status_code == 200

            # Fire 5 simultaneous slow requests:
            # capacity=2, max_queue_size=1 -> at most 3 can be admitted (2 active + 1 queued),
            # remaining 2 MUST fail fast with HTTP 429 + Retry-After!
            async def _send():
                return await client.post(
                    f"{base}/v1/chat/completions",
                    json={
                        "model": "m-conc",
                        "messages": [{"role": "user", "content": "slow"}],
                        "mock_delay_ms": 350,
                    },
                )

            responses = await asyncio.gather(*(_send() for _ in range(5)))
            statuses = [r.status_code for r in responses]
            assert statuses.count(200) == 3, f"Expected 3 succeeded, got {statuses}"
            assert statuses.count(429) == 2, f"Expected 2 rate-limited, got {statuses}"
            for r in responses:
                if r.status_code == 429:
                    assert "retry-after" in r.headers

            # Verify backend peak concurrency never exceeded parallel_slots=2
            stats = (await client.get(f"http://127.0.0.1:{p_model}/mock/stats")).json()
            assert stats["peak_active"] <= 2
    finally:
        server.should_exit = True
        await task


async def test_queue_timeout_returns_429(tmp_path: Path) -> None:
    (p_model,) = get_free_ports(1)
    cfg = make_test_config(
        tmp_path,
        global_overrides={
            "global_max_concurrent_requests": 1,
            "max_queue_size": 4,
            "queue_timeout_s": 0.25,
        },
        models=[
            {
                "id": "m-timeout",
                "backend": "vllm_mlx",
                "source": "mock/timeout",
                "estimated_memory_gb": 4.0,
                "capabilities": ["chat"],
                "port": p_model,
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
        async with httpx.AsyncClient(timeout=10.0) as client:
            await client.post(
                f"{base}/v1/chat/completions",
                json={"model": "m-timeout", "messages": [{"role": "user", "content": "warm"}], "mock_delay_ms": 5},
            )
            r1_task = asyncio.create_task(
                client.post(
                    f"{base}/v1/chat/completions",
                    json={"model": "m-timeout", "messages": [{"role": "user", "content": "hold"}], "mock_delay_ms": 700},
                )
            )
            await asyncio.sleep(0.08)
            r2 = await client.post(
                f"{base}/v1/chat/completions",
                json={"model": "m-timeout", "messages": [{"role": "user", "content": "wait"}], "mock_delay_ms": 10},
            )
            r1 = await r1_task
            assert r1.status_code == 200
            assert r2.status_code == 429
            assert r2.json()["error"]["code"] == "queue_timeout"
    finally:
        server.should_exit = True
        await task
