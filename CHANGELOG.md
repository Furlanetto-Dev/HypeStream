# Changelog

All notable changes to `@furlanetto/hypestream` are documented in this file.

## [0.2.4] - 2026-12-15

### Fixed

- **Zero slow-motion catch-up / desync after brief stalls (live-edge stale packet dropping):**
  - `HypeStreamRoomClient` and `HypeStreamReceiver` now drop non-reference enhancement frames (`temporalLayer > 0`) under mild decode backlog (`decodeQueueSize >= 2` or `ageMs > 180 ms`), reset the `VideoDecoder` queue immediately when a fresh keyframe arrives while backed up, and flush stale TCP bursts (`decodeQueueSize >= 6` or sustained `ageMs > 450 ms`) to snap straight to the next live IDR keyframe instead of playing old frames.
  - Dropped stale audio packets (`ageMs > 300 ms` or while waiting for IDR catch-up) so audio stays locked to live video.
  - Tightened `ScreenRelay` and `AdaptiveController` send-buffer limits (`SKIP_ALL_BYTES` 768 KB → 280 KB, `UPLINK_DROP_BYTES` 520 KB → 260 KB) and added pre-send enhancement dropping in `HypeStreamPublisher` so neither server nor publisher buffers multiple seconds of old video in TCP.
- **Isolated window/tab audio by default in `shareScreen()`:** Defaults to `windowAudio: "window"`, `systemAudio: "exclude"`, and `restrictOwnAudio: true` to prevent leaking voice apps like Discord into screen shares.

## [0.2.3] - 2026-12-15

### Fixed

- **Sudden unrecoverable black screen eliminated:**
  - Added automatic WebSocket reconnection with exponential backoff + stream re-subscription (`onConnectionChange`) to `HypeStreamRoomClient`, `HypeStreamReceiver`, and `HypeStreamPublisher`, plus periodic idle keepalives and Bun `sendPings: true` so reverse-proxy / Discord Activity disconnects recover automatically without reloading.
  - Fixed `ScreenRelay.fanoutVideo` severe-backlog `skipping` deadlock: if an earlier recovery keyframe was dropped while the socket was still congested, the relay now re-requests an IDR keyframe once the socket drains.
  - Recreated `VideoEncoder` with a bumped `codecEpoch` during live `switchCodec()` so queued chunks from the previous codec never reach viewers after `PKT_CONFIG` and crash their decoders.
  - Fixed silent hardware decoder stalls (e.g. Linux Electron H.264) by recreating a fresh `prefer-software` `VideoDecoder` after 1 stalled keyframe, and prevented transient mid-stream errors from globally blacklisting a working codec across other streams in the room.
- **Discord Activity CSP-safe Opus audio playback & capture:**
  - Replaced `blob:` `AudioWorklet` playback with sample-accurate `AudioBufferSourceNode` scheduling so screen/game audio works cleanly inside strict Discord Activity iframe CSPs.
  - Added `unlockAudio()` / `isAudioSuspended()` to `HypeStreamRoomClient` and `HypeStreamReceiver` to pre-unlock a shared `AudioContext` on user click before `PKT_CONFIG` arrives.
  - Prefer Chromium's native zero-copy `MediaStreamTrackProcessor` for 96 kbps Opus audio capture (with a zero-`blob:` Web Audio fallback).
- **Multi-screen canvas & backpressure fixes:**
  - Added `detachCanvas(streamId, canvas)` and an automatic last-frame backing snapshot in `HypeStreamRoomClient`, preventing stale unmount cleanup races and keeping static screens painted immediately across grid ↔ pinned ↔ strip transitions.
  - Scaled `ScreenRelay` per-socket buffer thresholds proportionally when a viewer watches multiple simultaneous streams over a single WebSocket.

## [0.2.2] - 2026-12-14

### Fixed

- **Heavy-game 1 FPS collapse eliminated:**
  - Removed spurious `forceKey = true` on pre-encode `action: "drop"` in `AdaptiveController` (eliminates keyframe death spirals under encoder overload).
  - Prefer dedicated hardware encoders (`prefer-hardware`: VP9 HW -> H.264 NVENC/AMF/QuickSync -> VP8 HW) before software fallbacks so heavy games don't starve CPU encoding.
  - Added O(1) busy-encoder bailout before GPU->CPU `getImageData()` readback and adaptive WASM readback striding (up to 94% fewer GPU pipeline stalls during continuous 3D gaming).
  - Added smooth adaptive capture FPS pacing (`60 -> 45 -> 30 -> 24 fps`) + automatic live fallback from heavy software VP9 to fast VP8 under sustained CPU load, plus a Web Worker timer for non-MSTP browsers to avoid background-tab throttling.

## [0.2.1] - 2026-12-14

### Fixed

- **30 FPS webcams never halve to 15 FPS:** Micro-motion VFR halving now applies only to high-FPS (`>= 45 fps`) screen shares, keeping 30 FPS webcams smooth.
- **Proportional resolution recovery:** Scaled `AdaptiveController` downscale/recovery bitrate thresholds proportionally to `maxBitrateBps` so webcams never get stuck below native resolution after a brief congestion blip.
- **Full HD 1080p camera defaults:** `shareCamera()` now defaults to `1920×1080 @ 30 fps` (`1.8 Mbps` ceiling, `450 kbps` floor).

## [0.2.0] - 2026-12-14

### Added

- **Webcam streaming (`kind: "camera"` + `shareCamera()`):** Default 720p @ 30 FPS camera profile (`900 kbps` ceiling, `220 kbps` floor) with zero WebRTC.
- **Multi-stream room client (`HypeStreamRoomClient`):** Decode one screen share + multiple simultaneous webcams over a single WebSocket, with zero-flash `attachCanvas()` hot-swapping when tiles move between grid and pinned strip layouts.
- **Room participant presence (`participants` in `room_state`):** Deduplicated participant names and optional avatars so room UIs can display everyone's avatar tiles even with cameras off.

## [0.1.1] - 2026-12-14

### Changed

- Replaced the Mermaid architecture block in `README.md` with a hosted SVG diagram (`docs/architecture.svg`) so it renders cleanly on both GitHub and npmjs.com.

## [0.1.0] - 2026-12-14

### Added

- **Zero-dependency WebSocket + WebCodecs + WebAssembly 60 FPS screen sharing engine** with subpath exports (`@furlanetto/hypestream`, `/client`, `/server`, `/protocol`).
- **699-byte embedded WASM frame analyzer** (`WasmFrameAnalyzer`) for ~75-90 µs motion, dirty-tile, text-edge, scene-cut, and PSNR analysis.
- **5-state adaptive bitrate controller** (`AdaptiveController`) with 0 kbps static skip, progressive native-1080p refinement, 30/60 FPS content-adaptive VFR, `720p` minimum resolution floor, and closed-loop bitrate governor.
- **VP9/VP8-first cross-OS codec negotiation** (`H.264` fallback) with live viewer capability intersection and runtime software-decode recovery.
- **Opus audio capture & playback** over the same WebSocket connection.
- **Dynacast zero-copy relay** (`ScreenRelay`) with 0-viewer upload pause, per-viewer `L1T2`/`L1T3` temporal layer shedding, and plug-and-play adapters for `Bun.serve()` and Node.js `ws`.
- **Developer documentation & demos:** `README.md`, `docs/GUIDE.md`, and runnable Bun, Node, and browser examples.
