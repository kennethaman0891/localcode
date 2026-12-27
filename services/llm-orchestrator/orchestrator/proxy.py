"""Unified OpenAI + Anthropic-compatible routing proxy with SSE disconnect cleanup and metrics."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Awaitable, Callable

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse

from orchestrator.concurrency import ConcurrencyLimitError, ConcurrencyManager, RequestLease
from orchestrator.config import Capability, ModelProfile, OrchestratorConfig
from orchestrator.memory import MemoryMonitor
from orchestrator.supervisor import (
    BackendLoadError,
    InsufficientMemoryBusyError,
    ModelLease,
    ProcessSupervisor,
    UnknownModelError,
)

logger = logging.getLogger("orchestrator.proxy")


class _ManagedStreamingResponse(StreamingResponse):
    """StreamingResponse that guarantees async cleanup even if iteration never starts."""

    def __init__(
        self,
        content: AsyncIterator[bytes],
        *,
        on_cleanup: Callable[[], Awaitable[None]],
        **kwargs: Any,
    ) -> None:
        super().__init__(content, **kwargs)
        self._on_cleanup = on_cleanup

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._on_cleanup()


@dataclass
class ModelMetrics:
    requests_total: int = 0
    errors_total: int = 0
    ttft_samples_ms: deque[float] = field(default_factory=lambda: deque(maxlen=100))
    latency_samples_ms: deque[float] = field(default_factory=lambda: deque(maxlen=100))
    tps_samples: deque[float] = field(default_factory=lambda: deque(maxlen=100))

    def record(
        self,
        *,
        latency_ms: float,
        ttft_ms: float | None = None,
        tokens_per_sec: float | None = None,
        error: bool = False,
    ) -> None:
        self.requests_total += 1
        if error:
            self.errors_total += 1
        self.latency_samples_ms.append(latency_ms)
        if ttft_ms is not None:
            self.ttft_samples_ms.append(ttft_ms)
        if tokens_per_sec is not None:
            self.tps_samples.append(tokens_per_sec)

    @staticmethod
    def _summary(samples: deque[float]) -> dict[str, float | None]:
        if not samples:
            return {"last": None, "avg": None, "p95": None}
        ordered = sorted(samples)
        p95_idx = min(len(ordered) - 1, int(len(ordered) * 0.95))
        return {
            "last": round(samples[-1], 2),
            "avg": round(sum(ordered) / len(ordered), 2),
            "p95": round(ordered[p95_idx], 2),
        }

    def to_dict(self) -> dict[str, object]:
        return {
            "requests_total": self.requests_total,
            "errors_total": self.errors_total,
            "latency_ms": self._summary(self.latency_samples_ms),
            "ttft_ms": self._summary(self.ttft_samples_ms),
            "tokens_per_sec": self._summary(self.tps_samples),
        }


class MetricsRegistry:
    """In-memory aggregate metrics for /orchestrator/metrics."""

    def __init__(self, model_ids: list[str]) -> None:
        self._by_model: dict[str, ModelMetrics] = {mid: ModelMetrics() for mid in model_ids}

    def get(self, model_id: str) -> ModelMetrics:
        if model_id not in self._by_model:
            self._by_model[model_id] = ModelMetrics()
        return self._by_model[model_id]

    def to_dict(self, supervisor_status: dict[str, Any], concurrency_status: dict[str, Any]) -> dict[str, object]:
        return {
            "evictions_total": supervisor_status["evictions_total"],
            "eviction_blocked_503_total": supervisor_status["eviction_blocked_503_total"],
            "queue_rejected_429_total": concurrency_status["rejected_429_total"],
            "models": {mid: m.to_dict() for mid, m in self._by_model.items()},
        }

    def to_prometheus(self, supervisor_status: dict[str, Any], concurrency_status: dict[str, Any]) -> str:
        lines = [
            "# HELP orchestrator_evictions_total Total model evictions triggered by memory pressure or ceiling",
            "# TYPE orchestrator_evictions_total counter",
            f"orchestrator_evictions_total {supervisor_status['evictions_total']}",
            "# HELP orchestrator_eviction_blocked_503_total Requests rejected with 503 due to busy in-flight models",
            "# TYPE orchestrator_eviction_blocked_503_total counter",
            f"orchestrator_eviction_blocked_503_total {supervisor_status['eviction_blocked_503_total']}",
            "# HELP orchestrator_queue_rejected_429_total Requests rejected with 429 due to concurrency queue limits",
            "# TYPE orchestrator_queue_rejected_429_total counter",
            f"orchestrator_queue_rejected_429_total {concurrency_status['rejected_429_total']}",
        ]
        for mid, m in self._by_model.items():
            label = f'model="{mid}"'
            lines.append(f"orchestrator_requests_total{{{label}}} {m.requests_total}")
            lines.append(f"orchestrator_errors_total{{{label}}} {m.errors_total}")
            if m.ttft_samples_ms:
                lines.append(f"orchestrator_ttft_last_ms{{{label}}} {m.ttft_samples_ms[-1]:.2f}")
            if m.tps_samples:
                lines.append(f"orchestrator_tokens_per_sec_last{{{label}}} {m.tps_samples[-1]:.2f}")
        return "\n".join(lines) + "\n"


def resolve_candidate_models(
    config: OrchestratorConfig,
    headers: dict[str, str],
    body_model: str | None,
    default_capability: Capability,
) -> list[ModelProfile]:
    """Resolve ordered candidate ModelProfiles according to routing precedence."""
    lower_headers = {k.lower(): v for k, v in headers.items()}

    # 1. Explicit X-Orchestrator-Model header (no fallback)
    explicit = lower_headers.get("x-orchestrator-model")
    if explicit:
        profile = config.get_model(explicit)
        if profile is None:
            raise UnknownModelError(f"Unknown model in X-Orchestrator-Model header: '{explicit}'")
        return [profile]

    # 2. Declarative header route rules
    for rule in config.routes:
        if rule.match.header:
            if all(
                lower_headers.get(hk.lower()) == hv
                for hk, hv in rule.match.header.items()
            ):
                return _expand_rule(config, rule.target_model, rule.fallback_models)

    # 3. Exact model ID in request body
    if body_model:
        exact = config.get_model(body_model)
        if exact is not None:
            return [exact]

        # 4. Alias route rules
        for rule in config.routes:
            if rule.match.alias == body_model:
                return _expand_rule(config, rule.target_model, rule.fallback_models)

    # 5. Capability route rules (explicit header or endpoint default)
    cap = lower_headers.get("x-orchestrator-capability") or (
        default_capability if not body_model or body_model == "auto" else None
    )
    if cap:
        for rule in config.routes:
            if rule.match.capability == cap:
                return _expand_rule(config, rule.target_model, rule.fallback_models)
        # Fallback to any model declaring that capability
        matching = [m for m in config.models if cap in m.capabilities]
        if matching:
            matching.sort(key=lambda m: m.priority, reverse=True)
            return matching

    raise UnknownModelError(f"No model or route matches model='{body_model}' capability='{cap}'.")


def _expand_rule(
    config: OrchestratorConfig,
    target_id: str,
    fallback_ids: list[str],
) -> list[ModelProfile]:
    result: list[ModelProfile] = []
    for mid in [target_id, *fallback_ids]:
        prof = config.get_model(mid)
        if prof is not None and prof not in result:
            result.append(prof)
    return result


def _error_json(status_code: int, err_type: str, message: str, *, code: str | None = None, retry_after: int | None = None) -> JSONResponse:
    headers = {"Retry-After": str(retry_after)} if retry_after is not None else {}
    payload: dict[str, Any] = {"error": {"type": err_type, "message": message}}
    if code:
        payload["error"]["code"] = code
    return JSONResponse(status_code=status_code, content=payload, headers=headers)


async def _acquire_request_lease(
    candidates: list[ModelProfile],
    supervisor: ProcessSupervisor,
    concurrency: ConcurrencyManager,
) -> RequestLease:
    """Acquire (Per-Model Permit -> ModelLease -> Global Permit) in canonical deadlock-free order."""
    last_error: Exception | None = None

    for profile in candidates:
        model_pool = concurrency.get_model_pool(profile.id)
        try:
            model_acq_ts = await model_pool.acquire()
        except ConcurrencyLimitError as exc:
            last_error = exc
            continue

        model_lease: ModelLease | None = None
        try:
            model_lease = await supervisor.acquire_model_lease(profile.id)
        except (InsufficientMemoryBusyError, BackendLoadError) as exc:
            model_pool.release(None)
            last_error = exc
            continue
        except BaseException:
            model_pool.release(None)
            raise

        try:
            global_acq_ts = await concurrency.global_pool.acquire()
        except BaseException:
            try:
                await asyncio.shield(model_lease.release())
            finally:
                model_pool.release(None)
            raise

        return RequestLease(
            model_id=profile.id,
            backend=profile.backend,
            port=profile.port,
            source=profile.source,
            _release_global=lambda ts=global_acq_ts: concurrency.global_pool.release(ts),
            _release_model_lease=model_lease.release,
            _release_model_permit=lambda pool=model_pool, ts=model_acq_ts: pool.release(ts),
        )

    assert last_error is not None
    raise last_error


def _extract_sse_metrics(line: bytes) -> tuple[bool, int | None]:
    """Return (has_content_delta, exact_completion_tokens_if_present)."""
    if not line.startswith(b"data:"):
        return False, None
    raw = line[5:].strip()
    if not raw or raw == b"[DONE]":
        return False, None
    try:
        obj = json.loads(raw)
    except ValueError:
        return False, None
    if not isinstance(obj, dict):
        return False, None

    usage = obj.get("usage")
    exact_tokens: int | None = None
    if isinstance(usage, dict):
        ct = usage.get("completion_tokens") or usage.get("output_tokens")
        if isinstance(ct, int) and ct > 0:
            exact_tokens = ct

    # OpenAI chat/completions delta
    choices = obj.get("choices")
    if isinstance(choices, list) and choices:
        c0 = choices[0]
        if isinstance(c0, dict):
            delta = c0.get("delta")
            if isinstance(delta, dict) and (
                delta.get("content") or delta.get("reasoning_content") or delta.get("tool_calls")
            ):
                return True, exact_tokens
            if c0.get("text"):
                return True, exact_tokens

    # Anthropic SSE content_block_delta
    if obj.get("type") == "content_block_delta":
        delta = obj.get("delta")
        if isinstance(delta, dict) and delta.get("text"):
            return True, exact_tokens

    return False, exact_tokens


def create_app(
    config: OrchestratorConfig,
    *,
    supervisor: ProcessSupervisor | None = None,
    memory_monitor: MemoryMonitor | None = None,
) -> FastAPI:
    """Create the FastAPI unified routing proxy bound to the given config."""
    g = config.global_config
    concurrency = ConcurrencyManager(
        global_max_concurrent=g.global_max_concurrent_requests,
        max_queue_size=g.max_queue_size,
        queue_timeout_s=g.queue_timeout_s,
    )
    for m in config.models:
        concurrency.register_model(m.id, m.effective_max_concurrent)

    metrics = MetricsRegistry([m.id for m in config.models])
    sup = supervisor or ProcessSupervisor(config, memory_monitor=memory_monitor)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        client = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=128, max_keepalive_connections=32),
            timeout=httpx.Timeout(connect=10.0, read=None, write=30.0, pool=10.0),
        )
        app.state.http_client = client
        await sup.start()
        try:
            yield
        finally:
            await sup.shutdown()
            await client.aclose()

    app = FastAPI(title="Local LLM Orchestrator", version="0.1.0", lifespan=lifespan)
    app.state.config = config
    app.state.supervisor = sup
    app.state.concurrency = concurrency
    app.state.metrics = metrics

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/v1/models")
    async def list_models() -> dict[str, object]:
        status = await sup.status_snapshot()
        by_id = {m["id"]: m for m in status["models"]}  # type: ignore[index]
        data = []
        for prof in config.models:
            runtime = by_id.get(prof.id, {})
            data.append(
                {
                    "id": prof.id,
                    "object": "model",
                    "owned_by": prof.backend,
                    "orchestrator": {
                        "status": runtime.get("state", "unloaded"),
                        "backend": prof.backend,
                        "estimated_memory_gb": prof.estimated_memory_gb,
                        "capabilities": list(prof.capabilities),
                        "active_requests": runtime.get("in_flight", 0),
                        "port": prof.port,
                    },
                }
            )
        return {"object": "list", "data": data}

    @app.get("/orchestrator/status")
    async def orchestrator_status() -> dict[str, object]:
        sup_status = await sup.status_snapshot()
        sup_status["concurrency"] = concurrency.snapshot()
        return sup_status

    @app.get("/orchestrator/metrics")
    async def orchestrator_metrics(request: Request, format: str | None = None) -> Response:
        sup_status = await sup.status_snapshot()
        conc_status = concurrency.snapshot()
        accept = request.headers.get("accept", "")
        if format == "prometheus" or "text/plain" in accept:
            return PlainTextResponse(
                metrics.to_prometheus(sup_status, conc_status),
                media_type="text/plain; version=0.0.4",
            )
        return JSONResponse(metrics.to_dict(sup_status, conc_status))

    async def _forward_request(
        request: Request,
        upstream_path: str,
        default_capability: Capability,
        *,
        anthropic_mode: bool = False,
    ) -> Response:
        try:
            raw_body: Any = await request.json()
        except Exception:
            return _error_json(400, "invalid_request_error", "Request body must be valid JSON.")

        if not isinstance(raw_body, dict):
            return _error_json(400, "invalid_request_error", "Request body must be a JSON object.")
        body: dict[str, Any] = raw_body

        body_model = body.get("model") if isinstance(body.get("model"), str) else None
        try:
            candidates = resolve_candidate_models(
                config,
                dict(request.headers),
                body_model,
                default_capability,
            )
        except UnknownModelError as exc:
            return _error_json(404, "not_found_error", str(exc))

        if anthropic_mode:
            anthropic_candidates = [
                c
                for c in candidates
                if c.backend == "vllm_mlx" or "anthropic_messages" in c.capabilities
            ]
            if not anthropic_candidates:
                primary = candidates[0]
                return JSONResponse(
                    status_code=501,
                    content={
                        "type": "error",
                        "error": {
                            "type": "not_supported_error",
                            "message": (
                                f"Model '{primary.id}' runs on {primary.backend} which is not configured "
                                "for /v1/messages. Route to a vllm_mlx model with 'anthropic_messages' capability."
                            ),
                        },
                    },
                )
            candidates = anthropic_candidates

        try:
            lease = await _acquire_request_lease(candidates, sup, concurrency)
        except ConcurrencyLimitError as exc:
            return _error_json(
                429,
                "rate_limit_error",
                exc.message,
                code=exc.code,
                retry_after=exc.retry_after,
            )
        except InsufficientMemoryBusyError as exc:
            return _error_json(
                503,
                "service_unavailable",
                exc.message,
                code="memory_busy",
                retry_after=exc.retry_after,
            )
        except BackendLoadError as exc:
            return _error_json(
                exc.status_code,
                "backend_error",
                exc.message,
                retry_after=exc.retry_after,
            )

        backend_cfg = config.get_backend_config(lease.backend)  # type: ignore[arg-type]
        upstream_url = f"http://{backend_cfg.default_host}:{lease.port}{upstream_path}"
        forward_body = dict(body)
        forward_body["model"] = lease.source if lease.backend == "vllm_mlx" else lease.model_id

        is_stream = forward_body.get("stream") is True
        if is_stream and not anthropic_mode and upstream_path != "/v1/embeddings":
            forward_body.setdefault("stream_options", {"include_usage": True})

        forward_headers: dict[str, str] = {"Content-Type": "application/json"}
        if is_stream:
            forward_headers["Accept-Encoding"] = "identity"
        for hdr in ("anthropic-version", "x-api-key", "authorization"):
            val = request.headers.get(hdr)
            if val:
                forward_headers[hdr] = val

        resp_headers = {
            "X-Orchestrator-Model": lease.model_id,
            "X-Orchestrator-Backend": lease.backend,
        }
        client: httpx.AsyncClient = request.app.state.http_client
        t_start = time.monotonic()

        if not is_stream:
            try:
                upstream_resp = await client.post(
                    upstream_url,
                    json=forward_body,
                    headers=forward_headers,
                )
                latency_ms = (time.monotonic() - t_start) * 1000.0
                tps: float | None = None
                if upstream_resp.status_code < 400:
                    with contextlib.suppress(ValueError):
                        j = upstream_resp.json()
                        usage = j.get("usage") if isinstance(j, dict) else None
                        if isinstance(usage, dict):
                            ct = usage.get("completion_tokens") or usage.get("output_tokens")
                            if isinstance(ct, int) and ct > 0:
                                tps = ct / max(time.monotonic() - t_start, 1e-6)
                metrics.get(lease.model_id).record(
                    latency_ms=latency_ms,
                    tokens_per_sec=tps,
                    error=upstream_resp.status_code >= 400,
                )
                return Response(
                    content=upstream_resp.content,
                    status_code=upstream_resp.status_code,
                    media_type=upstream_resp.headers.get("content-type", "application/json"),
                    headers=resp_headers,
                )
            except httpx.HTTPError as exc:
                metrics.get(lease.model_id).record(
                    latency_ms=(time.monotonic() - t_start) * 1000.0,
                    error=True,
                )
                return _error_json(502, "backend_error", f"Upstream request failed: {exc}")
            finally:
                await lease.release()

        # Streaming SSE response: open upstream connection before returning StreamingResponse
        upstream_resp: httpx.Response | None = None
        try:
            req = client.build_request(
                "POST",
                upstream_url,
                json=forward_body,
                headers=forward_headers,
            )
            upstream_resp = await client.send(req, stream=True)
            if upstream_resp.status_code >= 400:
                err_body = await upstream_resp.aread()
                status_code = upstream_resp.status_code
                media_type = upstream_resp.headers.get("content-type", "application/json")
                await upstream_resp.aclose()
                upstream_resp = None
                metrics.get(lease.model_id).record(
                    latency_ms=(time.monotonic() - t_start) * 1000.0,
                    error=True,
                )
                await lease.release()
                return Response(
                    content=err_body,
                    status_code=status_code,
                    media_type=media_type,
                    headers=resp_headers,
                )
        except httpx.HTTPError as exc:
            if upstream_resp is not None:
                with contextlib.suppress(Exception):
                    await upstream_resp.aclose()
            metrics.get(lease.model_id).record(
                latency_ms=(time.monotonic() - t_start) * 1000.0,
                error=True,
            )
            await lease.release()
            return _error_json(502, "backend_error", f"Upstream request failed: {exc}")
        except BaseException:
            if upstream_resp is not None:
                with contextlib.suppress(Exception):
                    await upstream_resp.aclose()
            await lease.release()
            raise

        # Transfer upstream_resp and lease ownership into the SSE generator + managed response
        stream_resp = upstream_resp
        cleaned_up = False

        async def _cleanup_stream_resources() -> None:
            nonlocal cleaned_up
            if cleaned_up:
                return
            cleaned_up = True
            try:
                with contextlib.suppress(Exception):
                    await stream_resp.aclose()
            finally:
                await lease.release()

        async def sse_generator() -> AsyncIterator[bytes]:
            t_first: float | None = None
            approx_tokens = 0
            exact_tokens: int | None = None
            line_buf = bytearray()
            errored = False

            async def _wait_disconnect() -> None:
                while not await request.is_disconnected():
                    await asyncio.sleep(0.05)

            disconnect_task = asyncio.create_task(_wait_disconnect())
            chunk_task: asyncio.Task[bytes] | None = None
            try:
                aiter = stream_resp.aiter_bytes().__aiter__()
                while True:
                    chunk_task = asyncio.create_task(aiter.__anext__())
                    done, _ = await asyncio.wait(
                        {chunk_task, disconnect_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if disconnect_task in done:
                        chunk_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError, StopAsyncIteration, Exception):
                            await chunk_task
                        chunk_task = None
                        return

                    try:
                        chunk = chunk_task.result()
                    except StopAsyncIteration:
                        chunk_task = None
                        return
                    chunk_task = None

                    if chunk:
                        line_buf.extend(chunk)
                        while b"\n" in line_buf:
                            nl = line_buf.index(b"\n")
                            line = bytes(line_buf[:nl]).strip()
                            del line_buf[: nl + 1]
                            has_delta, maybe_exact = _extract_sse_metrics(line)
                            if maybe_exact is not None:
                                exact_tokens = maybe_exact
                            if has_delta:
                                if t_first is None:
                                    t_first = time.monotonic()
                                approx_tokens += 1
                        yield chunk
            except (httpx.HTTPError, asyncio.CancelledError) as exc:
                errored = True
                if isinstance(exc, httpx.HTTPError):
                    err_frame = json.dumps(
                        {"error": {"code": "backend_crash", "message": str(exc)}}
                    ).encode("utf-8")
                    yield b"data: " + err_frame + b"\n\ndata: [DONE]\n\n"
            finally:
                if chunk_task is not None:
                    chunk_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError, StopAsyncIteration, Exception):
                        await chunk_task
                disconnect_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await disconnect_task
                t_end = time.monotonic()
                ttft_ms = (t_first - t_start) * 1000.0 if t_first is not None else None
                tok_count = exact_tokens if exact_tokens is not None else approx_tokens
                tps = (
                    tok_count / max(t_end - t_first, 1e-6)
                    if t_first is not None and tok_count > 0
                    else None
                )
                metrics.get(lease.model_id).record(
                    latency_ms=(t_end - t_start) * 1000.0,
                    ttft_ms=ttft_ms,
                    tokens_per_sec=tps,
                    error=errored,
                )
                await _cleanup_stream_resources()

        return _ManagedStreamingResponse(
            sse_generator(),
            on_cleanup=_cleanup_stream_resources,
            media_type="text/event-stream",
            headers={
                **resp_headers,
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/v1/chat/completions")
    async def chat_completions(request: Request) -> Response:
        return await _forward_request(request, "/v1/chat/completions", "chat")

    @app.post("/v1/completions")
    async def completions(request: Request) -> Response:
        return await _forward_request(request, "/v1/completions", "chat")

    @app.post("/v1/embeddings")
    async def embeddings(request: Request) -> Response:
        return await _forward_request(request, "/v1/embeddings", "embeddings")

    @app.post("/v1/messages")
    async def anthropic_messages(request: Request) -> Response:
        return await _forward_request(
            request,
            "/v1/messages",
            "anthropic_messages",
            anthropic_mode=True,
        )

    return app
