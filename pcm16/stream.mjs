// Streams 16 kHz mono s16le PCM from stdin into a Tellus /v1 Conversation and prints the finals.
//
//   ffmpeg -loglevel error -i speech.wav -ac 1 -ar 16000 -f s16le - | node --env-file=.env stream.mjs
//
// Finals go to stdout, everything else to stderr. See README.md.
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import tty from 'node:tty';
import { createSession } from './src/session.mjs';

const USAGE = `Usage: <16 kHz mono s16le PCM> | node --env-file=.env stream.mjs [--push-to-talk] [--previews]

  --push-to-talk  Client VAD: press Enter to open the speech gate and Enter again to close it.
                  The same as CLIENT_VAD=true.
  --previews      Also print previews (to stderr).`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) exit(USAGE, 0);
const unknown = args.filter((arg) => arg !== '--push-to-talk' && arg !== '--previews');
if (unknown.length > 0) exit(`Unknown option: ${unknown.join(' ')}\n\n${USAGE}`);

const env = process.env;
const apiKey = env.API_KEY?.trim();
if (!apiKey) exit('Set API_KEY in .env (copy .env.example).');
if (process.stdin.isTTY) exit(`Pipe audio into this command.\n\n${USAGE}`);
// With client VAD the server recognizes nothing until the client opens the speech gate. In this
// sample the gate is the Enter key.
const pushToTalk = args.includes('--push-to-talk') || env.CLIENT_VAD?.trim() === 'true';
const keys = pushToTalk ? openTerminal() : null;

const session = createSession({
  httpUrl: env.REALTIME_SPEECH_HTTP_URL?.trim() || 'https://public.speech.tellus.ai.kr',
  wsUrl: env.REALTIME_SPEECH_WS_URL?.trim() || 'wss://public.speech.tellus.ai.kr',
  apiKey,
  languages: [env.SOURCE_LANGUAGE?.trim() || 'ko-KR', env.TARGET_LANGUAGE?.trim() || 'en-US'],
  clientVad: pushToTalk,
  previews: args.includes('--previews'),
  input: process.stdin,
});

if (keys) {
  createInterface({ input: keys }).on('line', () => session.toggleGate());
  console.error('Push-to-talk: press Enter to talk, Enter again when you finish.');
}

let interrupted = false;
process.on('SIGINT', () => {
  // A second Ctrl+C quits at once and leaves the Conversation open until it expires.
  if (interrupted) process.exit(130);
  interrupted = true;
  console.error('Stopping. Press Ctrl+C again to quit without ending the Conversation.');
  session.stop();
});

const code = await session.done;
keys?.destroy();
process.exit(code);

/** Stdin carries the audio, so the keys come from the terminal itself. */
function openTerminal() {
  try {
    return new tty.ReadStream(fs.openSync(process.platform === 'win32' ? 'CONIN$' : '/dev/tty', 'r'));
  } catch {
    exit('--push-to-talk (or CLIENT_VAD=true) needs a terminal for the Enter key.');
  }
}

function exit(message, code = 1) {
  (code === 0 ? console.log : console.error)(message);
  process.exit(code);
}
