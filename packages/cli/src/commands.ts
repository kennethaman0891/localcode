export type SlashCommandName =
  | "model"
  | "mode"
  | "plan"
  | "undo"
  | "escalate"
  | "clear"
  | "checkpoints"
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
}

export const SLASH_COMMANDS_HELP: readonly SlashCommandSpec[] = [
  { usage: "/model [id]", description: "Pick active model (grouped by tier)" },
  { usage: "/mode lean|full", description: "Switch prompt mode (lean or full)" },
  { usage: "/plan [path]", description: "Show PLAN.md task checklist" },
  { usage: "/undo [id]", description: "Revert last checkpoint (or specified ID)" },
  { usage: "/escalate [modelId]", description: "Escalate to 9router/auto-coding or given model" },
  { usage: "/clear", description: "Clear current session messages" },
  { usage: "/checkpoints", description: "List saved checkpoints" },
  { usage: "/help", description: "Show this help message" },
  { usage: "/exit", description: "Exit LocalCode CLI" },
];

const KNOWN_COMMANDS = new Set<SlashCommandName>([
  "model",
  "mode",
  "plan",
  "undo",
  "escalate",
  "clear",
  "checkpoints",
  "help",
  "exit",
]);

const ALIASES: Record<string, SlashCommandName> = {
  quit: "exit",
  q: "exit",
  "?": "help",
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
