import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { Conversation, LogEvent, LogEventType, TokenUsage } from "../types.js";

/**
 * In-memory store of conversations: every event the agent emits (messages, tool
 * calls, results, blocks, approvals, errors) plus cumulative token usage. Powers
 * the dashboard's "what did the agent do" log and cost view. Emits "log" so new
 * events stream to the UI over WebSocket in real time.
 */
export class LogStore extends EventEmitter {
  private conversations = new Map<string, Conversation>();

  ensure(conversationId?: string): Conversation {
    const id = conversationId ?? randomUUID();
    let convo = this.conversations.get(id);
    if (!convo) {
      convo = {
        id,
        createdAt: new Date().toISOString(),
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        events: [],
      };
      this.conversations.set(id, convo);
    }
    return convo;
  }

  record(
    conversationId: string,
    type: LogEventType,
    detail?: unknown,
    tool?: string
  ): LogEvent {
    const convo = this.ensure(conversationId);
    const event: LogEvent = {
      id: randomUUID(),
      conversationId,
      ts: new Date().toISOString(),
      type,
      tool,
      detail,
    };
    convo.events.push(event);
    this.emit("log", event);
    return event;
  }

  addUsage(conversationId: string, usage: TokenUsage): void {
    const convo = this.ensure(conversationId);
    convo.usage.inputTokens += usage.inputTokens;
    convo.usage.outputTokens += usage.outputTokens;
    convo.usage.costUsd = (convo.usage.costUsd ?? 0) + (usage.costUsd ?? 0);
  }

  get(conversationId: string): Conversation | undefined {
    return this.conversations.get(conversationId);
  }

  list(): Conversation[] {
    return [...this.conversations.values()].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
  }
}
