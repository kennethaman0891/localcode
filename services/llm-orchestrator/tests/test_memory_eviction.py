"""Tests for memory admission control, co-residency, priority+LRU eviction, and idle unload."""

from __future__ import annotations

import asyncio
from pathlib import Path

from orchestrator.supervisor import ModelState, ProcessSupervisor
from tests.conftest import get_free_ports, make_healthy_memory_monitor, make_test_config


async def test_coresident_models_and_priority_lru_eviction(tmp_path: Path) -> None:
    p_primary, p_fast, p_embed, p_heavy = get_free_ports(4)
    cfg = make_test_config(
        tmp_path,
        global_overrides={"memory_ceiling_gb": 16.5},
        models=[
            {
                "id": "primary-9b",
                "backend": "vllm_mlx",
                "source": "mock/9b",
                "estimated_memory_gb": 7.2,
                "capabilities": ["chat", "coding"],
                "priority": 80,
                "port": p_primary,
                "parallel_slots": 2,
                "max_concurrent_requests": 2,
            },
            {
                "id": "fast-3b",
                "backend": "vllm_mlx",
                "source": "mock/3b",
                "estimated_memory_gb": 2.5,
                "capabilities": ["chat"],
                "priority": 50,
                "port": p_fast,
                "parallel_slots": 2,
                "max_concurrent_requests": 2,
            },
            {
                "id": "embed-small",
                "backend": "llama_server",
                "source": "mock/embed.gguf",
                "estimated_memory_gb": 0.8,
                "capabilities": ["embeddings"],
                "priority": 95,
                "keep_alive_s": 0,
                "port": p_embed,
                "parallel_slots": 2,
            },
            {
                "id": "heavy-14b",
                "backend": "llama_server",
                "source": "mock/14b.gguf",
                "estimated_memory_gb": 11.8,
                "capabilities": ["chat", "coding"],
                "priority": 40,
                "port": p_heavy,
                "parallel_slots": 1,
            },
        ],
    )

    sup = ProcessSupervisor(cfg, memory_monitor=make_healthy_memory_monitor())
    await sup.start()
    try:
        # 1. Co-resident tier: 7.2 + 2.5 + 0.8 = 10.5 GB <= 16.5 GB (all 3 stay loaded)
        for mid in ("primary-9b", "fast-3b", "embed-small"):
            lease = await sup.acquire_model_lease(mid)
            await lease.release()

        assert sup.models["primary-9b"].state == ModelState.READY
        assert sup.models["fast-3b"].state == ModelState.READY
        assert sup.models["embed-small"].state == ModelState.READY

        # 2. Loading heavy-14b (11.8 GB) needs 10.5 + 11.8 - 16.5 = 5.8 GB freed.
        # Lowest priority is fast-3b (50, 2.5 GB), then primary-9b (80, 7.2 GB).
        # embed-small (priority 95, 0.8 GB) MUST survive eviction!
        lease_heavy = await sup.acquire_model_lease("heavy-14b")
        await lease_heavy.release()

        assert sup.models["heavy-14b"].state == ModelState.READY
        assert sup.models["fast-3b"].state == ModelState.UNLOADED
        assert sup.models["primary-9b"].state == ModelState.UNLOADED
        assert sup.models["embed-small"].state == ModelState.READY
        assert sup.models["fast-3b"].eviction_count == 1
        assert sup.models["primary-9b"].eviction_count == 1
    finally:
        await sup.shutdown()


async def test_lru_tiebreak_and_idle_unloading(tmp_path: Path) -> None:
    p1, p2, p3 = get_free_ports(3)
    cfg = make_test_config(
        tmp_path,
        global_overrides={"memory_ceiling_gb": 10.0, "health_poll_interval_s": 0.3},
        models=[
            {
                "id": "m-old",
                "backend": "vllm_mlx",
                "source": "mock/old",
                "estimated_memory_gb": 5.0,
                "capabilities": ["chat"],
                "priority": 50,
                "keep_alive_s": 1,
                "port": p1,
            },
            {
                "id": "m-new",
                "backend": "vllm_mlx",
                "source": "mock/new",
                "estimated_memory_gb": 5.0,
                "capabilities": ["chat"],
                "priority": 50,
                "keep_alive_s": 1,
                "port": p2,
            },
            {
                "id": "m-third",
                "backend": "vllm_mlx",
                "source": "mock/third",
                "estimated_memory_gb": 5.0,
                "capabilities": ["chat"],
                "priority": 50,
                "keep_alive_s": 1,
                "port": p3,
            },
        ],
    )

    sup = ProcessSupervisor(cfg, memory_monitor=make_healthy_memory_monitor())
    await sup.start()
    try:
        l1 = await sup.acquire_model_lease("m-old")
        await l1.release()
        await asyncio.sleep(0.05)
        l2 = await sup.acquire_model_lease("m-new")
        await l2.release()

        # Equal priority (50): m-old is LRU so it must be evicted for m-third
        l3 = await sup.acquire_model_lease("m-third")
        await l3.release()
        assert sup.models["m-old"].state == ModelState.UNLOADED
        assert sup.models["m-new"].state == ModelState.READY
        assert sup.models["m-third"].state == ModelState.READY

        # Wait for idle reaper (keep_alive_s=1) to unload both
        for _ in range(30):
            if (
                sup.models["m-new"].state == ModelState.UNLOADED
                and sup.models["m-third"].state == ModelState.UNLOADED
            ):
                break
            await asyncio.sleep(0.2)

        assert sup.models["m-new"].state == ModelState.UNLOADED
        assert sup.models["m-third"].state == ModelState.UNLOADED
    finally:
        await sup.shutdown()
