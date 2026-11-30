// One Conversation from creation to end, fed with raw PCM16 instead of the audio SDK:
//
//   POST /v1/conversations -> POST .../settings -> POST /v1/access-tokens
//   -> Result WebSocket -> /v1/audio?audio_format=pcm16 -> 20 ms frames and audio.status
//   -> (end of input) audio.status paused -> last finals -> POST .../end -> conversation.ended
//
// No engine approval (`audio.authenticate`, `engine.renew`) is sent: that is only for the Tellus
// audio engine. Section names in the comments refer to the root README.

// `ws` instead of the WebSocket built into Node.js: it sends the Authorization header, and it
// reports the server's close code and reason (see "Node.js clients").
import WebSocket from 'ws';
import { ApiError, TellusApi } from './api.mjs';
import { FRAME_MS, FRAME_SAMPLES, audioStatus, ditherSilence, pcmFrames } from './audio.mjs';
import { BACKOFF_MS, STABLE_CONNECTION_MS, decideClose } from './close-policy.mjs';

const LABEL = { results: 'Result', audio: 'Audio' };
const OPEN_TIMEOUT_MS = 10_000;
// A token lasts 15 minutes. A reconnect issues a new one once less than this is left.
const TOKEN_RENEW_MARGIN_MS = 60_000;
// Unsent audio above about 2 s (64 KB of PCM16) for more than 5 s means a broken connection
// ("Detecting a broken connection").
const BUFFERED_LIMIT_BYTES = 64 * 1024;
const BUFFERED_LIMIT_MS = 5_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts a session. `done` resolves to the exit code: 0 after a normal end, 1 after an error.
 * `toggleGate()` is the push-to-talk key (client VAD only); `stop()` ends the input early.
 */
export function createSession(options) {
  const session = new Pcm16Session(options);
  return { done: session.run(), toggleGate: () => session.toggleGate(), stop: () => session.stop() };
}

class Pcm16Session {
  constructor({
    httpUrl, wsUrl, apiKey, languages, clientVad = false, previews = false,
    input, output = process.stdout, log = process.stderr,
    // Timings. The tests shorten them.
    frameMs = FRAME_MS, backoffMs = BACKOFF_MS, quietMs = 2_000, finalWaitMs = 10_000, endedWaitMs = 5_000,
  }) {
    this.api = new TellusApi({ httpUrl, apiKey });
    this.wsUrl = wsUrl.replace(/\/+$/, '');
    Object.assign(this, { languages, clientVad, previews, input, frameMs, backoffMs, quietMs, finalWaitMs, endedWaitMs });
    this.print = (line) => output.write(`${line}\n`);
    this.log = (line) => log.write(`${line}\n`);

    this.sockets = { results: null, audio: null };
    this.lastError = { results: null, audio: null };
    this.attempts = { results: 0, audio: 0 };
    this.timers = { results: null, audio: null };
    // The boundary_sample cursor of the current /v1/audio socket: samples sent on it so far.
    this.socketSamples = 0;
    // Push-to-talk: whether the speaker is talking, and the gate as announced on the current socket.
    this.gateWanted = false;
    this.socketGate = false;
    // order_seq -> { transcript: boolean, targets: Set<target_language> }, to drop repeated finals.
    this.finals = new Map();
    this.lastResultAt = 0;

    this.stopping = false;
    this.ended = false;
    this.closed = false;
    this.failure = null;
    this.endConversation = true;
    this.interruptRead = null;
  }

  async run() {
    try {
      this.conversationId = await this.api.createConversation();
      this.log(`Conversation ${this.conversationId} created.`);
      // Settings go first; a socket opened without them closes with 1008. The decoding format comes
      // from the /v1/audio query alone, so it is not part of the settings.
      await this.api.saveSettings(this.conversationId, {
        languages: this.languages,
        transcription: { client_vad: this.clientVad },
      });
      await this.renewToken();
      await this.openResults();
      await this.openAudio();
      this.log('Streaming audio.');
      await this.streamInput();
      await this.finishAudio();
    } catch (error) {
      this.failure ??= error;
    } finally {
      await this.cleanUp();
    }
    if (!this.failure) return 0;
    this.log(`Error: ${this.failure.message}`);
    return 1;
  }

  stop() {
    this.stopping = true;
    this.interruptRead?.();
  }

  toggleGate() {
    if (!this.clientVad || this.stopping) return;
    this.gateWanted = !this.gateWanted;
    this.log(this.gateWanted ? 'Talking: speech gate open.' : 'Speech gate closed.');
  }

  // --- Audio -------------------------------------------------------------------------------------

  /** Sends the input in 20 ms frames, at the pace of real time. */
  async streamInput() {
    const frames = pcmFrames(this.input)[Symbol.asyncIterator]();
    let nextAt = performance.now();
    while (!this.stopping) {
      // stop() resolves the read with null, also while the input is quiet.
      const frame = await new Promise((resolve, reject) => {
        this.interruptRead = () => resolve(null);
        frames.next().then((step) => resolve(step.done ? null : step.value), reject);
      });
      if (frame === null || this.stopping) break;
      const wait = nextAt - performance.now();
      if (wait > 0) await sleep(wait);
      // Input that came late, such as a live microphone, is not sent faster to catch up.
      else if (wait < -200) nextAt = performance.now();
      if (this.stopping) break;
      this.sendFrame(ditherSilence(frame));
      nextAt += this.frameMs;
    }
  }

  sendFrame(frame) {
    const socket = this.sockets.audio;
    // While /v1/audio reconnects the audio is dropped: the server would not process it later.
    if (socket?.readyState !== WebSocket.OPEN) return;
    // Push-to-talk: announce a gate change right before the first frame it applies to.
    if (this.socketSamples > 0 && this.gateWanted !== this.socketGate) this.sendGate(this.gateWanted);
    socket.send(frame);
    this.socketSamples += FRAME_SAMPLES;
    // Audio goes first: the server ignores an audio.status that arrives before it processes this
    // socket's audio. The first status follows the first frame. The gate starts closed on every
    // socket, so this status also opens it again after a reconnect when the speaker is talking.
    if (this.socketSamples === FRAME_SAMPLES) {
      this.socketGate = this.gateWanted;
      this.sendStatus('capturing', this.gateWanted ? 'speech_gate_opened' : null);
    }
  }

  sendGate(open) {
    this.socketGate = open;
    this.sendStatus('capturing', open ? 'speech_gate_opened' : 'speech_gate_closed');
  }

  sendStatus(micState, event = null) {
    const status = audioStatus({ boundarySample: this.socketSamples, micState, vadEnabled: this.clientVad, event });
    this.sockets.audio.send(JSON.stringify(status));
  }

  /** "Ending a Conversation": pause the microphone, then wait briefly for the last finals. */
  async finishAudio() {
    this.stopping = true;
    if (this.failure || this.ended) return;
    if (this.sockets.audio?.readyState === WebSocket.OPEN && this.socketSamples > 0) {
      // With client VAD, closing an open gate first finalizes the utterance.
      if (this.socketGate) this.sendGate(false);
      this.sendStatus('paused');
    }
    this.log('Waiting for the last results.');
    this.lastResultAt = Date.now();
    const deadline = Date.now() + this.finalWaitMs;
    // Done after a quiet period with no result, once every transcript has its translation.
    while (!this.ended && !this.failure && Date.now() < deadline &&
      (Date.now() - this.lastResultAt < this.quietMs || this.hasUntranslatedFinal())) {
      await sleep(50);
    }
  }

  // --- WebSockets --------------------------------------------------------------------------------

  async renewToken() {
    const issued = await this.api.issueAccessToken(this.conversationId);
    this.token = issued.token;
    this.tokenExpiresAtMs = issued.expiresAtMs;
  }

  openResults() {
    // After a reconnect the server sends the stored finals after this order_seq again.
    const after = this.handledOrderSeq();
    const query = after === null ? '' : `?after_order_seq=${after}`;
    return this.connect('results', `${this.wsUrl}/v1/conversations/${encodeURIComponent(this.conversationId)}/results${query}`);
  }

  openAudio() {
    const id = encodeURIComponent(this.conversationId);
    return this.connect('audio', `${this.wsUrl}/v1/audio?conversation_id=${id}&audio_format=pcm16`);
  }

  /**
   * Resolves with the socket once it is open (neither socket sends a ready message), or with null
   * when the session stopped meanwhile.
   */
  connect(name, url) {
    return new Promise((resolve, reject) => {
      // The access token goes in the handshake header; a browser would send it as `token=`.
      const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${this.token}` } });
      let networkError = '';
      socket.on('error', (error) => { networkError = error.message; });
      const timer = setTimeout(() => socket.terminate(), OPEN_TIMEOUT_MS);
      const closedEarly = (code) => {
        clearTimeout(timer);
        reject(new Error(`${LABEL[name]} WebSocket did not open (${code} ${networkError})`.trim()));
      };
      socket.once('close', closedEarly);
      socket.once('open', () => {
        clearTimeout(timer);
        socket.off('close', closedEarly);
        if (this.closed || (name === 'audio' && this.stopping)) {
          socket.close(1000);
          resolve(null);
          return;
        }
        socket.openedAt = Date.now();
        this.lastError[name] = null;
        this.sockets[name] = socket;
        if (name === 'audio') {
          // A new socket counts boundary_sample from 0, and its speech gate starts closed.
          this.socketSamples = 0;
          this.socketGate = false;
          this.watchBufferedAmount(socket);
        }
        socket.on('message', (data, isBinary) => { if (!isBinary) this.onMessage(name, data.toString()); });
        socket.on('close', (code, reason) => this.onClose(name, socket, code, reason.toString()));
        resolve(socket);
      });
    });
  }

  watchBufferedAmount(socket) {
    let overSince = null;
    socket.bufferWatch = setInterval(() => {
      if (socket.bufferedAmount <= BUFFERED_LIMIT_BYTES) {
        overSince = null;
        return;
      }
      overSince ??= Date.now();
      if (Date.now() - overSince <= BUFFERED_LIMIT_MS) return;
      this.log('Audio is not leaving this computer; reconnecting /v1/audio.');
      socket.terminate(); // Closes with 1006, which reconnects with backoff.
    }, 1_000);
  }

  onClose(name, socket, code, closeReason) {
    clearInterval(socket.bufferWatch);
    // A socket this client closed or replaced.
    if (this.sockets[name] !== socket) return;
    this.sockets[name] = null;
    const lastError = this.lastError[name];
    const reason = closeReason || lastError?.reason || '';
    if (Date.now() - socket.openedAt >= STABLE_CONNECTION_MS) this.attempts[name] = 0;
    const decision = decideClose({
      code, reason, retryAfterMs: lastError?.retryAfterMs ?? null, attempt: this.attempts[name], backoffMs: this.backoffMs,
    });
    const what = `${LABEL[name]} WebSocket closed (${code}${reason ? ` ${reason}` : ''})`;

    if (decision.action === 'ended') {
      this.markEnded();
    } else if (decision.action === 'fail') {
      this.endConversation = decision.endConversation;
      this.fail(new Error(`${what}. ${lastError?.message || 'The server refused the connection.'}`));
    } else if (!this.stopping) {
      this.log(`${what}; reconnecting in ${(decision.delayMs / 1000).toFixed(1)} s.`);
      this.attempts[name] += 1;
      this.timers[name] = setTimeout(() => this.reconnect(name), decision.delayMs);
    }
  }

  async reconnect(name) {
    this.timers[name] = null;
    if (this.stopping) return;
    try {
      if (Date.now() > this.tokenExpiresAtMs - TOKEN_RENEW_MARGIN_MS) await this.renewToken();
      if (await (name === 'audio' ? this.openAudio() : this.openResults())) this.log(`${LABEL[name]} WebSocket reconnected.`);
    } catch (error) {
      if (this.stopping) return;
      if (error instanceof ApiError && error.status === 410) {
        this.markEnded();
      } else if (error instanceof ApiError && !error.retryable) {
        this.fail(error);
      } else {
        const delayMs = this.backoffMs[Math.min(this.attempts[name], this.backoffMs.length - 1)];
        this.attempts[name] += 1;
        this.log(`${error.message}; retrying in ${(delayMs / 1000).toFixed(1)} s.`);
        this.timers[name] = setTimeout(() => this.reconnect(name), delayMs);
      }
    }
  }

  closeSocket(name) {
    const socket = this.sockets[name];
    this.sockets[name] = null;
    if (!socket) return;
    clearInterval(socket.bufferWatch);
    socket.close(1000);
  }

  // --- Results -----------------------------------------------------------------------------------

  onMessage(name, text) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    const data = message?.data ?? {};

    // Sent right before most error closes; the close decides what happens next.
    if (message?.type === 'system.error') {
      const error = {
        reason: data.reason ?? null,
        message: Array.isArray(message.message) ? message.message[0] ?? '' : '',
        retryAfterMs: Number.isFinite(data.retry_after_ms) ? data.retry_after_ms : null,
      };
      this.lastError[name] = error;
      this.log(`${LABEL[name]} system.error ${error.reason ?? ''}: ${error.message}`);
      return;
    }
    if (name !== 'results') return;

    switch (message?.type) {
      case 'transcript.final':
        this.lastResultAt = Date.now();
        for (const item of data.utterances ?? []) this.printTranscript(item);
        break;
      case 'translation.final':
        this.lastResultAt = Date.now();
        for (const item of data.translations ?? []) this.printTranslation(item);
        break;
      case 'transcript.preview':
      case 'translation.preview': {
        this.lastResultAt = Date.now();
        const items = data.utterances ?? data.translations ?? [];
        const text = items.map((item) => item.transcript ?? item.translation ?? '').join(' ').trim();
        if (this.previews && text) this.log(`  ${message.type} [${data.order_seq}] ${text}`);
        break;
      }
      case 'conversation.ended':
        this.markEnded();
        break;
      default:
        // settings.updated, tts.*, and types this sample does not know.
        break;
    }
  }

  finalOf(orderSeq) {
    if (!this.finals.has(orderSeq)) this.finals.set(orderSeq, { transcript: false, targets: new Set() });
    return this.finals.get(orderSeq);
  }

  // Finals can repeat after a reconnect: one transcript per order_seq, one translation per
  // order_seq and target_language. order_seq starts at 0, so it is never tested for truthiness.
  printTranscript(item) {
    if (!Number.isInteger(item?.order_seq)) return;
    const final = this.finalOf(item.order_seq);
    if (final.transcript) return;
    final.transcript = true;
    this.print(`[${item.order_seq}] ${item.source_language ?? '?'}: ${(item.transcript ?? '').trim()}`);
  }

  printTranslation(item) {
    if (!Number.isInteger(item?.order_seq)) return;
    const final = this.finalOf(item.order_seq);
    if (final.targets.has(item.target_language)) return;
    final.targets.add(item.target_language);
    this.print(`[${item.order_seq}] ${item.target_language ?? '?'}: ${(item.translation ?? '').trim()}`);
  }

  /** The last order_seq whose transcript and translation have arrived, with none missing before it. */
  handledOrderSeq() {
    let handled = null;
    for (const orderSeq of [...this.finals.keys()].sort((a, b) => a - b)) {
      const final = this.finals.get(orderSeq);
      if (!final.transcript || final.targets.size === 0) break;
      handled = orderSeq;
    }
    return handled;
  }

  hasUntranslatedFinal() {
    return [...this.finals.values()].some((final) => final.transcript && final.targets.size === 0);
  }

  // --- End ---------------------------------------------------------------------------------------

  markEnded() {
    if (this.ended) return;
    this.ended = true;
    this.log('Conversation ended.');
    this.stop();
  }

  fail(error) {
    this.failure ??= error;
    this.stop();
  }

  /** Runs on every exit path: a Conversation that is not ended stays open for 24 hours. */
  async cleanUp() {
    this.stop();
    for (const timer of Object.values(this.timers)) clearTimeout(timer);
    this.closeSocket('audio');
    if (this.conversationId && !this.ended && this.endConversation) {
      try {
        await this.api.endConversation(this.conversationId);
        // The server confirms with conversation.ended on the Result WebSocket, then closes it.
        const deadline = Date.now() + this.endedWaitMs;
        while (!this.ended && this.sockets.results && Date.now() < deadline) await sleep(50);
        if (!this.ended) this.markEnded();
      } catch (error) {
        this.failure ??= error;
        this.log(`Could not end Conversation ${this.conversationId}: ${error.message}`);
      }
    }
    this.closed = true;
    this.closeSocket('results');
    this.input.destroy?.();
  }
}
