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
  /** Fired when the WebSocket relay connects, disconnects, or automatically reconnects. */
  onConnectionChange?: (connected: boolean) => void;
  /** Fired on connection or unrecoverable decode errors. */
  onError?: (err: Error) => void;
  /** Automatically reconnect and re-subscribe all watched streams after unexpected socket drops (default: `true`). */
  reconnect?: boolean;
  /** Base reconnect delay in ms for exponential backoff (default: `600`). */
  reconnectBaseMs?: number;
}

type BackingCanvas = OffscreenCanvas | HTMLCanvasElement;

interface StreamSub {
  streamId: number;
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
  /** Lazy snapshot canvas used ONLY when `canvas` is temporarily null (initial watch or layout hot-swap). */
  lastFrameCanvas: BackingCanvas | null;
  lastFrameCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  enableAudio: boolean;
  volume: number;
  decoder: VideoDecoder | null;
  speaker: OpusSpeaker | null;
  config: StreamConfigPayload | null;
  codecErrors: number;
  hasDecodedWithCodec: boolean;
  preferSoftware: boolean;
  needKey: boolean;
  lastSeq: number;
  lastKeyReqMs: number;
  lastProgressMs: number;
  videoPacketsSinceOutput: number;
  keyFramesFedSinceOutput: number;
  winDecoded: number;
  winBytes: number;
  totalBytes: number;
  droppedFrames: number;
  refinementFrames: number;
  lastLagMs: number;
  staleDeltaStreak: number;
  minClockOffsetMs: number | null;
  lastOffsetRelaxMs: number;
  sustainedHighLagTicks: number;
  lastQuality: number;
  lastState: StreamStateName;
  lastDims: { width: number; height: number };
  lastStats: ReceiverStats | null;
}

function createBackingCanvas(w: number, h: number): BackingCanvas | null {
  if (typeof OffscreenCanvas === "function") {
    const c = new OffscreenCanvas(w, h);
    return c;
  }
  if (typeof document !== "undefined") {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

export class HypeStreamRoomClient {
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private stopped = false;
  private supportedCodecs: string[] = [];
  private audioCodecs: string[] = [];
  private failedCodecs = new Set<string>();
  private subs = new Map<number, StreamSub>();

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private hasConnectedOnce = false;
  private lastSendMs = 0;

  constructor(private opts: RoomClientOptions) {}

  async connect(): Promise<void> {
    const [codecs, audio] = await Promise.all([probeDecoderCodecs(), probeAudioDecoderCodecs()]);
    if (this.stopped) return;
    this.supportedCodecs = codecs;
    this.audioCodecs = audio;

    await this.openSocket(true);
    if (this.stopped) return;

    this.statsTimer = setInterval(() => this.emitAllStats(), 1000);
    this.telemetryTimer = setInterval(() => this.sendAllTelemetry(), 500);
    // Keep WebSocket alive through reverse proxies (Dokploy/Traefik/Discord) even when 0 streams are watched.
    this.keepaliveTimer = setInterval(() => {
      if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (performance.now() - this.lastSendMs >= 20_000) {
        this.sendHello();
      }
    }, 10_000);
  }

  private openSocket(isInitial: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.opts.wsUrl);
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      let opened = false;

      ws.onopen = () => {
        if (this.stopped || this.ws !== ws) {
          ws.close();
          return;
        }
        opened = true;
        this.hasConnectedOnce = true;
        this.reconnectAttempt = 0;
        this.opts.onConnectionChange?.(true);
        this.sendHello();
        // Subscribe (or re-subscribe after reconnect) to every watched stream.
        for (const sub of this.subs.values()) {
          sub.needKey = true;
          sub.lastSeq = -1;
          sub.videoPacketsSinceOutput = 0;
          sub.keyFramesFedSinceOutput = 0;
          sub.lastProgressMs = performance.now();
          this.sendRaw(encodePacket({ t: "watch", streamId: sub.streamId, watch: true }));
        }
        resolve();
      };
      ws.onerror = () => {
        if (isInitial && !opened) {
          reject(new Error("Failed to connect to the HypeStream WebSocket relay."));
        }
      };
      ws.onmessage = (e: MessageEvent) => {
        if (this.ws !== ws) return;
        if (e.data instanceof ArrayBuffer) this.onPacket(new Uint8Array(e.data));
      };
      ws.onclose = () => {
        if (this.ws === ws) this.ws = null;
        if (this.stopped) return;
        for (const sub of this.subs.values()) this.closeSubDecoders(sub);
        if (opened || this.hasConnectedOnce) {
          this.opts.onConnectionChange?.(false);
        }
        if (this.opts.reconnect !== false && (this.hasConnectedOnce || !isInitial)) {
          this.scheduleReconnect();
        }
      };
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const base = Math.max(20, this.opts.reconnectBaseMs ?? 600);
    const delay = Math.min(5000, Math.round(base * Math.pow(1.6, Math.min(this.reconnectAttempt, 6))));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      void this.openSocket(false).catch(() => this.scheduleReconnect());
    }, delay);
  }

  private sendRaw(bytes: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(bytes);
    this.lastSendMs = performance.now();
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
      lastFrameCanvas: null,
      lastFrameCtx: null,
      enableAudio: options?.audio ?? true,
      volume: options?.volume ?? 1,
      decoder: null,
      speaker: null,
      config: null,
      codecErrors: 0,
      hasDecodedWithCodec: false,
      preferSoftware: false,
      needKey: true,
      lastSeq: -1,
      lastKeyReqMs: 0,
      lastProgressMs: performance.now(),
      videoPacketsSinceOutput: 0,
      keyFramesFedSinceOutput: 0,
      winDecoded: 0,
      winBytes: 0,
      totalBytes: 0,
      droppedFrames: 0,
      refinementFrames: 0,
      lastLagMs: 0,
      staleDeltaStreak: 0,
      minClockOffsetMs: null,
      lastOffsetRelaxMs: 0,
      sustainedHighLagTicks: 0,
      lastQuality: 100,
      lastState: "high_motion",
      lastDims: { width: 0, height: 0 },
      lastStats: null,
    };

    this.subs.set(streamId, sub);
    this.sendRaw(encodePacket({ t: "watch", streamId, watch: true }));
  }

  /** Hot-swap the `<canvas>` target for an already-watched stream (e.g. moving grid <-> pinned strip). */
  attachCanvas(streamId: number, canvas: HTMLCanvasElement | null): void {
    const sub = this.subs.get(streamId);
    if (!sub || sub.canvas === canvas) return;
    const prevCanvas = sub.canvas;
    if (prevCanvas && prevCanvas.width > 0 && prevCanvas.height > 0) {
      this.snapshotToBacking(sub, prevCanvas, prevCanvas.width, prevCanvas.height);
    }
    sub.canvas = canvas;
    sub.ctx = canvas ? canvas.getContext("2d", { alpha: false }) : null;
    // Copy the last rendered frame immediately so layout transitions (pin/unpin) and static screens never show black!
    const source =
      prevCanvas && prevCanvas.width > 0 && prevCanvas.height > 0
        ? prevCanvas
        : sub.lastFrameCanvas && sub.lastFrameCanvas.width > 0 && sub.lastFrameCanvas.height > 0
          ? sub.lastFrameCanvas
          : null;
    if (canvas && sub.ctx && source) {
      if (canvas.width !== source.width || canvas.height !== source.height) {
        canvas.width = source.width;
        canvas.height = source.height;
      }
      try {
        sub.ctx.drawImage(source, 0, 0, source.width, source.height);
      } catch {
        // Ignore if source canvas is detached
      }
    }
  }

  /**
   * Safely detach a specific `<canvas>` on component unmount.
   * No-ops if a newer `<canvas>` has already attached for this streamId (prevents unmount/mount race blackouts)
   * and snapshots the last painted frame so remounting on a static screen paints immediately.
   */
  detachCanvas(streamId: number, canvas: HTMLCanvasElement | null): void {
    const sub = this.subs.get(streamId);
    if (!sub || !canvas || sub.canvas !== canvas) return;
    if (canvas.width > 0 && canvas.height > 0) {
      this.snapshotToBacking(sub, canvas, canvas.width, canvas.height);
    }
    sub.canvas = null;
    sub.ctx = null;
  }

  private snapshotToBacking(sub: StreamSub, source: CanvasImageSource, w: number, h: number): void {
    if (w <= 0 || h <= 0) return;
    if (!sub.lastFrameCanvas) {
      sub.lastFrameCanvas = createBackingCanvas(w, h);
      sub.lastFrameCtx = (sub.lastFrameCanvas?.getContext("2d", { alpha: false }) ??
        null) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    }
    if (!sub.lastFrameCanvas || !sub.lastFrameCtx) return;
    if (sub.lastFrameCanvas.width !== w || sub.lastFrameCanvas.height !== h) {
      sub.lastFrameCanvas.width = w;
      sub.lastFrameCanvas.height = h;
    }
    try {
      sub.lastFrameCtx.drawImage(source, 0, 0, w, h);
    } catch {
      // Ignore detached source
    }
  }

  /** Unsubscribe from a single stream without disturbing other active streams. */
  unwatch(streamId: number): void {
    const sub = this.subs.get(streamId);
    if (!sub) return;
    this.subs.delete(streamId);
    this.sendRaw(encodePacket({ t: "watch", streamId, watch: false }));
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

  /**
   * Call synchronously inside a user click gesture (e.g. clicking "Watch" or the Audio button)
   * to create and unlock the shared `AudioContext` BEFORE stream config arrives over WebSocket.
   * Returns `true` when audio playback is unlocked and running.
   */
  async unlockAudio(): Promise<boolean> {
    if (typeof AudioContext !== "function") return false;
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      try {
        this.audioCtx = new AudioContext({ sampleRate: 48000 });
      } catch {
        return false;
      }
    }
    if (this.audioCtx.state === "suspended") {
      await this.audioCtx.resume().catch(() => {});
    }
    await Promise.all([...this.subs.values()].map((sub) => sub.speaker?.resume()));
    return this.audioCtx.state === "running";
  }

  /** True when audio playback is currently suspended by browser autoplay policy and needs a user click. */
  isAudioSuspended(): boolean {
    if (this.audioCtx && this.audioCtx.state !== "running") return true;
    for (const sub of this.subs.values()) {
      if (sub.speaker?.isSuspended()) return true;
    }
    return false;
  }

  async resumeAudio(streamId?: number): Promise<void> {
    await this.unlockAudio();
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
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const sid of [...this.subs.keys()]) this.unwatch(sid);
    this.ws?.close();
    if (this.audioCtx && this.audioCtx.state !== "closed") {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }

  private sendHello(): void {
    const codecs = this.supportedCodecs.filter((c) => !this.failedCodecs.has(c));
    this.sendRaw(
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
        const ageMs = this.measureQueuingLagMs(sub, pkt.timestampMs);
        sub.lastLagMs = ageMs;
        if (!sub.decoder || sub.decoder.state !== "configured") return;
        if (sub.needKey && !pkt.key) {
          sub.droppedFrames++;
          return;
        }
        const qSize = sub.decoder.decodeQueueSize;
        if (pkt.key) {
          // If a fresh IDR keyframe arrives while older frames are still backed up in the decoder,
          // reset the decoder queue immediately so we snap straight to the newest frame!
          if (qSize >= 2 && sub.config) {
            this.resetSubDecoderOnly(sub);
            if (!sub.decoder || sub.decoder.state !== "configured") return;
          }
          sub.staleDeltaStreak = 0;
        } else {
          // Tier 1: drop non-reference temporal enhancement frames under mild queue/lag (zero ref breakage).
          if (pkt.temporalLayer > 0 && (qSize >= 2 || ageMs > 180)) {
            sub.droppedFrames++;
            return;
          }
          // Tier 2: severe queue or sustained stale TCP burst -> flush old backlog and snap to next live IDR!
          if (qSize >= 6) {
            this.resetSubToLiveEdge(sub);
            return;
          }
          if (ageMs > 450) {
            sub.staleDeltaStreak++;
            if (sub.staleDeltaStreak >= 6) {
              this.resetSubToLiveEdge(sub);
              return;
            }
          } else if (ageMs <= 300 && qSize <= 2) {
            sub.staleDeltaStreak = 0;
          }
        }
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
        const audioAgeMs = this.measureQueuingLagMs(sub, pkt.timestampMs);
        if (audioAgeMs > 300) return;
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
    sub.videoPacketsSinceOutput = 0;
    sub.keyFramesFedSinceOutput = 0;
    const cfg = sub.config;
    if (!cfg) return;

    // 1st failure: always recreate a fresh VideoDecoder with prefer-software (never reuse a stalled hardware instance).
    if (!sub.preferSoftware) {
      sub.preferSoftware = true;
      this.configureSubDecoders(sub, cfg, true);
      this.requestKey(sub);
      return;
    }

    // Only globally blacklist a codec if this browser NEVER decoded a single frame with it (genuine OS/GPU mismatch).
    // Transient mid-stream corruption after frames already decoded simply recreates the decoder and requests an IDR keyframe!
    if (sub.codecErrors >= 2 && !sub.hasDecodedWithCodec) {
      const remaining = this.supportedCodecs.filter((c) => c !== cfg.codec && !this.failedCodecs.has(c));
      if (remaining.length > 0) {
        this.closeSubVideoDecoder(sub);
        this.rejectCodecAndNegotiate(cfg.codec);
        return;
      }
    }

    this.configureSubDecoders(sub, cfg, true);
    this.requestKey(sub);
  }

  private configureSubDecoders(sub: StreamSub, cfg: StreamConfigPayload, forceRecreate = false): void {
    if (this.failedCodecs.has(cfg.codec)) {
      this.rejectCodecAndNegotiate(cfg.codec);
      return;
    }
    const codecChanged = sub.config?.codec !== cfg.codec;
    if (codecChanged) {
      sub.codecErrors = 0;
      sub.hasDecodedWithCodec = false;
      sub.preferSoftware = false;
      sub.videoPacketsSinceOutput = 0;
      sub.keyFramesFedSinceOutput = 0;
    }
    sub.config = cfg;

    if (forceRecreate || !sub.decoder || sub.decoder.state === "closed" || codecChanged) {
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
          } else {
            // Canvas not mounted yet (or mid layout swap): save frame so attachCanvas paints immediately!
            this.snapshotToBacking(sub, frame, w, h);
          }
          sub.lastLagMs = this.measureQueuingLagMs(sub, Math.round(frame.timestamp / 1000) >>> 0);
          sub.winDecoded++;
          sub.codecErrors = 0;
          sub.hasDecodedWithCodec = true;
          sub.lastProgressMs = performance.now();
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
      void createOpusSpeaker({
        sampleRate: cfg.audio.sampleRate,
        numberOfChannels: cfg.audio.numberOfChannels,
        audioContext: this.audioCtx,
      })
        .then((s) => {
          if (this.stopped || !this.subs.has(sub.streamId)) {
            s?.close();
          } else if (s) {
            sub.speaker = s;
            s.setVolume(sub.volume);
          }
        })
        .catch(() => undefined);
    }
  }

  /** Flushes queued stale frames inside the existing VideoDecoder and reconfigures it in < 1 ms. */
  private resetSubDecoderOnly(sub: StreamSub): void {
    if (!sub.decoder || sub.decoder.state === "closed" || !sub.config) return;
    try {
      sub.decoder.reset();
      sub.decoder.configure({
        codec: sub.config.codec,
        codedWidth: sub.config.width,
        codedHeight: sub.config.height,
        optimizeForLatency: true,
        hardwareAcceleration: sub.preferSoftware ? "prefer-software" : "no-preference",
      });
    } catch {
      this.configureSubDecoders(sub, sub.config, true);
    }
  }

  /** Drops the stale decode backlog, enters keyframe wait, and requests a fresh live IDR frame. */
  private resetSubToLiveEdge(sub: StreamSub): void {
    sub.droppedFrames++;
    sub.needKey = true;
    sub.staleDeltaStreak = 0;
    this.resetSubDecoderOnly(sub);
    this.requestKey(sub);
  }

  private requestKey(sub: StreamSub): void {
    const now = performance.now();
    if (sub.lastKeyReqMs > 0 && now - sub.lastKeyReqMs < 600) return;
    sub.lastKeyReqMs = now;
    this.sendRaw(encodePacket({ t: "key_req", streamId: sub.streamId }));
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
    const now = performance.now();
    for (const sub of this.subs.values()) {
      if (sub.videoPacketsSinceOutput >= 15) {
        if (sub.needKey) {
          this.requestKey(sub);
        } else if (sub.keyFramesFedSinceOutput >= 1 && sub.config) {
          // Silent hardware decoder stall: recreate software decoder immediately instead of waiting 12-25s for a 2nd IDR!
          this.handleSubDecoderFailure(sub);
        }
      } else if (sub.needKey && sub.config && now - sub.lastProgressMs >= 1500) {
        // Missed initial keyframe or relay skipping stalled without delivering any video packets yet: re-request IDR!
        this.requestKey(sub);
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
      this.sendRaw(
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
