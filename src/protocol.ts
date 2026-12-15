/**
 * Compact binary wire protocol for HypeStream (no-WebRTC 60 FPS screensharing over WebSocket).
 * Shared by the browser publisher/receiver and the Bun relay server (`server/screen-relay.ts`).
 *
 * Hot-path packets (VIDEO, AUDIO, HEARTBEAT, TELEMETRY, KEY_REQ, WATCH) are pure fixed-header
 * binary frames with zero JSON and zero Base64 overhead.
 */

export const PKT_HELLO = 0x01;
export const PKT_CONFIG = 0x02;
export const PKT_VIDEO = 0x03;
export const PKT_AUDIO = 0x04;
export const PKT_KEY_REQ = 0x05;
export const PKT_TELEMETRY = 0x06;
export const PKT_HEARTBEAT = 0x07;
export const PKT_ROOM_STATE = 0x08;
export const PKT_WATCH = 0x09;
export const PKT_BYE = 0x0a;
export const PKT_CODEC_CAPS = 0x0b;

/** Bit flags carried in VIDEO packet byte 1. */
export const VIDEO_FLAG_KEY = 1 << 0;
export const VIDEO_FLAG_LAYER_SHIFT = 1;
export const VIDEO_FLAG_LAYER_MASK = 0b11 << VIDEO_FLAG_LAYER_SHIFT;
export const VIDEO_FLAG_REFINEMENT = 1 << 3;
export const VIDEO_FLAG_SCENE_CUT = 1 << 4;

/** Fixed byte lengths of binary headers. */
export const VIDEO_HEADER_BYTES = 15;
export const AUDIO_HEADER_BYTES = 9;
export const HEARTBEAT_BYTES = 8;
export const TELEMETRY_BYTES = 10;
export const KEY_REQ_BYTES = 3;
export const WATCH_BYTES = 4;
export const BYE_BYTES = 3;

export type StreamStateCode = 0 | 1 | 2 | 3 | 4;
export const STATE_STATIC: StreamStateCode = 0;
export const STATE_REFINING: StreamStateCode = 1;
export const STATE_LOW_MOTION: StreamStateCode = 2;
export const STATE_HIGH_MOTION: StreamStateCode = 3;
export const STATE_CONGESTED: StreamStateCode = 4;

export type StreamStateName = "static" | "refining" | "low_motion" | "high_motion" | "congested";

export const STATE_NAMES: Record<StreamStateCode, StreamStateName> = {
  0: "static",
  1: "refining",
  2: "low_motion",
  3: "high_motion",
  4: "congested",
};

export const STATE_CODES: Record<StreamStateName, StreamStateCode> = {
  static: 0,
  refining: 1,
  low_motion: 2,
  high_motion: 3,
  congested: 4,
};

export type StreamKind = "screen" | "camera";

export interface RoomParticipant {
  name: string;
  avatar?: string;
}

export interface StreamAudioConfig {
  codec: "opus";
  sampleRate: number;
  numberOfChannels: number;
}

export interface StreamConfigPayload {
  streamId: number;
  codec: string;
  width: number;
  height: number;
  fps: number;
  scalabilityMode: "L1T3" | "L1T2" | "none";
  mode: "motion" | "detail";
  kind?: StreamKind;
  owner: string;
  label?: string;
  audio: StreamAudioConfig | null;
}

export interface StreamSummary {
  streamId: number;
  owner: string;
  label: string;
  kind?: StreamKind;
  codec: string;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  viewers: number;
}

export type WirePacket =
  | {
      t: "hello";
      codecs: string[];
      audio: string[];
      maxWidth: number;
      maxHeight: number;
      name: string;
      avatar?: string;
    }
  | {
      t: "config";
      config: StreamConfigPayload;
    }
  | {
      t: "video";
      streamId: number;
      seq: number;
      timestampMs: number;
      width: number;
      height: number;
      quality: number;
      key: boolean;
      temporalLayer: 0 | 1 | 2;
      refinement: boolean;
      sceneCut: boolean;
      data: Uint8Array;
    }
  | {
      t: "audio";
      streamId: number;
      seq: number;
      timestampMs: number;
      data: Uint8Array;
    }
  | {
      t: "key_req";
      streamId: number;
    }
  | {
      t: "telemetry";
      streamId: number;
      viewerCount: number;
      congestionLevel: 0 | 1 | 2 | 3;
      minViewerKbps: number;
      avgLagMs: number;
    }
  | {
      t: "heartbeat";
      streamId: number;
      timestampMs: number;
      state: StreamStateCode;
    }
  | {
      t: "room_state";
      streams: StreamSummary[];
      viewers: number;
      participants?: RoomParticipant[];
    }
  | {
      t: "watch";
      streamId: number;
      watch: boolean;
    }
  | {
      t: "bye";
      streamId: number;
    }
  | {
      t: "codec_caps";
      streamId: number;
      codecs: string[];
    };

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function encodeJsonPacket(type: number, value: unknown): Uint8Array<ArrayBuffer> {
  const body = textEnc.encode(JSON.stringify(value));
  const out = new Uint8Array(1 + body.length);
  out[0] = type;
  out.set(body, 1);
  return out;
}

function decodeJsonBody(buf: Uint8Array): unknown {
  try {
    return JSON.parse(textDec.decode(buf.subarray(1)));
  } catch {
    return null;
  }
}

export function encodePacket(pkt: WirePacket): Uint8Array<ArrayBuffer> {
  switch (pkt.t) {
    case "hello":
      return encodeJsonPacket(PKT_HELLO, {
        codecs: pkt.codecs,
        audio: pkt.audio,
        maxWidth: pkt.maxWidth,
        maxHeight: pkt.maxHeight,
        name: pkt.name,
        ...(pkt.avatar ? { avatar: pkt.avatar } : {}),
      });
    case "config":
      return encodeJsonPacket(PKT_CONFIG, pkt.config);
    case "room_state":
      return encodeJsonPacket(PKT_ROOM_STATE, {
        streams: pkt.streams,
        viewers: pkt.viewers,
        ...(pkt.participants ? { participants: pkt.participants } : {}),
      });
    case "video": {
      const out = new Uint8Array(VIDEO_HEADER_BYTES + pkt.data.byteLength);
      const view = new DataView(out.buffer);
      let flags = (pkt.temporalLayer & 0b11) << VIDEO_FLAG_LAYER_SHIFT;
      if (pkt.key) flags |= VIDEO_FLAG_KEY;
      if (pkt.refinement) flags |= VIDEO_FLAG_REFINEMENT;
      if (pkt.sceneCut) flags |= VIDEO_FLAG_SCENE_CUT;
      out[0] = PKT_VIDEO;
      out[1] = flags;
      view.setUint16(2, pkt.streamId & 0xffff);
      view.setUint16(4, pkt.seq & 0xffff);
      view.setUint32(6, pkt.timestampMs >>> 0);
      view.setUint16(10, pkt.width & 0xffff);
      view.setUint16(12, pkt.height & 0xffff);
      out[14] = Math.max(0, Math.min(100, Math.round(pkt.quality)));
      out.set(pkt.data, VIDEO_HEADER_BYTES);
      return out;
    }
    case "audio": {
      const out = new Uint8Array(AUDIO_HEADER_BYTES + pkt.data.byteLength);
      const view = new DataView(out.buffer);
      out[0] = PKT_AUDIO;
      view.setUint16(1, pkt.streamId & 0xffff);
      view.setUint16(3, pkt.seq & 0xffff);
      view.setUint32(5, pkt.timestampMs >>> 0);
      out.set(pkt.data, AUDIO_HEADER_BYTES);
      return out;
    }
    case "key_req": {
      const out = new Uint8Array(KEY_REQ_BYTES);
      out[0] = PKT_KEY_REQ;
      new DataView(out.buffer).setUint16(1, pkt.streamId & 0xffff);
      return out;
    }
    case "telemetry": {
      const out = new Uint8Array(TELEMETRY_BYTES);
      const view = new DataView(out.buffer);
      out[0] = PKT_TELEMETRY;
      view.setUint16(1, pkt.streamId & 0xffff);
      view.setUint16(3, Math.max(0, Math.min(65535, pkt.viewerCount)));
      out[5] = pkt.congestionLevel & 0b11;
      view.setUint16(6, Math.max(0, Math.min(65535, Math.round(pkt.minViewerKbps))));
      view.setUint16(8, Math.max(0, Math.min(65535, Math.round(pkt.avgLagMs))));
      return out;
    }
    case "heartbeat": {
      const out = new Uint8Array(HEARTBEAT_BYTES);
      const view = new DataView(out.buffer);
      out[0] = PKT_HEARTBEAT;
      view.setUint16(1, pkt.streamId & 0xffff);
      view.setUint32(3, pkt.timestampMs >>> 0);
      out[7] = pkt.state;
      return out;
    }
    case "watch": {
      const out = new Uint8Array(WATCH_BYTES);
      out[0] = PKT_WATCH;
      new DataView(out.buffer).setUint16(1, pkt.streamId & 0xffff);
      out[3] = pkt.watch ? 1 : 0;
      return out;
    }
    case "bye": {
      const out = new Uint8Array(BYE_BYTES);
      out[0] = PKT_BYE;
      new DataView(out.buffer).setUint16(1, pkt.streamId & 0xffff);
      return out;
    }
    case "codec_caps":
      return encodeJsonPacket(PKT_CODEC_CAPS, { streamId: pkt.streamId, codecs: pkt.codecs });
  }
}

export function decodePacket(buf: Uint8Array): WirePacket | null {
  if (buf.byteLength < 1) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  switch (buf[0]) {
    case PKT_HELLO: {
      const body = decodeJsonBody(buf) as Record<string, unknown> | null;
      if (!body || !Array.isArray(body.codecs) || !Array.isArray(body.audio)) return null;
      return {
        t: "hello",
        codecs: body.codecs.filter((c): c is string => typeof c === "string"),
        audio: body.audio.filter((c): c is string => typeof c === "string"),
        maxWidth: typeof body.maxWidth === "number" ? body.maxWidth : 1920,
        maxHeight: typeof body.maxHeight === "number" ? body.maxHeight : 1080,
        name: typeof body.name === "string" ? body.name : "Viewer",
        ...(typeof body.avatar === "string" && body.avatar ? { avatar: body.avatar } : {}),
      };
    }
    case PKT_CONFIG: {
      const body = decodeJsonBody(buf) as Partial<StreamConfigPayload> | null;
      if (!body || typeof body.codec !== "string" || typeof body.streamId !== "number") return null;
      return {
        t: "config",
        config: {
          streamId: body.streamId,
          codec: body.codec,
          width: typeof body.width === "number" ? body.width : 1920,
          height: typeof body.height === "number" ? body.height : 1080,
          fps: typeof body.fps === "number" ? body.fps : 60,
          scalabilityMode: body.scalabilityMode ?? "none",
          mode: body.mode === "detail" ? "detail" : "motion",
          ...(body.kind === "camera" || body.kind === "screen" ? { kind: body.kind } : {}),
          owner: typeof body.owner === "string" ? body.owner : "Host",
          label: typeof body.label === "string" ? body.label : undefined,
          audio: body.audio ?? null,
        },
      };
    }
    case PKT_ROOM_STATE: {
      const body = decodeJsonBody(buf) as {
        streams?: StreamSummary[];
        viewers?: number;
        participants?: RoomParticipant[];
      } | null;
      if (!body || !Array.isArray(body.streams)) return null;
      const participants = Array.isArray(body.participants)
        ? body.participants.filter((p): p is RoomParticipant => !!p && typeof p.name === "string")
        : undefined;
      return {
        t: "room_state",
        streams: body.streams,
        viewers: typeof body.viewers === "number" ? body.viewers : 0,
        ...(participants ? { participants } : {}),
      };
    }
    case PKT_VIDEO: {
      if (buf.byteLength < VIDEO_HEADER_BYTES) return null;
      const flags = buf[1]!;
      const layer = ((flags & VIDEO_FLAG_LAYER_MASK) >> VIDEO_FLAG_LAYER_SHIFT) as 0 | 1 | 2;
      return {
        t: "video",
        key: (flags & VIDEO_FLAG_KEY) !== 0,
        temporalLayer: layer > 2 ? 2 : layer,
        refinement: (flags & VIDEO_FLAG_REFINEMENT) !== 0,
        sceneCut: (flags & VIDEO_FLAG_SCENE_CUT) !== 0,
        streamId: view.getUint16(2),
        seq: view.getUint16(4),
        timestampMs: view.getUint32(6),
        width: view.getUint16(10),
        height: view.getUint16(12),
        quality: buf[14]!,
        data: buf.subarray(VIDEO_HEADER_BYTES),
      };
    }
    case PKT_AUDIO: {
      if (buf.byteLength < AUDIO_HEADER_BYTES) return null;
      return {
        t: "audio",
        streamId: view.getUint16(1),
        seq: view.getUint16(3),
        timestampMs: view.getUint32(5),
        data: buf.subarray(AUDIO_HEADER_BYTES),
      };
    }
    case PKT_KEY_REQ:
      return buf.byteLength < KEY_REQ_BYTES ? null : { t: "key_req", streamId: view.getUint16(1) };
    case PKT_TELEMETRY: {
      if (buf.byteLength < TELEMETRY_BYTES) return null;
      const congestion = (buf[5]! & 0b11) as 0 | 1 | 2 | 3;
      return {
        t: "telemetry",
        streamId: view.getUint16(1),
        viewerCount: view.getUint16(3),
        congestionLevel: congestion,
        minViewerKbps: view.getUint16(6),
        avgLagMs: view.getUint16(8),
      };
    }
    case PKT_HEARTBEAT: {
      if (buf.byteLength < HEARTBEAT_BYTES) return null;
      const state = Math.min(4, buf[7]!) as StreamStateCode;
      return {
        t: "heartbeat",
        streamId: view.getUint16(1),
        timestampMs: view.getUint32(3),
        state,
      };
    }
    case PKT_WATCH:
      return buf.byteLength < WATCH_BYTES ? null : { t: "watch", streamId: view.getUint16(1), watch: buf[3] === 1 };
    case PKT_BYE:
      return buf.byteLength < BYE_BYTES ? null : { t: "bye", streamId: view.getUint16(1) };
    case PKT_CODEC_CAPS: {
      const body = decodeJsonBody(buf) as { streamId?: unknown; codecs?: unknown } | null;
      if (!body || typeof body.streamId !== "number" || !Array.isArray(body.codecs)) return null;
      return {
        t: "codec_caps",
        streamId: body.streamId,
        codecs: body.codecs.filter((c): c is string => typeof c === "string"),
      };
    }
    default:
      return null;
  }
}

/** Zero-copy hot-path inspection helpers used by the Bun WebSocket relay server. */
export const peekPacketType = (buf: Uint8Array): number => (buf.byteLength > 0 ? buf[0]! : 0);

export const peekVideoKey = (buf: Uint8Array): boolean =>
  buf.byteLength >= VIDEO_HEADER_BYTES && buf[0] === PKT_VIDEO && (buf[1]! & VIDEO_FLAG_KEY) !== 0;

export const peekVideoTemporalLayer = (buf: Uint8Array): 0 | 1 | 2 => {
  if (buf.byteLength < 2 || buf[0] !== PKT_VIDEO) return 0;
  const layer = (buf[1]! & VIDEO_FLAG_LAYER_MASK) >> VIDEO_FLAG_LAYER_SHIFT;
  return (layer > 2 ? 2 : layer) as 0 | 1 | 2;
};

export const peekVideoStreamId = (buf: Uint8Array): number =>
  buf.byteLength >= 4 && buf[0] === PKT_VIDEO ? ((buf[2]! << 8) | buf[3]!) : 0;

export const peekAudioStreamId = (buf: Uint8Array): number =>
  buf.byteLength >= 3 && buf[0] === PKT_AUDIO ? ((buf[1]! << 8) | buf[2]!) : 0;

export const peekHeartbeatStreamId = (buf: Uint8Array): number =>
  buf.byteLength >= 3 && buf[0] === PKT_HEARTBEAT ? ((buf[1]! << 8) | buf[2]!) : 0;

/** Wall-clock ms as an unsigned 32-bit integer (wraps every ~49.7 days, ideal for lag deltas). */
export const nowStampMs = (): number => Math.round(performance.timeOrigin + performance.now()) >>> 0;

/** Signed-safe wrapped delta between two u32 ms timestamps (clamped >= 0 for same-clock comparisons). */
export function lagMsFromStamp(nowMs: number, sentMs: number): number {
  const diff = (nowMs - sentMs) >>> 0;
  return diff > 0x7fffffff ? 0 : diff;
}

/** Signed 32-bit wrapped delta (nowMs - sentMs) in ms; handles cross-machine clock skew in either direction. */
export const signedStampDeltaMs = (nowMs: number, sentMs: number): number => (nowMs - sentMs) | 0;
