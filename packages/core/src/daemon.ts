import http from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { LocalCodeEngine } from "./engine.js";
import type { AgentEvent, ClientRequest, ServerResponse } from "./protocol.js";

export interface DaemonOptions {
  port?: number;
  host?: string;
  engine?: LocalCodeEngine;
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
  const engine = options?.engine ?? new LocalCodeEngine();

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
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

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not Found" }));
  });

  const wss = new WebSocketServer({ server });

  const unsubscribe = engine.onEvent((event: AgentEvent) => {
    const payload = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  wss.on("connection", (ws) => {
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
