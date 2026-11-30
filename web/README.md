# Web Realtime Translation Example

Vite/React 예제입니다. `@tellus-ai/audio-sdk-web` 0.3.15의 Rust WASM 엔진으로 마이크 오디오를 처리하고 Tellus Realtime Speech 서버로 전송합니다.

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

`npm run setup` 전에 `.env`의 `TELLUS_AUDIO_ENGINE_TOKEN`에 Tellus에서 발급한 설치 토큰을 설정합니다. 설치 토큰은 실행 시 사용하는 `API_KEY`(Tellus API 콘솔에서 발급한 API 키)와 별개입니다. setup은 토큰을 먼저 검사하고 공개 SDK 0.3.15의 고정 커밋을 `.sdk/`에 준비·빌드한 뒤 `npm ci`, SDK 설치기, `prepare:engine`을 순서대로 실행합니다. Node.js 24와 Git이 필요하며 별도 SDK 폴더를 준비할 필요가 없습니다. npm lifecycle 스크립트를 비활성화한 경우에도 SDK 설치기를 직접 실행하여 엔진과 모델 설치를 확인합니다. 다운로드 서버는 `TELLUS_AUDIO_DOWNLOAD_BASE_URL`로 지정합니다. 설치 토큰에 `VITE_` 접두사를 붙이지 않습니다.

SDK의 `vendor/web`에 엔진 `.mjs`·`.wasm`과 암호화 모델이 준비되어 있어야 합니다. `prepare:engine`은 SDK의 자산 복사 도구로 `public/tellus-audio/`를 생성하며 `dev`와 `build` 전에 자동 실행됩니다. 엔진 또는 SDK를 변경했으면 먼저 SDK를 다시 빌드합니다. 배포 서버의 모델 키 등록은 복사한 모델 manifest의 `keyId`와 일치해야 합니다.

`.npmrc`의 `install-links=true`로 `.sdk/platforms/web` 패키지를 앱의 `node_modules`에 복사 설치합니다. SDK가 사용하는 엔진은 **0.4.15**입니다. 다운로드 서버는 `wasm32-emscripten` archive와 `.sha256` 파일을 모두 허용하고 게시해야 합니다. `.sdk/`는 setup이 관리하는 로컬 빌드 캐시이며 다른 SDK 버전이 들어 있으면 삭제 후 `npm run setup`을 다시 실행합니다.

Set the API key issued in the Tellus API Console in `API_KEY` in `.env`, select two different languages, and start the session.
The development server reads the key and keeps it; the key is not sent to the browser and cannot be entered or
changed in the browser UI. Restart the development server after changing environment variables.

The UI shows **Audio SDK: 사용 중 / 사용하지 않음** from the configured audio processing mode, independently of capture readiness. Start requires a
successfully initialized audio-sdk capture; missing or failed SDK initialization is a session error before
a Conversation is created. Set `VITE_TELLUS_AUDIO_SDK_ENABLED=false` in `.env` to see that error; SDK-disabled
sessions always fail to start.

Client VAD is on by default. The SDK runs VAD on the microphone (`vadEnabled: true`, loading `models/vad.temc`), the
interpretation settings save `client_vad: true`, and each SDK gate change is sent as an `audio.status` with
`vad.event` (`speech_gate_opened` / `speech_gate_closed`) before that chunk's audio. An open gate is closed with
`speech_gate_closed` before Pause and Stop. Client VAD avoids a speech-service behavior where a stream that starts
with exact-zero samples can attach the next sentence's first word to the previous final. Turn the
**Voice Activity Detection** toggle off before Start to send every frame and let the server detect speech; the toggle
is locked while a session is active.

## 엔진과 환경

- HTTP 기본값: `https://public.speech.tellus.ai.kr`
- WebSocket 기본값: `wss://public.speech.tellus.ai.kr`
- 전송: Rust Opus, 16 kHz, mono, 20 ms
- `VITE_TELLUS_AUDIO_ASSET_BASE`: 엔진·ORT·암호화 모델 자산의 기준 URL. 기본값은 문서 URL 기준 `tellus-audio/`입니다.
- `VITE_TELLUS_DENOISE=true`: DeepFilterNet3 denoise를 활성화합니다. 기본값은 `false`입니다. 켜면 `denoiseMode: 'close_talk'`로 동작합니다. 마이크 가까이에서 말한 소리만 통과시키고 먼 소리는 무음으로 만들며, 지연이 약 330 ms 늘어납니다. 세부 값은 엔진 기본값을 `src/audio/BrowserMicrophone.ts`의 `DENOISE_SETTINGS`에 그대로 적어 두었습니다(`closeTalkThresholdDb` 30, `denoiseAttenuationLimitDb` 12, `closeTalkHoldMs` 250, `closeTalkKeepGapDb` 4, `closeTalkLevelMarginDb` 2, `closeTalkLevelMinDbfs` -20). 떨어져 있는 상대 화자의 말이 빠지면 임계값을 낮추거나 `'general'`로 바꿉니다.

Start 버튼에서 AudioContext를 준비한 뒤 `/v1/audio`의 엔진 permit을 검증하고 HPKE 모델 키를 적용합니다. 암호화 모델 복호화와 모델 로드는 Rust 엔진에서 수행하며 승인 완료 뒤 마이크를 시작합니다. API 키나 모델 콘텐츠 키를 SDK 자산에 포함하지 않습니다.

AudioWorklet은 브라우저가 제공한 입력 프레임을 Worker로 전달합니다. Rust가 LPF·resample·AEC·DeepFilterNet3·DSP·limiter·Silero·Opus를 처리합니다. 브라우저 마이크의 echo cancellation, noise suppression, auto gain control은 비활성화합니다. ORT Web `1.24.1`은 Worker에서 single-thread WASM으로 실행합니다. `SharedArrayBuffer`와 교차 출처 격리 헤더는 필요하지 않습니다.

Silero 기본 positive/negative threshold는 `0.5` / `0.35`, silence는 `550 ms`, pre-speech는 `500 ms`입니다. SDK가 반환한 gate 전이만 UI와 `audio.status`에 반영하며 해당 오디오보다 먼저 전송합니다. gate가 닫혀도 오디오 전송을 유지합니다. SDK 출력의 `validSampleCount`는 마지막 패딩 프레임의 실제 샘플 수를 나타냅니다.

마이크는 HTTPS 또는 localhost에서 사용할 수 있습니다. 배포 origin은 Realtime Speech 서버에서 허용되어야 합니다. 탭이 숨겨지면 승인을 취소하고, 다시 보일 때 새 permit을 얻어 마이크를 재개합니다. SDK 초기화는 클릭 전에 가능하며 AudioContext는 캡처를 시작할 때 재개합니다.

`API_KEY`는 브라우저 번들에 들어가지 않습니다. 개발 서버(`npm run dev`)와 preview 서버(`npm run preview`)의 프로세스만 읽습니다. 번들에는 키가 설정되어 있는지 여부(`VITE_API_KEY_CONFIGURED`)만 들어갑니다.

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

관련 공식 문서: [AudioWorklet 입력 프레임](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorkletProcessor/process), [ORT WASM 환경 설정](https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html), [Emscripten Asyncify](https://emscripten.org/docs/porting/asyncify.html).

**Noise Reduction (Denoise)** 스위치로 Start 전과 녹음·일시정지 중에 SDK denoise(DeepFilterNet3)를 켜고 끌 수 있습니다. 기본값은 꺼짐이며 `VITE_TELLUS_DENOISE=true`로 초기값을 켤 수 있습니다. `setDenoiseEnabled()` 적용 후 `getStatus()`로 확인한 값을 **Audio SDK denoise**에 표시합니다. 시작 전에는 선택값을 별도로 표시하며, Stop 후 다음 세션에도 선택값을 유지합니다. 적용 실패는 번역을 종료하지 않고 오류로 표시합니다.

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

SDK 연결점은 `src/audio/BrowserMicrophone.ts`, 자산 URL은 `src/config/browserEngineAssets.ts`입니다. VAD UI는 `src/components/VADControl.tsx`와 `src/audio/vad/VADTypes.ts`에 있습니다. 오디오 처리와 모델 추론 코드는 SDK와 공통 Rust 엔진에 있습니다.

## Verification

```bash
npm run verify:pre-commit
```

## 실제 브라우저 엔진 검증

`test:engine-browser`는 공개 CI 테스트 서명 키로 빌드한 엔진과 그 테스트용 CEK로 패키징한 모델이 필요합니다. 릴리스 엔진이나 운영 키를 사용하지 않습니다.

```bash
TELLUS_ENGINE_TEST_LICENSE=1 \
TELLUS_TEST_MODEL_KEY_FILE=/absolute/path/to/test-content-key.txt \
npm run test:engine-browser
```

이미 설치된 Chromium을 사용할 때는 `TELLUS_CHROMIUM_PATH`를 실행 파일 경로로 지정합니다. 테스트는 브라우저를 다운로드하지 않습니다. 임시 빌드와 결과는 `TMPDIR` 아래에 생성합니다.

이 테스트는 실제 production 웹 번들, AudioWorklet, ORT, Rust WASM, 암호화 FE/Silero, Opus를 실행합니다. localhost 서버는 테스트 permit·HPKE 키·REST·번역 결과만 제공합니다. 승인 전 입력 차단, 마이크 OS DSP 비활성화, pause/resume/reset, 재생과 취소, VAD 전이, 재연결·승인 거절 후 출력 차단을 검증합니다. 테스트 서버의 번역 문장은 외부 번역 서비스 검증 결과가 아닙니다.

## 서버 계약 Smoke Test

이 스크립트는 SDK를 경유하지 않는 `/v1` 서버 PCM16 계약 검사입니다. 실제 엔진 검증에는 `test:engine-browser`를 사용합니다.

The test runs in Node.js, in the place of the example server and the browser together. It uses `API_KEY`
from `.env` only as a Bearer token and never prints it. It creates a Conversation, saves its settings, issues
an access token, checks that the server accepts both WebSocket connections with that token and the PCM16 audio, and then
terminates the Conversation in `finally`.

```bash
npm run test:live
```

## 로컬 캡처 음성 다운로드

**Start → Stop → Download Audio** 순서로 SDK가 캡처한 음성을 `tellus-recording-<timestamp>.ogg` 파일로 저장합니다. SDK의 기존 Opus 전송 프레임을 Ogg 컨테이너에 저장하므로 번역용 오디오 전송 설정은 그대로 유지합니다. 저장 위치는 **Vite 개발·preview 서버를 실행하는 Mac의 `~/download`**이며, 현재 Mac에서는 `/Users/lucas/download`입니다. 서버가 소문자 `download` 폴더를 생성해 저장하고 완료 후 실제 경로를 표시합니다. 기존 파일을 덮어쓰지 않습니다. 저장도 API 호출처럼 이 Mac(loopback)과 `TELLUS_EXAMPLE_API_CLIENTS`의 주소에서만 받습니다.

파일 저장은 로컬 Vite 서버의 `/__tellus/recordings/` middleware가 처리합니다. `npm run dev` 또는 `npm run preview`로 로컬 서버를 실행해야 하며, 정적 웹 호스팅만으로는 Mac에 파일을 저장할 수 없습니다. 서버 연결 또는 저장에 실패하면 오류를 표시하며 브라우저의 기본 다운로드 폴더로 우회하지 않습니다.

Pause/Resume과 재연결 전후에 캡처된 음성은 한 파일에 포함됩니다. 캡처하지 않은 일시정지·연결 중단 시간은 파일에 포함되지 않습니다. 세션 오류로 종료해도 이미 캡처된 음성은 다운로드할 수 있습니다. 음성은 메모리에 보관하며 다음 Start 또는 페이지 종료 시 지워집니다. 보관하려면 새 세션을 시작하기 전에 다운로드하세요.
