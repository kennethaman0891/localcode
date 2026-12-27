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
  name: SlashCommandName;
  usage: string;
  description: string;
  shortcut?: string;
  aliases?: readonly string[];
}

export const SLASH_COMMANDS_HELP: readonly SlashCommandSpec[] = [
  { name: "agents", usage: "/agents [id]", description: "Pick active local agent (primary & subagents)", shortcut: "ctrl+x a", aliases: ["agent"] },
  { name: "model", usage: "/model [id]", description: "Pick active model (grouped by tier)", shortcut: "ctrl+x m", aliases: ["models", "mod"] },
  { name: "recommend", usage: "/recommend", description: "Recommend best models for your hardware", shortcut: "ctrl+x r", aliases: ["hardware", "rec", "hw"] },
  { name: "paste", usage: "/paste", description: "Attach screenshot from clipboard", shortcut: "ctrl+x v", aliases: ["screenshot", "img", "image", "clip"] },
  { name: "mode", usage: "/mode lean|full", description: "Switch prompt mode (lean or full)" },
  { name: "sessions", usage: "/sessions", description: "Switch or resume a saved session", shortcut: "ctrl+x l", aliases: ["session", "sess", "resume", "history"] },
  { name: "new", usage: "/new", description: "Start a fresh session", shortcut: "ctrl+x n", aliases: ["fresh", "reset"] },
  { name: "plan", usage: "/plan [path]", description: "Show PLAN.md task checklist", shortcut: "ctrl+x p", aliases: ["tasks", "todo"] },
  { name: "checkpoints", usage: "/checkpoints", description: "Open checkpoint timeline", shortcut: "ctrl+x g", aliases: ["checkpoint", "timeline", "cp"] },
  { name: "undo", usage: "/undo [id]", description: "Revert last checkpoint (or specified ID)", shortcut: "ctrl+x u", aliases: ["revert", "back"] },
  { name: "escalate", usage: "/escalate [modelId]", description: "Escalate to 9router/auto-coding or given model", shortcut: "ctrl+x e", aliases: ["esc", "9router"] },
  { name: "details", usage: "/details", description: "Toggle expanded tool call details", shortcut: "ctrl+x d", aliases: ["detail", "tools"] },
  { name: "thinking", usage: "/thinking [on|off]", description: "Show or hide <think> reasoning blocks", shortcut: "ctrl+t", aliases: ["think", "reasoning"] },
  { name: "sidebar", usage: "/sidebar", description: "Toggle right sidebar visibility", shortcut: "ctrl+x b", aliases: ["side", "panel"] },
  { name: "diff", usage: "/diff [auto|unified|split]", description: "Switch diff viewer layout", aliases: ["diffs"] },
  { name: "themes", usage: "/themes [name]", description: "Open live-preview theme picker", shortcut: "ctrl+x t", aliases: ["theme", "color", "colors"] },
  { name: "status", usage: "/status", description: "Show Ollama GPU/VRAM & provider diagnostics", shortcut: "ctrl+x s", aliases: ["health", "gpu", "ollama", "diag"] },
  { name: "security", usage: "/security", description: "View 7-layer security posture & audit log", aliases: ["sec", "audit"] },
  { name: "clear", usage: "/clear", description: "Clear current session messages", shortcut: "ctrl+x c", aliases: ["cls", "clean"] },
  { name: "help", usage: "/help", description: "Show this help message", shortcut: "ctrl+x h", aliases: ["?", "h", "commands"] },
  { name: "exit", usage: "/exit", description: "Exit LocalCode CLI", shortcut: "ctrl+x q", aliases: ["quit", "q", "bye"] },
];

const KNOWN_COMMANDS = new Set<SlashCommandName>(
  SLASH_COMMANDS_HELP.map((spec) => spec.name)
);

export const SLASH_COMMAND_ALIASES: Readonly<Record<string, SlashCommandName>> = Object.freeze(
  SLASH_COMMANDS_HELP.reduce<Record<string, SlashCommandName>>((acc, spec) => {
    if (spec.aliases) {
      for (const alias of spec.aliases) {
        acc[alias] = spec.name;
      }
    }
    return acc;
  }, Object.create(null) as Record<string, SlashCommandName>)
);

/**
 * Optimal string alignment (Damerau-Levenshtein) distance for typo tolerance
 * (handles single-char insertions, deletions, substitutions, and adjacent transpositions).
 */
function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2]![j - 2]! + cost);
      }
      dp[i]![j] = val;
    }
  }
  return dp[m]![n]!;
}

function subsequenceBonus(target: string, query: string): number | null {
  let qi = 0;
  let consecutive = 0;
  let bonus = 0;
  for (let i = 0; i < target.length && qi < query.length; i++) {
    if (target[i] === query[qi]) {
      qi++;
      consecutive++;
      bonus += consecutive * 4;
      if (i === 0) bonus += 8;
    } else {
      consecutive = 0;
    }
  }
  return qi === query.length ? bonus : null;
}

/**
 * Ranks and filters all available slash commands for autocomplete.
 *
 * Priority tiers:
 * 1. Exact canonical command name (`/sessions`)
 * 2. Exact alias (`/session`, `/q`, `/?`)
 * 3. Canonical command name prefix (`/s` -> `/sessions`, `/sidebar`, `/status`, `/security`)
 * 4. Alias prefix (`/qu` -> `/exit`, `/ti` -> `/checkpoints`)
 * 5. Substring in canonical command name
 * 6. Substring in alias
 * 7. Subsequence fuzzy match in name or alias (query len >= 2)
 * 8. Typo-tolerant Damerau-Levenshtein match on name or alias (query len >= 3)
 * 9. Description match (query len >= 2, so single letters stay focused on command names)
 */
export function matchSlashCommands(query: string): SlashCommandSpec[] {
  const q = query.trim().toLowerCase().replace(/^\/+/, "");
  if (!q) {
    return [...SLASH_COMMANDS_HELP];
  }

  const scored: Array<{ spec: SlashCommandSpec; score: number; index: number }> = [];

  for (let index = 0; index < SLASH_COMMANDS_HELP.length; index++) {
    const spec = SLASH_COMMANDS_HELP[index]!;
    const name = spec.name.toLowerCase();
    const aliases = spec.aliases ?? [];
    const desc = spec.description.toLowerCase();

    let bestScore = -1;

    // Tier 1: Exact canonical name
    if (name === q) {
      bestScore = Math.max(bestScore, 10000);
    }

    // Tier 2: Exact alias
    if (aliases.includes(q)) {
      bestScore = Math.max(bestScore, 9000);
    }

    // Tier 3: Canonical name prefix (preserves curated order within same tier)
    if (name.startsWith(q)) {
      bestScore = Math.max(bestScore, 8000 - index * 2);
    }

    // Tier 4: Alias prefix
    for (const alias of aliases) {
      if (alias.startsWith(q)) {
        bestScore = Math.max(bestScore, 7000 - (alias.length - q.length) - index);
      }
    }

    // Tier 5 & 6: Substring in canonical name or alias (2+ chars so single-letter typing stays focused on prefixes)
    if (q.length >= 2) {
      const nameIdx = name.indexOf(q);
      if (nameIdx > 0) {
        bestScore = Math.max(bestScore, 5000 - nameIdx * 10 - index);
      }

      for (const alias of aliases) {
        const aIdx = alias.indexOf(q);
        if (aIdx > 0) {
          bestScore = Math.max(bestScore, 4000 - aIdx * 10 - index);
        }
      }
    }

    // Tier 7: Subsequence fuzzy match (2+ chars)
    if (q.length >= 2) {
      const nameSub = subsequenceBonus(name, q);
      if (nameSub !== null) {
        bestScore = Math.max(bestScore, 3000 + nameSub - index);
      }
      for (const alias of aliases) {
        const aliasSub = subsequenceBonus(alias, q);
        if (aliasSub !== null) {
          bestScore = Math.max(bestScore, 2800 + aliasSub - index);
        }
      }
    }

    // Tier 8: Typo-tolerant edit distance (3+ chars)
    if (q.length >= 3) {
      const maxDist = q.length >= 5 ? 2 : 1;
      const distName = damerauLevenshtein(q, name);
      if (distName <= maxDist) {
        bestScore = Math.max(bestScore, 2000 - distName * 200 - index);
      }
      // Also check prefix edit distance for partial typos (e.g. "sesio" -> "sessions")
      if (name.length > q.length) {
        const prefixSlice = name.slice(0, q.length);
        const distPrefix = damerauLevenshtein(q, prefixSlice);
        if (distPrefix <= 1) {
          bestScore = Math.max(bestScore, 1900 - distPrefix * 200 - index);
        }
      }
      for (const alias of aliases) {
        if (alias.length < 3) continue;
        const distAlias = damerauLevenshtein(q, alias);
        if (distAlias <= maxDist) {
          bestScore = Math.max(bestScore, 1800 - distAlias * 200 - index);
        }
      }
    }

    // Tier 9: Description match (2+ chars so single-letter typing stays crisp)
    if (q.length >= 2) {
      const descIdx = desc.indexOf(q);
      if (descIdx !== -1) {
        const wordStartBonus = descIdx === 0 || !/[a-z0-9]/.test(desc[descIdx - 1]!) ? 100 : 0;
        bestScore = Math.max(bestScore, 1000 + wordStartBonus - Math.min(descIdx, 50) - index);
      }
    }

    if (bestScore >= 0) {
      scored.push({ spec, score: bestScore, index });
    }
  }

  // Single-char fallback: if no command or alias starts with `q` (e.g. `/x`), match substring in name
  if (scored.length === 0 && q.length === 1) {
    for (let index = 0; index < SLASH_COMMANDS_HELP.length; index++) {
      const spec = SLASH_COMMANDS_HELP[index]!;
      const idx = spec.name.toLowerCase().indexOf(q);
      if (idx !== -1) {
        scored.push({ spec, score: 500 - idx * 10 - index, index });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.spec);
}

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

  const resolvedName = Object.prototype.hasOwnProperty.call(SLASH_COMMAND_ALIASES, rawName)
    ? SLASH_COMMAND_ALIASES[rawName]!
    : rawName;
  const known = KNOWN_COMMANDS.has(resolvedName as SlashCommandName);

  return {
    command: resolvedName,
    args: tokenizeArgs(rawArgs),
    rawArgs,
    known,
  };
}
