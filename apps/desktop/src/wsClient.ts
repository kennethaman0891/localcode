import type {
  AgentEvent,
  AgentProfile,
  ClientRequest,
  ConnectionStatus,
  ModelConfig,
  OllamaHealth,
  PlanTask,
  PromptMode,
  SecurityStatusSnapshot,
  ServerResponse,
  SessionState,
  SessionSummary,
  SystemRecommendationReport,
} from "./types";

type ClientRequestPayload = ClientRequest extends infer R
  ? R extends ClientRequest
    ? Omit<R, "id">
    : never
  : never;

type EventListener = (event: AgentEvent) => void;
type StatusListener = (status: ConnectionStatus) => void;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function resolveDefaultWsUrl(): string {
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("ws");
    if (fromQuery) return fromQuery;
    const stored = window.localStorage.getItem("localcode.wsUrl");
    if (stored) return stored;
  }
  return "ws://127.0.0.1:4319";
}

function unwrapArray<T>(raw: unknown, key: string): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === "object" && key in raw) {
    const nested = (raw as Record<string, unknown>)[key];
    if (Array.isArray(nested)) return nested as T[];
  }
  return [];
}

function unwrapObject<T>(raw: unknown, key: string): T {
  if (raw && typeof raw === "object" && key in raw) {
    return (raw as Record<string, unknown>)[key] as T;
  }
  return raw as T;
}

export class LocalCodeWsClient {
  public readonly url: string;
  private ws: WebSocket | null = null;
  private status: ConnectionStatus = "disconnected";
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private nextReqId = 1;
  private pending = new Map<string, PendingRequest>();
  private eventListeners = new Set<EventListener>();
  private statusListeners = new Set<StatusListener>();

  constructor(url?: string) {
    this.url = url ?? resolveDefaultWsUrl();
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public connect(): void {
    this.disposed = false;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.setStatus("connecting");

    try {
      const socket = new WebSocket(this.url);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) return;
        this.reconnectAttempt = 0;
        this.setStatus("connected");
      };

      socket.onmessage = (msg) => {
        if (this.ws !== socket) return;
        this.handleMessage(String(msg.data));
      };

      socket.onerror = () => {
        // onclose will handle cleanup and reconnect scheduling
      };

      socket.onclose = () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.rejectAllPending(new Error("WebSocket connection closed"));
        this.setStatus("disconnected");
        this.scheduleReconnect();
      };
    } catch {
      this.setStatus("disconnected");
      this.scheduleReconnect();
    }
  }

  public reconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
    this.rejectAllPending(new Error("Reconnecting..."));
    this.connect();
  }

  public dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.rejectAllPending(new Error("Client disposed"));
    this.setStatus("disconnected");
  }

  public onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  public onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public request<T = unknown>(
    payload: ClientRequestPayload,
    timeoutMs: number | null = 30_000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`Not connected to LocalCode daemon (${this.url})`));
        return;
      }

      const id = `req_${this.nextReqId++}`;
      const message = { id, ...payload };

      const timer =
        timeoutMs !== null && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`Request timed out: ${payload.method}`));
            }, timeoutMs)
          : null;

      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });

      try {
        this.ws.send(JSON.stringify(message));
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  // Typed RPC methods

  public async listModels(): Promise<ModelConfig[]> {
    const raw = await this.request<unknown>({ method: "models.list" });
    return unwrapArray<ModelConfig>(raw, "models");
  }

  public async listAgents(): Promise<AgentProfile[]> {
    const raw = await this.request<unknown>({ method: "agents.list" });
    return unwrapArray<AgentProfile>(raw, "agents");
  }

  public async getOllamaHealth(): Promise<OllamaHealth> {
    const raw = await this.request<unknown>({ method: "health.ollama" }, 10_000);
    return unwrapObject<OllamaHealth>(raw, "health");
  }

  public async getSecurityStatus(): Promise<SecurityStatusSnapshot> {
    const raw = await this.request<unknown>({ method: "security.status" }, 10_000);
    return unwrapObject<SecurityStatusSnapshot>(raw, "security");
  }

  public async getSystemRecommendations(): Promise<SystemRecommendationReport> {
    const raw = await this.request<unknown>({ method: "system.recommend" }, 20_000);
    return unwrapObject<SystemRecommendationReport>(raw, "report");
  }

  public async listSessions(cwd?: string): Promise<SessionSummary[]> {
    const raw = await this.request<unknown>({
      method: "sessions.list",
      params: cwd ? { cwd } : undefined,
    });
    return unwrapArray<SessionSummary>(raw, "sessions");
  }

  public async createSession(params: {
    cwd: string;
    modelId?: string;
    mode?: PromptMode;
    agentId?: string;
    title?: string;
  }): Promise<SessionState> {
    const raw = await this.request<unknown>({
      method: "sessions.create",
      params,
    });
    return unwrapObject<SessionState>(raw, "session");
  }

  public async getSession(sessionId: string): Promise<SessionState> {
    const raw = await this.request<unknown>({
      method: "sessions.get",
      params: { sessionId },
    });
    return unwrapObject<SessionState>(raw, "session");
  }

  public async clearSession(sessionId: string): Promise<SessionState | void> {
    const raw = await this.request<unknown>({
      method: "sessions.clear",
      params: { sessionId },
    });
    if (raw && typeof raw === "object") {
      return unwrapObject<SessionState>(raw, "session");
    }
  }

  public async deleteSession(
    sessionId: string,
  ): Promise<{ deleted: boolean; sessionId: string }> {
    return this.request<{ deleted: boolean; sessionId: string }>({
      method: "sessions.delete",
      params: { sessionId },
    });
  }

  public async configureSession(params: {
    sessionId: string;
    modelId?: string;
    mode?: PromptMode;
    agentId?: string;
    syncAgentModel?: boolean;
    cwd?: string;
  }): Promise<SessionState | void> {
    const raw = await this.request<unknown>({
      method: "sessions.configure",
      params,
    });
    if (raw && typeof raw === "object") {
      return unwrapObject<SessionState>(raw, "session");
    }
  }

  public async sendChat(params: {
    sessionId: string;
    text: string;
    attachedFiles?: string[];
    attachedImages?: string[];
    autoApprove?: boolean;
    agentId?: string;
  }): Promise<unknown> {
    return this.request<unknown>({ method: "chat.send", params }, null);
  }

  public async abortChat(sessionId: string): Promise<unknown> {
    return this.request<unknown>({ method: "chat.abort", params: { sessionId } });
  }

  public async approveTool(params: {
    sessionId: string;
    approvalId: string;
    approved: boolean;
  }): Promise<unknown> {
    return this.request<unknown>({ method: "tool.approve", params });
  }

  public async resolveLoop(params: {
    sessionId: string;
    action: "reset_fresh" | "escalate" | "stop";
    escalateModelId?: string;
  }): Promise<unknown> {
    return this.request<unknown>({ method: "loop.resolve", params });
  }

  public async undoCheckpoint(params: {
    sessionId: string;
    checkpointId?: string;
  }): Promise<unknown> {
    return this.request<unknown>({ method: "checkpoint.undo", params });
  }

  public async readPlan(cwd: string, path?: string): Promise<PlanTask[]> {
    const raw = await this.request<unknown>({
      method: "plan.read",
      params: path ? { cwd, path } : { cwd },
    });
    return unwrapArray<PlanTask>(raw, "tasks");
  }

  public async listFiles(cwd: string, query?: string): Promise<string[]> {
    const raw = await this.request<unknown>({
      method: "files.list",
      params: query ? { cwd, query } : { cwd },
    });
    return unwrapArray<string>(raw, "files");
  }

  private handleMessage(rawData: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }

    // JSON-RPC ServerResponse has `id` and `ok`
    if (typeof parsed.id === "string" && typeof parsed.ok === "boolean") {
      const resp = parsed as unknown as ServerResponse;
      const entry = this.pending.get(resp.id);
      if (entry) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(resp.id);
        if (resp.ok) {
          entry.resolve(resp.result);
        } else {
          entry.reject(new Error(resp.error ?? "Unknown server error"));
        }
      }
      return;
    }

    // AgentEvent has `type`
    if (typeof parsed.type === "string") {
      const event = parsed as unknown as AgentEvent;
      for (const listener of this.eventListeners) {
        listener(event);
      }
    }
  }

  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delay = Math.min(500 * Math.pow(1.6, this.reconnectAttempt), 5000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
