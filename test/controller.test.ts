import { describe, expect, test } from "bun:test";
import type { FrameAnalysis } from "@/analyzer.wasm";
import { AdaptiveController } from "@/controller";

const makeAnalysis = (overrides: Partial<FrameAnalysis> = {}): FrameAnalysis => ({
  changedTiles: 0,
  totalTiles: 144,
  changedRatio: 0,
  meanSad: 0,
  edgeScore: 10,
  maxTileDiff: 0,
  sceneCut: false,
  analyzeUs: 40,
  usedWasm: true,
  ...overrides,
});

describe("AdaptiveController 5-state machine", () => {
  test("skips static frames with 0 encoded bytes and triggers refinement pass after motion stops", () => {
    const ctrl = new AdaptiveController({
      sourceWidth: 1920,
      sourceHeight: 1080,
      targetFps: 60,
      mode: "motion",
      scalabilityMode: "L1T2",
    });
    const clearNet = { bufferedBytes: 0, encodeQueueSize: 0, congestionLevel: 0 as const, viewerCount: 1 };

    // Frame 0: initial scene cut → keyframe encode
    const d0 = ctrl.decide(makeAnalysis({ changedTiles: 144, changedRatio: 1, meanSad: 50, sceneCut: true }), clearNet, 1000);
    expect(d0.action).toBe("encode");
    expect(d0.keyFrame).toBe(true);
    expect(d0.temporalLayer).toBe(0);

    // High motion frames (alternating L1T2 temporal layers 0 and 1)
    const d1 = ctrl.decide(makeAnalysis({ changedTiles: 80, changedRatio: 0.55, meanSad: 20 }), clearNet, 1016);
    expect(d1.action).toBe("encode");
    expect(d1.state).toBe("high_motion");
    expect(d1.temporalLayer).toBe(1);

    const d2 = ctrl.decide(makeAnalysis({ changedTiles: 80, changedRatio: 0.55, meanSad: 20 }), clearNet, 1033);
    expect(d2.temporalLayer).toBe(0);

    // Motion stops → enters static skip until 180 ms quiet period elapses, then triggers crisp refinement pass!
    const s1 = ctrl.decide(makeAnalysis({ changedTiles: 0 }), clearNet, 1050);
    expect(s1.action).toBe("encode"); // 1 trailing settle frame
    const s2 = ctrl.decide(makeAnalysis({ changedTiles: 0 }), clearNet, 1066);
    expect(s2.action).toBe("skip");
    expect(s2.state).toBe("static");

    // After 200 ms of stillness → triggers progressive sharpness refinement pass at native resolution!
    const refine = ctrl.decide(makeAnalysis({ changedTiles: 0 }), clearNet, 1260);
    expect(refine.action).toBe("encode");
    expect(refine.state).toBe("refining");
    expect(refine.isRefinement).toBe(true);
    expect(refine.targetWidth).toBe(1920);
    expect(refine.targetHeight).toBe(1080);

    // Subsequent static frames skip completely (0 video bytes) and emit periodic heartbeats
    const afterRefine = ctrl.decide(makeAnalysis({ changedTiles: 0 }), clearNet, 1276);
    expect(afterRefine.action).toBe("skip");
    expect(afterRefine.state).toBe("static");
  });

  test("backs off bitrate and steps down resolution under congestion, then recovers over time", () => {
    const ctrl = new AdaptiveController({
      sourceWidth: 1920,
      sourceHeight: 1080,
      targetFps: 60,
      mode: "motion",
      maxBitrateBps: 4_500_000,
    });
    const motion = makeAnalysis({ changedTiles: 100, changedRatio: 0.7, meanSad: 25 });

    // Start cleanly
    const start = ctrl.decide(motion, { bufferedBytes: 0, encodeQueueSize: 0, congestionLevel: 0, viewerCount: 1 }, 0);
    const initialBitrate = start.targetBitrateBps;

    // Sustained congestion over 2 seconds → bitrate drops & resolution steps down from 1920×1080
    let last = start;
    for (let t = 300; t <= 2400; t += 300) {
      last = ctrl.decide(motion, { bufferedBytes: 250_000, encodeQueueSize: 2, congestionLevel: 2, viewerCount: 1 }, t);
    }
    expect(last.state).toBe("congested");
    expect(last.targetBitrateBps).toBeLessThan(initialBitrate);
    expect(last.targetWidth).toBeLessThan(1920);

    // Clear network over 6 seconds → AIMD ramps bitrate and resolution smoothly back up!
    for (let t = 2700; t <= 9000; t += 300) {
      last = ctrl.decide(motion, { bufferedBytes: 0, encodeQueueSize: 0, congestionLevel: 0, viewerCount: 1 }, t);
    }
    expect(last.state).toBe("high_motion");
    expect(last.targetBitrateBps).toBeGreaterThan(2_500_000);
    expect(last.targetWidth).toBe(1920);
  });

  test("never drops below 720p floor and keeps low-motion UI apps (Blender/IDE) at native 1080p", () => {
    const ctrl = new AdaptiveController({
      sourceWidth: 1920,
      sourceHeight: 1080,
      targetFps: 60,
      mode: "motion",
      maxBitrateBps: 5_000_000,
    });
    const highMotion = makeAnalysis({ changedTiles: 100, changedRatio: 0.7, meanSad: 25 });
    let last = ctrl.decide(highMotion, { bufferedBytes: 0, encodeQueueSize: 0, congestionLevel: 0, viewerCount: 1 }, 0);
    // Extreme sustained congestion over 5 seconds → stops at 1280×720 floor, never blurry 960×540!
    for (let t = 300; t <= 5100; t += 300) {
      last = ctrl.decide(highMotion, { bufferedBytes: 300_000, encodeQueueSize: 2, congestionLevel: 3, viewerCount: 1 }, t);
    }
    expect(last.targetWidth).toBeGreaterThanOrEqual(1280);
    expect(last.targetHeight).toBeGreaterThanOrEqual(720);

    // Low-motion UI (e.g., Blender / IDE) under mild congestion stays at native 1920×1080!
    const uiCtrl = new AdaptiveController({ sourceWidth: 1920, sourceHeight: 1080, targetFps: 60, mode: "motion" });
    const uiEdit = makeAnalysis({ changedTiles: 12, changedRatio: 0.08, meanSad: 4, edgeScore: 18 });
    let uiDecision = uiCtrl.decide(uiEdit, { bufferedBytes: 0, encodeQueueSize: 0, congestionLevel: 0, viewerCount: 1 }, 0);
    for (let t = 300; t <= 2400; t += 300) {
      uiDecision = uiCtrl.decide(uiEdit, { bufferedBytes: 240_000, encodeQueueSize: 1, congestionLevel: 2, viewerCount: 1 }, t);
    }
    expect(uiDecision.targetWidth).toBe(1920);
    expect(uiDecision.targetHeight).toBe(1080);
  });

  test("paces tiny micro-UI updates to 30 FPS (VFR) and pulls bitrate down when encoder overshoots ceiling", () => {
    const ctrl = new AdaptiveController({
      sourceWidth: 1920,
      sourceHeight: 1080,
      targetFps: 60,
      mode: "motion",
      maxBitrateBps: 2_800_000,
    });
    const clear = { bufferedBytes: 0, encodeQueueSize: 0, congestionLevel: 0 as const, viewerCount: 1 };
    // Frame 0 keyframe
    ctrl.decide(makeAnalysis({ changedTiles: 144, changedRatio: 1, meanSad: 40, sceneCut: true }), clear, 0);

    // Tiny 1-tile micro-UI update (e.g., blinking cursor / hover) → alternates skip/encode (30 FPS VFR!)
    const micro = makeAnalysis({ changedTiles: 2, changedRatio: 2 / 144, meanSad: 0.6 });
    const actions: string[] = [];
    for (let i = 1; i <= 6; i++) {
      actions.push(ctrl.decide(micro, clear, i * 16.67).action);
    }
    expect(actions.filter((a) => a === "skip").length).toBe(3);
    expect(actions.filter((a) => a === "encode").length).toBe(3);

    // Closed-loop overshoot governor: if actualBitrateBps spikes to 8 Mbps (> 2.8 Mbps ceiling), bitrate backs off!
    const motion = makeAnalysis({ changedTiles: 90, changedRatio: 0.62, meanSad: 20 });
    const before = ctrl.decide(motion, { ...clear, actualBitrateBps: 2_000_000 }, 2000).targetBitrateBps;
    let after = before;
    for (let t = 2300; t <= 4400; t += 300) {
      after = ctrl.decide(motion, { ...clear, actualBitrateBps: 8_000_000 }, t).targetBitrateBps;
    }
    expect(after).toBeLessThan(before);
  });

  test("pauses encoding completely when viewerCount is 0 (Dynacast-like zero-upload)", () => {
    const ctrl = new AdaptiveController({ sourceWidth: 1920, sourceHeight: 1080, targetFps: 60, mode: "motion" });
    const d = ctrl.decide(
      makeAnalysis({ changedTiles: 144, changedRatio: 1, meanSad: 50 }),
      { bufferedBytes: 0, encodeQueueSize: 0, congestionLevel: 0, viewerCount: 0 },
      100,
    );
    expect(d.action).toBe("skip");
  });

  test("keeps 30 FPS webcams at full 30 FPS on subtle motion and recovers native 1080p after congestion", () => {
    const ctrl = new AdaptiveController({
      sourceWidth: 1920,
      sourceHeight: 1080,
      targetFps: 30,
      mode: "motion",
      maxBitrateBps: 1_800_000,
      minBitrateBps: 450_000,
    });
    const clear = { bufferedBytes: 0, encodeQueueSize: 0, congestionLevel: 0 as const, viewerCount: 5 };
    ctrl.decide(makeAnalysis({ changedTiles: 144, changedRatio: 1, meanSad: 30, sceneCut: true }), clear, 0);

    // Subtle webcam face movement (< 4% tiles, low SAD) must NEVER halve 30 FPS to 15 FPS
    const subtleFace = makeAnalysis({ changedTiles: 3, changedRatio: 3 / 144, meanSad: 1.0 });
    for (let i = 1; i <= 6; i++) {
      expect(ctrl.decide(subtleFace, clear, i * 33.3).action).toBe("encode");
    }

    // Even if severe congestion steps down resolution on a camera, clearing congestion recovers back to 1080p!
    const active = makeAnalysis({ changedTiles: 80, changedRatio: 0.55, meanSad: 18 });
    const congested = { bufferedBytes: 300_000, encodeQueueSize: 2, congestionLevel: 3 as const, viewerCount: 5 };
    let steppedDown = false;
    for (let t = 500; t <= 4000; t += 300) {
      const d = ctrl.decide(active, congested, t);
      if (d.targetHeight < 1080) steppedDown = true;
    }
    expect(steppedDown).toBe(true);

    let recoveredHeight = 0;
    for (let t = 4500; t <= 12_000; t += 300) {
      recoveredHeight = ctrl.decide(active, clear, t).targetHeight;
    }
    expect(recoveredHeight).toBe(1080);
  });

  test("does not enter a keyframe death spiral when encodeQueueSize saturates during a heavy game", () => {
    const ctrl = new AdaptiveController({
      sourceWidth: 1920,
      sourceHeight: 1080,
      targetFps: 60,
      mode: "motion",
      scalabilityMode: "none",
    });
    const heavyGame = makeAnalysis({ changedTiles: 140, changedRatio: 0.97, meanSad: 28 });
    let forcedKeyFrames = 0;
    let drops = 0;
    let steppedDown = false;
    for (let i = 0; i < 60; i++) {
      const queue = i % 3 === 1 ? 4 : 2;
      const d = ctrl.decide(
        heavyGame,
        { bufferedBytes: 0, encodeQueueSize: queue, congestionLevel: 0, viewerCount: 1 },
        i * 16.67,
      );
      if (d.action === "drop") drops++;
      if (d.action === "encode" && d.keyFrame) forcedKeyFrames++;
      if (d.targetHeight < 1080) steppedDown = true;
    }
    // Previously forced 21 IDR keyframes in 1 second! Should only emit initial keyframe + resolution-step keyframes (<= 4).
    expect(drops).toBeGreaterThan(0);
    expect(steppedDown).toBe(true);
    expect(forcedKeyFrames).toBeLessThanOrEqual(4);
  });
});
