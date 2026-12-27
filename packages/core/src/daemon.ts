#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { LocalCodeEngine } from "./engine.js";
import type { AgentEvent, ClientRequest, ServerResponse } from "./protocol.js";
import {
  DEFAULT_RATE_LIMIT_PER_MIN,
  MAX_WS_PAYLOAD_BYTES,
  SlidingWindowRateLimiter,
  isAllowedOrigin,
  isLoopbackHost,
  verifyBearerToken,
} from "./security.js";

export interface DaemonOptions {
  port?: number;
  host?: string;
  engine?: LocalCodeEngine;
  authToken?: string;
  rateLimitPerMin?: number;
}

export interface DaemonHandle {
  server: http.Server;
  wss: WebSocketServer;
  host: string;
  port: number;
  engine: LocalCodeEngine;
  close: () => Promise<void>;
}

export async function startDaemonServer(options?: DaemonOptions): Promise<DaemonHandle> {
  const host = options?.host ?? "127.0.0.1";
  const requestedPort = options?.port ?? 4319;
  const authToken = options?.authToken ?? process.env.LOCALCODE_DAEMON_TOKEN;
  const rateLimitPerMin = options?.rateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN;

  // Layer 6: Refuse to bind non-loopback interface without authentication
  if (!isLoopbackHost(host) && !authToken) {
    throw new Error(
      `Security Layer 6 refused to bind non-loopback host "${host}" without authToken (provide DaemonOptions.authToken or LOCALCODE_DAEMON_TOKEN).`
    );
  }

  const engine = options?.engine ?? new LocalCodeEngine();
  const rateLimiter = new SlidingWindowRateLimiter(rateLimitPerMin);

  const securityHeaders = {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
  };

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, securityHeaders);
      res.end(
        JSON.stringify({
          ok: true,
          service: "localcode-daemon",
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
        })
      );
      return;
    }

    res.writeHead(404, securityHeaders);
    res.end(JSON.stringify({ ok: false, error: "Not Found" }));
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    verifyClient: (info, done) => {
      const origin = info.origin || info.req.headers.origin;
      if (!isAllowedOrigin(origin)) {
        engine.recordSecurityEvent({
          layer: 6,
          severity: "blocked",
          action: "ws.origin_rejected",
          detail: `Rejected disallowed WebSocket Origin: ${origin}`,
        });
        done(false, 403, "Forbidden Origin");
        return;
      }

      if (authToken) {
        const authHeader = info.req.headers.authorization;
        let providedToken: string | undefined;
        if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
          providedToken = authHeader.slice(7).trim();
        } else if (info.req.url) {
          try {
            const parsed = new URL(info.req.url, "http://localhost");
            providedToken = parsed.searchParams.get("token") ?? undefined;
          } catch {
            providedToken = undefined;
          }
        }
        if (!verifyBearerToken(authToken, providedToken)) {
          engine.recordSecurityEvent({
            layer: 6,
            severity: "blocked",
            action: "ws.auth_rejected",
            detail: "Rejected WebSocket connection with missing or invalid bearer token",
          });
          done(false, 401, "Unauthorized");
          return;
        }
      }

      done(true);
    },
  });

  const unsubscribe = engine.onEvent((event: AgentEvent) => {
    const payload = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  wss.on("error", () => {});

  wss.on("connection", (ws) => {
    const clientKey = randomUUID();
    ws.on("error", () => {
      rateLimiter.delete(clientKey);
    });
    ws.on("close", () => {
      rateLimiter.delete(clientKey);
    });
    ws.on("message", (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        const errResp: ServerResponse = {
          id: "unknown",
          ok: false,
          error: "Invalid JSON payload",
        };
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(errResp));
        }
        return;
      }

      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof (parsed as { method?: unknown }).method !== "string"
      ) {
        const rawId =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as { id?: unknown }).id
            : undefined;
        const errResp: ServerResponse = {
          id: typeof rawId === "string" ? rawId : "unknown",
          ok: false,
          error: "Invalid RPC request: expected an object with a string 'method'",
        };
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(errResp));
        }
        return;
      }

      const req = parsed as ClientRequest;
      const reqId = typeof (req as { id?: unknown }).id === "string" ? req.id : "unknown";
      const normalizedReq = { ...req, id: reqId } as ClientRequest;

      if (!rateLimiter.allow(clientKey)) {
        engine.recordSecurityEvent({
          layer: 6,
          severity: "blocked",
          action: "ws.rate_limit",
          detail: `Rate limit exceeded (${rateLimitPerMin}/min) for WebSocket client`,
        });
        const rateLimitResp: ServerResponse = {
          id: reqId,
          ok: false,
          error: "Rate limit exceeded (Security Layer 6)",
        };
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(rateLimitResp));
        }
        return;
      }

      void engine
        .handleRequest(normalizedReq)
        .then((response) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(response));
          }
        })
        .catch((err) => {
          const errResp: ServerResponse = {
            id: reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(errResp));
          }
        });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      unsubscribe();
      wss.close();
      reject(err);
    };
    server.once("error", onError);
    server.listen(requestedPort, host, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : requestedPort;

  return {
    server,
    wss,
    host,
    port: actualPort,
    engine,
    close: async () => {
      unsubscribe();
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const resolvedEntryPath = (() => {
  if (typeof process.argv[1] !== "string") return undefined;
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return process.argv[1];
  }
})();

const isDirectEntry =
  typeof resolvedEntryPath === "string" && import.meta.url === pathToFileURL(resolvedEntryPath).href;

if (isDirectEntry) {
  const port = Number(process.env.LOCALCODE_PORT || 4319);
  const host = process.env.LOCALCODE_HOST || "127.0.0.1";
  void startDaemonServer({ port, host })
    .then((handle) => {
      console.log(`LocalCode daemon listening on ws://${handle.host}:${handle.port}`);
    })
    .catch((err) => {
      console.error(
        `Failed to start LocalCode daemon: ${err instanceof Error ? err.message : String(err)}`
      );
      process.exitCode = 1;
    });
}
