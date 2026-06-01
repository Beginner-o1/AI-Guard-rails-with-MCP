import type { ChatMessage, LlmProvider } from "../types.js";
import type { McpManager } from "../mcp/mcpManager.js";
import type { PolicyEngine } from "../policy/policyEngine.js";
import type { LogStore } from "../logs/logStore.js";
import type { ApprovalManager } from "./approvals.js";

interface AgentDeps {
  llm: LlmProvider;
  mcp: McpManager;
  policy: PolicyEngine;
  logs: LogStore;
  approvals: ApprovalManager;
  maxSteps?: number;
}

/**
 * The agent's tool-use loop. For each user message it:
 *   1. refreshes the LIVE tool catalog from the MCP servers (new servers/tools
 *      are picked up automatically — nothing is hardcoded),
 *   2. asks the LLM for the next step,
 *   3. runs each requested tool call THROUGH THE POLICY ENGINE before executing:
 *        - block       -> never executed; the denial is fed back to the model
 *        - approval    -> paused until a human approves/denies (or it times out)
 *        - validation  -> bad inputs are rejected as a block
 *   4. feeds tool results back and repeats until the model gives a final answer.
 *
 * The policy engine is consulted fresh on every call, so dashboard rule changes
 * take effect mid-conversation without any restart.
 */
export class Agent {
  private histories = new Map<string, ChatMessage[]>();
  private maxSteps: number;

  constructor(private deps: AgentDeps) {
    this.maxSteps = deps.maxSteps ?? 8;
  }

  async chat(conversationId: string, userMessage: string): Promise<string> {
    const { llm, mcp, policy, logs, approvals } = this.deps;
    logs.ensure(conversationId);
    logs.record(conversationId, "user_message", { text: userMessage });

    const history = this.histories.get(conversationId) ?? [];
    history.push({ role: "user", content: userMessage });

    // Live tool discovery on every turn.
    const tools = await mcp.refreshTools();

    let finalText = "";

    for (let step = 0; step < this.maxSteps; step++) {
      const result = await llm.step(history, tools);
      logs.addUsage(conversationId, result.usage);

      // Record assistant turn (text + any tool intentions).
      history.push({
        role: "assistant",
        content: result.text,
        toolCalls: result.toolCalls,
      });
      if (result.text) {
        logs.record(conversationId, "assistant_message", { text: result.text });
      }

      // No tools requested => this is the final answer.
      if (result.toolCalls.length === 0) {
        finalText = result.text;
        break;
      }

      // Execute each requested tool call through the guardrails.
      for (const call of result.toolCalls) {
        const evaluation = policy.evaluate(call.name, call.arguments);

        if (evaluation.decision === "block") {
          logs.record(
            conversationId,
            "tool_blocked",
            { args: call.arguments, reasons: evaluation.reasons },
            call.name
          );
          history.push({
            role: "tool",
            toolCallId: call.id,
            content: `POLICY BLOCKED this tool call. Reason(s): ${evaluation.reasons.join("; ")}. Do not retry; respect the policy.`,
          });
          continue;
        }

        if (evaluation.decision === "approval") {
          logs.record(
            conversationId,
            "approval_requested",
            { args: call.arguments, reasons: evaluation.reasons },
            call.name
          );
          const { approval, decision } = approvals.request({
            conversationId,
            toolQualifiedName: call.name,
            args: call.arguments,
            reasons: evaluation.reasons,
          });
          const outcome = await decision;
          logs.record(
            conversationId,
            "approval_resolved",
            { approvalId: approval.id, outcome },
            call.name
          );
          if (outcome === "denied") {
            history.push({
              role: "tool",
              toolCallId: call.id,
              content: `A human DENIED this tool call (or it timed out). Do not retry.`,
            });
            continue;
          }
        }

        // Allowed (possibly after approval): execute via MCP.
        logs.record(conversationId, "tool_call", { args: call.arguments }, call.name);
        const exec = await mcp.callTool(call.name, call.arguments);
        logs.record(
          conversationId,
          "tool_result",
          { isError: exec.isError, text: exec.text.slice(0, 2000) },
          call.name
        );
        history.push({
          role: "tool",
          toolCallId: call.id,
          content: exec.text,
        });
      }
    }

    if (!finalText) {
      finalText =
        "I reached the step limit without a final answer. Please refine your request.";
      logs.record(conversationId, "assistant_message", { text: finalText });
    }

    this.histories.set(conversationId, history);
    return finalText;
  }
}
