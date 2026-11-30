# Web Realtime Translation Example

A Vite/React example. It processes microphone audio with the Rust WASM engine of `@tellus-ai/audio-sdk-web` 0.3.15 and sends it to the Tellus Realtime Speech server.

See the root [`README.md`](../README.md#api-contract) for the `/v1` REST and WebSocket contracts used by
this example.

## Run

```bash
cp .env.example .env
npm run setup
npm run dev
```

You can also use the development script.

```bash
./dev.sh
```

Before `npm run setup`, set `TELLUS_AUDIO_ENGINE_TOKEN` in `.env` to the install token issued by Tellus. The install token is separate from `API_KEY` (the API key issued in the Tellus API Console), which the example uses at runtime. Setup checks the token first, prepares and builds the pinned commit of the public SDK 0.3.15 in `.sdk/`, and then runs `npm ci`, the SDK installer, and `prepare:engine` in that order. You need Node.js 24 and Git; you do not have to prepare a separate SDK folder. Setup runs the SDK installer directly, so the engine and model installation is checked even when npm lifecycle scripts are disabled. Set the download server with `TELLUS_AUDIO_DOWNLOAD_BASE_URL`. Do not add a `VITE_` prefix to the install token.

The engine `.mjs` and `.wasm` files and the encrypted models must be ready in `vendor/web` of the SDK. `prepare:engine` creates `public/tellus-audio/` with the asset copy tool of the SDK, and runs automatically before `dev` and `build`. If you changed the engine or the SDK, rebuild the SDK first. The model key registered on the deployment server must match the `keyId` in the copied model manifest.

With `install-links=true` in `.npmrc`, the `.sdk/platforms/web` package is installed as a copy in the app's `node_modules`. The SDK uses engine **0.4.15**. The download server must allow and publish both the `wasm32-emscripten` archive and its `.sha256` file. `.sdk/` is a local build cache that setup manages. If it holds another SDK version, delete it and run `npm run setup` again.

Set the API key issued in the Tellus API Console in `API_KEY` in `.env`, select two different languages, and start the session.
The development server reads the key and keeps it; the key is not sent to the browser and cannot be entered or
changed in the browser UI. Restart the development server after changing environment variables.

The UI shows the **Audio SDK** status line (in use / not in use) from the configured audio processing mode, independently of capture readiness. Start requires a
successfully initialized audio-sdk capture; missing or failed SDK initialization is a session error before
a Conversation is created. Set `VITE_TELLUS_AUDIO_SDK_ENABLED=false` in `.env` to see that error; SDK-disabled
sessions always fail to start.

Client VAD is on by default. The SDK runs VAD on the microphone (`vadEnabled: true`, loading `models/vad.temc`), the
interpretation settings save `client_vad: true`, and each SDK gate change is sent as an `audio.status` with
`vad.event` (`speech_gate_opened` / `speech_gate_closed`) before that chunk's audio. An open gate is closed with
`speech_gate_closed` before Pause and Stop. Client VAD avoids a speech-service behavior where a stream that starts
with exact-zero samples can attach the next sentence's first word to the previous final. Turn the
**Voice Activity Detection** toggle off before Start to send every frame and leave the speech boundaries to the speech recognizer's own endpointing; the toggle
is locked while a session is active.

## Engine and Environment

- HTTP default: `https://public.speech.tellus.ai.kr`
- WebSocket default: `wss://public.speech.tellus.ai.kr`
- Transport: Rust Opus, 16 kHz, mono, 20 ms
- `VITE_TELLUS_AUDIO_ASSET_BASE`: the base URL of the engine, ORT, and encrypted model assets. The default is `tellus-audio/`, relative to the document URL.
- `VITE_TELLUS_DENOISE=true`: turns on DeepFilterNet3 denoise. The default is `false`. When it is on, it runs in `denoiseMode: 'close_talk'`: only sound close to the microphone passes, far sound becomes silence, and the delay grows by about 330 ms. The values are the engine defaults, written out in `DENOISE_SETTINGS` in `src/audio/BrowserMicrophone.ts` (`closeTalkThresholdDb` 30, `denoiseAttenuationLimitDb` 12, `closeTalkHoldMs` 250, `closeTalkKeepGapDb` 4, `closeTalkLevelMarginDb` 2, `closeTalkLevelMinDbfs` -20). Lower the threshold or switch to `'general'` if a speaker farther away is cut.

The Start button prepares the AudioContext, then verifies the engine permit from `/v1/audio` and applies the HPKE model key. The Rust engine decrypts and loads the encrypted models, and the microphone starts once the approval completes. Neither the API key nor the model content key is included in the SDK assets.

The AudioWorklet passes the input frames that the browser provides to a Worker. Rust handles LPF, resampling, AEC, DeepFilterNet3, DSP, the limiter, Silero, and Opus. Echo cancellation, noise suppression, and auto gain control of the browser microphone are turned off. ORT Web `1.24.1` runs as single-thread WASM in the Worker. Neither `SharedArrayBuffer` nor cross-origin isolation headers are needed.

The Silero defaults are a positive/negative threshold of `0.5` / `0.35`, `550 ms` of silence, and `500 ms` of pre-speech. Only the gate transitions that the SDK returns are shown in the UI and sent in `audio.status`, ahead of the audio they apply to. Audio keeps being sent while the gate is closed. `validSampleCount` in the SDK output is the number of real samples in the last, padded frame.

The microphone works on HTTPS or localhost. The deployment origin must be allowed by the Realtime Speech server. When the tab is hidden, the approval is revoked; when it is visible again, the example gets a new permit and resumes the microphone. The SDK can initialize before the click, and the AudioContext resumes when capture starts.

`API_KEY` is not in the browser bundle. Only the processes of the development server (`npm run dev`) and the preview server (`npm run preview`) read it. The bundle records only whether a key is set (`VITE_API_KEY_CONFIGURED`).

## API key and access tokens

Anything a browser holds can be read by whoever opens the page, so the browser never gets the API key. The
key stays in the Vite development and preview server, and the browser gets an access token that opens one
Conversation for 15 minutes:

```text
Browser                              Example server (Vite)                 Tellus
POST /__tellus/api/v1/conversations ------> + Authorization: Bearer <API key> ---> POST /v1/conversations
POST /__tellus/api/v1/conversations/{id}/settings ------------------------------> POST /v1/conversations/{id}/settings
POST /__tellus/api/v1/access-tokens --------------------------------------------> POST /v1/access-tokens
        <------------------------------------- { access_token, expires_at_ms }
WS /v1/conversations/{id}/results?token=<access token> ------------------------------------------> Tellus
WS /v1/audio?conversation_id={id}&audio_format=opus&token=<access token> -------------------------> Tellus
POST /__tellus/api/v1/conversations/{id}/end -----------------------------------> POST /v1/conversations/{id}/end
```

- `scripts/conversation-api-middleware.cjs` is the server side. It forwards exactly these four calls to
  `VITE_REALTIME_SPEECH_HTTP_URL` and adds the API key; any other path under `/__tellus/api` is `404`. It
  returns the status and the body of Tellus unchanged, and answers `502` when Tellus could not be reached and
  `504` when it did not answer within 15 seconds.
- The browser sends no credential on these calls. The middleware accepts them only from this page: the
  `Origin` has to be its own, and the request has to carry the `X-Tellus-Example-Api: 1` header. The page must be
  opened by `localhost` or an IP address: an Origin with another name is refused, so that a site cannot point its
  name at this computer (DNS rebinding). The recording download route applies the same rule.
- The WebSockets go from the browser straight to Tellus. A browser cannot set headers on a WebSocket, and the
  server refuses an API key in a URL, so both open with the access token in `token=`.
- A token opens only this Conversation. `src/api/accessTokens.ts` keeps the current one and asks for the next
  when it is asked for a token that has less than a minute left: for a reconnect, and for each engine
  approval (`audio.authenticate`, `engine.renew`) that the audio SDK sends on `/v1/audio`. An open WebSocket
  is not closed when its token expires.

The middleware accepts calls from this computer only (loopback). With `vite --host` or `vite preview --host`,
other machines can open the page but get `403` from these routes until their IP addresses are listed,
comma-separated, in `TELLUS_EXAMPLE_API_CLIENTS` in `.env`. The development server logs each refused address
once. The check comes before anything else, so a refused caller does not learn which routes exist.

**This middleware is the part to replace with your own backend.** It runs only in `npm run dev` and
`npm run preview`; the static files in `dist/` contain no key and cannot start a session without a server that
provides the same four routes. The address check is a development safeguard: the middleware does not know who
its caller is. A real backend checks its own login session first, and then makes these calls for that user.

Related official documentation: [AudioWorklet input frames](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorkletProcessor/process), [ORT WASM environment settings](https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html), [Emscripten Asyncify](https://emscripten.org/docs/porting/asyncify.html).

The **Noise Reduction (Denoise)** switch turns SDK denoise (DeepFilterNet3) on and off before Start and while recording or paused. It is off by default; `VITE_TELLUS_DENOISE=true` turns it on at start. After `setDenoiseEnabled()` applies a change, **Audio SDK denoise** shows the value read back with `getStatus()`. Before Start it shows the selection separately, and the selection is kept for the next session after Stop. A failure to apply is shown as an error and does not end the translation.

## Error Handling and Reconnects

The session follows
[Close codes and recommended client behavior](../README.md#close-codes-and-recommended-client-behavior),
[Reconnecting after a disconnect](../README.md#reconnecting-after-a-disconnect), and
[Ending a Conversation](../README.md#ending-a-conversation) in the root README.

| Situation | What the example does |
| --- | --- |
| `system.error` on either socket | Keeps it as that socket's last error. Nothing is shown until the socket closes. |
| `conversation.ended`, close `1000`, or `1008` with `conversation_ended` or `conversation_not_found` | Shows the Conversation as `ended` and stops. No reconnect and no `POST /end`. |
| `1008` with `audio_connection_replaced` or `results_connection_replaced` | Stops with an error and leaves the Conversation open for the other device or tab. |
| Any other `1008`, including `auth_failed` | Stops with the server message and calls `POST /end`. |
| `4401` | The server no longer accepts the API key. Stops with an error; reconnecting with the same key cannot succeed. |
| `1012` | Reopens the socket after a random 0.5–2 seconds, then backs off. |
| Any other close code, including `1006`, `1011`, and `1013` | Reopens the socket after 1, 2, 5, 10, then every 30 seconds, or after `retry_after_ms` when that is longer. A socket that closes while a reconnect is already waiting is reopened by that reconnect. |
| A socket closes, or is not usable within 10 seconds, while starting (until both sockets are open and the microphone has started, that is, before the status is `recording`) | The start fails. Nothing is reconnected. |
| Only the Result WebSocket closed | Recording and `/v1/audio` continue. Only Result is reopened. |
| `/v1/audio` closed | Pauses the microphone and shows `reconnecting`. On the new socket a fresh native permit is required before capture resumes, and the wire sample cursor restarts at 0. The example sends an `audio.status` when authorization completes, which the server may ignore because no audio has arrived yet; with client VAD the gate starts closed on the new socket and the next speech sends `speech_gate_opened` again. A session that was paused stays paused. |
| Both sockets closed | Opens Result first and `/v1/audio` once Result is open. Neither socket sends a ready message. |
| The access token is about to expire when a reconnect starts | Issues a new one first. `404` or `410` from that request shows the Conversation as `ended`; `503` or no response moves to the next backoff step; any other status stops with the server message. |
| A reconnect attempt is not usable within 10 seconds, or closes again | Moves to the next backoff step. The steps start over after both sockets stayed open for 30 seconds. |
| Browser `online` event | A reconnect that is waiting runs at once. `offline` is ignored. |
| Result reconnected | Connects with `after_order_seq` set to the last row that has its final transcript and translation. The server sends the finals stored after it again, so finals missed while the socket was closed arrive; previews from that time are lost. |
| Stop | Sends `speech_gate_closed` (if the gate is open) and `idle`, waits up to 2 seconds for the last finals, closes `/v1/audio`, calls `POST /end`, and keeps Result open until `conversation.ended` or for 5 more seconds. |
| REST `503` | Retries after 1, 2, and 5 seconds. A request that gets no response, which includes the 15-second request timeout and a `502` or `504` from the example server, is retried only for `POST /end` and `POST /v1/access-tokens`. `POST /end` treats `410` and `404` as ended. When every retry fails, the example gives up; if the request was `POST /end`, the Conversation stays open until its state expires 24 hours after creation. |

A reconnect shows only in the status (`reconnecting` while `/v1/audio` is down) and in the connection state of
each socket. The close code and reason are not shown. `error` holds the message that stopped the session; a
malformed message on the Result WebSocket also sets it, and the session continues.

Source files:

- `src/realtime/closePolicy.ts`: what each close means, and the backoff steps.
- `src/realtime/RealtimeTranslationSession.ts`: sockets, reconnects, and the Stop sequence.
- `src/realtime/resultParser.ts`: the result item arrays and `system.error`.
- `src/realtime/transcriptReducer.ts`: `awaitsFinal` tells which rows Stop still waits for, and
  `lastCompleteOrderSeq` gives the `after_order_seq` of a reconnect.
- `src/api/conversationApi.ts` and `src/api/httpClient.ts`: the `/v1` routes, `POST /end` statuses, and `503`
  retries.
- `src/api/accessTokens.ts`: the access token of the Conversation.
- `scripts/conversation-api-middleware.cjs`: the server routes that hold the API key. `npm run test:api-server`
  checks them.

Not implemented:

- Reconnecting when no result arrives for 20 seconds while the speaker is talking.
- Watching `bufferedAmount` on `/v1/audio`.
- Reconnecting `/v1/audio` after 10 minutes without audio.
- Reading `GET /v1/conversations/{id}/results` for a final that is still missing right after a reconnect.
  [Reconnecting after a disconnect](../README.md#reconnecting-after-a-disconnect) describes when that happens.
- Three languages, `"auto"`, translated speech (`tts.completed`), and the company dictionary. The example
  ignores the messages of those features.
- Calling `POST /end` when the tab is closed. It is called on Stop, when the component unmounts, and when the
  session stops with an error, unless the close was `audio_connection_replaced` or the server had already
  reported the Conversation as ended.

## Customizing the Design

Replace `src/components/` and `src/styles.css` to apply your own design. API, WebSocket, and audio processing
are encapsulated behind `useRealtimeTranslation()`.

The SDK is wired in `src/audio/BrowserMicrophone.ts`, and the asset URLs are in `src/config/browserEngineAssets.ts`. The VAD UI is in `src/components/VADControl.tsx` and `src/audio/vad/VADTypes.ts`. The audio processing and model inference code lives in the SDK and the shared Rust engine.

## Verification

```bash
npm run verify:pre-commit
```

## Real Browser Engine Test

`test:engine-browser` needs an engine built with the public CI test signing key and models packaged with its test CEK. It does not use the release engine or production keys.

```bash
TELLUS_ENGINE_TEST_LICENSE=1 \
TELLUS_TEST_MODEL_KEY_FILE=/absolute/path/to/test-content-key.txt \
npm run test:engine-browser
```

To use a Chromium that is already installed, set `TELLUS_CHROMIUM_PATH` to its executable path. The test does not download a browser. Temporary builds and results are written under `TMPDIR`.

The test runs the real production web bundle, AudioWorklet, ORT, Rust WASM, the encrypted FE and Silero models, and Opus. The localhost server provides only the test permit, the HPKE key, REST, and translation results. It verifies that input is blocked before approval, that the OS DSP of the microphone is turned off, pause/resume/reset, playback and its cancellation, VAD transitions, and that output is blocked after a reconnect or a denied approval. The translated sentences from the test server are not results checked against an external translation service.

## Server Contract Smoke Test

This script checks the `/v1` server contract with PCM16, without going through the SDK. Use `test:engine-browser` to test the real engine.

The test runs in Node.js, in the place of the example server and the browser together. It uses `API_KEY`
from `.env` only as a Bearer token and never prints it. It creates a Conversation, saves its settings, issues
an access token, checks that the server accepts both WebSocket connections with that token and the PCM16 audio, and then
terminates the Conversation in `finally`.

```bash
npm run test:live
```

## Downloading Captured Audio

Press **Start → Stop → Download Audio** to save the audio that the SDK captured as a `tellus-recording-<timestamp>.ogg` file. The file puts the existing Opus transport frames of the SDK in an Ogg container, so the audio transport settings for translation stay the same. It is saved in **`~/download` on the Mac that runs the Vite development or preview server** (for example `/Users/<user>/download`). The server creates the lowercase `download` folder, saves the file there, and shows the real path when it is done. It does not overwrite existing files. Like the API calls, a save is accepted only from this Mac (loopback) and from the addresses in `TELLUS_EXAMPLE_API_CLIENTS`.

The `/__tellus/recordings/` middleware of the local Vite server saves the file. Run the local server with `npm run dev` or `npm run preview`; static web hosting alone cannot save a file on the Mac. If the server cannot be reached or the save fails, the example shows an error and does not fall back to the default download folder of the browser.

Audio captured before and after Pause/Resume and reconnects goes into one file. Time that was not captured, while paused or disconnected, is not in the file. If the session ends with an error, the audio already captured can still be downloaded. The audio is kept in memory and cleared on the next Start or when the page closes. To keep it, download it before you start a new session.
