import Anthropic from "@anthropic-ai/sdk";
import { ClaudeCodeProvider } from "./claudeCode.js";
import type {
  ChatMessage,
  DiscoveredTool,
  LlmProvider,
  LlmStep,
  LlmToolCall,
} from "../types.js";

const SYSTEM_PROMPT = `You are a helpful assistant with access to tools provided by MCP servers.
Use tools when they help answer the user. Call one or more tools, read their
results, then either call more tools or give a final answer.
A separate policy layer may BLOCK a tool, REQUIRE human approval, or reject bad
inputs. If a tool is blocked or denied, do NOT try to circumvent the policy or
re-issue the same call in a different form — respect it and explain to the user.`;

/**
 * Selects the LLM backend. Priority:
 *   1. LLM_PROVIDER env var, if set explicitly ("claude-code" | "anthropic" | "mock")
 *   2. Claude Code CLI, if installed  -> runs on the user's login, NO API key needed
 *   3. Anthropic API, if ANTHROPIC_API_KEY is set
 *   4. Deterministic mock (offline demo)
 */
export function createLlmProvider(): LlmProvider {
  const forced = process.env.LLM_PROVIDER?.trim().toLowerCase();
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  const model = process.env.CLAUDE_CODE_MODEL?.trim();

  if (forced === "mock") return new MockProvider();
  if (forced === "anthropic") {
    if (!key) throw new Error("LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set.");
    return new AnthropicProvider(key);
  }
  if (forced === "claude-code") return new ClaudeCodeProvider(model);

  // Auto: prefer Claude Code (no key needed), then API key, then mock.
  if (ClaudeCodeProvider.isAvailable()) {
    console.error("[llm] Using Claude Code CLI provider (no API key required).");
    return new ClaudeCodeProvider(model);
  }
  if (key) {
    console.error("[llm] Claude Code CLI not found — using Anthropic API provider.");
    return new AnthropicProvider(key);
  }
  console.error("[llm] No Claude Code CLI and no ANTHROPIC_API_KEY — using deterministic MOCK provider.");
  return new MockProvider();
}

// ── Real Anthropic provider ──────────────────────────────────────────────────

class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic";
  private client: Anthropic;
  private model: string;

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey });
    this.model = process.env.ANTHROPIC_MODEL?.trim() || "claude-opus-4-8";
  }

  async step(messages: ChatMessage[], tools: DiscoveredTool[]): Promise<LlmStep> {
    const anthropicTools = tools.map((t) => ({
      name: t.qualifiedName,
      description: `[server: ${t.serverName}] ${t.description}`,
      input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
    }));

    const resp = await this.client.messages.create({
      model: this.model,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      tools: anthropicTools,
      messages: toAnthropicMessages(messages),
    });

    let text = "";
    const toolCalls: LlmToolCall[] = [];
    for (const block of resp.content) {
      if (block.type === "text") text += block.text;
      else if (block.type === "tool_use") {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: (block.input ?? {}) as Record<string, unknown>,
        });
      }
    }
    return {
      text,
      toolCalls,
      usage: {
        inputTokens: resp.usage.input_tokens,
        outputTokens: resp.usage.output_tokens,
      },
    };
  }
}

/** Convert our neutral history into Anthropic's message/content-block format. */
function toAnthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const content: Array<Anthropic.TextBlockParam | Anthropic.ToolUseBlockParam> = [];
      if (m.content) content.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
      }
      out.push({ role: "assistant", content });
    } else if (m.role === "tool") {
      out.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: m.toolCallId ?? "",
            content: m.content,
          },
        ],
      });
    }
  }
  return out;
}

// ── Mock provider ────────────────────────────────────────────────────────────

/**
 * A deterministic, no-network planner so the whole system (tool-use loop +
 * guardrails + approvals + logging) is demoable without an API key.
 *
 * Heuristic: scan the latest user message for a tool whose bare name appears as
 * a verb-ish keyword, extract obvious args, call it once, then summarize the
 * result on the following step. It is intentionally simple — its job is to drive
 * the loop, not to be smart.
 */
class MockProvider implements LlmProvider {
  readonly name = "mock";

  async step(messages: ChatMessage[], tools: DiscoveredTool[]): Promise<LlmStep> {
    const usage = { inputTokens: estimateTokens(messages), outputTokens: 0 };

    // If the previous turn was a tool result, summarize and finish.
    const last = messages[messages.length - 1];
    if (last?.role === "tool") {
      const text = `Done. Tool result:\n${truncate(last.content, 600)}`;
      return { text, toolCalls: [], usage: { ...usage, outputTokens: estimateText(text) } };
    }

    const userText = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const lower = userText.toLowerCase();

    // Find the best-matching tool by keyword overlap with its bare name.
    let best: DiscoveredTool | undefined;
    let bestScore = 0;
    for (const t of tools) {
      const keywords = t.toolName.toLowerCase().split(/[_\-]/);
      const score = keywords.filter((k) => k.length > 2 && lower.includes(k)).length;
      if (score > bestScore) {
        best = t;
        bestScore = score;
      }
    }

    if (!best || bestScore === 0) {
      const text =
        "I couldn't match your request to a tool. Try mentioning an action like " +
        tools
          .slice(0, 6)
          .map((t) => `"${t.toolName.replace(/_/g, " ")}"`)
          .join(", ") +
        ".";
      return { text, toolCalls: [], usage: { ...usage, outputTokens: estimateText(text) } };
    }

    const args = guessArgs(best, userText);
    const call: LlmToolCall = {
      id: `mock-${Date.now()}`,
      name: best.qualifiedName,
      arguments: args,
    };
    const text = `I'll use the "${best.qualifiedName}" tool.`;
    return { text, toolCalls: [call], usage: { ...usage, outputTokens: estimateText(text) } };
  }
}

/** Best-effort arg extraction from free text against the tool's JSON schema. */
function guessArgs(tool: DiscoveredTool, userText: string): Record<string, unknown> {
  const schema = tool.inputSchema as {
    properties?: Record<string, { type?: string }>;
    required?: string[];
  };
  const props = schema.properties ?? {};
  const args: Record<string, unknown> = {};

  // Quoted string -> first string-typed property (e.g. a title or message).
  const quoted = userText.match(/"([^"]+)"|'([^']+)'/);
  const quotedVal = quoted?.[1] ?? quoted?.[2];

  // A uuid-ish token -> any property named like an id.
  const idMatch = userText.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

  for (const [key, def] of Object.entries(props)) {
    if (/id$/i.test(key) && idMatch) args[key] = idMatch[0];
    else if (def.type === "string" && quotedVal && args[key] === undefined) {
      args[key] = quotedVal;
    } else if ((def.type === "number" || def.type === "integer")) {
      const num = userText.match(/-?\d+(\.\d+)?/);
      if (num) args[key] = Number(num[0]);
    }
  }
  // Ensure required string fields have at least something.
  for (const req of schema.required ?? []) {
    if (args[req] === undefined && props[req]?.type === "string") {
      args[req] = quotedVal ?? userText.slice(0, 60);
    }
  }
  return args;
}

const estimateText = (s: string) => Math.ceil(s.length / 4);
const estimateTokens = (ms: ChatMessage[]) =>
  Math.ceil(ms.reduce((n, m) => n + m.content.length, 0) / 4);
const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
