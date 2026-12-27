"""Memory-aware process supervisor for vllm-mlx and llama-server child processes."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import os
import random
import shlex
import signal
import tempfile
import time
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import TextIO

import httpx
import psutil

from orchestrator.config import BackendBinaryConfig, ModelProfile, OrchestratorConfig
from orchestrator.memory import (
    MemoryMonitor,
    MemorySnapshot,
    PressureLevel,
    get_process_group_rss_gb,
)

logger = logging.getLogger("orchestrator.supervisor")


class SupervisorError(Exception):
    """Base supervisor error."""


class UnknownModelError(SupervisorError):
    """Requested model ID does not exist in config."""


class InsufficientMemoryBusyError(SupervisorError):
    """Memory ceiling cannot be satisfied because active models have in-flight requests (HTTP 503)."""

    def __init__(self, message: str, retry_after: int = 5) -> None:
        super().__init__(message)
        self.message = message
        self.retry_after = max(1, retry_after)


class BackendLoadError(SupervisorError):
    """Backend failed to start, crashed, or is in crash backoff (HTTP 502/503)."""

    def __init__(self, message: str, retry_after: int = 5, status_code: int = 502) -> None:
        super().__init__(message)
        self.message = message
        self.retry_after = max(1, retry_after)
        self.status_code = status_code


class ModelState(str, Enum):
    UNLOADED = "unloaded"
    STARTING = "loading"
    READY = "loaded"
    DRAINING = "draining"
    STOPPING = "evicting"
    FAILED = "error"


@dataclass
class ManagedModel:
    """Runtime state of a single declared model profile."""

    profile: ModelProfile
    state: ModelState = ModelState.UNLOADED
    proc: asyncio.subprocess.Process | None = None
    pgid: int | None = None
    log_handle: TextIO | None = None
    generation: int = 0
    in_flight: int = 0
    reserved_gb: float = 0.0
    observed_rss_gb: float = 0.0
    last_used_at: float = 0.0
    loaded_at: float = 0.0
    load_future: asyncio.Future[None] | None = None
    stop_future: asyncio.Future[None] | None = None
    drain_event: asyncio.Event = field(default_factory=asyncio.Event)
    consecutive_failures: int = 0
    backoff_until: float = 0.0
    last_error: str | None = None
    load_count: int = 0
    eviction_count: int = 0
    last_load_duration_ms: float = 0.0

    @property
    def model_id(self) -> str:
        return self.profile.id


@dataclass
class ModelLease:
    """Active lease on a loaded model; keeps in_flight > 0 until released."""

    supervisor: "ProcessSupervisor"
    model: ManagedModel
    generation: int
    _released: bool = False

    @property
    def model_id(self) -> str:
        return self.model.model_id

    @property
    def port(self) -> int:
        return self.model.profile.port

    @property
    def backend(self) -> str:
        return self.model.profile.backend

    @property
    def source(self) -> str:
        return self.model.profile.source

    async def release(self) -> None:
        if self._released:
            return
        self._released = True
        await self.supervisor._release_model_lease(self.model, self.generation)


def build_backend_command(
    profile: ModelProfile,
    backend_cfg: BackendBinaryConfig,
    global_idle_unload_s: int,
) -> list[str]:
    """Build exact subprocess argv for vllm-mlx or llama-server."""
    exe_parts = shlex.split(backend_cfg.executable)
    host = backend_cfg.default_host
    port = str(profile.port)

    if profile.backend == "vllm_mlx":
        cmd = [
            *exe_parts,
            "serve",
            profile.source,
            "--host",
            host,
            "--port",
            port,
            *backend_cfg.default_args,
        ]
        if "--max-num-seqs" not in backend_cfg.default_args and "--max-num-seqs" not in profile.extra_args:
            cmd.extend(["--max-num-seqs", str(profile.effective_max_concurrent)])
        cmd.extend(profile.extra_args)
        return cmd

    # llama_server: -c is total context across all -np slots
    total_ctx = profile.ctx_size * profile.parallel_slots
    cmd = [
        *exe_parts,
        "-m",
        os.path.expanduser(profile.source),
        "--host",
        host,
        "--port",
        port,
        "-c",
        str(total_ctx),
        "-np",
        str(profile.parallel_slots),
        *backend_cfg.default_args,
    ]
    existing = set(backend_cfg.default_args) | set(profile.extra_args)
    if (
        profile.kv_cache_type != "auto"
        and "-ctk" not in existing
        and "--cache-type-k" not in existing
    ):
        cmd.extend(["-ctk", profile.kv_cache_type])
    if (
        profile.kv_cache_type != "auto"
        and "-ctv" not in existing
        and "--cache-type-v" not in existing
    ):
        cmd.extend(["-ctv", profile.kv_cache_type])

    cmd.extend(profile.extra_args)
    return cmd


def _consume_future_exception(fut: asyncio.Future[None]) -> None:
    """Prevent 'Future exception was never retrieved' warnings on shared load futures."""
    if not fut.cancelled():
        with contextlib.suppress(BaseException):
            fut.exception()


class ProcessSupervisor:
    """Owns child process lifecycle, memory admission, eviction, and health monitoring."""

    def __init__(
        self,
        config: OrchestratorConfig,
        *,
        memory_monitor: MemoryMonitor | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.config = config
        self.memory_monitor = memory_monitor or MemoryMonitor()
        self._owns_client = http_client is None
        self._client = http_client or httpx.AsyncClient(
            timeout=httpx.Timeout(connect=2.0, read=5.0, write=5.0, pool=2.0)
        )

        self.models: dict[str, ManagedModel] = {
            m.id: ManagedModel(profile=m) for m in config.models
        }
        self._supervisor_lock = asyncio.Lock()
        self._admission_lock = asyncio.Lock()
        self._registry_lock = asyncio.Lock()
        self._memory_freed_cond = asyncio.Condition()

        self._shutting_down = False
        self._bg_tasks: set[asyncio.Task[None]] = set()
        self._stop_tasks: set[asyncio.Task[None]] = set()
        self._active_stop_tasks: dict[str, asyncio.Task[None]] = {}
        self._eviction_blocked_503_total = 0
        self._total_evictions = 0
        self._started_at = time.monotonic()

        self._log_dir = config.global_config.log_dir
        self._backends_log_dir = self._log_dir / "backends"
        self._children_registry_path = self._log_dir / "children.json"

    async def start(self) -> None:
        """Initialize log directories, reap any orphaned prior children, and start background loops."""
        self._log_dir.mkdir(parents=True, exist_ok=True)
        self._backends_log_dir.mkdir(parents=True, exist_ok=True)
        self._cleanup_orphaned_children()

        idle_task = asyncio.create_task(self._idle_reaper_loop(), name="supervisor-idle-reaper")
        health_task = asyncio.create_task(self._health_monitor_loop(), name="supervisor-health")
        self._bg_tasks.update({idle_task, health_task})

    def _launch_stop_task(self, m: ManagedModel, *, is_eviction: bool) -> asyncio.Task[None]:
        """Spawn a tracked termination task that is not cancelled during shutdown."""
        task = asyncio.create_task(
            self._terminate_model_process(m, is_eviction=is_eviction),
            name=f"stop-{m.model_id}",
        )
        self._stop_tasks.add(task)
        self._active_stop_tasks[m.model_id] = task

        def _cleanup(t: asyncio.Task[None], model_id: str = m.model_id) -> None:
            self._stop_tasks.discard(t)
            if self._active_stop_tasks.get(model_id) is t:
                self._active_stop_tasks.pop(model_id, None)

        task.add_done_callback(_cleanup)
        return task

    async def shutdown(self) -> None:
        """Gracefully drain and terminate all managed child process groups."""
        self._shutting_down = True
        async with self._memory_freed_cond:
            self._memory_freed_cond.notify_all()
        for task in list(self._bg_tasks):
            task.cancel()
        if self._bg_tasks:
            await asyncio.gather(*self._bg_tasks, return_exceptions=True)
            self._bg_tasks.clear()

        # Drain active models briefly
        drain_deadline = time.monotonic() + min(10.0, self.config.global_config.evict_timeout_s)
        async with self._supervisor_lock:
            active_models = [
                m
                for m in self.models.values()
                if m.state in {ModelState.READY, ModelState.STARTING, ModelState.DRAINING}
            ]
            for m in active_models:
                if m.state == ModelState.READY and m.in_flight > 0:
                    m.state = ModelState.DRAINING

        for m in active_models:
            remaining = max(0.0, drain_deadline - time.monotonic())
            if m.in_flight > 0 and remaining > 0:
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(m.drain_event.wait(), timeout=remaining)

        # Terminate all running children concurrently and fail any pending load futures
        async with self._supervisor_lock:
            for m in self.models.values():
                if m.load_future is not None and not m.load_future.done():
                    m.load_future.set_exception(
                        BackendLoadError("Orchestrator is shutting down.", retry_after=5, status_code=503)
                    )
                if m.proc is not None:
                    if m.state != ModelState.STOPPING:
                        m.state = ModelState.STOPPING
                        if m.stop_future is None or m.stop_future.done():
                            m.stop_future = asyncio.get_running_loop().create_future()
                        self._launch_stop_task(m, is_eviction=False)
                    elif m.model_id not in self._active_stop_tasks:
                        if m.stop_future is None or m.stop_future.done():
                            m.stop_future = asyncio.get_running_loop().create_future()
                        self._launch_stop_task(m, is_eviction=False)

        if self._stop_tasks:
            await asyncio.gather(*list(self._stop_tasks), return_exceptions=True)

        await self._persist_children_registry_async()
        if self._owns_client:
            await self._client.aclose()

    def _cleanup_orphaned_children(self) -> None:
        """Kill any leftover backend process groups recorded before a hard crash."""
        if not self._children_registry_path.exists():
            return
        try:
            records = json.loads(self._children_registry_path.read_text(encoding="utf-8"))
        except Exception:
            records = []
        for rec in records if isinstance(records, list) else []:
            pid = rec.get("pid")
            pgid = rec.get("pgid")
            recorded_ctime = rec.get("create_time")
            if not isinstance(pid, int) or not isinstance(pgid, int):
                continue
            try:
                proc = psutil.Process(pid)
                if recorded_ctime is None or abs(proc.create_time() - float(recorded_ctime)) < 2.0:
                    logger.warning("Reaping orphaned backend process group pgid=%s (pid=%s)", pgid, pid)
                    os.killpg(pgid, signal.SIGKILL)
            except (psutil.NoSuchProcess, ProcessLookupError, PermissionError):
                continue
        with contextlib.suppress(OSError):
            self._children_registry_path.write_text("[]", encoding="utf-8")

    def _write_children_registry(self, entries: list[tuple[str, int, int]]) -> None:
        records = []
        for model_id, pid, pgid in entries:
            try:
                ctime = psutil.Process(pid).create_time()
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
            records.append(
                {
                    "model_id": model_id,
                    "pid": pid,
                    "pgid": pgid,
                    "create_time": ctime,
                }
            )
        tmp_path: str | None = None
        try:
            self._children_registry_path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self._children_registry_path.parent,
                prefix=".children.",
                suffix=".tmp",
                delete=False,
            ) as tmp:
                tmp_path = tmp.name
                json.dump(records, tmp)
                tmp.flush()
            os.replace(tmp_path, self._children_registry_path)
            tmp_path = None
        except OSError:
            if tmp_path is not None:
                with contextlib.suppress(OSError):
                    os.unlink(tmp_path)

    def _persist_children_registry(self) -> None:
        entries = [
            (m.model_id, m.proc.pid, m.pgid)
            for m in self.models.values()
            if m.proc is not None and m.proc.pid and m.pgid
        ]
        self._write_children_registry(entries)

    async def _persist_children_registry_async(self) -> None:
        async with self._registry_lock:
            async with self._supervisor_lock:
                entries = [
                    (m.model_id, m.proc.pid, m.pgid)
                    for m in self.models.values()
                    if m.proc is not None and m.proc.pid and m.pgid
                ]
            await asyncio.to_thread(self._write_children_registry, entries)

    def _committed_memory_gb_locked(self) -> float:
        return sum(
            m.reserved_gb
            for m in self.models.values()
            if m.state in {ModelState.STARTING, ModelState.READY, ModelState.DRAINING, ModelState.STOPPING}
        )

    async def acquire_model_lease(self, model_id: str) -> ModelLease:
        """Ensure model is loaded (evicting idle models if needed) and return an active lease."""
        if self._shutting_down:
            raise BackendLoadError("Orchestrator is shutting down.", retry_after=5, status_code=503)
        if model_id not in self.models:
            raise UnknownModelError(f"Unknown model: '{model_id}'")

        while True:
            wait_future: asyncio.Future[None] | None = None
            async with self._supervisor_lock:
                if self._shutting_down:
                    raise BackendLoadError(
                        "Orchestrator is shutting down.", retry_after=5, status_code=503
                    )
                m = self.models[model_id]
                if m.state == ModelState.READY:
                    m.in_flight += 1
                    m.last_used_at = time.monotonic()
                    m.drain_event.clear()
                    return ModelLease(supervisor=self, model=m, generation=m.generation)

                if m.state == ModelState.STARTING and m.load_future is not None:
                    wait_future = m.load_future
                elif m.state == ModelState.STOPPING and m.stop_future is not None:
                    wait_future = m.stop_future
                elif m.state == ModelState.DRAINING:
                    raise BackendLoadError(
                        f"Model '{model_id}' is draining.", retry_after=3, status_code=503
                    )
                elif m.state == ModelState.FAILED and time.monotonic() < m.backoff_until:
                    retry = max(1, math.ceil(m.backoff_until - time.monotonic()))
                    raise BackendLoadError(
                        f"Model '{model_id}' is in crash backoff ({m.last_error or 'recent failure'}).",
                        retry_after=retry,
                        status_code=503,
                    )

            if wait_future is not None:
                await asyncio.shield(wait_future)
                continue

            await self._admit_and_start(model_id)

    async def _release_model_lease(self, m: ManagedModel, generation: int) -> None:
        notify = False
        async with self._supervisor_lock:
            if m.generation == generation and m.in_flight > 0:
                m.in_flight -= 1
                m.last_used_at = time.monotonic()
                if m.in_flight == 0:
                    m.drain_event.set()
                    notify = True
        if notify:
            async with self._memory_freed_cond:
                self._memory_freed_cond.notify_all()

    async def _admit_and_start(self, model_id: str) -> None:
        """Reserve unified memory (evicting idle models if needed) and spawn backend."""
        g = self.config.global_config
        req_model = self.models[model_id]
        req_est = req_model.profile.estimated_memory_gb
        wait_deadline = time.monotonic() + g.evict_timeout_s
        force_snapshot = False
        load_fut: asyncio.Future[None] | None = None

        while True:
            snapshot = await self.memory_monitor.snapshot(force=force_snapshot)
            force_snapshot = False
            if snapshot.pressure_level == PressureLevel.CRITICAL or snapshot.free_pct < 15:
                self._eviction_blocked_503_total += 1
                raise InsufficientMemoryBusyError(
                    f"macOS memory pressure is {snapshot.pressure_level.name} "
                    f"(free={snapshot.free_pct}%); refusing to spawn '{model_id}'.",
                    retry_after=5,
                )

            ceiling = self.memory_monitor.effective_ceiling_gb(g.memory_ceiling_gb, snapshot)
            wait_step = 1.0

            async with self._admission_lock:
                # Re-check if another waiter already started/loaded this model or it is draining/in backoff
                async with self._supervisor_lock:
                    if self._shutting_down:
                        raise BackendLoadError(
                            "Orchestrator is shutting down.", retry_after=5, status_code=503
                        )
                    m = self.models[model_id]
                    if m.state in {
                        ModelState.READY,
                        ModelState.STARTING,
                        ModelState.STOPPING,
                        ModelState.DRAINING,
                    }:
                        return
                    if m.state == ModelState.FAILED and time.monotonic() < m.backoff_until:
                        return

                    committed = self._committed_memory_gb_locked()
                    budget_deficit = (committed + req_est) - ceiling
                    pressure_deficit = 0.0
                    if snapshot.pressure_level == PressureLevel.WARN:
                        pressure_deficit = max(0.0, (req_est + 1.5) - snapshot.live_headroom_gb)
                    needed = max(budget_deficit, pressure_deficit)

                    if needed <= 0.0:
                        # Reserve memory and launch supervisor-owned spawn task before releasing locks
                        m.generation += 1
                        m.state = ModelState.STARTING
                        m.reserved_gb = req_est
                        m.last_error = None
                        m.load_future = asyncio.get_running_loop().create_future()
                        m.load_future.add_done_callback(_consume_future_exception)
                        m.drain_event.set()
                        gen = m.generation
                        load_fut = m.load_future
                        spawn_task = asyncio.create_task(
                            self._spawn_and_wait_ready(req_model, gen, load_fut),
                            name=f"spawn-{req_model.model_id}-{gen}",
                        )
                        self._bg_tasks.add(spawn_task)
                        spawn_task.add_done_callback(self._bg_tasks.discard)
                        break

                    # Select idle, non-pinned victims past min_residency_s: lowest priority first, then LRU
                    now = time.monotonic()
                    idle_victims = [
                        v
                        for v in self.models.values()
                        if v.model_id != model_id
                        and v.state == ModelState.READY
                        and v.in_flight == 0
                        and not v.profile.pinned
                        and (now - v.loaded_at) >= g.min_residency_s
                    ]
                    idle_victims.sort(key=lambda v: (v.profile.priority, v.last_used_at))

                    chosen: list[ManagedModel] = []
                    freed = 0.0
                    for v in idle_victims:
                        chosen.append(v)
                        freed += v.reserved_gb
                        if freed >= needed:
                            break

                    if freed >= needed:
                        victims_stop_tasks: list[asyncio.Task[None]] = []
                        for v in chosen:
                            v.state = ModelState.STOPPING
                            v.stop_future = asyncio.get_running_loop().create_future()
                            victims_stop_tasks.append(self._launch_stop_task(v, is_eviction=True))
                        can_wait_for_busy = False
                    else:
                        victims_stop_tasks = []
                        reclaimable = sum(
                            v.reserved_gb
                            for v in self.models.values()
                            if v.model_id != model_id
                            and v.state
                            in {
                                ModelState.READY,
                                ModelState.STARTING,
                                ModelState.DRAINING,
                                ModelState.STOPPING,
                            }
                            and not v.profile.pinned
                        )
                        can_wait_for_busy = reclaimable >= needed
                        protected_waits = [
                            g.min_residency_s - (now - v.loaded_at)
                            for v in self.models.values()
                            if v.model_id != model_id
                            and v.state == ModelState.READY
                            and v.in_flight == 0
                            and not v.profile.pinned
                            and (now - v.loaded_at) < g.min_residency_s
                        ]
                        if protected_waits:
                            wait_step = max(0.05, min(min(protected_waits), 1.0))

                if victims_stop_tasks:
                    # Stop chosen victims while still holding _admission_lock so headroom isn't stolen
                    await asyncio.gather(
                        *(asyncio.shield(t) for t in victims_stop_tasks),
                        return_exceptions=True,
                    )
                    # Force a fresh memory snapshot on the next iteration
                    force_snapshot = True
                    continue

            # Released _admission_lock: cannot satisfy memory with idle models right now
            remaining = wait_deadline - time.monotonic()
            if not can_wait_for_busy or remaining <= 0:
                self._eviction_blocked_503_total += 1
                raise InsufficientMemoryBusyError(
                    f"Cannot load '{model_id}' ({req_est:.2f} GB): active models with in-flight "
                    f"requests occupy unified memory ceiling ({ceiling:.2f} GB).",
                    retry_after=5,
                )

            async with self._memory_freed_cond:
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(
                        self._memory_freed_cond.wait(),
                        timeout=min(remaining, wait_step),
                    )

        # Await the supervisor-owned startup task without allowing caller cancellation to abort it
        assert load_fut is not None
        await asyncio.shield(load_fut)

    async def _spawn_and_wait_ready(
        self,
        m: ManagedModel,
        generation: int,
        load_fut: asyncio.Future[None],
    ) -> None:
        t0 = time.monotonic()
        g = self.config.global_config
        backend_cfg = self.config.get_backend_config(m.profile.backend)
        cmd = build_backend_command(m.profile, backend_cfg, g.idle_unload_s)
        env = {**os.environ, **backend_cfg.env, **m.profile.env}

        log_path = self._backends_log_dir / f"{m.model_id.replace('/', '_')}.log"
        log_handle: TextIO | None = None
        proc: asyncio.subprocess.Process | None = None
        try:
            log_handle = open(log_path, "ab")
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdout=log_handle,
                    stderr=log_handle,
                    env=env,
                    start_new_session=True,
                )
            except Exception as exc:
                log_handle.close()
                log_handle = None
                err = BackendLoadError(f"Failed to spawn '{m.model_id}': {exc}", status_code=502)
                await self._fail_starting_model(m, generation, load_fut, str(exc), err)
                return

            pgid = proc.pid
            async with self._supervisor_lock:
                m.proc = proc
                m.pgid = pgid
                m.log_handle = log_handle
                log_handle = None
            await self._persist_children_registry_async()

            watcher = asyncio.create_task(
                self._watch_process(m, proc, generation),
                name=f"watch-{m.model_id}-{generation}",
            )
            self._bg_tasks.add(watcher)
            watcher.add_done_callback(self._bg_tasks.discard)

            # Health poll until ready or timeout / early exit
            deadline = time.monotonic() + g.load_timeout_s
            ready = False
            last_reason = "health check timed out"
            while time.monotonic() < deadline:
                if proc.returncode is not None:
                    last_reason = f"process exited early with code {proc.returncode}"
                    break
                ok, reason = await self._probe_health(m)
                if ok:
                    ready = True
                    break
                last_reason = reason
                await asyncio.sleep(g.startup_poll_interval_s)

            if ready:
                observed_rss = await asyncio.to_thread(get_process_group_rss_gb, proc.pid)
                now = time.monotonic()
                transitioned = False
                async with self._supervisor_lock:
                    if m.generation == generation and m.state == ModelState.STARTING:
                        if proc.returncode is not None:
                            last_reason = f"process exited early with code {proc.returncode}"
                        else:
                            m.state = ModelState.READY
                            m.loaded_at = now
                            m.last_used_at = now
                            m.load_count += 1
                            m.last_load_duration_ms = (now - t0) * 1000.0
                            m.observed_rss_gb = observed_rss
                            if m.observed_rss_gb > m.reserved_gb * 1.10:
                                logger.warning(
                                    "Model '%s' RSS (%.2f GB) exceeded estimate (%.2f GB); ratcheting reservation.",
                                    m.model_id,
                                    m.observed_rss_gb,
                                    m.reserved_gb,
                                )
                                m.reserved_gb = m.observed_rss_gb
                            if not load_fut.done():
                                load_fut.set_result(None)
                            transitioned = True
                    else:
                        return
                if transitioned:
                    return

            # Startup failed or timed out: terminate process group and fail waiters
            err = BackendLoadError(
                f"Model '{m.model_id}' failed to become ready: {last_reason}",
                retry_after=5,
                status_code=502,
            )
            await self._terminate_model_process(m, is_eviction=False)
            await self._fail_starting_model(m, generation, load_fut, last_reason, err)
        except BaseException as exc:
            if proc is not None and m.proc is None:
                async with self._supervisor_lock:
                    if m.proc is None:
                        m.proc = proc
                        m.pgid = proc.pid
                        if log_handle is not None and m.log_handle is None:
                            m.log_handle = log_handle
                            log_handle = None
            if log_handle is not None:
                with contextlib.suppress(OSError):
                    log_handle.close()
            if isinstance(exc, asyncio.CancelledError) and self._shutting_down:
                reason = "Orchestrator is shutting down."
                err = BackendLoadError(reason, retry_after=5, status_code=503)
            elif isinstance(exc, BackendLoadError):
                reason = exc.message
                err = exc
            else:
                reason = str(exc) or type(exc).__name__
                err = BackendLoadError(
                    f"Model '{m.model_id}' failed during startup: {reason}",
                    retry_after=5,
                    status_code=502,
                )
            with contextlib.suppress(Exception):
                await self._terminate_model_process(m, is_eviction=False)
            with contextlib.suppress(Exception):
                await self._fail_starting_model(m, generation, load_fut, reason, err)
            if isinstance(exc, asyncio.CancelledError):
                raise

    async def _fail_starting_model(
        self,
        m: ManagedModel,
        generation: int,
        load_fut: asyncio.Future[None],
        reason: str,
        exc: Exception,
    ) -> None:
        g = self.config.global_config
        async with self._supervisor_lock:
            if m.generation == generation:
                m.state = ModelState.FAILED
                m.reserved_gb = 0.0
                m.observed_rss_gb = 0.0
                m.last_error = reason
                m.consecutive_failures += 1
                delay = min(g.backoff_max_s, g.backoff_base_s * (2 ** (m.consecutive_failures - 1)))
                m.backoff_until = time.monotonic() + delay * random.uniform(0.8, 1.2)
                if not load_fut.done():
                    load_fut.set_exception(exc)
        async with self._memory_freed_cond:
            self._memory_freed_cond.notify_all()

    async def _probe_health(self, m: ManagedModel) -> tuple[bool, str]:
        backend_cfg = self.config.get_backend_config(m.profile.backend)
        base = f"http://{backend_cfg.default_host}:{m.profile.port}"
        health_url = f"{base}{backend_cfg.health_path}"
        try:
            resp = await self._client.get(health_url, timeout=2.0)
            if resp.status_code != 200:
                return False, f"HTTP {resp.status_code} on {backend_cfg.health_path}"
            if m.profile.backend == "llama_server":
                try:
                    data = resp.json()
                    if isinstance(data, dict) and data.get("status") not in (None, "ok"):
                        return False, f"llama-server status={data.get('status')}"
                except ValueError:
                    pass
            return True, "ok"
        except Exception as exc:
            return False, str(exc)

    async def _terminate_model_process(self, m: ManagedModel, *, is_eviction: bool) -> None:
        """Gracefully stop a backend process group (SIGTERM -> wait -> SIGKILL)."""
        proc = m.proc
        pgid = m.pgid
        g = self.config.global_config

        if proc is not None and proc.returncode is None and pgid is not None:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(pgid, signal.SIGTERM)
            try:
                await asyncio.wait_for(proc.wait(), timeout=g.evict_timeout_s)
            except asyncio.TimeoutError:
                logger.warning("Model '%s' did not exit on SIGTERM; sending SIGKILL.", m.model_id)
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(pgid, signal.SIGKILL)
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(proc.wait(), timeout=5.0)

        async with self._supervisor_lock:
            if m.log_handle is not None:
                with contextlib.suppress(OSError):
                    m.log_handle.close()
                m.log_handle = None
            m.proc = None
            m.pgid = None
            m.reserved_gb = 0.0
            m.observed_rss_gb = 0.0
            if m.state == ModelState.STOPPING:
                m.state = ModelState.UNLOADED
            if is_eviction:
                m.eviction_count += 1
                self._total_evictions += 1
            if m.stop_future is not None and not m.stop_future.done():
                m.stop_future.set_result(None)
            if self._shutting_down and m.load_future is not None and not m.load_future.done():
                m.load_future.set_exception(
                    BackendLoadError("Orchestrator is shutting down.", retry_after=5, status_code=503)
                )

        await self._persist_children_registry_async()
        async with self._memory_freed_cond:
            self._memory_freed_cond.notify_all()

    async def _watch_process(
        self,
        m: ManagedModel,
        proc: asyncio.subprocess.Process,
        generation: int,
    ) -> None:
        """Detect unexpected child process crashes and apply bounded exponential backoff."""
        returncode = await proc.wait()
        g = self.config.global_config
        unexpected = False
        async with self._supervisor_lock:
            if m.generation != generation:
                return
            if m.state in {ModelState.READY, ModelState.DRAINING}:
                unexpected = True
                m.state = ModelState.FAILED
                m.proc = None
                m.pgid = None
                m.reserved_gb = 0.0
                m.observed_rss_gb = 0.0
                if m.log_handle is not None:
                    with contextlib.suppress(OSError):
                        m.log_handle.close()
                    m.log_handle = None
                m.last_error = f"Process exited unexpectedly with code {returncode}"
                m.consecutive_failures += 1
                delay = min(g.backoff_max_s, g.backoff_base_s * (2 ** (m.consecutive_failures - 1)))
                m.backoff_until = time.monotonic() + delay * random.uniform(0.8, 1.2)
                logger.error("Model '%s' crashed (rc=%s); backoff %.1fs", m.model_id, returncode, delay)

        if unexpected:
            await self._persist_children_registry_async()
            async with self._memory_freed_cond:
                self._memory_freed_cond.notify_all()

    async def _idle_reaper_loop(self) -> None:
        g = self.config.global_config
        while not self._shutting_down:
            await asyncio.sleep(min(2.0, g.health_poll_interval_s))
            now = time.monotonic()
            stop_tasks: list[asyncio.Task[None]] = []
            async with self._supervisor_lock:
                for m in self.models.values():
                    if m.state != ModelState.READY or m.in_flight > 0 or m.profile.pinned:
                        continue
                    keep_alive = (
                        g.idle_unload_s if m.profile.keep_alive_s is None else m.profile.keep_alive_s
                    )
                    if keep_alive <= 0:
                        continue
                    if (now - m.last_used_at) >= keep_alive:
                        m.state = ModelState.STOPPING
                        m.stop_future = asyncio.get_running_loop().create_future()
                        stop_tasks.append(self._launch_stop_task(m, is_eviction=False))
            if stop_tasks:
                await asyncio.gather(
                    *(asyncio.shield(t) for t in stop_tasks),
                    return_exceptions=True,
                )

    async def _health_monitor_loop(self) -> None:
        g = self.config.global_config
        while not self._shutting_down:
            await asyncio.sleep(g.health_poll_interval_s)
            now = time.monotonic()
            async with self._supervisor_lock:
                ready_models = [m for m in self.models.values() if m.state == ModelState.READY]
            for m in ready_models:
                if m.proc is not None and m.proc.pid:
                    rss = await asyncio.to_thread(get_process_group_rss_gb, m.proc.pid)
                    async with self._supervisor_lock:
                        if m.state == ModelState.READY:
                            m.observed_rss_gb = rss
                            if rss > m.reserved_gb * 1.10:
                                m.reserved_gb = rss
                            if m.consecutive_failures > 0 and (now - m.loaded_at) >= 60.0:
                                m.consecutive_failures = 0

    async def status_snapshot(self) -> dict[str, object]:
        mem_snap: MemorySnapshot = await self.memory_monitor.snapshot()
        now = time.monotonic()
        g = self.config.global_config
        effective_ceiling = self.memory_monitor.effective_ceiling_gb(g.memory_ceiling_gb, mem_snap)
        async with self._supervisor_lock:
            committed = self._committed_memory_gb_locked()
            models_list = []
            for m in self.models.values():
                idle_s = (
                    round(max(0.0, now - m.last_used_at), 1)
                    if m.state == ModelState.READY and m.in_flight == 0
                    else 0.0
                )
                models_list.append(
                    {
                        "id": m.model_id,
                        "backend": m.profile.backend,
                        "state": m.state.value,
                        "port": m.profile.port,
                        "pid": m.proc.pid if m.proc is not None else None,
                        "estimated_memory_gb": m.profile.estimated_memory_gb,
                        "reserved_gb": round(m.reserved_gb, 2),
                        "rss_gb": round(m.observed_rss_gb, 3),
                        "in_flight": m.in_flight,
                        "idle_s": idle_s,
                        "priority": m.profile.priority,
                        "capabilities": list(m.profile.capabilities),
                        "load_count": m.load_count,
                        "eviction_count": m.eviction_count,
                        "last_load_duration_ms": round(m.last_load_duration_ms, 1),
                        "last_error": m.last_error,
                    }
                )
        return {
            "uptime_s": round(now - self._started_at, 1),
            "memory": {
                "ceiling_gb": g.memory_ceiling_gb,
                "effective_ceiling_gb": effective_ceiling,
                "os_reserve_gb": g.os_reserve_gb,
                "committed_gb": round(committed, 2),
                "headroom_gb": round(max(0.0, effective_ceiling - committed), 2),
                "host": mem_snap.to_dict(),
            },
            "evictions_total": self._total_evictions,
            "eviction_blocked_503_total": self._eviction_blocked_503_total,
            "models": models_list,
        }
