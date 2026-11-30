// The audio side of `/v1/audio?audio_format=pcm16`: 16 kHz mono signed 16-bit little-endian PCM,
// one 20 ms frame (320 samples, 640 bytes) per binary message. See "Audio WebSocket" in the root
// README.

export const FRAME_SAMPLES = 320;
export const FRAME_BYTES = FRAME_SAMPLES * 2;
export const FRAME_MS = 20;

/**
 * Splits a byte stream into 640-byte frames. Chunks can end anywhere, even inside a sample.
 * A short last frame is padded with zeros.
 */
export async function* pcmFrames(input) {
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    let offset = 0;
    for (; pending.length - offset >= FRAME_BYTES; offset += FRAME_BYTES) {
      yield pending.subarray(offset, offset + FRAME_BYTES);
    }
    pending = pending.subarray(offset);
  }
  if (pending.length > 0) {
    const last = Buffer.alloc(FRAME_BYTES);
    pending.copy(last);
    yield last;
  }
}

/**
 * Returns a frame of exact digital silence as random ±1 LSB noise (about -90 dBFS) and any other
 * frame unchanged. When a stream starts with seconds of exact zeros, the speech recognizer can
 * attach the first word of the next sentence to a final ("... today. Tomorrow."); this noise,
 * far below anything audible, avoided that in our measurements.
 */
export function ditherSilence(frame, random = Math.random) {
  if (frame.some((byte) => byte !== 0)) return frame;
  const noise = Buffer.alloc(frame.length);
  for (let offset = 0; offset < noise.length; offset += 2) {
    noise.writeInt16LE(random() < 0.5 ? -1 : 1, offset);
  }
  return noise;
}

/**
 * An `audio.status` message. Every one carries `type`, `version`, `boundary_sample`, `mic.state`
 * and `vad.enabled`; `vad.event` only on a speech gate transition. `status_seq` is deprecated and
 * not sent.
 */
export function audioStatus({ boundarySample, micState, vadEnabled, event = null }) {
  return {
    type: 'audio.status',
    version: 1,
    boundary_sample: boundarySample,
    mic: { state: micState },
    vad: event ? { enabled: vadEnabled, event } : { enabled: vadEnabled },
  };
}
