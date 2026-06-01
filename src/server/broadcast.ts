import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";

/**
 * Thin WebSocket fan-out. The dashboard opens one socket and receives every
 * server-side event (policy changes, new log lines, approval requests/resolutions,
 * tool-catalog refreshes). This is the channel that makes guardrail edits and
 * agent activity show up in the UI live, with no restart and no polling.
 */
export class Broadcaster {
  private wss: WebSocketServer;

  constructor(server: Server) {
    this.wss = new WebSocketServer({ server, path: "/ws" });
    this.wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "hello", ts: new Date().toISOString() }));
    });
  }

  send(type: string, payload: unknown): void {
    const msg = JSON.stringify({ type, payload, ts: new Date().toISOString() });
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(msg);
    }
  }
}
