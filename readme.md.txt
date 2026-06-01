Software Engineer Intern - Assignment
Build a Guarded AI Agent with MCP Support | Time budget: 24 hours | Stack: your choice


OVERVIEW

This assignment asks you to build an AI agent that talks to MCP servers, and a policy layer that sits between the agent and those servers and actually enforces guardrails. We want to see how you think about the LLM tool-use loop, the MCP protocol, and the seam between "what the model wants to do" and "what the system will permit."

WHAT YOU'LL BUILD

A full-stack app with 3 parts. All three must be wired together so the dashboard's guardrails genuinely control the agent's behavior in real time.

AI Agent (Backend)
A backend service that hosts the agent and runs its tool-use loop.

  You can use any LLM API (Gemini, Claude, OpenAI, whatever you prefer)
  You should connect to MCP servers (tool discovery + tool execution via stdio or SSE transport)
 You must support at least 2 working MCP servers (one remote that already exists, e.g. context7, exa; one made by you)
  Your agent should do a proper tool-use loop (LLM decides to call tool -> execute via MCP -> feed result back)

Tool discovery must be live, not hardcoded - when you add a new MCP server, the agent should automatically pick up whatever tools it exposes.

Policy / Guardrails Dashboard (Frontend)
A simple web UI where an admin can create guardrail rules such as:


Block specific tools entirely (e.g. "never allow
Require human approval before executing certain tools Input validation rules (e.g. "file paths must be under                          
   ")


  ")

Bonus
 View conversation logs - see what the agent did, which tools it called, what was blocked by policy.
Cost/token usage per conversation

Rules created or toggled in the dashboard must take effect on the running agent without a restart. How you wire that up (polling, websockets, shared store, something else) is your call.





A Custom MCP Server
   
  A simple MCP server exposing 4-5 tools (e.g. a mini database CRUD, or a file manager, or an API wrapper).
  It must follow the MCP spec properly (tool listing, schema, execution, error handling)
It should be plug-and-play - pointing your agent at this server should "just work" without any agent-side code changes.


CONSTRAINTS

No hardcoded tool lists anywhere - everything is discovered from the MCP servers at runtime
The policy engine should be a separate, self-contained module - not scattered inline through the agent loop Dashboard changes must propagate to a running agent without restart
Code should be cleanly split across agent logic, policy engine, and MCP transport - not a single giant file


EDGE CASES TO THINK ABOUT

We'll ask about these in the follow-up call. You don't have to handle every one in code, but you should have a point of view.
  What happens when an MCP server crashes mid-tool-call?
  What happens when the agent tries to bypass a guardrail via prompt injection?  What happens when two guardrail rules conflict?
  What happens when a tool needs human approval but the approver is offline?
