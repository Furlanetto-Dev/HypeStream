# HypeStream Developer Guide

This guide walks through setting up **@furlanetto/hypestream** from scratch on a Bun or Node.js backend, connecting browser/React/Discord Activity clients, adding authentication, and tuning quality.

---

## 1. Installation

```bash
bun add @furlanetto/hypestream
# or
npm install @furlanetto/hypestream
```

No native build tools, FFmpeg, WebRTC, or extra npm dependencies are required.

---

## 2. Setting Up the Relay Server

HypeStream relays compressed binary packets over a single WebSocket path (for example `/ws` or `/api/screen/ws`). The server never decodes or re-encodes video, so CPU overhead is minimal even with dozens of viewers.

### Option A: Bun (`Bun.serve`)

```ts
import { createBunRelayHandler } from "@furlanetto/hypestream/server";

const relay = createBunRelayHandler({
  // Optional: validate a JWT or session cookie before upgrading the WebSocket
  async authorize(req) {
    const url = new URL(req.url);
    const room = url.searchParams.get("room")?.trim();
    const token = url.searchParams.get("t");
    const user = await verifyMyToken(token); // your app's auth logic
    if (!room || !user) return null; // responds 401 Unauthorized
    return { room, name: user.displayName };
  },
});

Bun.serve({
  port: 3001,
  fetch(req, server) {
    const { pathname } = new URL(req.url);
    if (pathname === "/api/screen/ws") return relay.upgrade(req, server);
    if (pathname === "/api/screen/stats") return relay.statsResponse();
    return new Response("Not found", { status: 404 });
  },
  websocket: relay.websocket,
});
```

### Option B: Node.js (`ws`)

```ts
import { WebSocketServer } from "ws";
import { attachNodeWebSocketRelay } from "@furlanetto/hypestream/server";

const wss = new WebSocketServer({ port: 3001, path: "/api/screen/ws" });

const { relay } = attachNodeWebSocketRelay(wss, {
  authorize(req) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const room = url.searchParams.get("room")?.trim();
    const name = url.searchParams.get("name")?.trim() || "Guest";
    return room ? { room, name } : null;
  },
});

setInterval(() => console.log(relay.getStats()), 10_000);
```

### Option C: Custom WebSocket Runtime (Cloudflare Durable Objects, Deno, uWebSockets)

Import `ScreenRelay` directly from `@furlanetto/hypestream/server` and wrap your platform's socket into the 3-method `RelaySocket` interface:

```ts
import { ScreenRelay, type RelaySocket } from "@furlanetto/hypestream/server";

const relay = new ScreenRelay();

// On socket open:    relay.open(socketAdapter, roomCode, displayName);
// On binary message: relay.message(socketAdapter, uint8Array);
// On socket close:   relay.close(socketAdapter);
```

---

## 3. Sharing & Watching in the Browser

### Vanilla TypeScript / JavaScript

```ts
import { buildRelayUrl, hasWebCodecs, shareScreen, watchScreen } from "@furlanetto/hypestream/client";

if (!hasWebCodecs()) {
  alert("This browser does not support WebCodecs.");
}

// Host: opens the native screen picker and starts streaming at 60 FPS
const share = await shareScreen({
  url: buildRelayUrl("/api/screen/ws", { room: "ROOM-1", name: "Alice", token: myJwt }),
  owner: "Alice",
  mode: "motion", // "motion" (up to 2.8 Mbps, 60 fps) or "detail" (up to 1.8 Mbps, crisp UI)
  audio: true,
  onStats: (s) => {
    console.log(`TX ${s.width}x${s.height} @ ${s.encodedFps} fps (${Math.round(s.bitrateBps / 1000)} kbps, ${s.state})`);
  },
});

// Switch quality preset live without reopening the picker:
share.setMode("detail");

// Stop sharing:
share.stop();
```

```ts
// Viewer: renders live 60 FPS frames to a <canvas>
const canvas = document.querySelector<HTMLCanvasElement>("#screen")!;

const viewer = await watchScreen({
  url: buildRelayUrl("/api/screen/ws", { room: "ROOM-1", name: "Bob", token: myJwt }),
  canvas,
  autoWatch: "first", // or `false` to let the user pick from `onRoomState`
  onRoomState: (streams, viewerCount) => {
    console.log("Live streams:", streams, "People in room:", viewerCount);
  },
  onStats: (s) => {
    console.log(`RX ${s.width}x${s.height} @ ${s.effectiveFps} fps (${s.lagMs} ms queue lag, ${s.codec})`);
  },
});

// Call inside any click handler to enable Opus audio playback:
await viewer.resumeAudio();
viewer.setVolume(1.0); // 0..2 (up to 200%)
```

### React Example

```tsx
import { useEffect, useRef, useState } from "react";
import { buildRelayUrl, watchScreen, type ReceiverStats } from "@furlanetto/hypestream/client";

export function ScreenViewer({ room, name, token }: { room: string; name: string; token?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stats, setStats] = useState<ReceiverStats | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cleanup: (() => void) | undefined;
    let cancelled = false;

    watchScreen({
      url: buildRelayUrl("/api/screen/ws", { room, name, token }),
      canvas,
      onStats: (s) => !cancelled && setStats(s),
    }).then((session) => {
      if (cancelled) session.stop();
      else cleanup = () => session.stop();
    });

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [room, name, token]);

  return (
    <div style={{ position: "relative", background: "#000", aspectRatio: "16/9" }}>
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
      {stats && (
        <span style={{ position: "absolute", top: 8, left: 8, color: "#fff", fontFamily: "monospace" }}>
          {stats.width}×{stats.height} · {stats.effectiveFps} fps · {Math.round(stats.bitrateBps / 1000)} kbps
        </span>
      )}
    </div>
  );
}
```

---

## 4. Using HypeStream Inside a Discord Activity

Discord Activities inject `RTCPeerConnection = null` and restrict iframe traffic to your app's URL mappings:

1. **Zero extra Discord Portal settings:** Mount the relay under your existing `/` mapping (for example `/api/screen/ws`). `buildRelayUrl("/api/screen/ws", ...)` automatically connects to `wss://<client_id>.discordsays.com/api/screen/ws`, which Discord proxies straight to your server.
2. **Viewing inside Discord:** Call `watchScreen()` directly inside your Activity iframe. HypeStream prioritizes royalty-free **VP9 / VP8** and runs live viewer↔publisher codec negotiation so Linux, Windows, and macOS Discord Desktop clients all decode cleanly.
3. **Sharing from Discord:** Because Discord's iframe blocks `getDisplayMedia()`, open a regular browser tab via `discordSdk.commands.openExternalLink({ url: "https://your-site/cast#room=..." })` that calls `shareScreen()` against the same room code.

---

## 5. How Adaptive States Work

| State | Trigger | What HypeStream Does |
| --- | --- | --- |
| `static` | 0 changed tiles in the 160×90 WASM grid | Skips encoding completely (**0 kbps** video) and emits a 1 Hz heartbeat |
| `refining` | ~180 ms after motion stops | Restores native `1080p` resolution and sharpens fine text/UI |
| `low_motion` | Small UI/cursor updates (`≤ 4%` area) | Runs content-adaptive **30 FPS VFR** at low bitrate (~400–800 kbps) |
| `high_motion` | Scrolling, 3D viewports, games, video | Runs full **60 FPS** with `L1T2` temporal layers up to `maxBitrateBps` |
| `congested` | Uplink backlog or sustained receiver queue lag | Backs off bitrate via AIMD, steps down resolution (floored at `720p`), and recovers automatically when clear |

---

## 6. Browser & Platform Support

| Platform | Publish (`shareScreen`) | Watch (`watchScreen`) | Notes |
| --- | :---: | :---: | --- |
| Chrome / Edge / Brave / Opera | ✓ | ✓ | Hardware/software VP9, VP8, H.264 + Opus |
| Discord Desktop (Windows / macOS / Linux) | Via external browser tab | ✓ | Auto-negotiates VP9/VP8 for Linux Electron |
| Firefox (130+) | ✓ | ✓ | Uses `requestVideoFrameCallback` capture path |
| Safari (16.4+) | ✓ | ✓ | Live codec negotiation falls back to H.264/VP8 if needed |

---

## 7. Troubleshooting

- **`WebCodecs VideoEncoder is not supported`:** WebCodecs requires a **secure context** (`https://` or `http://localhost`). Plain `http://192.168.x.x` LAN URLs need HTTPS.
- **No sound on viewer:** Browsers require a user gesture before playing Web Audio. Call `await viewer.resumeAudio()` inside a click handler.
- **High bitrate on 144 Hz / 240 Hz monitors:** Handled automatically by HypeStream's built-in 60 FPS capture pacer and CBR rate governor. You can lower the ceiling further via `maxBitrateBps: 2_000_000`.
- **Reverse proxies (Nginx / Traefik / Cloudflare):** Ensure WebSocket upgrade headers (`Upgrade` / `Connection`) are forwarded on your `/ws` route. HypeStream's 1 Hz static heartbeat keeps connections alive through idle timeouts.
