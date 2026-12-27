import readline from "node:readline/promises";
import {
  captureClipboardImage,
  type AgentEvent,
  type AgentProfile,
  type ModelConfig,
  type OllamaHealth,
  type PlanTask,
  type PromptMode,
  type SecurityStatusSnapshot,
  type SessionState,
  type SessionSummary,
  type SystemRecommendationReport,
} from "@localcode/core";
import { ansi } from "./ansi.js";
import { createLocalCodeClient, type LocalCodeClient } from "./client.js";
import { parseSlashCommand } from "./commands.js";
import { extractFileMentions } from "./mentions.js";
import { runTui } from "./tui/app.js";
import {
  renderApprovalPrompt,
  renderCheckpoints,
  renderHeader,
  renderHelp,
  renderLoopPausePrompt,
  renderModelPicker,
  renderPlan,
  renderToolCall,
  renderToolResult,
  renderTurnFooter,
  summarizeToolTarget,
} from "./ui.js";

export interface InteractiveOptions {
  cwd: string;
  modelId?: string;
  mode?: PromptMode;
  connectUrl?: string;
}

export async function runInteractive(opts: InteractiveOptions): Promise<void> {
  if (
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    process.env.LOCALCODE_PLAIN_UI !== "1"
  ) {
    await runTui(opts);
    return;
  }

  const client = await createLocalCodeClient({ connectUrl: opts.connectUrl });
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  let unsubscribe: (() => void) | undefined;
  let onSigInt: (() => void) | undefined;

  try {
    let models: ModelConfig[] = [];
    try {
      const res = await client.request<ModelConfig[] | { models: ModelConfig[] }>({
        method: "models.list",
      });
      models = Array.isArray(res) ? res : (res?.models ?? []);
    } catch {
      models = [];
    }

    let lastOllamaHealth: OllamaHealth | undefined;
    const preserveOllamaHealth = (s: SessionState): SessionState => {
      if (s.metrics.ollamaHealth) {
        lastOllamaHealth = s.metrics.ollamaHealth;
        return s;
      }
      if (lastOllamaHealth) {
        return {
          ...s,
          metrics: { ...s.metrics, ollamaHealth: lastOllamaHealth },
        };
      }
      return s;
    };

    let session = preserveOllamaHealth(
      await client.request<SessionState>({
        method: "sessions.create",
        params: {
          cwd: opts.cwd,
          modelId: opts.modelId,
          mode: opts.mode,
        },
      })
    );

    // Fetch Ollama health once on startup if not already populated
    if (!session.metrics.ollamaHealth) {
      try {
        const health = await client.request<SessionState["metrics"]["ollamaHealth"]>({
          method: "health.ollama",
        });
        if (health) {
          lastOllamaHealth = health;
          session = {
            ...session,
            metrics: { ...session.metrics, ollamaHealth: health },
          };
        }
      } catch {
        // Ignore health probe error
      }
    }

    let autoApproveSession = false;
    let turnInFlight = false;
    let streamingOpen = false;
    let exiting = false;
    let activeQuestionAbort: AbortController | null = null;
    let turnPromptAbort: AbortController | null = null;
    const toolTargets = new Map<string, string>();
    let promptChain: Promise<void> = Promise.resolve();

    const askQuestion = async (prompt: string): Promise<string> => {
      const ac = new AbortController();
      activeQuestionAbort = ac;
      try {
        return await rl.question(prompt, { signal: ac.signal });
      } finally {
        if (activeQuestionAbort === ac) {
          activeQuestionAbort = null;
        }
      }
    };

    const findModelLabel = (modelId: string): string | undefined =>
      models.find((m) => m.id === modelId)?.label;

    const ensureNewline = () => {
      if (streamingOpen) {
        process.stdout.write("\n");
        streamingOpen = false;
      }
    };

    const enqueuePrompt = (task: () => Promise<void>) => {
      promptChain = promptChain.then(task).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(ansi.red(`Prompt error: ${msg}`));
      });
    };

    unsubscribe = client.onEvent((event: AgentEvent) => {
      switch (event.type) {
        case "session.state": {
          if (event.session.id === session.id) {
            session = preserveOllamaHealth(event.session);
          }
          break;
        }

        case "metrics.update": {
          if (event.sessionId === session.id) {
            if (event.metrics.ollamaHealth) {
              lastOllamaHealth = event.metrics.ollamaHealth;
            }
            session = {
              ...session,
              metrics:
                !event.metrics.ollamaHealth && lastOllamaHealth
                  ? { ...event.metrics, ollamaHealth: lastOllamaHealth }
                  : event.metrics,
            };
          }
          break;
        }

        case "turn.start": {
          if (event.sessionId !== session.id) return;
          turnInFlight = true;
          streamingOpen = false;
          break;
        }

        case "token.delta": {
          if (event.sessionId !== session.id) return;
          process.stdout.write(event.delta);
          streamingOpen = !event.delta.endsWith("\n");
          break;
        }

        case "tool.call": {
          if (event.sessionId !== session.id) return;
          ensureNewline();
          toolTargets.set(event.tool.id, summarizeToolTarget(event.tool));
          console.log(renderToolCall(event.tool));
          break;
        }

        case "tool.approval_required": {
          if (event.sessionId !== session.id) return;
          ensureNewline();
          if (autoApproveSession) {
            console.log(ansi.dim(`  auto-approved ${event.tool.name}`));
            void client
              .request({
                method: "tool.approve",
                params: {
                  sessionId: session.id,
                  approvalId: event.approvalId,
                  approved: true,
                },
              })
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                console.error(ansi.red(`Auto-approve failed: ${msg}`));
              });
            return;
          }

          enqueuePrompt(async () => {
            console.log("");
            console.log(renderApprovalPrompt(event.tool, event.diff));
            const signal = turnPromptAbort?.signal;
            let answer: string;
            try {
              answer = (
                await rl.question(
                  ansi.bold("Approve? [y/n/a]: "),
                  signal ? { signal } : {}
                )
              )
                .trim()
                .toLowerCase();
            } catch {
              await client
                .request({
                  method: "tool.approve",
                  params: {
                    sessionId: session.id,
                    approvalId: event.approvalId,
                    approved: false,
                  },
                })
                .catch(() => {});
              return;
            }
            let approved = false;
            if (answer === "a" || answer === "auto") {
              autoApproveSession = true;
              approved = true;
              console.log(ansi.cyan("Auto-approve enabled for this session."));
            } else if (answer === "y" || answer === "yes" || answer === "") {
              approved = true;
            } else {
              approved = false;
              console.log(ansi.dim("Rejected tool call."));
            }
            await client.request({
              method: "tool.approve",
              params: {
                sessionId: session.id,
                approvalId: event.approvalId,
                approved,
              },
            });
          });
          break;
        }

        case "tool.result": {
          if (event.sessionId !== session.id) return;
          ensureNewline();
          const hint = toolTargets.get(event.toolCallId);
          console.log(renderToolResult(event, hint));
          if (!event.ok && event.output) {
            const firstLine = event.output.split("\n")[0] ?? "";
            if (firstLine) {
              console.log(ansi.dim(`    ${firstLine.slice(0, 100)}`));
            }
          }
          break;
        }

        case "checkpoint.created": {
          if (event.sessionId !== session.id) return;
          ensureNewline();
          session = {
            ...session,
            checkpoints: [...session.checkpoints, event.checkpoint],
          };
          console.log(ansi.dim(`  checkpoint: ${event.checkpoint.label} (${event.checkpoint.id})`));
          break;
        }

        case "loop.paused": {
          if (event.sessionId !== session.id) return;
          ensureNewline();
          enqueuePrompt(async () => {
            console.log("");
            console.log(renderLoopPausePrompt(event.payload));
            const signal = turnPromptAbort?.signal;
            let choice: string;
            try {
              choice = (
                await rl.question(
                  ansi.bold("Choose [1/2/3]: "),
                  signal ? { signal } : {}
                )
              ).trim();
            } catch {
              await client
                .request({
                  method: "loop.resolve",
                  params: { sessionId: session.id, action: "stop" },
                })
                .catch(() => {});
              return;
            }
            const escalateModelId =
              event.payload.suggestedEscalationModelId ?? "9router/auto-coding";

            if (choice === "1") {
              await client.request({
                method: "loop.resolve",
                params: { sessionId: session.id, action: "reset_fresh" },
              });
              console.log(ansi.yellow("Session reset fresh (reverted & cleared)."));
            } else if (choice === "2") {
              await client.request({
                method: "loop.resolve",
                params: {
                  sessionId: session.id,
                  action: "escalate",
                  escalateModelId,
                },
              });
              console.log(ansi.cyan(`Escalated to ${escalateModelId}.`));
            } else {
              await client.request({
                method: "loop.resolve",
                params: { sessionId: session.id, action: "stop" },
              });
              console.log(ansi.dim("Stopped loop."));
            }
          });
          break;
        }

        case "turn.end": {
          if (event.sessionId !== session.id) return;
          ensureNewline();
          turnInFlight = false;
          turnPromptAbort?.abort();
          console.log(renderTurnFooter(event.durationMs, event.tokensPerSec, session.metrics));
          break;
        }

        case "error": {
          if (event.sessionId && event.sessionId !== session.id) return;
          ensureNewline();
          turnInFlight = false;
          turnPromptAbort?.abort();
          console.error(ansi.red(`Error: ${event.message}`));
          break;
        }
      }
    });

    onSigInt = () => {
      if (turnInFlight) {
        ensureNewline();
        console.log(ansi.yellow("\nAborting active turn…"));
        turnPromptAbort?.abort();
        void client
          .request({
            method: "chat.abort",
            params: { sessionId: session.id },
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(ansi.red(`Abort failed: ${msg}`));
          });
      } else {
        exiting = true;
        console.log(ansi.dim("\nGoodbye."));
        activeQuestionAbort?.abort();
        rl.close();
      }
    };
    process.on("SIGINT", onSigInt);

    const printHeader = () => {
      console.log(renderHeader(session, findModelLabel(session.modelId)));
    };

    printHeader();
    if (opts.connectUrl) {
      console.log(ansi.dim(`Connected to daemon at ${opts.connectUrl}`));
    }
    console.log(ansi.dim("Type a prompt, @file to attach files, or /help for commands.\n"));

    while (!exiting) {
      let line: string;
      try {
        line = await askQuestion(`${ansi.bold(ansi.cyan("›"))} `);
      } catch {
        // Readline closed (EOF or Ctrl+C)
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) continue;

      const parsedCmd = parseSlashCommand(trimmed);
      if (parsedCmd) {
        const shouldExit = await handleSlashCommand(parsedCmd, {
          client,
          rl: { question: askQuestion },
          get cwd() {
            return session.cwd;
          },
          getSession: () => session,
          setSession: (next) => {
            session = preserveOllamaHealth(next);
          },
          models,
          printHeader,
        });
        if (shouldExit) break;
        continue;
      }

      const mentions = extractFileMentions(trimmed, session.cwd);
      if (mentions.missingFiles.length > 0) {
        console.log(
          ansi.yellow(`Warning: file(s) not found: ${mentions.missingFiles.join(", ")}`)
        );
      }
      if (mentions.attachedFiles.length > 0) {
        console.log(
          ansi.dim(`Attached: ${mentions.attachedFiles.join(", ")}`)
        );
      }
      if (mentions.attachedImages.length > 0) {
        console.log(
          ansi.dim(`Attached images: ${mentions.attachedImages.join(", ")}`)
        );
      }

      turnInFlight = true;
      turnPromptAbort = new AbortController();
      try {
        await client.request({
          method: "chat.send",
          params: {
            sessionId: session.id,
            text: mentions.cleanedText,
            attachedFiles: mentions.attachedFiles.length > 0 ? mentions.attachedFiles : undefined,
            attachedImages:
              mentions.attachedImages.length > 0 ? mentions.attachedImages : undefined,
            autoApprove: autoApproveSession,
          },
        });
        // Refresh session state
        try {
          session = preserveOllamaHealth(
            await client.request<SessionState>({
              method: "sessions.get",
              params: { sessionId: session.id },
            })
          );
        } catch {
          // Ignore refresh error
        }
      } catch (err) {
        ensureNewline();
        const msg = err instanceof Error ? err.message : String(err);
        console.error(ansi.red(`Request failed: ${msg}`));
      } finally {
        turnPromptAbort?.abort();
        turnPromptAbort = null;
        await promptChain;
        turnInFlight = false;
      }
      console.log("");
    }
  } finally {
    if (onSigInt) {
      process.off("SIGINT", onSigInt);
    }
    unsubscribe?.();
    rl.close();
    await client.close();
  }
}

export interface SlashCommandContext {
  client: LocalCodeClient;
  rl: Pick<readline.Interface, "question">;
  cwd: string;
  getSession: () => SessionState;
  setSession: (s: SessionState) => void;
  models: ModelConfig[];
  printHeader: () => void;
}

export async function handleSlashCommand(
  cmd: ReturnType<typeof parseSlashCommand> & object,
  ctx: SlashCommandContext
): Promise<boolean> {
  const session = ctx.getSession();

  if (!cmd.known) {
    console.log(
      ansi.yellow(`Unknown command: /${cmd.command}. Type /help for available commands.`)
    );
    return false;
  }

  switch (cmd.command) {
    case "exit":
      console.log(ansi.dim("Goodbye."));
      return true;

    case "help":
      console.log(renderHelp());
      return false;

    case "model": {
      let targetModelId = cmd.args[0];
      if (!targetModelId) {
        if (ctx.models.length === 0) {
          console.log(ansi.yellow("No models available from engine."));
          return false;
        }
        const { text, orderedModels } = renderModelPicker(ctx.models, session.modelId);
        console.log(text);
        console.log("");
        let pick: string;
        try {
          pick = (await ctx.rl.question(ansi.bold("Model # (or Enter to cancel): "))).trim();
        } catch {
          return true;
        }
        if (!pick) return false;

        const num = /^\d+$/.test(pick) ? Number.parseInt(pick, 10) : Number.NaN;
        if (!Number.isNaN(num) && num >= 1 && num <= orderedModels.length) {
          targetModelId = orderedModels[num - 1].id;
        } else {
          // Allow typing model ID directly
          const byId = orderedModels.find((m) => m.id === pick);
          if (byId) {
            targetModelId = byId.id;
          } else {
            console.log(ansi.yellow(`Invalid selection: ${pick}`));
            return false;
          }
        }
      }

      try {
        const updated = await ctx.client.request<SessionState>({
          method: "sessions.configure",
          params: { sessionId: session.id, modelId: targetModelId },
        });
        ctx.setSession(updated);
        console.log(ansi.green(`Switched model to ${updated.modelId} (${updated.mode} mode).`));
        ctx.printHeader();
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "mode": {
      const modeArg = cmd.args[0]?.toLowerCase();
      if (modeArg !== "lean" && modeArg !== "full") {
        console.log(ansi.yellow("Usage: /mode lean|full"));
        return false;
      }
      try {
        const updated = await ctx.client.request<SessionState>({
          method: "sessions.configure",
          params: { sessionId: session.id, mode: modeArg },
        });
        ctx.setSession(updated);
        console.log(ansi.green(`Switched mode to [${updated.mode.toUpperCase()}].`));
        ctx.printHeader();
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "plan": {
      const planPath = cmd.args[0];
      try {
        const res = await ctx.client.request<PlanTask[] | { tasks: PlanTask[]; path?: string }>({
          method: "plan.read",
          params: { cwd: ctx.cwd, path: planPath },
        });
        const tasks = Array.isArray(res) ? res : (res?.tasks ?? []);
        const displayPath = (!Array.isArray(res) && res?.path) || planPath || "PLAN.md";
        console.log(renderPlan(tasks, displayPath));
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "undo": {
      const checkpointId = cmd.args[0];
      try {
        await ctx.client.request({
          method: "checkpoint.undo",
          params: { sessionId: session.id, checkpointId },
        });
        const refreshed = await ctx.client.request<SessionState>({
          method: "sessions.get",
          params: { sessionId: session.id },
        });
        ctx.setSession(refreshed);
        console.log(
          ansi.green(
            checkpointId
              ? `Reverted to checkpoint ${checkpointId}.`
              : "Reverted last checkpoint."
          )
        );
        ctx.printHeader();
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "escalate": {
      const targetModelId = cmd.args[0] ?? "9router/auto-coding";
      try {
        const updated = await ctx.client.request<SessionState>({
          method: "sessions.configure",
          params: { sessionId: session.id, modelId: targetModelId },
        });
        ctx.setSession(updated);
        console.log(ansi.cyan(`Escalated session to ${updated.modelId}.`));
        ctx.printHeader();
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "clear": {
      try {
        const updated = await ctx.client.request<SessionState | void>({
          method: "sessions.clear",
          params: { sessionId: session.id },
        });
        if (updated && typeof updated === "object" && "id" in updated) {
          ctx.setSession(updated);
        } else {
          const refreshed = await ctx.client.request<SessionState>({
            method: "sessions.get",
            params: { sessionId: session.id },
          });
          ctx.setSession(refreshed);
        }
        console.log(ansi.green("Session messages cleared."));
        ctx.printHeader();
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "checkpoints": {
      try {
        const refreshed = await ctx.client.request<SessionState>({
          method: "sessions.get",
          params: { sessionId: session.id },
        });
        ctx.setSession(refreshed);
        console.log(renderCheckpoints(refreshed.checkpoints));
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "agents": {
      try {
        const res = await ctx.client.request<AgentProfile[] | { agents: AgentProfile[] }>({
          method: "agents.list",
        });
        const agents = Array.isArray(res) ? res : (res?.agents ?? []);
        const target = cmd.args[0];
        if (!target) {
          if (agents.length === 0) {
            console.log(ansi.yellow("No agents available."));
            return false;
          }
          console.log(ansi.bold("Available Agents:"));
          for (const a of agents) {
            const active = a.id === session.agentId ? ansi.green("●") : " ";
            console.log(
              `  ${active} ${ansi.cyan(a.id)} (${a.name}, ${a.role}) — ${a.description} ${ansi.dim(`[${a.defaultModelId}]`)}`
            );
          }
          console.log(ansi.dim("Use /agents <id> to switch active agent."));
          return false;
        }
        const matched = agents.find((a) => a.id.toLowerCase() === target.toLowerCase());
        if (!matched) {
          console.log(
            ansi.yellow(
              `Unknown agent "${target}". Available: ${agents.map((a) => a.id).join(", ")}`
            )
          );
          return false;
        }
        const updated = await ctx.client.request<SessionState>({
          method: "sessions.configure",
          params: { sessionId: session.id, agentId: matched.id, syncAgentModel: true },
        });
        ctx.setSession(updated);
        console.log(
          ansi.green(
            `Switched agent to ${matched.name} (${matched.id}) using ${updated.modelId}.`
          )
        );
        ctx.printHeader();
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "sessions": {
      try {
        let targetId = cmd.args[0];
        if (!targetId) {
          const res = await ctx.client.request<SessionSummary[] | { sessions: SessionSummary[] }>({
            method: "sessions.list",
            params: { cwd: ctx.cwd },
          });
          const list = Array.isArray(res) ? res : (res?.sessions ?? []);
          if (list.length === 0) {
            console.log(ansi.dim("No saved sessions found."));
            return false;
          }
          console.log(ansi.bold("Saved Sessions:"));
          list.forEach((s, idx) => {
            const active = s.id === session.id ? ansi.green("●") : " ";
            console.log(
              `  ${active} ${idx + 1}. ${s.title || "Untitled"} ${ansi.dim(`(${s.id} · ${s.modelId} · ${s.messageCount} msgs)`)}`
            );
          });
          let pick: string;
          try {
            pick = (
              await ctx.rl.question(ansi.bold("Session # or ID (or Enter to cancel): "))
            ).trim();
          } catch {
            return true;
          }
          if (!pick) return false;
          const num = /^\d+$/.test(pick) ? Number.parseInt(pick, 10) : Number.NaN;
          if (!Number.isNaN(num) && num >= 1 && num <= list.length) {
            targetId = list[num - 1]!.id;
          } else {
            targetId = pick;
          }
        }
        const loaded = await ctx.client.request<SessionState>({
          method: "sessions.get",
          params: { sessionId: targetId },
        });
        ctx.setSession(loaded);
        console.log(ansi.green(`Switched to session "${loaded.title}" (${loaded.id}).`));
        ctx.printHeader();
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "new": {
      try {
        const fresh = await ctx.client.request<SessionState>({
          method: "sessions.create",
          params: {
            cwd: ctx.cwd,
            modelId: session.modelId,
            mode: session.mode,
            agentId: session.agentId,
          },
        });
        ctx.setSession(fresh);
        console.log(ansi.green(`Started new session (${fresh.id}).`));
        ctx.printHeader();
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "status": {
      let health: OllamaHealth | undefined = session.metrics.ollamaHealth;
      try {
        health = await ctx.client.request<OllamaHealth>({ method: "health.ollama" });
        if (health) {
          ctx.setSession({
            ...session,
            metrics: { ...session.metrics, ollamaHealth: health },
          });
        }
      } catch {
        // Keep existing health info
      }
      console.log(ansi.bold("Session & Runtime Status:"));
      console.log(`  Session:     ${session.id} (${session.title || "Untitled"})`);
      console.log(`  Model:       ${session.modelId}`);
      console.log(`  Mode:        ${session.mode.toUpperCase()}`);
      console.log(`  Agent:       ${session.agentId ?? "default"}`);
      console.log(`  Checkpoints: ${session.checkpoints.length}`);
      if (health?.reachable) {
        const proc = health.processor ? ` · ${health.processor}` : "";
        const loaded = health.loadedModel ? ` · loaded: ${health.loadedModel}` : "";
        console.log(`  Ollama:      ${ansi.green("reachable")}${proc}${loaded}`);
      } else {
        console.log(`  Ollama:      ${ansi.red("unreachable / offline")}`);
      }
      return false;
    }

    case "security": {
      try {
        const sec = await ctx.client.request<SecurityStatusSnapshot>({
          method: "security.status",
        });
        const activeCount = sec.layers.filter((l) => l.active).length;
        console.log(ansi.bold("7-Layer Security Posture:"));
        console.log(
          `  Layers Active: ${activeCount}/${sec.layers.length} · Audit Chain: ${sec.auditChainValid ? ansi.green("verified") : ansi.red("tampered")}`
        );
        console.log(
          `  Blocked: ${sec.blockedCount} · Redacted: ${sec.redactionCount} · Audit Events: ${sec.totalEvents}`
        );
        for (const layer of sec.layers) {
          const icon = layer.active ? ansi.green("✓") : ansi.yellow("○");
          console.log(`  ${icon} L${layer.layer} ${layer.name} — ${ansi.dim(layer.summary)}`);
        }
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "recommend": {
      try {
        const report = await ctx.client.request<SystemRecommendationReport>({
          method: "system.recommend",
        });
        const hw = report.hardware;
        console.log(
          ansi.bold(
            `Hardware: ${hw.gpuName || hw.cpuModel} · ${hw.totalMemoryGb} GB RAM · ~${hw.usableGpuBudgetGb} GB GPU budget`
          )
        );
        for (const rec of report.recommendations) {
          const installed = rec.installed ? ansi.green(" [installed]") : "";
          const best = rec.isBestPrimary ? ansi.cyan(" ★ BEST") : "";
          console.log(
            `  [${rec.fit.toUpperCase()}] ${rec.model.label} (${rec.model.id})${best}${installed}`
          );
          console.log(`    ${ansi.dim(rec.reason)}`);
        }
      } catch (err) {
        console.error(ansi.red(err instanceof Error ? err.message : String(err)));
      }
      return false;
    }

    case "paste": {
      const res = captureClipboardImage();
      if (res.ok && res.path) {
        console.log(
          ansi.green(
            `Captured clipboard image to ${res.path}. Reference it in your next prompt with @"${res.path}".`
          )
        );
      } else {
        console.log(
          ansi.yellow(
            `${res.error || "No image found in clipboard."} In plain mode, attach images directly using @image.png or @"path/to/screenshot.png".`
          )
        );
      }
      return false;
    }

    case "themes":
    case "details":
    case "thinking":
    case "sidebar":
    case "diff": {
      console.log(
        ansi.yellow(
          `/${cmd.command} is only available in full-screen TUI mode (unset LOCALCODE_PLAIN_UI and run in a TTY).`
        )
      );
      return false;
    }

    default:
      return false;
  }
}
