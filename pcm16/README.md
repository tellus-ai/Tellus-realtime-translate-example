# Raw PCM16 example (no audio engine)

A small Node.js command that streams 16 kHz mono 16-bit PCM from stdin into a Tellus `/v1`
Conversation and prints the transcripts and translations. It uses no Tellus audio SDK, no audio
engine, and no installation token: only the REST calls and the two WebSockets of the
[API contract](../README.md#api-contract).

Use this approach when your audio is already digital and the engine does not run where it is:
a server that receives call or broadcast audio, a recording you want translated, a device with
its own capture pipeline, or a quick test with ffmpeg. The other examples use the SDK, which
captures the microphone, removes noise, detects speech, and encodes Opus for you.

The command plays the role of your backend, so it holds the API key. It still opens both
WebSockets with an access token, as an app would.

## Setup

Node.js 24 or later, and ffmpeg to produce the audio.

```sh
cd pcm16
npm ci
cp .env.example .env
# Set API_KEY in .env (Tellus API Console).
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `API_KEY` | - | Your `tl_test_...` or `tl_live_...` key. |
| `REALTIME_SPEECH_HTTP_URL` | `https://public.speech.tellus.ai.kr` | REST base URL. |
| `REALTIME_SPEECH_WS_URL` | `wss://public.speech.tellus.ai.kr` | WebSocket base URL. |
| `SOURCE_LANGUAGE`, `TARGET_LANGUAGE` | `ko-KR`, `en-US` | The two languages of the Conversation. Both are recognized, and each utterance is translated into the other one. |
| `CLIENT_VAD` | `false` | `true` turns on push-to-talk; see [Speech boundaries](#speech-boundaries). |

## Run

The input must be 16 kHz, mono, signed 16-bit little-endian PCM with no header. ffmpeg converts
anything to it with `-ac 1 -ar 16000 -f s16le`.

From a file (sent at the pace of real time, so a 1-minute file takes 1 minute):

```sh
ffmpeg -loglevel error -i in.wav -ac 1 -ar 16000 -f s16le - | node --env-file=.env stream.mjs
```

From a microphone:

```sh
# macOS (list the devices with: ffmpeg -f avfoundation -list_devices true -i "")
ffmpeg -loglevel error -f avfoundation -i :0 -ac 1 -ar 16000 -f s16le - | node --env-file=.env stream.mjs
# Windows, in cmd.exe (list the devices with: ffmpeg -list_devices true -f dshow -i dummy)
ffmpeg -loglevel error -f dshow -i audio="Microphone (USB Audio)" -ac 1 -ar 16000 -f s16le - | node --env-file=.env stream.mjs
# Linux with PulseAudio or PipeWire
ffmpeg -loglevel error -f pulse -i default -ac 1 -ar 16000 -f s16le - | node --env-file=.env stream.mjs
```

On Windows use cmd.exe or PowerShell 7.4 or later; older PowerShell re-encodes the bytes of a pipe.

Finals go to stdout, one line each, so you can redirect them to a file. Status and errors go to
stderr. Add `--previews` to see previews on stderr as well.

```text
[0] ko-KR: <the Korean transcript>
[0] en-US: Today's morning temperature in Seoul dropped to -5 degrees.
```

The command stops at the end of the input or on Ctrl+C. It then pauses the stream, waits for the
last finals, and ends the Conversation. A second Ctrl+C quits at once and leaves the Conversation
open.

## What it sends

1. `POST /v1/conversations`, then `POST /v1/conversations/{id}/settings` with `languages` and
   `transcription.client_vad`.
2. `POST /v1/access-tokens` for a token that opens this Conversation's WebSockets for 15 minutes.
3. The Result WebSocket, then `/v1/audio?conversation_id={id}&audio_format=pcm16`, both with
   `Authorization: Bearer <access token>`.
4. One binary message per 20 ms: exactly 640 bytes (320 samples). The `audio_format` query alone
   selects the decoding; `transcription.audio_format` in the settings is only stored.
5. `audio.status` text messages: one right after the first frame (`mic.state` `capturing`), one per
   push-to-talk gate change, and `paused` at the end. Each carries `type`, `version`,
   `boundary_sample` (samples sent on this socket so far), `mic.state` and `vad.enabled`. Audio goes
   first, because the server ignores a status that arrives before it processes the socket's audio.
6. At the end: `audio.status` `paused`, a wait until every transcript has its translation and no
   result has arrived for 2 seconds (at most 10 seconds), then `POST /v1/conversations/{id}/end`
   and `conversation.ended` on the Result WebSocket.

It never sends `audio.authenticate` or `engine.renew`. Those obtain and renew the permit of the
Tellus audio engine and are sent only by the SDK; `/v1/audio` takes PCM16 and Opus without them.

## Speech boundaries

- `CLIENT_VAD=false` (default): the speech recognizer decides where an utterance ends, after a
  pause of about `transcription.speech_end_detection.max_delay_ms` (default 2000). Nothing else to
  send.
- `CLIENT_VAD=true` or `--push-to-talk`: you mark the speech yourself. The server sends nothing to
  speech recognition until `speech_gate_opened`, apart from about 200 ms of lead-in, and
  `speech_gate_closed` finalizes the utterance. Press Enter when you start talking and Enter again
  when you finish. The command sends the event in `audio.status` right before the next frame, and
  opens the gate again on a new socket after a reconnect. Stdin carries the audio, so the keys come
  from the terminal.

A real integration with client VAD sends the gate events from its own speech detector.

## Silence and the zero-PCM pitfall

When a stream starts with 1.5 to 4 seconds of exact digital zeros, the recognizer can attach the
first word of the next sentence to a final ("... today. Tomorrow."). The command replaces every
all-zero frame with random ±1 LSB noise, about -90 dBFS and inaudible, which avoided this in
measurements. Do the same in your own client; other frames are sent unchanged.

Pauses close to `max_delay_ms` can do the same with `CLIENT_VAD=false`. In our test, three Korean
sentences separated by exactly 2-second pauses came back as "... dropped to -5 degrees. The
government." and "... to the National Assembly. Tomorrow.", with or without the noise. 3-second
pauses, or `"speech_end_detection": {"max_delay_ms": 1000}` in the settings, gave three clean
finals. If your speakers pause briefly, lower `max_delay_ms` or use client VAD.

## Connections

The command follows [Close codes and recommended client behavior](../README.md#close-codes-and-recommended-client-behavior):

- `1000`, or `1008` `conversation_ended` / `conversation_not_found`: the Conversation is over; stop.
- Any other `1008`, and `4401`: stop, show the reason, and end the Conversation (not after
  `*_connection_replaced`, where another client is using it).
- Any other code: reconnect that socket after 1, 2, 5, 10, then every 30 seconds (`1012`: first a
  random 0.5 to 2 s; `1013` rate limit: at least `retry_after_ms`). The backoff resets after a
  connection stays open for 30 seconds. The Result WebSocket reconnects with `after_order_seq`, and
  repeated finals are dropped by `order_seq` (and `target_language` for translations).
- If more than 64 KB (2 seconds of audio) stays unsent for more than 5 seconds, `/v1/audio` is
  closed and reconnected.
- A reconnect issues a new access token when less than a minute of the current one is left.

Audio that arrives while `/v1/audio` reconnects is dropped. Not included: the result watchdog and
the reconnect after 10 minutes without audio from
[Network loss and server failures](../README.md#network-loss-and-server-failures), and
`GET .../results` to fill a final missed during a reconnect.

## In a browser

The same protocol works from a web page. Capture with `getUserMedia` and keep the browser's echo
cancellation and noise suppression on (the default). The `AudioContext` usually runs at 48 kHz:
resample to 16 kHz in an AudioWorklet with a low-pass filter before you drop samples, or the
audio aliases. Convert to 16-bit little-endian and send 640-byte frames. A browser cannot set
WebSocket headers, so put the access token in the `token=` query parameter of both URLs. Get the
token from your backend, and ask Tellus to register your web origin.

## Security

This command holds the API key only because it stands in for your backend. Never ship the key in
an app, a web page, or a device: anything a client holds can be read by its user. Keep the REST
calls on your server and give clients only an access token, which opens the WebSockets of one
Conversation for 15 minutes.

## Tests

```sh
npm test
```

The tests run against a local mock of the Tellus API and need no network or key.
