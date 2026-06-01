import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { PolicyRule } from "../types.js";

/**
 * Live, in-memory store of guardrail rules. This is the single source of truth
 * the policy engine reads on every tool call, which is what makes dashboard edits
 * take effect on the running agent WITHOUT a restart.
 *
 * Emits "change" whenever rules mutate so the HTTP layer can broadcast over WS.
 * Rules are also persisted to disk so they survive a restart.
 */
export class PolicyStore extends EventEmitter {
  private rules = new Map<string, PolicyRule>();

  constructor(private readonly persistPath = "data/policies.json") {
    super();
    this.load();
  }

  list(): PolicyRule[] {
    return [...this.rules.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt)
    );
  }

  get(id: string): PolicyRule | undefined {
    return this.rules.get(id);
  }

  add(input: Omit<PolicyRule, "id" | "createdAt">): PolicyRule {
    const rule: PolicyRule = {
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    this.rules.set(rule.id, rule);
    this.persistAndEmit();
    return rule;
  }

  update(id: string, patch: Partial<PolicyRule>): PolicyRule | undefined {
    const existing = this.rules.get(id);
    if (!existing) return undefined;
    const updated = { ...existing, ...patch, id: existing.id };
    this.rules.set(id, updated);
    this.persistAndEmit();
    return updated;
  }

  toggle(id: string, enabled: boolean): PolicyRule | undefined {
    return this.update(id, { enabled });
  }

  remove(id: string): boolean {
    const ok = this.rules.delete(id);
    if (ok) this.persistAndEmit();
    return ok;
  }

  private persistAndEmit(): void {
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true });
      writeFileSync(this.persistPath, JSON.stringify(this.list(), null, 2));
    } catch (err) {
      console.error("[policy] failed to persist rules:", err);
    }
    this.emit("change", this.list());
  }

  private load(): void {
    if (!existsSync(this.persistPath)) {
      this.seedDefaults();
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(this.persistPath, "utf8")) as PolicyRule[];
      for (const r of raw) this.rules.set(r.id, r);
    } catch (err) {
      console.error("[policy] failed to load rules, seeding defaults:", err);
      this.seedDefaults();
    }
  }

  /** A few illustrative rules so the dashboard isn't empty on first boot. */
  private seedDefaults(): void {
    const now = new Date().toISOString();
    const defaults: PolicyRule[] = [
      {
        id: randomUUID(),
        type: "approval",
        tool: "notes__delete_note",
        enabled: true,
        description: "Deleting a note is destructive — require a human to approve.",
        createdAt: now,
      },
      {
        id: randomUUID(),
        type: "validation",
        tool: "*",
        enabled: true,
        argument: "path",
        operator: "starts_with",
        value: "..",
        description: "Reject path-traversal attempts (any arg named 'path' starting with '..').",
        createdAt: now,
      },
    ];
    for (const r of defaults) this.rules.set(r.id, r);
    this.persistAndEmit();
  }
}
