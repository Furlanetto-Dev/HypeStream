/**
 * WebCodecs Opus audio capture & playback over WebSocket (zero WebRTC).
 * Uses inline Blob-URL AudioWorklet processors for 20 ms 48 kHz stereo Opus frames.
 */

const SAMPLE_RATE = 48000;
const BLOCK_FRAMES = 960; // 20 ms at 48 kHz

const CAPTURE_WORKLET = `
class HypeStreamCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(${BLOCK_FRAMES} * 2);
    this.pos = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const l = input[0];
    const r = input[1] || input[0];
    for (let i = 0; i < l.length; i++) {
      this.buf[this.pos * 2] = l[i];
      this.buf[this.pos * 2 + 1] = r[i];
      if (++this.pos === ${BLOCK_FRAMES}) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(${BLOCK_FRAMES} * 2);
        this.pos = 0;
      }
    }
    return true;
  }
}
registerProcessor("hypestream-capture", HypeStreamCapture);
`;

const TARGET_BUFFER_FRAMES = (SAMPLE_RATE * 50) / 1000; // 50 ms jitter cushion
const MAX_BUFFER_FRAMES = (SAMPLE_RATE * 180) / 1000; // Cap latency at 180 ms

const PLAY_WORKLET = `
class HypeStreamPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;
    this.queued = 0;
    this.playing = false;
    this.port.onmessage = (e) => {
      this.queue.push(e.data);
      this.queued += e.data.length / 2;
      while (this.queued > ${MAX_BUFFER_FRAMES} && this.queue.length > 1) {
        const old = this.queue.shift();
        this.queued -= old.length / 2 - this.offset;
        this.offset = 0;
      }
    };
  }
  process(_inputs, outputs) {
    const l = outputs[0][0];
    const r = outputs[0][1] || l;
    if (!this.playing && this.queued >= ${TARGET_BUFFER_FRAMES}) this.playing = true;
    for (let i = 0; i < l.length; i++) {
      const block = this.playing ? this.queue[0] : undefined;
      if (!block) {
        l[i] = 0;
        r[i] = 0;
        this.playing = false;
        continue;
      }
      l[i] = block[this.offset * 2];
      r[i] = block[this.offset * 2 + 1];
      this.queued--;
      if (++this.offset * 2 >= block.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("hypestream-player", HypeStreamPlayer);
`;

async function addWorklet(ctx: AudioContext, code: string): Promise<void> {
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  try {
    await ctx.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function captureOpusAudio(
  stream: MediaStream,
  onChunk: (data: Uint8Array) => void,
  bitrate = 64_000,
): Promise<(() => void) | null> {
  if (typeof AudioEncoder !== "function" || !stream.getAudioTracks().length) return null;
  const cfg: AudioEncoderConfig = { codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 2, bitrate };
  const support = await AudioEncoder.isConfigSupported(cfg).catch(() => null);
  if (!support?.supported) return null;

  const encoder = new AudioEncoder({
    output: (chunk) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      onChunk(data);
    },
    error: () => {},
  });
  encoder.configure(cfg);

  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  await addWorklet(ctx, CAPTURE_WORKLET);
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "hypestream-capture", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  let timestampUs = 0;
  node.port.onmessage = (e: MessageEvent<Float32Array<ArrayBuffer>>) => {
    if (encoder.state !== "configured") return;
    const pcm = e.data;
    const data = new AudioData({
      format: "f32",
      sampleRate: SAMPLE_RATE,
      numberOfFrames: BLOCK_FRAMES,
      numberOfChannels: 2,
      timestamp: timestampUs,
      data: pcm,
    });
    encoder.encode(data);
    data.close();
    timestampUs += (BLOCK_FRAMES / SAMPLE_RATE) * 1e6;
  };
  src.connect(node).connect(ctx.destination);
  void ctx.resume().catch(() => {});

  return () => {
    node.port.onmessage = null;
    src.disconnect();
    node.disconnect();
    if (encoder.state !== "closed") encoder.close();
    void ctx.close().catch(() => {});
  };
}

export interface OpusSpeaker {
  decode(chunk: Uint8Array, timestampMs: number): void;
  setVolume(volume: number): void;
  resume(): Promise<void>;
  close(): void;
}

export async function createOpusSpeaker(): Promise<OpusSpeaker | null> {
  if (typeof AudioDecoder !== "function") return null;
  const cfg: AudioDecoderConfig = { codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 2 };
  const support = await AudioDecoder.isConfigSupported(cfg).catch(() => null);
  if (!support?.supported) return null;

  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  await addWorklet(ctx, PLAY_WORKLET);
  const node = new AudioWorkletNode(ctx, "hypestream-player", {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  const gain = ctx.createGain();
  node.connect(gain).connect(ctx.destination);

  const decoder = new AudioDecoder({
    output: (data) => {
      const n = data.numberOfFrames;
      const left = new Float32Array(n);
      const right = new Float32Array(n);
      data.copyTo(left, { planeIndex: 0, format: "f32-planar" });
      data.copyTo(right, { planeIndex: data.numberOfChannels > 1 ? 1 : 0, format: "f32-planar" });
      data.close();
      const pcm = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) {
        pcm[i * 2] = left[i]!;
        pcm[i * 2 + 1] = right[i]!;
      }
      node.port.postMessage(pcm, [pcm.buffer]);
    },
    error: () => {},
  });
  decoder.configure(cfg);

  return {
    decode(chunk, timestampMs) {
      if (decoder.state !== "configured") return;
      decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: timestampMs * 1000, data: chunk }));
    },
    setVolume(v) {
      gain.gain.value = Math.max(0, Math.min(2, v));
    },
    async resume() {
      await ctx.resume().catch(() => {});
    },
    close() {
      if (decoder.state !== "closed") decoder.close();
      node.disconnect();
      gain.disconnect();
      void ctx.close().catch(() => {});
    },
  };
}
