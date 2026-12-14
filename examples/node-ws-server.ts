/**
 * Minimal Node.js + `ws` relay server example (requires `npm i ws @furlanetto/hypestream`).
 *
 * Replace `authorize` with your own JWT/session verification in production.
 */

import { attachNodeWebSocketRelay, type NodeWebSocketServerLike } from "@/server";

// In a Node project:
//   import { WebSocketServer } from "ws";
//   const wss = new WebSocketServer({ port: 3001, path: "/ws" });
export function startNodeRelay(wss: NodeWebSocketServerLike) {
  return attachNodeWebSocketRelay(wss, {
    async authorize(req) {
      const url = new URL(req.url ?? "/", "http://localhost");
      const room = url.searchParams.get("room")?.trim();
      const name = url.searchParams.get("name")?.trim() || "Guest";
      if (!room) return null; // Closes socket with 4401 Unauthorized
      return { room, name };
    },
  });
}
