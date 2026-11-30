# Desktop Realtime Translation Example

A standalone Electron app that connects directly to the Tellus public speech server. Microphone
capture, Silero VAD, and Opus encoding run in the native Tellus audio engine
([`@tellus-ai/audio-sdk-desktop`](https://github.com/tellus-ai/tellus-audio-sdk)) inside the Electron main process.
The React screen started as a copy of the [web example](../web/README.md); nothing is imported from `web/`.

See the root [`README.md`](../README.md#api-contract) for the `/v1` REST and WebSocket
contracts used by this example.

## Run

Use Node.js 24 and Git. Install with the setup command before running the app:

```bash
cp .env.example .env   # set TELLUS_AUDIO_ENGINE_TOKEN (installation) and API_KEY (API key from the Tellus API Console)
npm run setup
npm run dev
```

You can also use the development script, which checks `.env` first.

```bash
./dev.sh
```

`npm run setup` downloads the public SDK **0.3.15** source into this example's `.sdk/` directory, verifies the commit pinned in `scripts/audio-sdk-release.json`, and builds its JavaScript packages. It then installs `.sdk/platforms/desktop`, with its version recorded in `package-lock.json`. No sibling SDK checkout, engine source, Rust build, or GitHub credentials are required. The SDK installer uses the existing customer installation token to request
file-specific download tokens for native engine **0.4.15** and its checksum from
`TELLUS_AUDIO_DOWNLOAD_BASE_URL` (public speech server by default), then
downloads the engine files from `https://download.tellus.ai.kr` and verifies SHA-256. Login and download
tokens are kept out of package URLs, the lockfile, and logs. A CDN `401` gets one fresh grant and one retry.

The token API must be deployed on the selected Realtime Speech server. Its environment prefix must
contain the native engine archive for your platform and its `.sha256` file.
The prefix follows the installation token environment, for example `stg/audio/engine/v0.4.15/` or `prod/audio/engine/v0.4.15/`. A missing API returns
`404`; a missing artifact or invalid installation token must be resolved before setup can finish.

`TELLUS_AUDIO_ENGINE_TOKEN` is the existing Tellus-issued customer installation token. Installation
does not use `API_KEY` or require an app login. `API_KEY` is the API key issued in the Tellus API Console. At runtime only the
`npm run dev` server reads it (see [API key and access tokens](#api-key-and-access-tokens)); the app itself uses an access
token for the WebSocket handshakes and the engine execution approval. Installation and execution token renewal are separate.
Setup loads `.env` and passes both the engine token and download base URL to npm and its child
processes. The download server must match the installation token's environment; set
`TELLUS_AUDIO_DOWNLOAD_BASE_URL` separately when the runtime server uses a different environment. Setup runs `npm ci`
against the committed lockfile. A direct `npm install` or `npm ci` requires exporting both
`TELLUS_AUDIO_ENGINE_TOKEN` and `TELLUS_AUDIO_DOWNLOAD_BASE_URL` in the shell first.

`npm run dev` starts the Vite dev server and opens it inside Electron. Renderer changes hot-reload;
restart `npm run dev` after changing `electron/` or `.env`. The dev server is also the example API server
that holds `API_KEY`. `npm start` runs the last `npm run build` output without the dev server, the same way a
packaged app does: it reads the settings that the build copied to `dist/runtime.env`, and it needs
`TELLUS_EXAMPLE_API_URL`, a server that provides the same four routes. Run `npm run build` again after
changing `.env`.

On macOS the app asks for microphone access the first time you press **Start**.

## Package

```bash
npm run pack   # unsigned app in release/<platform>/ for local testing
npm run dist   # installers for the current platform
```

`npm run dist` signs with a code signing identity from your keychain when one is available. Notarization is
not configured. The engine's native addon, ONNX Runtime library, and models are unpacked from `app.asar`
(`asarUnpack`) because native code cannot read files inside the archive.

The build writes `dist/runtime.env` with only `REALTIME_SPEECH_WS_URL`, `TELLUS_EXAMPLE_API_URL`, and
`TELLUS_AUDIO_SDK_ENABLED`, and the packaged app reads that file. `API_KEY` and `TELLUS_AUDIO_ENGINE_TOKEN` are never
bundled, so there is no key to extract from the app. Set `TELLUS_EXAMPLE_API_URL` in `.env` before the build to the
server that holds the key; without it, the packaged app shows that no example API server is configured and
cannot start a session.

## Architecture

The main process owns the whole session; the renderer only draws it.

| Process | Responsibility |
| --- | --- |
| Main | Audio engine capture, REST calls to the example API server, the Result and Audio WebSockets (`ws`) with the access token, reconnects, transcript state |
| Renderer | Language and VAD selection, Audio SDK status, Start/Pause/Resume/Stop, rendering the session snapshot pushed over IPC |

- **Audio SDK.** `AudioEngine.init()` runs at app start and preloads the Silero VAD model. Each session requires
  SDK capture with 16 kHz, 20 ms Opus frames at 64 kbps. The UI shows the **Audio SDK** status line (in use /
  not in use) from the configured audio processing mode, independently of capture readiness. Missing or failed SDK initialization is a session error before a
  Conversation is created. Denoise defaults to off, matching the Tellus desktop app default. When it is
  on, it runs in `denoiseMode: 'close_talk'`: only sound close to the microphone passes, far sound becomes
  silence, and the delay grows by about 330 ms. The values are the engine defaults, written out in
  `DENOISE_SETTINGS` in `electron/audio/audioEngine.ts` (`closeTalkThresholdDb` 30,
  `denoiseAttenuationLimitDb` 12, `closeTalkHoldMs` 250, `closeTalkKeepGapDb` 4, `closeTalkLevelMarginDb` 2,
  `closeTalkLevelMinDbfs` -20). Lower the threshold or switch to `'general'` if a speaker farther away is cut.
- **Denoise control.** Change **Noise Reduction (Denoise)** before Start, while recording, or while
  paused. The selection is passed to `AudioEngine.init()` and retained between sessions.
  Since the desktop SDK configures denoise when creating capture, a live change replaces capture
  and reopens only Audio to authorize the new native instance. The Conversation, Result connection,
  transcript, and paused state are preserved; audio briefly pauses during the change. If capture
  reconfiguration fails, the previous setting is restored, and the UI displays the error.
  **Audio SDK denoise** shows the native capture's `denoiseActive` value; before Start it shows the
  selected value separately.
- **Execution authorization.** Before capture starts, `attachEngineAuthorization()` sends
  `audio.authenticate` on the Audio WebSocket and waits for the native engine to accept the signed
  permit. It sends `engine.renew` at most eight minutes apart, including while paused. Closing the
  Audio WebSocket invalidates permission and stops capture; its reconnect obtains a new permit before
  capture starts again. A reconnect of only the Result WebSocket leaves the permit and capture alone.
  Terminal authorization denial stops the session. See
  [Native engine authorization on `/v1/audio`](#native-engine-authorization-on-v1audio).
- **No API key in the app.** The main process, the renderer, and the packaged app never have `API_KEY`.
  The example API server holds it and gets an access token for each Conversation; see
  [API key and access tokens](#api-key-and-access-tokens). While a socket is open the server rechecks the
  key behind its token and closes the socket with `4401` once the key is revoked, expired, or changes scope.
- **Client VAD.** On by default: the **Voice Activity Detection** toggle starts checked, and the session
  uses the SDK's Silero gate (`vadEnabled: true`, `setVadEnabled(true)`) and saves `client_vad: true` in
  the interpretation settings. Uncheck it before Start to use server VAD (`client_vad: false`, gate off);
  the toggle is locked while a session is active. Client VAD is the default because a stream that starts
  with exact-zero PCM can make the speech service attach the first word of the next sentence to the
  previous final. The engine marks gate transitions on audio chunks (`gateEvent`). The session sends the
  matching `audio.status` (`vad: { enabled: true, event }`) before the frame it applies to, with
  `boundary_sample` counted from the start of the current Audio WebSocket; chunks without audio data are
  not sent. A boundary that is open when the session pauses or stops is closed first, and speech that is
  still in progress after a resume or reconnect re-opens it (the gate starts closed on each new socket).
- **No Origin header.** WebSockets and REST requests come from the main process, like other native
  clients, so the renderer origin (`tellus-translate://app`) never reaches the server and does not need to
  be on its allowlist. The WebSockets are opened with the `ws` package, which sends no Origin header
  unless one is set; see [WebSockets in the main process](#websockets-in-the-main-process).
- **Session survives renderer reloads.** Reloading the window reattaches to the running session. Quitting
  the app stops the session and ends the conversation first. It does not wait for the last results, and
  it waits at most 3 seconds for `POST /end`, also for one that a failed session is still sending.

## API key and access tokens

Whatever an app holds can be read by whoever has the app, so this app does not hold the API key. The key
stays in the Vite dev server that `npm run dev` starts, and the app gets an access token that opens one
Conversation for 15 minutes:

```text
Main process                         Example API server (npm run dev)      Tellus
POST /__tellus/api/v1/conversations ------> + Authorization: Bearer <API key> ---> POST /v1/conversations
POST /__tellus/api/v1/conversations/{id}/settings ------------------------------> POST /v1/conversations/{id}/settings
POST /__tellus/api/v1/access-tokens --------------------------------------------> POST /v1/access-tokens
        <------------------------------------- { access_token, expires_at_ms }
WS /v1/conversations/{id}/results  (Authorization: Bearer <access token>) -----------------------> Tellus
WS /v1/audio?conversation_id={id}&audio_format=opus  (Authorization: Bearer <access token>) -----> Tellus
POST /__tellus/api/v1/conversations/{id}/end -----------------------------------> POST /v1/conversations/{id}/end
```

- `scripts/conversation-api-middleware.cjs` is the server side, registered in `vite.config.mts`. It reads
  `API_KEY` and `REALTIME_SPEECH_HTTP_URL` from `.env` itself and forwards exactly these four calls to
  Tellus with the key; any other path under `/__tellus/api` is `404`. It returns the status and the body of
  Tellus unchanged, and answers `502` when Tellus could not be reached and `504` when it did not answer
  within 15 seconds. The renderer bundle still reads nothing from `.env` (`envDir: false`), and
  `scripts/dev.mjs` removes `API_KEY` from the environment of the Electron process.
- The main process sends these calls without a credential and with the `X-Tellus-Example-Api: 1` header.
  The middleware refuses a request without that header or from another web origin, and a web origin that
  names this computer by anything but `localhost` or an IP address (DNS rebinding).
- The WebSockets go from the main process straight to Tellus. `ws` can send headers, so the access token
  goes in `Authorization`, not in the URL.
- A token opens only this Conversation. `electron/realtime/accessTokens.ts` keeps the current one and asks
  for the next when it is asked for a token that has less than a minute left: for a reconnect, and for each
  engine approval (`audio.authenticate`, `engine.renew`) on `/v1/audio`. An open WebSocket is not closed when
  its token expires.
- `npm start` and a packaged app have no dev server. They send the four calls to `TELLUS_EXAMPLE_API_URL`,
  with the same paths after it (for example `https://backend.example.com/__tellus/api/v1/conversations`).

**This middleware is the part to replace with your own backend.** The dev server listens on `127.0.0.1`
only, and the middleware also refuses any caller that is not this computer (loopback). Beyond that it does not
know who its caller is: any program on this computer can start a Conversation on your key. A real backend checks
its own login session first, and then makes these calls for that user.

## Error Handling and Reconnects

The session follows
[Close codes and recommended client behavior](../README.md#close-codes-and-recommended-client-behavior),
[Reconnecting after a disconnect](../README.md#reconnecting-after-a-disconnect), and
[Ending a Conversation](../README.md#ending-a-conversation) in the root README.

| Situation | What the example does |
| --- | --- |
| `system.error` on either socket | Keeps it as that socket's last error. Nothing is shown until the socket closes. |
| `conversation.ended`, close `1000`, or `1008` with `conversation_ended` or `conversation_not_found` | Shows the Conversation as `ended` and stops. No reconnect and no `POST /end`. |
| `1008` with `audio_connection_replaced` or `results_connection_replaced` | Stops with an error and leaves the Conversation open for the other device or tab. A Conversation has one Result WebSocket and one `/v1/audio` connection per speaker. |
| Any other `1008`, such as `auth_failed` | Stops with the server message and calls `POST /end`. The native authorization reasons that differ are listed [below](#native-engine-authorization-on-v1audio). |
| `4401` | Stops with an error: the server no longer accepts the API key behind the access token, so a reconnect would be refused. `POST /end` is still attempted. |
| The access token is about to expire when a reconnect starts | Issues a new one first. `404` or `410` from that request shows the Conversation as `ended`; `503`, `502`, `504`, or no response moves to the next backoff step; any other status stops with the server message. |
| `1012` | Reopens the socket after a random 0.5–2 seconds, then backs off. |
| Any other close code, including `1006`, `1011`, and `1013` | Reopens the socket after 1, 2, 5, 10, then every 30 seconds, or after `retry_after_ms` when that is longer. A socket that closes while a reconnect is already waiting is reopened by that reconnect. |
| A socket closes, or is not usable in time, while starting (until both sockets are open and the engine is authorized, that is, before the status is `recording`) | The start fails. Nothing is reconnected. Each socket has 10 seconds to open. Neither sends a ready message: Result is usable once it is open, and the engine authorization on `/v1/audio` then has its own 10 seconds. |
| Only the Result WebSocket closed | Capture, the engine authorization, and `/v1/audio` continue. Only Result is reopened. |
| `/v1/audio` closed | Disposes the engine authorization, which stops native capture, and shows `reconnecting`. The new socket is authorized first; then capture starts again and the sample cursor restarts at 0. The example sends an `audio.status` when the socket is authorized, which the server may ignore because no audio has arrived yet; VAD gate events follow with the audio frames. A session that was paused stays paused. |
| Both sockets closed | Opens Result first and `/v1/audio` once Result is open. |
| A reconnect attempt is not usable in time, or closes again | Moves to the next backoff step. The steps start over after both sockets stayed open for 30 seconds. |
| Result reconnected | Opens it with `after_order_seq`, the last `order_seq` up to which every row has its final transcript and translation. The server first sends the finals stored after it and then live results, so finals missed while the socket was closed are filled in. The same final arriving twice replaces the same row. Previews from the gap are not sent again. |
| Stop | Sends `speech_gate_closed` (if the gate is open) and `idle`, waits up to 2 seconds for the last finals, closes `/v1/audio`, calls `POST /end`, and keeps Result open until `conversation.ended` or for 5 more seconds. Quitting the app skips both waits. |
| REST `503` | Retries after 1, 2, and 5 seconds. A request that gets no response, which includes the 15-second request timeout, is retried only for `POST /end`. `POST /end` treats `410` and `404` as ended. When every retry fails, the example gives up; if the request was `POST /end`, the Conversation stays open until its state expires 24 hours after creation. |

A reconnect shows only in the status (`reconnecting` while `/v1/audio` is down) and in the connection state of
each socket. The close code and reason are not shown. `error` holds the message that stopped the session; a
malformed message on the Result WebSocket also sets it, and the session continues.

Source files:

- `electron/realtime/closePolicy.ts`: what each close means, and the backoff steps.
- `electron/realtime/RealtimeTranslationSession.ts`: sockets, the engine authorization, reconnects, and
  the Stop sequence.
- `electron/realtime/nodeWebSocket.ts`: opens the WebSockets with `ws` and the access token header.
- `electron/realtime/accessTokens.ts`: the access token of the Conversation.
- `electron/realtime/resultParser.ts`: `system.error` and the result messages, which carry item arrays
  (`data.utterances[]`, `data.translations[]`).
- `electron/realtime/transcriptReducer.ts`: `awaitsFinal` tells which rows Stop still waits for, and
  `lastCompleteOrderSeq` gives the `after_order_seq` of a Result reconnect.
- `electron/realtimeApi.ts`: the calls to the example API server, `POST /end` statuses, and `503` retries.
- `scripts/conversation-api-middleware.cjs`: the server routes that hold the API key. `npm run test:api-server`
  checks them.

Not implemented:

- Reconnecting when no result arrives for 20 seconds while the speaker is talking.
- Watching `bufferedAmount` on `/v1/audio`.
- Reconnecting `/v1/audio` after 10 minutes without audio.
- Reading `GET /v1/conversations/{id}/results` for a final that is still missing after a reconnect. The
  reconnect itself asks for the stored finals with `after_order_seq`; a final stored at that very moment
  can be missed. [Reconnecting after a disconnect](../README.md#reconnecting-after-a-disconnect) describes how.
- Reconnecting at once when the network comes back. The main process has no browser `online` event, so a
  reconnect that is waiting keeps its backoff delay.

### WebSockets in the main process

The main process opens both WebSockets with the [`ws`](https://github.com/websockets/ws) package instead
of the `WebSocket` built into Node.js and Electron. Before an error close the server sends a compressed
`system.error` and the close frame, and ends the connection at once. The built-in client reports that as
`1006` with no message and no reason (observed with Node.js 22.19 and Electron 44.5.1), so every error
close looked like a network drop and the app kept reconnecting to Conversations that had ended. `ws`
reports the message, the close code, and the reason.

`ws` also sends the `Authorization` header with the access token that both `/v1` WebSockets require. The
`WebSocket` of a browser cannot set request headers.

`ws` is a runtime dependency, so it is packaged with the app. `electron/realtime/nodeWebSocket.ts` adds an
`error` listener to every socket: in `ws` an `error` event without a listener is an uncaught exception,
and the session detaches its handlers before it closes a socket.

### Native engine authorization on `/v1/audio`

`audio.authenticate` and `engine.renew` add these close reasons to `/v1/audio`. They arrive like the others:
in `data.reason` of a `system.error` and as the reason of the close that follows.

| Reason | Code | Meaning | What the example does |
| --- | --- | --- | --- |
| `engine_conversation_inactive` | `1008` | The Conversation has ended or does not exist. | Shows the Conversation as `ended` and stops. No `POST /end`. |
| `engine_connection_superseded` | `1008` | A newer `/v1/audio` connection replaced this socket. | Same as `audio_connection_replaced`: stops with an error and leaves the Conversation open. |
| `engine_authorization_expired` | `1008` | The permit expired without a renewal. | Reopens `/v1/audio` with backoff, because the new socket gets a new permit. This is the only `1008` that is reconnected. |
| `engine_authentication_failed` | `1008` | The access token, or the API key behind it, is invalid or expired. | Stops with the server message and calls `POST /end`. |
| `engine_access_denied`, `engine_authentication_invalid`, `engine_authentication_required`, `engine_request_replayed` | `1008` | No permission, or an invalid request. | Stops with the server message and calls `POST /end`. |
| `engine_authentication_unavailable`, `engine_authorization_unavailable`, `engine_authorization_unconfigured` | `1013` | A temporary failure, or the server is not configured for engine authorization. | Reopens `/v1/audio` with backoff. |

A renewal that fails temporarily does not close the socket. The server answers `engine.denied` with
`retryable: true`, and the authorization module asks again.

`attachEngineAuthorization()` gives the socket up as soon as it receives a `system.error` and reports
`engine_authorization_server_error`, whatever the error was. It reports
`engine_authorization_connection_closed` or `engine_authorization_connection_failed` when it sees the
close or a connection error itself. The session does not treat these three as failures:

- It attaches its own handlers before the authorization module, keeps the `system.error`, and waits for
  the close. The rules above are applied to that close, so a `1013` reopens `/v1/audio` instead of ending the
  session.
- Capture has already stopped by then, because the module invalidated the permit. Pause and Resume do
  nothing until the close has been handled.
- If no close arrives within 10 seconds, the socket is handled like a `1006`.

Two errors of the module close `/v1/audio` and reconnect it like a `1006`, because a new socket is
authorized from the start: `engine_authorization_timeout` (no answer to a request within 10 seconds) and
`engine_authorization_expired` (the module found that the permit ran out before a renewal succeeded).
The second one is the same situation as the server's `1008` `engine_authorization_expired` above, and
either can arrive first. If the API key itself has expired or was revoked, the server refuses the new
socket with `1008` (`auth_failed` at the handshake, or `engine_authentication_failed` for the approval),
which stops the session.

Any other error from the module, such as a final `engine.denied` (`engine_access_denied`) or
`engine_authorization_response_invalid`, stops the session and calls `POST /end`.

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `REALTIME_SPEECH_HTTP_URL` | `https://public.speech.tellus.ai.kr` | Read by the `npm run dev` server only: where it forwards the four calls |
| `REALTIME_SPEECH_WS_URL` | `wss://public.speech.tellus.ai.kr` | `ws:` is allowed only for localhost |
| `API_KEY` | | API key from the Tellus API Console. Read by the `npm run dev` server only; never in the app or the build |
| `TELLUS_EXAMPLE_API_URL` | the `npm run dev` server | Your server with the four routes, for `npm start` and packaged apps. `http:` is allowed only for localhost |
| `TELLUS_AUDIO_DOWNLOAD_BASE_URL` | public speech HTTP URL | Realtime Speech artifact token API for native engine downloads |
| `TELLUS_AUDIO_ENGINE_TOKEN` | | Existing Tellus-issued customer installation token; installation only |

The Electron main process never opens `.env`, which also holds `API_KEY`. Under `npm run dev`,
`scripts/dev.mjs` reads it and passes only `REALTIME_SPEECH_WS_URL`, `TELLUS_EXAMPLE_API_URL`, and
`TELLUS_AUDIO_SDK_ENABLED` to Electron (`scripts/runtime-settings.mjs`), and removes `API_KEY` and the installation
credentials from its environment even when the shell sets them. `npm start` and a packaged app read the same keys
from `dist/runtime.env`. Variables already set in the process environment take precedence. Vite does not load
`.env` for the renderer (`envDir: false`).

## Security Defaults

- `contextIsolation`, `sandbox`, and no `nodeIntegration`. The preload exposes only `window.tellusDesktop`.
- IPC handlers accept calls only from the main frame of the trusted renderer origin and validate every argument.
- The renderer has no permissions (the microphone is captured natively) and its CSP allows no network access.
- Navigation away from the renderer and `window.open` are blocked.

## Layout

| Path | Role |
| --- | --- |
| `electron/main.ts` | App lifecycle, window, and wiring |
| `electron/preload.ts` | `window.tellusDesktop` bridge |
| `electron/audio/audioEngine.ts` | The only module that imports `@tellus-ai/audio-sdk-desktop` |
| `electron/realtime/RealtimeTranslationSession.ts` | Session lifecycle, WebSockets, engine authorization, `audio.status`, reconnects |
| `electron/realtime/closePolicy.ts` | What each WebSocket close means, and the backoff steps |
| `electron/realtime/nodeWebSocket.ts` | Opens the WebSockets with the `ws` package and the access token header |
| `electron/realtime/accessTokens.ts` | The access token of the Conversation, renewed one minute before it expires |
| `electron/realtime/VADAudioStatus.ts` | `audio.status` message builder |
| `electron/realtimeApi.ts` | REST client for the example API server, with `503` retries |
| `electron/realtimeIpc.ts` | IPC handlers and input validation |
| `electron/rendererProtocol.ts` | Serves the packaged renderer from `tellus-translate://app` |
| `electron/security.ts` | Trusted origin, permissions, CSP, navigation lock |
| `electron/shared/` | Types shared by main, preload, and renderer |
| `src/` | Renderer (React UI) |
| `scripts/conversation-api-middleware.cjs` | The example API server routes that hold the API key (`vite.config.mts`) |

## Verification

```bash
npm run typecheck
npm test
npm run test:api-server
npm run build
```

With `install-links=true` in `.npmrc`, SDK 0.3.15 from `.sdk/platforms/desktop` is installed as a copy in the app's `node_modules`. `.sdk/` is a local build cache that setup manages. If it holds another SDK version, delete it and run `npm run setup` again.

With a test binary built to trust the public test signing key, these commands call no remote API.

```bash
TELLUS_ENGINE_TEST_LICENSE=1 npm run test:engine-local
TELLUS_ENGINE_TEST_LICENSE=1 npm run test:engine-local -- --mic
```

The default mode verifies that the real SDK and NAPI SHAs match, that a local permit is approved, that a
no-input configuration is refused before the device is accessed, and that start and resume are refused after
the approval is revoked. `--mic` first preloads Silero with the initializer of the app that `npm run build`
built, then checks real 16 kHz Opus capture, pause/resume/stop, and that no callback fires after shutdown.
CI (`.github/workflows/examples.yml`) does not install the engine, so run these checks locally. CI runs the
type check, unit tests, middleware tests, and build, and checks that the API key is not in `dist/`.
Do not distribute the test-key binary.

After setup, verify real engine authorization against the endpoints in `.env`:

```bash
npm run test:engine-auth
```

This creates and ends its own conversation, verifies native approval and invalid-token rejection,
and never enables microphone or speaker capture. For a dev-only test, change the three HTTP/WS/download
base URLs in your ignored `.env` to `https://public.devspeech.tellus.ai.kr` / `wss://public.devspeech.tellus.ai.kr`
and use a dev console `API_KEY`; the checked-in defaults use the production public speech server.

## Live Development Server Smoke Test

Like the web smoke test, this runs in Node.js in the place of the example API server and the app together.
It uses `API_KEY` from `.env` only as a Bearer token on the REST calls and never prints it. It creates a
Conversation on the `/v1` routes, issues an access token, connects both WebSockets as the app does (the
access token in the `Authorization` header, no Origin header), checks that the server does not refuse
either one, sends PCM16 audio, and ends the Conversation in `finally`. Set `SMOKE_ORIGIN` to check how the server treats a browser origin.

```bash
npm run test:live
```

## Downloading Captured Audio

Press **Start → Stop → Download Audio** to save the audio that the SDK captured as a `tellus-recording-<timestamp>.ogg` file. The Electron main process saves it in the lowercase `download` directory under `app.getPath('home')` (`~/download`), creates the folder if it does not exist, and shows the path when it is done. It does not overwrite existing files. The renderer passes no file path or audio data to the save IPC.

The file puts the existing Opus frames of the SDK in an Ogg container, and keeps the audio captured before and after Pause/Resume, reconnects, and denoise changes. Time that was not captured is left out. You can also download the audio of a session that ended with an error. The recording is cleared from memory on the next Start or when the app quits, so download it before you start a new session.
