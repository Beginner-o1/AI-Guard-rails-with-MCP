import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { PendingApproval } from "../types.js";

interface Waiter {
  approval: PendingApproval;
  resolve: (decision: "approved" | "denied") => void;
  timer: NodeJS.Timeout;
}

/**
 * Human-in-the-loop approval gate. When the policy engine says a tool call needs
 * approval, the agent calls `request()` and awaits the returned promise. The
 * dashboard lists pending approvals and resolves them via `resolve()`.
 *
 * Edge case "approver is offline": each request has a timeout after which it
 * auto-DENIES (fail-closed), so the agent never hangs forever.
 */
export class ApprovalManager extends EventEmitter {
  private waiters = new Map<string, Waiter>();

  constructor(private readonly timeoutMs = 120_000) {
    super();
  }

  request(input: Omit<PendingApproval, "id" | "createdAt">): {
    approval: PendingApproval;
    decision: Promise<"approved" | "denied">;
  } {
    const approval: PendingApproval = {
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    };

    const decision = new Promise<"approved" | "denied">((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiters.delete(approval.id)) {
          this.emit("resolved", { id: approval.id, decision: "denied", reason: "timeout" });
          resolve("denied");
        }
      }, this.timeoutMs);
      // Don't keep the process alive solely for a pending approval timer.
      timer.unref?.();
      this.waiters.set(approval.id, { approval, resolve, timer });
    });

    this.emit("requested", approval);
    return { approval, decision };
  }

  resolve(id: string, decision: "approved" | "denied"): boolean {
    const waiter = this.waiters.get(id);
    if (!waiter) return false;
    clearTimeout(waiter.timer);
    this.waiters.delete(id);
    waiter.resolve(decision);
    this.emit("resolved", { id, decision });
    return true;
  }

  list(): PendingApproval[] {
    return [...this.waiters.values()].map((w) => w.approval);
  }
}
