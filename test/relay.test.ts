import { describe, expect, test } from "bun:test";
import { ScreenRelay, SHED_T1_BYTES, SHED_T2_BYTES, SKIP_ALL_BYTES, type RelaySocket } from "@/relay";
import { decodePacket, encodePacket, type WirePacket } from "@/protocol";

class FakeSocket implements RelaySocket {
  sent: Uint8Array[] = [];
  closed = false;
  buffered = 0;

  send(data: Uint8Array): number {
    this.sent.push(data.slice());
    return data.byteLength;
  }
  close(): void {
    this.closed = true;
  }
  getBufferedAmount(): number {
    return this.buffered;
  }
  decoded(): WirePacket[] {
    return this.sent.map((b) => decodePacket(b)!).filter(Boolean);
  }
  clear(): void {
    this.sent = [];
  }
}

describe("ScreenRelay Bun WebSocket fan-out & temporal layer shedding", () => {
  test("notifies publisher on viewer subscribe/unsubscribe (Dynacast gating) and sends cached config + key_req", () => {
    let clock = 1000;
    const relay = new ScreenRelay(() => clock);
    const pub = new FakeSocket();
    const sub = new FakeSocket();

    relay.open(pub, "ABC-DEF", "Host");
    relay.open(sub, "ABC-DEF", "Viewer");
    pub.clear();
    sub.clear();

    // Publisher announces stream 1
    relay.message(
      pub,
      encodePacket({
        t: "config",
        config: {
          streamId: 1,
          codec: "vp09.00.41.08",
          width: 1920,
          height: 1080,
          fps: 60,
          scalabilityMode: "L1T2",
          mode: "motion",
          owner: "Host",
          audio: null,
        },
      }),
    );

    // Publisher starts with viewerCount = 0
    const pubPkts = pub.decoded();
    expect(pubPkts.some((p) => p.t === "telemetry" && p.viewerCount === 0)).toBe(true);
    // Viewer received room_state listing stream 1
    expect(sub.decoded().some((p) => p.t === "room_state" && p.streams.length === 1)).toBe(true);

    pub.clear();
    sub.clear();

    // Viewer watches stream 1 → receives cached CONFIG; publisher receives KEY_REQ + viewerCount=1
    relay.message(sub, encodePacket({ t: "watch", streamId: 1, watch: true }));
    expect(sub.decoded().some((p) => p.t === "config" && p.config.streamId === 1)).toBe(true);
    expect(pub.decoded().some((p) => p.t === "key_req" && p.streamId === 1)).toBe(true);
    expect(pub.decoded().some((p) => p.t === "telemetry" && p.viewerCount === 1)).toBe(true);

    // Viewer unwatches → publisher notified viewerCount=0 so it pauses encoding
    pub.clear();
    clock += 1000;
    relay.message(sub, encodePacket({ t: "watch", streamId: 1, watch: false }));
    expect(pub.decoded().some((p) => p.t === "telemetry" && p.viewerCount === 0)).toBe(true);
  });

  test("per-viewer temporal layer shedding drops T2/T1 for slow viewers while fast viewers keep full 60 FPS", () => {
    let clock = 5000;
    const relay = new ScreenRelay(() => clock);
    const pub = new FakeSocket();
    const fast = new FakeSocket();
    const slow = new FakeSocket();

    relay.open(pub, "ROOM1", "Host");
    relay.open(fast, "ROOM1", "Fast");
    relay.open(slow, "ROOM1", "Slow");

    relay.message(
      pub,
      encodePacket({
        t: "config",
        config: {
          streamId: 1,
          codec: "vp09.00.41.08",
          width: 1920,
          height: 1080,
          fps: 60,
          scalabilityMode: "L1T3",
          mode: "motion",
          owner: "Host",
          audio: null,
        },
      }),
    );
    relay.message(fast, encodePacket({ t: "watch", streamId: 1, watch: true }));
    relay.message(slow, encodePacket({ t: "watch", streamId: 1, watch: true }));
    fast.clear();
    slow.clear();
    pub.clear();

    const sendFrame = (seq: number, key: boolean, temporalLayer: 0 | 1 | 2) => {
      relay.message(
        pub,
        encodePacket({
          t: "video",
          streamId: 1,
          seq,
          timestampMs: clock,
          width: 1920,
          height: 1080,
          quality: 90,
          key,
          temporalLayer,
          refinement: false,
          sceneCut: key,
          data: new Uint8Array([1, 2, 3, 4]),
        }),
      );
    };

    // Initial keyframe reaches both viewers
    sendFrame(1, true, 0);
    expect(fast.decoded().filter((p) => p.t === "video").length).toBe(1);
    expect(slow.decoded().filter((p) => p.t === "video").length).toBe(1);
    fast.clear();
    slow.clear();

    // Slow viewer hits mild backlog (> SHED_T2_BYTES): T2 dropped, T1 and T0 still delivered! No KEY_REQ!
    slow.buffered = SHED_T2_BYTES + 1024;
    sendFrame(2, false, 2);
    sendFrame(3, false, 1);
    sendFrame(4, false, 0);
    expect(fast.decoded().filter((p) => p.t === "video").length).toBe(3); // Fast viewer keeps 60fps
    expect(slow.decoded().filter((p) => p.t === "video").length).toBe(2); // Slow viewer gets T1 + T0 (30fps)
    expect(pub.decoded().some((p) => p.t === "key_req")).toBe(false);

    // Slow viewer hits moderate backlog (> SHED_T1_BYTES): both T2 and T1 dropped, T0 (15fps) still delivered!
    fast.clear();
    slow.clear();
    slow.buffered = SHED_T1_BYTES + 1024;
    sendFrame(5, false, 2);
    sendFrame(6, false, 1);
    sendFrame(7, false, 0);
    expect(fast.decoded().filter((p) => p.t === "video").length).toBe(3);
    expect(slow.decoded().filter((p) => p.t === "video").length).toBe(1);

    // Slow viewer hits severe backlog (> SKIP_ALL_BYTES): enters recovery skip & requests keyframe
    clock += 1000;
    slow.clear();
    pub.clear();
    slow.buffered = SKIP_ALL_BYTES + 1024;
    sendFrame(8, false, 0);
    expect(slow.decoded().filter((p) => p.t === "video").length).toBe(0);
    expect(pub.decoded().some((p) => p.t === "key_req")).toBe(true);
  });

  test("negotiates common viewer codecs across mixed OS clients and handles runtime codec fallback", () => {
    const relay = new ScreenRelay(() => 1000);
    const pub = new FakeSocket();
    const winViewer = new FakeSocket();
    const linuxViewer = new FakeSocket();

    relay.open(pub, "MIXED", "Host");
    relay.open(winViewer, "MIXED", "Win");
    relay.open(linuxViewer, "MIXED", "Linux");

    relay.message(
      pub,
      encodePacket({
        t: "config",
        config: {
          streamId: 1,
          codec: "avc1.64002A",
          width: 1920,
          height: 1080,
          fps: 60,
          scalabilityMode: "L1T2",
          mode: "motion",
          owner: "Host",
          audio: null,
        },
      }),
    );

    // Windows viewer supports H.264 + VP9 + VP8; Linux viewer supports only VP9 + VP8
    relay.message(
      winViewer,
      encodePacket({ t: "hello", codecs: ["avc1.64002A", "vp09.00.41.08", "vp8"], audio: ["opus"], maxWidth: 1920, maxHeight: 1080, name: "Win" }),
    );
    relay.message(
      linuxViewer,
      encodePacket({ t: "hello", codecs: ["vp09.00.41.08", "vp8"], audio: ["opus"], maxWidth: 1920, maxHeight: 1080, name: "Linux" }),
    );

    relay.message(winViewer, encodePacket({ t: "watch", streamId: 1, watch: true }));
    pub.clear();

    // Linux viewer subscribes → publisher receives intersection ["vp09.00.41.08", "vp8"] (excludes H.264!)
    relay.message(linuxViewer, encodePacket({ t: "watch", streamId: 1, watch: true }));
    const caps = pub.decoded().find((p) => p.t === "codec_caps");
    expect(caps).toEqual({ t: "codec_caps", streamId: 1, codecs: ["vp09.00.41.08", "vp8"] });

    // If Linux viewer hits a runtime VP9 error and re-sends HELLO with only ["vp8"] → publisher notified immediately!
    pub.clear();
    relay.message(
      linuxViewer,
      encodePacket({ t: "hello", codecs: ["vp8"], audio: ["opus"], maxWidth: 1920, maxHeight: 1080, name: "Linux" }),
    );
    expect(pub.decoded().find((p) => p.t === "codec_caps")).toEqual({ t: "codec_caps", streamId: 1, codecs: ["vp8"] });
  });

  test("tracks camera + screen kinds and deduplicates participants across viewer + browser transmitter sockets", () => {
    const relay = new ScreenRelay(() => 1000);
    const aliceActivity = new FakeSocket();
    const aliceTransmitter = new FakeSocket();
    const bob = new FakeSocket();

    relay.open(aliceActivity, "WEBCAM", "Alice");
    relay.open(bob, "WEBCAM", "Bob");
    relay.open(aliceTransmitter, "WEBCAM", "Alice");

    relay.message(
      aliceActivity,
      encodePacket({
        t: "hello",
        codecs: ["vp09.00.41.08"],
        audio: ["opus"],
        maxWidth: 1920,
        maxHeight: 1080,
        name: "Alice",
        avatar: "https://cdn.discordapp.com/avatars/1/a.png",
      }),
    );

    // Alice publishes both a 720p30 camera (streamId=10) and a 1080p60 screen (streamId=11)
    relay.message(
      aliceTransmitter,
      encodePacket({
        t: "config",
        config: {
          streamId: 10,
          kind: "camera",
          codec: "vp09.00.41.08",
          width: 1280,
          height: 720,
          fps: 30,
          scalabilityMode: "L1T2",
          mode: "motion",
          owner: "Alice",
          label: "Câmera de Alice",
          audio: null,
        },
      }),
    );
    relay.message(
      aliceTransmitter,
      encodePacket({
        t: "config",
        config: {
          streamId: 11,
          kind: "screen",
          codec: "vp09.00.41.08",
          width: 1920,
          height: 1080,
          fps: 60,
          scalabilityMode: "L1T2",
          mode: "motion",
          owner: "Alice",
          label: "Tela de Alice",
          audio: null,
        },
      }),
    );

    const states = bob.decoded().filter((p) => p.t === "room_state");
    const last = states[states.length - 1];
    expect(last?.t).toBe("room_state");
    if (last?.t === "room_state") {
      // Alice opened 2 sockets (Activity + transmitter), so deduplicated participants = 2 (Alice, Bob)
      expect(last.viewers).toBe(2);
      expect(last.participants).toEqual([
        { name: "Alice", avatar: "https://cdn.discordapp.com/avatars/1/a.png" },
        { name: "Bob" },
      ]);
      expect(last.streams.map((s) => ({ id: s.streamId, kind: s.kind, fps: s.fps }))).toEqual([
        { id: 10, kind: "camera", fps: 30 },
        { id: 11, kind: "screen", fps: 60 },
      ]);
    }

    // Bob can watch BOTH stream 10 (camera) and stream 11 (screen) simultaneously on one socket
    bob.clear();
    relay.message(bob, encodePacket({ t: "watch", streamId: 10, watch: true }));
    relay.message(bob, encodePacket({ t: "watch", streamId: 11, watch: true }));
    bob.clear();

    const camKey = encodePacket({
      t: "video",
      streamId: 10,
      seq: 1,
      timestampMs: 1000,
      width: 1280,
      height: 720,
      quality: 90,
      key: true,
      temporalLayer: 0,
      refinement: false,
      sceneCut: false,
      data: new Uint8Array([1, 2, 3]),
    });
    const screenKey = encodePacket({
      t: "video",
      streamId: 11,
      seq: 1,
      timestampMs: 1000,
      width: 1920,
      height: 1080,
      quality: 95,
      key: true,
      temporalLayer: 0,
      refinement: false,
      sceneCut: false,
      data: new Uint8Array([4, 5, 6]),
    });
    relay.message(aliceTransmitter, camKey);
    relay.message(aliceTransmitter, screenKey);

    const receivedIds = bob
      .decoded()
      .filter((p) => p.t === "video")
      .map((p) => (p.t === "video" ? p.streamId : -1));
    expect(receivedIds).toEqual([10, 11]);
  });

  test("recovers from severe-backlog skipping deadlock when an earlier keyframe was dropped while still congested", () => {
    let clock = 5000;
    const relay = new ScreenRelay(() => clock);
    const pub = new FakeSocket();
    const sub = new FakeSocket();

    relay.open(pub, "RECOVER", "Host");
    relay.open(sub, "RECOVER", "Viewer");
    relay.message(
      pub,
      encodePacket({
        t: "config",
        config: {
          streamId: 1,
          codec: "vp09.00.41.08",
          width: 1920,
          height: 1080,
          fps: 60,
          scalabilityMode: "L1T2",
          mode: "motion",
          owner: "Host",
          audio: null,
        },
      }),
    );
    relay.message(sub, encodePacket({ t: "watch", streamId: 1, watch: true }));

    const sendFrame = (seq: number, key: boolean) => {
      relay.message(
        pub,
        encodePacket({
          t: "video",
          streamId: 1,
          seq,
          timestampMs: clock,
          width: 1920,
          height: 1080,
          quality: 90,
          key,
          temporalLayer: 0,
          refinement: false,
          sceneCut: key,
          data: new Uint8Array([seq & 0xff]),
        }),
      );
    };

    // Initial keyframe succeeds
    sendFrame(1, true);
    sub.clear();
    pub.clear();

    // Severe congestion spikes -> enters skipping mode and sends 1st key_req
    clock += 1000;
    sub.buffered = SKIP_ALL_BYTES + 1024;
    sendFrame(2, false);
    expect(pub.decoded().filter((p) => p.t === "key_req").length).toBe(1);

    // Publisher answers with a keyframe while viewer's socket is STILL congested -> keyframe dropped!
    pub.clear();
    clock += 200;
    sendFrame(3, true);
    expect(sub.decoded().filter((p) => p.t === "video").length).toBe(0);

    // Viewer's socket drains back to 0! Subsequent delta frames arrive.
    // Relay MUST re-issue key_req once cooldown elapses instead of deadlocking forever!
    sub.buffered = 0;
    clock += 1000;
    sendFrame(4, false);
    expect(pub.decoded().filter((p) => p.t === "key_req").length).toBe(1);

    // Next keyframe clears skipping and restores video immediately!
    sendFrame(5, true);
    expect(sub.decoded().filter((p) => p.t === "video").length).toBe(1);
  });

  test("scales socket skip headroom for multi-screen viewers and keeps second screen alive when first stops", () => {
    let clock = 5000;
    const relay = new ScreenRelay(() => clock);
    const pubA = new FakeSocket();
    const pubB = new FakeSocket();
    const viewer = new FakeSocket();

    relay.open(pubA, "DUAL", "Alice");
    relay.open(pubB, "DUAL", "Bob");
    relay.open(viewer, "DUAL", "Charlie");

    for (const [pub, sid, owner] of [
      [pubA, 1, "Alice"],
      [pubB, 2, "Bob"],
    ] as const) {
      relay.message(
        pub,
        encodePacket({
          t: "config",
          config: {
            streamId: sid,
            kind: "screen",
            codec: "vp09.00.41.08",
            width: 1920,
            height: 1080,
            fps: 60,
            scalabilityMode: "L1T2",
            mode: "motion",
            owner,
            audio: null,
          },
        }),
      );
      relay.message(viewer, encodePacket({ t: "watch", streamId: sid, watch: true }));
    }

    const sendFrame = (pub: FakeSocket, sid: number, seq: number, key: boolean) => {
      relay.message(
        pub,
        encodePacket({
          t: "video",
          streamId: sid,
          seq,
          timestampMs: clock,
          width: 1920,
          height: 1080,
          quality: 90,
          key,
          temporalLayer: 0,
          refinement: false,
          sceneCut: key,
          data: new Uint8Array([sid, seq]),
        }),
      );
    };

    // Initial keyframes for both screens
    sendFrame(pubA, 1, 1, true);
    sendFrame(pubB, 2, 1, true);
    viewer.clear();

    // Moderate dual-screen burst (just above single-stream SKIP_ALL_BYTES): must NOT trigger severe skip!
    viewer.buffered = SKIP_ALL_BYTES + 64 * 1024;
    sendFrame(pubA, 1, 2, false);
    sendFrame(pubB, 2, 2, false);
    expect(viewer.decoded().filter((p) => p.t === "video").length).toBe(2);

    // Alice stops sharing screen 1 -> Bob's screen 2 continues streaming uninterrupted!
    viewer.buffered = 0;
    viewer.clear();
    relay.message(pubA, encodePacket({ t: "bye", streamId: 1 }));
    sendFrame(pubB, 2, 3, false);
    const pkts = viewer.decoded();
    expect(pkts.some((p) => p.t === "bye" && p.streamId === 1)).toBe(true);
    expect(pkts.some((p) => p.t === "video" && p.streamId === 2 && p.seq === 3)).toBe(true);
  });
});
