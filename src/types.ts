/**
 * Shared types used across the agent, policy engine, MCP transport, and HTTP/WS layer.
 */

/** A tool as discovered live from an MCP server (never hardcoded). */
export interface DiscoveredTool {
  /** Server-qualified name exposed to the LLM, e.g. "notes__create_note". */
  qualifiedName: string;
  /** The raw tool name on the originating MCP server, e.g. "create_note". */
  toolName: string;
  /** Which MCP server exposes this tool. */
  serverName: string;
  description: string;
  /** JSON Schema for the tool's input, taken straight from the server. */
  inputSchema: Record<string, unknown>;
}

/** Configuration of a single MCP server (from mcp.config.json). */
export interface McpServerConfig {
  name: string;
  description?: string;
  transport: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  enabled?: boolean;
}

// ── Policy / guardrails ──────────────────────────────────────────────────────

export type RuleType = "block" | "approval" | "validation";

export type ValidationOperator =
  | "matches" // arg value matches regex -> FAIL (deny)
  | "not_matches" // arg value does NOT match regex -> FAIL
  | "contains"
  | "not_contains"
  | "starts_with"
  | "not_starts_with"
  | "max_length";

export interface PolicyRule {
  id: string;
  type: RuleType;
  /** Tool this rule targets. "*" matches every tool. Matches qualifiedName or bare toolName. */
  tool: string;
  enabled: boolean;
  description?: string;
  createdAt: string;

  // validation-only fields:
  /** Name of the argument to inspect (dot-paths allowed, e.g. "path"). */
  argument?: string;
  operator?: ValidationOperator;
  /** Comparison value (regex string, substring, or number-as-string for max_length). */
  value?: string;
}

export type Decision = "allow" | "block" | "approval";

export interface PolicyEvaluation {
  decision: Decision;
  /** Human-readable reasons, one per rule that fired. */
  reasons: string[];
  /** IDs of the rules that contributed to the decision. */
  matchedRuleIds: string[];
}

// ── Approvals ────────────────────────────────────────────────────────────────

export interface PendingApproval {
  id: string;
  conversationId: string;
  toolQualifiedName: string;
  args: unknown;
  reasons: string[];
  createdAt: string;
}

// ── Logs ─────────────────────────────────────────────────────────────────────

export type LogEventType =
  | "user_message"
  | "assistant_message"
  | "tool_call"
  | "tool_result"
  | "tool_blocked"
  | "approval_requested"
  | "approval_resolved"
  | "error";

export interface LogEvent {
  id: string;
  conversationId: string;
  ts: string;
  type: LogEventType;
  /** Tool involved, when applicable. */
  tool?: string;
  /** Free-form payload (args, result snippet, reason, etc.). */
  detail?: unknown;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Optional USD cost for the step (provided by the Claude Code CLI). */
  costUsd?: number;
}

export interface Conversation {
  id: string;
  createdAt: string;
  usage: TokenUsage;
  events: LogEvent[];
}

// ── Agent <-> LLM contract ───────────────────────────────────────────────────

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  /** For assistant turns that request tools. */
  toolCalls?: LlmToolCall[];
  /** For tool turns: which call this result answers. */
  toolCallId?: string;
}

export interface LlmToolCall {
  id: string;
  name: string; // qualifiedName of a discovered tool
  arguments: Record<string, unknown>;
}

/** What an LLM provider returns for one step of the loop. */
export interface LlmStep {
  /** Assistant's natural-language text for this step (may be empty). */
  text: string;
  /** Tools the model wants to call this step. Empty => final answer. */
  toolCalls: LlmToolCall[];
  usage: TokenUsage;
}

export interface LlmProvider {
  readonly name: string;
  /** Run one planning step given history + the live tool catalog. */
  step(messages: ChatMessage[], tools: DiscoveredTool[]): Promise<LlmStep>;
}
