"""Terminal concurrency limits, bounded waiting queues, and idempotent request leases."""

from __future__ import annotations

import asyncio
import math
import time
from dataclasses import dataclass
from typing import Awaitable, Callable


class ConcurrencyLimitError(Exception):
    """Raised when a bounded permit pool rejects a request (HTTP 429)."""

    def __init__(self, code: str, message: str, retry_after: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.retry_after = max(1, retry_after)


class BoundedPermitPool:
    """Async semaphore with a bounded waiting queue and dynamic Retry-After estimation."""

    def __init__(
        self,
        *,
        name: str,
        capacity: int,
        max_queue_size: int,
        queue_timeout_s: float,
    ) -> None:
        self.name = name
        self.capacity = max(1, capacity)
        self.max_queue_size = max(0, max_queue_size)
        self.queue_timeout_s = queue_timeout_s

        self._sem = asyncio.Semaphore(self.capacity)
        self._active = 0
        self._waiting = 0
        self._ewma_duration_s = 2.0
        self._rejected_total = 0

    @property
    def active(self) -> int:
        return self._active

    @property
    def waiting(self) -> int:
        return self._waiting

    @property
    def rejected_total(self) -> int:
        return self._rejected_total

    def retry_after_s(self) -> int:
        est = math.ceil(self._ewma_duration_s * (self._waiting + 1) / max(1, self.capacity))
        return max(1, min(30, est))

    async def acquire(self, timeout_override: float | None = None) -> float:
        """Acquire a permit or raise ConcurrencyLimitError (429). Returns acquired timestamp."""
        timeout = self.queue_timeout_s if timeout_override is None else timeout_override

        # Fast path: permit immediately available and nobody waiting ahead
        if self._active < self.capacity and self._waiting == 0:
            await self._sem.acquire()
            self._active += 1
            return time.monotonic()

        # Bounded queue overflow check
        if self._waiting >= self.max_queue_size:
            self._rejected_total += 1
            raise ConcurrencyLimitError(
                code="queue_full",
                message=(
                    f"Concurrency queue '{self.name}' is full "
                    f"(active={self._active}/{self.capacity}, queued={self._waiting}/{self.max_queue_size})."
                ),
                retry_after=self.retry_after_s(),
            )

        self._waiting += 1
        try:
            await asyncio.wait_for(self._sem.acquire(), timeout=timeout)
        except asyncio.TimeoutError:
            self._rejected_total += 1
            raise ConcurrencyLimitError(
                code="queue_timeout",
                message=(
                    f"Timed out after {timeout:.1f}s waiting for concurrency permit on '{self.name}'."
                ),
                retry_after=self.retry_after_s(),
            ) from None
        finally:
            self._waiting -= 1

        self._active += 1
        return time.monotonic()

    def release(self, acquired_at: float | None = None) -> None:
        """Release a previously acquired permit and update EWMA service duration."""
        if self._active > 0:
            self._active -= 1
        if acquired_at is not None:
            elapsed = max(0.05, time.monotonic() - acquired_at)
            self._ewma_duration_s = 0.7 * self._ewma_duration_s + 0.3 * elapsed
        self._sem.release()

    def snapshot(self) -> dict[str, int]:
        return {
            "capacity": self.capacity,
            "active": self._active,
            "waiting": self._waiting,
            "max_queue_size": self.max_queue_size,
            "rejected_total": self._rejected_total,
        }


@dataclass
class RequestLease:
    """Idempotent bundle of (model permit, supervisor model lease, global permit).

    Released in reverse canonical order: global -> model lease -> model permit.
    """

    model_id: str
    backend: str
    port: int
    source: str
    _release_global: Callable[[], None] | None = None
    _release_model_lease: Callable[[], Awaitable[None]] | None = None
    _release_model_permit: Callable[[], None] | None = None
    _released: bool = False

    async def release(self) -> None:
        if self._released:
            return
        self._released = True
        try:
            if self._release_model_lease is not None:
                await asyncio.shield(self._release_model_lease())
        finally:
            try:
                if self._release_global is not None:
                    self._release_global()
            finally:
                if self._release_model_permit is not None:
                    self._release_model_permit()


class ConcurrencyManager:
    """Coordinates global and per-model BoundedPermitPools."""

    def __init__(
        self,
        *,
        global_max_concurrent: int,
        max_queue_size: int,
        queue_timeout_s: float,
    ) -> None:
        self.global_pool = BoundedPermitPool(
            name="global",
            capacity=global_max_concurrent,
            max_queue_size=max_queue_size,
            queue_timeout_s=queue_timeout_s,
        )
        self._max_queue_size = max_queue_size
        self._queue_timeout_s = queue_timeout_s
        self._model_pools: dict[str, BoundedPermitPool] = {}

    def register_model(self, model_id: str, capacity: int) -> None:
        self._model_pools[model_id] = BoundedPermitPool(
            name=f"model:{model_id}",
            capacity=capacity,
            max_queue_size=self._max_queue_size,
            queue_timeout_s=self._queue_timeout_s,
        )

    def get_model_pool(self, model_id: str) -> BoundedPermitPool:
        return self._model_pools[model_id]

    @property
    def total_rejected_429(self) -> int:
        return self.global_pool.rejected_total + sum(
            p.rejected_total for p in self._model_pools.values()
        )

    def snapshot(self) -> dict[str, object]:
        return {
            "global": self.global_pool.snapshot(),
            "models": {mid: pool.snapshot() for mid, pool in self._model_pools.items()},
            "rejected_429_total": self.total_rejected_429,
        }
