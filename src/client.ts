/**
 * `@furlanetto/hypestream/client`
 *
 * Browser, Electron, and Discord Activity client API for 60 FPS no-WebRTC screen sharing.
 *
 * Quick start:
 * ```ts
 * import { shareScreen, watchScreen } from "@furlanetto/hypestream/client";
 *
 * // Host tab
 * const session = await shareScreen({
 *   url: "ws://localhost:3001/ws?room=demo&name=Alice",
 *   owner: "Alice",
 *   audio: true,
 * });
 *
 * // Viewer tab (or Discord Activity iframe)
 * const viewer = await watchScreen({
 *   url: "ws://localhost:3001/ws?room=demo&name=Bob",
 *   canvas: document.querySelector("canvas")!,
 * });
 * ```
 */

import type { ScreenShareMode } from "@/controller";
import type { StreamSummary } from "@/protocol";
import { HypeStreamPublisher, type PublisherOptions } from "@/publisher";
import { HypeStreamReceiver, type ReceiverOptions, type ReceiverStats } from "@/receiver";

export { ANALYZE_HEIGHT, ANALYZE_TILE_SIZE, ANALYZE_WIDTH, WasmFrameAnalyzer, type FrameAnalysis } from "@/analyzer.wasm";
export {
  captureOpusAudio,
  createOpusSpeaker,
  type CapturedOpusAudio,
  type OpusSpeaker,
  type OpusSpeakerOptions,
} from "@/audio";
export {
  buildEncoderConfig,
  hasWebCodecs,
  probeAudioDecoderCodecs,
  probeDecoderCodecs,
  SCREEN_VIDEO_CODECS,
  selectEncoderCodec,
  type SelectedCodec,
} from "@/codecs";
export {
  AdaptiveController,
  type ControllerOptions,
  type FrameDecision,
  type NetworkFeedback,
  type ScreenShareMode,
} from "@/controller";
export { HypeStreamPublisher, type PublisherOptions, type PublisherStats } from "@/publisher";
export { HypeStreamReceiver, type ReceiverOptions, type ReceiverStats } from "@/receiver";
export { HypeStreamRoomClient, type RoomClientOptions, type WatchStreamOptions } from "@/room-client";
export type {
  RoomParticipant,
  StreamAudioConfig,
  StreamConfigPayload,
  StreamKind,
  StreamStateCode,
  StreamStateName,
  StreamSummary,
} from "@/protocol";

/**
 * Builds a `ws://` or `wss://` relay URL from either a relative path (e.g. `"/api/screen/ws"`,
 * matching `location.host` automatically — ideal for Discord Activity `/` URL mappings) or an
 * absolute `http(s)://` / `ws(s)://` base URL.
 */
export function buildRelayUrl(
  baseOrPath: string,
  params: { room: string; name?: string; token?: string; extra?: Record<string, string> },
): string {
  let base = baseOrPath;
  if (base.startsWith("/")) {
    const proto = globalThis.location?.protocol === "https:" ? "wss:" : "ws:";
    const host = globalThis.location?.host ?? "localhost:3001";
    base = `${proto}//${host}${base}`;
  } else if (base.startsWith("http://") || base.startsWith("https://")) {
    base = base.replace(/^http/, "ws");
  }
  const url = new URL(base);
  url.searchParams.set("room", params.room);
  if (params.name) url.searchParams.set("name", params.name);
  if (params.token) url.searchParams.set("t", params.token);
  if (params.extra) {
    for (const [k, v] of Object.entries(params.extra)) url.searchParams.set(k, v);
  }
  return url.toString();
}

export interface ShareScreenOptions extends Omit<PublisherOptions, "wsUrl" | "source"> {
  /** WebSocket relay URL (e.g. `ws://localhost:3001/ws?room=demo` or from `buildRelayUrl()`). */
  url: string;
  /** Optional existing MediaStream or HTMLCanvasElement; if omitted, prompts `getDisplayMedia()`. */
  source?: MediaStream | HTMLCanvasElement;
  /** Request window/tab audio when opening `getDisplayMedia()` (default: `true`). */
  audio?: boolean;
  /**
   * Controls whole-PC system audio loopback when capturing a full monitor (default: `"exclude"`).
   * Keeping `"exclude"` avoids leaking voice apps like Discord into the screen share; Chrome 141+
   * still captures isolated per-window and per-tab audio cleanly via `windowAudio: "window"`.
   */
  systemAudio?: "include" | "exclude";
  /** Chrome 141+ Windows per-window audio isolation (default: `"window"` when `audio` is true). */
  windowAudio?: "window" | "system" | "exclude";
  /** Ideal capture width when opening `getDisplayMedia()` (default: `1920`). */
  idealWidth?: number;
  /** Ideal capture height when opening `getDisplayMedia()` (default: `1080`). */
  idealHeight?: number;
}

export interface ShareScreenSession {
  /** Underlying HypeStreamPublisher instance. */
  publisher: HypeStreamPublisher;
  /** Captured MediaStream (null when sharing an HTMLCanvasElement). */
  stream: MediaStream | null;
  /** Assigned stream ID inside the room. */
  streamId: number;
  /** Switch between `"motion"` (60 FPS fluid) and `"detail"` (crisp text) live. */
  setMode(mode: ScreenShareMode): void;
  /** Optional simulated bandwidth cap in bps for local testing. */
  setSimulatedCapBps(bps: number | undefined): void;
  /** Stops publishing and releases all captured MediaStream tracks. */
  stop(): void;
}

/**
 * One-call helper to capture the user's screen (or a provided MediaStream/canvas) and stream it at
 * 60 FPS over a HypeStream WebSocket relay without WebRTC.
 */
export async function shareScreen(options: ShareScreenOptions): Promise<ShareScreenSession> {
  const {
    url,
    source: providedSource,
    audio = true,
    systemAudio = "exclude",
    windowAudio,
    idealWidth = 1920,
    idealHeight = 1080,
    onStopped,
    ...rest
  } = options;

  let ownedStream: MediaStream | null = null;
  const displayOpts = {
    video: {
      width: { ideal: idealWidth },
      height: { ideal: idealHeight },
      frameRate: { ideal: rest.targetFps ?? 60 },
    },
    audio: audio
      ? {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          restrictOwnAudio: true,
        }
      : false,
    systemAudio: audio ? systemAudio : "exclude",
    windowAudio: audio ? (windowAudio ?? "window") : "exclude",
    selfBrowserSurface: "exclude",
    surfaceSwitching: "include",
  } as DisplayMediaStreamOptions;
  const source: MediaStream | HTMLCanvasElement =
    providedSource ?? (ownedStream = await navigator.mediaDevices.getDisplayMedia(displayOpts));

  const releaseOwnedTracks = () => {
    if (!ownedStream) return;
    for (const track of ownedStream.getTracks()) track.stop();
    ownedStream = null;
  };

  const publisher = new HypeStreamPublisher({
    ...rest,
    wsUrl: url,
    source,
    onStopped: () => {
      releaseOwnedTracks();
      onStopped?.();
    },
  });

  try {
    await publisher.start();
  } catch (err) {
    releaseOwnedTracks();
    throw err;
  }

  return {
    publisher,
    stream: ownedStream ?? (providedSource instanceof MediaStream ? providedSource : null),
    streamId: publisher.id,
    setMode: (mode) => publisher.setMode(mode),
    setSimulatedCapBps: (bps) => publisher.setSimulatedCapBps(bps),
    stop: () => publisher.stop(),
  };
}

export interface ShareCameraOptions extends Omit<PublisherOptions, "wsUrl" | "source" | "kind"> {
  /** WebSocket relay URL (e.g. `ws://localhost:3001/ws?room=demo` or from `buildRelayUrl()`). */
  url: string;
  /** Optional existing MediaStream; if omitted, calls `getUserMedia()` at 1080p30. */
  source?: MediaStream;
  /** Optional camera `deviceId` to open via `getUserMedia()`. */
  deviceId?: string;
  /** Ideal camera width (default: `1920`). */
  idealWidth?: number;
  /** Ideal camera height (default: `1080`). */
  idealHeight?: number;
  /** Target camera FPS (default: `30`). */
  targetFps?: number;
}

/**
 * One-call helper to capture a webcam at Full HD 1080p 30 FPS and stream it over
 * a HypeStream WebSocket relay without WebRTC.
 */
export async function shareCamera(options: ShareCameraOptions): Promise<ShareScreenSession> {
  const {
    url,
    source: providedSource,
    deviceId,
    idealWidth = 1920,
    idealHeight = 1080,
    targetFps = 30,
    onStopped,
    ...rest
  } = options;

  let ownedStream: MediaStream | null = null;
  const source: MediaStream =
    providedSource ??
    (ownedStream = await navigator.mediaDevices.getUserMedia({
      video: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        width: { ideal: idealWidth },
        height: { ideal: idealHeight },
        frameRate: { ideal: targetFps },
      },
      audio: false,
    }));

  const releaseOwnedTracks = () => {
    if (!ownedStream) return;
    for (const track of ownedStream.getTracks()) track.stop();
    ownedStream = null;
  };

  const publisher = new HypeStreamPublisher({
    ...rest,
    kind: "camera",
    targetFps,
    maxBitrateBps: rest.maxBitrateBps ?? 1_800_000,
    minBitrateBps: rest.minBitrateBps ?? 450_000,
    wsUrl: url,
    source,
    onStopped: () => {
      releaseOwnedTracks();
      onStopped?.();
    },
  });

  try {
    await publisher.start();
  } catch (err) {
    releaseOwnedTracks();
    throw err;
  }

  return {
    publisher,
    stream: ownedStream ?? providedSource ?? null,
    streamId: publisher.id,
    setMode: (mode) => publisher.setMode(mode),
    setSimulatedCapBps: (bps) => publisher.setSimulatedCapBps(bps),
    stop: () => publisher.stop(),
  };
}

export interface WatchScreenOptions extends Omit<ReceiverOptions, "wsUrl"> {
  /** WebSocket relay URL (e.g. `ws://localhost:3001/ws?room=demo` or from `buildRelayUrl()`). */
  url: string;
  /** Auto-subscribe to the first live stream or a specific stream ID (default: `"first"`). */
  autoWatch?: number | "first" | false;
  /** Called whenever the list of live streams in the room changes. */
  onRoomState?: (streams: StreamSummary[], viewers: number) => void;
  /** Called once per second with live FPS, resolution, bitrate, lag, and codec stats. */
  onStats?: (stats: ReceiverStats) => void;
}

export interface WatchScreenSession {
  /** Underlying HypeStreamReceiver instance. */
  receiver: HypeStreamReceiver;
  /** Subscribe to a specific stream ID in the room. */
  watch(streamId: number): void;
  /** Unsubscribe from the active stream (saves bandwidth immediately). */
  unwatch(): void;
  /** Set playback audio volume (0 to 2, where 1 = 100%). */
  setVolume(volume: number): void;
  /** Resume AudioContext playback (call inside a user click gesture). */
  resumeAudio(): Promise<void>;
  /** Disconnect from the relay and close decoders. */
  stop(): void;
}

/**
 * One-call helper to connect to a HypeStream WebSocket relay and render live 60 FPS video onto a
 * `<canvas>` element without WebRTC.
 */
export async function watchScreen(options: WatchScreenOptions): Promise<WatchScreenSession> {
  const { url, autoWatch = "first", ...rest } = options;
  const receiver = new HypeStreamReceiver({
    ...rest,
    wsUrl: url,
    autoWatchStreamId: autoWatch === false ? undefined : autoWatch,
  });
  await receiver.connect();
  return {
    receiver,
    watch: (streamId) => receiver.watch(streamId),
    unwatch: () => receiver.unwatch(),
    setVolume: (v) => receiver.setVolume(v),
    resumeAudio: () => receiver.resumeAudio(),
    stop: () => receiver.stop(),
  };
}
