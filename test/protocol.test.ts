import { describe, expect, test } from "bun:test";
import {
  decodePacket,
  encodePacket,
  lagMsFromStamp,
  peekAudioStreamId,
  peekHeartbeatStreamId,
  peekPacketType,
  peekVideoKey,
  peekVideoStreamId,
  peekVideoTemporalLayer,
  PKT_VIDEO,
  signedStampDeltaMs,
  STATE_STATIC,
  VIDEO_HEADER_BYTES,
  type WirePacket,
} from "@/protocol";

describe("HypeStream binary wire protocol", () => {
  test("round-trips VIDEO packet with flags, temporal layer, dimensions, and payload", () => {
    const payload = new Uint8Array([0x00, 0x00, 0x01, 0x67, 0xaa, 0xbb, 0xcc]);
    const pkt: WirePacket = {
      t: "video",
      streamId: 42,
      seq: 1337,
      timestampMs: 0x12345678,
      width: 1920,
      height: 1080,
      quality: 87,
      key: true,
      temporalLayer: 2,
      refinement: true,
      sceneCut: true,
      data: payload,
    };

    const bytes = encodePacket(pkt);
    expect(bytes.byteLength).toBe(VIDEO_HEADER_BYTES + payload.byteLength);
    expect(peekPacketType(bytes)).toBe(PKT_VIDEO);
    expect(peekVideoKey(bytes)).toBe(true);
    expect(peekVideoTemporalLayer(bytes)).toBe(2);
    expect(peekVideoStreamId(bytes)).toBe(42);

    const decoded = decodePacket(bytes);
    expect(decoded).toEqual(pkt);
  });

  test("round-trips AUDIO, HEARTBEAT, TELEMETRY, WATCH, KEY_REQ, BYE, HELLO, CONFIG, ROOM_STATE", () => {
    const packets: WirePacket[] = [
      { t: "hello", codecs: ["vp09.00.41.08", "avc1.64002A"], audio: ["opus"], maxWidth: 1920, maxHeight: 1080, name: "Jorge" },
      {
        t: "config",
        config: {
          streamId: 7,
          codec: "vp09.00.41.08",
          width: 1920,
          height: 1080,
          fps: 60,
          scalabilityMode: "L1T2",
          mode: "motion",
          owner: "Jorge",
          label: "Tela 1",
          audio: { codec: "opus", sampleRate: 48000, numberOfChannels: 2 },
        },
      },
      { t: "audio", streamId: 7, seq: 99, timestampMs: 123456, data: new Uint8Array([1, 2, 3, 4]) },
      { t: "key_req", streamId: 7 },
      { t: "telemetry", streamId: 7, viewerCount: 5, congestionLevel: 2, minViewerKbps: 1800, avgLagMs: 42 },
      { t: "heartbeat", streamId: 7, timestampMs: 99999, state: STATE_STATIC },
      { t: "watch", streamId: 7, watch: true },
      { t: "bye", streamId: 7 },
      {
        t: "room_state",
        viewers: 3,
        streams: [
          {
            streamId: 7,
            owner: "Jorge",
            label: "Tela 1",
            codec: "vp09.00.41.08",
            width: 1920,
            height: 1080,
            fps: 60,
            hasAudio: true,
            viewers: 2,
          },
        ],
      },
    ];

    for (const pkt of packets) {
      const encoded = encodePacket(pkt);
      const decoded = decodePacket(encoded);
      expect(decoded).toEqual(pkt);
    }

    const audioBytes = encodePacket(packets[2]!);
    expect(peekAudioStreamId(audioBytes)).toBe(7);
    const hbBytes = encodePacket(packets[5]!);
    expect(peekHeartbeatStreamId(hbBytes)).toBe(7);
  });

  test("rejects malformed/truncated packets cleanly", () => {
    expect(decodePacket(new Uint8Array([]))).toBeNull();
    expect(decodePacket(new Uint8Array([PKT_VIDEO, 0, 1]))).toBeNull();
    expect(decodePacket(new Uint8Array([0xff, 1, 2, 3]))).toBeNull();
  });

  test("lagMsFromStamp and signedStampDeltaMs handle wraparound and cross-PC clock skew", () => {
    expect(lagMsFromStamp(1050, 1000)).toBe(50);
    expect(lagMsFromStamp(10, 0xfffffffe)).toBe(12);
    expect(lagMsFromStamp(990, 1000)).toBe(0);
    // Cross-machine clock skew in both directions (+1865 ms behind and -1865 ms ahead)
    expect(signedStampDeltaMs(2865, 1000)).toBe(1865);
    expect(signedStampDeltaMs(1000, 2865)).toBe(-1865);
    expect(signedStampDeltaMs(10, 0xfffffffe)).toBe(12);
  });
});
