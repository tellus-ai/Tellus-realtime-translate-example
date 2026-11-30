import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FRAME_BYTES } from '../src/audio.mjs';
import { CONVERSATION_ID, framesOf, startMockTellus } from './mock-tellus.mjs';

const API_KEY = 'tl_test_cli-key';
let mock;
beforeEach(async () => {
  mock = await startMockTellus({
    onAudioMessage(record, message, mock) {
      if (!message.binary || framesOf(record).length !== 5) return;
      mock.sendResult({ type: 'transcript.final', data: { utterances: [{ order_seq: 0, transcript: 'Good morning.', source_language: 'en-US' }] } });
      mock.sendResult({ type: 'translation.final', data: { translations: [{ order_seq: 0, translation: 'Bonjour.', source_language: 'en-US', target_language: 'fr-FR' }] } });
    },
  });
});
afterEach(() => mock.close());

function startCli(languages = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../stream.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, API_KEY, REALTIME_SPEECH_HTTP_URL: mock.httpUrl, REALTIME_SPEECH_WS_URL: mock.wsUrl, ...languages },
  });
  const result = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { result.stdout += chunk; });
  child.stderr.on('data', (chunk) => { result.stderr += chunk; });
  result.exited = new Promise((resolve) => child.on('exit', resolve));
  return { child, result };
}

test('streams stdin, prints the finals on stdout, and ends the Conversation at EOF', async () => {
  const { child, result } = startCli({ SOURCE_LANGUAGE: 'en-US', TARGET_LANGUAGE: 'fr-FR' });
  child.stdin.end(Buffer.alloc(10 * FRAME_BYTES));
  const code = await result.exited;
  const { stdout, stderr } = result;

  assert.equal(code, 0, stderr);
  assert.equal(stdout, '[0] en-US: Good morning.\n[0] fr-FR: Bonjour.\n');
  assert.deepEqual(mock.requests[1].body.languages, ['en-US', 'fr-FR']);
  assert.equal(mock.calls.at(-1), `POST /v1/conversations/${CONVERSATION_ID}/end`);
  assert.match(stderr, /Conversation ended\./);
  // Neither the API key nor the access token is printed.
  assert.ok(!`${stdout}${stderr}`.includes(API_KEY) && !`${stdout}${stderr}`.includes('tl_at_'));
});

test('Ctrl+C pauses the stream and ends the Conversation', async () => {
  const { child, result } = startCli();
  child.stdin.write(Buffer.alloc(FRAME_BYTES)); // stdin stays open, like a microphone
  while (!mock.audioSockets[0]?.messages.length) await new Promise((resolve) => setTimeout(resolve, 20));
  child.kill('SIGINT');
  const code = await result.exited;

  assert.equal(code, 0, result.stderr);
  assert.equal(mock.audioSockets[0].messages.at(-1).json.mic.state, 'paused');
  assert.equal(mock.calls.at(-1), `POST /v1/conversations/${CONVERSATION_ID}/end`);
  assert.match(result.stderr, /Stopping\./);
});
