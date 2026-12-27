import { randomUUID } from "node:crypto";
import {
  LocalCodeEngine,
  type AgentEvent,
  type ClientRequest,
  type ServerResponse,
} from "@localcode/core";

export type ClientRequestPayload = ClientRequest extends infer R
  ? R extends { id: string }
    ? Omit<R, "id">
    : never
  : never;

export interface LocalCodeClient {
  request<T = unknown>(payload: ClientRequestPayload): Promise<T>;
  onEvent(handler: (event: AgentEvent) => void): () => void;
  close(): Promise<void>;
}

/**
 * Creates a client connected either to an in-process LocalCodeEngine (default)
 * or to a remote daemon over WebSocket when `connectUrl` is provided.
 */
export async function createLocalCodeClient(opts?: {
  connectUrl?: string;
}): Promise<LocalCodeClient> {
  if (opts?.connectUrl) {
    return connectWebSocketClient(opts.connectUrl);
  }
  return createInProcessClient();
}

function createInProcessClient(): LocalCodeClient {
  const engine = new LocalCodeEngine();
  const listeners = new Set<(event: AgentEvent) => void>();

  const onEngineEvent = (event: AgentEvent) => {
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        // Keep other listeners running
      }
    }
  };

  const unsubscribe = engine.onEvent(onEngineEvent);

  return {
    async request<T = unknown>(payload: ClientRequestPayload): Promise<T> {
      const req = { id: randomUUID(), ...payload } as ClientRequest;
      const res: ServerResponse = await engine.handleRequest(req);
      if (!res.ok) {
        throw new Error(res.error ?? `Request "${payload.method}" failed`);
      }
      return res.result as T;
    },
    onEvent(handler: (event: AgentEvent) => void): () => void {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    async close(): Promise<void> {
      unsubscribe();
      listeners.clear();
    },
  };
}

async function connectWebSocketClient(url: string): Promise<LocalCodeClient> {
  let wsUrl = url;
  const envToken = process.env.LOCALCODE_DAEMON_TOKEN;
  if (envToken) {
    try {
      const parsed = new URL(url);
      if (!parsed.searchParams.has("token")) {
        parsed.searchParams.set("token", envToken);
        wsUrl = parsed.toString();
      }
    } catch {
      if (!/[?&]token=/.test(url)) {
        const sep = url.includes("?") ? "&" : "?";
        wsUrl = `${url}${sep}token=${encodeURIComponent(envToken)}`;
      }
    }
  }
  const ws = new WebSocket(wsUrl);
  const listeners = new Set<(event: AgentEvent) => void>();
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  let closedIntentionally = false;

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (ev: Event) => {
      cleanup();
      const rawMsg =
        "message" in ev && typeof (ev as { message?: unknown }).message === "string"
          ? (ev as { message: string }).message.trim()
          : "";
      const nestedObj =
        "error" in ev ? (ev as { error?: { message?: unknown } }).error : undefined;
      const nestedMsg =
        nestedObj && typeof nestedObj === "object" && typeof nestedObj.message === "string"
          ? nestedObj.message.trim()
          : "";
      const msg = rawMsg || nestedMsg || `Failed to connect to daemon at ${url}`;
      reject(new Error(msg));
    };
    const onClose = (ev: CloseEvent) => {
      cleanup();
      const reason = typeof ev.reason === "string" ? ev.reason.trim() : "";
      const msg = reason
        ? `Daemon connection closed during handshake: ${reason}`
        : `Failed to connect to daemon at ${url} (closed with code ${ev.code})`;
      reject(new Error(msg));
    };
    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });

  ws.addEventListener("message", (ev: MessageEvent) => {
    let data: unknown;
    try {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      data = JSON.parse(raw);
    } catch {
      return;
    }

    if (
      data &&
      typeof data === "object" &&
      "id" in data &&
      "ok" in data &&
      typeof (data as ServerResponse).id === "string" &&
      typeof (data as ServerResponse).ok === "boolean"
    ) {
      const res = data as ServerResponse;
      const entry = pending.get(res.id);
      if (entry) {
        pending.delete(res.id);
        if (res.ok) {
          entry.resolve(res.result);
        } else {
          entry.reject(new Error(res.error ?? "Daemon request failed"));
        }
      }
      return;
    }

    if (data && typeof data === "object" && "type" in data) {
      const event = data as AgentEvent;
      for (const fn of listeners) {
        try {
          fn(event);
        } catch {
          // Ignore listener errors
        }
      }
    }
  });

  ws.addEventListener("close", () => {
    for (const [, entry] of pending) {
      entry.reject(new Error("WebSocket connection to daemon closed"));
    }
    pending.clear();
    if (!closedIntentionally) {
      const closeEvent: AgentEvent = {
        type: "error",
        message: "Daemon connection closed",
      };
      for (const fn of listeners) {
        try {
          fn(closeEvent);
        } catch {
          // Ignore listener errors
        }
      }
    }
  });

  return {
    request<T = unknown>(payload: ClientRequestPayload): Promise<T> {
      if (ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error("WebSocket is not open"));
      }
      const id = randomUUID();
      const req = { id, ...payload } as ClientRequest;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: (val) => resolve(val as T),
          reject,
        });
        try {
          ws.send(JSON.stringify(req));
        } catch (err) {
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    onEvent(handler: (event: AgentEvent) => void): () => void {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    async close(): Promise<void> {
      closedIntentionally = true;
      listeners.clear();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    },
  };
}
