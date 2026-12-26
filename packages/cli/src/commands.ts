export type SlashCommandName =
  | "agents"
  | "model"
  | "mode"
  | "paste"
  | "recommend"
  | "plan"
  | "undo"
  | "escalate"
  | "clear"
  | "checkpoints"
  | "sessions"
  | "new"
  | "themes"
  | "status"
  | "security"
  | "details"
  | "thinking"
  | "sidebar"
  | "diff"
  | "help"
  | "exit";

export interface ParsedSlashCommand {
  command: SlashCommandName | string;
  args: string[];
  rawArgs: string;
  known: boolean;
}

export interface SlashCommandSpec {
  usage: string;
  description: string;
  shortcut?: string;
}

export const SLASH_COMMANDS_HELP: readonly SlashCommandSpec[] = [
  { usage: "/agents [id]", description: "Pick active local agent (primary & subagents)", shortcut: "ctrl+x a" },
  { usage: "/model [id]", description: "Pick active model (grouped by tier)", shortcut: "ctrl+x m" },
  { usage: "/recommend", description: "Recommend best models for your hardware", shortcut: "ctrl+x r" },
  { usage: "/paste", description: "Attach screenshot from clipboard", shortcut: "ctrl+x v" },
  { usage: "/mode lean|full", description: "Switch prompt mode (lean or full)" },
  { usage: "/sessions", description: "Switch or resume a saved session", shortcut: "ctrl+x l" },
  { usage: "/new", description: "Start a fresh session", shortcut: "ctrl+x n" },
  { usage: "/plan [path]", description: "Show PLAN.md task checklist", shortcut: "ctrl+x p" },
  { usage: "/checkpoints", description: "Open checkpoint timeline", shortcut: "ctrl+x g" },
  { usage: "/undo [id]", description: "Revert last checkpoint (or specified ID)", shortcut: "ctrl+x u" },
  { usage: "/escalate [modelId]", description: "Escalate to 9router/auto-coding or given model", shortcut: "ctrl+x e" },
  { usage: "/details", description: "Toggle expanded tool call details", shortcut: "ctrl+x d" },
  { usage: "/thinking", description: "Toggle <think> reasoning block visibility", shortcut: "ctrl+t" },
  { usage: "/sidebar", description: "Toggle right sidebar visibility", shortcut: "ctrl+x b" },
  { usage: "/diff [auto|unified|split]", description: "Switch diff viewer layout" },
  { usage: "/themes [name]", description: "Open live-preview theme picker", shortcut: "ctrl+x t" },
  { usage: "/status", description: "Show Ollama GPU/VRAM & provider diagnostics", shortcut: "ctrl+x s" },
  { usage: "/security", description: "View 7-layer security posture & audit log", shortcut: "ctrl+x s" },
  { usage: "/clear", description: "Clear current session messages", shortcut: "ctrl+x c" },
  { usage: "/help", description: "Show this help message", shortcut: "ctrl+x h" },
  { usage: "/exit", description: "Exit LocalCode CLI", shortcut: "ctrl+x q" },
];

const KNOWN_COMMANDS = new Set<SlashCommandName>([
  "agents",
  "model",
  "mode",
  "paste",
  "recommend",
  "plan",
  "undo",
  "escalate",
  "clear",
  "checkpoints",
  "sessions",
  "new",
  "themes",
  "status",
  "security",
  "details",
  "thinking",
  "sidebar",
  "diff",
  "help",
  "exit",
]);

const ALIASES: Record<string, SlashCommandName> = {
  quit: "exit",
  q: "exit",
  "?": "help",
  agent: "agents",
  models: "model",
  screenshot: "paste",
  hardware: "recommend",
  rec: "recommend",
  theme: "themes",
  timeline: "checkpoints",
};

/**
 * Tokenizes arguments respecting single and double quotes.
 */
function tokenizeArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

/**
 * Parses a slash command string like `/mode lean` or `/escalate 9router/auto-coding`.
 * Returns `null` if the input is not a slash command.
 */
export function parseSlashCommand(input: string): ParsedSlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }

  const withoutSlash = trimmed.slice(1);
  if (!withoutSlash) {
    return null;
  }

  const spaceIdx = withoutSlash.search(/\s/);
  const rawName = (spaceIdx === -1 ? withoutSlash : withoutSlash.slice(0, spaceIdx)).toLowerCase();
  const rawArgs = spaceIdx === -1 ? "" : withoutSlash.slice(spaceIdx + 1).trim();

  const resolvedName = ALIASES[rawName] ?? rawName;
  const known = KNOWN_COMMANDS.has(resolvedName as SlashCommandName);

  return {
    command: resolvedName,
    args: tokenizeArgs(rawArgs),
    rawArgs,
    known,
  };
}
