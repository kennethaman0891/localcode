import { randomUUID } from "node:crypto";
import type { ChatMessage, ModelConfig, OllamaHealth, ToolCallInfo } from "./protocol.js";
import type { JsonSchemaToolDefinition } from "./tools.js";

export interface ProviderChatRequest {
  model: ModelConfig;
  systemPrompt: string;
  messages: ChatMessage[];
  tools: JsonSchemaToolDefinition[];
  signal?: AbortSignal;
  onToken?: (delta: string) => void;
}

export interface ProviderChatResponse {
  content: string;
  toolCalls: ToolCallInfo[];
  tokensPerSec?: number;
}

export type ProviderStreamFn = (req: ProviderChatRequest) => Promise<ProviderChatResponse>;

const VALID_TOOL_NAMES = new Set<ToolCallInfo["name"]>([
  "read_file",
  "edit_file",
  "search_files",
  "run_command",
]);

function normalizeToolName(name: string): ToolCallInfo["name"] {
  if (VALID_TOOL_NAMES.has(name as ToolCallInfo["name"])) {
    return name as ToolCallInfo["name"];
  }
  return name as ToolCallInfo["name"];
}

function safeParseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { _raw: trimmed };
    }
  }
  return {};
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function toOllamaMessages(systemPrompt: string, messages: ChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
  for (const msg of messages) {
    if (msg.role === "system") continue;
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: msg.content || "",
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.args,
          },
        })),
      });
    } else if (msg.role === "tool") {
      out.push({
        role: "tool",
        content: msg.content,
        tool_name: msg.toolName,
      });
    } else {
      const validImages = msg.images?.filter((img) => Boolean(img.base64)) ?? [];
      if (msg.role === "user" && validImages.length > 0) {
        out.push({
          role: msg.role,
          content: msg.content,
          images: validImages.map((img) => img.base64),
        });
      } else {
        out.push({
          role: msg.role,
          content: msg.content,
        });
      }
    }
  }
  return out;
}

export function toOpenAIMessages(systemPrompt: string, messages: ChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
  for (const msg of messages) {
    if (msg.role === "system") continue;
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: msg.content || null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          },
        })),
      });
    } else if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? randomUUID(),
        content: msg.content,
      });
    } else {
      const validImages = msg.images?.filter((img) => Boolean(img.base64)) ?? [];
      if (msg.role === "user" && validImages.length > 0) {
        out.push({
          role: msg.role,
          content: [
            { type: "text", text: msg.content },
            ...validImages.map((img) => ({
              type: "image_url",
              image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
            })),
          ],
        });
      } else {
        out.push({
          role: msg.role,
          content: msg.content,
        });
      }
    }
  }
  return out;
}

async function streamOllama(req: ProviderChatRequest): Promise<ProviderChatResponse> {
  const url = `${stripTrailingSlash(req.model.baseUrl)}/api/chat`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: req.model.model,
      messages: toOllamaMessages(req.systemPrompt, req.messages),
      tools: req.tools,
      stream: true,
      options: {
        num_ctx: req.model.contextLimit,
      },
    }),
    signal: req.signal,
  });

  if (!response.ok || !response.body) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(`Ollama error (${response.status}): ${bodyText || response.statusText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  const toolCalls: ToolCallInfo[] = [];
  let tokensPerSec: number | undefined;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      newlineIdx = buffer.indexOf("\n");

      if (!line) continue;
      let parsed: {
        message?: {
          content?: string;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: unknown };
          }>;
        };
        done?: boolean;
        eval_count?: number;
        eval_duration?: number;
      };
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const delta = parsed.message?.content;
      if (typeof delta === "string" && delta.length > 0) {
        content += delta;
        req.onToken?.(delta);
      }

      if (Array.isArray(parsed.message?.tool_calls)) {
        for (const tc of parsed.message.tool_calls) {
          const fnName = tc.function?.name;
          if (!fnName) continue;
          toolCalls.push({
            id: tc.id || randomUUID(),
            name: normalizeToolName(fnName),
            args: safeParseArgs(tc.function?.arguments),
          });
        }
      }

      if (
        parsed.done &&
        typeof parsed.eval_count === "number" &&
        typeof parsed.eval_duration === "number" &&
        parsed.eval_duration > 0
      ) {
        tokensPerSec = Number((parsed.eval_count / (parsed.eval_duration / 1e9)).toFixed(1));
      }
    }
  }

  return { content, toolCalls, tokensPerSec };
}

async function streamOpenAICompat(req: ProviderChatRequest): Promise<ProviderChatResponse> {
  const base = stripTrailingSlash(req.model.baseUrl);
  const url = base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (req.model.apiKey) {
    headers.Authorization = `Bearer ${req.model.apiKey}`;
  }

  const startMs = Date.now();
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: req.model.model,
      messages: toOpenAIMessages(req.systemPrompt, req.messages),
      tools: req.tools,
      stream: true,
    }),
    signal: req.signal,
  });

  if (!response.ok || !response.body) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(`OpenAI-compat error (${response.status}): ${bodyText || response.statusText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let completionTokens: number | undefined;
  const toolAcc = new Map<number, { id: string; name: string; rawArgs: string }>();

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      newlineIdx = buffer.indexOf("\n");

      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;

      let parsed: {
        choices?: Array<{
          delta?: {
            content?: string | null;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
        usage?: { completion_tokens?: number };
      };
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }

      if (typeof parsed.usage?.completion_tokens === "number") {
        completionTokens = parsed.usage.completion_tokens;
      }

      const delta = parsed.choices?.[0]?.delta;
      if (!delta) continue;

      if (typeof delta.content === "string" && delta.content.length > 0) {
        content += delta.content;
        req.onToken?.(delta.content);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === "number" ? tc.index : toolAcc.size;
          const existing = toolAcc.get(idx) ?? {
            id: tc.id || randomUUID(),
            name: "",
            rawArgs: "",
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.rawArgs += tc.function.arguments;
          toolAcc.set(idx, existing);
        }
      }
    }
  }

  const toolCalls: ToolCallInfo[] = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, tc]) => tc.name.length > 0)
    .map(([, tc]) => ({
      id: tc.id,
      name: normalizeToolName(tc.name),
      args: safeParseArgs(tc.rawArgs),
    }));

  const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
  const tokensPerSec =
    typeof completionTokens === "number" && completionTokens > 0
      ? Number((completionTokens / elapsedSec).toFixed(1))
      : undefined;

  return { content, toolCalls, tokensPerSec };
}

async function streamAnthropic(req: ProviderChatRequest): Promise<ProviderChatResponse> {
  const base = stripTrailingSlash(req.model.baseUrl);
  const url = base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (req.model.apiKey) {
    headers["x-api-key"] = req.model.apiKey;
  }

  const anthropicMessages: Array<Record<string, unknown>> = [];
  for (const msg of req.messages) {
    if (msg.role === "system") continue;
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      for (const tc of msg.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: tc.args,
        });
      }
      anthropicMessages.push({ role: "assistant", content: blocks });
    } else if (msg.role === "tool") {
      anthropicMessages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.toolCallId ?? randomUUID(),
            content: msg.content,
          },
        ],
      });
    } else {
      const validImages = msg.images?.filter((img) => Boolean(img.base64)) ?? [];
      if (msg.role === "user" && validImages.length > 0) {
        anthropicMessages.push({
          role: msg.role,
          content: [
            ...validImages.map((img) => ({
              type: "image",
              source: {
                type: "base64",
                media_type: img.mimeType,
                data: img.base64,
              },
            })),
            { type: "text", text: msg.content },
          ],
        });
      } else {
        anthropicMessages.push({ role: msg.role, content: msg.content });
      }
    }
  }

  const anthropicTools = req.tools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }));

  const startMs = Date.now();
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: req.model.model,
      max_tokens: 4096,
      system: req.systemPrompt,
      messages: anthropicMessages,
      tools: anthropicTools,
      stream: true,
    }),
    signal: req.signal,
  });

  if (!response.ok || !response.body) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(`Anthropic error (${response.status}): ${bodyText || response.statusText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let outputTokens: number | undefined;
  const toolBlocks = new Map<number, { id: string; name: string; rawJson: string }>();

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      newlineIdx = buffer.indexOf("\n");

      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;

      let parsed: {
        type?: string;
        index?: number;
        content_block?: { type?: string; id?: string; name?: string };
        delta?: { type?: string; text?: string; partial_json?: string };
        usage?: { output_tokens?: number };
      };
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }

      if (
        parsed.type === "content_block_start" &&
        parsed.content_block?.type === "tool_use" &&
        typeof parsed.index === "number"
      ) {
        toolBlocks.set(parsed.index, {
          id: parsed.content_block.id || randomUUID(),
          name: parsed.content_block.name || "",
          rawJson: "",
        });
      } else if (parsed.type === "content_block_delta" && parsed.delta) {
        if (parsed.delta.type === "text_delta" && parsed.delta.text) {
          content += parsed.delta.text;
          req.onToken?.(parsed.delta.text);
        } else if (
          parsed.delta.type === "input_json_delta" &&
          typeof parsed.index === "number" &&
          parsed.delta.partial_json
        ) {
          const block = toolBlocks.get(parsed.index);
          if (block) block.rawJson += parsed.delta.partial_json;
        }
      } else if (parsed.type === "message_delta" && typeof parsed.usage?.output_tokens === "number") {
        outputTokens = parsed.usage.output_tokens;
      }
    }
  }

  const toolCalls: ToolCallInfo[] = [...toolBlocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, b]) => b.name.length > 0)
    .map(([, b]) => ({
      id: b.id,
      name: normalizeToolName(b.name),
      args: safeParseArgs(b.rawJson),
    }));

  const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
  const tokensPerSec =
    typeof outputTokens === "number" && outputTokens > 0
      ? Number((outputTokens / elapsedSec).toFixed(1))
      : undefined;

  return { content, toolCalls, tokensPerSec };
}

export async function streamChat(req: ProviderChatRequest): Promise<ProviderChatResponse> {
  switch (req.model.provider) {
    case "ollama":
      return streamOllama(req);
    case "lmstudio":
    case "openai-compat":
      return streamOpenAICompat(req);
    case "anthropic":
      return streamAnthropic(req);
    default:
      throw new Error(`Unsupported provider: ${String(req.model.provider)}`);
  }
}

export async function checkOllamaHealth(
  baseUrl = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434"
): Promise<OllamaHealth> {
  try {
    const url = `${stripTrailingSlash(baseUrl)}/api/ps`;
    const response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) {
      return { reachable: false };
    }

    const data = (await response.json()) as {
      models?: Array<{
        name?: string;
        model?: string;
        size?: number;
        size_vram?: number;
      }>;
    };

    const first = Array.isArray(data.models) ? data.models[0] : undefined;
    if (!first) {
      return { reachable: true };
    }

    const sizeTotalBytes = typeof first.size === "number" ? first.size : undefined;
    const sizeVramBytes = typeof first.size_vram === "number" ? first.size_vram : undefined;

    let processor: string | undefined;
    if (typeof sizeTotalBytes === "number" && sizeTotalBytes > 0 && typeof sizeVramBytes === "number") {
      const gpuPct = Math.round((sizeVramBytes / sizeTotalBytes) * 100);
      if (gpuPct >= 99) processor = "100% GPU";
      else if (gpuPct <= 0) processor = "100% CPU";
      else processor = `${gpuPct}% GPU / ${100 - gpuPct}% CPU`;
    }

    return {
      reachable: true,
      loadedModel: first.name || first.model,
      processor,
      sizeVramBytes,
      sizeTotalBytes,
    };
  } catch {
    return { reachable: false };
  }
}
