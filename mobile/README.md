# Mobile Realtime Translation Example

An Expo 55 / React Native 0.83.9 development app. `@tellus-ai/audio-sdk-mobile` 0.3.15 handles OS capture, Rust DSP, DeepFilterNet3 denoise, Silero VAD, and Opus encoding. The app only forwards the encoded payloads and gate events to `/v1/audio`. Every server call uses the `/v1` routes.

```sh
cp .env.example .env
# Set both TELLUS_AUDIO_ENGINE_TOKEN and API_KEY in .env.
npm run setup
npm run ios
# or npm run android
```

`npm run setup` checks `TELLUS_AUDIO_ENGINE_TOKEN` first, prepares and builds the pinned commit of the public SDK 0.3.15 in `.sdk/`, and then runs `npm ci --legacy-peer-deps`, the SDK installer, and the binary check in that order, passing them the `.env` settings. Dependency installation follows the existing lockfile and the peer dependency setting of CI. By default it installs for iOS and Android, and checks that the engine, ONNX Runtime, and encrypted model files are in place. Without an install token it stops before installing dependencies. `API_KEY` is the key that the Expo development server uses at runtime, so it does not replace the install token. Set the install server with `TELLUS_AUDIO_DOWNLOAD_BASE_URL`; without it, setup uses `REALTIME_SPEECH_HTTP_URL`, then `EXPO_PUBLIC_REALTIME_SPEECH_HTTP_URL`, then the staging default address.

`./dev.sh [start|ios|android]` also runs the same setup when the SDK or engine files are missing. After setup, `npm run ios` or `npm run android` builds the development app with the SDK in it.

You need Node.js 24 and Git; you do not have to prepare a separate SDK folder. The example uses SDK 0.3.15 and engine 0.4.15 from `.sdk/platforms/mobile`, installed as a copy in the app's `node_modules` with `install-links=true` in `.npmrc`. The SDK installer must prepare the platform binary, the encrypted models `denoise.temc` and `vad.temc`, and the ONNX Runtime that ships in the engine archive (iOS `onnxruntime.xcframework`, Android `libonnxruntime.so`). ONNX Runtime is not downloaded separately from CocoaPods or Maven. The native reader uses the SDK resource bundle on iOS and the SDK assets on Android. The SDK Expo plugin generates the microphone permissions and the supported Android ABIs, and autolinking links the SDK. Audio capture is left to the SDK; a customer app uses the React Native TypeScript API. Expo Go does not contain the SDK module, so use a development app that includes the SDK.

`.sdk/` is a local build cache that setup manages. If it holds another SDK version, delete it and run `npm run setup` again. If you keep using the existing iOS host after updating the SDK, update the Pods and rebuild the app.

```sh
(cd ios && pod install --no-repo-update)
npm run ios
# or npm run android
```

Set `API_KEY` in `.env` to the API key issued in the Tellus API Console, and select two different languages. The key does not go into the app. As described in [API key and access tokens](#api-key-and-access-tokens) below, the Expo development server on the Mac holds the key. Through that server, the app creates a Conversation with `POST /v1/conversations`, saves the two languages with `POST /v1/conversations/{id}/settings`, and then gets an access token. The app opens the Result socket (`/v1/conversations/{id}/results`) and the `/v1/audio` socket directly to Tellus, and authenticates with the `Authorization: Bearer <access token>` header and the `Origin` header of the handshake. React Native can set WebSocket headers, so the access token does not go into the URL. The Result socket is used as soon as it opens, without a ready message. On a reconnect it passes the number of the last completed utterance in `after_order_seq`, and receives again the finals produced while it was disconnected. On the `/v1/audio` socket, `attachEngineAuthorization.ready` applies the permit and the model key; then the app asks for microphone permission and starts capture. Engine approvals and renewals also get the current access token. Each new socket approves the same capture again, and a revoked approval also stops OS capture and pending output.

- Processing and transport: Opus, 16kHz mono, 20ms
- Denoise: DeepFilterNet3, off by default; `EXPO_PUBLIC_TELLUS_DENOISE=true` turns it on at start. When it is on, it runs in `denoiseMode: 'close_talk'`: only sound close to the microphone passes, far sound becomes silence, and the delay grows by about 330 ms. The values are the engine defaults, written out in `DENOISE_SETTINGS` in `src/audio/NativeMicrophone.ts` (`closeTalkThresholdDb` 30, `denoiseAttenuationLimitDb` 12, `closeTalkHoldMs` 250, `closeTalkKeepGapDb` 4, `closeTalkLevelMarginDb` 2, `closeTalkLevelMinDbfs` -20). Lower the threshold or switch to `'general'` if a speaker farther away is cut. The **Noise Reduction (Denoise)** switch changes it before Start and while recording or paused. The change is applied with `setDenoiseEnabled()` of the SDK and read back with `getStatus()`, and **Audio SDK denoise** shows the applied state. The selection is kept for the next session after Stop, and a failure to apply is shown without ending the translation.
- Audio SDK: the UI shows the **Audio SDK** status line (in use / not in use) from the SDK enable setting. When SDK initialization fails or the SDK is not used, an error is shown before the Conversation is created.
- VAD: by default the Silero VAD of the SDK is on (`vadEnabled: true`) and the settings save `client_vad: true`. The `speech_gate_opened` and `speech_gate_closed` of an SDK chunk are sent as `vad.event` in an `audio.status` before that chunk's audio, and the server ends the utterance at `speech_gate_closed`. At Pause and Stop, an open gate is closed first and the close is sent; on a `/v1/audio` reconnect the gate starts closed again. Client VAD is the default because the end detection of the speech recognition vendor can miss a sentence boundary when the stream starts with exact-zero silence, and then attaches the first word of the next sentence to the previous final (denoise `close_talk` turns far sound into zeros). Turn the **Voice Activity Detection** switch off before Start to start with `vadEnabled: false` and `client_vad: false` and send no gate events. The switch cannot be changed during a session.
- Background, interruption, and route changes: capture stops and does not resume on its own; a connection that needs a new approval resumes after it is approved again
- TTS: with SDK `playback` or `playbackEncoded`, the same PCM that the OS plays goes into the Rust AEC reference

`npm start`, `npm run ios`, `npm run android`, and the `./dev.sh start`, `./dev.sh ios`, and `./dev.sh android` commands that run them all read `mobile/.env`. Only Metro (`metro.config.js`) reads `API_KEY` and `REALTIME_SPEECH_HTTP_URL`. Set the WebSocket URL and the Origin with `REALTIME_SPEECH_WS_URL` and `APP_ORIGIN`; the shared `app.config.ts` passes them to the app through Expo `extra`. The older `EXPO_PUBLIC_REALTIME_SPEECH_HTTP_URL`, `EXPO_PUBLIC_REALTIME_SPEECH_WS_URL`, and `EXPO_PUBLIC_APP_ORIGIN` are also supported; when both forms are set, the variable without the prefix wins. `APP_ORIGIN` must be a value that the server allows. After changing a setting, stop the running Metro and run your start command again. `extra` holds only whether a key is set (`apiKeyConfigured`). Neither a partner secret nor the model content key goes into the app.

## API key and access tokens

Whatever an app holds can be read by whoever has the app, so this app does not hold the API key. The key stays only in the Expo (Metro) development server process that runs on the Mac, and the app gets only an access token that opens one Conversation for 15 minutes:

```text
App                                    Expo development server (Metro)        Tellus
POST /__tellus/api/v1/conversations  →  + Authorization: Bearer <API key>  →  POST /v1/conversations
POST /__tellus/api/v1/conversations/{id}/settings ─────────────────────────→  POST /v1/conversations/{id}/settings
POST /__tellus/api/v1/access-tokens  ──────────────────────────────────────→  POST /v1/access-tokens
                                     ←  { access_token, expires_at_ms }
WS /v1/conversations/{id}/results  (Authorization: Bearer <access token>) ──────────────────────────→  Tellus
WS /v1/audio?conversation_id={id}&audio_format=opus  (Authorization: Bearer <access token>) ────────→  Tellus
POST /__tellus/api/v1/conversations/{id}/end ──────────────────────────────→  POST /v1/conversations/{id}/end
```

- `scripts/conversation-api-middleware.cjs` is the server side. `metro.config.js` registers it in Metro together with the recording save middleware. It forwards exactly these four calls to `REALTIME_SPEECH_HTTP_URL` and adds the API key; any other path under `/__tellus/api` is `404`. It returns the status and the body of Tellus unchanged, and answers `502` when Tellus could not be reached and `504` when it did not answer within 15 seconds. `npm run test:api-server` checks it.
- The app sends no credential on these calls, only the `X-Tellus-Example-Api: 1` header. The middleware accepts only requests that carry this header and have no `Origin` or its own. The fetch of React Native sends no `Origin`, so the app passes and other web pages are refused. A page `Origin` counts as its own only when it is `localhost` or an IP address. This blocks DNS rebinding, where the name of another domain is pointed at this Mac.
- The app finds the server address the same way as the recording download (the HTTP(S) bundle URL of React Native `SourceCode`, or Expo `hostUri`). For a build that runs without Metro, set `TELLUS_EXAMPLE_API_URL` in `.env` to a server that provides the same four routes (for example `https://your-backend.example/tellus`). Without either, Start shows an error.
- A token opens only this Conversation. `src/api/accessTokens.ts` keeps the current one and asks for the next when it is asked for a token that has a minute or less left: for a reconnect, and for each engine approval (`audio.authenticate`, `engine.renew`) that the SDK sends on `/v1/audio`. An open socket is not closed when its token expires.

Metro listens on the local network so that devices can connect. That is why the middleware accepts calls only from this Mac (loopback). The iOS simulator, the Android emulator, and an Android device connected with `adb reverse tcp:8081 tcp:8081` come in over loopback, so they work without any setting. For a physical device on Wi-Fi, list its IP address in `TELLUS_EXAMPLE_API_CLIENTS` in `.env`, comma-separated. A call from any other address gets `403` whatever the path, and the Metro terminal shows each refused address once, so you can find the IP to add there. Other people on the same Wi-Fi cannot use your key. However, another device that uses an allowed IP address can make the calls too.

**This middleware is the part to replace with your own backend.** The IP allowlist is only a development safeguard; the middleware does not check who its caller is. A real backend checks its own login session first, and then makes these calls for that user.

```sh
npm run verify:pre-commit
```

Network close and reconnect handling follows the [shared API documentation](../README.md#api-contract). The send cursor is computed from the `sampleCount` of the microphone payloads, and `validSampleCount` gives the valid range of the last, padded chunk. Stop sends the native flush on the approved socket, waits for the final results, and then ends the Conversation.

Do not use the development engine artifact that trusts the public CI signing key, or the test CEK, in a real deployment.


On iOS 27, an app built with the iOS 27 SDK exits right after launch if it does not adopt the UIScene lifecycle (`_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`). The Expo SDK 55 template still starts React Native in `AppDelegate`, so on every `expo prebuild`, `plugins/withUIScene.js` adds the scene configuration to `Info.plist` and puts a `SceneDelegate` in `AppDelegate.swift`. The `SceneDelegate` starts React Native in the window of the scene, moves the link that opened the app into the launch options that `Linking.getInitialURL()` reads, and forwards links that arrive while the app runs and the app lifecycle callbacks to `AppDelegate` (where the Expo modules receive them). The iOS host in git is in the same state, and `tests/withUIScene.test.ts` checks that the two match. If the Expo template changes and the plugin cannot find the places to change, prebuild stops with an error.

The build settings of two Pods are changed only when building with Xcode 27 or later. During `pod install`, `plugins/xcode27-pods.rb` checks the major Xcode version with `xcodebuild -version` and changes nothing below 27. `plugins/withXcode27Pods.js` adds this call to the `post_install` of the Podfile on every prebuild, and the Podfile in git is in the same state. The minimum iOS of the app and of the Pods it imports stays 15.1.

- Xcode 27 does not build for iOS below 15.0. Pod targets with a lower deployment target (9.0 for the SDWebImage resource bundle) are raised to the minimum iOS of the app.
- The link preview menu of expo-router (`LinkPreviewNativeActionView.swift`) uses `UIAction.subtitle` without an availability check. UIKit declares this property as available from iOS 15.0 (`UIMenuElement.h`), but the Swift compiler of Xcode 27 says it needs iOS 16.0 and stops the build. If `ExpoRouter` were built for iOS 16.0, an app built for iOS 15.1 could not import the module (Swift refuses to import a module with a higher minimum version). So `ExpoRouter` keeps the minimum iOS, and only this Pod is compiled without Swift availability checks (`-Xfrontend -disable-availability-checking` in `OTHER_SWIFT_FLAGS`). The property exists on iOS 15.1, the minimum iOS of the app, so it runs without problems.

`pod install` prints what it applied as `[Xcode 27] Pod settings: ...`. Run `pod install` again after you switch Xcode.

The Android host is a local output generated from `app.json` and the SDK plugin, so it is not stored in git. Regenerate it with `npx expo prebuild --platform android --no-install`. The existing tracked iOS host is kept and is not overwritten with `prebuild --clean`. A new CNG app can generate both platforms by following the [official Expo workflow](https://docs.expo.dev/workflow/continuous-native-generation/).

To verify the real development app, use the commands below. Install and launch the app, start Metro on localhost, and then pass the paths of a test artifact built with the public CI signing key and of a temporary CEK. The probe does not save or send microphone payloads and checks only their metadata; playback is checked with a synthetic WAV.

```sh
NODE_OPTIONS=--dns-result-order=ipv4first CI=1 npx expo start --dev-client --localhost --port 8088
TELLUS_ENGINE_TEST_LICENSE=1 METRO_URL=http://localhost:8088 node scripts/native-sdk-probe.mjs \
  /path/to/Tellus-audio-engine ./node_modules/@tellus-ai/audio-sdk-mobile/vendor/ios/models /path/to/test-content-key.txt
```

On Android, set up `adb reverse tcp:8088 tcp:8088` and add `ANDROID_SERIAL=emulator-5554`. The probe also reverses the temporary port of the test approval server by itself. It verifies that start is refused before approval, that the FE and VAD models load, that synthetic playback completes and can be cancelled, pause/reset/reconnect/stop-start, and that a native approval expires while stopped. On Android it also checks that the microphone foreground service has stopped after the expiry.


CI (`.github/workflows/examples.yml`) runs without secrets on every PR: the install regression test, `npm run verify:pre-commit`, and a check that the API key does not end up in the Expo config. CI does not install the engine or run the real iOS Simulator and Android Emulator probes, so run them locally with the commands above.

`eas.json` provides a Debug development profile for local review; it does not do EAS signing or distribution.

## Downloading captured audio

Press **Start → Stop → Download Audio** to save the audio that the SDK captured as a `tellus-recording-<timestamp>.ogg` file. The file puts the existing Opus frames of the SDK in an Ogg container, so the transport settings for translation stay the same.

The file is saved in **`~/download` on the Mac that runs the Expo development server** (for example `/Users/<user>/download`). On iOS and Android, the app sends the file to the Metro server that serves the JS bundle, and the save middleware in `metro.config.js` creates the lowercase `download` folder and saves it there. The server address comes from the HTTP(S) bundle URL of React Native `SourceCode` or from Expo `hostUri`. When it is done, the app shows the real path on the Mac. Existing files are not overwritten.

This feature needs a connection to the local Expo development server. Like the API calls, a save is accepted only from this Mac (loopback) and from the addresses in `TELLUS_EXAMPLE_API_CLIENTS`. Restart Metro after changing `metro.config.js`. The file is saved on the Mac that the device or simulator is connected to. If the server cannot be reached or the save fails, the app shows an error and keeps the recording so that you can try again. It does not fall back to saving inside the app or in the Download folder of the device. No separate native download module or storage permission is used.

Audio captured before and after Pause/Resume and reconnects goes into one file. Time that was not captured, while paused or disconnected, is left out. After a session ends with an error, the audio already captured can still be saved. The audio is kept in memory and cleared on the next Start or when the app quits, so download it before you start a new session.
