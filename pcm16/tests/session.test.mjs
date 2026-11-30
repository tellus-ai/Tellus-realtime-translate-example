import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { FRAME_BYTES } from '../src/audio.mjs';
import { createSession } from '../src/session.mjs';
import { CONVERSATION_ID, framesOf, startMockTellus, statusesOf } from './mock-tellus.mjs';

const API_KEY = 'tl_test_mock-key';
let mock;

afterEach(() => mock?.close());

function speech(frames, value = 1000) {
  const pcm = Buffer.alloc(frames * FRAME_BYTES);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(value, offset);
  return pcm;
}

class Text {
  value = '';
  write(chunk) { this.value += chunk; }
}

/** Runs one session against the mock. `input(session)` returns the chunks of PCM to send. */
async function run({ input, clientVad = false, ...mockOptions }) {
  mock = await startMockTellus(mockOptions);
  const output = new Text();
  const log = new Text();
  let session = null;
  session = createSession({
    httpUrl: mock.httpUrl,
    wsUrl: mock.wsUrl,
    apiKey: API_KEY,
    languages: ['ko-KR', 'en-US'],
    clientVad,
    input: input(() => session),
    output,
    log,
    frameMs: 1, backoffMs: [20], quietMs: 100, finalWaitMs: 2_000, endedWaitMs: 1_000,
  });
  const code = await session.done;
  return { code, output: output.value, log: log.value };
}

test('creates, configures, streams and ends a Conversation in the documented order', async () => {
  const { code, log } = await run({ input: () => [speech(5)] });

  assert.equal(code, 0);
  assert.deepEqual(mock.calls, [
    'POST /v1/conversations',
    `POST /v1/conversations/${CONVERSATION_ID}/settings`,
    'POST /v1/access-tokens',
    `WS /v1/conversations/${CONVERSATION_ID}/results`,
    'WS /v1/audio',
    `POST /v1/conversations/${CONVERSATION_ID}/end`,
  ]);
  assert.deepEqual(mock.requests[1].body, { languages: ['ko-KR', 'en-US'], transcription: { client_vad: false } });
  assert.deepEqual(mock.requests[2].body, { session_kind: 'conversation', session_id: CONVERSATION_ID });
  // The API key stays on the REST calls; both WebSockets open with the access token.
  assert.ok(mock.requests.every((request) => request.authorization === `Bearer ${API_KEY}`));
  assert.equal(mock.resultSockets[0].authorization, 'Bearer tl_at_mock-1');
  assert.equal(mock.audioSockets[0].authorization, 'Bearer tl_at_mock-1');
  assert.match(log, /Conversation ended\./);
});

test('opens /v1/audio with audio_format=pcm16 and no credential in the URL', async () => {
  await run({ input: () => [speech(2)] });

  const url = new URL(mock.audioSockets[0].url, mock.wsUrl);
  assert.equal(url.pathname, '/v1/audio');
  assert.deepEqual(Object.fromEntries(url.searchParams), { conversation_id: CONVERSATION_ID, audio_format: 'pcm16' });
  assert.equal(new URL(mock.resultSockets[0].url, mock.wsUrl).search, '');
});

test('sends 640-byte frames, audio before the first audio.status, and pauses at the end', async () => {
  await run({ input: () => [speech(7).subarray(0, 7 * FRAME_BYTES - 100)] });

  const [record] = mock.audioSockets;
  assert.equal(record.messages[0].binary, true);
  assert.deepEqual(framesOf(record).map((frame) => frame.length), Array(7).fill(640));
  assert.deepEqual(statusesOf(record), [
    { type: 'audio.status', version: 1, boundary_sample: 320, mic: { state: 'capturing' }, vad: { enabled: false } },
    { type: 'audio.status', version: 1, boundary_sample: 7 * 320, mic: { state: 'paused' }, vad: { enabled: false } },
  ]);
});

test('dithers frames of exact silence and leaves other frames unchanged', async () => {
  const voiced = speech(1, -1234);
  await run({ input: () => [Buffer.alloc(3 * FRAME_BYTES), voiced] });

  const frames = framesOf(mock.audioSockets[0]);
  assert.equal(frames.length, 4);
  for (const frame of frames.slice(0, 3)) {
    for (let offset = 0; offset < frame.length; offset += 2) assert.equal(Math.abs(frame.readInt16LE(offset)), 1);
  }
  assert.deepEqual(frames[3], voiced);
});

test('push-to-talk: announces each gate change before the audio it applies to', async () => {
  const { code } = await run({
    clientVad: true,
    async *input(session) {
      session().toggleGate(); // Enter before any audio: talking
      yield speech(5);
      session().toggleGate(); // Enter: finished
      yield speech(10);
      session().toggleGate(); // Talking when the input ends
      yield speech(2);
    },
  });

  assert.equal(code, 0);
  assert.deepEqual(mock.requests[1].body.transcription, { client_vad: true });
  const [record] = mock.audioSockets;
  // Audio still goes first.
  assert.equal(record.messages[0].binary, true);
  // Each status applies at the samples sent before it on this socket.
  let samples = 0;
  const statuses = [];
  for (const message of record.messages) {
    if (message.binary) samples += message.data.length / 2;
    else {
      assert.equal(message.json.boundary_sample, samples);
      statuses.push([message.json.boundary_sample, message.json.mic.state, message.json.vad.event ?? null]);
    }
  }
  assert.ok(record.messages.every((message) => message.binary || message.json.vad.enabled === true));
  assert.deepEqual(statuses, [
    [320, 'capturing', 'speech_gate_opened'],
    [5 * 320, 'capturing', 'speech_gate_closed'],
    [15 * 320, 'capturing', 'speech_gate_opened'],
    // The input ended while talking: close the gate first, then pause.
    [17 * 320, 'capturing', 'speech_gate_closed'],
    [17 * 320, 'paused', null],
  ]);
});

test('prints each final once', async () => {
  const transcript = {
    type: 'transcript.final',
    data: {
      conversation_id: CONVERSATION_ID,
      utterances: [
        { order_seq: 0, transcript: '안녕하세요.', source_language: 'ko-KR', speaker_id: '1', start_ms: 0, end_ms: 900 },
        { order_seq: 1, transcript: 'Nice to meet you.', source_language: 'en-US', speaker_id: '1', start_ms: 1000, end_ms: 1900 },
      ],
    },
  };
  const translation = (order_seq, text, source_language, target_language) => ({
    type: 'translation.final',
    data: { conversation_id: CONVERSATION_ID, translations: [{ order_seq, translation: text, source_language, target_language }] },
  });
  const { output } = await run({
    input: () => [speech(5)],
    onAudioMessage(record, message, mock) {
      if (!message.binary || framesOf(record).length !== 3) return;
      mock.sendResult({ type: 'transcript.preview', data: { order_seq: 0, utterances: [{ transcript: '안녕' }] } });
      mock.sendResult(transcript);
      mock.sendResult(translation(0, 'Hello.', 'ko-KR', 'en-US'));
      mock.sendResult(transcript); // Repeated finals, as after a reconnect.
      mock.sendResult(translation(1, '만나서 반갑습니다.', 'en-US', 'ko-KR'));
      mock.sendResult(translation(0, 'Hello.', 'ko-KR', 'en-US'));
    },
  });

  assert.equal(output, [
    '[0] ko-KR: 안녕하세요.',
    '[1] en-US: Nice to meet you.',
    '[0] en-US: Hello.',
    '[1] ko-KR: 만나서 반갑습니다.',
    '',
  ].join('\n'));
});

test('reconnects /v1/audio after a retryable close, with a new token and boundary_sample from 0', async () => {
  const { code, log } = await run({
    tokenTtlMs: 30_000, // Within the renewal margin, so a reconnect issues a new token.
    onAudioMessage(record, message, mock) {
      if (record === mock.audioSockets[0] && message.binary && framesOf(record).length === 4) {
        mock.closeWithError(record, 1011, 'internal_error');
      }
    },
    async *input() {
      yield speech(4);
      while (mock.audioSockets.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
      yield speech(6);
    },
  });

  assert.equal(code, 0);
  assert.deepEqual(mock.calls.slice(4), [
    'WS /v1/audio',
    'POST /v1/access-tokens',
    'WS /v1/audio',
    `POST /v1/conversations/${CONVERSATION_ID}/end`,
  ]);
  const second = mock.audioSockets[1];
  assert.equal(second.authorization, 'Bearer tl_at_mock-2');
  assert.equal(second.messages[0].binary, true);
  assert.equal(statusesOf(second)[0].boundary_sample, 320);
  assert.ok(framesOf(second).length > 0);
  assert.match(log, /Audio WebSocket closed \(1011 internal_error\); reconnecting/);
});

test('stops on a terminal close and still ends the Conversation', async () => {
  const { code, log } = await run({
    onAudioMessage(record, message, mock) {
      if (message.binary && framesOf(record).length === 2) mock.closeWithError(record, 1008, 'invalid_request');
    },
    async *input() {
      yield speech(2);
      await new Promise((resolve) => setTimeout(resolve, 200));
      yield speech(2);
    },
  });

  assert.equal(code, 1);
  assert.equal(mock.audioSockets.length, 1);
  assert.equal(mock.calls.at(-1), `POST /v1/conversations/${CONVERSATION_ID}/end`);
  assert.match(log, /Audio WebSocket closed \(1008 invalid_request\)\. Mock invalid_request\./);
});

test('stops without calling end when the Conversation is ended elsewhere', async () => {
  const { code, log } = await run({
    onAudioMessage(record, message, mock) {
      if (message.binary && framesOf(record).length === 2) mock.end();
    },
    async *input() {
      yield speech(2);
      await new Promise((resolve) => setTimeout(resolve, 200));
      yield speech(2);
    },
  });

  assert.equal(code, 0);
  assert.ok(!mock.calls.some((call) => call.endsWith('/end')));
  assert.match(log, /Conversation ended\./);
});
