import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { encodePacket, decodePacket, type WirePacket } from "@/protocol";
import { HypeStreamRoomClient } from "@/room-client";

/** Minimal fake `<canvas>` + 2D context tracking painted frame dimensions and drawImage calls. */
class FakeCanvas {
  width = 0;
  height = 0;
  draws: Array<{ source: unknown; w: number; h: number }> = [];

  getContext(_type: string) {
    return {
      drawImage: (source: unknown, _x: number, _y: number, w?: number, h?: number) => {
        this.draws.push({ source, w: w ?? this.width, h: h ?? this.height });
      },
    };
  }
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  binaryType = "arraybuffer";
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data: Uint8Array): void {
    this.sent.push(data.slice());
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  /** Simulate an unexpected network/proxy disconnect. */
  dropUnexpectedly(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  receive(pkt: WirePacket): void {
    const raw = encodePacket(pkt);
    const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    this.onmessage?.({ data: buf });
  }

  decodedSent(): WirePacket[] {
    return this.sent.map((b) => decodePacket(b)!).filter(Boolean);
  }
}

class FakeEncodedVideoChunk {
  type: "key" | "delta";
  timestamp: number;
  data: Uint8Array;
  constructor(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = init.data;
  }
}

class FakeVideoDecoder {
  static instances: FakeVideoDecoder[] = [];
  static silentStallNext = false;
  static errorNext = false;
  static supportedCodecs = ["vp09.00.41.08", "vp8", "avc1.42E02A"];

  static async isConfigSupported(cfg: { codec: string }) {
    return { supported: FakeVideoDecoder.supportedCodecs.includes(cfg.codec) };
  }

  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  decodeQueueSize = 0;
  resetCount = 0;
  configs: Array<{ codec: string; hardwareAcceleration?: string }> = [];
  decodedChunks: FakeEncodedVideoChunk[] = [];
  private output: (frame: { displayWidth: number; displayHeight: number; codedWidth: number; codedHeight: number; timestamp: number; close: () => void }) => void;
  private error: (err: Error) => void;
  private stalled: boolean;

  constructor(init: { output: FakeVideoDecoder["output"]; error: FakeVideoDecoder["error"] }) {
    this.output = init.output;
    this.error = init.error;
    this.stalled = FakeVideoDecoder.silentStallNext;
    FakeVideoDecoder.silentStallNext = false;
    FakeVideoDecoder.instances.push(this);
  }

  configure(cfg: { codec: string; codedWidth?: number; codedHeight?: number; hardwareAcceleration?: string }): void {
    this.state = "configured";
    this.configs.push({ codec: cfg.codec, hardwareAcceleration: cfg.hardwareAcceleration });
  }

  reset(): void {
    this.resetCount++;
    this.decodeQueueSize = 0;
    this.state = "unconfigured";
  }

  decode(chunk: FakeEncodedVideoChunk): void {
    this.decodedChunks.push(chunk);
    if (FakeVideoDecoder.errorNext) {
      FakeVideoDecoder.errorNext = false;
      this.state = "closed";
      this.error(new Error("Simulated decode error"));
      return;
    }
    if (this.stalled) return;
    this.output({
      displayWidth: 1920,
      displayHeight: 1080,
      codedWidth: 1920,
      codedHeight: 1080,
      timestamp: chunk.timestamp,
      close: () => undefined,
    });
  }

  close(): void {
    this.state = "closed";
  }
}

const origGlobals = {
  WebSocket: globalThis.WebSocket,
  VideoDecoder: (globalThis as { VideoDecoder?: unknown }).VideoDecoder,
  AudioDecoder: (globalThis as { AudioDecoder?: unknown }).AudioDecoder,
  EncodedVideoChunk: (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk,
  EncodedAudioChunk: (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk,
  AudioContext: (globalThis as { AudioContext?: unknown }).AudioContext,
  OffscreenCanvas: (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas,
};

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeVideoDecoder.instances = [];
  FakeVideoDecoder.silentStallNext = false;
  FakeVideoDecoder.errorNext = false;
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  (globalThis as { VideoDecoder: unknown }).VideoDecoder = FakeVideoDecoder;
  (globalThis as { AudioDecoder: unknown }).AudioDecoder = undefined;
  (globalThis as { EncodedVideoChunk: unknown }).EncodedVideoChunk = FakeEncodedVideoChunk;
  (globalThis as { OffscreenCanvas: unknown }).OffscreenCanvas = FakeCanvas;
});

afterEach(() => {
  (globalThis as { WebSocket: unknown }).WebSocket = origGlobals.WebSocket;
  (globalThis as { VideoDecoder: unknown }).VideoDecoder = origGlobals.VideoDecoder;
  (globalThis as { AudioDecoder: unknown }).AudioDecoder = origGlobals.AudioDecoder;
  (globalThis as { EncodedVideoChunk: unknown }).EncodedVideoChunk = origGlobals.EncodedVideoChunk;
  (globalThis as { EncodedAudioChunk: unknown }).EncodedAudioChunk = origGlobals.EncodedAudioChunk;
  (globalThis as { AudioContext: unknown }).AudioContext = origGlobals.AudioContext;
  (globalThis as { OffscreenCanvas: unknown }).OffscreenCanvas = origGlobals.OffscreenCanvas;
});

describe("HypeStreamRoomClient reliability & multi-screen recovery", () => {
  test("auto-reconnects after unexpected WebSocket drop and re-subscribes all watched streams", async () => {
    const connEvents: boolean[] = [];
    const client = new HypeStreamRoomClient({
      wsUrl: "ws://localhost:3001/api/screen/ws?room=TEST&name=Alice",
      name: "Alice",
      reconnectBaseMs: 25,
      onConnectionChange: (connected) => connEvents.push(connected),
    });

    await client.connect();
    const canvas1 = new FakeCanvas();
    const canvas2 = new FakeCanvas();
    client.watch(10, canvas1 as unknown as HTMLCanvasElement, { audio: true });
    client.watch(20, canvas2 as unknown as HTMLCanvasElement, { audio: false });

    expect(FakeWebSocket.instances.length).toBe(1);
    expect(connEvents).toEqual([true]);

    // Simulate Dokploy/Discord proxy dropping the WebSocket unexpectedly
    FakeWebSocket.instances[0]!.dropUnexpectedly();
    expect(connEvents).toEqual([true, false]);

    // Wait for automatic reconnect
    await new Promise((r) => setTimeout(r, 80));

    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);
    expect(connEvents).toEqual([true, false, true]);

    const ws2 = FakeWebSocket.instances[1]!;
    const sent = ws2.decodedSent();
    expect(sent.some((p) => p.t === "hello")).toBe(true);
    expect(sent.some((p) => p.t === "watch" && p.streamId === 10 && p.watch === true)).toBe(true);
    expect(sent.some((p) => p.t === "watch" && p.streamId === 20 && p.watch === true)).toBe(true);

    client.stop();
  });

  test("detachCanvas ignores stale canvas unmount and preserves last decoded frame across static-screen layout swaps", async () => {
    const client = new HypeStreamRoomClient({
      wsUrl: "ws://localhost:3001/api/screen/ws?room=MULTI&name=Bob",
      name: "Bob",
    });
    await client.connect();
    const ws = FakeWebSocket.instances[0]!;

    // Subscribe BEFORE React mounts <RelayCanvas> (exact RelayRoomView.startWatchingScreen flow)
    client.watch(1, null, { audio: true });
    ws.receive({
      t: "config",
      config: {
        streamId: 1,
        kind: "screen",
        codec: "vp09.00.41.08",
        width: 1920,
        height: 1080,
        fps: 60,
        scalabilityMode: "L1T2",
        mode: "motion",
        owner: "Alice",
        audio: null,
      },
    });
    // First keyframe arrives while canvas is still null (then screen goes static -> 0 further frames!)
    ws.receive({
      t: "video",
      streamId: 1,
      seq: 1,
      timestampMs: 1000,
      width: 1920,
      height: 1080,
      quality: 95,
      key: true,
      temporalLayer: 0,
      refinement: false,
      sceneCut: true,
      data: new Uint8Array([1, 2, 3]),
    });

    // React mounts pinned canvas AFTER the keyframe decoded -> must immediately paint cached frame (not stay black!)
    const pinnedCanvas = new FakeCanvas();
    client.attachCanvas(1, pinnedCanvas as unknown as HTMLCanvasElement);
    expect(pinnedCanvas.width).toBe(1920);
    expect(pinnedCanvas.height).toBe(1080);
    expect(pinnedCanvas.draws.length).toBe(1);

    // Move stream 1 from pinned stage to bottom strip:
    // Case 1: Normal React order (old unmounts -> detach, then new mounts -> attach)
    client.detachCanvas(1, pinnedCanvas as unknown as HTMLCanvasElement);
    const stripCanvas = new FakeCanvas();
    client.attachCanvas(1, stripCanvas as unknown as HTMLCanvasElement);
    expect(stripCanvas.width).toBe(1920);
    expect(stripCanvas.height).toBe(1080);
    expect(stripCanvas.draws.length).toBe(1);

    // Case 2: Stale unmount race (old pinnedCanvas cleanup fires AFTER stripCanvas attached)
    client.detachCanvas(1, pinnedCanvas as unknown as HTMLCanvasElement);
    // Next video frame MUST still draw onto stripCanvas (never wiped to null!)
    ws.receive({
      t: "video",
      streamId: 1,
      seq: 2,
      timestampMs: 1016,
      width: 1920,
      height: 1080,
      quality: 95,
      key: false,
      temporalLayer: 0,
      refinement: false,
      sceneCut: false,
      data: new Uint8Array([4, 5, 6]),
    });
    expect(stripCanvas.draws.length).toBe(2);

    client.stop();
  });

  test("recovers from silent hardware decoder stall by recreating a fresh software VideoDecoder after 1 keyframe", async () => {
    const client = new HypeStreamRoomClient({
      wsUrl: "ws://localhost:3001/api/screen/ws?room=STALL&name=LinuxUser",
      name: "LinuxUser",
    });
    await client.connect();
    const ws = FakeWebSocket.instances[0]!;

    FakeVideoDecoder.silentStallNext = true;
    const canvas = new FakeCanvas();
    client.watch(5, canvas as unknown as HTMLCanvasElement);
    ws.receive({
      t: "config",
      config: {
        streamId: 5,
        kind: "screen",
        codec: "avc1.42E02A",
        width: 1920,
        height: 1080,
        fps: 60,
        scalabilityMode: "L1T2",
        mode: "motion",
        owner: "WinHost",
        audio: null,
      },
    });

    // Feed 1 keyframe + 15 deltas while the hardware decoder silently outputs 0 frames
    for (let i = 0; i < 16; i++) {
      ws.receive({
        t: "video",
        streamId: 5,
        seq: i,
        timestampMs: 1000 + i * 16,
        width: 1920,
        height: 1080,
        quality: 90,
        key: i === 0,
        temporalLayer: 0,
        refinement: false,
        sceneCut: i === 0,
        data: new Uint8Array([i]),
      });
    }

    expect(canvas.draws.length).toBe(0);
    expect(FakeVideoDecoder.instances.length).toBe(1);

    // Wait for one 500ms telemetry tick to trigger silent-stall recovery
    await new Promise((r) => setTimeout(r, 600));

    // Must have recreated a brand-new VideoDecoder instance configured with prefer-software AND requested a keyframe!
    expect(FakeVideoDecoder.instances.length).toBe(2);
    expect(FakeVideoDecoder.instances[1]!.configs[0]?.hardwareAcceleration).toBe("prefer-software");
    expect(ws.decodedSent().some((p) => p.t === "key_req" && p.streamId === 5)).toBe(true);

    // Delivering the fresh keyframe immediately paints onto canvas!
    ws.receive({
      t: "video",
      streamId: 5,
      seq: 16,
      timestampMs: 1600,
      width: 1920,
      height: 1080,
      quality: 90,
      key: true,
      temporalLayer: 0,
      refinement: false,
      sceneCut: false,
      data: new Uint8Array([99]),
    });
    expect(canvas.draws.length).toBe(1);

    client.stop();
  });

  test("transient mid-stream decode errors do not globally blacklist VP9 for other streams", async () => {
    const client = new HypeStreamRoomClient({
      wsUrl: "ws://localhost:3001/api/screen/ws?room=MULTI2&name=Bob",
      name: "Bob",
    });
    await client.connect();
    const ws = FakeWebSocket.instances[0]!;

    const c1 = new FakeCanvas();
    const c2 = new FakeCanvas();
    client.watch(1, c1 as unknown as HTMLCanvasElement);
    client.watch(2, c2 as unknown as HTMLCanvasElement);

    for (const sid of [1, 2]) {
      ws.receive({
        t: "config",
        config: {
          streamId: sid,
          kind: "screen",
          codec: "vp09.00.41.08",
          width: 1920,
          height: 1080,
          fps: 60,
          scalabilityMode: "L1T2",
          mode: "motion",
          owner: `User${sid}`,
          audio: null,
        },
      });
      // Both streams successfully decode initial keyframe
      ws.receive({
        t: "video",
        streamId: sid,
        seq: 1,
        timestampMs: 1000,
        width: 1920,
        height: 1080,
        quality: 95,
        key: true,
        temporalLayer: 0,
        refinement: false,
        sceneCut: true,
        data: new Uint8Array([sid]),
      });
    }
    expect(c1.draws.length).toBe(1);
    expect(c2.draws.length).toBe(1);

    // Simulate 2 transient corrupt packets on stream 1 (after it already decoded fine!)
    for (let k = 0; k < 2; k++) {
      FakeVideoDecoder.errorNext = true;
      ws.receive({
        t: "video",
        streamId: 1,
        seq: 2 + k,
        timestampMs: 1016 + k * 16,
        width: 1920,
        height: 1080,
        quality: 95,
        key: true,
        temporalLayer: 0,
        refinement: false,
        sceneCut: false,
        data: new Uint8Array([k]),
      });
    }

    // Stream 1 must NOT have blacklisted VP9 globally and must still recover on the next keyframe!
    ws.receive({
      t: "video",
      streamId: 1,
      seq: 10,
      timestampMs: 1200,
      width: 1920,
      height: 1080,
      quality: 95,
      key: true,
      temporalLayer: 0,
      refinement: false,
      sceneCut: false,
      data: new Uint8Array([7]),
    });
    expect(c1.draws.length).toBe(2);

    // Stream 2 keeps decoding completely undisturbed!
    ws.receive({
      t: "video",
      streamId: 2,
      seq: 2,
      timestampMs: 1200,
      width: 1920,
      height: 1080,
      quality: 95,
      key: false,
      temporalLayer: 0,
      refinement: false,
      sceneCut: false,
      data: new Uint8Array([8]),
    });
    expect(c2.draws.length).toBe(2);

    client.stop();
  });

  test("unlockAudio shares an unlocked AudioContext and schedules decoded Opus packets without AudioWorklet", async () => {
    const startedBuffers: number[] = [];
    let audioCtxCount = 0;

    class FakeAudioContext {
      state: "suspended" | "running" | "closed" = "suspended";
      currentTime = 1.0;
      destination = {};
      constructor() {
        audioCtxCount++;
      }
      async resume() {
        this.state = "running";
      }
      async close() {
        this.state = "closed";
      }
      createGain() {
        return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
      }
      createBuffer(ch: number, frames: number, rate: number) {
        const channels = Array.from({ length: ch }, () => new Float32Array(frames));
        return {
          duration: frames / rate,
          getChannelData: (i: number) => channels[i]!,
        };
      }
      createBufferSource() {
        return {
          buffer: null as unknown,
          connect: () => {},
          start: (when: number) => startedBuffers.push(when),
        };
      }
    }

    class FakeAudioDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      state: "unconfigured" | "configured" | "closed" = "unconfigured";
      private output: (data: {
        numberOfFrames: number;
        numberOfChannels: number;
        sampleRate: number;
        copyTo: (dest: Float32Array) => void;
        close: () => void;
      }) => void;
      constructor(init: { output: FakeAudioDecoder["output"] }) {
        this.output = init.output;
      }
      configure() {
        this.state = "configured";
      }
      decode() {
        this.output({
          numberOfFrames: 960,
          numberOfChannels: 2,
          sampleRate: 48000,
          copyTo: (dest) => dest.fill(0.25),
          close: () => {},
        });
      }
      close() {
        this.state = "closed";
      }
    }

    (globalThis as { AudioContext: unknown }).AudioContext = FakeAudioContext;
    (globalThis as { AudioDecoder: unknown }).AudioDecoder = FakeAudioDecoder;
    (globalThis as { EncodedAudioChunk: unknown }).EncodedAudioChunk = class {
      constructor(public init: unknown) {}
    };

    const client = new HypeStreamRoomClient({
      wsUrl: "ws://localhost:3001/api/screen/ws?room=AUDIO&name=Viewer",
      name: "Viewer",
    });
    await client.connect();
    const ws = FakeWebSocket.instances[0]!;

    // User clicks "Ver transmissão" -> unlockAudio() runs BEFORE config arrives!
    expect(await client.unlockAudio()).toBe(true);
    expect(client.isAudioSuspended()).toBe(false);
    client.watch(9, new FakeCanvas() as unknown as HTMLCanvasElement, { audio: true, volume: 1.5 });

    ws.receive({
      t: "config",
      config: {
        streamId: 9,
        kind: "screen",
        codec: "vp09.00.41.08",
        width: 1920,
        height: 1080,
        fps: 60,
        scalabilityMode: "L1T2",
        mode: "motion",
        owner: "Host",
        audio: { codec: "opus", sampleRate: 48000, numberOfChannels: 2 },
      },
    });
    // Wait a microtask for async createOpusSpeaker() to resolve
    await new Promise((r) => setTimeout(r, 10));

    ws.receive({
      t: "audio",
      streamId: 9,
      seq: 1,
      timestampMs: 1000,
      data: new Uint8Array([10, 20, 30]),
    });

    // Must reuse the ONE shared unlocked AudioContext (no second suspended context) and schedule audio immediately!
    expect(audioCtxCount).toBe(1);
    expect(startedBuffers.length).toBe(1);

    client.stop();
  });

  test("discards stale burst packets and resets decoder to snap straight to live edge instead of playing old frames", async () => {
    const client = new HypeStreamRoomClient({
      wsUrl: "ws://localhost:3001/api/screen/ws?room=LIVE&name=Viewer",
      name: "Viewer",
    });
    await client.connect();
    const ws = FakeWebSocket.instances[0]!;

    const canvas = new FakeCanvas();
    client.watch(3, canvas as unknown as HTMLCanvasElement);
    ws.receive({
      t: "config",
      config: {
        streamId: 3,
        kind: "screen",
        codec: "vp09.00.41.08",
        width: 1920,
        height: 1080,
        fps: 60,
        scalabilityMode: "L1T2",
        mode: "motion",
        owner: "Host",
        audio: null,
      },
    });

    const baseStamp = Date.now() >>> 0;
    // Live keyframe establishes clock baseline
    ws.receive({
      t: "video",
      streamId: 3,
      seq: 1,
      timestampMs: baseStamp,
      width: 1920,
      height: 1080,
      quality: 95,
      key: true,
      temporalLayer: 0,
      refinement: false,
      sceneCut: true,
      data: new Uint8Array([1]),
    });
    expect(canvas.draws.length).toBe(1);

    const dec = FakeVideoDecoder.instances[0]!;
    // Simulate a brief stall: enhancement frame arrives while decodeQueueSize >= 2 -> must be dropped immediately!
    dec.decodeQueueSize = 2;
    const chunksBefore = dec.decodedChunks.length;
    ws.receive({
      t: "video",
      streamId: 3,
      seq: 2,
      timestampMs: (baseStamp + 16) >>> 0,
      width: 1920,
      height: 1080,
      quality: 95,
      key: false,
      temporalLayer: 1,
      refinement: false,
      sceneCut: false,
      data: new Uint8Array([2]),
    });
    expect(dec.decodedChunks.length).toBe(chunksBefore);

    // Severe burst arrives (decodeQueueSize >= 6): decoder MUST reset, request fresh IDR keyframe,
    // and discard all remaining old delta frames instead of playing them in slow-motion desync!
    ws.sent = [];
    dec.decodeQueueSize = 7;
    for (let i = 0; i < 10; i++) {
      ws.receive({
        t: "video",
        streamId: 3,
        seq: 10 + i,
        timestampMs: (baseStamp - 900 + i * 16) >>> 0,
        width: 1920,
        height: 1080,
        quality: 95,
        key: false,
        temporalLayer: 0,
        refinement: false,
        sceneCut: false,
        data: new Uint8Array([10 + i]),
      });
    }
    expect(dec.resetCount).toBeGreaterThanOrEqual(1);
    expect(ws.decodedSent().some((p) => p.t === "key_req" && p.streamId === 3)).toBe(true);
    // Old deltas after the reset MUST NOT have been fed to decode()!
    expect(dec.decodedChunks.length).toBe(chunksBefore);

    // Fresh live keyframe arrives -> immediately snaps back to live and paints!
    ws.receive({
      t: "video",
      streamId: 3,
      seq: 50,
      timestampMs: Date.now() >>> 0,
      width: 1920,
      height: 1080,
      quality: 95,
      key: true,
      temporalLayer: 0,
      refinement: false,
      sceneCut: false,
      data: new Uint8Array([99]),
    });
    expect(canvas.draws.length).toBe(2);

    client.stop();
  });
});
