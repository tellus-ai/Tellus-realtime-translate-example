// The REST calls of one Conversation. They need the API key, so they run on your backend, never
// in an app that you ship. See "REST endpoints" in the root README.

export class ApiError extends Error {
  /** `status` is the HTTP status, or null when no response arrived. */
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }

  /** Only `503` and a missing response are worth retrying. */
  get retryable() {
    return this.status === null || this.status === 503;
  }
}

const REQUEST_TIMEOUT_MS = 15_000;
const END_RETRY_DELAYS_MS = [1_000, 2_000, 5_000];

export class TellusApi {
  constructor({ httpUrl, apiKey }) {
    this.httpUrl = httpUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  async createConversation() {
    const data = await this.post('/v1/conversations');
    if (typeof data?.conversation_id !== 'string') throw new ApiError('No conversation_id in the response.', 201);
    return data.conversation_id;
  }

  saveSettings(conversationId, settings) {
    return this.post(`/v1/conversations/${encodeURIComponent(conversationId)}/settings`, settings);
  }

  /** A token (`tl_at_...`) that opens the WebSockets of this Conversation only, for 15 minutes. */
  async issueAccessToken(conversationId) {
    const data = await this.post('/v1/access-tokens', { session_kind: 'conversation', session_id: conversationId });
    if (typeof data?.access_token !== 'string') throw new ApiError('No access_token in the response.', 201);
    return { token: data.access_token, expiresAtMs: Number(data.expires_at_ms) || Date.now() + 15 * 60_000 };
  }

  /** Ends the Conversation. `410` means it has already ended. `503` or no response is retried. */
  async endConversation(conversationId) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.post(`/v1/conversations/${encodeURIComponent(conversationId)}/end`);
        return;
      } catch (error) {
        if (error.status === 410) return;
        if (!error.retryable || attempt >= END_RETRY_DELAYS_MS.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, END_RETRY_DELAYS_MS[attempt]));
      }
    }
  }

  async post(path, body) {
    let response;
    try {
      response = await fetch(`${this.httpUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new ApiError(`POST ${path}: no response (${cause.message})`, null);
    }
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON; reported below */ }
    if (!response.ok) throw new ApiError(`POST ${path}: HTTP ${response.status} ${readMessage(json)}`.trim(), response.status);
    // Most responses use the {statusCode, message, data} envelope; POST /v1/access-tokens does not.
    return json && typeof json === 'object' && 'data' in json ? json.data : json;
  }
}

function readMessage(json) {
  if (Array.isArray(json?.message)) return json.message[0] ?? '';
  if (typeof json?.message === 'string') return json.message;
  // POST /v1/access-tokens reports an error as {"detail": "<text>"}.
  return typeof json?.detail === 'string' ? json.detail : '';
}
