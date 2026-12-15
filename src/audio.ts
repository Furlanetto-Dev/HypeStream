/**
 * WebCodecs Opus audio capture & playback over WebSocket (zero WebRTC, zero blob: AudioWorklets).
 *
 * - Capture: prefers Chromium's native zero-copy `MediaStreamTrackProcessor` (no AudioContext or
 *   blob worklets, unthrottled in background tabs), with a Web Audio fallback for Firefox/Safari.
 * - Playback: uses sample-accurate `AudioBufferSourceNode` scheduling on a shared/unlocked
 *   `AudioContext`, avoiding `blob:` AudioWorklet CSP blocks inside Discord Activity iframes.
 */

const DEFAULT_SAMPLE_RATE = 48000;
const BLOCK_FRAMES = 960; // 20 ms at 48 kHz
const TARGET_LEAD_SEC = 0.05; // 50 ms jitter cushion
const MAX_LEAD_SEC = 0.22; // Cap audio latency at 220 ms to stay locked to 60 FPS video

export interface CapturedOpusAudio {
  sampleRate: number;
  numberOfChannels: number;
  stop: () => void;
}

/**
 * Captures an audio track from `stream` and encodes 20 ms Opus frames via WebCodecs `AudioEncoder`.
 * Returns `null` cleanly if WebCodecs `AudioEncoder` is unsupported or the stream has no live audio track.
 */
export async function captureOpusAudio(
  stream: MediaStream,
  onChunk: (data: Uint8Array) => void,
  bitrate = 96_000,
): Promise<CapturedOpusAudio | null> {
  if (typeof AudioEncoder !== "function") return null;
  const track = stream.getAudioTracks()[0];
  if (!track || track.readyState === "ended") return null;

  // Path 1 (preferred on Chromium/Electron): zero-copy MediaStreamTrackProcessor -> AudioEncoder.
  // Avoids AudioContext, blob: worklets, and background-tab throttling completely!
  const MSTP = (
    globalThis as {
      MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => {
        readable: ReadableStream<AudioData>;
      };
    }
  ).MediaStreamTrackProcessor;

  if (typeof MSTP === "function") {
    try {
      const settings = track.getSettings();
      const rawRate = settings.sampleRate && settings.sampleRate >= 8000 ? settings.sampleRate : DEFAULT_SAMPLE_RATE;
      // Opus supports 8k/12k/16k/24k/48k; use native rate if Opus-valid, else fall back to AudioContext resampling to 48k.
      const opusRates = new Set([8000, 12000, 16000, 24000, 48000]);
      if (opusRates.has(rawRate)) {
        const channels = settings.channelCount === 1 ? 1 : 2;
        const cfg: AudioEncoderConfig = {
          codec: "opus",
          sampleRate: rawRate,
          numberOfChannels: channels,
          bitrate,
        };
        const support = await AudioEncoder.isConfigSupported(cfg).catch(() => null);
        if (support?.supported) {
          let active = true;
          let configuredChannels = channels;
          let configuredRate = rawRate;
          const encoder = new AudioEncoder({
            output: (chunk) => {
              const data = new Uint8Array(chunk.byteLength);
              chunk.copyTo(data);
              onChunk(data);
            },
            error: () => {},
          });
          encoder.configure(cfg);

          const processor = new MSTP({ track });
          const reader = processor.readable.getReader();
          void (async () => {
            try {
              while (active) {
                const { value: audioData, done } = await reader.read();
                if (done || !audioData) break;
                try {
                  if (
                    audioData.numberOfChannels !== configuredChannels ||
                    audioData.sampleRate !== configuredRate
                  ) {
                    const nextChannels = audioData.numberOfChannels === 1 ? 1 : 2;
                    const nextRate = opusRates.has(audioData.sampleRate) ? audioData.sampleRate : configuredRate;
                    if (nextChannels !== configuredChannels || nextRate !== configuredRate) {
                      configuredChannels = nextChannels;
                      configuredRate = nextRate;
                      encoder.configure({
                        codec: "opus",
                        sampleRate: configuredRate,
                        numberOfChannels: configuredChannels,
                        bitrate,
                      });
                    }
                  }
                  if (encoder.state === "configured") {
                    encoder.encode(audioData);
                  }
                } finally {
                  audioData.close();
                }
              }
            } catch {
              // Track ended or reader cancelled
            }
          })();

          return {
            sampleRate: configuredRate,
            numberOfChannels: configuredChannels,
            stop: () => {
              active = false;
              void reader.cancel().catch(() => {});
              if (encoder.state !== "closed") encoder.close();
            },
          };
        }
      }
    } catch {
      // Fall through to Web Audio capture path
    }
  }

  // Path 2 (fallback for non-48kHz tracks, Firefox, Safari): Web Audio 48 kHz resampler + ScriptProcessorNode.
  // Uses zero blob: URLs so strict CSPs never reject capture.
  try {
    const cfg: AudioEncoderConfig = {
      codec: "opus",
      sampleRate: DEFAULT_SAMPLE_RATE,
      numberOfChannels: 2,
      bitrate,
    };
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

    const ctx = new AudioContext({ sampleRate: DEFAULT_SAMPLE_RATE });
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(1024, 2, 2);
    // Keep ScriptProcessor alive without playing captured audio back locally.
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    let ring = new Float32Array(BLOCK_FRAMES * 2);
    let pos = 0;
    let timestampUs = 0;

    proc.onaudioprocess = (ev) => {
      if (encoder.state !== "configured") return;
      const inL = ev.inputBuffer.getChannelData(0);
      const inR = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : inL;
      for (let i = 0; i < inL.length; i++) {
        ring[pos * 2] = inL[i]!;
        ring[pos * 2 + 1] = inR[i]!;
        if (++pos === BLOCK_FRAMES) {
          const data = new AudioData({
            format: "f32",
            sampleRate: DEFAULT_SAMPLE_RATE,
            numberOfFrames: BLOCK_FRAMES,
            numberOfChannels: 2,
            timestamp: timestampUs,
            data: ring,
          });
          encoder.encode(data);
          data.close();
          timestampUs += (BLOCK_FRAMES / DEFAULT_SAMPLE_RATE) * 1e6;
          ring = new Float32Array(BLOCK_FRAMES * 2);
          pos = 0;
        }
      }
    };

    src.connect(proc);
    proc.connect(silentGain);
    silentGain.connect(ctx.destination);
    void ctx.resume().catch(() => {});

    return {
      sampleRate: DEFAULT_SAMPLE_RATE,
      numberOfChannels: 2,
      stop: () => {
        proc.onaudioprocess = null;
        src.disconnect();
        proc.disconnect();
        silentGain.disconnect();
        if (encoder.state !== "closed") encoder.close();
        void ctx.close().catch(() => {});
      },
    };
  } catch {
    return null;
  }
}

export interface OpusSpeaker {
  decode(chunk: Uint8Array, timestampMs: number): void;
  setVolume(volume: number): void;
  resume(): Promise<boolean>;
  isSuspended(): boolean;
  close(): void;
}

export interface OpusSpeakerOptions {
  sampleRate?: number;
  numberOfChannels?: number;
  /** Optional pre-unlocked shared AudioContext (created inside a user click gesture). */
  audioContext?: AudioContext | null;
}

/**
 * Decodes Opus audio packets via WebCodecs `AudioDecoder` and schedules gapless playback via
 * `AudioBufferSourceNode` (zero `blob:` URLs, zero AudioWorklets -> 100% Discord Activity CSP safe).
 */
export async function createOpusSpeaker(options: OpusSpeakerOptions = {}): Promise<OpusSpeaker | null> {
  if (typeof AudioDecoder !== "function" || typeof AudioContext !== "function") return null;
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const numberOfChannels = options.numberOfChannels === 1 ? 1 : 2;
  const cfg: AudioDecoderConfig = { codec: "opus", sampleRate, numberOfChannels };
  const support = await AudioDecoder.isConfigSupported(cfg).catch(() => null);
  if (!support?.supported) return null;

  const ownsContext = !options.audioContext || options.audioContext.state === "closed";
  const ctx = ownsContext ? new AudioContext({ sampleRate }) : options.audioContext!;
  const gain = ctx.createGain();
  gain.connect(ctx.destination);

  let closed = false;
  let nextPlayTime = 0;

  const decoder = new AudioDecoder({
    output: (data) => {
      if (closed) {
        data.close();
        return;
      }
      const frames = data.numberOfFrames;
      const ch = Math.max(1, Math.min(2, data.numberOfChannels));
      const rate = data.sampleRate || sampleRate;
      const buf = ctx.createBuffer(ch, frames, rate);
      for (let c = 0; c < ch; c++) {
        const channelData = buf.getChannelData(c);
        try {
          data.copyTo(channelData, { planeIndex: c, format: "f32-planar" });
        } catch {
          // Interleaved fallback if decoder emits non-planar f32
          const interleaved = new Float32Array(frames * ch);
          data.copyTo(interleaved, { planeIndex: 0, format: "f32" });
          for (let i = 0; i < frames; i++) channelData[i] = interleaved[i * ch + c]!;
        }
      }
      data.close();

      // If context is suspended (autoplay lock before user click), don't queue unbounded audio nodes.
      if (ctx.state !== "running") return;

      const now = ctx.currentTime;
      if (nextPlayTime < now) {
        nextPlayTime = now + TARGET_LEAD_SEC;
      } else if (nextPlayTime - now > MAX_LEAD_SEC) {
        // Backlog grew past 220 ms: drop this chunk to keep audio locked to live 60 FPS video.
        return;
      }

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gain);
      src.start(nextPlayTime);
      nextPlayTime += buf.duration;
    },
    error: () => {},
  });
  decoder.configure(cfg);

  return {
    decode(chunk, timestampMs) {
      if (closed || decoder.state !== "configured") return;
      try {
        decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: timestampMs * 1000, data: chunk }));
      } catch {
        // Ignore transient corrupt audio packet
      }
    },
    setVolume(v) {
      gain.gain.value = Math.max(0, Math.min(2, v));
    },
    async resume() {
      if (closed) return false;
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }
      return ctx.state === "running";
    },
    isSuspended() {
      return ctx.state !== "running";
    },
    close() {
      closed = true;
      if (decoder.state !== "closed") decoder.close();
      gain.disconnect();
      if (ownsContext) void ctx.close().catch(() => {});
    },
  };
}
