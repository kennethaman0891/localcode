import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, X } from "lucide-react";
import { LocalCodeWsClient } from "./wsClient";
import { ensureDaemonRunning, pickProjectFolder } from "./nativeDialog";
import type {
  AgentEvent,
  AgentProfile,
  ConnectionStatus,
  LoopPausePayload,
  ModelConfig,
  OllamaHealth,
  PendingApproval,
  PlanTask,
  PromptMode,
  SecurityStatusSnapshot,
  SessionState,
  SessionSummary,
  ToolRunItem,
} from "./types";
import { TopBar } from "./components/TopBar";
import { Sidebar } from "./components/Sidebar";
import { ChatCanvas } from "./components/ChatCanvas";
import { Inspector } from "./components/Inspector";

function getInitialCwd(): string {
  if (typeof window !== "undefined") {
    const stored = window.localStorage.getItem("localcode.cwd");
    if (stored) return stored;
  }
  return "";
}

function summarizeSession(session: SessionState): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    cwd: session.cwd,
    modelId: session.modelId,
    mode: session.mode,
    agentId: session.agentId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
}

export const App: React.FC = () => {
  const client = useMemo(() => new LocalCodeWsClient(), []);

  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("disconnected");
  const [cwd, setCwd] = useState<string>(getInitialCwd);
  const [pickingCwd, setPickingCwd] = useState(false);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const selectedAgentIdRef = useRef<string>("");
  selectedAgentIdRef.current = selectedAgentId;
  const [models, setModels] = useState<ModelConfig[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const selectedModelIdRef = useRef<string>("");
  selectedModelIdRef.current = selectedModelId;
  const [mode, setMode] = useState<PromptMode>("lean");

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const sessionsRef = useRef<SessionSummary[]>(sessions);
  sessionsRef.current = sessions;
  const [activeSession, setActiveSession] = useState<SessionState | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSession?.id ?? null;
  const turnGenRef = useRef<number>(0);
  const loadSessionGenRef = useRef<number>(0);

  const activeCwd = activeSession?.cwd ?? cwd;
  const activeCwdRef = useRef<string>(activeCwd);
  activeCwdRef.current = activeCwd;

  const [tasks, setTasks] = useState<PlanTask[]>([]);
  const [ollamaHealth, setOllamaHealth] = useState<OllamaHealth | undefined>(
    undefined,
  );
  const [securityStatus, setSecurityStatus] =
    useState<SecurityStatusSnapshot | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);

  // Live streaming / turn state
  const [isStreaming, setIsStreaming] = useState(false);
  const isStreamingRef = useRef(false);
  const [streamingText, setStreamingText] = useState("");
  const [toolRuns, setToolRuns] = useState<Record<string, ToolRunItem>>({});
  const [activeToolOrder, setActiveToolOrder] = useState<string[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>(
    [],
  );
  const [loopPause, setLoopPause] = useState<LoopPausePayload | null>(null);
  const [loopBusy, setLoopBusy] = useState(false);

  // Composer state
  const [composerText, setComposerText] = useState("");
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [attachedImages, setAttachedImages] = useState<string[]>([]);
  const [autoApprove, setAutoApprove] = useState(false);

  // Error toast
  const [errorToast, setErrorToast] = useState<string | null>(null);

  const showError = useCallback((msg: string) => {
    setErrorToast(msg);
  }, []);

  const upsertSessionSummary = useCallback((summary: SessionSummary) => {
    setSessions((prev) => {
      const idx = prev.findIndex((s) => s.id === summary.id);
      if (idx === -1) return [summary, ...prev];
      const next = [...prev];
      next[idx] = summary;
      return next;
    });
  }, []);

  const refreshPlan = useCallback(
    async (targetCwd: string) => {
      try {
        const list = await client.readPlan(targetCwd);
        setTasks(list);
      } catch {
        setTasks([]);
      }
    },
    [client],
  );

  const refreshSecurityStatus = useCallback(async () => {
    try {
      const status = await client.getSecurityStatus();
      if (status && Array.isArray(status.layers)) {
        setSecurityStatus(status);
      }
    } catch {
      // Gracefully swallow errors when connecting to an older daemon
    }
  }, [client]);

  const refreshHealth = useCallback(async () => {
    const healthPromise = client
      .getOllamaHealth()
      .then((h) => setOllamaHealth(h))
      .catch(() => setOllamaHealth({ reachable: false }));

    await Promise.all([healthPromise, refreshSecurityStatus()]);
  }, [client, refreshSecurityStatus]);

  const loadSession = useCallback(
    async (sessionId: string) => {
      const reqGen = ++loadSessionGenRef.current;
      try {
        const prevCwd = activeCwdRef.current;
        const full = await client.getSession(sessionId);
        if (reqGen !== loadSessionGenRef.current) return;
        turnGenRef.current += 1;
        setActiveSession(full);
        setCwd(full.cwd);
        try {
          window.localStorage.setItem("localcode.cwd", full.cwd);
        } catch {
          // ignore
        }
        if (full.cwd !== prevCwd) {
          setAttachedFiles([]);
          setAttachedImages([]);
        }
        setSelectedModelId(full.modelId);
        setMode(full.mode);
        if (full.agentId) {
          setSelectedAgentId(full.agentId);
        }
        isStreamingRef.current = false;
        setIsStreaming(false);
        setStreamingText("");
        setToolRuns({});
        setActiveToolOrder([]);
        setPendingApprovals([]);
        setLoopPause(null);
        setLoopBusy(false);
        upsertSessionSummary(summarizeSession(full));
        void refreshPlan(full.cwd);
      } catch (err) {
        if (reqGen !== loadSessionGenRef.current) return;
        showError(err instanceof Error ? err.message : String(err));
      }
    },
    [client, refreshPlan, showError, upsertSessionSummary],
  );

  const hydrateWorkspace = useCallback(async () => {
    try {
      const [modelList, agentList, sessionList] = await Promise.all([
        client.listModels().catch(() => [] as ModelConfig[]),
        client.listAgents().catch(() => [] as AgentProfile[]),
        client.listSessions().catch(() => [] as SessionSummary[]),
      ]);

      setModels(modelList);
      setAgents(agentList);
      setSessions(sessionList);

      if (modelList.length > 0 && !selectedModelIdRef.current) {
        setSelectedModelId(modelList[0].id);
        setMode(modelList[0].defaultMode);
      }

      if (agentList.length > 0 && !selectedAgentIdRef.current) {
        const defaultAgent =
          agentList.find((a) => a.role === "primary") ?? agentList[0];
        setSelectedAgentId(defaultAgent.id);
      }

      if (sessionList.length > 0) {
        const keepCurrent =
          activeSessionIdRef.current &&
          sessionList.some((s) => s.id === activeSessionIdRef.current);
        const toLoad = keepCurrent
          ? activeSessionIdRef.current!
          : sessionList[0].id;
        await Promise.all([refreshHealth(), loadSession(toLoad)]);
      } else {
        loadSessionGenRef.current += 1;
        turnGenRef.current += 1;
        isStreamingRef.current = false;
        setIsStreaming(false);
        setStreamingText("");
        setToolRuns({});
        setActiveToolOrder([]);
        setPendingApprovals([]);
        setLoopPause(null);
        setLoopBusy(false);
        setActiveSession(null);
        await Promise.all([refreshHealth(), refreshPlan(activeCwdRef.current)]);
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }, [client, loadSession, refreshHealth, refreshPlan, showError]);

  // Connect WebSocket and subscribe to status + events
  useEffect(() => {
    const unsubStatus = client.onStatus((status) => {
      setConnectionStatus(status);
      if (status === "disconnected") {
        isStreamingRef.current = false;
        setIsStreaming(false);
        setStreamingText("");
        setPendingApprovals([]);
        setLoopPause(null);
        setLoopBusy(false);
      }
    });

    const unsubEvents = client.onEvent((ev: AgentEvent) => {
      const currentId = activeSessionIdRef.current;

      switch (ev.type) {
        case "session.state": {
          const s = ev.session;
          upsertSessionSummary(summarizeSession(s));
          if (!currentId || s.id === currentId) {
            setActiveSession(s);
            setCwd(s.cwd);
            try {
              window.localStorage.setItem("localcode.cwd", s.cwd);
            } catch {
              // ignore
            }
            setSelectedModelId(s.modelId);
            setMode(s.mode);
            if (s.agentId) {
              setSelectedAgentId(s.agentId);
            }
            if (s.metrics.ollamaHealth) {
              setOllamaHealth(s.metrics.ollamaHealth);
            }
          }
          break;
        }

        case "turn.start": {
          if (ev.sessionId !== currentId) return;
          turnGenRef.current += 1;
          isStreamingRef.current = true;
          setIsStreaming(true);
          setStreamingText("");
          setActiveToolOrder([]);
          setLoopPause(null);
          break;
        }

        case "token.delta": {
          if (ev.sessionId !== currentId) return;
          isStreamingRef.current = true;
          setIsStreaming(true);
          setStreamingText((prev) => prev + ev.delta);
          break;
        }

        case "tool.call": {
          if (ev.sessionId !== currentId) return;
          setToolRuns((prev) => ({
            ...prev,
            [ev.tool.id]: {
              toolCallId: ev.tool.id,
              name: ev.tool.name,
              args: ev.tool.args,
              status: "running",
            },
          }));
          setActiveToolOrder((prev) =>
            prev.includes(ev.tool.id) ? prev : [...prev, ev.tool.id],
          );
          break;
        }

        case "tool.approval_required": {
          if (ev.sessionId !== currentId) return;
          setPendingApprovals((prev) => {
            if (prev.some((p) => p.approvalId === ev.approvalId)) return prev;
            return [
              ...prev,
              {
                approvalId: ev.approvalId,
                sessionId: ev.sessionId,
                tool: ev.tool,
                diff: ev.diff,
              },
            ];
          });
          break;
        }

        case "tool.result": {
          if (ev.sessionId !== currentId) return;
          setToolRuns((prev) => ({
            ...prev,
            [ev.toolCallId]: {
              ...(prev[ev.toolCallId] ?? {
                toolCallId: ev.toolCallId,
                name: ev.name,
              }),
              status: ev.ok ? "success" : "error",
              output: ev.output,
              durationMs: ev.durationMs,
              diff: ev.diff ?? prev[ev.toolCallId]?.diff,
            },
          }));
          setPendingApprovals((prev) =>
            prev.filter((p) => p.tool.id !== ev.toolCallId),
          );
          break;
        }

        case "loop.paused": {
          if (ev.sessionId !== currentId) return;
          isStreamingRef.current = false;
          setIsStreaming(false);
          setLoopPause(ev.payload);
          break;
        }

        case "checkpoint.created": {
          if (ev.sessionId !== currentId) return;
          setActiveSession((prev) => {
            if (!prev || prev.id !== ev.sessionId) return prev;
            if (prev.checkpoints.some((c) => c.id === ev.checkpoint.id)) {
              return prev;
            }
            return {
              ...prev,
              checkpoints: [...prev.checkpoints, ev.checkpoint],
            };
          });
          break;
        }

        case "metrics.update": {
          if (ev.metrics.ollamaHealth) {
            setOllamaHealth(ev.metrics.ollamaHealth);
          }
          if (ev.sessionId !== currentId) return;
          setActiveSession((prev) =>
            prev && prev.id === ev.sessionId
              ? { ...prev, metrics: ev.metrics }
              : prev,
          );
          break;
        }

        case "turn.end": {
          if (ev.sessionId !== currentId) return;
          const endedGen = ++turnGenRef.current;
          isStreamingRef.current = false;
          setIsStreaming(false);
          setStreamingText("");
          setActiveSession((prev) =>
            prev && prev.id === ev.sessionId
              ? {
                  ...prev,
                  metrics: {
                    ...prev.metrics,
                    lastTurnDurationMs: ev.durationMs,
                    lastTokensPerSec:
                      ev.tokensPerSec ?? prev.metrics.lastTokensPerSec,
                  },
                }
              : prev,
          );
          // Sync full session state & PLAN.md after turn completes, guarded
          // against stale responses racing with newer turns or session switches.
          client
            .getSession(ev.sessionId)
            .then((full) => {
              if (
                activeSessionIdRef.current === full.id &&
                turnGenRef.current === endedGen
              ) {
                setActiveSession(full);
              }
              upsertSessionSummary(summarizeSession(full));
            })
            .catch(() => {});
          void refreshPlan(activeCwdRef.current);
          break;
        }

        case "security.alert": {
          const alertEvent = ev.event;
          setSecurityStatus((prev) => {
            if (!prev) return prev;
            if (prev.recentEvents.some((e) => e.id === alertEvent.id)) {
              return prev;
            }
            const isBlocked = alertEvent.severity === "blocked";
            const isRedaction =
              alertEvent.action.toLowerCase().includes("redact") ||
              alertEvent.layer === 4;
            return {
              ...prev,
              totalEvents: prev.totalEvents + 1,
              blockedCount: prev.blockedCount + (isBlocked ? 1 : 0),
              redactionCount: prev.redactionCount + (isRedaction ? 1 : 0),
              recentEvents: [alertEvent, ...prev.recentEvents].slice(0, 20),
            };
          });
          break;
        }

        case "error": {
          if (ev.message.includes("Unsupported method: security.status")) {
            break;
          }
          if (ev.sessionId && ev.sessionId === currentId) {
            isStreamingRef.current = false;
            setIsStreaming(false);
            showError(ev.message);
          } else if (!ev.sessionId) {
            showError(ev.message);
          }
          break;
        }
      }
    });

    client.connect();

    return () => {
      unsubStatus();
      unsubEvents();
      client.dispose();
    };
  }, [client, refreshPlan, showError, upsertSessionSummary]);

  // Hydrate when connected
  useEffect(() => {
    if (connectionStatus === "connected") {
      void hydrateWorkspace();
    }
  }, [connectionStatus, hydrateWorkspace]);

  // Periodic Ollama health polling every 15s while connected
  useEffect(() => {
    if (connectionStatus !== "connected") return;
    const id = setInterval(() => {
      refreshHealth();
    }, 15_000);
    return () => clearInterval(id);
  }, [connectionStatus, refreshHealth]);

  const handleChangeCwd = async (nextCwd: string) => {
    const trimmed = nextCwd.trim();
    if (!trimmed || trimmed === activeCwd) return;

    if (activeSession) {
      try {
        const updated = await client.configureSession({
          sessionId: activeSession.id,
          cwd: trimmed,
        });
        const resolvedCwd =
          updated && "id" in updated ? updated.cwd : trimmed;
        if (updated && "id" in updated) {
          setActiveSession(updated);
          upsertSessionSummary(summarizeSession(updated));
        }
        setCwd(resolvedCwd);
        try {
          window.localStorage.setItem("localcode.cwd", resolvedCwd);
        } catch {
          // ignore
        }
        setAttachedFiles([]);
        setAttachedImages([]);
        void refreshPlan(resolvedCwd);
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err));
      }
    } else {
      setCwd(trimmed);
      try {
        window.localStorage.setItem("localcode.cwd", trimmed);
      } catch {
        // ignore
      }
      setAttachedFiles([]);
      setAttachedImages([]);
      void refreshPlan(trimmed);
    }
  };

  const handlePickCwd = async () => {
    if (pickingCwd) return;
    setPickingCwd(true);
    try {
      const picked = await pickProjectFolder(activeCwd);
      if (picked) {
        await handleChangeCwd(picked);
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingCwd(false);
    }
  };

  const handleNewSession = async (opts?: {
    title?: string;
    preserveStreamingLock?: boolean;
  }) => {
    try {
      const created = await client.createSession({
        cwd: activeCwd,
        modelId: selectedModelId || undefined,
        mode,
        agentId: selectedAgentId || undefined,
        title: opts?.title,
      });
      loadSessionGenRef.current += 1;
      turnGenRef.current += 1;
      setActiveSession(created);
      setCwd(created.cwd);
      try {
        window.localStorage.setItem("localcode.cwd", created.cwd);
      } catch {
        // ignore
      }
      setSelectedModelId(created.modelId);
      setMode(created.mode);
      if (created.agentId) {
        setSelectedAgentId(created.agentId);
      }
      if (!opts?.preserveStreamingLock) {
        isStreamingRef.current = false;
        setIsStreaming(false);
      }
      setStreamingText("");
      setToolRuns({});
      setActiveToolOrder([]);
      setPendingApprovals([]);
      setLoopPause(null);
      setLoopBusy(false);
      upsertSessionSummary(summarizeSession(created));
      return created;
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const handleSelectAgent = async (agentId: string) => {
    setSelectedAgentId(agentId);
    const chosen = agents.find((a) => a.id === agentId);
    if (chosen) {
      if (chosen.defaultModelId) {
        setSelectedModelId(chosen.defaultModelId);
      }
      setMode(chosen.defaultMode);
    }

    if (activeSession) {
      try {
        const updated = await client.configureSession({
          sessionId: activeSession.id,
          agentId,
          syncAgentModel: true,
        });
        if (updated && "id" in updated) {
          setActiveSession(updated);
          setSelectedModelId(updated.modelId);
          setMode(updated.mode);
          if (updated.agentId) {
            setSelectedAgentId(updated.agentId);
          }
          upsertSessionSummary(summarizeSession(updated));
        }
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleSelectModel = async (modelId: string) => {
    setSelectedModelId(modelId);
    const chosen = models.find((m) => m.id === modelId);
    const nextMode = chosen?.defaultMode ?? mode;
    setMode(nextMode);

    if (activeSession) {
      try {
        const updated = await client.configureSession({
          sessionId: activeSession.id,
          modelId,
          mode: nextMode,
        });
        if (updated && "id" in updated) {
          setActiveSession(updated);
          upsertSessionSummary(summarizeSession(updated));
        }
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleChangeMode = async (nextMode: PromptMode) => {
    setMode(nextMode);
    if (activeSession) {
      try {
        const updated = await client.configureSession({
          sessionId: activeSession.id,
          mode: nextMode,
        });
        if (updated && "id" in updated) {
          setActiveSession(updated);
          upsertSessionSummary(summarizeSession(updated));
        }
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleSend = async () => {
    const text = composerText.trim();
    if (
      (!text && attachedImages.length === 0) ||
      connectionStatus !== "connected" ||
      isStreaming ||
      isStreamingRef.current ||
      Boolean(loopPause) ||
      pendingApprovals.length > 0
    ) {
      return;
    }

    isStreamingRef.current = true;
    setIsStreaming(true);

    let session = activeSession;
    if (!session) {
      session = await handleNewSession({
        title: (text || attachedImages[0] || "New Session").slice(0, 48),
        preserveStreamingLock: true,
      });
      if (!session) {
        isStreamingRef.current = false;
        setIsStreaming(false);
        return;
      }
    }

    const filesToSend = [...attachedFiles];
    const imagesToSend = [...attachedImages];
    const optimisticId = `local_${Date.now()}`;
    turnGenRef.current += 1;
    setComposerText("");
    setAttachedFiles([]);
    setAttachedImages([]);
    isStreamingRef.current = true;
    setIsStreaming(true);
    setStreamingText("");
    setActiveToolOrder([]);
    setLoopPause(null);

    // Optimistically show user message until session.state arrives
    setActiveSession((prev) => {
      if (!prev || prev.id !== session!.id) return prev;
      return {
        ...prev,
        messages: [
          ...prev.messages,
          {
            id: optimisticId,
            role: "user",
            content: text,
            createdAt: new Date().toISOString(),
          },
        ],
      };
    });

    try {
      await client.sendChat({
        sessionId: session.id,
        text,
        attachedFiles: filesToSend.length > 0 ? filesToSend : undefined,
        attachedImages: imagesToSend.length > 0 ? imagesToSend : undefined,
        autoApprove,
        agentId: selectedAgentId || undefined,
      });
    } catch (err) {
      isStreamingRef.current = false;
      setIsStreaming(false);
      // Roll back optimistic local message on send error
      setActiveSession((prev) => {
        if (!prev || prev.id !== session!.id) return prev;
        return {
          ...prev,
          messages: prev.messages.filter((m) => m.id !== optimisticId),
        };
      });
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAbort = async () => {
    if (!activeSession) return;
    try {
      await client.abortChat(activeSession.id);
      isStreamingRef.current = false;
      setIsStreaming(false);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearSession = async () => {
    if (!activeSession) return;
    try {
      turnGenRef.current += 1;
      const cleared = await client.clearSession(activeSession.id);
      if (cleared && "id" in cleared) {
        setActiveSession(cleared);
        upsertSessionSummary(summarizeSession(cleared));
      } else {
        await loadSession(activeSession.id);
      }
      setToolRuns({});
      setActiveToolOrder([]);
      setPendingApprovals([]);
      setLoopPause(null);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    try {
      await client.deleteSession(sessionId);
      const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      if (activeSessionIdRef.current === sessionId) {
        loadSessionGenRef.current += 1;
        turnGenRef.current += 1;
        isStreamingRef.current = false;
        setToolRuns({});
        setActiveToolOrder([]);
        setPendingApprovals([]);
        setLoopPause(null);
        setLoopBusy(false);
        setIsStreaming(false);
        setStreamingText("");
        if (remaining.length > 0) {
          await loadSession(remaining[0].id);
        } else {
          setActiveSession(null);
        }
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleApproveTool = async (approvalId: string, approved: boolean) => {
    if (!activeSession) return;
    setPendingApprovals((prev) =>
      prev.map((p) =>
        p.approvalId === approvalId ? { ...p, submitting: true } : p,
      ),
    );
    try {
      await client.approveTool({
        sessionId: activeSession.id,
        approvalId,
        approved,
      });
      setPendingApprovals((prev) =>
        prev.filter((p) => p.approvalId !== approvalId),
      );
    } catch (err) {
      setPendingApprovals((prev) =>
        prev.map((p) =>
          p.approvalId === approvalId ? { ...p, submitting: false } : p,
        ),
      );
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResolveLoop = async (
    action: "reset_fresh" | "escalate" | "stop",
    escalateModelId?: string,
  ) => {
    if (!activeSession) return;
    setLoopBusy(true);
    try {
      await client.resolveLoop({
        sessionId: activeSession.id,
        action,
        escalateModelId,
      });
      setLoopPause(null);
      if (action === "stop") {
        isStreamingRef.current = false;
        setIsStreaming(false);
      } else {
        isStreamingRef.current = true;
        setIsStreaming(true);
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoopBusy(false);
    }
  };

  const handleUndoCheckpoint = async (checkpointId: string) => {
    if (!activeSession) return;
    try {
      await client.undoCheckpoint({
        sessionId: activeSession.id,
        checkpointId,
      });
      await loadSession(activeSession.id);
      await refreshPlan(activeCwd);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunTask = async (task: PlanTask) => {
    const created = await handleNewSession({
      title: `${task.id}: ${task.title}`,
    });
    if (!created) return;

    const lines = [
      `Implement task ${task.id} from PLAN.md: ${task.title}`,
      task.files.length > 0 ? `Target files: ${task.files.join(", ")}` : "",
      task.verifyCommand ? `Verify with: ${task.verifyCommand}` : "",
    ].filter(Boolean);

    setComposerText(lines.join("\n"));
    setAttachedFiles(task.files);
  };

  const handleListFiles = useCallback(
    async (query: string) => {
      if (connectionStatus !== "connected") return [];
      return client.listFiles(activeCwd, query || undefined);
    },
    [client, connectionStatus, activeCwd],
  );

  const handleReconnect = useCallback(() => {
    void ensureDaemonRunning().finally(() => {
      client.reconnect();
    });
  }, [client]);

  const isOffline = connectionStatus !== "connected";

  return (
    <div className="app-shell">
      <TopBar
        wsUrl={client.url}
        connectionStatus={connectionStatus}
        onReconnect={handleReconnect}
        cwd={activeCwd}
        onChangeCwd={(nextCwd) => {
          void handleChangeCwd(nextCwd);
        }}
        onPickCwd={handlePickCwd}
        pickingCwd={pickingCwd}
        agents={agents}
        selectedAgentId={selectedAgentId}
        onSelectAgent={(agentId) => {
          void handleSelectAgent(agentId);
        }}
        models={models}
        selectedModelId={selectedModelId}
        onSelectModel={handleSelectModel}
        mode={mode}
        onChangeMode={handleChangeMode}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => setInspectorOpen((v) => !v)}
      />

      <div
        className={`app-workspace${sidebarOpen ? "" : " sidebar-collapsed"}${inspectorOpen ? "" : " inspector-collapsed"}`}
      >
        <Sidebar
          sessions={sessions}
          activeSessionId={activeSession?.id ?? null}
          onSelectSession={loadSession}
          onNewSession={() => {
            void handleNewSession();
          }}
          onDeleteSession={(id) => {
            void handleDeleteSession(id);
          }}
          tasks={tasks}
          onRefreshPlan={() => {
            void refreshPlan(activeCwd);
          }}
          onRunTask={(task) => {
            void handleRunTask(task);
          }}
          disabled={isOffline}
        />

        <ChatCanvas
          sessionTitle={activeSession?.title ?? "No Active Session"}
          messages={activeSession?.messages ?? []}
          streamingText={streamingText}
          isStreaming={isStreaming}
          toolRuns={toolRuns}
          activeToolOrder={activeToolOrder}
          pendingApprovals={pendingApprovals}
          loopPause={loopPause}
          loopBusy={loopBusy}
          composerText={composerText}
          onComposerTextChange={setComposerText}
          attachedFiles={attachedFiles}
          onAttachedFilesChange={setAttachedFiles}
          attachedImages={attachedImages}
          onAttachedImagesChange={setAttachedImages}
          autoApprove={autoApprove}
          onAutoApproveChange={setAutoApprove}
          onSend={() => {
            void handleSend();
          }}
          onAbort={() => {
            void handleAbort();
          }}
          onClearSession={() => {
            void handleClearSession();
          }}
          onApproveTool={(id, ok) => {
            void handleApproveTool(id, ok);
          }}
          onResolveLoop={(action, escalateModelId) => {
            void handleResolveLoop(action, escalateModelId);
          }}
          onListFiles={handleListFiles}
          disabled={isOffline}
        />

        <Inspector
          metrics={activeSession?.metrics}
          ollamaHealth={ollamaHealth}
          securityStatus={securityStatus}
          changedFiles={activeSession?.changedFiles ?? []}
          checkpoints={activeSession?.checkpoints ?? []}
          onRefreshHealth={() => {
            void refreshHealth();
          }}
          onUndoCheckpoint={(cpId) => {
            void handleUndoCheckpoint(cpId);
          }}
          disabled={isOffline}
        />
      </div>

      {errorToast && (
        <div className="error-toast" role="alert">
          <AlertCircle size={15} style={{ flexShrink: 0 }} />
          <span>{errorToast}</span>
          <button
            type="button"
            onClick={() => setErrorToast(null)}
            aria-label="Dismiss error"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
};
