"""Mock HTTP backend mimicking vllm-mlx and llama-server for deterministic tests."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
from typing import Any, AsyncIterator

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("-m", "--model", default="mock-model")
    args, unknown = parser.parse_known_args()
    # Handle `vllm-mlx serve <source>` positional style
    if unknown and unknown[0] == "serve" and len(unknown) >= 2:
        args.model = unknown[1]
    return args


def build_mock_app(model_name: str) -> FastAPI:
    startup_delay = float(os.environ.get("MOCK_STARTUP_DELAY_S", "0.0"))
    token_delay_s = float(os.environ.get("MOCK_TOKEN_DELAY_MS", "15")) / 1000.0
    num_tokens = int(os.environ.get("MOCK_NUM_TOKENS", "5"))
    ready_at = time.monotonic() + startup_delay

    state: dict[str, int] = {"active": 0, "peak_active": 0, "disconnects": 0, "requests": 0}

    app = FastAPI()

    def _is_ready() -> bool:
        return time.monotonic() >= ready_at

    @app.get("/health")
    async def health() -> JSONResponse:
        if not _is_ready():
            return JSONResponse(
                status_code=503,
                content={"error": {"code": 503, "message": "Loading model"}},
            )
        return JSONResponse(status_code=200, content={"status": "ok"})

    @app.get("/v1/models")
    async def models() -> JSONResponse:
        if not _is_ready():
            return JSONResponse(status_code=503, content={"detail": "loading"})
        return JSONResponse(
            status_code=200,
            content={"object": "list", "data": [{"id": model_name, "object": "model"}]},
        )

    @app.get("/mock/stats")
    async def mock_stats() -> dict[str, int]:
        return dict(state)

    @app.post("/v1/chat/completions")
    async def chat_completions(request: Request) -> Any:
        body = await request.json()
        state["requests"] += 1
        stream = bool(body.get("stream", False))
        req_delay_s = float(body.get("mock_delay_ms", token_delay_s * 1000.0)) / 1000.0
        req_tokens = int(body.get("mock_tokens", num_tokens))

        if not stream:
            state["active"] += 1
            state["peak_active"] = max(state["peak_active"], state["active"])
            try:
                if req_delay_s > 0:
                    await asyncio.sleep(req_delay_s)
                return {
                    "id": "chatcmpl-mock",
                    "object": "chat.completion",
                    "model": body.get("model", model_name),
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": f"mock reply from {model_name}"},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 5, "completion_tokens": req_tokens, "total_tokens": 5 + req_tokens},
                }
            finally:
                state["active"] -= 1

        async def gen() -> AsyncIterator[bytes]:
            state["active"] += 1
            state["peak_active"] = max(state["peak_active"], state["active"])
            try:
                for idx in range(req_tokens):
                    if await request.is_disconnected():
                        state["disconnects"] += 1
                        return
                    chunk = {
                        "id": "chatcmpl-mock",
                        "object": "chat.completion.chunk",
                        "model": body.get("model", model_name),
                        "choices": [{"index": 0, "delta": {"content": f"tok{idx} "}, "finish_reason": None}],
                    }
                    yield f"data: {json.dumps(chunk)}\n\n".encode("utf-8")
                    if req_delay_s > 0:
                        await asyncio.sleep(req_delay_s)
                final_chunk = {
                    "id": "chatcmpl-mock",
                    "object": "chat.completion.chunk",
                    "model": body.get("model", model_name),
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 5, "completion_tokens": req_tokens, "total_tokens": 5 + req_tokens},
                }
                yield f"data: {json.dumps(final_chunk)}\n\n".encode("utf-8")
                yield b"data: [DONE]\n\n"
            except asyncio.CancelledError:
                state["disconnects"] += 1
                raise
            finally:
                state["active"] -= 1

        return StreamingResponse(gen(), media_type="text/event-stream")

    @app.post("/v1/completions")
    async def completions(request: Request) -> dict[str, Any]:
        body = await request.json()
        return {
            "id": "cmpl-mock",
            "object": "text_completion",
            "model": body.get("model", model_name),
            "choices": [{"index": 0, "text": f"completion from {model_name}", "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 4, "completion_tokens": 4, "total_tokens": 8},
        }

    @app.post("/v1/embeddings")
    async def embeddings(request: Request) -> dict[str, Any]:
        body = await request.json()
        return {
            "object": "list",
            "model": body.get("model", model_name),
            "data": [{"object": "embedding", "index": 0, "embedding": [0.1, 0.2, 0.3, 0.4]}],
            "usage": {"prompt_tokens": 3, "total_tokens": 3},
        }

    @app.post("/v1/messages")
    async def anthropic_messages(request: Request) -> Any:
        body = await request.json()
        if bool(body.get("stream", False)):
            async def gen() -> AsyncIterator[bytes]:
                ev = {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": {"type": "text_delta", "text": f"anthropic reply from {model_name}"},
                }
                yield f"event: content_block_delta\ndata: {json.dumps(ev)}\n\n".encode("utf-8")
                yield b"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"

            return StreamingResponse(gen(), media_type="text/event-stream")

        return {
            "id": "msg_mock",
            "type": "message",
            "role": "assistant",
            "model": body.get("model", model_name),
            "content": [{"type": "text", "text": f"anthropic reply from {model_name}"}],
            "usage": {"input_tokens": 5, "output_tokens": 5},
        }

    return app


def main() -> None:
    if os.environ.get("MOCK_CRASH_ON_STARTUP") == "1":
        sys.stderr.write("Simulated startup crash\n")
        sys.exit(1)

    args = _parse_args()
    app = build_mock_app(args.model)
    uvicorn.run(app, host=args.host, port=args.port, log_level="error")


if __name__ == "__main__":
    main()
