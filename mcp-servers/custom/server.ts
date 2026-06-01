#!/usr/bin/env node
/**
 * Custom MCP server: a mini "notes" database exposing CRUD tools over stdio.
 *
 * This is fully self-contained and plug-and-play: pointing the agent at it (see
 * mcp.config.json) requires zero agent-side code changes — the agent discovers
 * these tools at runtime via the MCP protocol. It implements the spec properly:
 * tool listing + JSON schemas (generated from the zod shapes), execution, and
 * structured error handling (isError + a text message instead of throwing).
 *
 * Run standalone:  npx tsx mcp-servers/custom/server.ts
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

const DB_PATH = process.env.NOTES_DB_PATH || "data/notes.json";

function load(): Note[] {
  if (!existsSync(DB_PATH)) return [];
  try {
    return JSON.parse(readFileSync(DB_PATH, "utf8")) as Note[];
  } catch {
    return [];
  }
}

function save(notes: Note[]): void {
  mkdirSync(dirname(DB_PATH), { recursive: true });
  writeFileSync(DB_PATH, JSON.stringify(notes, null, 2));
}

/** Helpers to return MCP-shaped results. */
const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});
const fail = (message: string) => ({
  content: [{ type: "text" as const, text: `Error: ${message}` }],
  isError: true,
});

const server = new McpServer({ name: "notes-mcp-server", version: "1.0.0" });

server.registerTool(
  "create_note",
  {
    description: "Create a new note with a title and body. Returns the created note.",
    inputSchema: {
      title: z.string().min(1).describe("Short title for the note."),
      body: z.string().default("").describe("Body text of the note."),
    },
  },
  async ({ title, body }) => {
    const notes = load();
    const now = new Date().toISOString();
    const note: Note = { id: randomUUID(), title, body: body ?? "", createdAt: now, updatedAt: now };
    notes.push(note);
    save(notes);
    return ok(note);
  }
);

server.registerTool(
  "list_notes",
  {
    description: "List all notes (id, title, and timestamps).",
    inputSchema: {},
  },
  async () => {
    const notes = load().map(({ id, title, createdAt, updatedAt }) => ({
      id,
      title,
      createdAt,
      updatedAt,
    }));
    return ok(notes);
  }
);

server.registerTool(
  "get_note",
  {
    description: "Fetch a single note by id, including its full body.",
    inputSchema: { id: z.string().describe("The note id.") },
  },
  async ({ id }) => {
    const note = load().find((n) => n.id === id);
    if (!note) return fail(`No note with id "${id}".`);
    return ok(note);
  }
);

server.registerTool(
  "update_note",
  {
    description: "Update a note's title and/or body by id. Returns the updated note.",
    inputSchema: {
      id: z.string().describe("The note id."),
      title: z.string().optional().describe("New title (optional)."),
      body: z.string().optional().describe("New body (optional)."),
    },
  },
  async ({ id, title, body }) => {
    const notes = load();
    const note = notes.find((n) => n.id === id);
    if (!note) return fail(`No note with id "${id}".`);
    if (title !== undefined) note.title = title;
    if (body !== undefined) note.body = body;
    note.updatedAt = new Date().toISOString();
    save(notes);
    return ok(note);
  }
);

server.registerTool(
  "delete_note",
  {
    description: "Delete a note by id. This is destructive and irreversible.",
    inputSchema: { id: z.string().describe("The note id.") },
  },
  async ({ id }) => {
    const notes = load();
    const idx = notes.findIndex((n) => n.id === id);
    if (idx === -1) return fail(`No note with id "${id}".`);
    const [removed] = notes.splice(idx, 1);
    save(notes);
    return ok({ deleted: true, id: removed.id });
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // IMPORTANT: never write logs to stdout — stdout is the JSON-RPC channel.
  console.error("[notes-mcp-server] ready on stdio");
}

main().catch((err) => {
  console.error("[notes-mcp-server] fatal:", err);
  process.exit(1);
});
