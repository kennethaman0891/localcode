"""Tests for in-flight eviction protection (503), load-lock deduplication, and crash recovery."""

from __future__ import annotations

import asyncio
import os
import signal
from pathlib import Path

import pytest

from orchestrator.supervisor import (
    InsufficientMemoryBusyError,
    ModelState,
    ProcessSupervisor,
)
from tests.conftest import get_free_ports, make_healthy_memory_monitor, make_test_config


async def test_never_evicts_model_with_inflight_requests_and_returns_503(tmp_path: Path) -> None:
    p1, p2 = get_free_ports(2)
    cfg = make_test_config(
        tmp_path,
        global_overrides={"memory_ceiling_gb": 12.0, "evict_timeout_s": 0.6},
        models=[
            {
                "id": "m-active",
                "backend": "vllm_mlx",
                "source": "mock/active",
                "estimated_memory_gb": 8.0,
                "capabilities": ["chat"],
                "priority": 40,
                "port": p1,
            },
            {
                "id": "m-incoming",
                "backend": "llama_server",
                "source": "mock/incoming.gguf",
                "estimated_memory_gb": 8.0,
                "capabilities": ["chat"],
                "priority": 90,
                "port": p2,
            },
        ],
    )

    sup = ProcessSupervisor(cfg, memory_monitor=make_healthy_memory_monitor())
    await sup.start()
    try:
        # Hold active lease on m-active (in_flight == 1)
        active_lease = await sup.acquire_model_lease("m-active")
        assert sup.models["m-active"].in_flight == 1

        # Requesting m-incoming must NOT evict m-active; should time out with 503-equivalent error
        with pytest.raises(InsufficientMemoryBusyError) as exc_info:
            await sup.acquire_model_lease("m-incoming")
        assert exc_info.value.retry_after >= 1
        assert sup.models["m-active"].state == ModelState.READY
        assert sup.models["m-active"].in_flight == 1

        # Once active_lease is released, m-incoming can evict idle m-active and load cleanly
        await active_lease.release()
        incoming_lease = await sup.acquire_model_lease("m-incoming")
        await incoming_lease.release()
        assert sup.models["m-active"].state == ModelState.UNLOADED
        assert sup.models["m-incoming"].state == ModelState.READY
    finally:
        await sup.shutdown()


async def test_concurrent_load_lock_deduplication(tmp_path: Path) -> None:
    (p1,) = get_free_ports(1)
    cfg = make_test_config(
        tmp_path,
        models=[
            {
                "id": "slow-boot",
                "backend": "vllm_mlx",
                "source": "mock/slow",
                "estimated_memory_gb": 6.0,
                "capabilities": ["chat"],
                "port": p1,
                "env": {"MOCK_STARTUP_DELAY_S": "0.5"},
            }
        ],
    )

    sup = ProcessSupervisor(cfg, memory_monitor=make_healthy_memory_monitor())
    await sup.start()
    try:
        # Fire 8 concurrent acquisitions on the same unloaded model
        leases = await asyncio.gather(*(sup.acquire_model_lease("slow-boot") for _ in range(8)))
        assert len(leases) == 8
        assert sup.models["slow-boot"].load_count == 1
        assert sup.models["slow-boot"].in_flight == 8

        await asyncio.gather(*(lease.release() for lease in leases))
        assert sup.models["slow-boot"].in_flight == 0
    finally:
        await sup.shutdown()


async def test_crash_detection_and_backoff_recovery(tmp_path: Path) -> None:
    (p1,) = get_free_ports(1)
    cfg = make_test_config(
        tmp_path,
        global_overrides={"backoff_base_s": 0.2, "backoff_max_s": 1.0},
        models=[
            {
                "id": "crash-test",
                "backend": "vllm_mlx",
                "source": "mock/crash",
                "estimated_memory_gb": 4.0,
                "capabilities": ["chat"],
                "port": p1,
            }
        ],
    )

    sup = ProcessSupervisor(cfg, memory_monitor=make_healthy_memory_monitor())
    await sup.start()
    try:
        lease = await sup.acquire_model_lease("crash-test")
        pid = sup.models["crash-test"].proc.pid  # type: ignore[union-attr]
        await lease.release()

        # Simulate unexpected child crash
        os.kill(pid, signal.SIGKILL)
        for _ in range(25):
            if sup.models["crash-test"].state == ModelState.FAILED:
                break
            await asyncio.sleep(0.1)

        assert sup.models["crash-test"].state == ModelState.FAILED
        assert sup.models["crash-test"].reserved_gb == 0.0

        # Wait past short backoff and verify transparent respawn
        await asyncio.sleep(0.4)
        lease2 = await sup.acquire_model_lease("crash-test")
        await lease2.release()
        assert sup.models["crash-test"].state == ModelState.READY
        assert sup.models["crash-test"].load_count == 2
    finally:
        await sup.shutdown()
