# Flutter Realtime Translation Example

An iOS and Android app built with Flutter 3.50 (Dart 3.14) or later. The Flutter plugin `tellus_audio_sdk` handles OS capture, denoise, and Opus encoding. The app only forwards the encoded payloads to `/v1/audio`. Every server call uses the `/v1` routes.

```sh
cp .env.example .env
# Set both TELLUS_AUDIO_ENGINE_TOKEN and API_KEY in .env.
npm run setup
npm start
# To choose a device: npm start -- -d <device>
```

`npm start` (`scripts/run.mjs`) runs these steps in order. When Flutter exits, the development server stops too.

1. Writes only the `.env` values that the app needs to `.dart-defines.json` (`scripts/dart-defines.mjs`).
2. Starts the development server (`scripts/dev-server.mjs`).
3. Tries `adb reverse tcp:8787 tcp:8787` (the port follows `TELLUS_EXAMPLE_SERVER_PORT`). If it fails because there is no adb or Android device, it continues.
4. Runs `flutter run --dart-define-from-file=.dart-defines.json`. Arguments after `--` are passed to `flutter run` as they are. Find device IDs with `flutter devices`.

To run the app from an IDE, start only the development server with `npm run server`, and pass the `.dart-defines.json` made by `node scripts/dart-defines.mjs` to `--dart-define-from-file`. Do not pass `.env` to `--dart-define-from-file` directly: Flutter also reads the `.env` format, so `API_KEY` would end up in the app.

## Modes

Choose a mode on the first screen. Leaving a mode screen ends the session in progress.

- **Conversation**: shows a conversation in two languages as the original and the translation of each utterance. `lib/src/realtime/realtime_translation_session.dart` opens one Conversation.
- **Broadcast** (broadcast captions): translates the source language of one speaker into 1 to 5 caption languages (the API accepts up to 30). `lib/src/realtime/broadcast_session.dart` creates one Broadcast, opens a caption WebSocket for the source language and for each caption language, and then sends the SDK microphone audio to `/v1/audio?broadcast_id=…`. Each language has a tab; a preview is shown dimmed until its final replaces it. Pause and Stop, reconnects and access token renewal, error handling, denoise, and VAD work as in Conversation mode. The source language cannot be chosen as a caption language.

## What setup does

`tellus_audio_sdk` is a git dependency in `pubspec.yaml`: the plugin comes from `platforms/flutter` of the public SDK repository, at the tag or commit in `ref`. No SDK checkout or Node build is needed for it.

```yaml
tellus_audio_sdk:
  git:
    url: https://github.com/tellus-ai/tellus-audio-sdk
    ref: <tag or commit>
    path: platforms/flutter
```

`npm run setup` checks `TELLUS_AUDIO_ENGINE_TOKEN` first; without an install token it stops without downloading anything. `API_KEY` is the key that the development server uses at runtime, so it does not replace the install token. Setup then runs these steps in order, and stops at the first step that fails.

1. `flutter pub get` fetches the plugin at the pinned `ref`.
2. `dart run tellus_audio_sdk:install` downloads the native engines for iOS and Android into the plugin's folder in the pub cache (`ios/vendor/ios` and `android/vendor/android`).
3. `dart run tellus_audio_sdk:check` checks the installed engines.

Setup passes `TELLUS_AUDIO_ENGINE_TOKEN` and `TELLUS_AUDIO_DOWNLOAD_BASE_URL` to the installer from `.env` or the environment. To install the engine for one platform only, set `TELLUS_AUDIO_ENGINE_PLATFORM=ios` or `android`; setup passes it to the installer as `--platform`. Without `TELLUS_AUDIO_DOWNLOAD_BASE_URL`, setup uses `REALTIME_SPEECH_HTTP_URL`, then `https://public.speech.tellus.ai.kr`.

You can also run the same commands yourself, without npm:

```sh
flutter pub get
dart run tellus_audio_sdk:install --env-file .env   # add --platform ios or --platform android for one platform
dart run tellus_audio_sdk:check
```

`dart run tellus_audio_sdk:install --from <directory>` installs from a folder that holds the engine release archives and their `.sha256` files (for example `tellus-audio-engine-v0.4.15-ios.tar.gz` and `tellus-audio-engine-v0.4.15-ios.tar.gz.sha256`), with the same checks and no download. A new pub cache folder (another `ref`, or `dart pub cache repair`) has no engine, so run setup again after either.

To change the SDK version, change `ref` in `pubspec.yaml` and run `flutter pub get`, which updates `pubspec.lock`, then run `npm run setup` again. `node --test tests/setup-sdk.test.mjs` from the repository root checks that `pubspec.lock` matches `ref`.

## Requirements

- Flutter 3.50 or later, Node.js 24 (for setup and the development server), Git (for the git dependency)
- iOS: Xcode and CocoaPods. The minimum is iOS 15.1, and the simulator runs only on Apple Silicon Macs.
- Android: the Android SDK and NDK. `minSdk` is 24, and the supported ABIs are `arm64-v8a` and `x86_64`.

## API key and access tokens

Whatever an app holds can be read by whoever has the app, so this app does not hold the API key. Flutter has no development server like Metro, so this example runs a small development server built with `node:http` next to the app. The key stays only in this server process on the Mac, and the app gets only an access token that opens one Conversation or Broadcast for 15 minutes:

```text
App                                    Development server (scripts/dev-server.mjs)    Tellus
POST /__tellus/api/v1/conversations  →  + Authorization: Bearer <API key>  ────────→  POST /v1/conversations
POST /__tellus/api/v1/conversations/{id}/settings ─────────────────────────────────→  POST /v1/conversations/{id}/settings
POST /__tellus/api/v1/access-tokens  ──────────────────────────────────────────────→  POST /v1/access-tokens
                                     ←  { access_token, expires_at_ms }
WS /v1/conversations/{id}/results  (Authorization: Bearer <access token>) ──────────────────────────→  Tellus
WS /v1/audio?conversation_id={id}&audio_format=opus  (Authorization: Bearer <access token>) ────────→  Tellus
POST /__tellus/api/v1/conversations/{id}/end ──────────────────────────────────────→  POST /v1/conversations/{id}/end
```

Broadcast mode uses the same development server, in this order:

```text
App                                    Development server (scripts/dev-server.mjs)    Tellus
POST /__tellus/api/v1/broadcasts     →  + Authorization: Bearer <API key>  ────────→  POST /v1/broadcasts  (source language, caption languages, client_vad)
POST /__tellus/api/v1/access-tokens  (session_kind: broadcast) ────────────────────→  POST /v1/access-tokens
                                     ←  { access_token, expires_at_ms }
WS /v1/broadcasts/{id}/results/{language}?include_preview=true&include_tts=false  (for the source and each caption language, before audio) ─→  Tellus
WS /v1/audio?broadcast_id={id}&audio_format=opus  (capture starts after engine approval) ───────────────────────────────────────────────────→  Tellus
POST /__tellus/api/v1/broadcasts/{id}/end ─────────────────────────────────────────→  POST /v1/broadcasts/{id}/end
```

- A Broadcast takes the source language, the caption languages, and `transcription.client_vad` all at once when it is created, so unlike a Conversation there is no settings call. The source language cannot be changed.
- A caption socket that reconnects sends the last final `order_seq` of its language as `after_order_seq`. The server first sends the finals stored after it.
- Limitation: if a caption socket drops before it has received any final of its language, it reopens without `after_order_seq`, so the finals produced while it was disconnected do not arrive again. This example does not fill the gap with `GET /v1/broadcasts/{id}/results/{language}`.
- Stop sends `audio.status` `idle`, waits up to 2 seconds for the last finals of every language, closes `/v1/audio`, and calls `/end`. It then waits up to 5 seconds for `broadcast.ended` on each caption socket.

- `scripts/conversation-api-middleware.cjs` is the server side. `scripts/dev-server.mjs` registers it together with the recording save middleware. It forwards exactly the four Conversation calls and the two Broadcast calls (`POST /v1/broadcasts`, `/v1/broadcasts/{id}/end`) to `REALTIME_SPEECH_HTTP_URL` and adds the API key. It passes the body of the access token request (`session_kind` is `conversation` or `broadcast`) through unchanged. Any other path under `/__tellus/api` is `404`. It returns the status and the body of Tellus unchanged, and answers `502` when Tellus could not be reached and `504` when it did not answer within 15 seconds. `npm run test:scripts` checks it.
- The app sends no credential on these calls, only the `X-Tellus-Example-Api: 1` header. The middleware accepts only requests that carry this header and have no `Origin` or its own. The HTTP client of the app sends no `Origin`, so the app passes and other web pages are refused. A page `Origin` counts as its own only when it is `localhost` or an IP address. This blocks DNS rebinding, where the name of another domain is pointed at this Mac.
- The app finds the development server at `TELLUS_EXAMPLE_SERVER_URL` (default `http://localhost:8787`). For a build that runs without the development server, set `TELLUS_EXAMPLE_API_URL` in `.env` to a server that provides the same routes (for example `https://your-backend.example/tellus`).
- A token opens only that Conversation or Broadcast. The app opens the Result and caption sockets and the `/v1/audio` socket directly to Tellus, and sends the access token in the `Authorization` header of the handshake, not in the URL. When the access token has a minute or less left, the app gets a new one for reconnects and engine approvals. An open socket is not closed when its token expires.

The development server listens on all network interfaces so that devices can connect. That is why the middleware accepts calls only from this Mac (loopback).

- The iOS simulator uses the `localhost` of the Mac directly, so it works without any setting.
- For the Android emulator and an Android device on USB, the `adb reverse tcp:8787 tcp:8787` that `npm start` runs connects `localhost:8787` on the device to the Mac, so the calls come in over loopback. With more than one Android device connected, emulators included, this command fails; choose the device with `ANDROID_SERIAL`, or run `adb -s <serial> reverse tcp:8787 tcp:8787` yourself.
- For a physical device on Wi-Fi, set `TELLUS_EXAMPLE_SERVER_URL` in `.env` to the IP address of the Mac (for example `http://192.168.0.10:8787`), and list the IP address of the device in `TELLUS_EXAMPLE_API_CLIENTS`, comma-separated. A physical iPhone has no equivalent of `adb reverse`, so use this method for it.

A call from any other address gets `403` whatever the path, and the development server terminal shows each refused address once, so you can find the IP to add there. Other people on the same Wi-Fi cannot use your key. However, another device that uses an allowed IP address can make the calls too.

**This development server is the part to replace with your own backend.** The IP allowlist is only a development safeguard; the middleware does not check who its caller is. A real backend checks its own login session first, and then makes these calls for that user.

## Audio and denoise

- Processing and transport: Opus, 16kHz mono, 20ms
- Denoise: off by default; `TELLUS_DENOISE=true` in `.env` starts with it on. When it is on, it runs in `close_talk` mode: only sound close to the microphone passes, and far sound becomes silence. The **Noise Reduction (Denoise)** switch changes it before Start and while recording or paused, and **Audio SDK denoise** shows the applied state.
- VAD: by default the Silero VAD of the SDK is on and the settings save `client_vad: true`. The `speech_gate_opened` and `speech_gate_closed` of an SDK chunk are sent as `vad.event` in an `audio.status` before that chunk's audio, and the server ends the utterance at `speech_gate_closed`. At Pause and Stop, an open gate is closed first and the close is sent. The speech recognizer's own endpointing is not used: when the stream started with exact-zero silence, it could miss a sentence boundary and attach the first word of the next sentence to the previous final (denoise `close_talk` turns far sound into zeros). `TELLUS_CLIENT_VAD=false` in `.env` turns it off: the settings save `client_vad: false` and the SDK VAD is off too.
- Microphone restart: when iOS changes the audio hardware configuration (the sample rate, for example), the OS audio engine stops. The app then restarts the microphone once with the same approval; if the configuration changes again within a minute, or the restart fails, the session ends with an error. Any other capture error ends the session at once.

Network close and reconnect handling follows the [shared API documentation](../README.md#api-contract).

## Configuration

The values in `.env` can also be set as environment variables; when both are set, the environment variable wins.

| Variable | Read by | Description |
| --- | --- | --- |
| `API_KEY` | Development server | API key issued in the Tellus API Console. The app is told only whether it is set. |
| `REALTIME_SPEECH_HTTP_URL` | Development server | Where the REST calls are forwarded. Default `https://public.speech.tellus.ai.kr` |
| `REALTIME_SPEECH_WS_URL` | App | WebSocket address that the app opens directly. Default `wss://public.speech.tellus.ai.kr` |
| `APP_ORIGIN` | App | `Origin` of the WebSocket handshake. Use a value that the server allows. Default `https://devapp.tellus.ai.kr` |
| `TELLUS_EXAMPLE_SERVER_PORT` | Development server | Port of the development server. Default `8787` |
| `TELLUS_EXAMPLE_SERVER_URL` | App | Address at which the app reaches the development server. Default `http://localhost:<port>` |
| `TELLUS_EXAMPLE_API_URL` | App | A server with the same routes, used instead of the development server |
| `TELLUS_EXAMPLE_API_CLIENTS` | Development server | Device IP addresses, besides loopback, that may make the calls and save recordings (comma-separated) |
| `TELLUS_DENOISE` | App | When `true`, the app starts with denoise on. |
| `TELLUS_CLIENT_VAD` | App | Default `true`. When `false`, the app VAD is off and the end of an utterance is left to the speech recognizer's own endpointing (`client_vad: false`). |
| `TELLUS_AUDIO_DOWNLOAD_BASE_URL` | Setup | Server to download the engine from. Must be in the same environment as the install token. |
| `TELLUS_AUDIO_ENGINE_TOKEN` | Setup | Install token issued in the Tellus API Console |

The app gets only the seven values in `.dart-defines.json` (`TELLUS_API_KEY_CONFIGURED`, `TELLUS_EXAMPLE_SERVER_URL`, `TELLUS_EXAMPLE_API_URL`, `REALTIME_SPEECH_WS_URL`, `APP_ORIGIN`, `TELLUS_DENOISE`, `TELLUS_CLIENT_VAD`), which `lib/src/config/realtime_speech_config.dart` reads. The API key and the install token are never written to this file. These values go into the app at build time, and the development server reads `.env` when it starts, so run `npm start` again after changing a setting.

## Verification

```sh
npm run verify:pre-commit
```

This runs `flutter analyze`, `flutter test`, and `npm run test:scripts` in order. With `node --test`, `test:scripts` checks the development server and the two middlewares, that neither the API key nor the install token ends up in `.dart-defines.json`, and the order of the steps of setup and `npm start`.

After setup, check on a running simulator, emulator, or device that the native SDK is linked into the app. No server, API key, or microphone permission is needed.

```sh
flutter test integration_test/sdk_smoke_test.dart -d <device>
```

CI (`.github/workflows/examples.yml`) runs without secrets on every PR: the install regression test, `flutter pub get` from the pinned `ref`, `flutter analyze`, `flutter test`, `npm run test:scripts`, and a check that the API key does not end up in `.dart-defines.json`. CI does not install the engine or run the integration test above, so run them locally.

## Downloading captured audio

In Conversation mode, press **Start → Stop → Download Audio** to save the audio that the SDK captured as a `tellus-recording-<timestamp>.ogg` file. It is saved in **`~/download` on the Mac that runs the development server**. The app sends the file to `/__tellus/recordings/` at `TELLUS_EXAMPLE_SERVER_URL`, and `scripts/recording-download-middleware.cjs` in the development server creates the lowercase `download` folder and saves it there. Like the API calls, a save is accepted only from this Mac (loopback) and from the addresses in `TELLUS_EXAMPLE_API_CLIENTS`. When it is done, the app shows the real path on the Mac. Existing files are not overwritten.

This feature needs a connection to the development server. Nothing is saved inside the app or in the Download folder of the device.
