/**
 * HypeStream 5-State Adaptive Quality & Motion Controller.
 *
 * Dynamically adapts bitrate, resolution, keyframe spacing, and static-frame skipping over time:
 *   1. STATIC:      0 changed tiles after sharpness refinement → skip encode completely (0 bytes!).
 *   2. REFINING:    ~180 ms after motion stops → encode a crisp native-resolution refinement frame
 *                   at boosted bitrate so text/code becomes razor sharp before idling at 0 kbps.
 *   3. LOW_MOTION:  small UI/cursor/typing changes → full 60 FPS, native resolution, low bitrate
 *                   (15–35% of ceiling), long keyframe intervals (up to 20 s).
 *   4. HIGH_MOTION: gaming/video/scrolling → full 60 FPS, L1T2/L1T3 temporal layers, AIMD bitrate
 *                   ramp tuned by actual motion energy & network headroom, scene-cut keyframes.
 *   5. CONGESTED:   uplink backlog or viewer congestion → immediate multiplicative backoff +
 *                   resolution ladder downstep (1080p → 900p → 720p → 540p) to preserve 60 FPS,
 *                   followed by smooth additive recovery once congestion clears.
 */

import type { FrameAnalysis } from "@/analyzer.wasm";
import type { StreamStateName } from "@/protocol";

export type ScreenShareMode = "motion" | "detail";

export interface NetworkFeedback {
  /** Local WebSocket bufferedAmount in bytes. */
  bufferedBytes: number;
  /** Current VideoEncoder.encodeQueueSize. */
  encodeQueueSize: number;
  /** Worst viewer congestion reported by the relay (0=clear, 1=mild, 2=moderate, 3=severe). */
  congestionLevel: 0 | 1 | 2 | 3;
  /** Number of active viewers subscribed to this stream (0 → pause encoding). */
  viewerCount: number;
  /** Measured encoder output bitrate over the last ~1 s (enforces hard ceiling against codec overshoot). */
  actualBitrateBps?: number;
  /** Optional simulated bandwidth cap in bps (for localhost adaptive testing & benchmarks). */
  simulatedCapBps?: number;
}

export interface ControllerOptions {
  sourceWidth: number;
  sourceHeight: number;
  targetFps: number;
  mode: ScreenShareMode;
  maxBitrateBps?: number;
  minBitrateBps?: number;
  scalabilityMode?: "L1T3" | "L1T2" | "none";
}

export interface FrameDecision {
  action: "encode" | "skip" | "drop";
  state: StreamStateName;
  keyFrame: boolean;
  isRefinement: boolean;
  sceneCut: boolean;
  temporalLayer: 0 | 1 | 2;
  targetBitrateBps: number;
  targetWidth: number;
  targetHeight: number;
  /** True when the encoder should be reconfigured (bitrate Δ ≥ 15% or resolution changed). */
  reconfigure: boolean;
  /** 0..100 human-readable quality score. */
  qualityScore: number;
  /** True when a lightweight heartbeat packet should be emitted while skipping static frames. */
  sendHeartbeat: boolean;
}

// Floor at 720p (0.667x of 1080p) so UI/text apps like Blender and IDEs never turn into unreadable 540p.
const RESOLUTION_LADDER = [1.0, 0.85, 0.75, 0.667] as const;

/** Even dimension helper (required by H.264/VP9 4:2:0 encoders). */
const even = (n: number) => Math.max(160, Math.round(n / 2) * 2);

const UPLINK_WARN_BYTES = 160 * 1024;
const UPLINK_DROP_BYTES = 340 * 1024;
const REFINEMENT_QUIET_MS = 180;
const HEARTBEAT_INTERVAL_MS = 1000;
const RECONFIG_COOLDOWN_MS = 1500;
const MAX_GOP_STATIC_MS = 25_000;
const MAX_GOP_MOTION_MS = 12_000;

export class AdaptiveController {
  private sourceWidth: number;
  private sourceHeight: number;
  private targetFps: number;
  private mode: ScreenShareMode;
  private maxBitrateBps: number;
  private minBitrateBps: number;
  private scalabilityMode: "L1T3" | "L1T2" | "none";

  private currentBitrateBps: number;
  private configuredBitrateBps: number;
  private ladderIndex = 0;
  private configuredWidth: number;
  private configuredHeight: number;

  private encodedFrames = 0;
  private consecutiveStatic = 0;
  private microMotionToggle = false;
  private quietSinceMs: number | null = null;
  private refinedForCurrentStop = true;
  private needsPostMotionRefinement = false;
  private forceKey = true;

  private lastEncodeMs = 0;
  private lastKeyMs = 0;
  private lastHeartbeatMs = 0;
  private lastReconfigMs = 0;
  private lastAimdMs = 0;
  private congestionClearSinceMs: number | null = null;
  private state: StreamStateName = "high_motion";

  constructor(opts: ControllerOptions) {
    this.sourceWidth = even(opts.sourceWidth);
    this.sourceHeight = even(opts.sourceHeight);
    this.targetFps = Math.max(15, Math.min(60, opts.targetFps));
    this.mode = opts.mode;
    this.maxBitrateBps = opts.maxBitrateBps ?? (opts.mode === "motion" ? 2_800_000 : 1_800_000);
    this.minBitrateBps = opts.minBitrateBps ?? 400_000;
    this.scalabilityMode = opts.scalabilityMode ?? "L1T2";

    // Start crisp at 60% of ceiling (~1.7 Mbps for motion), then adapt smoothly over time via AIMD.
    this.currentBitrateBps = Math.round(Math.max(this.minBitrateBps, Math.min(this.maxBitrateBps, this.maxBitrateBps * 0.6)));
    this.configuredBitrateBps = this.currentBitrateBps;
    this.configuredWidth = this.sourceWidth;
    this.configuredHeight = this.sourceHeight;
  }

  /** External keyframe trigger (e.g. a new viewer subscribed or decoder requested recovery). */
  requestKeyFrame(): void {
    this.forceKey = true;
  }

  /** Switch live mode (motion vs detail) without tearing down the session. */
  setMode(mode: ScreenShareMode): void {
    this.mode = mode;
    this.maxBitrateBps = mode === "motion" ? 2_800_000 : 1_800_000;
    this.currentBitrateBps = Math.min(this.currentBitrateBps, this.maxBitrateBps);
    if (mode === "detail") this.ladderIndex = 0;
    this.needsPostMotionRefinement = true;
  }

  /** Update source dimensions if the user resizes the captured window. */
  setSourceSize(width: number, height: number): void {
    const w = even(width);
    const h = even(height);
    if (w !== this.sourceWidth || h !== this.sourceHeight) {
      this.sourceWidth = w;
      this.sourceHeight = h;
      this.forceKey = true;
    }
  }

  get currentState(): StreamStateName {
    return this.state;
  }

  get currentDims(): { width: number; height: number } {
    const scale = RESOLUTION_LADDER[this.ladderIndex]!;
    return { width: even(this.sourceWidth * scale), height: even(this.sourceHeight * scale) };
  }

  /** Computes the next temporal layer (0 = base, 1 = mid/top, 2 = top) matching L1T2 / L1T3 cadence. */
  private assignTemporalLayer(keyFrame: boolean): 0 | 1 | 2 {
    if (keyFrame || this.scalabilityMode === "none") return 0;
    if (this.scalabilityMode === "L1T2") {
      return (this.encodedFrames % 2 === 0 ? 0 : 1) as 0 | 1;
    }
    // L1T3: 0, 2, 1, 2, 0, 2, 1, 2... (base 15fps, mid 30fps, top 60fps)
    const mod = this.encodedFrames % 4;
    if (mod === 0) return 0;
    if (mod === 2) return 1;
    return 2;
  }

  decide(analysis: FrameAnalysis, net: NetworkFeedback, nowMs: number): FrameDecision {
    // 0. Zero-viewer Dynacast pause: nobody watching → 0 bytes encoded/sent.
    if (net.viewerCount <= 0) {
      this.forceKey = true;
      return this.skipDecision(nowMs, "static", false);
    }

    // Effective ceiling respects any simulated or measured bandwidth cap.
    const effectiveCeiling = net.simulatedCapBps
      ? Math.max(this.minBitrateBps, Math.min(this.maxBitrateBps, Math.round(net.simulatedCapBps * 0.88)))
      : this.maxBitrateBps;

    // 1. Detect congestion (uplink socket queue, viewer telemetry, or encoder saturation).
    const uplinkSevere = net.bufferedBytes >= UPLINK_DROP_BYTES;
    const uplinkWarn = net.bufferedBytes >= UPLINK_WARN_BYTES;
    const encoderBusy = net.encodeQueueSize >= 3;
    const congested = uplinkSevere || uplinkWarn || net.congestionLevel >= 2 || encoderBusy;

    // 2. Run AIMD bitrate + resolution adaptation (throttled to ~250 ms ticks so it changes smoothly over time).
    if (nowMs - this.lastAimdMs >= 250 || this.lastAimdMs === 0) {
      this.lastAimdMs = nowMs;
      const overshoot = net.actualBitrateBps !== undefined && net.actualBitrateBps > effectiveCeiling * 1.15;
      if (congested || overshoot) {
        if (congested) this.congestionClearSinceMs = null;
        const factor = overshoot
          ? Math.max(0.55, Math.min(0.85, (effectiveCeiling * 0.92) / net.actualBitrateBps!))
          : uplinkSevere || net.congestionLevel >= 3
            ? 0.68
            : 0.82;
        this.currentBitrateBps = Math.max(this.minBitrateBps, Math.round(this.currentBitrateBps * factor));
        // Only downscale resolution during high motion (games/video) so UI/text apps (Blender, IDEs) stay native 1080p!
        // Also allow stepping down immediately when the host's CPU/GPU encoder is overloaded (`encoderBusy`).
        const downscaleThreshold = Math.min(1_350_000, Math.round(this.maxBitrateBps * 0.52));
        const allowDownscale =
          congested && this.mode === "motion" && (analysis.changedRatio > 0.22 || uplinkSevere || encoderBusy);
        if (
          allowDownscale &&
          (this.currentBitrateBps < downscaleThreshold || encoderBusy) &&
          this.ladderIndex < RESOLUTION_LADDER.length - 1
        ) {
          this.ladderIndex++;
        }
      } else {
        if (this.congestionClearSinceMs === null) this.congestionClearSinceMs = nowMs;
        // Content-aware target bitrate: low motion uses minimal bits while high motion gets full ceiling.
        const motionFactor =
          analysis.changedRatio <= 0.04
            ? 0.24
            : analysis.changedRatio <= 0.14
              ? 0.42
              : analysis.changedRatio <= 0.35
                ? 0.68
                : 1.0;
        // Sharp text/UI (Blender, code editors, docs) gets modest extra headroom for readable small fonts.
        const detailBoost = analysis.edgeScore > 12 ? 1.1 : 1.0;
        const contentTarget = Math.max(
          this.minBitrateBps,
          Math.min(effectiveCeiling, Math.round(effectiveCeiling * motionFactor * detailBoost)),
        );

        if (this.currentBitrateBps < contentTarget) {
          // Smooth additive ramp-up over time (+140–240 kbps per 250ms tick).
          const step = Math.round(Math.max(140_000, (contentTarget - this.currentBitrateBps) * 0.22));
          this.currentBitrateBps = Math.min(contentTarget, this.currentBitrateBps + step);
        } else if (this.currentBitrateBps > contentTarget * 1.12) {
          // Gently trim bitrate down when motion subsides so encoder doesn't overshoot.
          const step = Math.round((this.currentBitrateBps - contentTarget) * 0.3);
          this.currentBitrateBps = Math.max(contentTarget, this.currentBitrateBps - step);
        }

        // Recover resolution ladder promptly after 1 s of clear pipe (or immediately when low motion returns).
        const recoverThreshold = Math.min(1_200_000, Math.round(this.maxBitrateBps * 0.48));
        if (
          this.ladderIndex > 0 &&
          ((nowMs - this.congestionClearSinceMs >= 1000 && this.currentBitrateBps >= recoverThreshold) ||
            (analysis.changedRatio <= 0.12 && nowMs - this.congestionClearSinceMs >= 500))
        ) {
          this.ladderIndex--;
          this.congestionClearSinceMs = nowMs;
        }
      }
    }

    // Clamp if simulatedCapBps dropped sharply (still never below 720p floor!).
    if (this.currentBitrateBps > effectiveCeiling) {
      this.currentBitrateBps = effectiveCeiling;
      if (this.mode === "motion" && analysis.changedRatio > 0.22 && effectiveCeiling < 1_800_000 && this.ladderIndex < 2) {
        this.ladderIndex = effectiveCeiling < 1_000_000 ? 3 : 2;
      }
    }

    // 3. Drop frame cleanly if uplink or encoder is genuinely saturated (never let latency pile up).
    // Dropping a captured input frame BEFORE calling VideoEncoder.encode() never breaks the encoder's
    // reference chain, so do NOT set forceKey=true here (which otherwise causes a 1 FPS keyframe death spiral!).
    if ((uplinkSevere || net.encodeQueueSize >= 3) && !this.forceKey) {
      this.state = "congested";
      return {
        action: "drop",
        state: "congested",
        keyFrame: false,
        isRefinement: false,
        sceneCut: false,
        temporalLayer: 0,
        targetBitrateBps: this.currentBitrateBps,
        targetWidth: this.configuredWidth,
        targetHeight: this.configuredHeight,
        reconfigure: false,
        qualityScore: this.computeQualityScore(effectiveCeiling),
        sendHeartbeat: false,
      };
    }

    // 4. Static-frame detection & Progressive Sharpness Refinement!
    const isStaticFrame = analysis.changedTiles === 0 && !this.forceKey;
    if (isStaticFrame) {
      this.consecutiveStatic++;
      if (this.quietSinceMs === null) this.quietSinceMs = nowMs;

      // Has motion just stopped long enough to trigger a crisp full-resolution refinement pass?
      if (
        this.needsPostMotionRefinement &&
        !this.refinedForCurrentStop &&
        nowMs - this.quietSinceMs >= REFINEMENT_QUIET_MS &&
        !uplinkSevere
      ) {
        this.refinedForCurrentStop = true;
        this.needsPostMotionRefinement = false;
        this.state = "refining";
        const wasScaledDown = this.configuredWidth !== this.sourceWidth || this.configuredHeight !== this.sourceHeight;
        // Restore native resolution if motion stepped it down; avoid resetting encoder when already crisp at 1080p!
        this.ladderIndex = 0;
        const refineBitrate = wasScaledDown
          ? Math.min(effectiveCeiling, Math.max(this.currentBitrateBps, Math.round(effectiveCeiling * 0.8)))
          : this.configuredBitrateBps;
        return this.encodeDecision(nowMs, "refining", {
          keyFrame: wasScaledDown,
          isRefinement: true,
          sceneCut: false,
          bitrateBps: refineBitrate,
          width: this.sourceWidth,
          height: this.sourceHeight,
          effectiveCeiling,
        });
      }

      // Already refined (or nothing changed yet): emit 0 encoded video bytes!
      if (this.consecutiveStatic >= 2) {
        const justEnteredStatic = this.state !== "static";
        this.state = "static";
        const sendHeartbeat = justEnteredStatic || nowMs - this.lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS;
        if (sendHeartbeat) this.lastHeartbeatMs = nowMs;
        return this.skipDecision(nowMs, "static", sendHeartbeat);
      }
    } else {
      this.consecutiveStatic = 0;
      this.quietSinceMs = null;
      this.refinedForCurrentStop = false;
      // Only queue a post-motion refinement when meaningful motion or resolution scaling occurred (ignore frame 0).
      if (this.encodedFrames > 0 && (analysis.changedRatio > 0.12 || this.ladderIndex > 0)) {
        this.needsPostMotionRefinement = true;
      }
    }

    // 5. Content-Adaptive VFR: micro-UI updates (<= 4% screen, subtle hover/clock) pace cleanly at 30 FPS
    // on 60 FPS screen shares; never halve 30 FPS webcams down to choppy 15 FPS!
    const isMicroMotion =
      this.targetFps >= 45 &&
      !this.forceKey &&
      !analysis.sceneCut &&
      analysis.changedRatio > 0 &&
      analysis.changedRatio <= 0.04 &&
      analysis.meanSad < 2.2;
    if (isMicroMotion) {
      this.microMotionToggle = !this.microMotionToggle;
      if (this.microMotionToggle) {
        this.state = "low_motion";
        return this.skipDecision(nowMs, "low_motion", false);
      }
    } else {
      this.microMotionToggle = false;
    }

    // 6. Active motion frame (LOW_MOTION, HIGH_MOTION, or CONGESTED).
    const isHighMotion = analysis.changedRatio > 0.12 || analysis.meanSad > 8;
    const nextState: StreamStateName = congested ? "congested" : isHighMotion ? "high_motion" : "low_motion";
    this.state = nextState;

    const gopLimitMs = isHighMotion ? MAX_GOP_MOTION_MS : MAX_GOP_STATIC_MS;
    const gopExpired = this.lastKeyMs > 0 && nowMs - this.lastKeyMs >= gopLimitMs;
    const keyFrame = this.forceKey || analysis.sceneCut || gopExpired;
    const dims = this.currentDims;

    return this.encodeDecision(nowMs, nextState, {
      keyFrame,
      isRefinement: false,
      sceneCut: analysis.sceneCut,
      bitrateBps: this.currentBitrateBps,
      width: dims.width,
      height: dims.height,
      effectiveCeiling,
    });
  }

  private encodeDecision(
    nowMs: number,
    state: StreamStateName,
    opts: {
      keyFrame: boolean;
      isRefinement: boolean;
      sceneCut: boolean;
      bitrateBps: number;
      width: number;
      height: number;
      effectiveCeiling: number;
    },
  ): FrameDecision {
    const dimsChanged = opts.width !== this.configuredWidth || opts.height !== this.configuredHeight;
    const bitrateDeltaRatio =
      this.configuredBitrateBps > 0 ? Math.abs(opts.bitrateBps - this.configuredBitrateBps) / this.configuredBitrateBps : 1;
    // Avoid calling VideoEncoder.configure() for tiny bitrate nudges: in Chromium configure() resets the
    // codec and emits a large IDR keyframe. Only reconfigure on resolution changes or ≥ 35% regime shifts!
    const canReconfig = this.lastReconfigMs > 0 && nowMs - this.lastReconfigMs >= RECONFIG_COOLDOWN_MS;
    const reconfigure = dimsChanged || (canReconfig && bitrateDeltaRatio >= 0.35);

    let keyFrame = opts.keyFrame || dimsChanged;
    if (reconfigure) {
      this.configuredBitrateBps = opts.bitrateBps;
      this.configuredWidth = opts.width;
      this.configuredHeight = opts.height;
      this.lastReconfigMs = nowMs;
      if (dimsChanged) keyFrame = true;
    } else if (this.lastReconfigMs === 0) {
      this.lastReconfigMs = nowMs;
    }

    const temporalLayer = this.assignTemporalLayer(keyFrame);
    this.encodedFrames++;
    this.lastEncodeMs = nowMs;
    if (keyFrame) {
      this.forceKey = false;
      this.lastKeyMs = nowMs;
    }

    return {
      action: "encode",
      state,
      keyFrame,
      isRefinement: opts.isRefinement,
      sceneCut: opts.sceneCut,
      temporalLayer,
      targetBitrateBps: this.configuredBitrateBps,
      targetWidth: this.configuredWidth,
      targetHeight: this.configuredHeight,
      reconfigure,
      qualityScore: this.computeQualityScore(opts.effectiveCeiling),
      sendHeartbeat: false,
    };
  }

  private skipDecision(nowMs: number, state: StreamStateName, sendHeartbeat: boolean): FrameDecision {
    void nowMs;
    return {
      action: "skip",
      state,
      keyFrame: false,
      isRefinement: false,
      sceneCut: false,
      temporalLayer: 0,
      targetBitrateBps: this.configuredBitrateBps,
      targetWidth: this.configuredWidth,
      targetHeight: this.configuredHeight,
      reconfigure: false,
      qualityScore: state === "static" ? 100 : this.computeQualityScore(this.maxBitrateBps),
      sendHeartbeat,
    };
  }

  private computeQualityScore(ceilingBps: number): number {
    const resFactor = RESOLUTION_LADDER[this.ladderIndex]!;
    const bitFactor = Math.min(1, this.configuredBitrateBps / Math.max(1, ceilingBps));
    return Math.max(10, Math.min(100, Math.round((resFactor * 0.65 + bitFactor * 0.35) * 100)));
  }

  get lastEncodeTimestampMs(): number {
    return this.lastEncodeMs;
  }

  get fps(): number {
    return this.targetFps;
  }
}
