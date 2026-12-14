/**
 * Plug-and-play Node.js `ws` (`WebSocketServer`) adapter for `@furlanetto/hypestream/server`.
 *
 * Uses structural typing so `ws` is NOT a required dependency of `@furlanetto/hypestream`.
 *
 * Example:
 * ```ts
 * import { WebSocketServer } from "ws";
 * import { attachNodeWebSocketRelay } from "@furlanetto/hypestream/server";
 *
 * const wss = new WebSocketServer({ port: 3001, path: "/ws" });
 * const { relay } = attachNodeWebSocketRelay(wss);
 * ```
 */

import type { RelayClientIdentity } from "@/adapters/bun";
import { ScreenRelay, type RelaySocket } from "@/relay";

/** Minimal structural shape matching a `ws` client WebSocket instance. */
export interface NodeWebSocketLike {
  bufferedAmount: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: Uint8Array | Buffer | ArrayBuffer | Buffer[], isBinary?: boolean) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

/** Minimal structural shape matching a Node `IncomingMessage` request. */
export interface NodeIncomingRequestLike {
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
}

/** Minimal structural shape matching a `ws` `WebSocketServer`. */
export interface NodeWebSocketServerLike {
  on(event: "connection", listener: (ws: NodeWebSocketLike, req: NodeIncomingRequestLike) => void): void;
}

export interface NodeRelayOptions {
  /** Optional existing ScreenRelay instance. */
  relay?: ScreenRelay;
  /**
   * Optional async authorization hook called on each incoming connection.
   * Return `{ room, name }` to allow, or `null` to close the socket with code `4401`.
   */
  authorize?: (req: NodeIncomingRequestLike) => Promise<RelayClientIdentity | null> | RelayClientIdentity | null;
}

function identityFromNodeReq(req: NodeIncomingRequestLike): RelayClientIdentity {
  const url = new URL(req.url ?? "/", "http://localhost");
  const room = (url.searchParams.get("room") ?? "DEFAULT").trim().slice(0, 64) || "DEFAULT";
  const name = (url.searchParams.get("name") ?? "Guest").trim().slice(0, 64) || "Guest";
  return { room, name };
}

function toUint8Array(data: Uint8Array | Buffer | ArrayBuffer | Buffer[]): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) {
    const total = data.reduce((sum, part) => sum + part.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of data) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }
  return null;
}

/** Attaches a HypeStream `ScreenRelay` to any Node.js `ws` `WebSocketServer`. */
export function attachNodeWebSocketRelay(
  wss: NodeWebSocketServerLike,
  options: NodeRelayOptions = {},
): { relay: ScreenRelay } {
  const relay = options.relay ?? new ScreenRelay();

  wss.on("connection", (rawWs, req) => {
    const adapter: RelaySocket = {
      send(data) {
        rawWs.send(data);
        return data.byteLength;
      },
      close(code, reason) {
        rawWs.close(code, reason);
      },
      getBufferedAmount() {
        return rawWs.bufferedAmount ?? 0;
      },
    };

    const start = async () => {
      const identity = options.authorize ? await options.authorize(req) : identityFromNodeReq(req);
      if (!identity) {
        rawWs.close(4401, "Unauthorized");
        return;
      }
      relay.open(adapter, identity.room, identity.name);

      rawWs.on("message", (data, isBinary) => {
        if (isBinary === false) return;
        const bytes = toUint8Array(data);
        if (bytes) relay.message(adapter, bytes);
      });
      rawWs.on("close", () => relay.close(adapter));
      rawWs.on("error", () => relay.close(adapter));
    };

    void start().catch(() => rawWs.close(1011, "Internal error"));
  });

  return { relay };
}
