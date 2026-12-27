"""Shared pytest fixtures for mocked backend configs and deterministic memory snapshots."""

from __future__ import annotations

import socket
import sys
import time
from pathlib import Path
from typing import Any

import pytest

from orchestrator.config import OrchestratorConfig
from orchestrator.memory import MemoryMonitor, MemorySnapshot, PressureLevel

MOCK_BACKEND_SCRIPT = Path(__file__).parent / "fixtures" / "mock_backend.py"


def get_free_ports(count: int) -> list[int]:
    sockets = []
    ports = []
    try:
        for _ in range(count):
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.bind(("127.0.0.1", 0))
            ports.append(s.getsockname()[1])
            sockets.append(s)
        return ports
    finally:
        for s in sockets:
            s.close()


def make_healthy_memory_monitor(
    *,
    total_gb: float = 24.0,
    free_pct: int = 75,
    pressure: PressureLevel = PressureLevel.NORMAL,
    headroom_gb: float = 18.0,
) -> MemoryMonitor:
    async def _collector() -> MemorySnapshot:
        return MemorySnapshot(
            timestamp=time.monotonic(),
            total_gb=total_gb,
            page_size=16384,
            wired_gb=3.0,
            compressed_gb=0.5,
            app_gb=2.5,
            reclaimable_gb=headroom_gb,
            psutil_available_gb=headroom_gb,
            free_pct=free_pct,
            pressure_level=pressure,
            metal_wired_limit_gb=total_gb * 0.72,
        )

    return MemoryMonitor(ttl_s=0.0, collector=_collector)


def make_test_config(
    tmp_path: Path,
    *,
    models: list[dict[str, Any]],
    routes: list[dict[str, Any]] | None = None,
    global_overrides: dict[str, Any] | None = None,
) -> OrchestratorConfig:
    proxy_port = get_free_ports(1)[0]
    mock_cmd = f"{sys.executable} {MOCK_BACKEND_SCRIPT}"

    global_cfg: dict[str, Any] = {
        "memory_ceiling_gb": 16.5,
        "os_reserve_gb": 7.0,
        "health_poll_interval_s": 1.0,
        "idle_unload_s": 600,
        "log_dir": str(tmp_path / "state"),
        "proxy_host": "127.0.0.1",
        "proxy_port": proxy_port,
        "global_max_concurrent_requests": 2,
        "max_queue_size": 16,
        "queue_timeout_s": 10.0,
        "load_timeout_s": 15.0,
        "evict_timeout_s": 5.0,
        "min_residency_s": 0.0,
        "startup_poll_interval_s": 0.1,
        "backoff_base_s": 0.3,
        "backoff_max_s": 2.0,
    }
    if global_overrides:
        global_cfg.update(global_overrides)

    raw = {
        "version": 1,
        "global": global_cfg,
        "backends": {
            "vllm_mlx": {
                "executable": mock_cmd,
                "default_host": "127.0.0.1",
                "default_port": 8000,
                "default_args": ["--continuous-batching"],
                "health_path": "/health",
            },
            "llama_server": {
                "executable": mock_cmd,
                "default_host": "127.0.0.1",
                "default_port": 9931,
                "default_args": ["--slots", "--metrics", "--flash-attn", "on"],
                "health_path": "/health",
            },
        },
        "models": models,
        "routes": routes or [],
    }
    return OrchestratorConfig.model_validate(raw)
