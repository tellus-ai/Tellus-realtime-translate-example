import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealtimeApi } from '../electron/realtimeApi';
import {
  RealtimeTranslationSession,
  type CaptureVadStatus,
  type CapturedAudioChunk,
  type MicrophoneCapture,
  type RealtimeWebSocket,
} from '../electron/realtime/RealtimeTranslationSession';

// The example server that holds the API key. The app never has the key.
const API_BASE_URL = 'http://127.0.0.1:5173/__tellus/api';
const END_PATH = '/v1/conversations/conversation-1/end';
const TOKEN_PATH = '/v1/access-tokens';
const TOKEN_LIFETIME_MS = 15 * 60_000;
const NETWORK_FAILURE = 'network failure';
const ENDED_BY_SERVER = { phase: 'ended', error: null };
const RATE_LIMITED = 'audio_pipeline_activation_rate_limited';
const input = { sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: true };

/** What the client sent, closed, and requested, in the order it happened. */
let timeline: string[];

/** The REST side of the server. Tests change these fields to script its answers. */
const server = {
  requests: [] as string[],
  settings: [] as unknown[],
  settingsStatus: 200,
  /** Statuses for the next `POST /end` calls; 200 once the list is empty. */
  endStatuses: [] as number[],
  /** Whether a successful `POST /end` is followed by `conversation.ended` and 1000 on Result. */
  sendsEnded: true,
  /** Answers for the next `POST /v1/access-tokens` calls; a new token once the list is empty. */
  tokenReplies: [] as Array<number | typeof NETWORK_FAILURE>,
  tokensIssued: 0,
};

class FakeCapture implements MicrophoneCapture {
  audioSdkReady = true;
  vadEnabled: boolean | null = null;
  paused = false;
  stopped = false;
  started = false;
  authorized = false;
  expired = false;
  sequence = 0;
  startError: Error | null = null;
  status: CaptureVadStatus = { denoiseActive: false, vadReady: true, vadGateState: 'closed', vadProbability: 0, vadIsSpeech: false };
  private chunkCallback: ((error: Error | null, chunk: CapturedAudioChunk) => unknown) | null = null;
  private errorCallback: ((error: Error | null, detail: { message: string; recoverable: boolean }) => unknown) | null = null;
  private nextPayload = 1;

  /** True while the native engine delivers audio. */
  get capturing(): boolean {
    return this.started && !this.stopped && !this.paused;
  }

  onError(callback: (error: Error | null, detail: { message: string; recoverable: boolean }) => unknown): void {
    this.errorCallback = callback;
  }

  start(callback: (error: Error | null, chunk: CapturedAudioChunk) => unknown): void {
    if (this.startError) throw this.startError;
    if (!this.authorized) throw new Error('engine_authorization_required');
    this.started = true;
    this.stopped = false;
    this.paused = false;
    this.chunkCallback = callback;
  }

  createAuthorizationRequest() { return { nativeInstanceId: 'instance', nonce: `nonce-${++this.sequence}`, sequence: this.sequence }; }
  applyAuthorization(token: string) {
    if (token !== `permit-${this.sequence}`) throw new Error('engine_authorization_invalid');
    this.authorized = true;
    this.expired = false;
    return this.getAuthorizationStatus();
  }
  getAuthorizationStatus() {
    if (this.expired) return { state: 'expired' as const, remainingMs: 0 };
    return { state: this.authorized ? 'authorized' as const : 'unapproved' as const, remainingMs: this.authorized ? 600_000 : 0 };
  }
  invalidateAuthorization() { this.authorized = false; this.stop(); }
  /** The native engine stops by itself when its permit runs out. */
  expire(): void { this.expired = true; this.stop(); }

  pause(): void { this.paused = true; }
  resume(): void {
    if (!this.authorized || this.stopped) throw new Error('engine_authorization_restart_required');
    this.paused = false;
  }
  stop(): void { this.stopped = true; }
  setVadEnabled(enabled: boolean): void { this.vadEnabled = enabled; }
  getStatus(): CaptureVadStatus { return this.status; }

  emit(gateEvent?: 'speech_gate_opened' | 'speech_gate_closed'): void {
    if (gateEvent) {
      const open = gateEvent === 'speech_gate_opened';
      this.status = { ...this.status, vadReady: true, vadGateState: open ? 'open' : 'closed', vadProbability: open ? 0.9 : 0.1, vadIsSpeech: open };
    }
    this.chunkCallback?.(null, {
      data: { microphone: new Uint8Array([this.nextPayload++]) },
      sampleCount: 320,
      ...(gateEvent ? { gateEvent } : {}),
    });
  }

  fail(message: string): void {
    this.errorCallback?.(null, { message, recoverable: false });
  }
}

type SocketEvent = 'open' | 'message' | 'close' | 'error';
type SocketListener = (event: any) => void;
interface AuthorizationRequest { type: string; access_token: string; engine: { sequence: number } }

/**
 * Calls its listeners the way the `ws` package does: one list per socket in the order they were
 * added, with an `on*` property as one entry of that list, and a listener that is removed while
 * an event is delivered still receives that event.
 */
class FakeSocket implements RealtimeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeSocket[] = [];
  /** What the server does with a new connection. Tests replace it to refuse or stall one. */
  static onConnect: (socket: FakeSocket) => void;
  /** What the server does with `audio.authenticate` and `engine.renew`. */
  static onAuthorize: (socket: FakeSocket) => void;

  readonly kind: 'result' | 'audio';
  /** `audio.status` messages and audio frames. */
  readonly sent: Array<string | Uint8Array> = [];
  readonly authorizationRequests: AuthorizationRequest[] = [];
  readyState = FakeSocket.CONNECTING;
  private listeners: Array<{ type: SocketEvent; listener: SocketListener; attribute: boolean }> = [];

  /** `accessToken` is what the client sends in the Authorization header of the handshake. */
  constructor(readonly url: string, readonly accessToken: string) {
    this.kind = url.includes('/v1/audio?') ? 'audio' : 'result';
    FakeSocket.instances.push(this);
    queueMicrotask(() => FakeSocket.onConnect(this));
  }

  get query(): URLSearchParams {
    return new URL(this.url).searchParams;
  }

  get onopen() { return this.attribute('open'); }
  set onopen(listener: SocketListener | null) { this.setAttribute('open', listener); }
  get onmessage() { return this.attribute('message'); }
  set onmessage(listener: SocketListener | null) { this.setAttribute('message', listener); }
  get onclose() { return this.attribute('close'); }
  set onclose(listener: SocketListener | null) { this.setAttribute('close', listener); }
  get onerror() { return this.attribute('error'); }
  set onerror(listener: SocketListener | null) { this.setAttribute('error', listener); }

  addEventListener(type: string, listener: SocketListener): void {
    this.listeners.push({ type: type as SocketEvent, listener, attribute: false });
  }

  removeEventListener(type: string, listener: SocketListener): void {
    this.listeners = this.listeners.filter(
      (item) => item.attribute || item.type !== type || item.listener !== listener,
    );
  }

  /** The server accepts the connection. Neither socket sends a ready message. */
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.emit('open', {});
  }

  receive(message: object): void {
    this.emit('message', { data: JSON.stringify(message) });
  }

  /** A close that the client did not start. */
  serverClose(code: number, reason = ''): void {
    this.readyState = FakeSocket.CLOSED;
    this.emit('close', { code, reason });
  }

  /** The server rejects the socket: `system.error`, then a close with the same reason. */
  refuse(code: number, reason: string, message: string, data: object = {}): void {
    this.receive(systemError(code, reason, message, data));
    this.serverClose(code, reason);
  }

  /** The server approves the engine request that is waiting for an answer. */
  authorize(): void {
    const request = this.authorizationRequests.at(-1)!;
    this.receive({
      type: request.type === 'engine.renew' ? 'engine.renewed' : 'engine.authorized',
      version: 1,
      sequence: request.engine.sequence,
      token: `permit-${request.engine.sequence}`,
      renew_after_ms: 540_000,
    });
  }

  /** The server answers the engine request with `engine.denied`. */
  deny(code: string, retryable = false): void {
    const sequence = this.authorizationRequests.at(-1)!.engine.sequence;
    this.receive({ type: 'engine.denied', version: 1, sequence, code, retryable });
  }

  send(data: string | Uint8Array): void {
    if (typeof data === 'string') {
      const message = JSON.parse(data) as AuthorizationRequest;
      if (['audio.authenticate', 'engine.renew'].includes(message.type)) {
        // The real server permits only one initial authentication on each Audio socket.
        if (message.type === 'audio.authenticate' && this.authorizationRequests.length > 0) {
          throw new Error('engine_request_replayed');
        }
        this.authorizationRequests.push(message);
        queueMicrotask(() => FakeSocket.onAuthorize(this));
        return;
      }
    }
    this.sent.push(data);
    timeline.push(typeof data === 'string' ? describeStatus(data) : 'audio frame');
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED;
    timeline.push(`${this.kind} close`);
  }

  get detached(): boolean {
    return [this.onopen, this.onmessage, this.onclose, this.onerror].every((handler) => handler === null);
  }

  private attribute(type: SocketEvent): SocketListener | null {
    return this.listeners.find((item) => item.attribute && item.type === type)?.listener ?? null;
  }

  private setAttribute(type: SocketEvent, listener: SocketListener | null): void {
    this.listeners = this.listeners.filter((item) => !item.attribute || item.type !== type);
    if (listener) this.listeners.push({ type, listener, attribute: true });
  }

  private emit(type: SocketEvent, event: object): void {
    for (const item of [...this.listeners]) {
      if (item.type === type) item.listener(event);
    }
  }
}

function describeStatus(raw: string): string {
  const status = JSON.parse(raw) as { mic: { state: string }; vad: { event?: string } };
  return ['audio.status', status.mic.state, status.vad.event].filter(Boolean).join(' ');
}

function readStatus(value: string | Uint8Array | undefined): Record<string, any> {
  if (typeof value !== 'string') throw new Error('Expected JSON status');
  return JSON.parse(value) as Record<string, any>;
}

function reply(status: number, data: unknown = {}, message = 'ok'): Response {
  const body = JSON.stringify({ statusCode: String(status), message: [message], data });
  return { ok: status < 300, status, text: async () => body } as Response;
}

async function fakeFetch(url: string, init: RequestInit): Promise<Response> {
  const pathname = url.replace(API_BASE_URL, '');
  server.requests.push(`${init.method} ${pathname}`);
  timeline.push(`${init.method} ${pathname}`);
  if (pathname === '/v1/conversations') return reply(201, { conversation_id: 'conversation-1' });
  if (pathname === TOKEN_PATH) {
    const status = server.tokenReplies.shift() ?? 201;
    if (status === NETWORK_FAILURE) throw new TypeError('Failed to fetch');
    // This route answers without the common envelope.
    const body = status === 201
      ? { access_token: `token-${server.tokensIssued += 1}`, expires_at_ms: Date.now() + TOKEN_LIFETIME_MS }
      : { detail: `Token refused with ${status}.` };
    return { ok: status < 300, status, text: async () => JSON.stringify(body) } as Response;
  }
  if (pathname.endsWith('/settings')) {
    if (server.settingsStatus !== 200) return reply(server.settingsStatus, null, 'Unsupported language.');
    server.settings.push(JSON.parse(String(init.body)));
  }
  if (pathname === END_PATH) {
    const status = server.endStatuses.shift() ?? 200;
    if (status === 503) return reply(503, null, 'Temporarily unavailable.');
    if (status !== 200) return reply(status, null, 'Conversation has already ended.');
    if (server.sendsEnded) {
      for (const socket of FakeSocket.instances.filter((item) => item.readyState === FakeSocket.OPEN)) {
        if (socket.kind === 'result') socket.receive({ type: 'conversation.ended', data: {} });
        socket.serverClose(1000, 'conversation_ended');
      }
    }
  }
  return reply(200);
}

function systemError(code: number, reason: string, message: string, data: object = {}) {
  return { type: 'system.error', statusCode: String(code), message: [message], data: { reason, ...data } };
}

/** A result message with one item. A preview carries `order_seq` in `data`, a final in the item. */
function result(eventType: string, orderSeq: number, text: string, targetLanguage: string | null = null) {
  const isTranscript = eventType.startsWith('transcript.');
  const isFinal = eventType.endsWith('.final');
  const item = {
    ...(isFinal ? { order_seq: orderSeq } : {}),
    [isTranscript ? 'transcript' : 'translation']: text,
    source_language: 'ko-KR',
    ...(isTranscript ? {} : { target_language: targetLanguage }),
    speaker_id: '1',
    start_ms: 0,
    end_ms: 480,
  };
  return {
    type: eventType,
    data: {
      conversation_id: 'conversation-1',
      ...(isFinal ? {} : { order_seq: orderSeq }),
      [isTranscript ? 'utterances' : 'translations']: [item],
    },
  };
}

function createSession() {
  const capture = new FakeCapture();
  const session = new RealtimeTranslationSession(
    { websocketBaseUrl: 'wss://example.test' },
    createRealtimeApi({ apiBaseUrl: API_BASE_URL }, fakeFetch),
    async (denoiseEnabled) => { capture.status.denoiseActive = denoiseEnabled; return capture; },
    (url, accessToken) => new FakeSocket(url, accessToken),
  );
  return { session, capture };
}

async function startSession(clientVad = false) {
  const created = createSession();
  await created.session.start({ ...input, clientVad });
  const [resultSocket, audioSocket] = FakeSocket.instances;
  return { ...created, resultSocket: resultSocket!, audioSocket: audioSocket! };
}

/** Runs everything that is ready to run without moving the clock. */
const flush = () => vi.advanceTimersByTimeAsync(0);
const endRequests = () => server.requests.filter((request) => request === `POST ${END_PATH}`);
const tokenRequests = () => server.requests.filter((request) => request === `POST ${TOKEN_PATH}`);
const socketKinds = () => FakeSocket.instances.map((socket) => socket.kind);
const latest = () => FakeSocket.instances.at(-1)!;
const frames = (socket: FakeSocket) => socket.sent.filter((item) => item instanceof Uint8Array);

/** Checks that the next socket is opened exactly `delayMs` from now, and returns it. */
async function reopenedAfter(delayMs: number): Promise<FakeSocket> {
  const count = FakeSocket.instances.length;
  await vi.advanceTimersByTimeAsync(delayMs - 1);
  expect(FakeSocket.instances).toHaveLength(count);
  await vi.advanceTimersByTimeAsync(1);
  expect(FakeSocket.instances.length).toBeGreaterThan(count);
  return latest();
}

beforeEach(() => {
  vi.useFakeTimers();
  timeline = [];
  Object.assign(server, {
    requests: [],
    settings: [],
    settingsStatus: 200,
    endStatuses: [],
    sendsEnded: true,
    tokenReplies: [],
    tokensIssued: 0,
  });
  FakeSocket.instances = [];
  FakeSocket.onConnect = (socket) => socket.open();
  FakeSocket.onAuthorize = (socket) => socket.authorize();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RealtimeTranslationSession with the audio engine', () => {
  it('uses client VAD by default: vadEnabled, client_vad true, and each gate status before its frame', async () => {
    const { session, capture } = createSession();
    // The default Start input of the example (the VAD toggle starts checked).
    await session.start(input);
    const audioSocket = FakeSocket.instances[1]!;
    capture.emit();
    capture.emit('speech_gate_opened');
    capture.emit();
    capture.emit('speech_gate_closed');

    expect(audioSocket.url).toBe('wss://example.test/v1/audio?conversation_id=conversation-1&audio_format=opus');
    expect(capture.vadEnabled).toBe(true);
    expect(server.settings).toEqual([
      { languages: ['ko-KR', 'en-US'], transcription: { client_vad: true } },
    ]);
    const messages = audioSocket.sent;
    expect(readStatus(messages[0])).toMatchObject({ status_seq: 1, boundary_sample: 0, mic: { state: 'capturing' }, vad: { enabled: true } });
    expect(messages[1]).toEqual(new Uint8Array([1]));
    expect(readStatus(messages[2])).toMatchObject({ status_seq: 2, boundary_sample: 320, mic: { state: 'capturing' }, vad: { enabled: true, event: 'speech_gate_opened' } });
    expect(messages[3]).toEqual(new Uint8Array([2]));
    expect(messages[4]).toEqual(new Uint8Array([3]));
    expect(readStatus(messages[5])).toMatchObject({ status_seq: 3, boundary_sample: 960, vad: { enabled: true, event: 'speech_gate_closed' } });
    expect(messages[6]).toEqual(new Uint8Array([4]));
    expect(session.getSnapshot()).toMatchObject({ audioSdkReady: true, vad: { enabled: true, ready: true, mode: 'silero', gate: 'closed' } });

    await session.stop();
    expect(endRequests()).toHaveLength(1);
    expect(capture.stopped).toBe(true);
    expect(readStatus(messages.at(-1))).toMatchObject({ mic: { state: 'idle' } });
    expect(session.getSnapshot()).toMatchObject({ phase: 'ended', audioSdkReady: false });
  });

  it('does not send a chunk without audio data, but still announces its gate event', async () => {
    const { session, capture, audioSocket } = await startSession(true);
    const deliver = (capture as unknown as { chunkCallback: (error: Error | null, chunk: CapturedAudioChunk) => void }).chunkCallback;
    capture.status = { ...capture.status, vadGateState: 'open', vadIsSpeech: true, vadProbability: 0.9 };
    deliver(null, { data: { microphone: new Uint8Array(0) }, sampleCount: 320, gateEvent: 'speech_gate_opened' });

    expect(audioSocket.sent).toHaveLength(2);
    expect(readStatus(audioSocket.sent[1])).toMatchObject({ vad: { event: 'speech_gate_opened' } });
    await session.stop();
  });

  it('turns the engine gate off for server VAD', async () => {
    const { session, capture, audioSocket } = await startSession(false);
    capture.emit();

    const messages = audioSocket.sent;
    expect(capture.vadEnabled).toBe(false);
    expect(readStatus(messages[0])).toMatchObject({ vad: { enabled: false } });
    expect(messages[1]).toEqual(new Uint8Array([1]));
    expect(session.getSnapshot().vad.mode).toBe('disabled');
    await session.stop();
  });

  it('closes an open boundary before pausing and re-opens it when speech continues after resume', async () => {
    const { session, capture, audioSocket } = await startSession(true);
    capture.emit('speech_gate_opened');
    await session.pause();

    const messages = audioSocket.sent;
    expect(capture.paused).toBe(true);
    expect(readStatus(messages[3])).toMatchObject({ boundary_sample: 320, mic: { state: 'capturing' }, vad: { event: 'speech_gate_closed' } });
    expect(readStatus(messages[4])).toMatchObject({ boundary_sample: 320, mic: { state: 'paused' } });
    expect(readStatus(messages[4]).vad).not.toHaveProperty('event');

    await session.resume();
    capture.emit();
    expect(capture.paused).toBe(false);
    expect(readStatus(messages[5])).toMatchObject({ mic: { state: 'capturing' } });
    expect(readStatus(messages[6])).toMatchObject({ boundary_sample: 320, vad: { event: 'speech_gate_opened' } });
    expect(messages[7]).toEqual(new Uint8Array([2]));
    await session.stop();
  });

  it('reconnects with a fresh sample cursor while status_seq keeps increasing', async () => {
    const { session, capture, audioSocket } = await startSession(true);
    capture.emit('speech_gate_opened');
    audioSocket.serverClose(1006);

    expect(session.getSnapshot().phase).toBe('reconnecting');
    expect(capture.stopped).toBe(true);
    const reopened = await reopenedAfter(1_000);
    expect(session.getSnapshot().phase).toBe('recording');
    expect(capture.paused).toBe(false);

    capture.emit();
    const messages = reopened.sent;
    expect(readStatus(messages[0])).toMatchObject({ status_seq: 3, boundary_sample: 0, mic: { state: 'capturing' } });
    expect(messages[1]).toEqual(new Uint8Array([2]));
    await session.stop();
  });

  it('ends the conversation when the engine reports a fatal capture error', async () => {
    const { session, capture } = await startSession(true);
    capture.fail('device lost');
    await flush();

    expect(session.getSnapshot()).toMatchObject({ phase: 'error', error: 'Audio capture failed: device lost' });
    expect(endRequests()).toHaveLength(1);
  });

  it('shows a malformed Result message as an error and keeps the session running', async () => {
    const { session, capture, resultSocket } = await startSession();
    resultSocket.receive({ type: 'transcript.final', data: { conversation_id: 'conversation-1' } });

    expect(session.getSnapshot()).toMatchObject({
      phase: 'recording',
      error: 'Invalid Result WebSocket payload.',
      resultConnection: 'open',
      audioConnection: 'open',
    });
    expect(capture.capturing).toBe(true);
    resultSocket.receive(result('transcript.final', 0, '안녕하세요.'));
    expect(session.getSnapshot().rows).toHaveLength(1);
    expect(endRequests()).toEqual([]);
  });

  it('rejects identical languages without creating a conversation', async () => {
    const { session } = createSession();
    await session.start({ ...input, targetLanguage: 'ko-KR' });

    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', error: 'Select two different languages.' });
    expect(server.requests).toEqual([]);
  });
});

describe('RealtimeTranslationSession credentials', () => {
  it('creates, saves settings, issues one token, and opens both /v1 sockets with it in a header', async () => {
    const { resultSocket, audioSocket } = await startSession();
    expect(server.requests).toEqual([
      'POST /v1/conversations',
      'POST /v1/conversations/conversation-1/settings',
      `POST ${TOKEN_PATH}`,
    ]);
    expect(resultSocket.url).toBe('wss://example.test/v1/conversations/conversation-1/results');
    expect(audioSocket.url).toBe('wss://example.test/v1/audio?conversation_id=conversation-1&audio_format=opus');
    expect([resultSocket.accessToken, audioSocket.accessToken]).toEqual(['token-1', 'token-1']);
    // `ws` can send a header, so the token stays out of the URL.
    for (const socket of FakeSocket.instances) expect(socket.query.has('token')).toBe(false);
    expect(audioSocket.authorizationRequests).toMatchObject([{ type: 'audio.authenticate', access_token: 'token-1' }]);
  });

  it('holds no API key: every REST call goes to the example server without a credential', async () => {
    const calls: Array<[string, RequestInit]> = [];
    const session = new RealtimeTranslationSession(
      { websocketBaseUrl: 'wss://example.test' },
      createRealtimeApi({ apiBaseUrl: API_BASE_URL }, (url, init) => { calls.push([url, init]); return fakeFetch(url, init); }),
      async () => new FakeCapture(),
      (url, accessToken) => new FakeSocket(url, accessToken),
    );
    await session.start(input);
    await session.stop();
    expect(calls.map(([url]) => url.replace(API_BASE_URL, ''))).toEqual([
      '/v1/conversations', '/v1/conversations/conversation-1/settings', TOKEN_PATH, END_PATH,
    ]);
    for (const [url, init] of calls) {
      expect(url.startsWith(`${API_BASE_URL}/v1/`)).toBe(true);
      expect(init.headers).toEqual({ 'Content-Type': 'application/json', 'X-Tellus-Example-Api': '1' });
    }
    expect(JSON.parse(String(calls[2]![1].body))).toEqual({ session_kind: 'conversation', session_id: 'conversation-1' });
  });

  it('reuses the token for a reconnect and for an engine renewal while it is valid', async () => {
    const { audioSocket } = await startSession();
    audioSocket.serverClose(1006);
    const reopened = await reopenedAfter(1_000);
    expect(reopened.accessToken).toBe('token-1');
    expect(reopened.authorizationRequests).toMatchObject([{ type: 'audio.authenticate', access_token: 'token-1' }]);
    expect(tokenRequests()).toHaveLength(1);
  });

  it('issues a new token for a reconnect once the first is about to expire', async () => {
    const { session, audioSocket } = await startSession();
    await vi.advanceTimersByTimeAsync(TOKEN_LIFETIME_MS - 60_000);
    audioSocket.serverClose(1006);
    const reopened = await reopenedAfter(1_000);
    expect(reopened.accessToken).toBe('token-2');
    expect(reopened.authorizationRequests).toMatchObject([{ type: 'audio.authenticate', access_token: 'token-2' }]);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
  });

  it('fails the start and ends the Conversation when no token is issued', async () => {
    server.tokenReplies = [401];
    const { session } = createSession();
    await session.start(input);
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', error: 'Token refused with 401.' });
    expect(FakeSocket.instances).toEqual([]);
    expect(endRequests()).toHaveLength(1);
  });

  it('fails the start without a request when no example API server is configured', async () => {
    const session = new RealtimeTranslationSession(
      { websocketBaseUrl: 'wss://example.test' },
      createRealtimeApi({ apiBaseUrl: null }, fakeFetch),
      async () => new FakeCapture(),
      (url, accessToken) => new FakeSocket(url, accessToken),
    );
    await session.start(input);
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'error' });
    expect(session.getSnapshot().error).toContain('TELLUS_EXAMPLE_API_URL');
    expect(server.requests).toEqual([]);
    expect(FakeSocket.instances).toEqual([]);
  });

  describe('when the token for a reconnect cannot be issued', () => {
    async function reconnectWithExpiredToken(...replies: typeof server.tokenReplies) {
      const started = await startSession();
      await vi.advanceTimersByTimeAsync(TOKEN_LIFETIME_MS);
      server.tokenReplies = replies;
      started.audioSocket.serverClose(1006);
      await vi.advanceTimersByTimeAsync(1_000);
      return started;
    }

    it.each([404, 410])('shows the Conversation as ended, without POST /end, after %i', async (status) => {
      const { session } = await reconnectWithExpiredToken(status);
      expect(session.getSnapshot()).toMatchObject(ENDED_BY_SERVER);
      expect(endRequests()).toEqual([]);
      expect(socketKinds()).toEqual(['result', 'audio']);
    });

    it('stops with the server message after 401', async () => {
      const { session } = await reconnectWithExpiredToken(401);
      expect(session.getSnapshot()).toMatchObject({ phase: 'error', error: 'Token refused with 401.' });
      expect(endRequests()).toHaveLength(1);
    });

    // 504: the example server asked Tellus and got no answer in time.
    it.each([
      ['the request gets no response', NETWORK_FAILURE],
      ['the example server answers 504', 504],
      ['the example server answers 503', 503],
    ] as const)('keeps reconnecting with backoff when %s', async (_name, failure) => {
      // The request itself is repeated after 1, 2, and 5 seconds before the attempt gives up.
      const failures = Array<typeof failure>(4).fill(failure);
      const { session } = await reconnectWithExpiredToken(...failures);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', error: null });
      expect(socketKinds()).toEqual(['result', 'audio']);

      await reopenedAfter(2_000);
      expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
    });
  });
});

describe('RealtimeTranslationSession engine authorization', () => {
  it('waits for execution approval before starting native capture or sending audio status', async () => {
    FakeSocket.onAuthorize = () => {};
    const { session, capture } = createSession();
    const starting = session.start(input);
    await flush();
    const audioSocket = latest();
    expect(audioSocket.authorizationRequests).toMatchObject([{ type: 'audio.authenticate', access_token: 'token-1' }]);
    expect(capture.started).toBe(false);
    expect(audioSocket.sent).toEqual([]);
    expect(session.getSnapshot()).toMatchObject({ phase: 'connecting', audioConnection: 'open' });

    audioSocket.authorize();
    await starting;
    expect(capture.started).toBe(true);
    await session.stop();
  });

  it('fails the start with the server message when the initial authorization is refused', async () => {
    FakeSocket.onAuthorize = (socket) =>
      socket.refuse(1008, 'engine_authentication_failed', 'The API key is not valid.');
    const { session, capture } = createSession();
    await session.start(input);
    await flush();

    expect(capture.started).toBe(false);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The API key is not valid. (engine_authentication_failed)',
    });
    expect(endRequests()).toHaveLength(1);
  });

  it('fails the start when the authorization is not answered within its 10 seconds', async () => {
    FakeSocket.onAuthorize = () => {};
    const { session, capture } = createSession();
    const starting = session.start(input);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(session.getSnapshot().phase).toBe('connecting');
    await vi.advanceTimersByTimeAsync(1);
    await starting;

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The realtime connection closed while starting. (audio closed: 1006)',
    });
    expect(capture.started).toBe(false);
    expect(endRequests()).toHaveLength(1);
  });

  it('gives the authorization its own 10 seconds after /audio opened', async () => {
    FakeSocket.onConnect = (socket) => {
      if (socket.kind === 'result') socket.open();
    };
    FakeSocket.onAuthorize = () => {};
    const { session, capture } = createSession();
    const starting = session.start(input);
    await vi.advanceTimersByTimeAsync(6_000);
    const audioSocket = latest();
    audioSocket.open();
    // 12 seconds after the socket was created, 6 seconds after it opened.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'connecting', audioConnection: 'open' });

    audioSocket.authorize();
    await starting;
    expect(session.getSnapshot().phase).toBe('recording');
    expect(capture.capturing).toBe(true);
  });

  it('renews while paused with a current access token, and stops when the renewal is refused', async () => {
    const { session, capture, audioSocket } = await startSession(true);
    await session.pause();
    await vi.advanceTimersByTimeAsync(480_000);
    expect(audioSocket.authorizationRequests.at(-1)).toMatchObject({ type: 'engine.renew', access_token: 'token-1' });
    expect(capture.authorized).toBe(true);
    expect(session.getSnapshot().phase).toBe('paused');

    FakeSocket.onAuthorize = (socket) =>
      socket.refuse(1008, 'engine_authentication_failed', 'The API key is not valid.');
    await vi.advanceTimersByTimeAsync(480_000);
    // 16 minutes in, the first token has expired, so the renewal carries the next one.
    expect(audioSocket.authorizationRequests.at(-1)).toMatchObject({ type: 'engine.renew', access_token: 'token-2' });
    expect(capture.authorized).toBe(false);
    expect(capture.stopped).toBe(true);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The API key is not valid. (engine_authentication_failed)',
    });
    expect(endRequests()).toHaveLength(1);
  });

  it('leaves a retryable renewal denial to the authorization module', async () => {
    const { session, capture, audioSocket } = await startSession();
    FakeSocket.onAuthorize = (socket) => socket.deny('engine_authorization_unavailable', true);
    await vi.advanceTimersByTimeAsync(480_000);
    expect(audioSocket.authorizationRequests).toHaveLength(2);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null });
    expect(capture.capturing).toBe(true);

    // The module asks again one second later, on the same socket.
    FakeSocket.onAuthorize = (socket) => socket.authorize();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(audioSocket.authorizationRequests).toHaveLength(3);
    expect(socketKinds()).toEqual(['result', 'audio']);
    expect(capture.authorized).toBe(true);
  });

  it('re-authorizes after reconnect while paused and starts only on resume', async () => {
    const { session, capture, audioSocket } = await startSession(true);
    await session.pause();
    audioSocket.serverClose(1006);
    expect(capture.authorized).toBe(false);
    await reopenedAfter(1_000);
    expect(capture.authorized).toBe(true);
    expect(capture.stopped).toBe(true);
    expect(session.getSnapshot().phase).toBe('paused');
    await session.resume();
    expect(capture.stopped).toBe(false);
    expect(session.getSnapshot().phase).toBe('recording');
    await session.stop();
  });

  it('ends the session if re-authorization is refused instead of repeatedly reconnecting', async () => {
    const { session, capture, audioSocket } = await startSession(true);
    FakeSocket.onAuthorize = (socket) =>
      socket.refuse(1008, 'engine_authentication_failed', 'The API key is not valid.');
    audioSocket.serverClose(1006);
    await reopenedAfter(1_000);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The API key is not valid. (engine_authentication_failed)',
    });
    expect(capture.stopped).toBe(true);
    expect(endRequests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    // Only `/audio` was reopened, once.
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
  });

  it('keeps the system.error of /audio for the close that follows, although capture has already stopped', async () => {
    const { session, capture, audioSocket } = await startSession();
    audioSocket.receive(systemError(1013, 'worker_capacity_exceeded', 'No worker capacity.'));
    await flush();
    // The authorization module gave the socket up, which stops native capture. Nothing is shown.
    expect(capture.authorized).toBe(false);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null, audioConnection: 'open' });

    // Like `reconnecting`, Pause waits for the close to be handled.
    await session.pause();
    expect(session.getSnapshot().phase).toBe('recording');

    audioSocket.serverClose(1013, 'worker_capacity_exceeded');
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', error: null });
    expect(endRequests()).toEqual([]);

    await reopenedAfter(1_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
    expect(capture.capturing).toBe(true);
    // The one close was handled once: no second reconnect is waiting.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
  });

  it('handles a system.error that no close follows like a lost connection, 10 seconds later', async () => {
    const { session, audioSocket } = await startSession();
    audioSocket.receive(systemError(1011, 'internal_error', 'Internal error.'));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
    await vi.advanceTimersByTimeAsync(1);

    expect(audioSocket.readyState).toBe(FakeSocket.CLOSED);
    expect(audioSocket.detached).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting' });
    await reopenedAfter(1_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
  });

  it.each([
    ['in the same tick', false],
    ['after the authorization module reported it', true],
  ])('shows the Conversation as ended when a new /audio is refused before approval, the close arriving %s', async (_case, later) => {
    const { session, audioSocket } = await startSession();
    FakeSocket.onAuthorize = (socket) => {
      socket.receive(systemError(1008, 'conversation_ended', 'Conversation has already ended.'));
      // The close frame carries no reason here; the system.error that was kept supplies it.
      if (later) queueMicrotask(() => socket.serverClose(1008));
      else socket.serverClose(1008);
    };
    audioSocket.serverClose(1006);
    await reopenedAfter(1_000);

    expect(session.getSnapshot()).toMatchObject({
      ...ENDED_BY_SERVER,
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(endRequests()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
  });

  it('keeps reconnecting when the server approves the new /audio socket and refuses it right away', async () => {
    const { session, capture, audioSocket } = await startSession();
    FakeSocket.onAuthorize = (socket) => {
      socket.authorize();
      socket.receive(
        systemError(1013, RATE_LIMITED, 'Audio pipeline reconnect rate limit exceeded.', { retry_after_ms: 800 }),
      );
    };
    audioSocket.serverClose(1006);
    const refused = await reopenedAfter(1_000);
    // Approved, but given up in the same tick: capture does not start on this socket.
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', error: null });
    expect(capture.capturing).toBe(false);

    refused.serverClose(1013, RATE_LIMITED);
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', error: null });
    expect(capture.capturing).toBe(false);

    FakeSocket.onAuthorize = (socket) => socket.authorize();
    await reopenedAfter(2_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
    expect(capture.capturing).toBe(true);
  });

  it('reconnects when the authorization of a new /audio socket times out', async () => {
    const { session, capture, audioSocket } = await startSession();
    FakeSocket.onAuthorize = () => {};
    audioSocket.serverClose(1006);
    const unanswered = await reopenedAfter(1_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(unanswered.readyState).toBe(FakeSocket.OPEN);
    await vi.advanceTimersByTimeAsync(1);

    expect(unanswered.readyState).toBe(FakeSocket.CLOSED);
    expect(unanswered.detached).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', error: null });

    FakeSocket.onAuthorize = (socket) => socket.authorize();
    await reopenedAfter(2_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
    expect(capture.capturing).toBe(true);
    expect(endRequests()).toEqual([]);
  });

  it.each([
    ['engine.denied', 'engine_access_denied', (socket: FakeSocket) => socket.deny('engine_access_denied')],
    [
      'a reply without a permit',
      'engine_authorization_response_invalid',
      (socket: FakeSocket) => socket.receive({
        type: 'engine.authorized',
        version: 1,
        sequence: socket.authorizationRequests.at(-1)!.engine.sequence,
      }),
    ],
  ])('ends the session when a new /audio socket gets %s', async (_case, error, answer) => {
    const { session, capture, audioSocket } = await startSession();
    FakeSocket.onAuthorize = answer;
    audioSocket.serverClose(1006);
    await reopenedAfter(1_000);

    expect(session.getSnapshot()).toMatchObject({ phase: 'error', error });
    expect(capture.capturing).toBe(false);
    expect(endRequests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
  });

  it('ends the session when a renewal is denied for good', async () => {
    const { session, capture } = await startSession();
    FakeSocket.onAuthorize = (socket) => socket.deny('engine_access_denied');
    await vi.advanceTimersByTimeAsync(480_000);

    expect(session.getSnapshot()).toMatchObject({ phase: 'error', error: 'engine_access_denied' });
    expect(capture.capturing).toBe(false);
    expect(endRequests()).toHaveLength(1);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it('reopens only /audio when the module finds the permit expired, and stops once the API key is refused', async () => {
    const { session, capture, resultSocket, audioSocket } = await startSession();
    // The renewal fails for now, and the native permit runs out before another one succeeds.
    const failRenewalUntilExpiry = (socket: FakeSocket) => {
      capture.expire();
      socket.deny('engine_authorization_unavailable', true);
    };
    FakeSocket.onAuthorize = failRenewalUntilExpiry;
    await vi.advanceTimersByTimeAsync(480_000);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'reconnecting',
      error: null,
      resultConnection: 'open',
      audioConnection: 'closed',
    });
    expect(audioSocket.detached).toBe(true);
    expect(resultSocket.detached).toBe(false);

    FakeSocket.onAuthorize = (socket) => socket.authorize();
    await reopenedAfter(1_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
    expect(capture.capturing).toBe(true);
    expect(endRequests()).toEqual([]);

    // With an expired API key the server refuses the new socket, which ends the reconnects.
    FakeSocket.onAuthorize = failRenewalUntilExpiry;
    await vi.advanceTimersByTimeAsync(480_000);
    expect(session.getSnapshot().phase).toBe('reconnecting');
    FakeSocket.onAuthorize = (socket) =>
      socket.refuse(1008, 'engine_authentication_failed', 'The API key is not valid.');
    await reopenedAfter(1_000);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The API key is not valid. (engine_authentication_failed)',
    });
    expect(endRequests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio', 'audio']);
  });

  it('shows the Conversation as ended after 1008 engine_conversation_inactive', async () => {
    const { session, audioSocket } = await startSession();
    audioSocket.refuse(1008, 'engine_conversation_inactive', 'The Conversation is not active.');
    await flush();

    expect(session.getSnapshot()).toMatchObject(ENDED_BY_SERVER);
    expect(endRequests()).toEqual([]);
  });

  it('stops but leaves the Conversation open after 1008 engine_connection_superseded', async () => {
    const { session, audioSocket } = await startSession();
    audioSocket.refuse(1008, 'engine_connection_superseded', 'A newer audio connection replaced this one.');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Another device or tab took over the audio of this Conversation.',
    });
    expect(endRequests()).toEqual([]);
  });

  it('reopens /audio and authorizes again after 1008 engine_authorization_expired', async () => {
    const { session, capture, audioSocket } = await startSession();
    audioSocket.refuse(1008, 'engine_authorization_expired', 'The engine authorization expired.');
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', error: null });

    const reopened = await reopenedAfter(1_000);
    expect(reopened.authorizationRequests).toMatchObject([{ type: 'audio.authenticate' }]);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
    expect(capture.capturing).toBe(true);
    expect(endRequests()).toEqual([]);
  });
});

describe('RealtimeTranslationSession when the Conversation ends on the server', () => {
  it.each([
    'result',
    'audio',
  ] as const)('shows it as ended, without POST /end, when %s closes with 1000', async (kind) => {
    const { session, capture, resultSocket, audioSocket } = await startSession();
    (kind === 'result' ? resultSocket : audioSocket).serverClose(1000, 'conversation_ended');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      ...ENDED_BY_SERVER,
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(endRequests()).toEqual([]);
    expect(capture.capturing).toBe(false);
    expect([resultSocket.readyState, audioSocket.readyState]).toEqual([FakeSocket.CLOSED, FakeSocket.CLOSED]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it('takes the same path for conversation.ended', async () => {
    const { session, resultSocket, audioSocket } = await startSession();
    resultSocket.receive({ type: 'conversation.ended', data: { conversation_id: 'conversation-1' } });
    // Both sockets are detached at once, so the 1000 that follows is not handled a second time.
    expect([resultSocket.detached, audioSocket.detached]).toEqual([true, true]);
    await flush();

    expect(session.getSnapshot()).toMatchObject(ENDED_BY_SERVER);
    expect(endRequests()).toEqual([]);
  });

  it('treats system.error conversation_ended followed by 1008 as ended', async () => {
    const { session, resultSocket } = await startSession();
    resultSocket.receive(systemError(1008, 'conversation_ended', 'Conversation has already ended.'));
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null });
    resultSocket.serverClose(1008);
    await flush();

    expect(session.getSnapshot()).toMatchObject(ENDED_BY_SERVER);
    expect(endRequests()).toEqual([]);
  });

  it('treats 1008 as ended from the close reason alone, without a system.error', async () => {
    const { session, audioSocket } = await startSession();
    audioSocket.serverClose(1008, 'conversation_ended');
    await flush();

    expect(session.getSnapshot()).toMatchObject(ENDED_BY_SERVER);
    expect(endRequests()).toEqual([]);
  });
});

describe('RealtimeTranslationSession when the server refuses a socket', () => {
  it('stops with the server message and calls POST /end after 1008 interpretation_settings_changed', async () => {
    const { session, capture, audioSocket } = await startSession();
    audioSocket.receive(
      systemError(1008, 'interpretation_settings_changed', 'Interpretation worker revision conflict.'),
    );
    // The message alone changes nothing; the close decides.
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null });
    audioSocket.serverClose(1008, 'interpretation_settings_changed');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Interpretation worker revision conflict. (interpretation_settings_changed)',
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(endRequests()).toHaveLength(1);
    expect(capture.capturing).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it('stops but leaves the Conversation open after 1008 audio_connection_replaced', async () => {
    const { session, audioSocket } = await startSession();
    audioSocket.refuse(1008, 'audio_connection_replaced', 'Audio connection was replaced.');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Another device or tab took over the audio of this Conversation.',
    });
    // Quitting the app calls stop(); that must not end the Conversation either.
    await session.stop({ waitForResults: false });
    expect(endRequests()).toEqual([]);
  });
});

describe('RealtimeTranslationSession when the server refuses a socket for this client', () => {
  it('stops but leaves the Conversation open after 1008 results_connection_replaced', async () => {
    const { session, resultSocket } = await startSession();
    resultSocket.refuse(1008, 'results_connection_replaced', 'Results connection was replaced.');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Another device or tab took over the results of this Conversation.',
    });
    await session.stop({ waitForResults: false });
    expect(endRequests()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it.each(['result', 'audio'] as const)('stops without reconnecting when %s closes with 4401', async (kind) => {
    const { session, capture, resultSocket, audioSocket } = await startSession();
    // No `system.error` precedes this close.
    (kind === 'result' ? resultSocket : audioSocket).serverClose(4401, 'API key expired');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The server no longer accepts the API key. (API key expired)',
    });
    expect(capture.capturing).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it('stops with the server message after 1008 auth_failed', async () => {
    const { session, audioSocket } = await startSession();
    audioSocket.serverClose(1006);
    FakeSocket.onConnect = (socket) => {
      socket.open();
      socket.refuse(1008, 'auth_failed', 'Authentication failed.');
    };
    await reopenedAfter(1_000);
    await flush();

    expect(session.getSnapshot()).toMatchObject({ phase: 'error', error: 'Authentication failed. (auth_failed)' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
  });
});

describe('RealtimeTranslationSession reconnects', () => {
  it('reopens only /audio, after retry_after_ms, authorizes it, and restarts capture from sample 0', async () => {
    const { session, capture, resultSocket, audioSocket } = await startSession(true);
    capture.emit('speech_gate_opened');
    capture.emit();

    audioSocket.receive(
      systemError(1013, RATE_LIMITED, 'Audio pipeline reconnect rate limit exceeded.', { retry_after_ms: 3_000 }),
    );
    audioSocket.serverClose(1013, RATE_LIMITED);
    await flush();
    expect(session.getSnapshot()).toMatchObject({
      phase: 'reconnecting',
      error: null,
      resultConnection: 'open',
      audioConnection: 'closed',
    });
    expect(capture.capturing).toBe(false);
    expect(capture.authorized).toBe(false);
    expect(endRequests()).toEqual([]);

    const reopened = await reopenedAfter(3_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
    expect(resultSocket.readyState).toBe(FakeSocket.OPEN);
    expect(resultSocket.detached).toBe(false);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
    expect(reopened.authorizationRequests).toMatchObject([{ type: 'audio.authenticate' }]);
    expect(capture.authorized).toBe(true);
    expect(capture.capturing).toBe(true);

    capture.emit('speech_gate_opened');
    // Status first, then the gate event of the restarted capture, both counted from sample 0 again.
    const [status, gateOpened, frame] = reopened.sent;
    expect(readStatus(status)).toMatchObject({ boundary_sample: 0, mic: { state: 'capturing' } });
    expect(readStatus(gateOpened)).toMatchObject({ boundary_sample: 0, vad: { event: 'speech_gate_opened' } });
    expect(frame).toBeInstanceOf(Uint8Array);
    // status_seq keeps counting through the Conversation.
    expect(readStatus(status).status_seq).toBeGreaterThan(readStatus(audioSocket.sent[0]).status_seq);

    // The rate limit belonged to the old socket: the next close uses the plain backoff.
    reopened.serverClose(1006);
    await reopenedAfter(2_000);
  });

  it('keeps the authorization, capture, and /audio while only Result reconnects, and asks for the finals it has not handled', async () => {
    const { session, capture, resultSocket, audioSocket } = await startSession();
    expect(resultSocket.query.has('after_order_seq')).toBe(false);
    resultSocket.receive(result('transcript.final', 0, '안녕하세요.'));
    resultSocket.receive(result('translation.final', 0, 'Hello.', 'en-US'));
    // The translation of this one was not received before the close.
    resultSocket.receive(result('transcript.final', 1, '반갑습니다.'));
    resultSocket.serverClose(1013, 'result_send_failed');
    await flush();
    expect(session.getSnapshot()).toMatchObject({
      phase: 'recording',
      error: null,
      resultConnection: 'closed',
      audioConnection: 'open',
    });
    expect(capture.authorized).toBe(true);
    expect(capture.capturing).toBe(true);

    capture.emit();
    expect(audioSocket.sent.at(-1)).toBeInstanceOf(Uint8Array);

    const reopened = await reopenedAfter(1_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'result']);
    expect(audioSocket.readyState).toBe(FakeSocket.OPEN);
    expect(audioSocket.detached).toBe(false);
    expect(audioSocket.authorizationRequests).toHaveLength(1);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', resultConnection: 'open' });

    // Row 0 is complete, so the server sends the stored finals after it again, then live results.
    expect(reopened.url).toBe('wss://example.test/v1/conversations/conversation-1/results?after_order_seq=0');
    reopened.receive(result('transcript.final', 1, '반갑습니다.'));
    reopened.receive(result('translation.final', 1, 'Nice to meet you.', 'en-US'));
    reopened.receive(result('transcript.final', 2, '다시 연결되었습니다.'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(session.getSnapshot().rows).toMatchObject([
      { orderSeq: 0, source: { text: '안녕하세요.', isFinal: true } },
      { orderSeq: 1, source: { text: '반갑습니다.', isFinal: true }, translations: { 'en-US': { text: 'Nice to meet you.' } } },
      { orderSeq: 2, source: { text: '다시 연결되었습니다.', isFinal: true } },
    ]);
    // The History API is not needed for that.
    expect(server.requests.filter((request) => request.startsWith('GET'))).toEqual([]);

    capture.emit();
    expect(frames(audioSocket)).toHaveLength(2);
    expect(capture.capturing).toBe(true);
  });

  it('opens Result first when both sockets closed, and /audio only after Result is open', async () => {
    const { session, resultSocket, audioSocket } = await startSession();
    FakeSocket.onConnect = () => {};
    resultSocket.serverClose(1006);
    audioSocket.serverClose(1006);
    await flush();
    expect(session.getSnapshot()).toMatchObject({
      phase: 'reconnecting',
      resultConnection: 'closed',
      audioConnection: 'closed',
    });

    const reopenedResult = await reopenedAfter(1_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'result']);

    reopenedResult.open();
    await flush();
    expect(socketKinds()).toEqual(['result', 'audio', 'result', 'audio']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', resultConnection: 'open' });

    latest().open();
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
  });

  it('adds a socket that closes during the wait to the pending reconnect, keeping its timer', async () => {
    const { resultSocket, audioSocket } = await startSession();
    resultSocket.serverClose(1006);
    await vi.advanceTimersByTimeAsync(600);
    audioSocket.serverClose(1006);
    await reopenedAfter(400);
    expect(socketKinds()).toEqual(['result', 'audio', 'result', 'audio']);

    // The two closes counted as one attempt, so the next wait is the second backoff step.
    latest().serverClose(1006);
    await reopenedAfter(2_000);
  });

  it('leaves a socket that closes during an attempt to the next attempt and its own delay', async () => {
    const { session, resultSocket, audioSocket } = await startSession();
    FakeSocket.onConnect = () => {};
    resultSocket.serverClose(1006);
    const reopenedResult = await reopenedAfter(1_000);

    audioSocket.refuse(1013, RATE_LIMITED, 'Audio pipeline reconnect rate limit exceeded.', { retry_after_ms: 3_000 });
    reopenedResult.open();
    await flush();
    expect(socketKinds()).toEqual(['result', 'audio', 'result']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', resultConnection: 'open' });

    (await reopenedAfter(3_000)).open();
    await flush();
    expect(socketKinds()).toEqual(['result', 'audio', 'result', 'audio']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
  });

  it('runs one attempt at a time, so a later timer does not replace a socket that is opening', async () => {
    const { session, resultSocket, audioSocket } = await startSession();
    FakeSocket.onConnect = () => {};
    resultSocket.serverClose(1006);
    const opening = await reopenedAfter(1_000);

    audioSocket.serverClose(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'result']);
    expect(opening.detached).toBe(false);

    opening.open();
    await flush();
    latest().open();
    await flush();
    expect(socketKinds()).toEqual(['result', 'audio', 'result', 'audio']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
  });

  it('keeps reconnecting when the server accepts the new /audio socket and refuses it right away', async () => {
    const { session, capture, audioSocket } = await startSession();
    FakeSocket.onConnect = (socket) => {
      socket.open();
      socket.refuse(1013, RATE_LIMITED, 'Audio pipeline reconnect rate limit exceeded.', { retry_after_ms: 800 });
    };
    audioSocket.serverClose(1006);
    await reopenedAfter(1_000);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'reconnecting',
      error: null,
      audioConnection: 'closed',
    });
    expect(capture.capturing).toBe(false);

    FakeSocket.onConnect = (socket) => socket.open();
    await reopenedAfter(2_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording' });
    expect(capture.capturing).toBe(true);
  });

  it('ends the session when capture cannot be started again after reconnecting', async () => {
    const { session, capture, audioSocket } = await startSession();
    capture.startError = new Error('Unable to restart the audio capture.');
    audioSocket.serverClose(1006);
    await reopenedAfter(1_000);

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Unable to restart the audio capture.',
    });
    expect(endRequests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
  });

  it('backs off further when a reopened socket closes again, and starts over after 30 stable seconds', async () => {
    const { audioSocket } = await startSession();
    audioSocket.serverClose(1011);
    let reopened = await reopenedAfter(1_000);

    reopened.serverClose(1011);
    reopened = await reopenedAfter(2_000);

    await vi.advanceTimersByTimeAsync(29_999);
    reopened.serverClose(1011);
    reopened = await reopenedAfter(5_000);

    await vi.advanceTimersByTimeAsync(30_000);
    reopened.serverClose(1011);
    await reopenedAfter(1_000);
  });

  it('gives up an attempt that does not open within 10 seconds and ignores that socket afterwards', async () => {
    const { session, audioSocket } = await startSession();
    FakeSocket.onConnect = () => {};
    audioSocket.serverClose(1006);
    const stalled = await reopenedAfter(1_000);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(stalled.readyState).toBe(FakeSocket.CLOSED);
    expect(stalled.detached).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', audioConnection: 'closed' });

    FakeSocket.onConnect = (socket) => socket.open();
    await reopenedAfter(2_000);
    stalled.serverClose(1008, 'audio_pipeline_fenced');
    await flush();
    expect(session.getSnapshot()).toMatchObject({
      phase: 'recording',
      error: null,
      audioConnection: 'open',
    });
    expect(socketKinds()).toEqual(['result', 'audio', 'audio', 'audio']);
  });

  it('cancels a pending reconnect on Stop', async () => {
    server.sendsEnded = false;
    const { session, audioSocket } = await startSession();
    audioSocket.serverClose(1006);
    const stopped = session.stop();
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'stopping' });
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;

    expect(session.getSnapshot()).toMatchObject({ phase: 'ended', error: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });
});

describe('RealtimeTranslationSession while starting', () => {
  const start = (session: RealtimeTranslationSession) => session.start({ ...input, clientVad: false });

  it('fails the start with the server message when /audio is accepted and then refused', async () => {
    FakeSocket.onConnect = (socket) => {
      socket.open();
      if (socket.kind !== 'audio') return;
      socket.refuse(1008, 'interpretation_settings_not_found', 'Interpretation settings were not found.');
    };
    const { session, capture } = createSession();
    await start(session);
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Interpretation settings were not found. (interpretation_settings_not_found)',
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(endRequests()).toHaveLength(1);
    expect(capture.started).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it('fails the start instead of reconnecting when Result closes while /audio is opening', async () => {
    FakeSocket.onConnect = (socket) => {
      if (socket.kind === 'result') socket.open();
      else FakeSocket.instances[0]!.serverClose(1011, 'internal_error');
    };
    const { session } = createSession();
    await start(session);
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The realtime connection closed while starting. (result closed: 1011 internal_error)',
    });
    expect(endRequests()).toHaveLength(1);
    expect(latest().readyState).toBe(FakeSocket.CLOSED);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it('fails the start with the message of a system.error that carries no reason', async () => {
    FakeSocket.onConnect = (socket) => {
      if (socket.kind === 'audio') return;
      socket.open();
      queueMicrotask(() => {
        socket.receive({ type: 'system.error', message: ['Permission denied.'] });
        socket.serverClose(1008);
      });
    };
    const { session, capture } = createSession();
    await start(session);
    await flush();

    expect(session.getSnapshot()).toMatchObject({ phase: 'error', error: 'Permission denied.' });
    expect(endRequests()).toHaveLength(1);
    expect(capture.stopped).toBe(true);
  });

  it('fails the start without POST /end when the server reports the Conversation as gone', async () => {
    FakeSocket.onConnect = (socket) => {
      socket.open();
      socket.refuse(1008, 'conversation_not_found', 'Conversation not found.');
    };
    const { session } = createSession();
    await start(session);
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The realtime connection closed while starting. (result closed: 1008 conversation_not_found)',
    });
    expect(endRequests()).toEqual([]);
    expect(socketKinds()).toEqual(['result']);
  });

  it('shows a failed start at once and ends the Conversation in the background', async () => {
    server.settingsStatus = 400;
    server.endStatuses = [503];
    const { session, capture } = createSession();
    await start(session);

    expect(session.getSnapshot()).toMatchObject({ phase: 'error', error: 'Unsupported language.' });
    expect(capture.stopped).toBe(true);
    expect(session.hasPendingEnd()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(endRequests()).toHaveLength(2);
    expect(session.hasPendingEnd()).toBe(false);
    expect(socketKinds()).toEqual([]);
  });

  it('fails the start when Result does not open within 10 seconds', async () => {
    FakeSocket.onConnect = () => {};
    const { session } = createSession();
    const started = start(session);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(session.getSnapshot()).toMatchObject({ phase: 'connecting', resultConnection: 'connecting' });
    await vi.advanceTimersByTimeAsync(1);
    await started;

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The realtime connection closed while starting. (result closed: 1006)',
    });
    expect(endRequests()).toHaveLength(1);
    expect(socketKinds()).toEqual(['result']);
  });
});

describe('RealtimeTranslationSession stop', () => {
  it('sends gate close and idle, waits for the last finals, closes /audio, ends, then closes Result', async () => {
    server.sendsEnded = false;
    const { session, capture, resultSocket, audioSocket } = await startSession(true);
    capture.emit('speech_gate_opened');
    resultSocket.receive(result('transcript.preview', 0, '안녕'));
    timeline = [];

    const stopped = session.stop();
    await flush();
    expect(timeline).toEqual(['audio.status capturing speech_gate_closed', 'audio.status idle']);
    expect(session.getSnapshot().phase).toBe('stopping');

    await vi.advanceTimersByTimeAsync(1_000);
    resultSocket.receive(result('transcript.final', 0, '안녕하세요.'));
    await flush();
    // The transcript is final, but its translation is still missing.
    expect(timeline).toHaveLength(2);
    expect(capture.authorized).toBe(true);
    resultSocket.receive(result('translation.final', 0, 'Hello.', 'en-US'));
    await flush();
    expect(timeline.slice(2)).toEqual(['audio close', `POST ${END_PATH}`]);
    expect(audioSocket.detached).toBe(true);
    // Closing `/audio` disposes its authorization, which stops native capture.
    expect(capture.authorized).toBe(false);
    expect(capture.stopped).toBe(true);
    expect(resultSocket.readyState).toBe(FakeSocket.OPEN);
    expect(session.getSnapshot().phase).toBe('stopping');

    // Results that arrive before conversation.ended are still shown.
    resultSocket.receive(result('transcript.final', 1, '마지막 문장.'));
    resultSocket.receive({ type: 'conversation.ended', data: {} });
    await stopped;
    expect(timeline.slice(4)).toEqual(['result close']);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'ended',
      error: null,
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    const transcripts = session.getSnapshot().rows.map((row) => row.source?.text);
    expect(transcripts).toEqual(['안녕하세요.', '마지막 문장.']);
    expect(endRequests()).toHaveLength(1);
  });

  it('waits at most 2 seconds for the last final', async () => {
    const { session, resultSocket } = await startSession();
    resultSocket.receive(result('transcript.preview', 0, '안녕'));
    const stopped = session.stop();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(endRequests()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await stopped;

    expect(endRequests()).toHaveLength(1);
    expect(session.getSnapshot().phase).toBe('ended');
  });

  it('does not wait for finals when the Result socket is not open', async () => {
    const { session, resultSocket } = await startSession();
    resultSocket.receive(result('transcript.preview', 0, '안녕'));
    resultSocket.serverClose(1006);
    await session.stop();

    expect(endRequests()).toHaveLength(1);
    expect(session.getSnapshot()).toMatchObject({ phase: 'ended' });
  });

  it('closes Result 5 seconds after POST /end answers when conversation.ended never arrives', async () => {
    server.sendsEnded = false;
    const { session, resultSocket } = await startSession();
    const stopped = session.stop();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultSocket.readyState).toBe(FakeSocket.OPEN);
    expect(session.getSnapshot().phase).toBe('stopping');
    await vi.advanceTimersByTimeAsync(1);
    await stopped;

    expect(resultSocket.readyState).toBe(FakeSocket.CLOSED);
    expect(session.getSnapshot().phase).toBe('ended');
  });

  it('calls POST /end again after 503 and treats 410 as ended', async () => {
    server.endStatuses = [503, 503, 410];
    const { session } = await startSession();
    const stopped = session.stop();
    await flush();
    expect(endRequests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(endRequests()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(endRequests()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;

    expect(endRequests()).toHaveLength(3);
    expect(session.getSnapshot()).toMatchObject({ phase: 'ended', error: null });
  });

  it('ends in error when POST /end keeps answering 503', async () => {
    server.endStatuses = [503, 503, 503, 503];
    const { session, resultSocket } = await startSession();
    const stopped = session.stop();
    await vi.advanceTimersByTimeAsync(8_000);
    await stopped;

    expect(endRequests()).toHaveLength(4);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Temporarily unavailable.',
      resultConnection: 'closed',
    });
    expect(resultSocket.readyState).toBe(FakeSocket.CLOSED);
  });

  it('goes straight to POST /end and closes Result when quitting does not wait for results', async () => {
    server.sendsEnded = false;
    const { session, capture, resultSocket } = await startSession(true);
    capture.emit('speech_gate_opened');
    resultSocket.receive(result('transcript.preview', 0, '안녕'));
    timeline = [];

    await session.stop({ waitForResults: false });
    expect(timeline).toEqual([
      'audio.status capturing speech_gate_closed',
      'audio.status idle',
      'audio close',
      `POST ${END_PATH}`,
      'result close',
    ]);
    expect(session.getSnapshot()).toMatchObject({ phase: 'ended', error: null });
  });

  it('shows a failure at once and ends the Conversation in the background', async () => {
    server.endStatuses = [503, 503];
    const { session, audioSocket } = await startSession();
    audioSocket.refuse(1008, 'interpretation_settings_changed', 'Interpretation worker revision conflict.');

    // Before `POST /end` has answered, and it needs two retries here.
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Interpretation worker revision conflict. (interpretation_settings_changed)',
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(session.isActive()).toBe(false);
    expect(session.hasPendingEnd()).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(endRequests()).toHaveLength(3);
    expect(session.hasPendingEnd()).toBe(false);
  });

  it('makes stop() wait for the POST /end of a failure, without doing anything of its own', async () => {
    server.endStatuses = [503];
    const { session, audioSocket } = await startSession();
    audioSocket.refuse(1008, 'interpretation_settings_changed', 'Interpretation worker revision conflict.');
    await flush();
    expect(endRequests()).toHaveLength(1);
    timeline = [];

    let stopped = false;
    void session.stop({ waitForResults: false }).then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toBe(true);
    // Only the retry of the failure itself: stop() sent no status and no request.
    expect(timeline).toEqual([`POST ${END_PATH}`]);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Interpretation worker revision conflict. (interpretation_settings_changed)',
    });
  });

  it('keeps the error of the failure when its POST /end fails for good', async () => {
    server.endStatuses = [503, 503, 503, 503];
    const { session, audioSocket } = await startSession();
    audioSocket.refuse(1008, 'interpretation_settings_changed', 'Interpretation worker revision conflict.');
    const stopped = session.stop();
    await vi.advanceTimersByTimeAsync(8_000);
    await stopped;

    expect(endRequests()).toHaveLength(4);
    expect(session.hasPendingEnd()).toBe(false);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Interpretation worker revision conflict. (interpretation_settings_changed)',
    });
  });
});

describe('Audio SDK requirement', () => {
  it('rejects non-SDK capture before creating a conversation', async () => {
    const { session, capture } = createSession();
    capture.audioSdkReady = false;
    expect(session.getSnapshot().audioSdkReady).toBe(false);
    await session.start(input);
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', audioSdkReady: false, error: 'Audio SDK is required. Non-SDK audio capture is not supported.' });
    expect(server.requests).toEqual([]);
    expect(FakeSocket.instances).toEqual([]);
    expect(capture.stopped).toBe(true);
  });
});


describe('disabled SDK configuration', () => {
  it('fails before preparing capture or creating a conversation', async () => {
    const createCapture = vi.fn(async () => new FakeCapture());
    const session = new RealtimeTranslationSession(
      { websocketBaseUrl: 'wss://example.test', audioSdkEnabled: false },
      createRealtimeApi({ apiBaseUrl: API_BASE_URL }, fakeFetch),
      createCapture,
    );
    await session.start(input);
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', audioSdkReady: false, error: 'Audio SDK is required. Enable audio-sdk before starting a session.' });
    expect(createCapture).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    expect(FakeSocket.instances).toEqual([]);
  });
});


describe('desktop SDK denoise selection', () => {
  function createDenoiseSession() {
    const captures: FakeCapture[] = [];
    const createCapture = vi.fn(async (enabled: boolean) => {
      const capture = new FakeCapture();
      capture.status.denoiseActive = enabled;
      captures.push(capture);
      return capture;
    });
    const session = new RealtimeTranslationSession(
      { websocketBaseUrl: 'wss://example.test' },
      createRealtimeApi({ apiBaseUrl: API_BASE_URL }, fakeFetch),
      createCapture,
      (url, accessToken) => new FakeSocket(url, accessToken),
    );
    return { session, captures, createCapture };
  }

  it('applies the selected setting when creating capture and reads the native denoise state', async () => {
    const { session } = createSession();
    await session.setDenoiseEnabled(true);
    expect(session.getSnapshot().denoise).toMatchObject({ enabled: true, applied: null });
    await session.start(input);
    expect(session.getSnapshot().denoise).toMatchObject({ enabled: true, applied: true });
    await session.stop();
    await session.setDenoiseEnabled(false);
    await session.start(input);
    expect(session.getSnapshot().denoise).toMatchObject({ enabled: false, applied: false });
  });

  it('changes denoise both ways while retaining the conversation, Result, and transcript', async () => {
    const { session, captures, createCapture } = createDenoiseSession();
    await session.start(input);
    const [resultSocket, originalAudio] = FakeSocket.instances;
    resultSocket!.receive(result('transcript.final', 1, 'hello'));
    resultSocket!.receive(result('translation.final', 1, '안녕하세요', 'en-US'));
    const rows = session.getSnapshot().rows;
    captures[0]!.emit();

    await session.setDenoiseEnabled(true);
    const enabledAudio = latest();
    expect(session.getSnapshot()).toMatchObject({
      phase: 'recording', conversationId: 'conversation-1', resultConnection: 'open',
      denoise: { enabled: true, applied: true, updating: false, error: null },
    });
    expect(session.getSnapshot().rows).toBe(rows);
    expect(captures[0]).toMatchObject({ stopped: true, authorized: false });
    expect(captures[1]).toMatchObject({ capturing: true, authorized: true, vadEnabled: true });
    expect(originalAudio!.readyState).toBe(FakeSocket.CLOSED);
    expect(enabledAudio.authorizationRequests).toHaveLength(1);
    expect(readStatus(enabledAudio.sent[0])).toMatchObject({ boundary_sample: 0, mic: { state: 'capturing' } });
    captures[0]!.emit();
    captures[0]!.fail('late error from replaced capture');
    expect(frames(enabledAudio)).toEqual([]);
    captures[1]!.emit();
    expect(frames(enabledAudio)).toHaveLength(1);

    await session.setDenoiseEnabled(false);
    expect(session.getSnapshot().denoise).toMatchObject({ enabled: false, applied: false, error: null });
    expect(createCapture.mock.calls).toEqual([[false], [true], [false]]);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio', 'audio']);
    expect(resultSocket!.readyState).toBe(FakeSocket.OPEN);
    expect(server.requests.filter((request) => request === 'POST /v1/conversations')).toHaveLength(1);
    expect(endRequests()).toEqual([]);
    await session.stop();
  });

  it('preserves paused state and starts the authorized replacement only on Resume', async () => {
    const { session, captures } = createDenoiseSession();
    await session.start(input);
    await session.pause();
    await session.setDenoiseEnabled(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'paused', denoise: { enabled: true, applied: true } });
    expect(captures[1]).toMatchObject({ capturing: false, authorized: true, started: false });
    expect(readStatus(latest().sent[0])).toMatchObject({ mic: { state: 'paused' } });
    await session.resume();
    expect(captures[1]!.capturing).toBe(true);
    captures[1]!.emit();
    expect(frames(latest())).toHaveLength(1);
    await session.stop();
  });

  it('restores the previous capture setting and keeps recording when initialization fails', async () => {
    const { session, captures, createCapture } = createDenoiseSession();
    await session.start(input);
    const resultSocket = FakeSocket.instances[0]!;
    createCapture.mockRejectedValueOnce(new Error('denoise model unavailable'));
    await session.setDenoiseEnabled(true);
    expect(createCapture.mock.calls).toEqual([[false], [true], [false]]);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'recording', error: null,
      denoise: { enabled: false, applied: false, updating: false, error: 'Unable to change Audio SDK denoise: denoise model unavailable' },
    });
    expect(captures.at(-1)!.capturing).toBe(true);
    expect(resultSocket.readyState).toBe(FakeSocket.OPEN);
    expect(endRequests()).toEqual([]);
    await session.setDenoiseEnabled(true);
    expect(session.getSnapshot().denoise).toMatchObject({ enabled: true, applied: true, error: null });
    await session.stop();
  });

  it('restores the previous setting if the replacement fails to start', async () => {
    const { session, captures, createCapture } = createDenoiseSession();
    await session.start(input);
    const replacement = new FakeCapture();
    replacement.status.denoiseActive = true;
    replacement.startError = new Error('replacement device unavailable');
    createCapture.mockResolvedValueOnce(replacement);
    await session.setDenoiseEnabled(true);
    expect(replacement.stopped).toBe(true);
    expect(captures.at(-1)!.capturing).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', denoise: { enabled: false, applied: false } });
    expect(session.getSnapshot().denoise.error).toContain('replacement device unavailable');
    await session.stop();
  });

  it('keeps the previous paused setting on failure and verifies the SDK applied flag', async () => {
    const { session, captures, createCapture } = createDenoiseSession();
    await session.start(input);
    await session.pause();
    const replacement = new FakeCapture();
    createCapture.mockResolvedValueOnce(replacement);
    await session.setDenoiseEnabled(true);
    expect(replacement.stopped).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'paused', denoise: { enabled: false, applied: false, updating: false } });
    expect(session.getSnapshot().denoise.error).toContain('did not apply');
    expect(captures.at(-1)!.started).toBe(false);
    await session.stop();
  });

  it('reports both errors and ends the conversation if capture recovery also fails', async () => {
    const { session, createCapture } = createDenoiseSession();
    await session.start(input);
    createCapture.mockRejectedValueOnce(new Error('model unavailable')).mockRejectedValueOnce(new Error('microphone unavailable'));
    await session.setDenoiseEnabled(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', denoise: { enabled: false, applied: null, updating: false } });
    expect(session.getSnapshot().error).toContain('model unavailable');
    expect(session.getSnapshot().error).toContain('Audio capture recovery failed: microphone unavailable');
    expect(endRequests()).toHaveLength(1);
    await session.stop();
  });

  it('waits for approval and ignores duplicate changes or Start during replacement', async () => {
    const { session, captures, createCapture } = createDenoiseSession();
    await session.start(input);
    FakeSocket.onAuthorize = () => {};
    const changing = session.setDenoiseEnabled(true);
    expect(session.getSnapshot().denoise.updating).toBe(true);
    await flush();
    expect(captures[1]!.started).toBe(false);
    expect(latest().sent).toEqual([]);
    await session.setDenoiseEnabled(false);
    await session.start(input);
    expect(createCapture).toHaveBeenCalledTimes(2);
    latest().authorize();
    await changing;
    expect(captures[1]!.capturing).toBe(true);
    expect(session.getSnapshot().denoise).toMatchObject({ enabled: true, applied: true, updating: false });
    await session.stop();
  });

  it('releases a late replacement without reopening Audio when the server ends the conversation', async () => {
    const { session, createCapture } = createDenoiseSession();
    await session.start(input);
    let complete!: (capture: FakeCapture) => void;
    createCapture.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const changing = session.setDenoiseEnabled(true);
    await flush();
    FakeSocket.instances[0]!.receive({ type: 'conversation.ended', data: {} });
    const replacement = new FakeCapture();
    replacement.status.denoiseActive = true;
    complete(replacement);
    await changing;
    expect(replacement.stopped).toBe(true);
    expect(replacement.started).toBe(false);
    expect(socketKinds()).toEqual(['result', 'audio']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'ended', denoise: { enabled: false, applied: null, updating: false } });
    expect(endRequests()).toEqual([]);
  });

  it('cancels pending replacement approval on Stop without starting the new capture', async () => {
    const { session, captures } = createDenoiseSession();
    await session.start(input);
    FakeSocket.onAuthorize = () => {};
    const changing = session.setDenoiseEnabled(true);
    await flush();
    const stopping = session.stop({ waitForResults: false });
    await Promise.all([changing, stopping]);
    expect(captures[1]!.started).toBe(false);
    expect(captures.every((capture) => capture.stopped)).toBe(true);
    expect(FakeSocket.instances.every((socket) => socket.readyState === FakeSocket.CLOSED)).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'ended', denoise: { updating: false, applied: null } });
    expect(endRequests()).toHaveLength(1);
  });

  it('retains the authorization denial and does not retry with the previous setting', async () => {
    const { session, captures, createCapture } = createDenoiseSession();
    await session.start(input);
    FakeSocket.onAuthorize = (socket) => socket.refuse(1008, 'engine_authentication_failed', 'The API key is not valid.');
    await session.setDenoiseEnabled(true);
    expect(createCapture).toHaveBeenCalledTimes(2);
    expect(captures[1]!.stopped).toBe(true);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error', error: 'The API key is not valid. (engine_authentication_failed)',
      denoise: { applied: null, updating: false },
    });
    await session.stop();
  });

  it('restores capture after a temporary Audio refusal without leaving a reconnect timer behind', async () => {
    const { session, captures } = createDenoiseSession();
    await session.start(input);
    let refusals = 1;
    FakeSocket.onAuthorize = (socket) => {
      if (refusals-- > 0) socket.refuse(1013, 'engine_authorization_unavailable', 'Try again.');
      else socket.authorize();
    };
    await session.setDenoiseEnabled(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', denoise: { enabled: false, applied: false, updating: false } });
    expect(session.getSnapshot().denoise.error).toContain('could not be authorized');
    expect(captures.at(-1)!.capturing).toBe(true);
    const sockets = FakeSocket.instances.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.instances).toHaveLength(sockets);
    await session.stop();
  });

  it('serializes a Result reconnect with pending capture replacement', async () => {
    const { session, createCapture } = createDenoiseSession();
    await session.start(input);
    let complete!: (capture: FakeCapture) => void;
    createCapture.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const changing = session.setDenoiseEnabled(true);
    await flush();
    FakeSocket.instances[0]!.serverClose(1013, 'result_send_failed');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
    const replacement = new FakeCapture();
    replacement.status.denoiseActive = true;
    complete(replacement);
    await changing;
    await flush();
    expect(socketKinds()).toEqual(['result', 'audio', 'audio', 'result']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', resultConnection: 'open', denoise: { enabled: true } });
    expect(replacement.capturing).toBe(true);
    await session.stop();
  });

  it('keeps a pending Result reconnect when capture replacement rolls back', async () => {
    const { session, createCapture } = createDenoiseSession();
    await session.start(input);
    let rejectReplacement!: (error: Error) => void;
    createCapture.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectReplacement = reject; }));
    const changing = session.setDenoiseEnabled(true);
    await flush();
    FakeSocket.instances[0]!.serverClose(1013, 'result_send_failed');
    rejectReplacement(new Error('model unavailable'));
    await changing;
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', resultConnection: 'closed', denoise: { enabled: false } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio', 'result']);
    expect(session.getSnapshot().resultConnection).toBe('open');
    await session.stop();
  });
});

function recordedPacketCount(data: Uint8Array): number {
  let offset = 0;
  let packets = 0;
  while (offset < data.length) {
    const view = new DataView(data.buffer, data.byteOffset + offset);
    const segments = data[offset + 26];
    const size = data.subarray(offset + 27, offset + 27 + segments).reduce((sum, value) => sum + value, 0);
    if (view.getUint32(18, true) >= 2) packets++;
    offset += 27 + segments + size;
  }
  return packets;
}

describe('SDK audio download lifecycle', () => {
  it('offers captured audio after Stop, retains Pause/Resume audio, and resets on the next Start', async () => {
    const { session, capture } = await startSession();
    expect(session.getSnapshot().recordingAvailable).toBe(false);
    expect(() => session.getRecording()).toThrow('Stop the session');
    capture.emit();
    await session.pause();
    await session.resume();
    capture.emit();
    await session.stop();
    expect(session.getSnapshot().recordingAvailable).toBe(true);
    const file = session.getRecording();
    expect(recordedPacketCount(file.data)).toBe(2);
    expect(session.getRecording().data).toEqual(file.data);
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: false });
    expect(session.getSnapshot().recordingAvailable).toBe(false);
    await session.stop();
    expect(session.getSnapshot().recordingAvailable).toBe(false);
    expect(() => session.getRecording()).toThrow('No captured audio');
  });

  it('retains already captured audio when a socket failure ends the session', async () => {
    const { session, capture, resultSocket } = await startSession();
    capture.emit();
    resultSocket.serverClose(1008, 'forbidden');
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', recordingAvailable: true });
    expect(recordedPacketCount(session.getRecording().data)).toBe(1);
  });

  it('includes the audio captured before and after an audio socket reconnect', async () => {
    const { session, capture, audioSocket } = await startSession();
    capture.emit();
    audioSocket.serverClose(1006, '');
    await reopenedAfter(1_000);
    capture.emit();
    await session.stop();
    expect(recordedPacketCount(session.getRecording().data)).toBe(2);
  });
});
