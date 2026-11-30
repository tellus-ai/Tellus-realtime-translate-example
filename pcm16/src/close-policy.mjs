// What to do when a WebSocket closes, from the close code alone. See "Close codes and recommended
// client behavior" in the root README:
//   1000            the Conversation ended: stop, do not reconnect.
//   1008 and 4401   the server refused the connection: stop and show the reason.
//   any other code  reconnect with backoff (1012: after a random 0.5-2 s; 1013 rate limit: after
//                   retry_after_ms at the earliest).

export const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
// The server can close a socket right after accepting it, so only a connection that stayed open
// this long resets the backoff.
export const STABLE_CONNECTION_MS = 30_000;

const ENDED_REASONS = new Set(['conversation_ended', 'conversation_not_found']);
const REPLACED_REASONS = new Set(['audio_connection_replaced', 'results_connection_replaced']);

/**
 * @param close `{ code, reason, retryAfterMs, attempt }`: `reason` is the close reason or the
 *   `data.reason` of the last `system.error`, `attempt` counts the reconnects since the last stable
 *   connection.
 * @returns `{ action: 'ended' }`, `{ action: 'fail', endConversation }` or
 *   `{ action: 'reconnect', delayMs }`.
 */
export function decideClose({ code, reason, retryAfterMs = null, attempt = 0, backoffMs = BACKOFF_MS, random = Math.random }) {
  if (code === 1000) return { action: 'ended' };
  if (code === 1008 && ENDED_REASONS.has(reason)) return { action: 'ended' };
  // Another client took over this Conversation; leave it open for them.
  if (code === 1008 && REPLACED_REASONS.has(reason)) return { action: 'fail', endConversation: false };
  if (code === 1008 || code === 4401) return { action: 'fail', endConversation: true };

  let delayMs = backoffMs[Math.min(attempt, backoffMs.length - 1)];
  if (code === 1012 && attempt === 0) delayMs = 500 + random() * 1_500;
  if (code === 1013 && retryAfterMs !== null) delayMs = Math.max(delayMs, retryAfterMs);
  return { action: 'reconnect', delayMs };
}
