import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FRAME_BYTES, audioStatus, ditherSilence, pcmFrames } from '../src/audio.mjs';
import { decideClose } from '../src/close-policy.mjs';

async function collect(iterable) {
  const items = [];
  for await (const item of iterable) items.push(item);
  return items;
}

test('splits chunks of any size into 640-byte frames and pads the last one', async () => {
  const bytes = Buffer.from(Array.from({ length: FRAME_BYTES * 2 + 100 }, (_, index) => index % 251));
  // Chunk edges in the middle of a frame and of a sample.
  const frames = await collect(pcmFrames([bytes.subarray(0, 1), bytes.subarray(1, 700), bytes.subarray(700)]));

  assert.deepEqual(frames.map((frame) => frame.length), [640, 640, 640]);
  assert.deepEqual(Buffer.concat(frames).subarray(0, bytes.length), bytes);
  assert.ok(frames[2].subarray(100).every((byte) => byte === 0));
});

test('replaces exact digital silence with ±1 LSB noise', () => {
  const dithered = ditherSilence(Buffer.alloc(FRAME_BYTES));

  assert.equal(dithered.length, FRAME_BYTES);
  const samples = Array.from({ length: FRAME_BYTES / 2 }, (_, index) => dithered.readInt16LE(index * 2));
  assert.ok(samples.every((sample) => sample === 1 || sample === -1));
  assert.ok(samples.includes(1) && samples.includes(-1));
});

test('leaves a frame with any non-zero sample unchanged', () => {
  const frame = Buffer.alloc(FRAME_BYTES);
  frame.writeInt16LE(-3, 300);

  assert.equal(ditherSilence(frame), frame);
  assert.deepEqual([...frame].filter((byte) => byte !== 0).length, 2);
});

test('builds audio.status with the required fields only', () => {
  assert.deepEqual(audioStatus({ boundarySample: 320, micState: 'capturing', vadEnabled: false }), {
    type: 'audio.status', version: 1, boundary_sample: 320, mic: { state: 'capturing' }, vad: { enabled: false },
  });
  assert.deepEqual(audioStatus({ boundarySample: 640, micState: 'capturing', vadEnabled: true, event: 'speech_gate_opened' }).vad, {
    enabled: true, event: 'speech_gate_opened',
  });
});

test('decides from the close code: 1000 ends, 1008 and 4401 stop, the rest reconnect', () => {
  assert.deepEqual(decideClose({ code: 1000, reason: 'conversation_ended' }), { action: 'ended' });
  assert.deepEqual(decideClose({ code: 1008, reason: 'conversation_not_found' }), { action: 'ended' });
  assert.deepEqual(decideClose({ code: 1008, reason: 'auth_failed' }), { action: 'fail', endConversation: true });
  assert.deepEqual(decideClose({ code: 1008, reason: 'audio_connection_replaced' }), { action: 'fail', endConversation: false });
  assert.deepEqual(decideClose({ code: 4401, reason: 'API key expired' }), { action: 'fail', endConversation: true });

  assert.deepEqual(decideClose({ code: 1006, reason: '', attempt: 0 }), { action: 'reconnect', delayMs: 1_000 });
  assert.deepEqual(decideClose({ code: 1011, reason: 'internal_error', attempt: 2 }), { action: 'reconnect', delayMs: 5_000 });
  assert.deepEqual(decideClose({ code: 1013, reason: 'x', attempt: 9 }), { action: 'reconnect', delayMs: 30_000 });
  assert.deepEqual(
    decideClose({ code: 1013, reason: 'audio_pipeline_activation_rate_limited', retryAfterMs: 4_000, attempt: 0 }),
    { action: 'reconnect', delayMs: 4_000 },
  );
  assert.deepEqual(decideClose({ code: 1012, reason: '', attempt: 0, random: () => 1 }), { action: 'reconnect', delayMs: 2_000 });
});
