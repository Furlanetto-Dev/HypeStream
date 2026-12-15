/**
 * Plug-and-play Bun.serve() adapter for `@furlanetto/hypestream/server`.
 *
 * Example:
 * ```ts
 * import { createBunRelayHandler } from "@furlanetto/hypestream/server";
 *
 * const relay = createBunRelayHandler();
 * Bun.serve({
 *   port: 3001,
 *   fetch(req, server) {
 *     if (new URL(req.url).pathname === "/ws") return relay.upgrade(req, server);
 *     return new Response("ok");
 *   },
 *   websocket: relay.websocket,
 * });
 * ```
 */

import { MAX_RELAY_PACKET, ScreenRelay, type RelaySocket } from "@/relay";

export interface RelayClientIdentity {
  room: string;
  name: string;
}

export interface BunRelayOptions {
  /** Optional existing ScreenRelay instance (created automatically if omitted). */
  relay?: ScreenRelay;
  /**
   * Optional request authorization hook called before upgrading a WebSocket.
   * Return `{ room, name }` to allow the connection, or `null` / a `Response` to reject it.
   */
  authorize?: (req: Request) => Promise<RelayClientIdentity | Response | null> | RelayClientIdentity | Response | null;
  /** Maximum WebSocket frame payload size in bytes (default: 2 MB). */
  maxPayloadLength?: number;
}

/** Minimal structural shape of Bun's server `upgrade()` method so this works across Bun versions. */
export interface BunUpgradeServer {
  upgrade(req: Request, options?: { data?: unknown }): boolean;
}

/** Minimal structural shape of Bun's `ServerWebSocket` passed to websocket lifecycle callbacks. */
export interface BunServerWebSocketLike extends RelaySocket {
  data: unknown;
}

export interface BunRelayHandler {
  /** Underlying ScreenRelay instance for inspecting stats or managing connections. */
  relay: ScreenRelay;
  /** Call inside `Bun.serve({ fetch(req, server) })` for your WebSocket route. */
  upgrade(req: Request, server: BunUpgradeServer): Promise<Response | undefined>;
  /** Pass directly to `Bun.serve({ websocket: handler.websocket })`. */
  websocket: {
    maxPayloadLength: number;
    idleTimeout: number;
    sendPings: boolean;
    open(ws: BunServerWebSocketLike): void;
    message(ws: BunServerWebSocketLike, data: string | Uint8Array): void;
    close(ws: BunServerWebSocketLike): void;
  };
  /** Convenience JSON Response returning `relay.getStats()`. */
  statsResponse(): Response;
}

function defaultIdentityFromRequest(req: Request): RelayClientIdentity {
  const url = new URL(req.url);
  const room = (url.searchParams.get("room") ?? "DEFAULT").trim().slice(0, 64) || "DEFAULT";
  const name = (url.searchParams.get("name") ?? "Guest").trim().slice(0, 64) || "Guest";
  return { room, name };
}

/** Creates a zero-dependency Bun WebSocket relay handler with optional request authorization. */
export function createBunRelayHandler(options: BunRelayOptions = {}): BunRelayHandler {
  const relay = options.relay ?? new ScreenRelay();
  const maxPayloadLength = options.maxPayloadLength ?? MAX_RELAY_PACKET;

  return {
    relay,
    async upgrade(req, server) {
      let identity: RelayClientIdentity;
      if (options.authorize) {
        const result = await options.authorize(req);
        if (result instanceof Response) return result;
        if (!result) return Response.json({ error: "Unauthorized" }, { status: 401 });
        identity = result;
      } else {
        identity = defaultIdentityFromRequest(req);
      }
      if (server.upgrade(req, { data: identity })) return undefined;
      return Response.json({ error: "WebSocket upgrade required" }, { status: 426 });
    },
    websocket: {
      maxPayloadLength,
      idleTimeout: 120,
      sendPings: true,
      open(ws) {
        const meta = ws.data as RelayClientIdentity;
        relay.open(ws, meta.room, meta.name);
      },
      message(ws, data) {
        if (data instanceof Uint8Array) relay.message(ws, data);
      },
      close(ws) {
        relay.close(ws);
      },
    },
    statsResponse() {
      return Response.json(relay.getStats());
    },
  };
}
