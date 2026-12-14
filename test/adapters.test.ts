import { describe, expect, test } from "bun:test";
import { buildRelayUrl } from "@/client";
import {
  attachNodeWebSocketRelay,
  createBunRelayHandler,
  type BunUpgradeServer,
  type NodeIncomingRequestLike,
  type NodeWebSocketLike,
  type NodeWebSocketServerLike,
} from "@/server";
import { decodePacket, encodePacket } from "@/protocol";

describe("Bun and Node server adapters", () => {
  test("createBunRelayHandler authorizes requests and upgrades with room/name metadata", async () => {
    let upgradedData: unknown = null;
    const fakeServer: BunUpgradeServer = {
      upgrade(_req, opts) {
        upgradedData = opts?.data;
        return true;
      },
    };

    const handler = createBunRelayHandler({
      authorize(req) {
        const token = new URL(req.url).searchParams.get("t");
        if (token !== "valid-secret") return null;
        return { room: "STUDIO", name: "Alice" };
      },
    });

    // Rejected when token missing/wrong
    const denied = await handler.upgrade(new Request("http://localhost/ws?room=STUDIO&t=bad"), fakeServer);
    expect(denied?.status).toBe(401);
    expect(upgradedData).toBeNull();

    // Accepted when token matches
    const ok = await handler.upgrade(new Request("http://localhost/ws?room=STUDIO&t=valid-secret"), fakeServer);
    expect(ok).toBeUndefined();
    expect(upgradedData).toEqual({ room: "STUDIO", name: "Alice" });

    // Stats endpoint returns JSON
    const stats = (await handler.statsResponse().json()) as { rooms: number; clients: number };
    expect(stats.rooms).toBe(0);
    expect(stats.clients).toBe(0);
  });

  test("attachNodeWebSocketRelay bridges Node ws events and honors authorize()", async () => {
    const connectionListeners: Array<(ws: NodeWebSocketLike, req: NodeIncomingRequestLike) => void> = [];
    const fakeWss: NodeWebSocketServerLike = {
      on(_event, listener) {
        connectionListeners.push(listener);
      },
    };

    const { relay } = attachNodeWebSocketRelay(fakeWss, {
      authorize(req) {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.searchParams.get("t") !== "ok") return null;
        return { room: "NODE1", name: "Bob" };
      },
    });

    // Unauthorized socket gets closed with 4401
    let closedCode: number | undefined;
    const badWs: NodeWebSocketLike = {
      bufferedAmount: 0,
      send() {},
      close(code) {
        closedCode = code;
      },
      on() {},
    };
    connectionListeners[0]!(badWs, { url: "/ws?t=nope" });
    await Bun.sleep(10);
    expect(closedCode).toBe(4401);

    // Authorized socket receives initial room_state and can publish config
    const sent: Uint8Array[] = [];
    let msgHandler: ((data: Uint8Array, isBinary?: boolean) => void) | null = null;
    let closeHandler: (() => void) | null = null;
    const goodWs: NodeWebSocketLike = {
      bufferedAmount: 0,
      send(data) {
        sent.push(data.slice());
      },
      close() {},
      on(event, listener) {
        if (event === "message") msgHandler = listener as (data: Uint8Array, isBinary?: boolean) => void;
        if (event === "close") closeHandler = listener as () => void;
      },
    };
    connectionListeners[0]!(goodWs, { url: "/ws?t=ok" });
    await Bun.sleep(10);

    expect(relay.getStats().clients).toBe(1);
    expect(sent.length).toBeGreaterThan(0);
    expect(decodePacket(sent[0]!)?.t).toBe("room_state");

    msgHandler!(
      encodePacket({
        t: "config",
        config: {
          streamId: 1,
          codec: "vp09.00.41.08",
          width: 1920,
          height: 1080,
          fps: 60,
          scalabilityMode: "L1T2",
          mode: "motion",
          owner: "Bob",
          audio: null,
        },
      }),
      true,
    );
    expect(relay.getStats().streams).toBe(1);

    closeHandler!();
    expect(relay.getStats().clients).toBe(0);
  });

  test("buildRelayUrl formats ws:// and wss:// URLs cleanly", () => {
    expect(buildRelayUrl("https://meet.example.com/api/screen/ws", { room: "ABC", name: "Ana", token: "jwt123" })).toBe(
      "wss://meet.example.com/api/screen/ws?room=ABC&name=Ana&t=jwt123",
    );
    expect(buildRelayUrl("http://localhost:3001/ws", { room: "DEMO" })).toBe("ws://localhost:3001/ws?room=DEMO");
  });
});
