import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync } from "node:fs";
import type { DiscoveredTool, McpServerConfig } from "../types.js";

interface Connection {
  config: McpServerConfig;
  client: Client;
  connected: boolean;
}

/**
 * MCP transport layer. Owns one client per configured MCP server, performs LIVE
 * tool discovery (tools/list) — no tool names are ever hardcoded — and routes
 * tool execution to the right server.
 *
 * Resilience (the "MCP server crashes mid-call" edge case): a server that fails
 * to start is skipped, the rest keep working; a transport error during a call is
 * caught and surfaced as a tool error rather than crashing the agent. The manager
 * also auto-reconnects a dropped server on the next discovery refresh.
 */
export class McpManager {
  private connections = new Map<string, Connection>();
  private toolCatalog: DiscoveredTool[] = [];

  constructor(private readonly configPath = "mcp.config.json") {}

  /** Read server list from disk. Servers, not tools, are configured. */
  private readConfig(): McpServerConfig[] {
    const raw = JSON.parse(readFileSync(this.configPath, "utf8")) as {
      servers: McpServerConfig[];
    };
    return (raw.servers || []).filter((s) => s.enabled !== false);
  }

  /** Connect to every configured server, tolerating individual failures. */
  async init(): Promise<void> {
    const configs = this.readConfig();
    await Promise.all(configs.map((c) => this.connectServer(c)));
    await this.refreshTools();
  }

  private async connectServer(config: McpServerConfig): Promise<void> {
    try {
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args ?? [],
        env: { ...(process.env as Record<string, string>), ...(config.env ?? {}) },
      });
      const client = new Client(
        { name: `agent-client-${config.name}`, version: "1.0.0" },
        { capabilities: {} }
      );
      await client.connect(transport);
      this.connections.set(config.name, { config, client, connected: true });

      // Mark the connection dead if the transport closes so we can reconnect later.
      transport.onclose = () => {
        const conn = this.connections.get(config.name);
        if (conn) conn.connected = false;
        console.error(`[mcp] server "${config.name}" disconnected`);
      };
      console.error(`[mcp] connected to "${config.name}"`);
    } catch (err) {
      console.error(`[mcp] FAILED to connect "${config.name}" (skipping):`, (err as Error).message);
    }
  }

  /** Re-run tool discovery across all live servers and rebuild the catalog. */
  async refreshTools(): Promise<DiscoveredTool[]> {
    // Attempt to revive any dropped servers first.
    for (const [name, conn] of this.connections) {
      if (!conn.connected) {
        this.connections.delete(name);
        await this.connectServer(conn.config);
      }
    }

    const catalog: DiscoveredTool[] = [];
    for (const [name, conn] of this.connections) {
      if (!conn.connected) continue;
      try {
        const { tools } = await conn.client.listTools();
        for (const t of tools) {
          catalog.push({
            qualifiedName: `${name}__${t.name}`,
            toolName: t.name,
            serverName: name,
            description: t.description ?? "",
            inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
              type: "object",
              properties: {},
            },
          });
        }
      } catch (err) {
        console.error(`[mcp] listTools failed for "${name}":`, (err as Error).message);
        conn.connected = false;
      }
    }
    this.toolCatalog = catalog;
    return catalog;
  }

  getTools(): DiscoveredTool[] {
    return this.toolCatalog;
  }

  /** Execute a discovered tool by its server-qualified name. */
  async callTool(
    qualifiedName: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; isError: boolean }> {
    const tool = this.toolCatalog.find((t) => t.qualifiedName === qualifiedName);
    if (!tool) {
      return { text: `Unknown tool "${qualifiedName}".`, isError: true };
    }
    const conn = this.connections.get(tool.serverName);
    if (!conn || !conn.connected) {
      return {
        text: `MCP server "${tool.serverName}" is unavailable.`,
        isError: true,
      };
    }
    try {
      const result = await conn.client.callTool({
        name: tool.toolName,
        arguments: args,
      });
      const text = Array.isArray(result.content)
        ? result.content
            .map((c) => (c.type === "text" ? c.text : JSON.stringify(c)))
            .join("\n")
        : JSON.stringify(result.content);
      return { text, isError: Boolean(result.isError) };
    } catch (err) {
      // Transport/crash mid-call: report as a tool error, don't take down the agent.
      conn.connected = false;
      return {
        text: `Tool execution failed (server may have crashed): ${(err as Error).message}`,
        isError: true,
      };
    }
  }

  async shutdown(): Promise<void> {
    for (const conn of this.connections.values()) {
      try {
        await conn.client.close();
      } catch {
        /* ignore */
      }
    }
    this.connections.clear();
  }
}
