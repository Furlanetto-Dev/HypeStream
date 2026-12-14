import { describe, expect, test } from "bun:test";
import { ANALYZE_HEIGHT, ANALYZE_TILE_SIZE, ANALYZE_WIDTH, WasmFrameAnalyzer } from "@/analyzer.wasm";

function makeSolidFrame(r: number, g: number, b: number, w = ANALYZE_WIDTH, h = ANALYZE_HEIGHT): Uint8Array {
  const buf = new Uint8Array(w * h * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  return buf;
}

describe("WebAssembly frame analyzer", () => {
  test("embedded WebAssembly bytecode passes WebAssembly.validate()", () => {
    expect(WasmFrameAnalyzer.isValidBinary()).toBe(true);
    expect(WasmFrameAnalyzer.binarySizeBytes).toBeGreaterThan(200);
    expect(WasmFrameAnalyzer.binarySizeBytes).toBeLessThan(2048);
  });

  test("detects static frames, partial dirty tiles, high-edge text, and scene cuts", async () => {
    const analyzer = await WasmFrameAnalyzer.create(ANALYZE_WIDTH, ANALYZE_HEIGHT, ANALYZE_TILE_SIZE);

    // Frame 0: always triggers sceneCut & full dirty ratio for IDR keyframe
    const dark = makeSolidFrame(20, 20, 24);
    const f0 = analyzer.analyze(dark);
    expect(f0.usedWasm).toBe(true);
    expect(f0.totalTiles).toBe(144);
    expect(f0.changedTiles).toBe(144);
    expect(f0.sceneCut).toBe(true);

    // Frame 1: identical frame → 0 changed tiles!
    const f1 = analyzer.analyze(dark);
    expect(f1.changedTiles).toBe(0);
    expect(f1.changedRatio).toBe(0);
    expect(f1.meanSad).toBe(0);
    expect(f1.sceneCut).toBe(false);

    // Frame 2: paint exactly 1 tile (10×10 at top-left) bright white (simulates blinking cursor / small widget)
    const partial = dark.slice();
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 10; x++) {
        const off = (y * ANALYZE_WIDTH + x) * 4;
        partial[off] = 240;
        partial[off + 1] = 240;
        partial[off + 2] = 240;
      }
    }
    const f2 = analyzer.analyze(partial);
    expect(f2.changedTiles).toBe(1);
    expect(f2.changedRatio).toBeCloseTo(1 / 144, 5);
    expect(f2.sceneCut).toBe(false);

    // Frame 3: full scene cut to bright white (tile 0 was already 240,240,240 so 143 of 144 tiles change)
    const bright = makeSolidFrame(240, 240, 245);
    const f3 = analyzer.analyze(bright);
    expect(f3.changedTiles).toBe(143);
    expect(f3.changedRatio).toBeCloseTo(143 / 144, 5);
    expect(f3.sceneCut).toBe(true);

    // Frame 4: checkerboard high-frequency text/UI pattern → high edgeScore
    const textPattern = new Uint8Array(ANALYZE_WIDTH * ANALYZE_HEIGHT * 4);
    for (let y = 0; y < ANALYZE_HEIGHT; y++) {
      for (let x = 0; x < ANALYZE_WIDTH; x++) {
        const v = (x & 1) === 0 ? 230 : 25;
        const off = (y * ANALYZE_WIDTH + x) * 4;
        textPattern[off] = v;
        textPattern[off + 1] = v;
        textPattern[off + 2] = v;
        textPattern[off + 3] = 255;
      }
    }
    const f4 = analyzer.analyze(textPattern);
    expect(f4.edgeScore).toBeGreaterThan(150);
  });

  test("computes exact PSNR via WASM SSE kernel", async () => {
    const analyzer = await WasmFrameAnalyzer.create();
    const a = makeSolidFrame(100, 100, 100);
    const b = makeSolidFrame(100, 100, 100);
    expect(analyzer.psnr(a, b)).toBe(60); // identical → lossless cap

    // Shift every channel by +10 → MSE = 100 → PSNR = 10 * log10(255^2 / 100) ≈ 28.1308 dB
    const c = makeSolidFrame(110, 110, 110);
    const expected = 10 * Math.log10((255 * 255) / 100);
    expect(analyzer.psnr(a, c)).toBeCloseTo(expected, 3);
  });

  test("executes 160×90 frame analysis well under 1 ms per frame", async () => {
    const analyzer = await WasmFrameAnalyzer.create();
    const a = makeSolidFrame(30, 40, 50);
    const b = makeSolidFrame(60, 70, 80);
    // Warm up JIT
    for (let i = 0; i < 20; i++) analyzer.analyze(i % 2 === 0 ? a : b);

    const t0 = performance.now();
    const runs = 120;
    for (let i = 0; i < runs; i++) analyzer.analyze(i % 2 === 0 ? a : b);
    const avgMs = (performance.now() - t0) / runs;
    expect(avgMs).toBeLessThan(1.0);
  });
});
