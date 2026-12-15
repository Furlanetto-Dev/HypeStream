/**
 * HypeStream Bun WebSocket Screen Relay (`server/screen-relay.ts`).
 *
 * Zero extra infrastructure, zero extra ports, zero WebRTC: mounts directly inside HypeMeet's
 * existing Bun HTTP server at `/api/screen/ws` (riding Discord Activity's existing `/` URL mapping).
 *
 * Key data-efficiency & 60 FPS reliability features:
 *   - Zero-copy binary fan-out: forwards raw encoded VIDEO/AUDIO buffers without re-encoding or parsing.
 *   - Opt-in Dynacast gating: tracks exact subscriber count per stream; when 0 viewers are watching,
 *     notifies publisher (`viewerCount = 0`) so publisher pauses encoding completely (0 bytes uploaded).
 *   - Per-viewer Temporal Layer Shedding (L1T2 / L1T3):
 *       * buffered < 128 KB  → forward all layers (60 FPS)
 *       * 128 KB – 384 KB    → drop T2 (30 FPS, zero reference breakage, no keyframe needed!)
 *       * 384 KB – 768 KB    → drop T1 + T2 (15 FPS, zero reference breakage!)
 *       * > 768 KB           → skip until next IDR keyframe + send rate-limited KEY_REQ!
 *   - Late-joiner instant start: caches each stream's latest CONFIG packet and sends a single
 *     debounced KEY_REQ when a new viewer subscribes.
 *   - Closed-loop telemetry: aggregates viewer count, worst congestion level, and lag back to the
 *     publisher so its AIMD controller adapts bitrate & resolution over time.
 */

import {
  decodePacket,
  encodePacket,
  peekAudioStreamId,
  peekHeartbeatStreamId,
  peekPacketType,
  peekVideoKey,
  peekVideoStreamId,
  peekVideoTemporalLayer,
  PKT_AUDIO,
  PKT_HEARTBEAT,
  PKT_VIDEO,
  type RoomParticipant,
  type StreamConfigPayload,
  type StreamSummary,
} from "@/protocol";

export interface RelaySocket {
  send(data: Uint8Array): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount(): number;
}

export const MAX_RELAY_PACKET = 2 * 1024 * 1024; // 2 MB hard safety ceiling
export const SHED_T2_BYTES = 64 * 1024; // Drop T2 (60 → 30 fps) at ~250 ms backlog without breaking refs
export const SHED_T1_BYTES = 160 * 1024; // Drop T1+T2 (30 → 15 fps) at ~600 ms backlog without breaking refs
export const SKIP_ALL_BYTES = 280 * 1024; // Severe backlog (~1 s): discard old deltas and snap to next IDR keyframe!
const KEY_REQ_COOLDOWN_MS = 450;

interface ViewerState {
  ws: RelaySocket;
  name: string;
  avatar?: string;
  codecs: string[];
  watching: Set<number>;
  /** Per-stream severe-congestion skip flag (waiting for next IDR keyframe). */
  skipping: Map<number, boolean>;
  /** Timestamp when skipping started or last re-requested a keyframe (prevents permanent skipping deadlock). */
  skippingSince: Map<number, number>;
  /** Last telemetry reported by this viewer per stream. */
  lastCongestion: Map<number, 0 | 1 | 2 | 3>;
  lastLagMs: Map<number, number>;
  lastKbps: Map<number, number>;
}

interface PublishedStream {
  streamId: number;
  publisher: RelaySocket;
  configRaw: Uint8Array;
  config: StreamConfigPayload;
  subscribers: Set<ViewerState>;
  lastKeyReqMs: number;
  droppedEnhancementFrames: number;
  droppedSevereFrames: number;
}

interface RoomBucket {
  code: string;
  clients: Map<RelaySocket, ViewerState>;
  streams: Map<number, PublishedStream>;
  nextStreamId: number;
}

export interface RelayMetrics {
  rooms: number;
  clients: number;
  streams: number;
  videoPacketsForwarded: number;
  videoBytesForwarded: number;
  enhancementFramesShed: number;
  severeFramesDropped: number;
}

export class ScreenRelay {
  private rooms = new Map<string, RoomBucket>();
  private socketRoom = new Map<RelaySocket, RoomBucket>();
  private metrics: RelayMetrics = {
    rooms: 0,
    clients: 0,
    streams: 0,
    videoPacketsForwarded: 0,
    videoBytesForwarded: 0,
    enhancementFramesShed: 0,
    severeFramesDropped: 0,
  };

  constructor(private now: () => number = () => Date.now()) {}

  getStats(): RelayMetrics {
    let clients = 0;
    let streams = 0;
    for (const r of this.rooms.values()) {
      clients += r.clients.size;
      streams += r.streams.size;
    }
    return { ...this.metrics, rooms: this.rooms.size, clients, streams };
  }

  open(ws: RelaySocket, roomCode: string, name = "Guest"): void {
    const code = roomCode.trim().toUpperCase() || "DEFAULT";
    let room = this.rooms.get(code);
    if (!room) {
      room = { code, clients: new Map(), streams: new Map(), nextStreamId: 1 };
      this.rooms.set(code, room);
    }
    const viewer: ViewerState = {
      ws,
      name,
      codecs: [],
      watching: new Set(),
      skipping: new Map(),
      skippingSince: new Map(),
      lastCongestion: new Map(),
      lastLagMs: new Map(),
      lastKbps: new Map(),
    };
    room.clients.set(ws, viewer);
    this.socketRoom.set(ws, room);
    this.broadcastRoomState(room);
  }

  message(ws: RelaySocket, data: string | Uint8Array): void {
    if (typeof data === "string" || data.byteLength === 0 || data.byteLength > MAX_RELAY_PACKET) return;
    const room = this.socketRoom.get(ws);
    if (!room) return;
    const client = room.clients.get(ws);
    if (!client) return;

    const type = peekPacketType(data);

    // Hot path 1: VIDEO packet — zero JSON, zero payload copy!
    if (type === PKT_VIDEO) {
      const streamId = peekVideoStreamId(data);
      const stream = room.streams.get(streamId);
      if (!stream || stream.publisher !== ws) return;
      this.fanoutVideo(stream, data);
      return;
    }

    // Hot path 2: AUDIO packet — zero-copy forward to non-skipping subscribers.
    if (type === PKT_AUDIO) {
      const streamId = peekAudioStreamId(data);
      const stream = room.streams.get(streamId);
      if (!stream || stream.publisher !== ws) return;
      for (const sub of stream.subscribers) {
        if (sub.skipping.get(streamId)) continue;
        if (sub.ws.getBufferedAmount() > SKIP_ALL_BYTES) continue;
        sub.ws.send(data);
      }
      return;
    }

    // Hot path 3: HEARTBEAT packet — forward to subscribers so lag/static state stays live.
    if (type === PKT_HEARTBEAT) {
      const streamId = peekHeartbeatStreamId(data);
      const stream = room.streams.get(streamId);
      if (!stream || stream.publisher !== ws) return;
      for (const sub of stream.subscribers) sub.ws.send(data);
      return;
    }

    // Control plane packets
    const pkt = decodePacket(data);
    if (!pkt) return;

    switch (pkt.t) {
      case "hello": {
        client.codecs = pkt.codecs;
        let profileChanged = false;
        if (pkt.name && pkt.name !== client.name) {
          client.name = pkt.name;
          profileChanged = true;
        }
        if (pkt.avatar && pkt.avatar !== client.avatar) {
          client.avatar = pkt.avatar;
          profileChanged = true;
        }
        // Re-negotiate common codecs for any stream this client is currently watching (handles runtime fallback!).
        for (const sid of client.watching) {
          const stream = room.streams.get(sid);
          if (stream) this.sendCodecCapsToPublisher(stream);
        }
        if (profileChanged) {
          this.broadcastRoomState(room);
        } else {
          this.sendRoomState(room, ws);
        }
        break;
      }
      case "config": {
        const sid = pkt.config.streamId;
        const existing = room.streams.get(sid);
        if (existing && existing.publisher !== ws) return; // Don't allow hijacking another publisher's streamId
        const rawCopy = data.slice();
        if (existing) {
          existing.configRaw = rawCopy;
          existing.config = pkt.config;
          for (const sub of existing.subscribers) sub.ws.send(rawCopy);
        } else {
          const stream: PublishedStream = {
            streamId: sid,
            publisher: ws,
            configRaw: rawCopy,
            config: pkt.config,
            subscribers: new Set(),
            lastKeyReqMs: 0,
            droppedEnhancementFrames: 0,
            droppedSevereFrames: 0,
          };
          room.streams.set(sid, stream);
          // Notify publisher of current viewer count (0 initially until someone watches)
          this.sendTelemetryToPublisher(stream);
        }
        this.broadcastRoomState(room);
        break;
      }
      case "watch": {
        const stream = room.streams.get(pkt.streamId);
        if (!stream) return;
        if (pkt.watch) {
          if (!stream.subscribers.has(client)) {
            stream.subscribers.add(client);
            client.watching.add(pkt.streamId);
            client.skipping.set(pkt.streamId, true); // Wait cleanly for the requested IDR keyframe
            client.skippingSince.set(pkt.streamId, this.now());
            // Send cached stream CONFIG immediately, then negotiate common codecs & trigger a debounced keyframe
            client.ws.send(stream.configRaw);
            this.sendCodecCapsToPublisher(stream);
            this.requestKeyFrame(stream);
            this.sendTelemetryToPublisher(stream);
            this.broadcastRoomState(room);
          }
        } else if (stream.subscribers.delete(client)) {
          client.watching.delete(pkt.streamId);
          client.skipping.delete(pkt.streamId);
          client.skippingSince.delete(pkt.streamId);
          client.lastCongestion.delete(pkt.streamId);
          client.lastLagMs.delete(pkt.streamId);
          client.lastKbps.delete(pkt.streamId);
          this.sendCodecCapsToPublisher(stream);
          this.sendTelemetryToPublisher(stream);
          this.broadcastRoomState(room);
        }
        break;
      }
      case "key_req": {
        const stream = room.streams.get(pkt.streamId);
        if (!stream || !stream.subscribers.has(client)) return;
        client.skipping.set(pkt.streamId, true);
        client.skippingSince.set(pkt.streamId, this.now());
        this.requestKeyFrame(stream);
        break;
      }
      case "telemetry": {
        const stream = room.streams.get(pkt.streamId);
        if (!stream || !stream.subscribers.has(client)) return;
        client.lastCongestion.set(pkt.streamId, pkt.congestionLevel);
        client.lastLagMs.set(pkt.streamId, pkt.avgLagMs);
        client.lastKbps.set(pkt.streamId, pkt.minViewerKbps);
        this.sendTelemetryToPublisher(stream);
        break;
      }
      case "bye": {
        const stream = room.streams.get(pkt.streamId);
        if (stream && stream.publisher === ws) {
          this.removeStream(room, stream);
        }
        break;
      }
    }
  }

  close(ws: RelaySocket): void {
    const room = this.socketRoom.get(ws);
    if (!room) return;
    this.socketRoom.delete(ws);
    const client = room.clients.get(ws);
    room.clients.delete(ws);

    // 1. Remove any streams published by this socket
    for (const stream of [...room.streams.values()]) {
      if (stream.publisher === ws) {
        this.removeStream(room, stream);
      }
    }

    // 2. Unsubscribe this socket from all streams it was watching
    if (client) {
      for (const sid of client.watching) {
        const stream = room.streams.get(sid);
        if (stream && stream.subscribers.delete(client)) {
          this.sendTelemetryToPublisher(stream);
        }
      }
    }

    if (room.clients.size === 0 && room.streams.size === 0) {
      this.rooms.delete(room.code);
    } else {
      this.broadcastRoomState(room);
    }
  }

  private fanoutVideo(stream: PublishedStream, data: Uint8Array): void {
    const isKey = peekVideoKey(data);
    const layer = peekVideoTemporalLayer(data);
    const sid = stream.streamId;
    const now = this.now();

    for (const sub of stream.subscribers) {
      const buffered = sub.ws.getBufferedAmount();
      // Scale socket backpressure headroom modestly when multiple streams share a single WebSocket,
      // keeping single-stream thresholds exact while preventing false severe-skip storms in multi-screen rooms.
      const streamScale = sub.watching.size <= 1 ? 1 : 1 + 0.35 * Math.min(4, sub.watching.size - 1);
      const shedT2 = Math.round(SHED_T2_BYTES * streamScale);
      const shedT1 = Math.round(SHED_T1_BYTES * streamScale);
      const skipAll = Math.round(SKIP_ALL_BYTES * streamScale);
      const skipping = sub.skipping.get(sid) === true;

      if (skipping) {
        if (isKey && buffered <= skipAll) {
          sub.skipping.set(sid, false);
          sub.skippingSince.delete(sid);
        } else {
          // If the socket has drained below skipAll but we are still waiting on an IDR keyframe
          // (e.g. an earlier keyframe arrived while congested or was throttled), re-request so we never deadlock!
          const since = sub.skippingSince.get(sid) ?? 0;
          if (buffered <= skipAll && now - since >= 800) {
            sub.skippingSince.set(sid, now);
            this.requestKeyFrame(stream);
          }
          continue;
        }
      }

      // Per-viewer Temporal Layer Shedding: keeps lower-bandwidth viewers smooth without breaking decoding!
      if (buffered > skipAll) {
        sub.skipping.set(sid, true);
        sub.skippingSince.set(sid, now);
        stream.droppedSevereFrames++;
        this.metrics.severeFramesDropped++;
        sub.lastCongestion.set(sid, 3);
        this.requestKeyFrame(stream);
        this.sendTelemetryToPublisher(stream);
        continue;
      }
      if (layer >= 2 && buffered > shedT2) {
        stream.droppedEnhancementFrames++;
        this.metrics.enhancementFramesShed++;
        sub.lastCongestion.set(sid, 1);
        continue;
      }
      if (layer >= 1 && buffered > shedT1) {
        stream.droppedEnhancementFrames++;
        this.metrics.enhancementFramesShed++;
        sub.lastCongestion.set(sid, 2);
        continue;
      }

      sub.ws.send(data);
      this.metrics.videoPacketsForwarded++;
      this.metrics.videoBytesForwarded += data.byteLength;
    }
  }

  private sendCodecCapsToPublisher(stream: PublishedStream): void {
    let common: string[] | null = null;
    for (const sub of stream.subscribers) {
      if (!sub.codecs.length) continue;
      if (common === null) {
        common = [...sub.codecs];
      } else {
        const set = new Set(sub.codecs);
        common = common.filter((c) => set.has(c));
      }
    }
    if (common && common.length > 0) {
      stream.publisher.send(encodePacket({ t: "codec_caps", streamId: stream.streamId, codecs: common }));
    }
  }

  private requestKeyFrame(stream: PublishedStream): void {
    const t = this.now();
    if (t - stream.lastKeyReqMs < KEY_REQ_COOLDOWN_MS) return;
    stream.lastKeyReqMs = t;
    stream.publisher.send(encodePacket({ t: "key_req", streamId: stream.streamId }));
  }

  private sendTelemetryToPublisher(stream: PublishedStream): void {
    const sid = stream.streamId;
    let worstCongestion: 0 | 1 | 2 | 3 = 0;
    let minKbps = 0;
    let lagSum = 0;
    let lagCount = 0;

    for (const sub of stream.subscribers) {
      const buf = sub.ws.getBufferedAmount();
      const streamScale = sub.watching.size <= 1 ? 1 : 1 + 0.35 * Math.min(4, sub.watching.size - 1);
      const serverCongestion: 0 | 1 | 2 | 3 =
        buf > SKIP_ALL_BYTES * streamScale
          ? 3
          : buf > SHED_T1_BYTES * streamScale
            ? 2
            : buf > SHED_T2_BYTES * streamScale
              ? 1
              : 0;
      const reported = sub.lastCongestion.get(sid) ?? 0;
      const c = Math.max(serverCongestion, reported) as 0 | 1 | 2 | 3;
      if (c > worstCongestion) worstCongestion = c;
      const kbps = sub.lastKbps.get(sid) ?? 0;
      if (kbps > 0 && (minKbps === 0 || kbps < minKbps)) minKbps = kbps;
      const lag = sub.lastLagMs.get(sid);
      if (lag !== undefined) {
        lagSum += lag;
        lagCount++;
      }
    }

    stream.publisher.send(
      encodePacket({
        t: "telemetry",
        streamId: sid,
        viewerCount: stream.subscribers.size,
        congestionLevel: worstCongestion,
        minViewerKbps: minKbps,
        avgLagMs: lagCount > 0 ? Math.round(lagSum / lagCount) : 0,
      }),
    );
  }

  private removeStream(room: RoomBucket, stream: PublishedStream): void {
    room.streams.delete(stream.streamId);
    const bye = encodePacket({ t: "bye", streamId: stream.streamId });
    for (const sub of stream.subscribers) {
      sub.watching.delete(stream.streamId);
      sub.skipping.delete(stream.streamId);
      sub.skippingSince.delete(stream.streamId);
      sub.ws.send(bye);
    }
    this.broadcastRoomState(room);
  }

  private buildRoomState(room: RoomBucket): Uint8Array<ArrayBuffer> {
    const streams: StreamSummary[] = [];
    for (const s of room.streams.values()) {
      const kind = s.config.kind === "camera" ? "camera" : "screen";
      streams.push({
        streamId: s.streamId,
        owner: s.config.owner,
        label: s.config.label ?? (kind === "camera" ? `Camera (${s.config.owner})` : `Screen ${s.streamId}`),
        kind,
        codec: s.config.codec,
        width: s.config.width,
        height: s.config.height,
        fps: s.config.fps,
        hasAudio: s.config.audio !== null,
        viewers: s.subscribers.size,
      });
    }
    const participantMap = new Map<string, RoomParticipant>();
    for (const c of room.clients.values()) {
      const clean = c.name.trim() || "Guest";
      const key = clean.toLowerCase();
      const prev = participantMap.get(key);
      if (!prev) {
        participantMap.set(key, c.avatar ? { name: clean, avatar: c.avatar } : { name: clean });
      } else if (!prev.avatar && c.avatar) {
        prev.avatar = c.avatar;
      }
    }
    const participants = [...participantMap.values()];
    return encodePacket({
      t: "room_state",
      streams,
      viewers: participants.length,
      participants,
    });
  }

  private sendRoomState(room: RoomBucket, ws: RelaySocket): void {
    ws.send(this.buildRoomState(room));
  }

  private broadcastRoomState(room: RoomBucket): void {
    const bytes = this.buildRoomState(room);
    for (const client of room.clients.values()) client.ws.send(bytes);
  }
}
