/**
 * WebCodecs codec negotiation for 1080p60 screen sharing without WebRTC.
 *
 * Preferences:
 *   1. VP9 Profile 0 Level 4.1 (`vp09.00.41.08`) with L1T2/L1T3 temporal scalability —
 *      outstanding compression on screen text/UI + universally supported in Chromium/Electron/Discord.
 *   2. H.264 High Profile Level 4.2 (`avc1.64002A`, Annex-B) — hardware-accelerated on most GPUs.
 *   3. H.264 Constrained Baseline Level 4.2 (`avc1.42E02A`, Annex-B) — broad hardware fallback.
 *   4. VP8 (`vp8`) — universal fallback.
 */

export interface SelectedCodec {
  codec: string;
  scalabilityMode: "L1T3" | "L1T2" | "none";
  hardwareAcceleration: HardwareAcceleration;
}

/** Ordered codec candidates supporting up to 1920×1080 @ 60 fps.
 *  VP9 and VP8 come first because they are royalty-free and built into 100% of Discord Desktop builds
 *  (Windows, macOS, and Linux Electron) as well as all modern browsers, avoiding Linux H.264 decoder
 *  failures. Live viewer codec negotiation still allows switching if any client needs another codec. */
export const SCREEN_VIDEO_CODECS = [
  "vp09.00.41.08",
  "vp8",
  "avc1.42E02A",
  "avc1.64002A",
] as const;

export function buildEncoderConfig(opts: {
  codec: string;
  width: number;
  height: number;
  bitrate: number;
  framerate: number;
  scalabilityMode: "L1T3" | "L1T2" | "none";
  hardwareAcceleration?: HardwareAcceleration;
}): VideoEncoderConfig {
  const cfg: VideoEncoderConfig = {
    codec: opts.codec,
    width: opts.width,
    height: opts.height,
    bitrate: opts.bitrate,
    framerate: opts.framerate,
    latencyMode: "realtime",
    // Constant bitrate mode prevents libvpx VP9 VBR from bursting 2x–3x past the configured ceiling.
    bitrateMode: "constant",
    hardwareAcceleration: opts.hardwareAcceleration ?? "no-preference",
  };
  if (opts.scalabilityMode !== "none") {
    cfg.scalabilityMode = opts.scalabilityMode;
  }
  if (opts.codec.startsWith("avc1")) {
    cfg.avc = { format: "annexb" };
  }
  return cfg;
}

/** Probes which video codecs this browser can decode at 1080p60 (for viewer HELLO). */
export async function probeDecoderCodecs(width = 1920, height = 1080): Promise<string[]> {
  if (typeof VideoDecoder !== "function") return [];
  const supported: string[] = [];
  for (const codec of SCREEN_VIDEO_CODECS) {
    const res = await VideoDecoder.isConfigSupported({ codec, codedWidth: width, codedHeight: height }).catch(() => null);
    if (res?.supported) supported.push(codec);
  }
  return supported;
}

/** Probes which audio codecs this browser can decode (for viewer HELLO). */
export async function probeAudioDecoderCodecs(): Promise<string[]> {
  if (typeof AudioDecoder !== "function") return [];
  const res = await AudioDecoder.isConfigSupported({
    codec: "opus",
    sampleRate: 48000,
    numberOfChannels: 2,
  }).catch(() => null);
  return res?.supported ? ["opus"] : [];
}

/**
 * Picks the best common encoder codec + temporal scalability mode supported by this publisher
 * and (optionally) by a set of viewer-advertised codecs.
 */
export async function selectEncoderCodec(opts: {
  width: number;
  height: number;
  framerate: number;
  bitrate: number;
  viewerCodecs?: readonly string[];
  preferredCodec?: string;
}): Promise<SelectedCodec | null> {
  if (typeof VideoEncoder !== "function") return null;
  const candidates: string[] = [];
  if (opts.preferredCodec) candidates.push(opts.preferredCodec);
  for (const c of SCREEN_VIDEO_CODECS) {
    if (!candidates.includes(c)) candidates.push(c);
  }
  const allowed = opts.viewerCodecs?.length ? candidates.filter((c) => opts.viewerCodecs!.includes(c)) : candidates;

  // Pass 1: Prefer dedicated hardware encoders (NVENC/AMF/QuickSync) across all allowed codecs so heavy games
  // don't starve CPU software encoders. VP9 hardware is tried first (universal decode on Linux/Windows/macOS),
  // followed by H.264 hardware (NVENC/AMF/QSV) and VP8 hardware. If a viewer can't decode H.264 at runtime,
  // ScreenRelay's live codec_caps negotiation seamlessly switches to VP9/VP8.
  // Pass 2: Fall back to default/software encoders (`no-preference`) in VP9 → VP8 → H.264 order.
  const hwOrder = ["vp09.00.41.08", "avc1.42E02A", "avc1.64002A", "vp8"];
  const pass1 = allowed.slice().sort((a, b) => {
    const ia = hwOrder.indexOf(a);
    const ib = hwOrder.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  const passes: { list: string[]; hw: HardwareAcceleration }[] = [
    { list: pass1, hw: "prefer-hardware" },
    { list: allowed, hw: "no-preference" },
  ];

  for (const { list, hw } of passes) {
    for (const codec of list) {
      for (const scalabilityMode of ["L1T2", "none"] as const) {
        const cfg = buildEncoderConfig({
          codec,
          width: opts.width,
          height: opts.height,
          bitrate: opts.bitrate,
          framerate: opts.framerate,
          scalabilityMode,
          hardwareAcceleration: hw,
        });
        const support = await VideoEncoder.isConfigSupported(cfg).catch(() => null);
        if (support?.supported) {
          return { codec, scalabilityMode, hardwareAcceleration: hw };
        }
      }
    }
  }
  return null;
}

export const hasWebCodecs = (): boolean =>
  typeof VideoEncoder === "function" && typeof VideoDecoder === "function" && typeof VideoFrame === "function";
