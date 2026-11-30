// A stand-in for the Tellus /v1 API on localhost. It records every call in order and every message
// on every socket, and answers like the public server does.
import http from 'node:http';
import { WebSocketServer } from 'ws';

export const CONVERSATION_ID = 'conversation-1';

/**
 * @param onAudioMessage `(record, message, mock)` for each message on a /v1/audio socket, where
 *   message is `{ binary: true, data }` or `{ binary: false, json }`.
 * @param tokenTtlMs how long the issued access tokens last.
 */
export async function startMockTellus({ onAudioMessage = () => {}, tokenTtlMs = 15 * 60_000 } = {}) {
  const mock = {
    calls: [],
    requests: [],
    audioSockets: [],
    resultSockets: [],
    tokens: [],
    ended: false,
    /** Sends a message on the newest Result WebSocket. */
    sendResult(message) {
      mock.resultSockets.at(-1)?.socket.send(JSON.stringify(message));
    },
    /** Sends `system.error`, then closes the socket with the same code and reason. */
    closeWithError(record, code, reason, extra = {}) {
      record.socket.send(JSON.stringify({ type: 'system.error', statusCode: String(code), message: [`Mock ${reason}.`], data: { reason, ...extra } }));
      record.socket.close(code, reason);
    },
    end() {
      mock.ended = true;
      for (const record of mock.audioSockets) record.socket.close(1000, 'conversation_ended');
      mock.sendResult({ type: 'conversation.ended', data: { conversation_id: CONVERSATION_ID, subject_id: null, ended_at: Date.now() } });
      mock.resultSockets.at(-1)?.socket.close(1000, 'conversation_ended');
    },
  };

  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    mock.calls.push(`${request.method} ${request.url}`);
    mock.requests.push({ url: request.url, authorization: request.headers.authorization, body: body ? JSON.parse(body) : null });
    const reply = (status, json) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(json));
    };
    const envelope = (status, data) => reply(status, { statusCode: String(status), message: ['OK'], data });

    switch (request.url) {
      case '/v1/conversations':
        return envelope(201, { conversation_id: CONVERSATION_ID });
      case `/v1/conversations/${CONVERSATION_ID}/settings`:
        return envelope(200, { conversation_id: CONVERSATION_ID, revision: 1, ...JSON.parse(body) });
      case '/v1/access-tokens': {
        const token = `tl_at_mock-${mock.tokens.length + 1}`;
        mock.tokens.push(token);
        return reply(201, { access_token: token, expires_at_ms: Date.now() + tokenTtlMs });
      }
      case `/v1/conversations/${CONVERSATION_ID}/end`:
        if (mock.ended) return reply(410, { statusCode: '410', message: ['Conversation has ended.'], data: {} });
        envelope(200, { conversation_id: CONVERSATION_ID, ended: true });
        return mock.end();
      default:
        return reply(404, { statusCode: '404', message: ['Not found.'], data: {} });
    }
  });

  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const record = { url: request.url, authorization: request.headers.authorization, messages: [], socket: ws };
      const audio = request.url.startsWith('/v1/audio');
      mock.calls.push(`WS ${request.url.split('?')[0]}`);
      (audio ? mock.audioSockets : mock.resultSockets).push(record);
      ws.on('message', (data, isBinary) => {
        const message = isBinary ? { binary: true, data } : { binary: false, json: JSON.parse(data.toString()) };
        record.messages.push(message);
        if (audio) onAudioMessage(record, message, mock);
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  mock.httpUrl = `http://127.0.0.1:${port}`;
  mock.wsUrl = `ws://127.0.0.1:${port}`;
  mock.close = () => new Promise((resolve) => {
    for (const client of sockets.clients) client.terminate();
    server.closeAllConnections();
    server.close(resolve);
  });
  return mock;
}

/** The binary frames and the audio.status messages of one /v1/audio socket. */
export function framesOf(record) {
  return record.messages.filter((message) => message.binary).map((message) => message.data);
}

export function statusesOf(record) {
  return record.messages.filter((message) => !message.binary).map((message) => message.json);
}
