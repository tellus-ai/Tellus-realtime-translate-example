// Live smoke test of the /v1 server contract, without the SDK. It only checks that the server
// accepts both WebSockets and 0.5 s of PCM16 audio; it does not check transcripts or translations.
import WebSocket from 'ws';

const httpBaseUrl = requiredEnvironment('VITE_REALTIME_SPEECH_HTTP_URL').replace(/\/+$/, '');
const websocketBaseUrl = requiredEnvironment('VITE_REALTIME_SPEECH_WS_URL').replace(/\/+$/, '');
const apiKey = requiredEnvironment('API_KEY');
const origin = process.env.SMOKE_ORIGIN || 'http://127.0.0.1:4173';

// The server can refuse a connection right after accepting it, with system.error and a close, so
// both are recorded until the end.
const refusals = [];
let conversationId = null;
let resultSocket = null;
let audioSocket = null;

try {
  console.log('1/7 Checking health');
  await requestJson('/health', { authenticated: false });

  console.log('2/7 Creating a Conversation');
  const conversation = await requestJson('/v1/conversations', { method: 'POST' });
  conversationId = readConversationId(conversation);
  const id = encodeURIComponent(conversationId);

  console.log('3/7 Saving the settings');
  await requestJson(`/v1/conversations/${id}/settings`, {
    body: {
      languages: ['ko-KR', 'en-US'],
      transcription: { client_vad: false },
    },
  });

  // A browser cannot send the API key on a WebSocket, so the sockets open with an access token in
  // `token=`, as in the web example.
  console.log('4/7 Issuing an access token');
  const issued = await requestJson('/v1/access-tokens', {
    body: { session_kind: 'conversation', session_id: conversationId },
  });
  if (typeof issued?.access_token !== 'string' || !issued.access_token) throw new Error('The response has no access_token.');
  const token = encodeURIComponent(issued.access_token);

  // There is no ready message: a socket can be used once it is open.
  console.log('5/7 Connecting the Result WebSocket');
  resultSocket = createSocket('Result', `${websocketBaseUrl}/v1/conversations/${id}/results?token=${token}`);
  await waitForOpen(resultSocket);

  console.log('6/7 Connecting the Audio WebSocket and sending PCM16');
  audioSocket = createSocket('Audio', `${websocketBaseUrl}/v1/audio?conversation_id=${id}&audio_format=pcm16&token=${token}`);
  await waitForOpen(audioSocket);
  await sendSilence(audioSocket);
  if (refusals.length > 0) throw new Error(`The server refused a connection: ${refusals.join('; ')}`);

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

function createSocket(name, url) {
  const socket = new WebSocket(url, { headers: { Origin: origin } });
  let closedHere = false;
  socket.closeFromHere = () => { closedHere = true; socket.close(1000); };
  socket.on('message', (data, isBinary) => {
    if (isBinary) return;
    let payload;
    try { payload = JSON.parse(data.toString()); } catch { return; }
    if (payload?.type === 'system.error') refusals.push(`${name} system.error ${payload.data?.reason ?? ''} ${readPublicMessage(payload)}`.trim());
  });
  socket.on('close', (code, reason) => {
    if (!closedHere) refusals.push(`${name} closed ${code} ${reason.toString()}`.trim());
  });
  return socket;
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
    vad: {
      enabled: false,
    },
  };
}

function closeSocket(socket) {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    socket.closeFromHere();
  }
}
