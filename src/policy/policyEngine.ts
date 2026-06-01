import type {
  PolicyRule,
  PolicyEvaluation,
  Decision,
  ValidationOperator,
} from "../types.js";
import type { PolicyStore } from "./policyStore.js";

/**
 * The Policy Engine — a self-contained guardrail evaluator.
 *
 * It is deliberately decoupled from the agent loop and the LLM: give it a
 * proposed tool call (name + args) and it returns ALLOW / BLOCK / APPROVAL plus
 * the reasons. The agent calls this; the engine never calls the agent.
 *
 * Conflict resolution (the "two rules conflict" edge case): the MOST RESTRICTIVE
 * outcome wins. block > approval > allow. A failed validation escalates to block.
 */
export class PolicyEngine {
  constructor(private readonly store: PolicyStore) {}

  /** Does this rule target the given tool? Matches qualifiedName, bare name, or "*". */
  private targets(rule: PolicyRule, qualifiedName: string): boolean {
    if (rule.tool === "*") return true;
    if (rule.tool === qualifiedName) return true;
    // allow matching the bare tool name (after the "server__" prefix)
    const bare = qualifiedName.includes("__")
      ? qualifiedName.split("__").slice(1).join("__")
      : qualifiedName;
    return rule.tool === bare;
  }

  evaluate(qualifiedName: string, args: unknown): PolicyEvaluation {
    const applicable = this.store
      .list()
      .filter((r) => r.enabled && this.targets(r, qualifiedName));

    let decision: Decision = "allow";
    const reasons: string[] = [];
    const matchedRuleIds: string[] = [];

    const escalate = (next: Decision) => {
      // ranking: allow(0) < approval(1) < block(2)
      const rank: Record<Decision, number> = { allow: 0, approval: 1, block: 2 };
      if (rank[next] > rank[decision]) decision = next;
    };

    for (const rule of applicable) {
      if (rule.type === "block") {
        escalate("block");
        reasons.push(
          rule.description || `Tool "${qualifiedName}" is blocked by policy.`
        );
        matchedRuleIds.push(rule.id);
      } else if (rule.type === "approval") {
        escalate("approval");
        reasons.push(
          rule.description ||
            `Tool "${qualifiedName}" requires human approval.`
        );
        matchedRuleIds.push(rule.id);
      } else if (rule.type === "validation") {
        const failure = this.checkValidation(rule, args);
        if (failure) {
          escalate("block"); // a violated input rule blocks the call
          reasons.push(failure);
          matchedRuleIds.push(rule.id);
        }
      }
    }

    return { decision, reasons, matchedRuleIds };
  }

  /** Returns a failure message if the rule is VIOLATED, otherwise null. */
  private checkValidation(rule: PolicyRule, args: unknown): string | null {
    if (!rule.argument || !rule.operator) return null;
    const raw = this.resolveArg(args, rule.argument);
    // If the targeted argument isn't present, the rule simply doesn't apply.
    if (raw === undefined) return null;

    const value = String(raw);
    const target = rule.value ?? "";
    const violated = this.isViolation(rule.operator, value, target);
    if (!violated) return null;

    return (
      rule.description ||
      `Input validation failed: argument "${rule.argument}" (${value}) violates ${rule.operator} "${target}".`
    );
  }

  private isViolation(
    op: ValidationOperator,
    value: string,
    target: string
  ): boolean {
    switch (op) {
      case "matches":
        return safeRegex(target).test(value); // matching the forbidden pattern = violation
      case "not_matches":
        return !safeRegex(target).test(value);
      case "contains":
        return value.includes(target);
      case "not_contains":
        return !value.includes(target);
      case "starts_with":
        return value.startsWith(target);
      case "not_starts_with":
        return !value.startsWith(target);
      case "max_length":
        return value.length > Number(target);
      default:
        return false;
    }
  }

  /** Resolve a possibly-dotted argument path out of the tool args object. */
  private resolveArg(args: unknown, path: string): unknown {
    if (args === null || typeof args !== "object") return undefined;
    let cur: unknown = args;
    for (const part of path.split(".")) {
      if (cur === null || typeof cur !== "object") return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return cur;
  }
}

function safeRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch {
    // Treat an invalid regex as a literal string match so a bad rule can't crash the engine.
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  }
}
