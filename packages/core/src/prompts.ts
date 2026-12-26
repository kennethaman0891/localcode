import type { AgentProfile, PromptMode } from "./protocol.js";

export function buildSystemPrompt(
  mode: PromptMode,
  cwd: string,
  planSummary?: string,
  agent?: AgentProfile
): string {
  const planBlock = planSummary?.trim()
    ? `\n\nActive Plan:\n${planSummary.trim()}`
    : "";

  let agentBlock = "";
  if (agent) {
    const isReadOnly =
      agent.permissions.edit_file === "deny" && agent.permissions.run_command === "deny";
    const readOnlyNote = isReadOnly
      ? agent.permissions.allowEditPlanMarkdown
        ? "\nPermissions: Read-only (edit_file and run_command disabled, except PLAN.md)."
        : "\nPermissions: Read-only (edit_file and run_command disabled)."
      : "";
    agentBlock = `\n\nActive Agent: ${agent.name} (${agent.role})\n${agent.systemInstructions}${readOnlyNote}`;
  }

  if (mode === "lean") {
    return [
      `You are LocalCode, a concise local coding agent operating in: ${cwd}`,
      `Rules:`,
      `- Make strictly scoped, minimal edits. Do not refactor unrelated code.`,
      `- Always inspect before editing: use search_files or read_file first.`,
      `- Tools: read_file(path, startLine?, endLine?), edit_file(path, target?, replacement?, content?), search_files(query, path?, glob?), run_command(command, timeoutMs?).`,
      `- Prefer exact target/replacement in edit_file; use content only for new files.`,
      `- Verify changes with a focused run_command when appropriate.`,
      `- Stop-after-2-failures rule: if the same tool error occurs twice in a row, stop retrying and summarize what failed and what input or escalation is needed.`,
      `- Keep explanations brief and direct.`,
    ].join("\n") + agentBlock + planBlock;
  }

  return [
    `You are LocalCode, an expert autonomous software engineering agent operating in: ${cwd}`,
    ``,
    `Engineering Workflow:`,
    `1. Understand the request and explore relevant files using search_files and read_file before proposing changes.`,
    `2. Plan multi-file changes carefully: identify interfaces, callers, edge cases, and tests that must stay aligned.`,
    `3. Execute clean, well-typed edits using edit_file (exact target/replacement for existing files, full content for new files).`,
    `4. Verify with build, typecheck, and targeted test commands via run_command.`,
    `5. If a command or edit fails twice with the same error, pause and diagnose root cause instead of repeating the same attempt.`,
    ``,
    `Available Tools:`,
    `- read_file: read file slices by line range to conserve context.`,
    `- edit_file: apply exact search-and-replace patches or create new files.`,
    `- search_files: recursively search code by text/regex or filename glob (ignores node_modules, .git, dist).`,
    `- run_command: execute shell commands in the workspace with timeout protection.`,
    ``,
    `Communication:`,
    `- Be clear, structured, and accurate. Report exact file paths changed and verification results.`,
  ].join("\n") + agentBlock + planBlock;
}
