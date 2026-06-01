# Codebase Explanation — Guarded MCP Agent

This document explains how the project is built: every module, how data flows
through the system, and the design decisions behind each piece. Read it
top-to-bottom for a guided tour, or jump to a section.

- [1. The big picture](#1-the-big-picture)
- [2. Directory map](#2-directory-map)
- [3. The three required parts](#3-the-three-required-parts)
- [4. Module-by-module walkthrough](#4-module-by-module-walkthrough)
- [5. End-to-end flows](#5-end-to-end-flows)
- [6. How the constraints are satisfied](#6-how-the-constraints-are-satisfied)
- [7. Edge cases & how they're handled](#7-edge-cases--how-theyre-handled)
- [8. Extending the system](#8-extending-the-system)

---

## 1. The big picture

The system has one job: let an LLM use tools exposed by MCP servers, but force
every tool call through a **policy layer** that an admin controls live.

```
                ┌─────────────────── Dashboard (browser) ───────────────────┐
                │  chat │ rules │ approvals │ discovered tools │ live log     │
                └────────────┬───────────────────────────▲──────────────────┘
                   REST (actions)                  WebSocket (live updates)
                             │                             │
        ┌────────────────────▼─────────────────────────────┴───────────────┐
        │                        HTTP/WS server (src/server)                 │
        │   composes everything; routes REST; broadcasts store events        │
        └───┬───────────────┬───────────────┬───────────────┬───────────────┘
            │               │               │               │
     ┌──────▼─────┐   ┌─────▼──────┐  ┌─────▼──────┐  ┌──────▼──────┐
     │   Agent    │   │   Policy   │  │    Logs    │  │  Approvals  │
     │ (tool loop)│   │  Engine    │  │   Store    │  │   Manager   │
     └──┬──────┬──┘   └─────▲──────┘  └────────────┘  └─────────────┘
        │      │            │ reads rules on every call
        │      │      ┌─────┴──────┐
        │      └─────▶│ PolicyStore│  (live, event-emitting, persisted)
        │             └────────────┘
   ┌────▼────────┐
   │ LLM Provider│   claude-code CLI  |  Anthropic API  |  mock
   └────┬────────┘
        │ decides which tool to call (never executes it)
   ┌────▼────────┐
   │ MCP Manager │   one client per server; live tool discovery; routes calls
   └──┬───────┬──┘
      │       │
 ┌────▼──┐ ┌──▼─────────────┐
 │ notes │ │  everything    │   (stdio MCP servers)
 │ (ours)│ │  (existing)    │
 └───────┘ └────────────────┘
```

The key idea: **the LLM only decides; the agent loop enforces.** The LLM proposes
a tool call, the policy engine rules on it, and only then does the MCP manager
execute it. The LLM never touches an MCP server directly.

---

## 2. Directory map

```
src/
  types.ts                 All shared TypeScript types (the system's vocabulary).
  agent/
    agent.ts               The tool-use loop. Orchestrates LLM ↔ policy ↔ MCP ↔ approvals ↔ logs.
    llm.ts                 LLM provider interface + selector + Anthropic and Mock providers.
    claudeCode.ts          Claude Code CLI provider (the default; no API key).
    approvals.ts           Human-in-the-loop approval gate (promises + timeout).
  policy/
    policyStore.ts         Live in-memory rule store; persists to disk; emits "change".
    policyEngine.ts        Pure guardrail evaluator: allow / block / approval.
  mcp/
    mcpManager.ts          Connects to MCP servers, discovers tools, executes calls.
  logs/
    logStore.ts            Conversation event log + token/cost accounting; emits "log".
  server/
    index.ts               Composition root: wires modules, defines REST routes.
    broadcast.ts           WebSocket fan-out to the dashboard.
mcp-servers/
  custom/server.ts         The custom MCP server: a notes-database CRUD (5 tools).
public/
  index.html, styles.css, app.js   The dashboard (no build step, vanilla JS).
mcp.config.json            Which MCP servers to connect to (servers, not tools).
.env.example               Optional configuration (provider, model, port, timeouts).
data/                      Runtime state: policies.json, notes.json (git-ignored).
```

The split is deliberate: **agent logic**, **policy engine**, and **MCP
transport** are separate folders that depend on each other only through the
small interfaces in `types.ts`.

---

## 3. The three required parts

### Part A — AI Agent (backend)
`src/agent/agent.ts` hosts the tool-use loop; `src/agent/llm.ts` +
`claudeCode.ts` are the brain; `src/mcp/mcpManager.ts` is the MCP connection.
Tool discovery is **live** (re-run on every turn), so a newly-added server's
tools are picked up automatically.

### Part B — Policy / Guardrails Dashboard (frontend)
`public/` is the admin UI. It creates/toggles rules over REST and receives every
change, log line, and approval request over a **WebSocket** — so guardrail edits
take effect on the running agent with no restart.

### Part C — Custom MCP server
`mcp-servers/custom/server.ts` is a self-contained notes database exposing 5
CRUD tools over stdio. It follows the MCP spec (tool listing, JSON schemas,
execution, structured errors) and is plug-and-play: it's wired in purely through
`mcp.config.json`, with zero agent-side code referencing its tools.

---

## 4. Module-by-module walkthrough

### `src/types.ts` — the vocabulary
Defines every shared shape: `DiscoveredTool`, `PolicyRule`, `PolicyEvaluation`,
`PendingApproval`, `LogEvent`, `Conversation`, `TokenUsage`, and the
`LlmProvider` interface. Because modules talk to each other only through these
types, any one of them can be swapped without touching the others.

### `src/mcp/mcpManager.ts` — MCP transport
- Reads `mcp.config.json` (a list of **servers**, never tools).
- For each server, opens a `StdioClientTransport` and an MCP `Client`, tolerating
  individual failures (a server that won't start is skipped).
- `refreshTools()` calls each server's `tools/list` and builds a flat catalog of
  `DiscoveredTool`s, each named `serverName__toolName` (server-qualified to avoid
  collisions). **No tool names are hardcoded anywhere** — this is the only place
  tools enter the system, and they come straight from the servers.
- `callTool(qualifiedName, args)` routes to the owning server's client and
  normalizes the MCP result into `{ text, isError }`. Transport errors mid-call
  are caught and returned as a tool error (the agent keeps running).
- Auto-reconnects servers that dropped, on the next `refreshTools()`.

### `src/agent/llm.ts` — the brain interface + selector
Defines the `LlmProvider` contract: `step(messages, tools) → { text, toolCalls,
usage }`. One *step* is one decision: either "call these tools" or "here's the
final answer." Providers:
- **AnthropicProvider** — uses the Anthropic SDK's native tool-calling.
- **MockProvider** — deterministic, offline; matches a tool by keyword and
  extracts obvious args. Exists so the whole system is demoable with no network.
- `createLlmProvider()` picks the backend (see README → LLM provider).

### `src/agent/claudeCode.ts` — the default brain (no API key)
Wraps the local `claude` CLI and uses it as a **single-step decision engine**:
- Builds a system prompt listing the live tool catalog (names + JSON schemas) and
  instructs the model to reply with exactly one JSON object — either
  `{"tool": "...", "arguments": {...}}` or `{"final": "..."}`.
- Disables Claude Code's own tools (`--allowedTools ""`) so it only *decides*; it
  never executes MCP tools itself. Our loop does that, through the policy engine.
- Spawns the native `claude.exe` (no shell) in a temp directory so the CLI doesn't
  pull this project's files into context; auth comes from the user's login.
- Parses the `--output-format json` envelope for the result text **and** real
  token usage + USD cost, which feed the dashboard's cost view.
- `parseDecision()` robustly extracts the JSON object even if the model wraps it
  in prose or code fences (brace-matching, string-aware scan).

### `src/policy/policyStore.ts` — live rule store
- Holds rules in a `Map`, persists them to `data/policies.json`, and **extends
  `EventEmitter`**: any mutation emits `"change"` with the new rule list.
- That event is the mechanism behind no-restart propagation — the server
  subscribes and broadcasts it to dashboards over WebSocket.
- Seeds two illustrative rules on first boot (approval-gate `delete_note`; reject
  path-traversal) so the dashboard isn't empty.

### `src/policy/policyEngine.ts` — the guardrail evaluator
A **pure, self-contained** module (no agent/LLM imports). `evaluate(qualified
name, args)`:
1. Pulls the **currently-enabled** rules that target this tool (`*`,
   `serverName__toolName`, or the bare tool name all match).
2. Applies each: `block` → block; `approval` → require approval; `validation` →
   inspect an argument and block on violation.
3. Escalates to the **most restrictive** outcome (`block > approval > allow`) and
   returns `{ decision, reasons, matchedRuleIds }`.

Validation operators: `contains`, `not_contains`, `starts_with`,
`not_starts_with`, `matches`/`not_matches` (regex), `max_length`. Arguments can be
dot-paths (e.g. `config.path`). An invalid regex degrades to a literal match
rather than crashing.

### `src/agent/approvals.ts` — human-in-the-loop gate
`request()` returns a `{ approval, decision }` pair where `decision` is a
**Promise** the agent awaits. The dashboard resolves it via `resolve(id,
"approved"|"denied")`. Each request has a **timeout** that auto-denies
(fail-closed) so the agent never hangs if the approver is offline. Emits
`"requested"`/`"resolved"` for the live feed.

### `src/logs/logStore.ts` — conversation log + cost
Per-conversation event list (`user_message`, `tool_call`, `tool_result`,
`tool_blocked`, `approval_requested`, `approval_resolved`, `error`, …) plus
cumulative `TokenUsage` (input/output tokens and USD cost). Emits `"log"` per
event so the dashboard streams activity in real time.

### `src/agent/agent.ts` — the tool-use loop
The orchestrator. For each user message:
1. Records the message; appends it to that conversation's history.
2. **Refreshes the live tool catalog** from the MCP manager (new tools appear
   automatically).
3. Loops up to `AGENT_MAX_STEPS` times:
   - Ask the LLM provider for the next step; accumulate token/cost usage.
   - If no tool calls → that's the final answer; break.
   - For each requested tool call, **consult the policy engine**:
     - `block` → log it, feed the denial back to the model, don't execute.
     - `approval` → create a pending approval and **await** the human decision;
       if denied/timed-out, feed that back; if approved, fall through to execute.
     - `allow` → execute via the MCP manager; log the call + result.
   - Append each tool result to history and continue the loop.
4. Return the final text.

Because the policy engine is consulted **fresh on every call**, a rule toggled
mid-conversation affects the very next tool call.

### `src/server/index.ts` — composition root + REST API
Instantiates every module, wires store events to the WebSocket broadcaster, and
exposes the REST API:

| Method & path | Purpose |
|---------------|---------|
| `POST /api/chat` | Send a user message; runs the agent loop; returns the reply. |
| `GET /api/tools` | The live-discovered tool catalog. |
| `GET/POST/PATCH/DELETE /api/policies[/:id]` | CRUD + toggle guardrail rules. |
| `GET /api/approvals`, `POST /api/approvals/:id` | List / resolve pending approvals. |
| `GET /api/conversations[/:id]` | Conversation logs + token/cost usage. |
| `GET /*` | Serves the static dashboard from `public/`. |

### `src/server/broadcast.ts` — WebSocket fan-out
One `WebSocketServer` at `/ws`. `send(type, payload)` pushes a JSON message to
every connected dashboard. Event types: `policies`, `log`, `approval_requested`,
`approval_resolved`, `usage`.

### `public/` — the dashboard
Vanilla HTML/CSS/JS, no build step. `app.js` opens one WebSocket and re-renders
each panel from pushed events (no polling): chat, guardrail-rule editor, pending
approvals, the live discovered-tool list (with quick block/approve buttons), and
a streaming activity log with token/cost readout.

### `mcp-servers/custom/server.ts` — the custom MCP server
Built with the MCP SDK's `McpServer`. Registers 5 tools — `create_note`,
`list_notes`, `get_note`, `update_note`, `delete_note` — each with a zod input
schema (auto-converted to the JSON schema the agent discovers). Persists to
`data/notes.json`. Returns structured errors (`isError: true`) instead of
throwing. Logs only to **stderr**, because stdout is the JSON-RPC channel.

---

## 5. End-to-end flows

### Flow 1 — a normal tool call
```
User: "create a note 'Groceries'"
  → POST /api/chat
  → agent.chat(): refresh tools → LLM step → {tool: notes__create_note, args}
  → policy.evaluate() → allow
  → mcp.callTool() → notes server creates the note
  → result fed back → LLM step → {final: "Created your note…"}
  → reply returned; every step logged + usage accumulated (streamed to dashboard)
```

### Flow 2 — a blocked tool call
```
Admin adds a Block rule on everything__echo (dashboard → instantly in PolicyStore)
User: "echo hello"
  → LLM step → {tool: everything__echo}
  → policy.evaluate() → block ("echo is blocked")
  → NOT executed; denial fed back to the model
  → LLM step → {final: "That tool is blocked by policy."}
```

### Flow 3 — human-in-the-loop approval
```
User: "delete note <id>"
  → LLM step → {tool: notes__delete_note}
  → policy.evaluate() → approval (seeded rule)
  → approvals.request() → "approval_requested" broadcast → appears in dashboard
  → agent AWAITS the decision promise (HTTP request is still pending)
  → admin clicks Approve → POST /api/approvals/:id → promise resolves "approved"
  → mcp.callTool() executes the delete → result fed back → final reply
  (If nobody answers within APPROVAL_TIMEOUT_SECONDS, it auto-denies.)
```

---

## 6. How the constraints are satisfied

| Constraint | How |
|------------|-----|
| **No hardcoded tool lists** | Tools enter only via `mcpManager.refreshTools()` → MCP `tools/list`. Config lists servers, not tools. |
| **Policy engine is a separate, self-contained module** | `src/policy/` has no imports from the agent or LLM; the agent calls *it*. |
| **Dashboard changes propagate without restart** | `PolicyStore` emits `change` → broadcast over WS; the engine reads rules fresh on every call. |
| **Clean split across agent / policy / transport** | Separate folders, communicating through `types.ts` interfaces. |
| **≥2 MCP servers, one existing + one custom** | `everything` (existing, via npx) + `notes` (custom). |
| **Proper tool-use loop** | `agent.ts`: LLM decides → policy rules → MCP executes → result fed back → repeat. |
| **Conversation logs + token/cost (bonus)** | `logStore.ts` records every event and accumulates tokens + USD cost; shown live. |

---

## 7. Edge cases & how they're handled

- **MCP server crashes mid-call** — `mcpManager.callTool()` catches the transport
  error, marks the server dead, and returns a tool error; the agent reports it
  and continues. The server is auto-reconnected on the next discovery.
- **Prompt injection / bypass attempts** — the policy engine is enforced in code
  *after* the LLM decides and *before* execution, so no prompt can talk its way
  past it. The system prompt also tells the model not to retry blocked calls.
- **Two rules conflict** — deterministic resolution: the most restrictive outcome
  wins (`block > approval > allow`).
- **Approver is offline** — approvals fail closed: each waits only
  `APPROVAL_TIMEOUT_SECONDS`, then auto-denies, so the agent never hangs.
- **A server won't start** — it's skipped at boot; the agent runs with whatever
  connected, and exposes only those tools.

---

## 8. Extending the system

- **Add an MCP server** → add an entry to `mcp.config.json` and restart. Its
  tools appear automatically; guardrails apply to them with no code changes.
- **Add a tool to the custom server** → register it in
  `mcp-servers/custom/server.ts`; the agent discovers it on next boot.
- **Add a new rule type / operator** → extend `RuleType`/`ValidationOperator` in
  `types.ts` and handle it in `policyEngine.ts`. Nothing else changes.
- **Swap the LLM** → implement `LlmProvider` and return it from
  `createLlmProvider()`.
- **Real-time streaming chat** → the WebSocket channel already exists; stream
  assistant tokens over it instead of waiting for the REST reply.
