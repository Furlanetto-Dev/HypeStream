/**
 * `@furlanetto/hypestream`
 *
 * Zero-dependency 60 FPS screen sharing over WebSockets + WebCodecs + WebAssembly.
 * Works on the web and inside Discord Activities without WebRTC.
 *
 * For smaller browser bundles, import from subpath entrypoints:
 * - `@furlanetto/hypestream/client`   (browser/Electron/Discord publisher & receiver)
 * - `@furlanetto/hypestream/server`   (Bun/Node WebSocket relay)
 * - `@furlanetto/hypestream/protocol` (shared binary wire format)
 */

export * from "@/protocol";
export * from "@/client";
export * from "@/server";
