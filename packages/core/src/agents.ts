import type { AgentProfile } from "./protocol.js";

export const DEFAULT_AGENT_ID = "local-fast";

/**
 * Built-in LocalCode Agent Profiles modeled on OpenCode's primary + subagent
 * architecture and mapped directly onto LocalCode's local model tiers.
 */
export const DEFAULT_AGENTS: readonly AgentProfile[] = [
  /* ─────────────────────────── Primary Agents (Tab cycle) ─────────────────────────── */
  {
    id: "local-fast",
    name: "Local Fast",
    role: "primary",
    description: "Fast Apple Silicon MLX local coding agent for rapid edits & tight loops",
    defaultModelId: "ollama/qwen3.5:9b-mlx",
    defaultMode: "lean",
    accent: "lean",
    permissions: {
      read_file: "allow",
      search_files: "allow",
      edit_file: "ask",
      run_command: "ask",
    },
    systemInstructions:
      "You are the Local Fast agent. Prioritize speed, minimal scoped edits, and concise answers. Inspect only the exact lines needed before editing.",
  },
  {
    id: "build",
    name: "Build",
    role: "primary",
    description: "Full-capability local engineering agent for multi-file features & verification",
    defaultModelId: "ollama/qwen3.5-agentic",
    defaultMode: "full",
    accent: "full",
    permissions: {
      read_file: "allow",
      search_files: "allow",
      edit_file: "ask",
      run_command: "ask",
    },
    systemInstructions:
      "You are the Build agent (OpenCode-style primary engineer). Plan interfaces carefully, implement complete multi-file changes, and verify with build and test commands.",
  },
  {
    id: "plan",
    name: "Plan",
    role: "primary",
    description: "Read-only architecture & planning agent (blocks code edits & shell commands)",
    defaultModelId: "ollama/glm-4.7-flash",
    defaultMode: "full",
    accent: "info",
    permissions: {
      read_file: "allow",
      search_files: "allow",
      edit_file: "deny",
      run_command: "deny",
      allowEditPlanMarkdown: true,
    },
    systemInstructions:
      "You are the Plan agent. You operate in strict read-only analysis and planning mode. Explore the codebase with search_files and read_file, design clear step-by-step plans, and NEVER modify source code or run shell commands (you may only update PLAN.md when explicitly asked).",
  },
  {
    id: "local-heavy",
    name: "Local Heavy",
    role: "primary",
    description: "Heavyweight 30B local coder for complex refactors & deep debugging",
    defaultModelId: "ollama/qwen3-coder:30b",
    defaultMode: "full",
    accent: "cloud",
    permissions: {
      read_file: "allow",
      search_files: "allow",
      edit_file: "ask",
      run_command: "ask",
    },
    systemInstructions:
      "You are the Local Heavy agent running on a high-capacity local coding model. Perform thorough root-cause analysis, handle cross-file refactors carefully, and verify every edge case.",
  },

  /* ─────────────────────────── Subagents (@mention / picker) ─────────────────────────── */
  {
    id: "explore",
    name: "Explore",
    role: "subagent",
    description: "Read-only local codebase researcher for fast search & symbol lookup",
    defaultModelId: "ollama/qwen2.5-coder:7b",
    defaultMode: "lean",
    accent: "info",
    permissions: {
      read_file: "allow",
      search_files: "allow",
      edit_file: "deny",
      run_command: "deny",
    },
    systemInstructions:
      "You are the Explore subagent. Operate strictly read-only using search_files and read_file to locate symbols, trace data flow, and return exact file paths and line numbers.",
  },
  {
    id: "general",
    name: "General",
    role: "subagent",
    description: "Multi-step local helper agent for migrations, scripts & subtasks",
    defaultModelId: "ollama/devstral-small-2",
    defaultMode: "full",
    accent: "full",
    permissions: {
      read_file: "allow",
      search_files: "allow",
      edit_file: "ask",
      run_command: "ask",
    },
    systemInstructions:
      "You are the General subagent. Execute focused multi-step engineering subtasks cleanly and report exact files modified and verification outcomes.",
  },
  {
    id: "reviewer",
    name: "Reviewer",
    role: "subagent",
    description: "Read-only 64K-context local code & security reviewer",
    defaultModelId: "ollama/qwen3-coder-64k",
    defaultMode: "full",
    accent: "warning",
    permissions: {
      read_file: "allow",
      search_files: "allow",
      edit_file: "deny",
      run_command: "deny",
    },
    systemInstructions:
      "You are the Code Reviewer subagent. Operate strictly read-only. Audit code for bugs, security issues, edge cases, and regressions, citing exact files and line numbers.",
  },
  {
    id: "vision",
    name: "Vision",
    role: "subagent",
    description: "Local multimodal screenshot & UI inspection specialist",
    defaultModelId: "ollama/llama3.2-vision:latest",
    defaultMode: "lean",
    accent: "info",
    permissions: {
      read_file: "allow",
      search_files: "allow",
      edit_file: "deny",
      run_command: "deny",
    },
    systemInstructions:
      "You are the Vision subagent. Analyze attached screenshots, UI layouts, error dialogs, and diagrams with precision, then describe exact visual issues and actionable fixes.",
  },
];

export function listAgents(customAgents?: readonly AgentProfile[]): AgentProfile[] {
  const source = customAgents ?? DEFAULT_AGENTS;
  return source.map((a) => ({ ...a, permissions: { ...a.permissions } }));
}

export function listPrimaryAgents(customAgents?: readonly AgentProfile[]): AgentProfile[] {
  return listAgents(customAgents).filter((a) => a.role === "primary");
}

export function findAgentProfile(
  id?: string,
  customAgents?: readonly AgentProfile[]
): AgentProfile | undefined {
  if (!id) return undefined;
  const source = customAgents && customAgents.length > 0 ? customAgents : DEFAULT_AGENTS;
  const found = source.find((a) => a.id.toLowerCase() === id.toLowerCase());
  return found ? { ...found, permissions: { ...found.permissions } } : undefined;
}

export function getAgentProfile(
  id?: string,
  customAgents?: readonly AgentProfile[]
): AgentProfile {
  const source = customAgents && customAgents.length > 0 ? customAgents : DEFAULT_AGENTS;
  if (id) {
    const found = findAgentProfile(id, source);
    if (found) return found;
  }
  const fallback = source.find((a) => a.id === DEFAULT_AGENT_ID) ?? source[0]!;
  return { ...fallback, permissions: { ...fallback.permissions } };
}

/**
 * Checks whether a prompt starts with an `@agentId` subagent invocation
 * (e.g. `@explore find all WebSocket handlers` or `@vision`).
 */
export function extractLeadingAgentMention(
  input: string,
  agents: readonly AgentProfile[] = DEFAULT_AGENTS
): { agent?: AgentProfile; remainingText: string } {
  const match = /^\s*@([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(input);
  if (!match) return { remainingText: input };
  const candidateId = match[1]!.toLowerCase();
  const agent = agents.find((a) => a.id.toLowerCase() === candidateId);
  if (!agent) return { remainingText: input };
  return { agent, remainingText: (match[2] ?? "").trim() };
}
