import "dotenv/config";
import express from "express";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { McpManager } from "../mcp/mcpManager.js";
import { PolicyStore } from "../policy/policyStore.js";
import { PolicyEngine } from "../policy/policyEngine.js";
import { LogStore } from "../logs/logStore.js";
import { ApprovalManager } from "../agent/approvals.js";
import { createLlmProvider } from "../agent/llm.js";
import { Agent } from "../agent/agent.js";
import { Broadcaster } from "./broadcast.js";
import type { PolicyRule } from "../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, "..", "..", "public");
const PORT = Number(process.env.PORT ?? 3000);
const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS ?? 8);
const APPROVAL_TIMEOUT = Number(process.env.APPROVAL_TIMEOUT_SECONDS ?? 120) * 1000;

async function main() {
  // ── Compose the system (each concern is its own module) ───────────────────
  const mcp = new McpManager();
  const policyStore = new PolicyStore();
  const policyEngine = new PolicyEngine(policyStore);
  const logs = new LogStore();
  const approvals = new ApprovalManager(APPROVAL_TIMEOUT);
  const llm = createLlmProvider();
  const agent = new Agent({ llm, mcp, policy: policyEngine, logs, approvals, maxSteps: MAX_STEPS });

  console.error("[boot] connecting to MCP servers…");
  await mcp.init();
  console.error(`[boot] discovered ${mcp.getTools().length} tool(s) across servers.`);

  // ── HTTP + WebSocket ──────────────────────────────────────────────────────
  const app = express();
  app.use(express.json());
  const httpServer = createServer(app);
  const bus = new Broadcaster(httpServer);

  // Wire store events to the live WebSocket feed (this is the no-restart glue).
  policyStore.on("change", (rules) => bus.send("policies", rules));
  logs.on("log", (event) => bus.send("log", event));
  approvals.on("requested", (a) => bus.send("approval_requested", a));
  approvals.on("resolved", (r) => bus.send("approval_resolved", r));

  // ── Agent ─────────────────────────────────────────────────────────────────
  app.post("/api/chat", async (req, res) => {
    const { conversationId, message } = req.body ?? {};
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "message (string) is required" });
    }
    const convo = logs.ensure(conversationId);
    try {
      const reply = await agent.chat(convo.id, message);
      bus.send("usage", { conversationId: convo.id, usage: logs.get(convo.id)?.usage });
      res.json({ conversationId: convo.id, reply });
    } catch (err) {
      logs.record(convo.id, "error", { message: (err as Error).message });
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ── Tools (live-discovered) ────────────────────────────────────────────────
  app.get("/api/tools", async (_req, res) => {
    res.json(await mcp.refreshTools());
  });

  // ── Policies / guardrails ──────────────────────────────────────────────────
  app.get("/api/policies", (_req, res) => res.json(policyStore.list()));

  app.post("/api/policies", (req, res) => {
    const body = req.body as Partial<PolicyRule>;
    if (!body.type || !body.tool) {
      return res.status(400).json({ error: "type and tool are required" });
    }
    const rule = policyStore.add({
      type: body.type,
      tool: body.tool,
      enabled: body.enabled ?? true,
      description: body.description,
      argument: body.argument,
      operator: body.operator,
      value: body.value,
    });
    res.status(201).json(rule);
  });

  app.patch("/api/policies/:id", (req, res) => {
    const updated = policyStore.update(req.params.id, req.body as Partial<PolicyRule>);
    if (!updated) return res.status(404).json({ error: "rule not found" });
    res.json(updated);
  });

  app.delete("/api/policies/:id", (req, res) => {
    const ok = policyStore.remove(req.params.id);
    if (!ok) return res.status(404).json({ error: "rule not found" });
    res.status(204).end();
  });

  // ── Approvals (human-in-the-loop) ──────────────────────────────────────────
  app.get("/api/approvals", (_req, res) => res.json(approvals.list()));

  app.post("/api/approvals/:id", (req, res) => {
    const decision = req.body?.decision;
    if (decision !== "approved" && decision !== "denied") {
      return res.status(400).json({ error: "decision must be 'approved' or 'denied'" });
    }
    const ok = approvals.resolve(req.params.id, decision);
    if (!ok) return res.status(404).json({ error: "approval not found or already resolved" });
    res.json({ ok: true });
  });

  // ── Conversation logs / cost ───────────────────────────────────────────────
  app.get("/api/conversations", (_req, res) => res.json(logs.list()));
  app.get("/api/conversations/:id", (req, res) => {
    const convo = logs.get(req.params.id);
    if (!convo) return res.status(404).json({ error: "not found" });
    res.json(convo);
  });

  // ── Static dashboard ───────────────────────────────────────────────────────
  app.use(express.static(PUBLIC_DIR));

  httpServer.listen(PORT, () => {
    console.error(`\n  Guarded MCP Agent running:`);
    console.error(`   Dashboard  http://localhost:${PORT}`);
    console.error(`   LLM        ${llm.name}`);
    console.error(`   Tools      ${mcp.getTools().map((t) => t.qualifiedName).join(", ") || "(none)"}\n`);
  });

  const shutdown = async () => {
    console.error("\n[shutdown] closing MCP connections…");
    await mcp.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
