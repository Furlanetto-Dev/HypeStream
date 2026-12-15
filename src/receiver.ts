/**
 * HypeStream 60 FPS Receiver (`src/stream/receiver.ts`).
 *
 * Connects to `/api/screen/ws` over WebSocket (zero WebRTC — works inside Discord Activities
 * where RTCPeerConnection is null!), subscribes to a stream, decodes WebCodecs video frames onto
 * a `<canvas>` at 60 FPS, plays Opus audio via AudioWorklet, and sends closed-loop telemetry back
 * to the relay so the publisher adapts quality and negotiates codecs automatically.
 */

import { createOpusSpeaker, type OpusSpeaker } from "@/audio";
import { probeAudioDecoderCodecs, probeDecoderCodecs } from "@/codecs";
import {
  decodePacket,
  encodePacket,
  nowStampMs,
  signedStampDeltaMs,
  STATE_NAMES,
  type StreamConfigPayload,
  type StreamStateName,
  type StreamSummary,
} from "@/protocol";

export interface ReceiverStats {
  streamId: number | null;
  codec: string;
  width: number;
  height: number;
  /** Decoded frames rendered in the last second (or 60 Hz display freshness while static). */
  decodedFps: number;
  /** Effective display FPS (includes static hold frames while publisher is in zero-byte skip). */
  effectiveFps: number;
  bitrateBps: number;
  totalBytes: number;
  lagMs: number;
  qualityScore: number;
  state: StreamStateName;
  droppedFrames: number;
  refinementFrames: number;
}

export interface ReceiverOptions {
  wsUrl: string;
  canvas: HTMLCanvasElement;
  name?: string;
  /** Auto-watch the first available stream (or a specific streamId). */
  autoWatchStreamId?: number | "first";
  onRoomState?: (streams: StreamSummary[], viewers: number) => void;
  onStats?: (stats: ReceiverStats) => void;
  onConnectionChange?: (connected: boolean) => void;
  onError?: (err: Error) => void;
  reconnect?: boolean;
  reconnectBaseMs?: number;
}

export class HypeStreamReceiver {
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private decoder: VideoDecoder | null = null;
  private speaker: OpusSpeaker | null = null;
  private ctx: CanvasRenderingContext2D;
  private stopped = false;

  private activeStreamId: number | null = null;
  private activeConfig: StreamConfigPayload | null = null;
  private supportedCodecs: string[] = [];
  private audioCodecs: string[] = [];
  private failedCodecs = new Set<string>();
  private codecErrors = 0;
  private hasDecodedWithCodec = false;
  private preferSoftware = false;

  private needKey = true;
  private lastKeyReqMs = 0;
  private lastProgressMs = 0;
  private videoPacketsSinceOutput = 0;
  private keyFramesFedSinceOutput = 0;

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private hasConnectedOnce = false;
  private lastSendMs = 0;

  private winDecoded = 0;
  private winBytes = 0;
  private totalBytes = 0;
  private droppedFrames = 0;
  private refinementFrames = 0;
  private lastLagMs = 0;
  private staleDeltaStreak = 0;
  /** Baseline (viewerClock - senderClock + minPropagation) calibrated per stream so NTP skew never triggers false congestion! */
  private minClockOffsetMs: number | null = null;
  private lastOffsetRelaxMs = 0;
  private sustainedHighLagTicks = 0;
  private lastQuality = 100;
  private lastState: StreamStateName = "high_motion";
  private lastDims = { width: 0, height: 0 };
  private volume = 1;

  constructor(private opts: ReceiverOptions) {
    // Avoid `desynchronized: true`: it renders a solid black 2D canvas on Linux Wayland/Electron compositors.
    this.ctx = opts.canvas.getContext("2d", { alpha: false })!;
  }

  async connect(): Promise<void> {
    const [codecs, audio] = await Promise.all([probeDecoderCodecs(), probeAudioDecoderCodecs()]);
    if (this.stopped) return;
    this.supportedCodecs = codecs;
    this.audioCodecs = audio;

    await this.openSocket(true);
    if (this.stopped) return;

    this.statsTimer = setInterval(() => this.emitStats(), 1000);
    this.telemetryTimer = setInterval(() => this.sendTelemetry(), 500);
    this.keepaliveTimer = setInterval(() => {
      if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (performance.now() - this.lastSendMs >= 20_000) this.sendHello();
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
        if (this.activeStreamId !== null) {
          this.needKey = true;
          this.lastProgressMs = performance.now();
          this.sendRaw(encodePacket({ t: "watch", streamId: this.activeStreamId, watch: true }));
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
        this.closeDecoders();
        if (opened || this.hasConnectedOnce) this.opts.onConnectionChange?.(false);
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

  watch(streamId: number): void {
    if (this.activeStreamId !== null && this.activeStreamId !== streamId) {
      this.unwatch();
    }
    this.activeStreamId = streamId;
    this.needKey = true;
    this.minClockOffsetMs = null;
    this.sustainedHighLagTicks = 0;
    this.lastLagMs = 0;
    this.videoPacketsSinceOutput = 0;
    this.keyFramesFedSinceOutput = 0;
    this.lastProgressMs = performance.now();
    this.sendRaw(encodePacket({ t: "watch", streamId, watch: true }));
  }

  unwatch(): void {
    if (this.activeStreamId !== null) {
      this.sendRaw(encodePacket({ t: "watch", streamId: this.activeStreamId, watch: false }));
    }
    this.activeStreamId = null;
    this.activeConfig = null;
    this.closeDecoders();
  }

  setVolume(volume: number): void {
    this.volume = volume;
    this.speaker?.setVolume(volume);
  }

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
    await this.speaker?.resume();
    return this.audioCtx.state === "running";
  }

  async resumeAudio(): Promise<void> {
    await this.unlockAudio();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.unwatch();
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
      }),
    );
  }

  private onPacket(raw: Uint8Array): void {
    const pkt = decodePacket(raw);
    if (!pkt) return;

    switch (pkt.t) {
      case "room_state": {
        this.opts.onRoomState?.(pkt.streams, pkt.viewers);
        if (this.activeStreamId === null && pkt.streams.length > 0 && this.opts.autoWatchStreamId) {
          if (this.opts.autoWatchStreamId === "first") {
            this.watch(pkt.streams[0]!.streamId);
          } else if (pkt.streams.some((s) => s.streamId === this.opts.autoWatchStreamId)) {
            this.watch(this.opts.autoWatchStreamId);
          }
        }
        break;
      }
      case "config": {
        if (this.activeStreamId !== null && pkt.config.streamId !== this.activeStreamId) return;
        this.activeStreamId = pkt.config.streamId;
        this.configureDecoders(pkt.config);
        break;
      }
      case "video": {
        if (pkt.streamId !== this.activeStreamId) return;
        this.winBytes += raw.byteLength;
        this.totalBytes += raw.byteLength;
        this.videoPacketsSinceOutput++;
        this.lastQuality = pkt.quality;
        if (pkt.refinement) {
          this.refinementFrames++;
          this.lastState = "refining";
        } else {
          this.lastState = pkt.temporalLayer > 0 ? "high_motion" : "low_motion";
        }
        const ageMs = this.measureQueuingLagMs(pkt.timestampMs);
        this.lastLagMs = ageMs;
        if (!this.decoder || this.decoder.state !== "configured") return;
        if (this.needKey && !pkt.key) {
          this.droppedFrames++;
          return;
        }
        const qSize = this.decoder.decodeQueueSize;
        if (pkt.key) {
          if (qSize >= 2 && this.activeConfig) {
            this.resetDecoderOnly();
            if (!this.decoder || this.decoder.state !== "configured") return;
          }
          this.staleDeltaStreak = 0;
        } else {
          if (pkt.temporalLayer > 0 && (qSize >= 2 || ageMs > 180)) {
            this.droppedFrames++;
            return;
          }
          if (qSize >= 6) {
            this.resetToLiveEdge();
            return;
          }
          if (ageMs > 450) {
            this.staleDeltaStreak++;
            if (this.staleDeltaStreak >= 6) {
              this.resetToLiveEdge();
              return;
            }
          } else if (ageMs <= 300 && qSize <= 2) {
            this.staleDeltaStreak = 0;
          }
        }
        this.needKey = false;
        if (pkt.key) this.keyFramesFedSinceOutput++;
        try {
          this.decoder.decode(
            new EncodedVideoChunk({
              type: pkt.key ? "key" : "delta",
              timestamp: pkt.timestampMs * 1000,
              data: pkt.data,
            }),
          );
        } catch {
          this.handleDecoderFailure();
        }
        break;
      }
      case "audio": {
        if (pkt.streamId !== this.activeStreamId) return;
        this.winBytes += raw.byteLength;
        this.totalBytes += raw.byteLength;
        const audioAgeMs = this.measureQueuingLagMs(pkt.timestampMs);
        if (audioAgeMs > 300) return;
        this.speaker?.decode(pkt.data, pkt.timestampMs);
        break;
      }
      case "heartbeat": {
        if (pkt.streamId !== this.activeStreamId) return;
        this.lastLagMs = this.measureQueuingLagMs(pkt.timestampMs);
        this.lastState = STATE_NAMES[pkt.state];
        break;
      }
      case "bye": {
        if (pkt.streamId === this.activeStreamId) {
          this.activeStreamId = null;
          this.activeConfig = null;
          this.closeDecoders();
        }
        break;
      }
    }
  }

  private rejectCodecAndNegotiate(codec: string): void {
    this.failedCodecs.add(codec);
    const remaining = this.supportedCodecs.filter((c) => !this.failedCodecs.has(c));
    if (remaining.length > 0) {
      // Re-announce remaining codecs so ScreenRelay asks the publisher to switch codecs live!
      this.sendHello();
    } else {
      this.opts.onError?.(new Error(`This browser could not decode the video stream (${codec}).`));
    }
  }

  private handleDecoderFailure(): void {
    this.droppedFrames++;
    this.needKey = true;
    this.codecErrors++;
    this.videoPacketsSinceOutput = 0;
    this.keyFramesFedSinceOutput = 0;
    const cfg = this.activeConfig;
    if (!cfg) return;

    // 1st failure: recreate a fresh software VideoDecoder (fixes sandboxed Linux VA-API crashes & silent stalls).
    if (!this.preferSoftware) {
      this.preferSoftware = true;
      this.configureDecoders(cfg, true);
      this.requestKey();
      return;
    }

    // Only blacklist a codec if this browser never decoded a single frame with it.
    if (this.codecErrors >= 2 && !this.hasDecodedWithCodec) {
      const remaining = this.supportedCodecs.filter((c) => c !== cfg.codec && !this.failedCodecs.has(c));
      if (remaining.length > 0) {
        this.closeVideoDecoder();
        this.rejectCodecAndNegotiate(cfg.codec);
        return;
      }
    }

    this.configureDecoders(cfg, true);
    this.requestKey();
  }

  private configureDecoders(cfg: StreamConfigPayload, forceRecreate = false): void {
    if (this.failedCodecs.has(cfg.codec)) {
      this.rejectCodecAndNegotiate(cfg.codec);
      return;
    }
    const codecChanged = this.activeConfig?.codec !== cfg.codec;
    if (codecChanged) {
      this.codecErrors = 0;
      this.hasDecodedWithCodec = false;
      this.preferSoftware = false;
      this.videoPacketsSinceOutput = 0;
      this.keyFramesFedSinceOutput = 0;
    }
    this.activeConfig = cfg;

    if (forceRecreate || !this.decoder || this.decoder.state === "closed" || codecChanged) {
      this.closeVideoDecoder();
      this.decoder = new VideoDecoder({
        output: (frame) => {
          const w = frame.displayWidth || frame.codedWidth;
          const h = frame.displayHeight || frame.codedHeight;
          if (this.opts.canvas.width !== w || this.opts.canvas.height !== h) {
            this.opts.canvas.width = w;
            this.opts.canvas.height = h;
          }
          this.lastDims = { width: w, height: h };
          this.ctx.drawImage(frame, 0, 0, w, h);
          this.lastLagMs = this.measureQueuingLagMs(Math.round(frame.timestamp / 1000) >>> 0);
          this.winDecoded++;
          this.codecErrors = 0;
          this.hasDecodedWithCodec = true;
          this.lastProgressMs = performance.now();
          this.videoPacketsSinceOutput = 0;
          this.keyFramesFedSinceOutput = 0;
          frame.close();
        },
        error: () => {
          this.handleDecoderFailure();
        },
      });
    }

    try {
      this.decoder.configure({
        codec: cfg.codec,
        codedWidth: cfg.width,
        codedHeight: cfg.height,
        optimizeForLatency: true,
        hardwareAcceleration: this.preferSoftware ? "prefer-software" : "no-preference",
      });
      this.needKey = true;
    } catch {
      this.closeVideoDecoder();
      this.rejectCodecAndNegotiate(cfg.codec);
      return;
    }

    if (cfg.audio && !this.speaker) {
      void createOpusSpeaker({
        sampleRate: cfg.audio.sampleRate,
        numberOfChannels: cfg.audio.numberOfChannels,
        audioContext: this.audioCtx,
      })
        .then((s) => {
          if (this.stopped) {
            s?.close();
          } else if (s) {
            this.speaker = s;
            s.setVolume(this.volume);
          }
        })
        .catch(() => undefined);
    }
  }

  private resetDecoderOnly(): void {
    if (!this.decoder || this.decoder.state === "closed" || !this.activeConfig) return;
    try {
      this.decoder.reset();
      this.decoder.configure({
        codec: this.activeConfig.codec,
        codedWidth: this.activeConfig.width,
        codedHeight: this.activeConfig.height,
        optimizeForLatency: true,
        hardwareAcceleration: this.preferSoftware ? "prefer-software" : "no-preference",
      });
    } catch {
      this.configureDecoders(this.activeConfig, true);
    }
  }

  private resetToLiveEdge(): void {
    this.droppedFrames++;
    this.needKey = true;
    this.staleDeltaStreak = 0;
    this.resetDecoderOnly();
    this.requestKey();
  }

  private requestKey(): void {
    const now = performance.now();
    if (this.lastKeyReqMs > 0 && now - this.lastKeyReqMs < 600) return;
    this.lastKeyReqMs = now;
    if (this.activeStreamId !== null) {
      this.sendRaw(encodePacket({ t: "key_req", streamId: this.activeStreamId }));
    }
  }

  /**
   * Computes real queuing delay (bufferbloat) immune to cross-machine wall-clock skew.
   * Tracks the minimum observed signed delta `(viewerClock - senderClock)` as the zero-queue
   * baseline (gently relaxing +1 ms every 10 s for clock drift), so a 1.8 s Windows/Linux NTP
   * difference reports ~0–20 ms real queuing delay instead of triggering false congestion!
   */
  private measureQueuingLagMs(senderStampMs: number): number {
    const rawDelta = signedStampDeltaMs(nowStampMs(), senderStampMs);
    const now = performance.now();
    if (this.minClockOffsetMs === null || rawDelta < this.minClockOffsetMs) {
      this.minClockOffsetMs = rawDelta;
      this.lastOffsetRelaxMs = now;
    } else if (now - this.lastOffsetRelaxMs >= 10_000) {
      this.minClockOffsetMs += 1;
      this.lastOffsetRelaxMs = now;
    }
    return Math.max(0, Math.min(5000, rawDelta - this.minClockOffsetMs));
  }

  private sendTelemetry(): void {
    if (this.activeStreamId === null || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    // Self-healing watchdog: if video packets are arriving (or initial IDR never came) without decoded output, recover!
    if (this.videoPacketsSinceOutput >= 15) {
      if (this.needKey) {
        this.requestKey();
      } else if (this.keyFramesFedSinceOutput >= 1 && this.activeConfig) {
        this.handleDecoderFailure();
      }
    } else if (this.needKey && this.activeConfig && performance.now() - this.lastProgressMs >= 1500) {
      this.requestKey();
    }

    // Require 2 consecutive ticks (> 1 s) of elevated queuing delay before reporting network congestion,
    // so single jitter spikes or cross-PC clock differences never crush resolution!
    if (this.lastLagMs > 220) this.sustainedHighLagTicks++;
    else this.sustainedHighLagTicks = 0;

    const decodeQueue = this.decoder?.decodeQueueSize ?? 0;
    const congestionLevel: 0 | 1 | 2 | 3 =
      decodeQueue >= 8 || (this.sustainedHighLagTicks >= 2 && this.lastLagMs > 450)
        ? 3
        : decodeQueue >= 5 || (this.sustainedHighLagTicks >= 2 && this.lastLagMs > 250)
          ? 2
          : decodeQueue >= 3 || this.lastLagMs > 160
            ? 1
            : 0;
    const kbps = Math.round((this.winBytes * 8) / 1000);
    this.sendRaw(
      encodePacket({
        t: "telemetry",
        streamId: this.activeStreamId,
        viewerCount: 1,
        congestionLevel,
        minViewerKbps: kbps,
        avgLagMs: Math.min(65535, this.lastLagMs),
      }),
    );
  }

  private emitStats(): void {
    const isStatic = this.lastState === "static" && this.lastDims.width > 0;
    const stats: ReceiverStats = {
      streamId: this.activeStreamId,
      codec: this.activeConfig?.codec ?? "none",
      width: this.lastDims.width,
      height: this.lastDims.height,
      decodedFps: this.winDecoded,
      effectiveFps: isStatic ? (this.activeConfig?.fps ?? 60) : this.winDecoded,
      bitrateBps: this.winBytes * 8,
      totalBytes: this.totalBytes,
      lagMs: this.lastLagMs,
      qualityScore: this.lastQuality,
      state: this.lastState,
      droppedFrames: this.droppedFrames,
      refinementFrames: this.refinementFrames,
    };
    this.winDecoded = 0;
    this.winBytes = 0;
    this.opts.onStats?.(stats);
  }

  private closeVideoDecoder(): void {
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
  }

  private closeDecoders(): void {
    this.closeVideoDecoder();
    this.speaker?.close();
    this.speaker = null;
  }
}
