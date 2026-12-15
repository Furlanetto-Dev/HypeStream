/**
 * HypeStream 60 FPS Publisher (`src/stream/publisher.ts`).
 *
 * Captures frames from a `MediaStream` (`getDisplayMedia`) or an `HTMLCanvasElement`, analyzes
 * each frame on a 160×90 downsampled grid using the WebAssembly frame analyzer (~50 µs/frame),
 * feeds the 5-state AdaptiveController, encodes with WebCodecs (`L1T2` temporal scalability +
 * progressive sharpness refinement + zero-byte static skip), and sends compact binary packets
 * over WebSocket (`/api/screen/ws`) with zero WebRTC.
 */

import { ANALYZE_HEIGHT, ANALYZE_WIDTH, WasmFrameAnalyzer, type FrameAnalysis } from "@/analyzer.wasm";
import { captureOpusAudio } from "@/audio";
import { buildEncoderConfig, selectEncoderCodec, type SelectedCodec } from "@/codecs";
import { AdaptiveController, type ScreenShareMode } from "@/controller";
import {
  decodePacket,
  encodePacket,
  nowStampMs,
  STATE_CODES,
  type StreamConfigPayload,
  type StreamKind,
  type StreamStateName,
} from "@/protocol";

export interface PublisherStats {
  streamId: number;
  codec: string;
  scalabilityMode: "L1T3" | "L1T2" | "none";
  width: number;
  height: number;
  captureFps: number;
  encodedFps: number;
  skippedFps: number;
  droppedFps: number;
  bitrateBps: number;
  targetBitrateBps: number;
  totalBytes: number;
  state: StreamStateName;
  qualityScore: number;
  viewerCount: number;
  wasmAnalyzeUs: number;
  avgEncodeMs: number;
  staticSkipRatio: number;
  refinementCount: number;
  keyFrameCount: number;
}

export interface PublisherOptions {
  /** WebSocket endpoint, e.g. `ws://localhost:5173/api/screen/ws?room=ABC&name=Host`. */
  wsUrl: string;
  /** Live MediaStream (from getDisplayMedia) OR an HTMLCanvasElement (for synthetic testing). */
  source: MediaStream | HTMLCanvasElement;
  owner: string;
  label?: string;
  /** Stream kind: `"screen"` (default 1080p60) or `"camera"` (default 720p30 webcam profile). */
  kind?: StreamKind;
  mode?: ScreenShareMode;
  targetFps?: number;
  maxBitrateBps?: number;
  minBitrateBps?: number;
  streamId?: number;
  /** Optional simulated bandwidth cap in bps (enforces a token-bucket uplink throttle to test adaptation). */
  simulatedCapBps?: number;
  /** If true, encodes even when viewerCount === 0 (useful for loopback / local single-tab preview). */
  alwaysEncode?: boolean;
  onStats?: (stats: PublisherStats) => void;
  onError?: (err: Error) => void;
  onStopped?: () => void;
}

export class HypeStreamPublisher {
  private ws: WebSocket | null = null;
  private encoder: VideoEncoder | null = null;
  private analyzer: WasmFrameAnalyzer | null = null;
  private controller: AdaptiveController | null = null;
  private selected: SelectedCodec | null = null;
  private stopAudio: (() => void) | null = null;
  private stopCapture: (() => void) | null = null;
  private audioConfig: StreamConfigPayload["audio"] = null;
  private switchingCodec = false;
  private codecEpoch = 0;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private hasConnectedOnce = false;
  private lastSendMs = 0;

  private analyzeCanvas: OffscreenCanvas | HTMLCanvasElement;
  private analyzeCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  private scaleCanvas: OffscreenCanvas | HTMLCanvasElement;
  private scaleCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

  private stopped = false;
  private streamId: number;
  private seq = 0;
  private audioSeq = 0;
  private viewerCount = 0;
  private congestionLevel: 0 | 1 | 2 | 3 = 0;
  private simulatedCapBps: number | undefined;
  private mode: ScreenShareMode;
  private kind: StreamKind;
  private targetFps: number;
  /** Adaptive capture FPS pacer that backs off smoothly under heavy game CPU/GPU load instead of stalling at 1 FPS. */
  private effectiveCaptureFps: number;
  private overloadedSeconds = 0;
  private clearSeconds = 0;
  private viewerCodecs: string[] | null = null;
  /** Adaptive GPU->CPU readback throttling state (prevents getImageData stalls when host GPU is at 99% in a game). */
  private lastAnalysis: FrameAnalysis | null = null;
  private framesSinceAnalyze = 0;
  private consecutiveHighMotion = 0;
  private emaReadbackMs = 0;
  /** Monotonic microsecond clock fed to VideoEncoder so libvpx never inflates frame budgets after static skips. */
  private encoderTimeUs = 0;
  private lastCaptureAcceptMs = 0;
  private lastKeyReqHandledMs = 0;
  /** Rolling 1-second output-bitrate tracker (drives closed-loop overshoot governor). */
  private recentChunks: { ms: number; bytes: number }[] = [];
  private recentChunkBytes = 0;

  // Per-frame metadata queue so encoder output callback tags each chunk accurately
  private pendingMeta = new Map<
    number,
    {
      temporalLayer: 0 | 1 | 2;
      refinement: boolean;
      sceneCut: boolean;
      width: number;
      height: number;
      quality: number;
      encodeStartMs: number;
      sendStampMs: number;
    }
  >();

  // Rolling 1-second metrics counters
  private winCapture = 0;
  private winEncoded = 0;
  private winSkipped = 0;
  private winDropped = 0;
  private winBytes = 0;
  private totalBytes = 0;
  private totalCaptured = 0;
  private totalSkipped = 0;
  private refinementCount = 0;
  private keyFrameCount = 0;
  private wasmUsSum = 0;
  private wasmUsCount = 0;
  private encodeMsSum = 0;
  private encodeMsCount = 0;
  private lastQuality = 100;
  private lastTargetBitrate = 0;
  private lastState: StreamStateName = "high_motion";
  private lastDims = { width: 1920, height: 1080 };

  // Token bucket for simulated uplink bandwidth cap (adds virtual bufferedBytes so AIMD reacts realistically!)
  private simQueueBytes = 0;
  private simLastDrainMs = performance.now();

  constructor(private opts: PublisherOptions) {
    this.streamId = opts.streamId ?? (Math.floor(Math.random() * 60000) + 1);
    this.kind = opts.kind ?? "screen";
    this.mode = opts.mode ?? "motion";
    this.targetFps = opts.targetFps ?? (this.kind === "camera" ? 30 : 60);
    this.effectiveCaptureFps = this.targetFps;
    this.simulatedCapBps = opts.simulatedCapBps;
    if (opts.alwaysEncode) this.viewerCount = 1;

    if (typeof OffscreenCanvas === "function") {
      this.analyzeCanvas = new OffscreenCanvas(ANALYZE_WIDTH, ANALYZE_HEIGHT);
      this.analyzeCtx = this.analyzeCanvas.getContext("2d", { willReadFrequently: true })!;
      this.scaleCanvas = new OffscreenCanvas(1920, 1080);
      this.scaleCtx = this.scaleCanvas.getContext("2d")!;
    } else {
      const c1 = document.createElement("canvas");
      c1.width = ANALYZE_WIDTH;
      c1.height = ANALYZE_HEIGHT;
      this.analyzeCanvas = c1;
      this.analyzeCtx = c1.getContext("2d", { willReadFrequently: true })!;
      const c2 = document.createElement("canvas");
      c2.width = 1920;
      c2.height = 1080;
      this.scaleCanvas = c2;
      this.scaleCtx = c2.getContext("2d")!;
    }
  }

  get id(): number {
    return this.streamId;
  }

  setMode(mode: ScreenShareMode): void {
    this.mode = mode;
    this.controller?.setMode(mode);
  }

  setSimulatedCapBps(bps: number | undefined): void {
    this.simulatedCapBps = bps;
    this.simQueueBytes = 0;
    this.simLastDrainMs = performance.now();
  }

  async start(): Promise<void> {
    this.analyzer = await WasmFrameAnalyzer.create(ANALYZE_WIDTH, ANALYZE_HEIGHT);

    // Determine initial capture resolution
    const dims = this.readSourceDimensions();
    this.lastDims = dims;

    const defaultMaxBitrate = this.kind === "camera" ? 1_800_000 : this.mode === "motion" ? 2_800_000 : 1_800_000;
    const defaultMinBitrate = this.kind === "camera" ? 450_000 : 400_000;
    const maxBitrate = this.opts.maxBitrateBps ?? defaultMaxBitrate;
    const minBitrate = this.opts.minBitrateBps ?? defaultMinBitrate;
    this.selected = await selectEncoderCodec({
      width: dims.width,
      height: dims.height,
      framerate: this.targetFps,
      bitrate: Math.round(maxBitrate * 0.6),
    });
    if (!this.selected) {
      throw new Error("WebCodecs VideoEncoder is not supported on this browser.");
    }

    this.controller = new AdaptiveController({
      sourceWidth: dims.width,
      sourceHeight: dims.height,
      targetFps: this.targetFps,
      mode: this.mode,
      maxBitrateBps: maxBitrate,
      minBitrateBps: minBitrate,
      scalabilityMode: this.selected.scalabilityMode,
    });
    this.lastTargetBitrate = Math.round(maxBitrate * 0.6);

    this.createEncoder(dims.width, dims.height, this.lastTargetBitrate);

    await this.openSocket(true);
    if (this.stopped) return;

    // Optional Opus audio if source MediaStream carries an audio track
    let audioCfg: StreamConfigPayload["audio"] = null;
    if (this.opts.source instanceof MediaStream && this.opts.source.getAudioTracks().length > 0) {
      const captured = await captureOpusAudio(this.opts.source, (data) => {
        if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        if (this.viewerCount <= 0 && !this.opts.alwaysEncode) return;
        const pkt = encodePacket({
          t: "audio",
          streamId: this.streamId,
          seq: this.audioSeq++ & 0xffff,
          timestampMs: nowStampMs(),
          data,
        });
        this.sendRaw(pkt);
        this.winBytes += pkt.byteLength;
        this.totalBytes += pkt.byteLength;
      });
      if (captured) {
        this.stopAudio = captured.stop;
        audioCfg = {
          codec: "opus",
          sampleRate: captured.sampleRate,
          numberOfChannels: captured.numberOfChannels,
        };
      }
    }
    this.audioConfig = audioCfg;

    this.sendConfig(dims.width, dims.height, this.audioConfig);
    this.startCaptureLoop();

    this.statsTimer = setInterval(() => this.emitStats(), 1000);
    // Keep publisher WebSocket alive through reverse proxies (Dokploy/Traefik) even with 0 viewers.
    this.keepaliveTimer = setInterval(() => {
      if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (performance.now() - this.lastSendMs >= 20_000) {
        this.sendRaw(
          encodePacket({
            t: "heartbeat",
            streamId: this.streamId,
            timestampMs: nowStampMs(),
            state: STATE_CODES[this.lastState],
          }),
        );
      }
    }, 10_000);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.stopCapture?.();
    this.stopAudio?.();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(encodePacket({ t: "bye", streamId: this.streamId }));
    }
    this.ws?.close();
    if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    this.pendingMeta.clear();
    this.opts.onStopped?.();
  }

  /** Manually feed one frame (used by deterministic benchmark / synthetic canvas generator). */
  processFrame(frameSource: VideoFrame | CanvasImageSource, width: number, height: number, nowMs = performance.now()): void {
    if (this.stopped || !this.encoder || !this.analyzer || !this.controller) return;
    this.winCapture++;
    this.totalCaptured++;

    // Drain simulated bandwidth queue
    this.drainSimulatedQueue(nowMs);

    const w = Math.max(160, Math.round(width / 2) * 2);
    const h = Math.max(90, Math.round(height / 2) * 2);
    this.controller.setSourceSize(w, h);

    // 0. Instant O(1) bailout when encoder or socket is already saturated — skip GPU->CPU getImageData readback!
    const realBuffered = this.ws?.bufferedAmount ?? 0;
    const effectiveBuffered = realBuffered + this.simQueueBytes;
    const effectiveViewers = this.opts.alwaysEncode ? Math.max(1, this.viewerCount) : this.viewerCount;
    if (effectiveViewers > 0 && this.encoder.encodeQueueSize >= 2 && !(this.opts.source instanceof HTMLCanvasElement)) {
      this.winDropped++;
      return;
    }

    // 1. GPU-downsample to 160×90 & run WebAssembly frame analyzer (~50-90 µs!).
    // During heavy live gaming (continuous high motion or GPU readback > 4 ms), stride readbacks dynamically
    // (every 6–18 frames) so synchronous getImageData() never stalls a 99%-busy gaming GPU!
    const isLiveTrack = !(this.opts.source instanceof HTMLCanvasElement);
    const readbackStride =
      !isLiveTrack || this.lastAnalysis === null
        ? 1
        : this.emaReadbackMs > 8
          ? 18
          : this.emaReadbackMs > 4
            ? 10
            : this.consecutiveHighMotion >= 4
              ? 6
              : 1;

    let analysis: FrameAnalysis;
    if (this.framesSinceAnalyze + 1 >= readbackStride || !this.lastAnalysis) {
      const rbStart = performance.now();
      this.analyzeCtx.drawImage(frameSource, 0, 0, ANALYZE_WIDTH, ANALYZE_HEIGHT);
      const imgData = this.analyzeCtx.getImageData(0, 0, ANALYZE_WIDTH, ANALYZE_HEIGHT);
      const rbMs = performance.now() - rbStart;
      this.emaReadbackMs = this.emaReadbackMs === 0 ? rbMs : this.emaReadbackMs * 0.8 + rbMs * 0.2;
      // Threshold 2 filters 1-level GPU/capture dithering noise so idle desktop/Blender screens actually hit 0 kbps!
      analysis = this.analyzer.analyze(imgData.data, 2);
      this.lastAnalysis = analysis;
      this.framesSinceAnalyze = 0;
      if (analysis.changedRatio > 0.22) this.consecutiveHighMotion++;
      else this.consecutiveHighMotion = 0;
      this.wasmUsSum += analysis.analyzeUs;
      this.wasmUsCount++;
    } else {
      this.framesSinceAnalyze++;
      analysis = { ...this.lastAnalysis, sceneCut: false, analyzeUs: 0 };
    }

    // 2. Ask AdaptiveController for this frame's decision (including closed-loop actual output bitrate!)
    const decision = this.controller.decide(
      analysis,
      {
        bufferedBytes: effectiveBuffered,
        encodeQueueSize: this.encoder.encodeQueueSize,
        congestionLevel: this.congestionLevel,
        viewerCount: effectiveViewers,
        actualBitrateBps: this.currentOutputBitrateBps(nowMs),
        simulatedCapBps: this.simulatedCapBps,
      },
      nowMs,
    );

    this.lastState = decision.state;
    this.lastQuality = decision.qualityScore;
    this.lastTargetBitrate = decision.targetBitrateBps;

    if (decision.action === "skip") {
      this.winSkipped++;
      this.totalSkipped++;
      if (decision.sendHeartbeat && this.ws && this.ws.readyState === WebSocket.OPEN) {
        const hb = encodePacket({
          t: "heartbeat",
          streamId: this.streamId,
          timestampMs: nowStampMs(),
          state: STATE_CODES[decision.state],
        });
        this.sendRaw(hb);
        this.winBytes += hb.byteLength;
        this.totalBytes += hb.byteLength;
      }
      return;
    }

    if (decision.action === "drop") {
      this.winDropped++;
      return;
    }

    // 3. Reconfigure encoder live if bitrate/resolution changed
    if (decision.reconfigure) {
      const dimsChanged = decision.targetWidth !== this.lastDims.width || decision.targetHeight !== this.lastDims.height;
      this.lastDims = { width: decision.targetWidth, height: decision.targetHeight };
      this.configureEncoder(decision.targetWidth, decision.targetHeight, decision.targetBitrateBps);
      if (dimsChanged) this.sendConfig(decision.targetWidth, decision.targetHeight, this.audioConfig);
    }

    // 4. Construct VideoFrame with monotonic encoder timestamps + explicit duration so libvpx rate control
    // never inflates frame budgets after static skips, while keeping wall-clock stamps in the wire header!
    const frameStepUs = Math.round(1_000_000 / this.targetFps);
    const stampUs = this.encoderTimeUs;
    this.encoderTimeUs += frameStepUs;
    let encodeFrame: VideoFrame;
    let shouldClose = false;
    if (
      frameSource instanceof VideoFrame &&
      frameSource.codedWidth === decision.targetWidth &&
      frameSource.codedHeight === decision.targetHeight
    ) {
      encodeFrame = new VideoFrame(frameSource, { timestamp: stampUs, duration: frameStepUs });
      shouldClose = true;
    } else {
      if (this.scaleCanvas.width !== decision.targetWidth || this.scaleCanvas.height !== decision.targetHeight) {
        this.scaleCanvas.width = decision.targetWidth;
        this.scaleCanvas.height = decision.targetHeight;
      }
      this.scaleCtx.drawImage(frameSource, 0, 0, decision.targetWidth, decision.targetHeight);
      encodeFrame = new VideoFrame(this.scaleCanvas, { timestamp: stampUs, duration: frameStepUs });
      shouldClose = true;
    }

    this.pendingMeta.set(stampUs, {
      temporalLayer: decision.temporalLayer,
      refinement: decision.isRefinement,
      sceneCut: decision.sceneCut,
      width: decision.targetWidth,
      height: decision.targetHeight,
      quality: decision.qualityScore,
      encodeStartMs: performance.now(),
      sendStampMs: nowStampMs(),
    });
    if (this.pendingMeta.size > 180) {
      const oldestKey = this.pendingMeta.keys().next().value;
      if (oldestKey !== undefined) this.pendingMeta.delete(oldestKey);
    }

    if (decision.isRefinement) this.refinementCount++;
    if (decision.keyFrame) this.keyFrameCount++;
    this.winEncoded++;

    this.encoder.encode(encodeFrame, { keyFrame: decision.keyFrame });
    if (shouldClose) encodeFrame.close();
  }

  private onEncodedChunk(chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata): void {
    if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const meta = this.pendingMeta.get(chunk.timestamp);
    this.pendingMeta.delete(chunk.timestamp);

    if (meta) {
      this.encodeMsSum += Math.max(0, performance.now() - meta.encodeStartMs);
      this.encodeMsCount++;
    }

    // Prefer encoder-reported svc temporalLayerId when present, else controller's assigned layer.
    const svcLayer = (metadata as { svc?: { temporalLayerId?: number } } | undefined)?.svc?.temporalLayerId;
    const temporalLayer = (
      typeof svcLayer === "number" ? Math.min(2, Math.max(0, svcLayer)) : (meta?.temporalLayer ?? 0)
    ) as 0 | 1 | 2;

    // Drop non-reference enhancement frames before they enter a congested outgoing TCP buffer.
    if (chunk.type !== "key" && temporalLayer > 0 && this.ws.bufferedAmount > 260 * 1024) {
      this.winDropped++;
      return;
    }

    const payload = new Uint8Array(chunk.byteLength);
    chunk.copyTo(payload);

    const pkt = encodePacket({
      t: "video",
      streamId: this.streamId,
      seq: this.seq++ & 0xffff,
      timestampMs: meta?.sendStampMs ?? nowStampMs(),
      width: meta?.width ?? this.lastDims.width,
      height: meta?.height ?? this.lastDims.height,
      quality: meta?.quality ?? this.lastQuality,
      key: chunk.type === "key",
      temporalLayer,
      refinement: meta?.refinement ?? false,
      sceneCut: meta?.sceneCut ?? false,
      data: payload,
    });

    this.sendRaw(pkt);
    this.winBytes += pkt.byteLength;
    this.totalBytes += pkt.byteLength;
    const now = performance.now();
    this.recentChunks.push({ ms: now, bytes: pkt.byteLength });
    this.recentChunkBytes += pkt.byteLength;
    if (this.simulatedCapBps) {
      this.simQueueBytes += pkt.byteLength;
    }
  }

  /** Rolling 1-second measured wire bitrate in bps (used by AdaptiveController to cap codec overshoot). */
  private currentOutputBitrateBps(nowMs: number): number {
    while (this.recentChunks.length > 0 && nowMs - this.recentChunks[0]!.ms > 1000) {
      this.recentChunkBytes -= this.recentChunks.shift()!.bytes;
    }
    return Math.max(0, this.recentChunkBytes * 8);
  }

  private drainSimulatedQueue(nowMs: number): void {
    if (!this.simulatedCapBps) {
      this.simQueueBytes = 0;
      this.simLastDrainMs = nowMs;
      return;
    }
    const elapsedSec = Math.max(0, (nowMs - this.simLastDrainMs) / 1000);
    this.simLastDrainMs = nowMs;
    const drainedBytes = (this.simulatedCapBps / 8) * elapsedSec;
    this.simQueueBytes = Math.max(0, this.simQueueBytes - drainedBytes);
  }

  private sendRaw(bytes: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(bytes);
    this.lastSendMs = performance.now();
  }

  private createEncoder(width: number, height: number, bitrate: number): void {
    const epoch = ++this.codecEpoch;
    if (this.encoder && this.encoder.state !== "closed") {
      try {
        this.encoder.close();
      } catch {
        // Ignore already-closed encoder
      }
    }
    this.pendingMeta.clear();
    this.encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        if (epoch !== this.codecEpoch) return;
        this.onEncodedChunk(chunk, metadata);
      },
      error: (err) => {
        if (epoch !== this.codecEpoch) return;
        this.controller?.requestKeyFrame();
        this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
      },
    });
    this.configureEncoder(width, height, bitrate);
  }

  private configureEncoder(width: number, height: number, bitrate: number): void {
    if (!this.encoder || !this.selected) return;
    const cfg = buildEncoderConfig({
      codec: this.selected.codec,
      width,
      height,
      bitrate,
      framerate: this.targetFps,
      scalabilityMode: this.selected.scalabilityMode,
      hardwareAcceleration: this.selected.hardwareAcceleration,
    });
    this.encoder.configure(cfg);
  }

  private sendConfig(width: number, height: number, audio: StreamConfigPayload["audio"]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.selected) return;
    this.sendRaw(
      encodePacket({
        t: "config",
        config: {
          streamId: this.streamId,
          codec: this.selected.codec,
          width,
          height,
          fps: this.targetFps,
          scalabilityMode: this.selected.scalabilityMode,
          mode: this.mode,
          kind: this.kind,
          owner: this.opts.owner,
          label: this.opts.label ?? (this.kind === "camera" ? `Camera (${this.opts.owner})` : "Screen 1"),
          audio,
        },
      }),
    );
  }

  private openSocket(isInitial: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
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
        const wasReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.reconnectAttempt = 0;
        if (wasReconnect) {
          this.sendConfig(this.lastDims.width, this.lastDims.height, this.audioConfig);
          this.controller?.requestKeyFrame();
        }
        resolve();
      };
      ws.onerror = () => {
        if (isInitial && !opened) {
          reject(new Error("Failed to connect to the HypeStream WebSocket relay."));
        }
      };
      ws.onmessage = (e: MessageEvent) => {
        if (this.ws !== ws || !(e.data instanceof ArrayBuffer)) return;
        const pkt = decodePacket(new Uint8Array(e.data));
        if (!pkt) return;
        if (pkt.t === "key_req" && pkt.streamId === this.streamId) {
          const now = performance.now();
          if (this.lastKeyReqHandledMs === 0 || now - this.lastKeyReqHandledMs >= 450) {
            this.lastKeyReqHandledMs = now;
            this.controller?.requestKeyFrame();
          }
        } else if (pkt.t === "telemetry" && pkt.streamId === this.streamId) {
          this.viewerCount = pkt.viewerCount;
          this.congestionLevel = pkt.congestionLevel;
        } else if (pkt.t === "codec_caps" && pkt.streamId === this.streamId) {
          void this.reconcileViewerCodecs(pkt.codecs);
        }
      };
      ws.onclose = () => {
        if (this.ws === ws) this.ws = null;
        if (this.stopped) return;
        if (this.hasConnectedOnce || !isInitial) {
          this.scheduleReconnect();
        }
      };
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const delay = Math.min(5000, Math.round(600 * Math.pow(1.6, Math.min(this.reconnectAttempt, 6))));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      void this.openSocket(false).catch(() => this.scheduleReconnect());
    }, delay);
  }

  /** Live-switches encoder codec when a viewer joins/falls back and cannot decode the current codec. */
  private async reconcileViewerCodecs(viewerCodecs: string[]): Promise<void> {
    this.viewerCodecs = viewerCodecs;
    if (this.stopped || this.switchingCodec || !this.selected || !viewerCodecs.length) return;
    if (viewerCodecs.includes(this.selected.codec)) return;
    await this.switchCodec(viewerCodecs);
  }

  /** Switches live to a faster software codec (e.g. VP9 -> VP8) if CPU/GPU load keeps saturating the encoder. */
  private async switchToFasterCodec(): Promise<void> {
    if (this.stopped || this.switchingCodec || !this.selected) return;
    if (this.selected.hardwareAcceleration === "prefer-hardware" || this.selected.codec === "vp8") return;
    const allowed = this.viewerCodecs?.length ? this.viewerCodecs.filter((c) => c === "vp8") : ["vp8"];
    if (!allowed.length) return;
    await this.switchCodec(allowed, "vp8");
  }

  private async switchCodec(viewerCodecs: string[], preferredCodec?: string): Promise<void> {
    if (this.stopped || this.switchingCodec || !this.selected) return;
    this.switchingCodec = true;
    try {
      const next = await selectEncoderCodec({
        width: this.lastDims.width,
        height: this.lastDims.height,
        framerate: this.targetFps,
        bitrate: Math.max(500_000, this.lastTargetBitrate),
        viewerCodecs,
        preferredCodec,
      });
      if (!next || this.stopped || !this.encoder || this.encoder.state === "closed") return;
      this.selected = next;
      // Recreate VideoEncoder with a bumped codecEpoch so queued chunks from the previous codec
      // are discarded instead of arriving at viewers AFTER sendConfig(newCodec) and crashing their decoders!
      this.createEncoder(this.lastDims.width, this.lastDims.height, Math.max(500_000, this.lastTargetBitrate));
      this.sendConfig(this.lastDims.width, this.lastDims.height, this.audioConfig);
      this.controller?.requestKeyFrame();
    } finally {
      this.switchingCodec = false;
    }
  }

  private readSourceDimensions(): { width: number; height: number } {
    if (this.opts.source instanceof HTMLCanvasElement) {
      return {
        width: Math.max(160, Math.round(this.opts.source.width / 2) * 2),
        height: Math.max(90, Math.round(this.opts.source.height / 2) * 2),
      };
    }
    const track = this.opts.source.getVideoTracks()[0];
    const settings = track?.getSettings();
    return {
      width: Math.max(160, Math.round((settings?.width ?? 1920) / 2) * 2),
      height: Math.max(90, Math.round((settings?.height ?? 1080) / 2) * 2),
    };
  }

  private startCaptureLoop(): void {
    if (this.opts.source instanceof HTMLCanvasElement) {
      // Canvas source: drive at targetFps using requestAnimationFrame / timer
      const canvas = this.opts.source;
      let rafId = 0;
      let lastTick = 0;
      const minInterval = 1000 / this.targetFps;
      const loop = (ts: number) => {
        if (this.stopped) return;
        if (ts - lastTick >= minInterval * 0.85) {
          lastTick = ts;
          this.processFrame(canvas, canvas.width, canvas.height, ts);
        }
        rafId = requestAnimationFrame(loop);
      };
      rafId = requestAnimationFrame(loop);
      this.stopCapture = () => cancelAnimationFrame(rafId);
      return;
    }

    const track = this.opts.source.getVideoTracks()[0];
    if (!track) return;

    const onEnded = () => this.stop();
    track.addEventListener("ended", onEnded);

    // Preferred zero-copy path: MediaStreamTrackProcessor (Chromium / Electron)
    // Pace strictly to effectiveCaptureFps: prevents 120/144/240 Hz monitors from flooding the encoder AND
    // backs off smoothly (60 -> 45 -> 30 fps) under heavy game CPU/GPU load instead of collapsing to 1 FPS!
    const MSTP = (globalThis as { MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } })
      .MediaStreamTrackProcessor;
    if (typeof MSTP === "function") {
      const processor = new MSTP({ track });
      const reader = processor.readable.getReader();
      let active = true;
      void (async () => {
        try {
          while (active && !this.stopped) {
            const { value: frame, done } = await reader.read();
            if (done || !frame) break;
            try {
              const now = performance.now();
              const minFrameGapMs = (1000 / Math.max(15, this.effectiveCaptureFps)) * 0.92;
              if (now - this.lastCaptureAcceptMs < minFrameGapMs) continue;
              this.lastCaptureAcceptMs = now;
              this.processFrame(frame, frame.displayWidth || frame.codedWidth, frame.displayHeight || frame.codedHeight, now);
            } finally {
              frame.close();
            }
          }
        } catch {
          // Track closed or stopped
        }
      })();
      this.stopCapture = () => {
        active = false;
        track.removeEventListener("ended", onEnded);
        void reader.cancel().catch(() => {});
      };
      return;
    }

    // Fallback: hidden <video> driven by an unthrottled Web Worker timer (avoids 1 FPS background-tab
    // throttling on Firefox/Safari when the host alt-tabs into a fullscreen game!).
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = this.opts.source;
    video.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.001;pointer-events:none;z-index:-1";
    document.body.append(video);
    const sampleVideo = () => {
      if (this.stopped) return;
      const now = performance.now();
      const minFrameGapMs = (1000 / Math.max(15, this.effectiveCaptureFps)) * 0.92;
      if (video.videoWidth > 0 && video.videoHeight > 0 && now - this.lastCaptureAcceptMs >= minFrameGapMs) {
        this.lastCaptureAcceptMs = now;
        this.processFrame(video, video.videoWidth, video.videoHeight, now);
      }
    };
    let worker: Worker | null = null;
    let workerUrl: string | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    try {
      const blob = new Blob([`setInterval(() => postMessage(0), 16);`], { type: "application/javascript" });
      workerUrl = URL.createObjectURL(blob);
      worker = new Worker(workerUrl);
      worker.onmessage = sampleVideo;
    } catch {
      fallbackTimer = setInterval(sampleVideo, 16);
    }
    void video.play().catch(() => {});
    this.stopCapture = () => {
      track.removeEventListener("ended", onEnded);
      worker?.terminate();
      if (workerUrl) URL.revokeObjectURL(workerUrl);
      if (fallbackTimer) clearInterval(fallbackTimer);
      video.srcObject = null;
      video.remove();
    };
  }

  private emitStats(): void {
    const avgEncodeMs = this.encodeMsCount > 0 ? this.encodeMsSum / this.encodeMsCount : 0;

    // Self-healing CPU/GPU overload governor for heavy games:
    // If encoder queue drops frames or software encode lags behind real-time, smoothly step capture FPS down
    // (60 -> 45 -> 30 -> 24) and switch heavy software VP9 -> fast VP8 so the stream stays smooth instead of 1 FPS!
    const isLiveTrack = !(this.opts.source instanceof HTMLCanvasElement);
    if (isLiveTrack && this.viewerCount > 0) {
      const overloaded = this.winDropped >= 4 || (avgEncodeMs > 18 && this.winEncoded > 0) || this.emaReadbackMs > 12;
      if (overloaded) {
        this.overloadedSeconds++;
        this.clearSeconds = 0;
        const minFps = this.kind === "camera" ? 15 : 24;
        if (this.effectiveCaptureFps > minFps) {
          this.effectiveCaptureFps = Math.max(minFps, Math.round(this.effectiveCaptureFps * 0.75));
        }
        if (this.overloadedSeconds >= 2) {
          void this.switchToFasterCodec();
        }
      } else {
        this.overloadedSeconds = 0;
        if (this.winDropped === 0 && avgEncodeMs < 11 && this.emaReadbackMs < 5) {
          this.clearSeconds++;
          if (this.clearSeconds >= 2 && this.effectiveCaptureFps < this.targetFps) {
            this.effectiveCaptureFps = Math.min(this.targetFps, this.effectiveCaptureFps + 10);
            this.clearSeconds = 0;
          }
        }
      }
    }

    const stats: PublisherStats = {
      streamId: this.streamId,
      codec: this.selected?.codec ?? "none",
      scalabilityMode: this.selected?.scalabilityMode ?? "none",
      width: this.lastDims.width,
      height: this.lastDims.height,
      captureFps: this.winCapture,
      encodedFps: this.winEncoded,
      skippedFps: this.winSkipped,
      droppedFps: this.winDropped,
      bitrateBps: this.winBytes * 8,
      targetBitrateBps: this.lastTargetBitrate,
      totalBytes: this.totalBytes,
      state: this.lastState,
      qualityScore: this.lastQuality,
      viewerCount: this.opts.alwaysEncode ? Math.max(1, this.viewerCount) : this.viewerCount,
      wasmAnalyzeUs: this.wasmUsCount > 0 ? this.wasmUsSum / this.wasmUsCount : 0,
      avgEncodeMs,
      staticSkipRatio: this.totalCaptured > 0 ? this.totalSkipped / this.totalCaptured : 0,
      refinementCount: this.refinementCount,
      keyFrameCount: this.keyFrameCount,
    };
    this.winCapture = 0;
    this.winEncoded = 0;
    this.winSkipped = 0;
    this.winDropped = 0;
    this.winBytes = 0;
    this.wasmUsSum = 0;
    this.wasmUsCount = 0;
    this.encodeMsSum = 0;
    this.encodeMsCount = 0;
    this.opts.onStats?.(stats);
  }
}
