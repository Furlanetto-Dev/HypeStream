/**
 * Minimal runnable Bun server + live 2-tab browser demo.
 *
 * Run:
 *   bun run build
 *   bun run example
 *
 * Then open http://localhost:3001 in two browser tabs!
 */

import { join } from "node:path";
import { createBunRelayHandler } from "@/server";

const ROOT = join(import.meta.dir, "..");
const PORT = Number(process.env.PORT ?? 3001);
const relay = createBunRelayHandler();

Bun.serve({
  port: PORT,
  async fetch(req, server) {
    const { pathname } = new URL(req.url);
    if (pathname === "/ws") return relay.upgrade(req, server);
    if (pathname === "/stats") return relay.statsResponse();
    if (pathname.startsWith("/dist/")) {
      const file = Bun.file(join(ROOT, pathname));
      if (await file.exists()) return new Response(file);
    }
    return new Response(Bun.file(join(ROOT, "examples/browser-demo.html")));
  },
  websocket: relay.websocket,
});

console.log(`HypeStream demo running on http://localhost:${PORT} (WebSocket at ws://localhost:${PORT}/ws)`);
