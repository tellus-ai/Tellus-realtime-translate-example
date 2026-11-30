// Live smoke test of the /v1 server contract, without the SDK or the engine. It only checks that
// the server accepts both WebSockets and 0.5 s of PCM16 audio; it does not check transcripts or
// translations.
import WebSocket from 'ws';

const httpBaseUrl = requiredEnvironment('REALTIME_SPEECH_HTTP_URL').replace(/\/+$/, '');
const websocketBaseUrl = requiredEnvironment('REALTIME_SPEECH_WS_URL').replace(/\/+$/, '');
const apiKey = requiredEnvironment('API_KEY');
// This script stands in for both the example API server (it holds the API key for the REST calls)
// and the app (it connects with the access token, from Node.js, without an Origin header).
// Set SMOKE_ORIGIN to check how the server treats a browser origin instead.
const origin = process.env.SMOKE_ORIGIN;

let conversationId = null;
let accessToken = null;
let resultSocket = null;
let audioSocket = null;

try {
  console.log('1/7 Checking health');
  await requestJson('/health', { authenticated: false });

  console.log('2/7 Creating a Conversation');
  // No body: the settings are saved with the next call.
  const conversation = await requestJson('/v1/conversations', { method: 'POST' });
  conversationId = readConversationId(conversation);

  console.log('3/7 Saving the settings');
  await requestJson(`/v1/conversations/${encodeURIComponent(conversationId)}/settings`, {
    body: {
      languages: ['ko-KR', 'en-US'],
      transcription: { client_vad: true },
    },
  });

  // Like the app, both WebSockets open with an access token. The API key is for the REST calls only.
  console.log('4/7 Issuing an access token');
  const issued = await requestJson('/v1/access-tokens', {
    body: { session_kind: 'conversation', session_id: conversationId },
  });
  if (typeof issued?.access_token !== 'string' || !issued.access_token) throw new Error('The response has no access_token.');
  accessToken = issued.access_token;

  console.log('5/7 Connecting the Result WebSocket');
  resultSocket = createSocket(
    `${websocketBaseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/results`,
  );
  // /v1 sockets send no ready message, and the server can refuse a connection right after accepting
  // it, so check that no system.error or close arrives for a moment after it opens.
  await Promise.all([waitForOpen(resultSocket), waitForAcceptance(resultSocket, 'Result')]);

  console.log('6/7 Connecting the Audio WebSocket and sending PCM16');
  audioSocket = createSocket(
    `${websocketBaseUrl}/v1/audio?conversation_id=${encodeURIComponent(conversationId)}&audio_format=pcm16`,
  );
  const socket = audioSocket;
  await Promise.all([
    waitForOpen(socket).then(() => sendSilence(socket)),
    waitForAcceptance(socket, 'Audio'),
  ]);

  console.log('7/7 The server accepted both connections and the audio');
} finally {
  closeSocket(audioSocket);
  closeSocket(resultSocket);
  if (conversationId !== null) {
    console.log('Cleanup: ending the test Conversation');
    await requestJson(`/v1/conversations/${encodeURIComponent(conversationId)}/end`, { method: 'POST' });
  }
}

function requiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set the ${name} environment variable.`);
  return value;
}

async function requestJson(path, options = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (options.authenticated !== false) headers.Authorization = `Bearer ${apiKey}`;
  const response = await fetch(`${httpBaseUrl}${path}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = text; }
  }
  if (!response.ok) {
    throw new Error(`${path} failed: HTTP ${response.status} ${readPublicMessage(body)}`.trim());
  }
  return unwrapEnvelope(body);
}

function unwrapEnvelope(body) {
  return body && typeof body === 'object' && 'data' in body ? body.data : body;
}

function readPublicMessage(body) {
  if (!body || typeof body !== 'object') return typeof body === 'string' ? body : '';
  if (Array.isArray(body.message)) return body.message.find((item) => typeof item === 'string') || '';
  if (typeof body.message === 'string') return body.message;
  // POST /v1/access-tokens reports an error as {"detail": "..."}.
  return typeof body.detail === 'string' ? body.detail : '';
}

function readConversationId(body) {
  const value = body && typeof body === 'object' ? body.conversation_id : null;
  if (typeof value !== 'string' || !value) throw new Error('The response has no conversation_id.');
  return value;
}

// The /v1 WebSockets need a credential. Like the app, the access token goes in the handshake
// header, not in the URL.
function createSocket(url) {
  return new WebSocket(url, {
    headers: { Authorization: `Bearer ${accessToken}`, ...(origin ? { Origin: origin } : {}) },
  });
}

function waitForOpen(socket) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('WebSocket open timeout')), 10_000);
    socket.once('open', () => { clearTimeout(timeout); resolve(); });
    socket.once('error', (error) => { clearTimeout(timeout); reject(error); });
    socket.once('close', (code, reason) => {
      if (socket.readyState !== WebSocket.OPEN) {
        clearTimeout(timeout);
        reject(new Error(`WebSocket closed before open: ${code} ${reason.toString()}`));
      }
    });
  });
}

/** Counts the socket as accepted when the server does not refuse it within 1 second of opening. */
function waitForAcceptance(socket, name) {
  return new Promise((resolve, reject) => {
    let timeout = null;
    const fail = (message) => { clearTimeout(timeout); reject(new Error(`${name} WebSocket ${message}`)); };
    socket.once('open', () => { timeout = setTimeout(resolve, 1_000); });
    socket.on('close', (code, reason) => fail(`closed: ${code} ${reason.toString()}`));
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      let payload;
      try { payload = JSON.parse(data.toString()); } catch { return; }
      if (payload?.type === 'system.error') {
        fail(`system.error: ${readPublicMessage(payload)} (${payload.data?.reason ?? 'no reason'})`);
      } else if (payload?.type === 'result' || payload?.type === 'participants.snapshot') {
        // Message shapes of the unversioned /conversations routes; a /v1 socket must not send them.
        fail(`sent a message of the unversioned routes: ${payload.type}`);
      }
    });
  });
}

// Sends 0.5 s of near-silence in 20 ms PCM16 frames. Audio goes first: the server ignores an
// audio.status that arrives before it processes the socket's audio.
async function sendSilence(socket) {
  let sample = 0;
  for (let index = 0; index < 25; index += 1) {
    socket.send(ditheredSilence());
    sample += 320;
    if (index === 0) socket.send(JSON.stringify(audioStatus('capturing', sample)));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  socket.send(JSON.stringify(audioStatus('idle', sample)));
}

// Random ±1 LSB noise (about -90 dBFS) instead of exact zeros, which can disturb the speech
// recognizer's endpointing (see pcm16/README.md).
function ditheredSilence() {
  const frame = Buffer.alloc(640);
  for (let offset = 0; offset < frame.length; offset += 2) frame.writeInt16LE(Math.random() < 0.5 ? -1 : 1, offset);
  return frame;
}

function audioStatus(state, sample) {
  return {
    type: 'audio.status',
    version: 1,
    boundary_sample: sample,
    mic: { state },
    // Client VAD is on, as in the app. Silence never opens the gate, so no gate event is sent.
    vad: {
      enabled: true,
    },
  };
}

function closeSocket(socket) {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    socket.close(1000);
  }
}
