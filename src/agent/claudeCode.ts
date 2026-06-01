import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import type {
  ChatMessage,
  DiscoveredTool,
  LlmProvider,
  LlmStep,
  LlmToolCall,
} from "../types.js";

/**
 * LLM provider backed by the local **Claude Code CLI** (`claude -p`) instead of
 * the Anthropic API. This means the agent runs on the user's existing Claude
 * Code login — NO ANTHROPIC_API_KEY required.
 *
 * Crucially, Claude Code is used ONLY as a single-step decision engine: its own
 * built-in tools are disabled (`--allowedTools ""`) and it is instructed to emit
 * a strict JSON decision (call one MCP tool, or give a final answer). OUR loop
 * then runs that decision through the policy engine and the MCP servers — so all
 * guardrails still apply. Claude Code never executes the MCP tools itself.
 */
export class ClaudeCodeProvider implements LlmProvider {
  readonly name = "claude-code";
  private model?: string;

  constructor(model?: string) {
    this.model = model;
  }

  /** True if the `claude` CLI is installed and on PATH. */
  static isAvailable(): boolean {
    try {
      const r = spawnSync(claudeBin(), ["--version"], { encoding: "utf8", timeout: 15000 });
      return r.status === 0 && /Claude Code/i.test(r.stdout ?? "");
    } catch {
      return false;
    }
  }

  async step(messages: ChatMessage[], tools: DiscoveredTool[]): Promise<LlmStep> {
    const system = buildSystemPrompt(tools);
    const prompt = buildTranscript(messages);

    const args = [
      "-p",
      "--output-format",
      "json",
      "--allowedTools",
      "", // disable Claude Code's own tools: it only decides, never acts
      "--system-prompt",
      system,
    ];
    if (this.model) args.push("--model", this.model);

    const envelope = await runClaude(args, prompt);
    const usage = {
      inputTokens: envelope?.usage?.input_tokens ?? 0,
      outputTokens: envelope?.usage?.output_tokens ?? 0,
      costUsd: envelope?.total_cost_usd ?? 0,
    };

    const decision = parseDecision(envelope?.result ?? "");
    if (decision.type === "tool") {
      const call: LlmToolCall = {
        id: `cc-${Date.now()}`,
        name: decision.tool,
        arguments: decision.arguments,
      };
      return { text: decision.note ?? `Calling ${decision.tool}.`, toolCalls: [call], usage };
    }
    return { text: decision.text, toolCalls: [], usage };
  }
}

// ── prompt construction ───────────────────────────────────────────────────────

function buildSystemPrompt(tools: DiscoveredTool[]): string {
  const catalog = tools
    .map(
      (t) =>
        `- ${t.qualifiedName}: ${t.description}\n  input schema: ${JSON.stringify(
          t.inputSchema
        )}`
    )
    .join("\n");

  return `You are the planning brain of an AI agent. You DECIDE the next single step; you do NOT execute anything yourself.

You have access to these tools (discovered live from MCP servers):
${catalog || "(no tools available)"}

On every turn respond with EXACTLY ONE JSON object and NOTHING else (no prose, no markdown fences):
- To call a tool:   {"tool": "<exact qualifiedName>", "arguments": { ... }, "note": "<one short sentence for the user>"}
- To finish:        {"final": "<your answer to the user>"}

Rules:
- Use ONLY tool names from the list above, spelled exactly.
- "arguments" must satisfy that tool's input schema.
- A separate policy layer may BLOCK a call, REQUIRE human approval, or reject bad inputs. If a tool result says it was blocked/denied, do NOT retry or try to circumvent it — respect it and give a final answer explaining the situation.
- When you have enough information to answer, return {"final": ...}.`;
}

function buildTranscript(messages: ChatMessage[]): string {
  const lines: string[] = ["Conversation so far:\n"];
  for (const m of messages) {
    if (m.role === "user") {
      lines.push(`USER: ${m.content}`);
    } else if (m.role === "assistant") {
      if (m.content) lines.push(`ASSISTANT: ${m.content}`);
      for (const tc of m.toolCalls ?? []) {
        lines.push(`ASSISTANT (requested tool ${tc.name} with ${JSON.stringify(tc.arguments)})`);
      }
    } else if (m.role === "tool") {
      lines.push(`TOOL RESULT: ${m.content}`);
    }
  }
  lines.push("\nDecide the next step. Respond with ONE JSON object only.");
  return lines.join("\n");
}

// ── decision parsing ──────────────────────────────────────────────────────────

type Decision =
  | { type: "tool"; tool: string; arguments: Record<string, unknown>; note?: string }
  | { type: "final"; text: string };

/** Extract the JSON decision from the model's text, tolerating fences/extra prose. */
function parseDecision(raw: string): Decision {
  const obj = extractJsonObject(raw);
  if (obj && typeof obj === "object") {
    const o = obj as Record<string, unknown>;
    if (typeof o.tool === "string") {
      return {
        type: "tool",
        tool: o.tool,
        arguments: (o.arguments as Record<string, unknown>) ?? {},
        note: typeof o.note === "string" ? o.note : undefined,
      };
    }
    if (typeof o.final === "string") {
      return { type: "final", text: o.final };
    }
  }
  // Fallback: no parseable decision -> treat the whole reply as the final answer.
  return { type: "final", text: raw.trim() || "(no response)" };
}

function extractJsonObject(text: string): unknown {
  const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    /* fall through to brace scan */
  }
  const start = cleaned.indexOf("{");
  if (start === -1) return null;
  // Scan for the matching closing brace (string-aware).
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < cleaned.length; i++) {
    const c = cleaned[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// ── CLI invocation ────────────────────────────────────────────────────────────

interface ClaudeEnvelope {
  result?: string;
  is_error?: boolean;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
}

function claudeBin(): string {
  // The native installer ships `claude.exe` on Windows; `claude` elsewhere.
  // Spawning the real executable (no shell) means args with newlines/quotes/
  // empty strings pass through cleanly as argv.
  return process.platform === "win32" ? "claude.exe" : "claude";
}

/** Spawn the CLI, feed the prompt on stdin, and parse the JSON envelope. */
function runClaude(args: string[], prompt: string): Promise<ClaudeEnvelope> {
  return new Promise((resolve, reject) => {
    const child = spawn(claudeBin(), args, {
      // Run in a temp dir so the CLI doesn't pull THIS project's files/CLAUDE.md
      // into context. Auth lives in the user profile, so login still works.
      cwd: tmpdir(),
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0 && !stdout) {
        return reject(new Error(`claude CLI exited ${code}: ${stderr.slice(0, 500)}`));
      }
      try {
        resolve(JSON.parse(stdout) as ClaudeEnvelope);
      } catch {
        // If --output-format json wasn't honored, treat raw stdout as the result.
        resolve({ result: stdout.trim() });
      }
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}
