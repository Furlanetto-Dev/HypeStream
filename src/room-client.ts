/**
 * HypeStream Multi-Stream Room Client (`src/room-client.ts`).
 *
 * Connects once over a single WebSocket to a HypeStream relay and decodes multiple simultaneous
 * streams (e.g. one 1080p60 screen share + multiple 720p30 webcams) onto independent `<canvas>`
 * targets. Supports zero-interruption canvas hot-swapping (`attachCanvas`) when tiles move
 * between a room grid and a pinned stage / webcam strip.
 */

import { createOpusSpeaker, type OpusSpeaker } from "@/audio";
import { probeAudioDecoderCodecs, probeDecoderCodecs } from "@/codecs";
import {
  decodePacket,
  encodePacket,
  nowStampMs,
  signedStampDeltaMs,
  STATE_NAMES,
  type RoomParticipant,
  type StreamConfigPayload,
  type StreamStateName,
  type StreamSummary,
} from "@/protocol";
import type { ReceiverStats } from "@/receiver";

export interface WatchStreamOptions {
  /** Enable Opus audio playback for this stream if it carries audio (default: `true`). */
  audio?: boolean;
  /** Initial volume (0..2, default: `1`). */
  volume?: number;
}

export interface RoomClientOptions {
  /** WebSocket relay URL (e.g. `wss://host/api/screen/ws?room=ABC&name=Bob`). */
  wsUrl: string;
  /** Display name announced to the room. */
  name?: string;
  /** Optional avatar URL announced to other participants in `room_state`. */
  avatar?: string;
  /** Fired whenever the room's streams, viewer count, or participants change. */
  onRoomState?: (streams: StreamSummary[], viewers: number, participants: RoomParticipant[]) => void;
  /** Fired once per second per watched stream with live FPS, resolution, bitrate, lag, and codec stats. */
  onStats?: (streamId: number, stats: ReceiverStats) => void;
  /** Fired on connection or unrecoverable decode errors. */
  onError?: (err: Error) => void;
}

interface StreamSub {
  streamId: number;
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
  enableAudio: boolean;
  volume: number;
  decoder: VideoDecoder | null;
  speaker: OpusSpeaker | null;
  config: StreamConfigPayload | null;
  codecErrors: number;
  preferSoftware: boolean;
  needKey: boolean;
  lastSeq: number;
  lastKeyReqMs: number;
  videoPacketsSinceOutput: number;
  keyFramesFedSinceOutput: number;
  winDecoded: number;
  winBytes: number;
  totalBytes: number;
  droppedFrames: number;
  refinementFrames: number;
  lastLagMs: number;
  minClockOffsetMs: number | null;
  lastOffsetRelaxMs: number;
  sustainedHighLagTicks: number;
  lastQuality: number;
  lastState: StreamStateName;
  lastDims: { width: number; height: number };
  lastStats: ReceiverStats | null;
}

export class HypeStreamRoomClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private supportedCodecs: string[] = [];
  private audioCodecs: string[] = [];
  private failedCodecs = new Set<string>();
  private subs = new Map<number, StreamSub>();

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private opts: RoomClientOptions) {}

  async connect(): Promise<void> {
    const [codecs, audio] = await Promise.all([probeDecoderCodecs(), probeAudioDecoderCodecs()]);
    if (this.stopped) return;
    this.supportedCodecs = codecs;
    this.audioCodecs = audio;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.opts.wsUrl);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      ws.onopen = () => {
        this.sendHello();
        // Subscribe to any streams queued before open completed.
        for (const sid of this.subs.keys()) {
          ws.send(encodePacket({ t: "watch", streamId: sid, watch: true }));
        }
        resolve();
      };
      ws.onerror = () => reject(new Error("Failed to connect to the HypeStream WebSocket relay."));
      ws.onmessage = (e: MessageEvent) => {
        if (e.data instanceof ArrayBuffer) this.onPacket(new Uint8Array(e.data));
      };
      ws.onclose = () => {
        if (!this.stopped) {
          for (const sub of this.subs.values()) this.closeSubDecoders(sub);
        }
      };
    });

    this.statsTimer = setInterval(() => this.emitAllStats(), 1000);
    this.telemetryTimer = setInterval(() => this.sendAllTelemetry(), 500);
  }

  /** Subscribe to a stream (screen or camera) and draw its decoded frames onto `canvas`. */
  watch(streamId: number, canvas: HTMLCanvasElement | null, options?: WatchStreamOptions): void {
    const existing = this.subs.get(streamId);
    if (existing) {
      if (canvas) this.attachCanvas(streamId, canvas);
      if (options?.volume !== undefined) this.setVolume(streamId, options.volume);
      return;
    }

    const sub: StreamSub = {
      streamId,
      canvas,
      // Avoid `desynchronized: true`: renders black 2D canvas on Linux Wayland/Electron compositors.
      ctx: canvas ? canvas.getContext("2d", { alpha: false }) : null,
      enableAudio: options?.audio ?? true,
      volume: options?.volume ?? 1,
      decoder: null,
      speaker: null,
      config: null,
      codecErrors: 0,
      preferSoftware: false,
      needKey: true,
      lastSeq: -1,
      lastKeyReqMs: 0,
      videoPacketsSinceOutput: 0,
      keyFramesFedSinceOutput: 0,
      winDecoded: 0,
      winBytes: 0,
      totalBytes: 0,
      droppedFrames: 0,
      refinementFrames: 0,
      lastLagMs: 0,
      minClockOffsetMs: null,
      lastOffsetRelaxMs: 0,
      sustainedHighLagTicks: 0,
      lastQuality: 100,
      lastState: "high_motion",
      lastDims: { width: 0, height: 0 },
      lastStats: null,
    };

    this.subs.set(streamId, sub);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(encodePacket({ t: "watch", streamId, watch: true }));
    }
  }

  /** Hot-swap the `<canvas>` target for an already-watched stream (e.g. moving grid <-> pinned strip). */
  attachCanvas(streamId: number, canvas: HTMLCanvasElement | null): void {
    const sub = this.subs.get(streamId);
    if (!sub || sub.canvas === canvas) return;
    const prevCanvas = sub.canvas;
    sub.canvas = canvas;
    sub.ctx = canvas ? canvas.getContext("2d", { alpha: false }) : null;
    // Copy the last rendered frame immediately so layout transitions (pin/unpin) never flash black!
    if (canvas && sub.ctx && prevCanvas && prevCanvas.width > 0 && prevCanvas.height > 0) {
      if (canvas.width !== prevCanvas.width || canvas.height !== prevCanvas.height) {
        canvas.width = prevCanvas.width;
        canvas.height = prevCanvas.height;
      }
      try {
        sub.ctx.drawImage(prevCanvas, 0, 0);
      } catch {
        // Ignore if previous canvas is detached
      }
    }
  }

  /** Unsubscribe from a single stream without disturbing other active streams. */
  unwatch(streamId: number): void {
    const sub = this.subs.get(streamId);
    if (!sub) return;
    this.subs.delete(streamId);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(encodePacket({ t: "watch", streamId, watch: false }));
    }
    this.closeSubDecoders(sub);
  }

  isWatching(streamId: number): boolean {
    return this.subs.has(streamId);
  }

  getStats(streamId: number): ReceiverStats | null {
    return this.subs.get(streamId)?.lastStats ?? null;
  }

  setVolume(streamId: number, volume: number): void {
    const sub = this.subs.get(streamId);
    if (!sub) return;
    sub.volume = volume;
    sub.speaker?.setVolume(volume);
  }

  async resumeAudio(streamId?: number): Promise<void> {
    if (streamId !== undefined) {
      await this.subs.get(streamId)?.speaker?.resume();
      return;
    }
    await Promise.all([...this.subs.values()].map((sub) => sub.speaker?.resume()));
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    for (const sid of [...this.subs.keys()]) this.unwatch(sid);
    this.ws?.close();
  }

  private sendHello(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const codecs = this.supportedCodecs.filter((c) => !this.failedCodecs.has(c));
    this.ws.send(
      encodePacket({
        t: "hello",
        codecs,
        audio: this.audioCodecs,
        maxWidth: 1920,
        maxHeight: 1080,
        name: this.opts.name ?? "Viewer",
        ...(this.opts.avatar ? { avatar: this.opts.avatar } : {}),
      }),
    );
  }

  private onPacket(raw: Uint8Array): void {
    const pkt = decodePacket(raw);
    if (!pkt) return;

    switch (pkt.t) {
      case "room_state": {
        this.opts.onRoomState?.(pkt.streams, pkt.viewers, pkt.participants ?? []);
        break;
      }
      case "config": {
        const sub = this.subs.get(pkt.config.streamId);
        if (!sub) return;
        this.configureSubDecoders(sub, pkt.config);
        break;
      }
      case "video": {
        const sub = this.subs.get(pkt.streamId);
        if (!sub) return;
        sub.winBytes += raw.byteLength;
        sub.totalBytes += raw.byteLength;
        sub.videoPacketsSinceOutput++;
        sub.lastQuality = pkt.quality;
        if (pkt.refinement) {
          sub.refinementFrames++;
          sub.lastState = "refining";
        } else {
          sub.lastState = pkt.temporalLayer > 0 ? "high_motion" : "low_motion";
        }
        if (!sub.decoder || sub.decoder.state !== "configured") return;
        if (sub.needKey && !pkt.key) return;
        sub.lastSeq = pkt.seq;
        sub.needKey = false;
        if (pkt.key) sub.keyFramesFedSinceOutput++;
        try {
          sub.decoder.decode(
            new EncodedVideoChunk({
              type: pkt.key ? "key" : "delta",
              timestamp: pkt.timestampMs * 1000,
              data: pkt.data,
            }),
          );
        } catch {
          this.handleSubDecoderFailure(sub);
        }
        break;
      }
      case "audio": {
        const sub = this.subs.get(pkt.streamId);
        if (!sub) return;
        sub.winBytes += raw.byteLength;
        sub.totalBytes += raw.byteLength;
        sub.speaker?.decode(pkt.data, pkt.timestampMs);
        break;
      }
      case "heartbeat": {
        const sub = this.subs.get(pkt.streamId);
        if (!sub) return;
        sub.lastLagMs = this.measureQueuingLagMs(sub, pkt.timestampMs);
        sub.lastState = STATE_NAMES[pkt.state];
        break;
      }
      case "bye": {
        const sub = this.subs.get(pkt.streamId);
        if (sub) {
          this.subs.delete(pkt.streamId);
          this.closeSubDecoders(sub);
        }
        break;
      }
    }
  }

  private rejectCodecAndNegotiate(codec: string): void {
    this.failedCodecs.add(codec);
    const remaining = this.supportedCodecs.filter((c) => !this.failedCodecs.has(c));
    if (remaining.length > 0) {
      this.sendHello();
    } else {
      this.opts.onError?.(new Error(`This browser could not decode the video stream (${codec}).`));
    }
  }

  private handleSubDecoderFailure(sub: StreamSub): void {
    sub.droppedFrames++;
    sub.needKey = true;
    sub.codecErrors++;
    const cfg = sub.config;
    if (!cfg) return;

    if (!sub.preferSoftware && sub.codecErrors === 1) {
      sub.preferSoftware = true;
      this.configureSubDecoders(sub, cfg);
      this.requestKey(sub);
      return;
    }

    if (sub.codecErrors >= 2) {
      this.closeSubVideoDecoder(sub);
      this.rejectCodecAndNegotiate(cfg.codec);
      return;
    }

    this.configureSubDecoders(sub, cfg);
    this.requestKey(sub);
  }

  private configureSubDecoders(sub: StreamSub, cfg: StreamConfigPayload): void {
    if (this.failedCodecs.has(cfg.codec)) {
      this.rejectCodecAndNegotiate(cfg.codec);
      return;
    }
    const codecChanged = sub.config?.codec !== cfg.codec;
    if (codecChanged) {
      sub.codecErrors = 0;
      sub.preferSoftware = false;
      sub.videoPacketsSinceOutput = 0;
      sub.keyFramesFedSinceOutput = 0;
    }
    sub.config = cfg;

    if (!sub.decoder || sub.decoder.state === "closed" || codecChanged) {
      this.closeSubVideoDecoder(sub);
      sub.decoder = new VideoDecoder({
        output: (frame) => {
          const w = frame.displayWidth || frame.codedWidth;
          const h = frame.displayHeight || frame.codedHeight;
          sub.lastDims = { width: w, height: h };
          if (sub.canvas && sub.ctx) {
            if (sub.canvas.width !== w || sub.canvas.height !== h) {
              sub.canvas.width = w;
              sub.canvas.height = h;
            }
            sub.ctx.drawImage(frame, 0, 0, w, h);
          }
          sub.lastLagMs = this.measureQueuingLagMs(sub, Math.round(frame.timestamp / 1000) >>> 0);
          sub.winDecoded++;
          sub.codecErrors = 0;
          sub.videoPacketsSinceOutput = 0;
          sub.keyFramesFedSinceOutput = 0;
          frame.close();
        },
        error: () => {
          this.handleSubDecoderFailure(sub);
        },
      });
    }

    try {
      sub.decoder.configure({
        codec: cfg.codec,
        codedWidth: cfg.width,
        codedHeight: cfg.height,
        optimizeForLatency: true,
        hardwareAcceleration: sub.preferSoftware ? "prefer-software" : "no-preference",
      });
      sub.needKey = true;
    } catch {
      this.closeSubVideoDecoder(sub);
      this.rejectCodecAndNegotiate(cfg.codec);
      return;
    }

    if (cfg.audio && sub.enableAudio && !sub.speaker) {
      void createOpusSpeaker().then((s) => {
        if (this.stopped || !this.subs.has(sub.streamId)) {
          s?.close();
        } else if (s) {
          sub.speaker = s;
          s.setVolume(sub.volume);
        }
      });
    }
  }

  private requestKey(sub: StreamSub): void {
    const now = performance.now();
    if (now - sub.lastKeyReqMs < 600) return;
    sub.lastKeyReqMs = now;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(encodePacket({ t: "key_req", streamId: sub.streamId }));
    }
  }

  private measureQueuingLagMs(sub: StreamSub, senderStampMs: number): number {
    const rawDelta = signedStampDeltaMs(nowStampMs(), senderStampMs);
    const now = performance.now();
    if (sub.minClockOffsetMs === null || rawDelta < sub.minClockOffsetMs) {
      sub.minClockOffsetMs = rawDelta;
      sub.lastOffsetRelaxMs = now;
    } else if (now - sub.lastOffsetRelaxMs >= 10_000) {
      sub.minClockOffsetMs += 1;
      sub.lastOffsetRelaxMs = now;
    }
    return Math.max(0, Math.min(5000, rawDelta - sub.minClockOffsetMs));
  }

  private sendAllTelemetry(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (const sub of this.subs.values()) {
      if (sub.videoPacketsSinceOutput >= 15) {
        if (sub.needKey) {
          this.requestKey(sub);
        } else if (sub.keyFramesFedSinceOutput >= 2 && sub.config) {
          this.handleSubDecoderFailure(sub);
        }
      }

      if (sub.lastLagMs > 220) sub.sustainedHighLagTicks++;
      else sub.sustainedHighLagTicks = 0;

      const decodeQueue = sub.decoder?.decodeQueueSize ?? 0;
      const congestionLevel: 0 | 1 | 2 | 3 =
        decodeQueue >= 8 || (sub.sustainedHighLagTicks >= 2 && sub.lastLagMs > 450)
          ? 3
          : decodeQueue >= 5 || (sub.sustainedHighLagTicks >= 2 && sub.lastLagMs > 250)
            ? 2
            : decodeQueue >= 3 || sub.lastLagMs > 160
              ? 1
              : 0;
      const kbps = Math.round((sub.winBytes * 8) / 1000);
      this.ws.send(
        encodePacket({
          t: "telemetry",
          streamId: sub.streamId,
          viewerCount: 1,
          congestionLevel,
          minViewerKbps: kbps,
          avgLagMs: Math.min(65535, sub.lastLagMs),
        }),
      );
    }
  }

  private emitAllStats(): void {
    for (const sub of this.subs.values()) {
      const isStatic = sub.lastState === "static" && sub.lastDims.width > 0;
      const stats: ReceiverStats = {
        streamId: sub.streamId,
        codec: sub.config?.codec ?? "none",
        width: sub.lastDims.width,
        height: sub.lastDims.height,
        decodedFps: sub.winDecoded,
        effectiveFps: isStatic ? (sub.config?.fps ?? 60) : sub.winDecoded,
        bitrateBps: sub.winBytes * 8,
        totalBytes: sub.totalBytes,
        lagMs: sub.lastLagMs,
        qualityScore: sub.lastQuality,
        state: sub.lastState,
        droppedFrames: sub.droppedFrames,
        refinementFrames: sub.refinementFrames,
      };
      sub.winDecoded = 0;
      sub.winBytes = 0;
      sub.lastStats = stats;
      this.opts.onStats?.(sub.streamId, stats);
    }
  }

  private closeSubVideoDecoder(sub: StreamSub): void {
    if (sub.decoder && sub.decoder.state !== "closed") sub.decoder.close();
    sub.decoder = null;
  }

  private closeSubDecoders(sub: StreamSub): void {
    this.closeSubVideoDecoder(sub);
    sub.speaker?.close();
    sub.speaker = null;
  }
}
