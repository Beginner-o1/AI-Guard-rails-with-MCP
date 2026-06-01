# 🛡️ Guarded MCP Agent

An AI agent that talks to **MCP servers**, with a **policy layer** sitting between the
agent and those servers that enforces guardrails in real time — plus a web
**dashboard** where an admin controls those guardrails live, without restarting
anything.

This is the reference implementation for the "Build a Guarded AI Agent with MCP
Support" assignment (see `readme.md.txt` for the original brief).

> **Runs on Claude Code — no API key required.** The agent's brain is the local
> `claude` CLI, so it uses your existing Claude Code login. (An Anthropic API key
> or a fully-offline mock are also supported — see [LLM provider](#llm-provider).)

---

## What's in the box

| Part | Where | What it does |
|------|-------|--------------|
| **AI Agent** | `src/agent/` | Runs the LLM tool-use loop with **live** MCP tool discovery. |
| **Policy Engine** | `src/policy/` | Self-contained guardrail evaluator: block / approval / input-validation. |
| **MCP transport** | `src/mcp/` | Connects to every configured MCP server, discovers tools, routes calls. |
| **Custom MCP server** | `mcp-servers/custom/` | A notes-database CRUD server (5 tools), plug-and-play. |
| **Dashboard** | `public/` | Create/toggle rules, approve calls, watch logs + token/cost — all live over WebSocket. |
| **HTTP/WS server** | `src/server/` | Wires it all together; REST API + WebSocket fan-out. |

A second, **existing** MCP server (`@modelcontextprotocol/server-everything`) is
wired in via config to prove tool discovery is generic — nothing about its tools
is hardcoded.

---

## Quick start

```bash
npm install          # install dependencies
npm start            # boot agent + MCP servers + dashboard
```

Then open **http://localhost:3000**.

On first boot the agent connects to both MCP servers and prints the tools it
discovered (5 from the custom notes server + 13 from the everything server = 18).
The `everything` server is downloaded on demand by `npx`, so the first start
needs network access; after that it's cached.

> No configuration is required. If the `claude` CLI is installed (it is, since
> you're reading this), the agent uses it automatically.

### Try it

In the dashboard chat, type things like:

- `create a note titled 'Groceries' with body 'eggs and bread'`
- `list my notes`
- `delete the note with id <paste-id>` → this is **gated**: a *Pending Approval*
  appears; click **approve** or **deny** to control the running agent.

Then play with **Guardrail Rules**: block a tool, require approval on another,
or add an input-validation rule — changes hit the running agent on the **next**
tool call, no restart.

---

## How the guardrails work

Every tool the LLM wants to call is run through the **policy engine** *before*
execution. Three rule types:

- **Block** — the tool is never executed; the denial is fed back to the model.
- **Approval** — the agent pauses and waits for a human to approve/deny in the
  dashboard (auto-denies after a timeout if nobody answers).
- **Validation** — inspects a named argument (e.g. `path`) against an operator
  (`contains`, `starts_with`, `matches` regex, `max_length`, …); a violation
  blocks the call. This is how you express rules like *"file paths must not
  escape the sandbox."*

**Conflict resolution:** the most-restrictive outcome wins
(`block > approval > allow`), so overlapping rules are deterministic.

Rules are created/toggled in the dashboard, persisted to `data/policies.json`,
and the policy engine reads them **fresh on every call** — that's why edits take
effect without a restart.

---

## LLM provider

The brain is pluggable (`src/agent/llm.ts`). Selection priority:

1. `LLM_PROVIDER` env var if set: `claude-code` | `anthropic` | `mock`
2. **Claude Code CLI**, if installed — *default, no API key*
3. **Anthropic API**, if `ANTHROPIC_API_KEY` is set
4. **Mock** — a deterministic, offline planner that still drives the full loop

Copy `.env.example` to `.env` to tweak any of this (model, port, approval
timeout, step limit). All settings are optional.

---

## Configuring MCP servers

`mcp.config.json` lists **servers**, never tools:

```jsonc
{
  "servers": [
    { "name": "notes", "command": "npx", "args": ["tsx", "mcp-servers/custom/server.ts"] },
    { "name": "everything", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"] }
  ]
}
```

Add a server here, restart, and its tools appear automatically — the agent
discovers them via the MCP `tools/list` call. A server that fails to start is
skipped; the rest keep working.

---

## Project layout

```
src/
  agent/      tool-use loop, LLM providers (claude-code / anthropic / mock), approvals
  policy/     policy engine + live rule store  (the self-contained guardrail module)
  mcp/        MCP client manager (connect + discover + execute)
  logs/       conversation + token/cost log store
  server/     express REST API, WebSocket broadcaster, composition root
  types.ts    shared types
mcp-servers/
  custom/     the custom notes-CRUD MCP server
public/       the dashboard (vanilla HTML/CSS/JS)
mcp.config.json   which MCP servers to connect to
```

See **`CODEBASE.md`** for a full walkthrough of how the pieces fit together,
the request/response flows, and the design decisions behind each module.

---

## npm scripts

| Script | Purpose |
|--------|---------|
| `npm start` | Run the whole system (agent + MCP + dashboard). |
| `npm run dev` | Same, with auto-reload on file changes. |
| `npm run mcp:custom` | Run the custom notes MCP server standalone (for testing). |
| `npm run typecheck` | Type-check the codebase with `tsc`. |
