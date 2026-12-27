#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDaemonServer, type PromptMode } from "@localcode/core";
import { ansi } from "./ansi.js";
import { runInteractive } from "./interactive.js";
import { formatRunnerSummary, runHeadlessTask } from "./runner.js";

export type ParsedCliArgs =
  | { kind: "help" }
  | { kind: "version" }
  | {
      kind: "interactive";
      cwd: string;
      modelId?: string;
      mode?: PromptMode;
      connectUrl?: string;
    }
  | {
      kind: "run";
      cwd: string;
      planPath: string;
      taskId?: string;
      modelId?: string;
      mode?: PromptMode;
      verifyCommand?: string;
      autoApprove: boolean;
      json: boolean;
      connectUrl?: string;
    }
  | {
      kind: "daemon";
      port: number;
      host?: string;
      authToken?: string;
    };

const CLI_VERSION = "0.1.0";

function normalizeArgv(argv: string[]): string[] {
  const out: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("--") && arg.includes("=")) {
      const idx = arg.indexOf("=");
      out.push(arg.slice(0, idx), arg.slice(idx + 1));
    } else {
      out.push(arg);
    }
  }
  return out;
}

function parseMode(val: string | undefined): PromptMode {
  if (val === "lean" || val === "full") return val;
  throw new Error(`Invalid --mode "${val ?? ""}". Expected "lean" or "full".`);
}

function takeValue(args: string[], index: number, flag: string): string {
  const val = args[index + 1];
  if (val === undefined || val.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

export function parseCliArgs(rawArgv: string[], defaultCwd = process.cwd()): ParsedCliArgs {
  const args = normalizeArgv(rawArgv);

  if (args.includes("--help") || args.includes("-h")) {
    return { kind: "help" };
  }
  if (args.includes("--version") || args.includes("-v")) {
    return { kind: "version" };
  }

  const first = args[0];

  if (first === "daemon") {
    let port = 4319;
    let host: string | undefined;
    let authToken: string | undefined;
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === "--port" || a === "-p") {
        const raw = takeValue(args, i, a);
        i++;
        const parsed = Number.parseInt(raw, 10);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65535) {
          throw new Error(`Invalid port: ${raw}`);
        }
        port = parsed;
      } else if (a === "--host") {
        host = takeValue(args, i, a);
        i++;
      } else if (a === "--token") {
        authToken = takeValue(args, i, a);
        i++;
      } else {
        throw new Error(`Unknown option for daemon: ${a}`);
      }
    }
    return {
      kind: "daemon",
      port,
      ...(host !== undefined ? { host } : {}),
      ...(authToken !== undefined ? { authToken } : {}),
    };
  }

  if (first === "run") {
    let cwd = defaultCwd;
    let planPath = "PLAN.md";
    let taskId: string | undefined;
    let modelId: string | undefined;
    let mode: PromptMode | undefined;
    let verifyCommand: string | undefined;
    let autoApprove = false;
    let json = false;
    let connectUrl: string | undefined;

    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      switch (a) {
        case "--plan":
          planPath = takeValue(args, i, a);
          i++;
          break;
        case "--task":
          taskId = takeValue(args, i, a);
          i++;
          break;
        case "--model":
        case "-m":
          modelId = takeValue(args, i, a);
          i++;
          break;
        case "--mode":
          mode = parseMode(takeValue(args, i, a));
          i++;
          break;
        case "--verify":
          verifyCommand = takeValue(args, i, a);
          i++;
          break;
        case "--auto-approve":
          autoApprove = true;
          break;
        case "--json":
          json = true;
          break;
        case "--connect":
          connectUrl = takeValue(args, i, a);
          i++;
          break;
        case "--cwd":
          cwd = path.resolve(defaultCwd, takeValue(args, i, a));
          i++;
          break;
        default:
          throw new Error(`Unknown option for run: ${a}`);
      }
    }

    return {
      kind: "run",
      cwd,
      planPath,
      taskId,
      modelId,
      mode,
      verifyCommand,
      autoApprove,
      json,
      connectUrl,
    };
  }

  // Default: interactive mode
  let cwd = defaultCwd;
  let modelId: string | undefined;
  let mode: PromptMode | undefined;
  let connectUrl: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    switch (a) {
      case "--model":
      case "-m":
        modelId = takeValue(args, i, a);
        i++;
        break;
      case "--mode":
        mode = parseMode(takeValue(args, i, a));
        i++;
        break;
      case "--connect":
        connectUrl = takeValue(args, i, a);
        i++;
        break;
      case "--cwd":
        cwd = path.resolve(defaultCwd, takeValue(args, i, a));
        i++;
        break;
      default:
        throw new Error(`Unknown option: ${a}`);
    }
  }

  return {
    kind: "interactive",
    cwd,
    modelId,
    mode,
    connectUrl,
  };
}

export function renderCliUsage(): string {
  return [
    ansi.bold("localcode") + ansi.dim(` v${CLI_VERSION}`),
    "",
    ansi.bold("Usage:"),
    "  localcode [--model <id>] [--mode lean|full] [--connect <ws-url>] [--cwd <dir>]",
    "  localcode run [--plan PLAN.md] [--task T1] [--model <id>] [--verify <cmd>] [--auto-approve] [--json]",
    "  localcode daemon [--port 4319] [--host 127.0.0.1] [--token <secret>]",
    "",
    ansi.bold("Examples:"),
    "  localcode",
    "  localcode --model ollama/qwen3.5:9b-mlx",
    "  localcode --connect ws://127.0.0.1:4319",
    "  localcode run --plan PLAN.md --task T1 --model ollama/qwen3.5:9b-mlx --verify \"npm test\" --auto-approve",
    "  localcode daemon --port 4319",
  ].join("\n");
}

async function main(): Promise<void> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(ansi.red(err instanceof Error ? err.message : String(err)));
    console.error("");
    console.error(renderCliUsage());
    process.exitCode = 1;
    return;
  }

  switch (parsed.kind) {
    case "help":
      console.log(renderCliUsage());
      return;

    case "version":
      console.log(CLI_VERSION);
      return;

    case "daemon": {
      const handle = await startDaemonServer({
        port: parsed.port,
        host: parsed.host,
        authToken: parsed.authToken,
      });
      console.log(
        ansi.green(`LocalCode daemon listening on ws://${handle.host}:${handle.port}`)
      );
      let closing = false;
      const shutdown = () => {
        if (closing) return;
        closing = true;
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        void handle.close().catch((err) => {
          console.error(ansi.red(err instanceof Error ? err.message : String(err)));
          process.exitCode = 1;
        });
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      return;
    }

    case "run": {
      const result = await runHeadlessTask({
        cwd: parsed.cwd,
        planPath: parsed.planPath,
        taskId: parsed.taskId,
        modelId: parsed.modelId,
        mode: parsed.mode,
        verifyCommand: parsed.verifyCommand,
        autoApprove: parsed.autoApprove,
        json: parsed.json,
        connectUrl: parsed.connectUrl,
      });
      console.log(formatRunnerSummary(result, parsed.json));
      process.exitCode = result.exitCode;
      return;
    }

    case "interactive": {
      await runInteractive({
        cwd: parsed.cwd,
        modelId: parsed.modelId,
        mode: parsed.mode,
        connectUrl: parsed.connectUrl,
      });
      process.exit(process.exitCode ?? 0);
    }
  }
}

function isCurrentMainModule(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    return (
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return (
      path.resolve(process.argv[1]) ===
      path.resolve(fileURLToPath(import.meta.url))
    );
  }
}

const isMainModule = isCurrentMainModule();

if (isMainModule) {
  main().catch((err) => {
    console.error(ansi.red(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  });
}
