"""macOS Apple Silicon unified memory telemetry and pre-launch footprint estimation."""

from __future__ import annotations

import asyncio
import math
import re
import time
from dataclasses import dataclass
from enum import IntEnum
from pathlib import Path
from typing import Awaitable, Callable

import psutil

from orchestrator.config import BackendType, KvCacheType, ModelProfile

_GIB = 1024**3
_KV_BYTES_PER_ELEM: dict[str, float] = {
    "f16": 2.0,
    "bf16": 2.0,
    "q8_0": 34.0 / 32.0,   # 1.0625 bytes/elem
    "q4_0": 18.0 / 32.0,   # 0.5625 bytes/elem
    "q4_1": 20.0 / 32.0,   # 0.6250 bytes/elem
    "iq4_nl": 18.0 / 32.0,
    "auto": 1.0625,
}


class PressureLevel(IntEnum):
    """macOS kern.memorystatus_vm_pressure_level values."""

    NORMAL = 1
    WARN = 2
    CRITICAL = 4


@dataclass(frozen=True)
class MemorySnapshot:
    """Point-in-time unified memory snapshot on macOS Apple Silicon."""

    timestamp: float
    total_gb: float
    page_size: int
    wired_gb: float
    compressed_gb: float
    app_gb: float
    reclaimable_gb: float
    psutil_available_gb: float
    free_pct: int
    pressure_level: PressureLevel
    metal_wired_limit_gb: float

    @property
    def live_headroom_gb(self) -> float:
        return max(0.0, min(self.reclaimable_gb, self.psutil_available_gb))

    def to_dict(self) -> dict[str, object]:
        return {
            "total_gb": round(self.total_gb, 2),
            "wired_gb": round(self.wired_gb, 2),
            "compressed_gb": round(self.compressed_gb, 2),
            "app_gb": round(self.app_gb, 2),
            "reclaimable_gb": round(self.reclaimable_gb, 2),
            "psutil_available_gb": round(self.psutil_available_gb, 2),
            "live_headroom_gb": round(self.live_headroom_gb, 2),
            "free_pct": self.free_pct,
            "pressure_level": self.pressure_level.name,
            "metal_wired_limit_gb": round(self.metal_wired_limit_gb, 2),
        }


@dataclass(frozen=True)
class MemoryEstimate:
    """Breakdown of estimated model memory footprint in GiB."""

    weights_gb: float
    kv_cache_gb: float
    overhead_gb: float

    @property
    def total_gb(self) -> float:
        return round(self.weights_gb + self.kv_cache_gb + self.overhead_gb, 3)


def estimate_kv_cache_gb(
    *,
    n_layers: int,
    n_kv_heads: int,
    head_dim: int,
    ctx_size: int,
    parallel_slots: int,
    kv_cache_type: KvCacheType,
    backend: BackendType,
) -> float:
    """Estimate KV cache footprint (GiB) across all concurrent slots."""
    b_kv = _KV_BYTES_PER_ELEM.get(kv_cache_type, 1.0625)
    f_frag = 1.02 if backend == "llama_server" else 1.10
    total_tokens = ctx_size * max(1, parallel_slots)
    raw_bytes = 2 * n_layers * n_kv_heads * head_dim * total_tokens * b_kv * f_frag
    return raw_bytes / _GIB


def estimate_overhead_gb(weights_gb: float, backend: BackendType) -> float:
    """Estimate Metal compute buffers, activation scratchpad, and runtime overhead."""
    if backend == "llama_server":
        if weights_gb < 1.5:
            return 0.35 + 0.05 * weights_gb
        return 0.60 + 0.08 * weights_gb
    return 1.20 + 0.10 * weights_gb


def estimate_model_memory_gb(
    profile: ModelProfile,
    *,
    n_layers: int = 32,
    n_kv_heads: int = 8,
    head_dim: int = 128,
) -> MemoryEstimate:
    """Estimate total memory footprint for a model profile.

    Uses local disk weights size if available, falling back to profile.weight_gb
    or profile.estimated_memory_gb.
    """
    weights_gb = profile.weight_gb
    if weights_gb is None:
        source_path = Path(profile.source).expanduser()
        if source_path.is_file():
            weights_gb = source_path.stat().st_size / _GIB
        elif source_path.is_dir():
            total_bytes = sum(
                p.stat().st_size
                for p in source_path.rglob("*")
                if p.is_file() and p.suffix in {".safetensors", ".gguf", ".bin"}
            )
            if total_bytes > 0:
                weights_gb = total_bytes / _GIB

    if weights_gb is None:
        # Derive conservative weights estimate from configured total if no local file/breakdown
        weights_gb = max(0.2, profile.estimated_memory_gb * 0.72)

    kv_gb = (
        profile.kv_cache_gb
        if profile.kv_cache_gb is not None
        else estimate_kv_cache_gb(
            n_layers=n_layers,
            n_kv_heads=n_kv_heads,
            head_dim=head_dim,
            ctx_size=profile.ctx_size,
            parallel_slots=profile.parallel_slots,
            kv_cache_type=profile.kv_cache_type,
            backend=profile.backend,
        )
    )
    overhead_gb = (
        profile.overhead_gb
        if profile.overhead_gb is not None
        else estimate_overhead_gb(weights_gb, profile.backend)
    )
    return MemoryEstimate(
        weights_gb=round(weights_gb, 3),
        kv_cache_gb=round(kv_gb, 3),
        overhead_gb=round(overhead_gb, 3),
    )


def get_process_group_rss_gb(pid: int) -> float:
    """Return total RSS (GiB) of a process and all its live children."""
    try:
        root = psutil.Process(pid)
        procs = [root, *root.children(recursive=True)]
        total_rss = 0
        for p in procs:
            try:
                total_rss += p.memory_info().rss
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
        return total_rss / _GIB
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        return 0.0


async def _run_cmd(cmd: list[str], timeout_s: float = 1.5) -> str:
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except (FileNotFoundError, OSError):
        return ""
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
        return stdout.decode("utf-8", errors="replace")
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()
        return ""
    except asyncio.CancelledError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()
        raise


def _parse_vm_stat(text: str) -> dict[str, int]:
    result: dict[str, int] = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, raw_val = line.split(":", 1)
        m = re.search(r"(\d+)", raw_val)
        if m:
            result[key.strip()] = int(m.group(1))
    return result


async def collect_macos_memory_snapshot() -> MemorySnapshot:
    """Collect non-root macOS unified memory & pressure telemetry."""
    vm = psutil.virtual_memory()
    total_gb = vm.total / _GIB
    psutil_avail_gb = vm.available / _GIB
    page_size = 16384
    pressure = PressureLevel.NORMAL
    metal_limit_gb = total_gb * 0.72
    wired_gb = 0.0
    compressed_gb = 0.0
    app_gb = 0.0
    free_pct = max(0, min(100, int(round((vm.available / max(1, vm.total)) * 100))))

    sysctl_out, vm_stat_out, mp_out = await asyncio.gather(
        _run_cmd(
            [
                "sysctl",
                "-n",
                "hw.memsize",
                "hw.pagesize",
                "kern.memorystatus_vm_pressure_level",
            ]
        ),
        _run_cmd(["vm_stat"]),
        _run_cmd(["memory_pressure", "-Q"]),
    )

    sysctl_lines = [line.strip() for line in sysctl_out.splitlines() if line.strip()]
    if len(sysctl_lines) >= 2:
        try:
            total_gb = int(sysctl_lines[0]) / _GIB
            page_size = int(sysctl_lines[1])
        except ValueError:
            pass
    if len(sysctl_lines) >= 3:
        try:
            raw_p = int(sysctl_lines[2])
            if raw_p in (1, 2, 4):
                pressure = PressureLevel(raw_p)
        except ValueError:
            pass

    wired_limit_out = await _run_cmd(["sysctl", "-n", "iogpu.wired_limit_mb"])
    try:
        wired_mb = int(wired_limit_out.strip())
        if wired_mb > 0:
            metal_limit_gb = wired_mb / 1024.0
        else:
            metal_limit_gb = total_gb * 0.72
    except ValueError:
        metal_limit_gb = total_gb * 0.72

    vm_stats = _parse_vm_stat(vm_stat_out)
    if vm_stats:
        wired_pages = vm_stats.get("Pages wired down", 0)
        compressed_pages = vm_stats.get("Pages occupied by compressor", 0)
        anon_pages = vm_stats.get("Anonymous pages", 0)
        purgeable_pages = vm_stats.get("Pages purgeable", 0)
        wired_gb = (wired_pages * page_size) / _GIB
        compressed_gb = (compressed_pages * page_size) / _GIB
        app_gb = (max(0, anon_pages - purgeable_pages) * page_size) / _GIB
        reclaimable_gb = max(0.0, total_gb - (wired_gb + compressed_gb + app_gb))
    else:
        reclaimable_gb = psutil_avail_gb

    mp_match = re.search(r"System-wide memory free percentage:\s*(\d+)%", mp_out)
    if mp_match:
        free_pct = int(mp_match.group(1))

    return MemorySnapshot(
        timestamp=time.monotonic(),
        total_gb=total_gb,
        page_size=page_size,
        wired_gb=wired_gb,
        compressed_gb=compressed_gb,
        app_gb=app_gb,
        reclaimable_gb=reclaimable_gb,
        psutil_available_gb=psutil_avail_gb,
        free_pct=free_pct,
        pressure_level=pressure,
        metal_wired_limit_gb=metal_limit_gb,
    )


class MemoryMonitor:
    """Cached async provider for macOS unified memory snapshots."""

    def __init__(
        self,
        *,
        ttl_s: float = 1.5,
        collector: Callable[[], Awaitable[MemorySnapshot]] | None = None,
    ) -> None:
        self._ttl_s = ttl_s
        self._collector = collector or collect_macos_memory_snapshot
        self._cached: MemorySnapshot | None = None
        self._lock = asyncio.Lock()

    async def snapshot(self, *, force: bool = False) -> MemorySnapshot:
        now = time.monotonic()
        if not force and self._cached is not None and (now - self._cached.timestamp) < self._ttl_s:
            return self._cached
        async with self._lock:
            now = time.monotonic()
            if not force and self._cached is not None and (now - self._cached.timestamp) < self._ttl_s:
                return self._cached
            self._cached = await self._collector()
            return self._cached

    def effective_ceiling_gb(self, configured_ceiling_gb: float, snapshot: MemorySnapshot) -> float:
        """Clamp configured ceiling against hardware Metal wired limit."""
        return min(configured_ceiling_gb, max(1.0, math.floor((snapshot.metal_wired_limit_gb - 0.25) * 10) / 10))
