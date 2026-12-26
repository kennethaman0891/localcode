import { randomUUID } from "node:crypto";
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
            const parsed = new URL(info.req.url, `http://${host}`);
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

  wss.on("connection", (ws) => {
    const clientKey = randomUUID();
    ws.on("message", (raw) => {
      let req: ClientRequest;
      try {
        req = JSON.parse(raw.toString("utf8")) as ClientRequest;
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

      if (!rateLimiter.allow(clientKey)) {
        engine.recordSecurityEvent({
          layer: 6,
          severity: "blocked",
          action: "ws.rate_limit",
          detail: `Rate limit exceeded (${rateLimitPerMin}/min) for WebSocket client`,
        });
        const rateLimitResp: ServerResponse = {
          id: req.id ?? "unknown",
          ok: false,
          error: "Rate limit exceeded (Security Layer 6)",
        };
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(rateLimitResp));
        }
        return;
      }

      void engine.handleRequest(req).then((response) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(response));
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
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

const isDirectEntry =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const port = Number(process.env.LOCALCODE_PORT || 4319);
  const host = process.env.LOCALCODE_HOST || "127.0.0.1";
  void startDaemonServer({ port, host }).then((handle) => {
    console.log(`LocalCode daemon listening on ws://${handle.host}:${handle.port}`);
  });
}
