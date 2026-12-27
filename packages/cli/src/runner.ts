import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  classifyCommand,
  type AgentEvent,
  type PlanTask,
  type PromptMode,
  type SessionState,
} from "@localcode/core";
import { ansi, formatDuration } from "./ansi.js";
import { createLocalCodeClient, type LocalCodeClient } from "./client.js";
import { renderToolCall, renderToolResult, summarizeToolTarget } from "./ui.js";

export interface RunnerOptions {
  cwd: string;
  planPath: string;
  taskId?: string;
  modelId?: string;
  mode?: PromptMode;
  verifyCommand?: string;
  autoApprove: boolean;
  connectUrl?: string;
  json?: boolean;
}

export interface VerifyResult {
  command: string;
  exitCode: number;
  ok: boolean;
  output: string;
  durationMs: number;
}

export interface RunnerResult {
  ok: boolean;
  exitCode: 0 | 1;
  task?: {
    id: string;
    title: string;
  };
  sessionId?: string;
  modelId?: string;
  mode?: PromptMode;
  durationMs: number;
  changedFiles: string[];
  toolCalls: number;
  loopPaused: boolean;
  verify?: VerifyResult;
  error?: string;
}

export interface RunnerDeps {
  client?: LocalCodeClient;
  log?: (line: string) => void;
  runVerify?: (command: string, cwd: string) => Promise<VerifyResult>;
}

/**
 * Selects the requested task by ID (case-insensitive) or the first unchecked task.
 */
export function selectPlanTask(tasks: PlanTask[], taskId?: string): PlanTask | null {
  if (taskId) {
    const normalized = taskId.trim().toLowerCase();
    return tasks.find((t) => t.id.toLowerCase() === normalized) ?? null;
  }
  return tasks.find((t) => !t.done) ?? null;
}

/**
 * Builds a concise prompt for headless task execution.
 */
export function buildTaskPrompt(task: PlanTask, planPath: string): string {
  const parts: string[] = [
    `Execute task ${task.id} from ${planPath}:`,
    `Title: ${task.title}`,
  ];
  if (task.files.length > 0) {
    parts.push(`Target files: ${task.files.join(", ")}`);
  }
  if (task.verifyCommand) {
    parts.push(`Verification command: ${task.verifyCommand}`);
  }
  parts.push(
    "Make the minimal, clean code changes required to complete this task. Do not modify unrelated files."
  );
  return parts.join("\n");
}

/**
 * Runs a shell verification command in `cwd` and captures output & exit code.
 */
export function executeVerifyCommand(
  command: string,
  cwd: string
): Promise<VerifyResult> {
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: string[] = [];
    child.stdout?.on("data", (d: Buffer) => chunks.push(d.toString("utf8")));
    child.stderr?.on("data", (d: Buffer) => chunks.push(d.toString("utf8")));

    child.on("error", (err) => {
      resolve({
        command,
        exitCode: 1,
        ok: false,
        output: err.message,
        durationMs: Date.now() - start,
      });
    });

    child.on("close", (code) => {
      const exitCode = code ?? 1;
      resolve({
        command,
        exitCode,
        ok: exitCode === 0,
        output: chunks.join("").trim(),
        durationMs: Date.now() - start,
      });
    });
  });
}

/**
 * Runs a single task from PLAN.md in a fresh isolated session.
 */
export async function runHeadlessTask(
  opts: RunnerOptions,
  deps: RunnerDeps = {}
): Promise<RunnerResult> {
  const startedAt = Date.now();
  const ownsClient = !deps.client;
  const log =
    deps.log ??
    ((line: string) => {
      if (opts.json) {
        console.error(line);
      } else {
        console.log(line);
      }
    });
  const verifyRunner = deps.runVerify ?? executeVerifyCommand;

  let client: LocalCodeClient | undefined = deps.client;

  try {
    if (!client) {
      client = await createLocalCodeClient({ connectUrl: opts.connectUrl });
    }

    const planRes = await client.request<PlanTask[] | { tasks: PlanTask[] }>({
      method: "plan.read",
      params: { cwd: opts.cwd, path: opts.planPath },
    });
    const tasks = Array.isArray(planRes) ? planRes : (planRes?.tasks ?? []);

    const task = selectPlanTask(tasks, opts.taskId);
    if (!task) {
      const reason = opts.taskId
        ? `Task "${opts.taskId}" not found in ${opts.planPath}`
        : `No unchecked tasks remaining in ${opts.planPath}`;
      return {
        ok: false,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        changedFiles: [],
        toolCalls: 0,
        loopPaused: false,
        error: reason,
      };
    }

    log(ansi.bold(`Running ${task.id}: ${task.title}`));

    const session = await client.request<SessionState>({
      method: "sessions.create",
      params: {
        cwd: opts.cwd,
        modelId: opts.modelId,
        mode: opts.mode,
        title: `Run ${task.id}: ${task.title}`,
      },
    });

    let toolCalls = 0;
    let loopPaused = false;
    let streamError: string | undefined;
    const toolTargets = new Map<string, string>();
    const changedSet = new Set<string>();

    const unsubscribe = client.onEvent((event: AgentEvent) => {
      if ("sessionId" in event && event.sessionId && event.sessionId !== session.id) {
        return;
      }

      switch (event.type) {
        case "tool.call": {
          toolCalls++;
          toolTargets.set(event.tool.id, summarizeToolTarget(event.tool));
          log(renderToolCall(event.tool));
          break;
        }
        case "tool.approval_required": {
          let approved = opts.autoApprove;
          if (approved && event.tool.name === "run_command") {
            const cmd =
              typeof event.tool.args?.command === "string"
                ? event.tool.args.command
                : typeof event.tool.args?.cmd === "string"
                  ? event.tool.args.cmd
                  : "";
            if (cmd) {
              const policy = classifyCommand(cmd);
              if (policy.level === "elevated" || policy.level === "blocked") {
                approved = false;
                log(
                  ansi.yellow(
                    `Headless mode rejected ${policy.level} command (${policy.reason ?? "Security Layer 2"}): ${cmd}`
                  )
                );
              }
            }
          } else if (!approved) {
            log(
              ansi.yellow(
                `Headless mode rejected ${event.tool.name} (pass --auto-approve to allow edits/commands).`
              )
            );
          }
          void client!
            .request({
              method: "tool.approve",
              params: {
                sessionId: session.id,
                approvalId: event.approvalId,
                approved,
              },
            })
            .catch((err) => {
              log(ansi.red(`Approval error: ${err instanceof Error ? err.message : String(err)}`));
            });
          break;
        }
        case "tool.result": {
          if (event.ok && event.diff?.path) {
            changedSet.add(event.diff.path);
          }
          log(renderToolResult(event, toolTargets.get(event.toolCallId)));
          break;
        }
        case "loop.paused": {
          loopPaused = true;
          log(ansi.yellow(`Loop Guard paused: ${event.payload.reason}. Stopping headless run.`));
          void client!
            .request({
              method: "loop.resolve",
              params: { sessionId: session.id, action: "stop" },
            })
            .catch((err) => {
              log(
                ansi.red(`Loop resolve error: ${err instanceof Error ? err.message : String(err)}`)
              );
            });
          break;
        }
        case "error": {
          streamError = event.message;
          log(ansi.red(`Error: ${event.message}`));
          break;
        }
      }
    });

    try {
      const existingTaskFiles = task.files.filter((f) => {
        try {
          const resolved = path.resolve(opts.cwd, f);
          return fs.existsSync(resolved) && fs.statSync(resolved).isFile();
        } catch {
          return false;
        }
      });

      await client.request({
        method: "chat.send",
        params: {
          sessionId: session.id,
          text: buildTaskPrompt(task, opts.planPath),
          attachedFiles: existingTaskFiles.length > 0 ? existingTaskFiles : undefined,
          autoApprove: opts.autoApprove,
        },
      });

      // Refresh session for final changedFiles list
      try {
        const finalSession = await client.request<SessionState>({
          method: "sessions.get",
          params: { sessionId: session.id },
        });
        for (const f of finalSession.changedFiles ?? []) {
          changedSet.add(f);
        }
      } catch {
        // Use accumulated changedSet
      }
    } finally {
      unsubscribe();
    }

    const verifyCmd = opts.verifyCommand ?? task.verifyCommand;
    let verify: VerifyResult | undefined;
    if (verifyCmd && !streamError && !loopPaused) {
      log(ansi.cyan(`▸ verify ${verifyCmd}`));
      verify = await verifyRunner(verifyCmd, opts.cwd);
      const statusIcon = verify.ok ? ansi.green("✓") : ansi.red("✗");
      log(`${statusIcon} verify exited ${verify.exitCode} (${formatDuration(verify.durationMs)})`);
    }

    const ok = !streamError && !loopPaused && (verify ? verify.ok : true);
    return {
      ok,
      exitCode: ok ? 0 : 1,
      task: { id: task.id, title: task.title },
      sessionId: session.id,
      modelId: session.modelId,
      mode: session.mode,
      durationMs: Date.now() - startedAt,
      changedFiles: [...changedSet],
      toolCalls,
      loopPaused,
      verify,
      error: streamError ?? (loopPaused ? "Stopped by Loop Guard" : undefined),
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      changedFiles: [],
      toolCalls: 0,
      loopPaused: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (ownsClient && client) {
      await client.close();
    }
  }
}

/**
 * Formats the final headless runner summary as JSON or human-readable text.
 */
export function formatRunnerSummary(result: RunnerResult, asJson = false): string {
  if (asJson) {
    return JSON.stringify(result, null, 2);
  }

  const badge = result.ok ? ansi.bold(ansi.green("PASS")) : ansi.bold(ansi.red("FAIL"));
  const lines: string[] = [
    "",
    `${badge}  ${result.task ? `${result.task.id}: ${result.task.title}` : "Task run"}`,
    `  Duration: ${formatDuration(result.durationMs)}`,
  ];

  if (result.modelId) {
    lines.push(`  Model:    ${result.modelId} [${result.mode ?? "lean"}]`);
  }
  lines.push(
    `  Files:    ${result.changedFiles.length > 0 ? result.changedFiles.join(", ") : "(none)"}`
  );
  if (result.verify) {
    const vStatus = result.verify.ok ? ansi.green("passed") : ansi.red(`failed (exit ${result.verify.exitCode})`);
    lines.push(`  Verify:   ${vStatus} — ${result.verify.command}`);
  }
  if (result.error) {
    lines.push(`  Error:    ${ansi.red(result.error)}`);
  }
  return lines.join("\n");
}
