import readline from "node:readline/promises";
import type {
  AgentEvent,
  ModelConfig,
  PlanTask,
  PromptMode,
  SessionState,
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

  let models: ModelConfig[] = [];
  try {
    const res = await client.request<ModelConfig[] | { models: ModelConfig[] }>({
      method: "models.list",
    });
    models = Array.isArray(res) ? res : (res?.models ?? []);
  } catch {
    models = [];
  }

  let session = await client.request<SessionState>({
    method: "sessions.create",
    params: {
      cwd: opts.cwd,
      modelId: opts.modelId,
      mode: opts.mode,
    },
  });

  // Fetch Ollama health once on startup if not already populated
  if (!session.metrics.ollamaHealth) {
    try {
      const health = await client.request<SessionState["metrics"]["ollamaHealth"]>({
        method: "health.ollama",
      });
      if (health) {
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
  const toolTargets = new Map<string, string>();
  let promptChain: Promise<void> = Promise.resolve();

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

  const unsubscribe = client.onEvent((event: AgentEvent) => {
    switch (event.type) {
      case "session.state": {
        if (event.session.id === session.id) {
          session = event.session;
        }
        break;
      }

      case "metrics.update": {
        if (event.sessionId === session.id) {
          session = { ...session, metrics: event.metrics };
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
          void client.request({
            method: "tool.approve",
            params: {
              sessionId: session.id,
              approvalId: event.approvalId,
              approved: true,
            },
          });
          return;
        }

        enqueuePrompt(async () => {
          console.log("");
          console.log(renderApprovalPrompt(event.tool, event.diff));
          const answer = (await rl.question(ansi.bold("Approve? [y/n/a]: "))).trim().toLowerCase();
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
          const choice = (await rl.question(ansi.bold("Choose [1/2/3]: "))).trim();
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
        console.log(renderTurnFooter(event.durationMs, event.tokensPerSec, session.metrics));
        break;
      }

      case "error": {
        if (event.sessionId && event.sessionId !== session.id) return;
        ensureNewline();
        turnInFlight = false;
        console.error(ansi.red(`Error: ${event.message}`));
        break;
      }
    }
  });

  const onSigInt = () => {
    if (turnInFlight) {
      ensureNewline();
      console.log(ansi.yellow("\nAborting active turn…"));
      void client.request({
        method: "chat.abort",
        params: { sessionId: session.id },
      });
    } else {
      console.log(ansi.dim("\nGoodbye."));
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

  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question(`${ansi.bold(ansi.cyan("›"))} `);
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
          rl,
          cwd: opts.cwd,
          getSession: () => session,
          setSession: (next) => {
            session = next;
          },
          models,
          printHeader,
        });
        if (shouldExit) break;
        continue;
      }

      const mentions = extractFileMentions(trimmed, opts.cwd);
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

      turnInFlight = true;
      try {
        await client.request({
          method: "chat.send",
          params: {
            sessionId: session.id,
            text: mentions.cleanedText,
            attachedFiles: mentions.attachedFiles.length > 0 ? mentions.attachedFiles : undefined,
            autoApprove: autoApproveSession,
          },
        });
        // Wait for any in-flight interactive approval / loop prompt to finish
        await promptChain;
        // Refresh session state
        try {
          session = await client.request<SessionState>({
            method: "sessions.get",
            params: { sessionId: session.id },
          });
        } catch {
          // Ignore refresh error
        }
      } catch (err) {
        ensureNewline();
        const msg = err instanceof Error ? err.message : String(err);
        console.error(ansi.red(`Request failed: ${msg}`));
      } finally {
        turnInFlight = false;
      }
      console.log("");
    }
  } finally {
    process.off("SIGINT", onSigInt);
    unsubscribe();
    rl.close();
    await client.close();
  }
}

interface SlashCommandContext {
  client: LocalCodeClient;
  rl: readline.Interface;
  cwd: string;
  getSession: () => SessionState;
  setSession: (s: SessionState) => void;
  models: ModelConfig[];
  printHeader: () => void;
}

async function handleSlashCommand(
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
        const pick = (await ctx.rl.question(ansi.bold("Model # (or Enter to cancel): "))).trim();
        if (!pick) return false;

        const num = Number.parseInt(pick, 10);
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

    default:
      return false;
  }
}
