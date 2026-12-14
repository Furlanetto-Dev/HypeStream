# @furlanetto/hypestream

[![CI](https://github.com/Furlanetto-Dev/HypeStream/actions/workflows/ci.yml/badge.svg)](https://github.com/Furlanetto-Dev/HypeStream/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40furlanetto%2Fhypestream?color=cb3837)](https://www.npmjs.com/package/@furlanetto/hypestream)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](https://github.com/Furlanetto-Dev/HypeStream/blob/main/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/github/license/Furlanetto-Dev/HypeStream)](https://github.com/Furlanetto-Dev/HypeStream/blob/main/LICENSE)

Zero-dependency **60 FPS screen sharing over WebSockets + WebCodecs + WebAssembly**.
Built to work everywhere on the web, Electron, corporate firewalls, and **Discord Activities** where WebRTC (`RTCPeerConnection`) is blocked or unavailable.

- **Zero WebRTC, zero UDP, zero TURN/SFU servers:** Rides a single standard `ws://` / `wss://` endpoint.
- **699-byte built-in WebAssembly frame analyzer:** Runs in ~75–90 µs per frame to skip static frames (**0 kbps** when idle) and detect scene cuts.
- **Adaptive quality over time:** Content-adaptive VFR (`60 / 30 / 0 FPS`), VP9 CBR + closed-loop bitrate governor, progressive sharpness refinement, and a `720p` minimum resolution floor so text/UI stays readable.
- **Multi-viewer efficiency:** Zero-copy server fan-out, Dynacast-style zero-upload when 0 viewers watch, per-viewer `L1T2`/`L1T3` temporal layer shedding, and live cross-OS codec negotiation (`VP9` / `VP8` / `H.264`).
- **Zero runtime dependencies:** Ships clean ESM + strict TypeScript types with subpath exports (`client`, `server`, `protocol`).

## Architecture

```mermaid
flowchart LR
  Cap["Screen Capture (60 FPS Paced)"] --> Wasm["699 B WASM Analyzer (160x90)"]
  Wasm --> Ctrl["5-State Adaptive Controller"]
  Ctrl -->|Static| Skip["Zero-Byte Skip (0 kbps)"]
  Ctrl -->|Motion or Refine| Enc["WebCodecs VP9/VP8/H.264 CBR (L1T2)"]
  Enc --> Relay["WebSocket Relay (Bun / Node ws)"]
  Relay -->|Per-Viewer Layer Shedding| View["Viewer Canvas (60 FPS) + Opus Audio"]
  View -->|Calibrated Telemetry + Codec Caps| Ctrl
```

## Benchmarks (1920×1080 @ 60 FPS, Real Chromium)

Measured over localhost WebSocket against full-frame Canvas WebP (`toBlob`) and a fixed 6 Mbps WebCodecs relay:

| Workload (1080p60) | WebP-over-WS | Fixed 6M WebCodecs | **HypeStream** | Savings vs Fixed | FPS | Lag Avg / P95 |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| Code Editor (Static + Cursor) | 36,402 kbps (9 fps) | 2,508 kbps | **72 kbps** | **-97.1%** | **60 fps** | 1.5 / 1 ms |
| Scroll & Reading Pause | 35,043 kbps (10 fps) | 5,469 kbps | **1,119 kbps** | **-79.5%** | **60 fps** | 0.4 / 1 ms |
| High-Motion 60 FPS Game | 13,791 kbps (9 fps) | 6,107 kbps | **1,965 kbps** | **-67.8%** | **60 fps** | 0.4 / 1 ms |
| Realistic Discord Call | 30,754 kbps (9.5 fps) | 4,526 kbps | **1,033 kbps** | **-77.2%** | **60 fps** | 2.6 / 16 ms |
| Congested 2 Mbps Link | 13,791 kbps (9 fps) | 3,377 kbps (31 fps) | **1,845 kbps** | **-45.4%** | **60 fps** | 41.7 / 97.7 ms |

## Install

```bash
bun add @furlanetto/hypestream
# or
npm install @furlanetto/hypestream
```

## 60-Second Quick Start

### 1. Server (Bun)

```ts
import { createBunRelayHandler } from "@furlanetto/hypestream/server";

const relay = createBunRelayHandler();

Bun.serve({
  port: 3001,
  fetch(req, server) {
    const { pathname } = new URL(req.url);
    if (pathname === "/ws") return relay.upgrade(req, server);
    if (pathname === "/stats") return relay.statsResponse();
    return new Response("ok");
  },
  websocket: relay.websocket,
});
```

*(Using Node.js + `ws`? See `attachNodeWebSocketRelay` in [docs/GUIDE.md](docs/GUIDE.md).)*

### 2. Share a Screen (Host Browser)

```ts
import { buildRelayUrl, shareScreen } from "@furlanetto/hypestream/client";

const session = await shareScreen({
  url: buildRelayUrl("/ws", { room: "my-room", name: "Alice" }),
  owner: "Alice",
  mode: "motion", // "motion" (60 fps) or "detail" (crisp text)
  audio: true,
  onStats: (stats) => console.log(stats.width, stats.encodedFps, stats.bitrateBps),
});

// Later:
session.stop();
```

### 3. Watch a Screen (Viewer Browser or Discord Activity)

```ts
import { buildRelayUrl, watchScreen } from "@furlanetto/hypestream/client";

const viewer = await watchScreen({
  url: buildRelayUrl("/ws", { room: "my-room", name: "Bob" }),
  canvas: document.querySelector("canvas")!,
  onStats: (stats) => console.log(stats.width, stats.effectiveFps, stats.lagMs),
});

// Call inside a click handler to unlock Opus audio playback:
await viewer.resumeAudio();
```

## Subpath Exports

| Import Path | What's Inside |
| --- | --- |
| `@furlanetto/hypestream/client` | `shareScreen`, `watchScreen`, `buildRelayUrl`, `HypeStreamPublisher`, `HypeStreamReceiver`, `WasmFrameAnalyzer`, `AdaptiveController`, WebCodecs helpers |
| `@furlanetto/hypestream/server` | `ScreenRelay`, `createBunRelayHandler`, `attachNodeWebSocketRelay` |
| `@furlanetto/hypestream/protocol` | Binary wire protocol (`encodePacket`, `decodePacket`, zero-copy `peek*` helpers, `signedStampDeltaMs`) |
| `@furlanetto/hypestream` | Re-exports all of the above |

## Documentation & Examples

- **Full Usage Guide (Vanilla JS, React, Discord Activities, Auth, Troubleshooting):** [docs/GUIDE.md](docs/GUIDE.md)
- **Contributing Guide:** [CONTRIBUTING.md](CONTRIBUTING.md)
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)
- **Try the live 2-tab demo locally:**
  ```bash
  bun install && bun run build && bun run example
  # Open http://localhost:3001 in two browser tabs
  ```

## License

MIT © Furlanetto-Dev
