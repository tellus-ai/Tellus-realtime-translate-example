import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MicrophoneRecorder } from '../src/audio/BrowserMicrophone';
import type { AudioChunk } from '@tellus-ai/audio-sdk-web';
import { RealtimeTranslationSession } from '../src/realtime/RealtimeTranslationSession';

const endpoints = { apiBaseUrl: 'https://example.test', websocketBaseUrl: 'wss://example.test' };
const END_PATH = '/v1/conversations/conversation-1/end';
const TOKEN_PATH = '/v1/access-tokens';
const TOKEN_LIFETIME_MS = 15 * 60_000;
const NETWORK_FAILURE = 'network failure';
/** A 201 whose body has no token. */
const MALFORMED_TOKEN = 'malformed token';
const ENDED_BY_SERVER = { phase: 'ended', error: null };

/** What the client sent, closed, and requested, in the order it happened. */
let timeline: string[];
const windowListeners = new Map<string, Set<() => void>>();

/** The REST side of the server. Tests change these fields to script its answers. */
const server = {
  requests: [] as string[],
  /** Statuses for the next `POST /end` calls; 200 once the list is empty. */
  endStatuses: [] as number[],
  /** Whether a successful `POST /end` is followed by `conversation.ended` and 1000 on Result. */
  sendsEnded: true,
  /** `POST /end` is answered only after this resolves. */
  endGate: Promise.resolve(),
  /** `POST /end` is never answered. */
  endHangs: false,
  /** Answers for the next `POST /v1/access-tokens` calls; a new token once the list is empty. */
  tokenReplies: [] as Array<number | typeof NETWORK_FAILURE | typeof MALFORMED_TOKEN>,
  tokensIssued: 0,
};

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

class FakeMicrophone implements MicrophoneRecorder {
  audioSdkReady = true;
  denoiseEnabled = false;
  async setDenoiseEnabled(enabled: boolean): Promise<boolean> { this.denoiseEnabled = enabled; return enabled; }
  prepareError: Error | null = null;
  capturing = false;
  startError: Error | null = null;
  resumeError: Error | null = null;
  pauseGate: Promise<void> = Promise.resolve();
  resumeGate: Promise<void> = Promise.resolve();
  authorizationGate: Promise<void> = Promise.resolve();
  private clientVad = false;
  private gateOpen = false;
  private sample = 0;
  private onFrame: ((frame: AudioChunk) => void) | null = null;

  async prepare(clientVad: boolean): Promise<void> { if (this.prepareError) throw this.prepareError; this.clientVad = clientVad; }

  /** What the engine approval asks for on each renewal. */
  getAccessToken: (() => Promise<string>) | null = null;

  async authorize(socket: WebSocket, _conversationId: string, getAccessToken: () => Promise<string>): Promise<void> {
    this.getAccessToken = getAccessToken;
    if (socket.readyState !== WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        const opened = socket.onopen;
        socket.onopen = (event) => { opened?.call(socket, event); resolve(); };
      });
    }
    await this.authorizationGate;
    this.gateOpen = false;
    this.sample = 0;
  }

  releaseAuthorization(): void { this.capturing = false; }

  async start(onFrame: (frame: AudioChunk) => void): Promise<void> {
    if (this.startError) throw this.startError;
    this.onFrame = onFrame;
    this.capturing = true;
  }

  async pause(): Promise<void> {
    await this.pauseGate;
    this.capturing = false;
    this.gateOpen = false;
  }

  async resume(): Promise<void> {
    await this.resumeGate;
    if (this.resumeError) throw this.resumeError;
    this.gateOpen = false;
    this.capturing = true;
  }

  async stop(): Promise<void> { this.onFrame = null; this.capturing = false; }

  emit(): void {
    const event = this.clientVad && !this.gateOpen ? 'speech_gate_opened' : undefined;
    this.gateOpen = true;
    this.onFrame?.({
      data: { microphone: new Uint8Array([1, 2, 3]) }, trackSource: 'microphone', codec: 'opus',
      sampleRate: 16000, sampleCount: 320, validSampleCount: 320,
      durationMs: 20, sample: this.sample, timestamp: 0, rms: 0.1, gateEvent: event,
    });
    this.sample += 320;
  }
}

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeSocket[] = [];
  /** What the server does with a new connection. Tests replace it to refuse or stall one. */
  static onConnect: (socket: FakeSocket) => void;

  readonly kind: 'result' | 'audio';
  readonly sent: Array<string | ArrayBuffer> = [];
  readyState = FakeSocket.CONNECTING;
  binaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(readonly url: string) {
    this.kind = url.includes('/v1/audio?') ? 'audio' : 'result';
    FakeSocket.instances.push(this);
    queueMicrotask(() => FakeSocket.onConnect(this));
  }

  get query(): URLSearchParams {
    return new URL(this.url).searchParams;
  }

  /** The server accepts the connection. Neither socket sends a ready message. */
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  receive(message: object): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }

  /** A close that the client did not start. */
  serverClose(code: number, reason = ''): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  send(data: string | ArrayBuffer): void {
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
}

function describeStatus(raw: string): string {
  const status = JSON.parse(raw) as { mic: { state: string }; vad: { event?: string } };
  return ['audio.status', status.mic.state, status.vad.event].filter(Boolean).join(' ');
}

function reply(status: number, data: unknown = {}, message = 'ok'): Response {
  const body = JSON.stringify({ statusCode: String(status), message: [message], data });
  return { ok: status < 300, status, text: async () => body } as Response;
}

async function fakeFetch(url: string, init: RequestInit): Promise<Response> {
  const { pathname } = new URL(url);
  server.requests.push(`${init.method} ${pathname}`);
  timeline.push(`${init.method} ${pathname}`);
  if (pathname === '/v1/conversations') return reply(201, { conversation_id: 'conversation-1' });
  if (pathname === TOKEN_PATH) {
    const status = server.tokenReplies.shift() ?? 201;
    if (status === NETWORK_FAILURE) throw new TypeError('Failed to fetch');
    if (status === MALFORMED_TOKEN) return { ok: true, status: 201, text: async () => '{}' } as Response;
    // This route answers without the common envelope.
    const body = status === 201
      ? { access_token: `token-${server.tokensIssued += 1}`, expires_at_ms: Date.now() + TOKEN_LIFETIME_MS }
      : { detail: `Token refused with ${status}.` };
    return { ok: status < 300, status, text: async () => JSON.stringify(body) } as Response;
  }
  if (pathname === END_PATH) {
    if (server.endHangs) {
      // The request ends only when the client gives it up.
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }
    await server.endGate;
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
  const microphone = new FakeMicrophone();
  const session = new RealtimeTranslationSession(endpoints, microphone);
  return { session, microphone };
}

async function startSession(clientVad = false) {
  const created = createSession();
  await created.session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad });
  const [resultSocket, audioSocket] = FakeSocket.instances;
  return { ...created, resultSocket: resultSocket!, audioSocket: audioSocket! };
}

/** Runs everything that is ready to run without moving the clock. */
const flush = () => vi.advanceTimersByTimeAsync(0);
const endRequests = () => server.requests.filter((request) => request === `POST ${END_PATH}`);
const tokenRequests = () => server.requests.filter((request) => request === `POST ${TOKEN_PATH}`);
const socketKinds = () => FakeSocket.instances.map((socket) => socket.kind);
const latest = () => FakeSocket.instances.at(-1)!;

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
  windowListeners.clear();
  Object.assign(server, {
    requests: [],
    endStatuses: [],
    sendsEnded: true,
    endGate: Promise.resolve(),
    endHangs: false,
    tokenReplies: [],
    tokensIssued: 0,
  });
  FakeSocket.instances = [];
  FakeSocket.onConnect = (socket) => socket.open();
  vi.stubGlobal('fetch', fakeFetch);
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('window', {
    setTimeout: (handler: () => void, ms?: number) => setTimeout(handler, ms),
    clearTimeout: (id?: number) => clearTimeout(id),
    addEventListener: (type: string, listener: () => void) => {
      windowListeners.set(type, (windowListeners.get(type) ?? new Set()).add(listener));
    },
    removeEventListener: (type: string, listener: () => void) => {
      windowListeners.get(type)?.delete(listener);
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('RealtimeTranslationSession access tokens', () => {
  it('creates, saves settings, issues one token, and opens both /v1 sockets with it', async () => {
    const { resultSocket, audioSocket } = await startSession();
    expect(server.requests).toEqual([
      'POST /v1/conversations',
      'POST /v1/conversations/conversation-1/settings',
      `POST ${TOKEN_PATH}`,
    ]);
    expect(resultSocket.url).toBe('wss://example.test/v1/conversations/conversation-1/results?token=token-1');
    expect(audioSocket.url).toBe(
      'wss://example.test/v1/audio?conversation_id=conversation-1&audio_format=opus&token=token-1',
    );
  });

  it('holds no API key: the REST calls go to this app\'s server without a credential', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await startSession();
    const tokenCall = fetchSpy.mock.calls.find(([url]) => String(url).endsWith(TOKEN_PATH));
    expect(JSON.parse(String(tokenCall?.[1]?.body))).toEqual({
      session_kind: 'conversation',
      session_id: 'conversation-1',
    });
    expect(fetchSpy.mock.calls).toHaveLength(3);
    for (const [url, init] of fetchSpy.mock.calls) {
      expect(String(url).startsWith(`${endpoints.apiBaseUrl}/v1/`)).toBe(true);
      // The server adds the key. The header only shows that this page sent the request.
      expect(init?.headers).toEqual({ 'Content-Type': 'application/json', 'X-Tellus-Example-Api': '1' });
    }
  });

  it('reuses the token for a reconnect and for an engine renewal while it is valid', async () => {
    const { microphone, audioSocket } = await startSession();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    await expect(microphone.getAccessToken?.()).resolves.toBe('token-1');
    audioSocket.serverClose(1006);
    expect((await reopenedAfter(1_000)).query.get('token')).toBe('token-1');
    expect(tokenRequests()).toHaveLength(1);
  });

  it('issues a new token for a reconnect and for an engine renewal once the first is about to expire', async () => {
    const { session, microphone, audioSocket } = await startSession();
    await vi.advanceTimersByTimeAsync(TOKEN_LIFETIME_MS - 60_000);
    await expect(microphone.getAccessToken?.()).resolves.toBe('token-2');
    await vi.advanceTimersByTimeAsync(TOKEN_LIFETIME_MS);
    audioSocket.serverClose(1006);
    expect((await reopenedAfter(1_000)).query.get('token')).toBe('token-3');
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
  });

  it('fails the start and ends the Conversation when no token is issued', async () => {
    server.tokenReplies = [401];
    const { session } = createSession();
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: false });
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', error: 'Token refused with 401.' });
    expect(FakeSocket.instances).toEqual([]);
    expect(endRequests()).toHaveLength(1);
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

    // Asking again would get the same answer, so the session stops instead of retrying forever.
    it('stops when the answer has no token', async () => {
      const { session } = await reconnectWithExpiredToken(MALFORMED_TOKEN);
      expect(session.getSnapshot()).toMatchObject({
        phase: 'error',
        error: 'Access token response is missing access_token or expires_at_ms.',
      });
      expect(socketKinds()).toEqual(['result', 'audio']);
    });

    // 504: this app's server asked Tellus and got no answer in time.
    it.each([
      ['the request gets no response', NETWORK_FAILURE],
      ['this app\'s server answers 504', 504],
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

describe('RealtimeTranslationSession when the Conversation ends on the server', () => {
  it.each([
    'result',
    'audio',
  ] as const)('shows it as ended, without POST /end, when %s closes with 1000', async (kind) => {
    const { session, microphone, resultSocket, audioSocket } = await startSession();
    (kind === 'result' ? resultSocket : audioSocket).serverClose(1000, 'conversation_ended');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      ...ENDED_BY_SERVER,
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(endRequests()).toEqual([]);
    expect(microphone.capturing).toBe(false);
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
    const { session, microphone, audioSocket } = await startSession();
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
    expect(microphone.capturing).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it('stops but leaves the Conversation open after 1008 audio_connection_replaced', async () => {
    const { session, audioSocket } = await startSession();
    audioSocket.receive(systemError(1008, 'audio_connection_replaced', 'Audio connection was replaced.'));
    audioSocket.serverClose(1008, 'audio_connection_replaced');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Another device or tab took over the audio of this Conversation.',
    });
    // Unmounting the component calls stop(); that must not end the Conversation either.
    await session.stop();
    expect(endRequests()).toEqual([]);
  });
});

describe('RealtimeTranslationSession when the server refuses a socket for this client', () => {
  it('stops but leaves the Conversation open after 1008 results_connection_replaced', async () => {
    const { session, resultSocket } = await startSession();
    resultSocket.receive(systemError(1008, 'results_connection_replaced', 'Results connection replaced.'));
    resultSocket.serverClose(1008, 'results_connection_replaced');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Another device or tab took over the results of this Conversation.',
    });
    expect(endRequests()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });

  it.each(['result', 'audio'] as const)('stops without reconnecting when %s closes with 4401', async (kind) => {
    const { session, resultSocket, audioSocket } = await startSession();
    (kind === 'result' ? resultSocket : audioSocket).serverClose(4401, 'API key expired');
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The server no longer accepts the API key. (API key expired)',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });
});

describe('RealtimeTranslationSession when a failure ends the session', () => {
  it('shows the error before POST /end has answered, and stop() waits for that POST /end', async () => {
    const { session, audioSocket } = await startSession();
    const held = gate();
    server.endGate = held.opened;
    audioSocket.serverClose(1008, 'interpretation_settings_changed');
    await flush();
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The server refused the connection. (interpretation_settings_changed)',
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(endRequests()).toHaveLength(1);

    let stopped = false;
    const stopping = session.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stopped).toBe(false);

    held.open();
    await stopping;
    expect(endRequests()).toHaveLength(1);
    expect(session.getSnapshot().phase).toBe('error');
  });

  it('shows a start failure before POST /end has answered', async () => {
    const { session, microphone } = createSession();
    const held = gate();
    server.endGate = held.opened;
    microphone.startError = new Error('Microphone permission was denied.');
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: false });
    await flush();
    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Microphone permission was denied.',
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(endRequests()).toHaveLength(1);

    let stopped = false;
    const stopping = session.stop().then(() => { stopped = true; });
    await flush();
    expect(stopped).toBe(false);
    held.open();
    await stopping;
    expect(endRequests()).toHaveLength(1);
  });
});

describe('RealtimeTranslationSession when a Result message is malformed', () => {
  it('shows the error and keeps the session running', async () => {
    const { session, microphone, resultSocket, audioSocket } = await startSession();
    resultSocket.receive({ type: 'transcript.final', data: { conversation_id: 'conversation-1' } });
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'recording',
      error: 'Invalid Result WebSocket payload.',
      resultConnection: 'open',
      audioConnection: 'open',
    });
    expect(endRequests()).toEqual([]);

    microphone.emit();
    await flush();
    expect(audioSocket.sent.at(-1)).toBeInstanceOf(ArrayBuffer);
  });
});

describe('RealtimeTranslationSession reconnects', () => {
  it('reopens only /audio, after retry_after_ms, with a fresh sample cursor', async () => {
    const { session, microphone, resultSocket, audioSocket } = await startSession(true);
    microphone.emit();
    microphone.emit();
    await flush();

    const reason = 'audio_pipeline_activation_rate_limited';
    audioSocket.receive(
      systemError(1013, reason, 'Audio pipeline reconnect rate limit exceeded.', { retry_after_ms: 3_000 }),
    );
    audioSocket.serverClose(1013, reason);
    await flush();
    expect(session.getSnapshot()).toMatchObject({
      phase: 'reconnecting',
      error: null,
      resultConnection: 'open',
      audioConnection: 'closed',
    });
    expect(microphone.capturing).toBe(false);

    const reopened = await reopenedAfter(3_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
    expect(resultSocket.readyState).toBe(FakeSocket.OPEN);
    expect(resultSocket.detached).toBe(false);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
    expect(microphone.capturing).toBe(true);

    microphone.emit();
    await flush();
    // Status first, then audio counted from sample 0 again; the gate starts closed on the new socket.
    const [status, opened, frame] = reopened.sent;
    expect(JSON.parse(status as string)).toMatchObject({ boundary_sample: 0, mic: { state: 'capturing' } });
    expect(JSON.parse(status as string).vad).toEqual({ enabled: true });
    expect(JSON.parse(opened as string).vad).toEqual({ enabled: true, event: 'speech_gate_opened' });
    expect(frame).toBeInstanceOf(ArrayBuffer);
    // status_seq keeps counting through the Conversation.
    expect(JSON.parse(status as string).status_seq).toBeGreaterThan(
      JSON.parse(audioSocket.sent.find((item) => typeof item === 'string') as string).status_seq,
    );

    // The rate limit belonged to the old socket: the next close uses the plain backoff.
    reopened.serverClose(1006);
    await reopenedAfter(2_000);
  });

  it('keeps sending audio while only Result reconnects, and asks for the finals it has not handled', async () => {
    const { session, microphone, resultSocket, audioSocket } = await startSession();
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

    microphone.emit();
    await flush();
    expect(audioSocket.sent.at(-1)).toBeInstanceOf(ArrayBuffer);

    const requestsBeforeReconnect = [...server.requests];
    const reopened = await reopenedAfter(1_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'result']);
    expect(audioSocket.readyState).toBe(FakeSocket.OPEN);
    expect(audioSocket.detached).toBe(false);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', resultConnection: 'open' });

    // Row 0 is complete, so the server sends the stored finals after it again, then live results.
    expect(reopened.query.get('after_order_seq')).toBe('0');
    reopened.receive(result('transcript.final', 1, '반갑습니다.'));
    reopened.receive(result('translation.final', 1, 'Nice to meet you.', 'en-US'));
    reopened.receive(result('transcript.final', 2, '다시 연결됐습니다.'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(session.getSnapshot().rows).toMatchObject([
      { orderSeq: 0, source: { text: '안녕하세요.', isFinal: true } },
      { orderSeq: 1, source: { text: '반갑습니다.', isFinal: true }, translations: { 'en-US': { text: 'Nice to meet you.' } } },
      { orderSeq: 2, source: { text: '다시 연결됐습니다.', isFinal: true } },
    ]);
    // The token of the first connection is still valid, so nothing was requested.
    expect(server.requests).toEqual(requestsBeforeReconnect);

    microphone.emit();
    await flush();
    expect(audioSocket.sent.filter((item) => item instanceof ArrayBuffer)).toHaveLength(2);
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

    const reason = 'audio_pipeline_activation_rate_limited';
    audioSocket.receive(
      systemError(1013, reason, 'Audio pipeline reconnect rate limit exceeded.', { retry_after_ms: 3_000 }),
    );
    audioSocket.serverClose(1013, reason);
    reopenedResult.open();
    await flush();
    expect(socketKinds()).toEqual(['result', 'audio', 'result']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'reconnecting', resultConnection: 'open' });

    (await reopenedAfter(3_000)).open();
    await flush();
    expect(socketKinds()).toEqual(['result', 'audio', 'result', 'audio']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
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
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
  });

  it('keeps reconnecting when the server accepts the new /audio socket and refuses it right away', async () => {
    const { session, microphone, audioSocket } = await startSession();
    const reason = 'audio_pipeline_activation_rate_limited';
    FakeSocket.onConnect = (socket) => {
      socket.open();
      socket.receive(
        systemError(1013, reason, 'Audio pipeline reconnect rate limit exceeded.', { retry_after_ms: 800 }),
      );
      socket.serverClose(1013, reason);
    };
    audioSocket.serverClose(1006);
    await reopenedAfter(1_000);
    expect(session.getSnapshot()).toMatchObject({
      phase: 'reconnecting',
      error: null,
      audioConnection: 'closed',
    });
    expect(microphone.capturing).toBe(false);

    FakeSocket.onConnect = (socket) => socket.open();
    await reopenedAfter(2_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });
    expect(microphone.capturing).toBe(true);
  });

  it('ends the session when the microphone cannot be resumed after reconnecting', async () => {
    const { session, microphone, audioSocket } = await startSession();
    microphone.resumeError = new Error('Unable to restart the microphone stream.');
    audioSocket.serverClose(1006);
    await reopenedAfter(1_000);

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Unable to restart the microphone stream.',
    });
    expect(endRequests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio', 'audio']);
  });

  it('reopens /audio only after native capture shutdown has finished', async () => {
    const { microphone, audioSocket } = await startSession(true);
    const held = gate();
    microphone.pauseGate = held.opened;
    audioSocket.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socketKinds()).toEqual(['result', 'audio']);

    held.open();
    await flush();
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

  it('reconnects at once on the browser online event', async () => {
    const { session, resultSocket, audioSocket } = await startSession();
    expect([...windowListeners.keys()]).toEqual(['online', 'visibilitychange']);
    resultSocket.serverClose(1006);
    audioSocket.serverClose(1006);
    await vi.advanceTimersByTimeAsync(300);
    expect(socketKinds()).toEqual(['result', 'audio']);

    windowListeners.get('online')?.forEach((listener) => listener());
    await flush();
    expect(socketKinds()).toEqual(['result', 'audio', 'result', 'audio']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioConnection: 'open' });

    // The timer that was waiting is gone, and online does nothing while connected.
    windowListeners.get('online')?.forEach((listener) => listener());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(4);
  });

  it('cancels a pending reconnect and stops listening for online on Stop', async () => {
    const { session, audioSocket } = await startSession();
    audioSocket.serverClose(1006);
    await session.stop();

    expect(session.getSnapshot()).toMatchObject({ phase: 'ended', error: null });
    expect(windowListeners.get('online')?.size).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socketKinds()).toEqual(['result', 'audio']);
  });
});

describe('RealtimeTranslationSession pause and resume while /audio reconnects', () => {
  const firstStatus = (socket: FakeSocket) => describeStatus(socket.sent[0] as string);
  const frames = (socket: FakeSocket) => socket.sent.filter((item) => item instanceof ArrayBuffer);

  it('keeps a paused session paused when /audio is reopened', async () => {
    const { session, microphone, audioSocket } = await startSession();
    await session.pause();
    audioSocket.serverClose(1006);
    const reopened = await reopenedAfter(1_000);

    expect(session.getSnapshot()).toMatchObject({ phase: 'paused', error: null, audioConnection: 'open' });
    expect(microphone.capturing).toBe(false);
    expect(firstStatus(reopened)).toBe('audio.status paused');

    await session.resume();
    microphone.emit();
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null });
    expect(frames(reopened)).toHaveLength(1);
  });

  it('resumes after the reconnect when /audio closes while native Resume is pending', async () => {
    const { session, microphone, audioSocket } = await startSession(true);
    await session.pause();
    const held = gate();
    microphone.resumeGate = held.opened;
    const resuming = session.resume();
    await flush();
    audioSocket.serverClose(1006);
    await flush();
    held.open();
    await resuming;

    // The reconnect owns the phase now; Resume must not put `recording` back.
    expect(session.getSnapshot().phase).toBe('reconnecting');
    expect(microphone.capturing).toBe(false);
    microphone.emit();
    microphone.emit();

    const reopened = await reopenedAfter(1_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null });
    expect(microphone.capturing).toBe(true);
    expect(firstStatus(reopened)).toBe('audio.status capturing');

    microphone.emit();
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null });
    expect(frames(reopened)).toHaveLength(1);
    expect(endRequests()).toEqual([]);
  });

  it('stays paused after the reconnect when /audio closes while Pause waits for the microphone', async () => {
    const { session, microphone, audioSocket } = await startSession(true);
    const held = gate();
    microphone.pauseGate = held.opened;
    const pausing = session.pause();
    await flush();
    audioSocket.serverClose(1006);
    await flush();
    held.open();
    await pausing;
    await flush();

    // The reconnect owns the phase now; Pause must not put `paused` there before `/audio` is back.
    // Pause stops where it was; the reconnect owns capture restart.
    expect(session.getSnapshot().phase).toBe('reconnecting');
    await session.resume();
    expect(session.getSnapshot().phase).toBe('reconnecting');

    const reopened = await reopenedAfter(1_000);
    expect(session.getSnapshot()).toMatchObject({ phase: 'paused', error: null });
    expect(microphone.capturing).toBe(false);
    expect(firstStatus(reopened)).toBe('audio.status paused');

    await session.resume();
    microphone.emit();
    microphone.emit();
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null });
    expect(frames(reopened)).toHaveLength(2);
    expect(endRequests()).toEqual([]);
  });
});

describe('RealtimeTranslationSession while starting', () => {
  const start = (session: RealtimeTranslationSession) =>
    session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: false });

  it('fails the start with the server message when /audio is accepted and then refused', async () => {
    FakeSocket.onConnect = (socket) => {
      socket.open();
      if (socket.kind !== 'audio') return;
      socket.receive(
        systemError(1008, 'interpretation_settings_not_found', 'Interpretation settings were not found.'),
      );
      socket.serverClose(1008, 'interpretation_settings_not_found');
    };
    const { session, microphone } = createSession();
    await start(session);
    await flush();

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'Interpretation settings were not found. (interpretation_settings_not_found)',
      resultConnection: 'closed',
      audioConnection: 'closed',
    });
    expect(endRequests()).toHaveLength(1);
    expect(microphone.capturing).toBe(false);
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

  it('fails the start without POST /end when the server reports the Conversation as gone', async () => {
    FakeSocket.onConnect = (socket) => {
      socket.open();
      socket.receive(systemError(1008, 'conversation_not_found', 'Conversation not found.'));
      socket.serverClose(1008, 'conversation_not_found');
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
  it('sends idle, waits for the last finals, closes /audio, ends, then closes Result', async () => {
    server.sendsEnded = false;
    const { session, microphone, resultSocket, audioSocket } = await startSession(true);
    microphone.emit();
    await flush();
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
    resultSocket.receive(result('translation.final', 0, 'Hello.', 'en-US'));
    await flush();
    expect(timeline.slice(2)).toEqual(['audio close', `POST ${END_PATH}`]);
    expect(audioSocket.detached).toBe(true);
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
    expect(session.getSnapshot()).toMatchObject({ phase: 'ended', error: null });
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

  it('finishes in error when POST /end is never answered', async () => {
    server.endHangs = true;
    const { session, resultSocket } = await startSession();
    const stopped = session.stop();
    // Four attempts of 15 seconds each, with waits of 1, 2, and 5 seconds between them.
    await vi.advanceTimersByTimeAsync(67_999);
    expect(endRequests()).toHaveLength(4);
    expect(session.getSnapshot().phase).toBe('stopping');
    await vi.advanceTimersByTimeAsync(1);
    await stopped;

    expect(session.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'The request timed out.',
      resultConnection: 'closed',
    });
    expect(resultSocket.readyState).toBe(FakeSocket.CLOSED);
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
});

describe('Audio SDK requirement', () => {
  it('reports SDK usage only after preparation and clears it on stop', async () => {
    const { session, microphone } = createSession();
    const prepare = vi.spyOn(microphone, 'prepare');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(session.getSnapshot().audioSdkReady).toBe(false);
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: true });
    expect(prepare).toHaveBeenCalledWith(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', audioSdkReady: true, vad: { enabled: true, mode: 'silero' } });
    const settingsCall = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('/settings'));
    expect(JSON.parse(String(settingsCall?.[1]?.body)).transcription.client_vad).toBe(true);
    await session.stop();
    expect(session.getSnapshot().audioSdkReady).toBe(false);
  });

  it('rejects non-SDK capture before creating a conversation', async () => {
    const { session, microphone } = createSession();
    microphone.audioSdkReady = false;
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: true });
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', audioSdkReady: false, error: 'Audio SDK is required. Non-SDK audio capture is not supported.' });
    expect(server.requests).toEqual([]);
    expect(FakeSocket.instances).toEqual([]);
    expect(microphone.capturing).toBe(false);
  });

  it('reports failed SDK initialization without opening sockets', async () => {
    const { session, microphone } = createSession();
    microphone.prepareError = new Error('Audio SDK is required but could not be initialized: missing engine');
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: false });
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', audioSdkReady: false, error: microphone.prepareError.message });
    expect(server.requests).toEqual([]);
    expect(FakeSocket.instances).toEqual([]);
  });
});


describe('disabled SDK configuration', () => {
  it('fails before preparing capture or creating a conversation', async () => {
    const microphone = new FakeMicrophone();
    const prepare = vi.spyOn(microphone, 'prepare');
    const session = new RealtimeTranslationSession({ ...endpoints, audioSdkEnabled: false }, microphone);
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: true });
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', audioSdkReady: false, error: 'Audio SDK is required. Enable audio-sdk before starting a session.' });
    expect(prepare).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    expect(FakeSocket.instances).toEqual([]);
  });
});


describe('Audio SDK denoise controls', () => {
  it('uses a pre-start selection and changes denoise during recording without replacing sockets', async () => {
    const { session, microphone } = createSession();
    await session.setDenoiseEnabled(false);
    expect(session.getSnapshot().denoise).toMatchObject({ enabled: false, applied: null });
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: false });
    expect(session.getSnapshot().denoise.applied).toBe(false);
    await session.setDenoiseEnabled(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', denoise: { enabled: true, applied: true, updating: false, error: null } });
    expect(microphone.capturing).toBe(true);
    expect(socketKinds()).toEqual(['result', 'audio']);
    expect(endRequests()).toHaveLength(0);
    microphone.emit();
    expect(latest().sent.some((frame) => typeof frame !== 'string')).toBe(true);
  });

  it('shows a rejected denoise change while keeping the last setting and translation running', async () => {
    const { session, microphone } = await startSession();
    const previous = session.getSnapshot().denoise.enabled;
    vi.spyOn(microphone, 'setDenoiseEnabled').mockRejectedValueOnce(new Error('model_not_ready'));
    await session.setDenoiseEnabled(!previous);
    expect(session.getSnapshot()).toMatchObject({ phase: 'recording', error: null, denoise: {
      enabled: previous, applied: previous, updating: false, error: 'Unable to change Audio SDK denoise: model_not_ready',
    } });
    expect(microphone.capturing).toBe(true);
    expect(endRequests()).toHaveLength(0);
  });

  it('changes denoise while paused and preserves it for the next session', async () => {
    const { session, microphone } = await startSession();
    await session.pause();
    await session.setDenoiseEnabled(true);
    expect(session.getSnapshot()).toMatchObject({ phase: 'paused', denoise: { enabled: true, applied: true } });
    expect(microphone.capturing).toBe(false);
    await session.stop();
    expect(session.getSnapshot().denoise).toMatchObject({ enabled: true, applied: null });
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: false });
    expect(session.getSnapshot().denoise.applied).toBe(true);
  });

  it('waits for a pending setting before allowing Start', async () => {
    const { session, microphone } = createSession();
    const changing = gate();
    microphone.setDenoiseEnabled = async (enabled) => { await changing.opened; microphone.denoiseEnabled = enabled; return enabled; };
    const changed = session.setDenoiseEnabled(true);
    await flush();
    expect(session.getSnapshot().denoise.updating).toBe(true);
    await session.start({ sourceLanguage: 'ko-KR', targetLanguage: 'en-US', clientVad: false });
    expect(server.requests).toHaveLength(0);
    changing.open();
    await changed;
    expect(session.getSnapshot().denoise.updating).toBe(false);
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
    const { session, microphone } = await startSession();
    expect(session.getSnapshot().recordingAvailable).toBe(false);
    expect(() => session.getRecording()).toThrow('Stop the session');
    microphone.emit();
    await session.pause();
    await session.resume();
    microphone.emit();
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
    const { session, microphone, resultSocket } = await startSession();
    microphone.emit();
    resultSocket.serverClose(1008, 'forbidden');
    await flush();
    expect(session.getSnapshot()).toMatchObject({ phase: 'error', recordingAvailable: true });
    expect(recordedPacketCount(session.getRecording().data)).toBe(1);
  });

  it('includes the audio captured before and after an audio socket reconnect', async () => {
    const { session, microphone, audioSocket } = await startSession();
    microphone.emit();
    audioSocket.serverClose(1006, '');
    await reopenedAfter(1_000);
    microphone.emit();
    await session.stop();
    expect(recordedPacketCount(session.getRecording().data)).toBe(2);
  });
});
