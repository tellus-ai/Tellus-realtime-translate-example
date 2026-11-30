import 'dart:async';

import 'package:http/http.dart' as http;
import 'package:tellus_audio_sdk/tellus_audio_sdk.dart';

import '../api/access_tokens.dart';
import '../api/broadcast_api.dart';
import '../api/conversation_api.dart';
import '../api/http_client.dart';
import '../audio/native_microphone.dart';
import 'audio_uplink.dart';
import 'captions.dart';
import 'close_policy.dart';
import 'realtime_socket.dart';
import 'realtime_translation_session.dart' show errorText;
import 'result_parser.dart';
import 'types.dart';

const _socketOpenTimeout = Duration(seconds: 10);
const _lastFinalTimeout = Duration(seconds: 2);
const _broadcastEndedTimeout = Duration(seconds: 5);

/// The phases in which no Broadcast is open.
const _overPhases = {SessionPhase.idle, SessionPhase.ended, SessionPhase.error};

// The sockets are keyed by their caption language. `/v1/audio` has this key.
const _audio = 'audio';

/// A socket that is not usable yet: `/v1/audio` before its engine approval, a caption socket before it opens.
typedef _PendingOpen = ({Timer timeout, Completer<bool> usable});

// Marks an argument of `_update` that was not passed, for the fields where null is a value.
const _unchanged = Object();

/// Waits for [operation] and ignores its failure.
Future<void> _ignoreFailure(Future<void> operation) => operation.catchError((Object _) {});

/// Everything the broadcast screen shows. The session replaces the whole object on every change.
class BroadcastSnapshot {
  const BroadcastSnapshot({
    this.phase = SessionPhase.idle,
    this.broadcastId,
    this.audioConnection = ConnectionStatus.closed,
    this.captionConnections = const {},
    this.captions = const {},
    this.audioSdkReady = false,
    this.denoise = const DenoiseSnapshot(enabled: false),
    this.error,
  });

  final SessionPhase phase;
  final String? broadcastId;
  final ConnectionStatus audioConnection;

  /// By language: the source language first, then the caption languages.
  final Map<String, ConnectionStatus> captionConnections;

  /// The same languages: the transcript for the source language, a translation for the others.
  final Map<String, List<CaptionLine>> captions;
  final bool audioSdkReady;
  final DenoiseSnapshot denoise;
  final String? error;
}

/// One Broadcast at a time: creates it, opens a caption socket for the source language and for
/// each caption language, then `/v1/audio`, sends the microphone audio and collects the captions.
/// Everything the screen shows is in [snapshot].
///
/// Pause, Stop, reconnects and errors work as in [RealtimeTranslationSession], with one caption
/// socket per language in place of its Result socket. The comments there explain the details.
class BroadcastSession {
  /// The named parameters replace the network and the clock in tests.
  BroadcastSession(
    this._endpoints,
    this._microphone, {
    this._httpClient,
    this._connectSocket = IoRealtimeSocket.new,
    this._now = DateTime.now,
  }) : _snapshot = BroadcastSnapshot(denoise: DenoiseSnapshot(enabled: _microphone.denoiseEnabled));

  final RealtimeEndpoints _endpoints;
  final MicrophoneRecorder _microphone;
  final http.Client? _httpClient;
  final RealtimeSocketConnector _connectSocket;
  final DateTime Function() _now;
  DateTime? _microphoneRestartedAt;

  BroadcastSnapshot _snapshot;
  final _listeners = <void Function()>{};
  // The source language first, then the caption languages of the current Broadcast.
  List<String> _languages = const [];
  final _sockets = <String, RealtimeSocket>{};
  // The app has no API key: every socket opens with an access token from this example's server.
  SessionAccessTokens? _accessTokens;
  final _lastSocketError = <String, SystemError>{};
  final _pendingOpen = <String, _PendingOpen>{};
  final _socketsToReopen = <String>{};
  int _reconnectAttempt = 0;
  Timer? _reconnectTimer;
  Future<void> _reconnectQueue = Future.value();
  Future<void>? _reconnectPreparation;
  Timer? _stableTimer;
  // True once Stop, a failure, or the end of the Broadcast started closing the session.
  bool _intentionalClose = false;
  // The `POST /end` that a failure started and that is still running. `stop()` waits for it.
  Future<void>? _pendingEnd;
  int _generation = 0;
  AudioUplink _uplink = AudioUplink(clientVad: false);
  bool _desiredPaused = false;
  Future<void> _lifecycleQueue = Future.value();
  bool _acceptingAudio = false;
  Timer? _audioCloseTimer;

  BroadcastSnapshot get snapshot => _snapshot;

  /// Calls [listener] after every snapshot change. Returns the function that removes it.
  void Function() subscribe(void Function() listener) {
    _listeners.add(listener);
    return () => _listeners.remove(listener);
  }

  Future<void> setDenoiseEnabled(bool enabled) {
    final phase = _snapshot.phase;
    if (_snapshot.denoise.updating || !(_isOver || phase == SessionPhase.recording || phase == SessionPhase.paused)) {
      return Future.value();
    }
    final generation = _generation;
    final before = _snapshot.denoise;
    _update(denoise: DenoiseSnapshot(enabled: before.enabled, applied: before.applied, updating: true));
    return _enqueueLifecycle(() async {
      // The session ended meanwhile, and its cleanup has unlocked the switch.
      void keepMicrophoneSetting() {
        final denoise = _snapshot.denoise;
        _update(
          denoise: DenoiseSnapshot(
            enabled: _microphone.denoiseEnabled,
            applied: denoise.applied,
            updating: denoise.updating,
            error: denoise.error,
          ),
        );
      }

      try {
        final applied = await _microphone.setDenoiseEnabled(enabled);
        if (generation != _generation) return keepMicrophoneSetting();
        _update(denoise: DenoiseSnapshot(enabled: applied, applied: _snapshot.audioSdkReady ? applied : null));
      } catch (error) {
        if (generation != _generation) return keepMicrophoneSetting();
        final denoise = _snapshot.denoise;
        _update(
          denoise: DenoiseSnapshot(
            enabled: denoise.enabled,
            applied: denoise.applied,
            error: 'Unable to change Audio SDK denoise: ${errorText(error)}',
          ),
        );
      }
    });
  }

  /// Throws when the input cannot start a Broadcast. Failures after that are in [snapshot].
  Future<void> start(StartBroadcastInput input) async {
    if (_endpoints.apiBaseUrl.isEmpty) {
      throw StateError("Set TELLUS_EXAMPLE_API_URL in flutter/.env, or run this example's development server (npm start).");
    }
    if (broadcastInputProblem(input) case final problem?) throw ArgumentError(problem);
    if (!_isOver || _snapshot.denoise.updating) return;
    final generation = ++_generation;
    _intentionalClose = false;
    _reconnectAttempt = 0;
    _microphoneRestartedAt = null;
    _uplink = AudioUplink(clientVad: input.clientVad);
    _desiredPaused = false;
    _acceptingAudio = false;
    _languages = [input.sourceLanguage, ...input.captionLanguages];
    _update(
      phase: SessionPhase.creating,
      broadcastId: null,
      captionConnections: {for (final language in _languages) language: ConnectionStatus.closed},
      captions: {for (final language in _languages) language: const []},
      error: null,
      audioSdkReady: false,
      denoise: DenoiseSnapshot(enabled: _snapshot.denoise.enabled, updating: _snapshot.denoise.updating),
    );
    try {
      await _microphone.prepare(vad: input.clientVad);
      if (generation != _generation) return;
      if (!_microphone.audioSdkReady) throw StateError('Audio SDK is required. Non-SDK audio capture is not supported.');
      final denoise = _snapshot.denoise;
      _update(
        audioSdkReady: true,
        denoise: DenoiseSnapshot(
          enabled: denoise.enabled,
          applied: _microphone.denoiseEnabled,
          updating: denoise.updating,
          error: denoise.error,
        ),
      );
      final created = await createBroadcast(_endpoints, input.sourceLanguage, input.captionLanguages, client: _httpClient);
      final broadcastId = created.broadcastId;
      if (generation != _generation) {
        await _ignoreFailure(endBroadcast(_endpoints, broadcastId, client: _httpClient));
        return;
      }
      _update(phase: SessionPhase.configuring, broadcastId: broadcastId);
      await saveBroadcastSettings(
        _endpoints,
        broadcastId,
        input.captionLanguages,
        created.settingsRevision,
        clientVad: input.clientVad,
        client: _httpClient,
      );
      if (generation != _generation) return;
      _update(phase: SessionPhase.connecting);
      _accessTokens = SessionAccessTokens(
        _endpoints,
        broadcastId,
        sessionKind: 'broadcast',
        client: _httpClient,
        now: _now,
      );
      final accessToken = await _currentAccessToken();
      if (generation != _generation) return;
      // Every caption socket is open before the first audio, so no language misses the first
      // captions. A socket that does not become usable has already failed the start.
      final opened = await Future.wait([for (final language in _languages) _openSocket(language, broadcastId, accessToken)]);
      if (opened.contains(false) || generation != _generation) return;
      if (!await _openSocket(_audio, broadcastId, accessToken) || generation != _generation) return;
      _uplink.restart();
      _sendAudioStatus('capturing');
      _update(phase: SessionPhase.recording);
      _acceptingAudio = true;
      await _microphone.start(_handleAudioFrame, (error) => _handleMicrophoneError(error, generation));
      // The session ended while the microphone was starting. Nothing else stops it now.
      if (generation != _generation) {
        await _ignoreFailure(_microphone.stop());
        return;
      }
      // Pause or a `/v1/audio` close arrived while the microphone was starting.
      if (_snapshot.phase != SessionPhase.recording) await _ignoreFailure(_microphone.pause());
    } catch (error) {
      if (generation != _generation) return;
      _failActiveSession(errorText(error));
    }
  }

  /// The microphone is started again once a minute at most after iOS changed the audio hardware.
  /// Any other capture error ends the session.
  void _handleMicrophoneError(Object error, int generation) {
    if (generation != _generation || _intentionalClose) return;
    final now = _now();
    final restarted = _microphoneRestartedAt;
    if (error is TellusAudioException && error.code == 'audio_configuration_changed' &&
        _snapshot.phase == SessionPhase.recording &&
        (restarted == null || now.difference(restarted) >= const Duration(minutes: 1))) {
      _microphoneRestartedAt = now;
      unawaited(_enqueueLifecycle(() async {
        if (generation != _generation || _intentionalClose || _snapshot.phase != SessionPhase.recording) return;
        try {
          await _microphone.resume();
        } catch (failure) {
          if (generation == _generation && !_intentionalClose) _failActiveSession(errorText(failure));
        }
      }));
      return;
    }
    _failActiveSession(errorText(error));
  }

  Future<void> pause() => _enqueueLifecycle(_pauseNow);

  Future<void> resume() => _enqueueLifecycle(_resumeNow);

  Future<void> stop() => _enqueueLifecycle(_stopNow);

  bool get _isOver => _overPhases.contains(_snapshot.phase);

  Future<void> _pauseNow() async {
    // `/v1/audio` is down and the microphone is already paused: `_resumeAudio` comes back paused.
    if (_snapshot.phase == SessionPhase.reconnecting) _desiredPaused = true;
    if (_snapshot.phase != SessionPhase.recording) return;
    final generation = _generation;
    _desiredPaused = true;
    _acceptingAudio = false;
    try {
      await _microphone.pause();
      if (generation != _generation || _snapshot.phase != SessionPhase.recording) return;
      _closeVadGate();
      _sendAudioStatus('paused');
      _update(phase: SessionPhase.paused);
    } catch (error) {
      if (generation == _generation && !_intentionalClose) _failActiveSession(errorText(error));
    }
  }

  Future<void> _resumeNow() async {
    if (_snapshot.phase != SessionPhase.paused) return;
    final generation = _generation;
    _desiredPaused = false;
    _sendAudioStatus('capturing');
    _update(phase: SessionPhase.recording);
    _acceptingAudio = true;
    try {
      await _microphone.resume();
    } catch (error) {
      if (generation == _generation && !_intentionalClose) _failActiveSession(errorText(error));
      return;
    }
    if (generation != _generation || _intentionalClose || _snapshot.phase != SessionPhase.recording) {
      await _ignoreFailure(_microphone.pause());
    }
  }

  Future<void> _stopNow() async {
    // Nothing to stop, or the session is already closing. A failure can still be ending the
    // Broadcast; the caller gets to wait for that.
    if (_intentionalClose || _isOver) {
      await _pendingEnd;
      return;
    }
    ++_generation;
    _intentionalClose = true;
    _update(phase: SessionPhase.stopping);
    // The microphone delivers its last frames before this completes, and they are still sent.
    await _ignoreFailure(_microphone.stop());
    _update(
      audioSdkReady: false,
      denoise: DenoiseSnapshot(enabled: _snapshot.denoise.enabled, error: _snapshot.denoise.error),
    );
    _acceptingAudio = false;
    _closeVadGate();
    _sendAudioStatus('idle');
    final broadcastId = _snapshot.broadcastId;
    // The status above makes the server finish the last utterance; its transcript and then its
    // translations arrive on the caption sockets.
    await _waitForSnapshot((snapshot) => !_awaitsFinal(snapshot), _lastFinalTimeout);
    await _cleanupLocal(keepCaptionSockets: true);
    try {
      if (broadcastId != null) await endBroadcast(_endpoints, broadcastId, client: _httpClient);
      // Each caption socket gets `broadcast.ended`, in either order with the HTTP response, and
      // `_handleSocketMessage` closes it then.
      await _waitForSnapshot(
        (snapshot) => !snapshot.captionConnections.values.contains(ConnectionStatus.open),
        _broadcastEndedTimeout,
      );
      _closeCaptionSockets();
      _update(phase: SessionPhase.ended);
    } catch (error) {
      _closeCaptionSockets();
      _update(phase: SessionPhase.error, error: errorText(error));
    }
  }

  /// True while an open caption socket lacks the final of an utterance that any language has
  /// shown: the translations of the last utterance arrive after its transcript.
  static bool _awaitsFinal(BroadcastSnapshot snapshot) {
    final orderSeqs = {
      for (final lines in snapshot.captions.values)
        for (final line in lines) line.orderSeq,
    };
    return snapshot.captions.entries.any(
      (captions) =>
          snapshot.captionConnections[captions.key] == ConnectionStatus.open &&
          awaitsCaptionFinal(captions.value, orderSeqs),
    );
  }

  /// Completes when the snapshot satisfies [done], or after [timeout].
  Future<void> _waitForSnapshot(bool Function(BroadcastSnapshot snapshot) done, Duration timeout) {
    if (done(_snapshot)) return Future.value();
    final completer = Completer<void>();
    late final Timer timer;
    late final void Function() unsubscribe;
    void finish() {
      timer.cancel();
      unsubscribe();
      if (!completer.isCompleted) completer.complete();
    }

    timer = Timer(timeout, finish);
    unsubscribe = subscribe(() {
      if (done(_snapshot)) finish();
    });
    return completer.future;
  }

  /// Opens a new socket in place of the current one. Completes with `true` once it is usable: the
  /// engine approval for `/v1/audio`, open for a caption socket. Completes with `false` when it
  /// closed, timed out, or was closed by this client first.
  Future<bool> _openSocket(String key, String broadcastId, String accessToken) {
    _closeSocket(key);
    _lastSocketError.remove(key);
    final url = key == _audio
        ? buildBroadcastAudioWebSocketUrl(_endpoints, broadcastId)
        // After a reconnect the server first sends the finals stored after `after_order_seq`.
        : buildCaptionWebSocketUrl(_endpoints, broadcastId, key, lastFinalOrderSeq(_snapshot.captions[key] ?? const []));
    // The access token goes in a header, never in the URL.
    final socket = _connectSocket(url, buildWebSocketHeaders(_endpoints, accessToken));
    _sockets[key] = socket;
    _setConnection(key, ConnectionStatus.connecting);
    // Every handler is attached before the socket opens: the server can reject it right after.
    socket.onOpen = () {
      _setConnection(key, ConnectionStatus.open);
      if (key == _audio) {
        _pendingOpen[key]?.timeout.cancel();
        _authorizeAudioSocket(socket, broadcastId);
      } else {
        _settleOpen(key, true);
      }
    };
    socket.onMessage = (text) => _handleSocketMessage(key, text);
    socket.onError = () => _setConnection(key, ConnectionStatus.error);
    socket.onClose = (code, reason) => _handleSocketClose(key, code, reason);
    final usable = Completer<bool>();
    // No answer in time is handled like a connection lost without a close frame.
    final timeout = Timer(_socketOpenTimeout, () => _handleSocketClose(key, 1006, ''));
    _pendingOpen[key] = (timeout: timeout, usable: usable);
    return usable.future;
  }

  /// Asks the Audio SDK to approve its capture on this socket. The approval request names its
  /// session, which for a Broadcast is the broadcast ID. Nothing is captured before that.
  void _authorizeAudioSocket(RealtimeSocket socket, String broadcastId) {
    void onError(Object error) {
      if (identical(socket, _sockets[_audio]) && !_intentionalClose) _handleAuthorizationError(error);
    }

    // The approval is renewed while the socket is open, each time with a current token.
    _microphone.authorize(socket, broadcastId, _currentAccessToken, onError).then((_) {
      if (identical(socket, _sockets[_audio]) && _audioCloseTimer == null) _settleOpen(_audio, true);
    }, onError: onError);
  }

  void _settleOpen(String key, bool usable) {
    final pending = _pendingOpen.remove(key);
    if (pending == null) return;
    pending.timeout.cancel();
    if (usable) _socketsToReopen.remove(key);
    pending.usable.complete(usable);
  }

  /// Detaches the handlers first, so a late event from this socket cannot touch its replacement.
  void _closeSocket(String key) {
    final socket = _sockets.remove(key);
    if (socket == null) return;
    _settleOpen(key, false);
    if (key == _audio) {
      _acceptingAudio = false;
      _microphone.releaseAuthorization();
      _audioCloseTimer?.cancel();
      _audioCloseTimer = null;
    }
    socket
      ..onOpen = null
      ..onMessage = null
      ..onClose = null
      ..onError = null
      ..close();
    _setConnection(key, ConnectionStatus.closed);
  }

  void _closeCaptionSockets() {
    for (final language in _languages) {
      _closeSocket(language);
    }
  }

  void _setConnection(String key, ConnectionStatus status) {
    if (key == _audio) {
      _update(audioConnection: status);
    } else {
      _update(captionConnections: {..._snapshot.captionConnections, key: status});
    }
  }

  void _handleSocketMessage(String key, String raw) {
    final parsed = parseSocketMessage(raw);
    if (parsed is ParsedSystemError) {
      // Not shown yet: the close that follows decides whether this ends the session.
      _lastSocketError[key] = parsed.error;
      return;
    }
    // Everything else on `/v1/audio` belongs to the engine approval, which the Audio SDK reads.
    if (key == _audio) return;
    switch (parsed) {
      case ParsedResult(:final events):
        // Finals that the server sends again after a reconnect replace the same lines.
        final lines = events.fold<List<CaptionLine>>(_snapshot.captions[key] ?? const [], applyCaptionEvent);
        _update(captions: {..._snapshot.captions, key: lines});
      case ParsedError(:final message):
        _update(error: message);
      case ParsedEnded():
        // After Stop this is the answer to this client's own `POST /end`, and `_stopNow` goes on.
        if (_intentionalClose) {
          _closeSocket(key);
        } else {
          _finishEnded();
        }
      case ParsedSystemError() || ParsedIgnored():
        break;
    }
  }

  /// Handles a close that this client did not start. `_closeSocket` detaches its own closes.
  void _handleSocketClose(String key, int code, String reason) {
    final lastError = _lastSocketError[key];
    _closeSocket(key);
    if (_intentionalClose) return;
    final decision = decideSocketClose(code: code, reason: reason, lastError: lastError, attempt: _reconnectAttempt);
    if (decision is CloseFail) {
      _failActiveSession(decision.message, shouldEndBroadcast: decision.endConversation);
    } else if (_snapshot.phase == SessionPhase.connecting) {
      // Nothing is running yet that a reconnect could resume, so any close fails the start.
      final socket = key == _audio ? 'audio' : '$key captions';
      final cause = '$socket closed: $code ${decision.reason ?? ''}'.trimRight();
      _failActiveSession(
        'The realtime connection closed while starting. ($cause)',
        shouldEndBroadcast: decision is CloseReconnect,
      );
    } else if (decision is CloseReconnect) {
      _scheduleReconnect(key, decision.delayMs);
    } else {
      _finishEnded();
    }
  }

  void _scheduleReconnect(String key, int delayMs) {
    _clearStableTimer();
    _socketsToReopen.add(key);
    if (key == _audio) _suspendAudio();
    _scheduleReconnectAttempt(delayMs);
  }

  void _scheduleReconnectAttempt(int delayMs) {
    // An attempt that is already waiting reopens every closed socket.
    if (_reconnectTimer != null) return;
    _reconnectAttempt += 1;
    _reconnectTimer = Timer(Duration(milliseconds: delayMs), _reconnectNow);
  }

  /// Recording continues while only caption sockets are down, but not without `/v1/audio`.
  void _suspendAudio() {
    _update(phase: SessionPhase.reconnecting);
    _acceptingAudio = false;
    _reconnectPreparation ??= _ignoreFailure(_microphone.pause());
  }

  void _reconnectNow() {
    _clearReconnectTimer();
    // One attempt at a time.
    _reconnectQueue = _reconnectQueue.then((_) => _reconnect()).catchError((Object error) {
      _failActiveSession(errorText(error));
    });
  }

  Future<void> _reconnect() async {
    final broadcastId = _snapshot.broadcastId;
    final generation = _generation;
    // True when the session is closing, or when a close during this attempt has scheduled the next one.
    bool superseded() => _intentionalClose || generation != _generation || _reconnectTimer != null;
    if (broadcastId == null || superseded() || _socketsToReopen.isEmpty) return;
    // The token of the first connection may have expired by now.
    final String accessToken;
    try {
      accessToken = await _currentAccessToken();
    } catch (error) {
      if (!superseded()) _handleAccessTokenFailure(error);
      return;
    }
    if (superseded()) return;
    // Caption sockets first, as in `start`.
    final captions = [
      for (final language in _languages)
        if (_socketsToReopen.contains(language)) _openSocket(language, broadcastId, accessToken),
    ];
    if ((await Future.wait(captions)).contains(false) || superseded()) return;
    if (_socketsToReopen.contains(_audio)) {
      // The microphone has paused before the new socket opens.
      await _reconnectPreparation;
      if (superseded()) return;
      _reconnectPreparation = null;
      // A new `/v1/audio` socket counts samples from 0 again, with a closed speech gate.
      _uplink.restart();
      if (!await _openSocket(_audio, broadcastId, accessToken)) return;
      await _resumeAudio(generation);
    }
    if (superseded() || _socketsToReopen.isNotEmpty) return;
    // The backoff starts over only after every socket stayed open for a while.
    _stableTimer = Timer(const Duration(milliseconds: stableConnectionMs), () {
      _stableTimer = null;
      _reconnectAttempt = 0;
    });
  }

  /// For a new socket, and for each engine approval on `/v1/audio`.
  Future<String> _currentAccessToken() {
    return _accessTokens?.get() ?? Future.error(StateError('No Broadcast is open.'));
  }

  /// Without a token no socket can be opened. Decides as for a socket that the server closed.
  void _handleAccessTokenFailure(Object error) {
    final status = error is RealtimeApiError ? error.status : null;
    if (status == 404 || status == 410) {
      // The Broadcast is gone or has ended.
      _finishEnded();
    } else if (error is RealtimeApiError && (gotNoResponse(status) || status == 503)) {
      _scheduleReconnectAttempt(reconnectDelayMs(_reconnectAttempt));
    } else {
      _failActiveSession(errorText(error));
    }
  }

  Future<void> _resumeAudio(int generation) async {
    // The socket that just opened can already be closed again.
    if (_intentionalClose || generation != _generation || _socketsToReopen.contains(_audio)) return;
    // The status goes out before any audio on the new socket.
    _sendAudioStatus(_desiredPaused ? 'paused' : 'capturing');
    _update(phase: _desiredPaused ? SessionPhase.paused : SessionPhase.recording);
    if (_desiredPaused) return;
    _acceptingAudio = true;
    await _microphone.resume();
    // Stop, Pause, or another close arrived while the microphone was resuming.
    if (_intentionalClose || generation != _generation || _snapshot.phase != SessionPhase.recording) {
      await _ignoreFailure(_microphone.pause());
    }
  }

  void _handleAudioFrame(AudioChunk chunk) {
    final phase = _snapshot.phase;
    if (!_acceptingAudio || (phase != SessionPhase.recording && phase != SessionPhase.stopping)) return;
    final socket = _sockets[_audio];
    if (socket == null || !socket.isOpen) return;
    _uplink.sendChunk(socket, chunk);
  }

  /// Ends an utterance the app's speech gate left open, before audio stops for Pause or Stop.
  void _closeVadGate() => _uplink.closeGate(_sockets[_audio]);

  /// `mic.state` is `capturing`, `paused` or `idle`.
  void _sendAudioStatus(String state) => _uplink.sendStatus(_sockets[_audio], state);

  /// The engine lost its approval on `/v1/audio`, or never got it.
  void _handleAuthorizationError(Object error) {
    final code = error is TellusAudioException ? error.code : null;
    if (const {
      'engine_authorization_connection_closed',
      'engine_authorization_connection_failed',
      'engine_authorization_server_error',
    }.contains(code)) {
      // The close of the socket follows and decides. If it does not come, the socket is given up.
      _acceptingAudio = false;
      _audioCloseTimer ??= Timer(_socketOpenTimeout, () => _handleSocketClose(_audio, 1006, ''));
    } else if (code == 'engine_authorization_timeout' || code == 'engine_authorization_expired') {
      _handleSocketClose(_audio, 1006, '');
    } else {
      _failActiveSession(errorText(error));
    }
  }

  /// Stop keeps the caption sockets for the last captions and `broadcast.ended`.
  Future<void> _cleanupLocal({bool keepCaptionSockets = false}) async {
    _clearReconnectTimer();
    _clearStableTimer();
    _socketsToReopen.clear();
    _reconnectPreparation = null;
    // The sockets go first, so that no event arrives while the rest is released.
    _closeSocket(_audio);
    if (!keepCaptionSockets) _closeCaptionSockets();
    await _ignoreFailure(_microphone.stop());
    final denoise = _snapshot.denoise;
    _update(audioSdkReady: false, denoise: DenoiseSnapshot(enabled: denoise.enabled, error: denoise.error));
  }

  /// Pause, Resume, Stop and a denoise change run one after the other.
  Future<void> _enqueueLifecycle(Future<void> Function() operation) {
    final result = _lifecycleQueue.then((_) => operation());
    _lifecycleQueue = _ignoreFailure(result);
    return result;
  }

  /// The server reported the end of the Broadcast, so there is nothing left for `POST /end`.
  void _finishEnded() {
    _intentionalClose = true;
    ++_generation;
    _cleanupLocal().then((_) => _update(phase: SessionPhase.ended, error: null));
  }

  void _failActiveSession(String message, {bool shouldEndBroadcast = true}) {
    if (_intentionalClose) return;
    _intentionalClose = true;
    ++_generation;
    final broadcastId = _snapshot.broadcastId;
    _cleanupLocal().then((_) {
      // The error shows once everything is released. `POST /end` runs in the background.
      _update(phase: SessionPhase.error, error: message);
      if (!shouldEndBroadcast || broadcastId == null) return;
      late final Future<void> pendingEnd;
      pendingEnd = _ignoreFailure(endBroadcast(_endpoints, broadcastId, client: _httpClient)).whenComplete(() {
        if (identical(_pendingEnd, pendingEnd)) _pendingEnd = null;
      });
      _pendingEnd = pendingEnd;
    });
  }

  void _clearReconnectTimer() {
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
  }

  void _clearStableTimer() {
    _stableTimer?.cancel();
    _stableTimer = null;
  }

  void _update({
    SessionPhase? phase,
    Object? broadcastId = _unchanged,
    ConnectionStatus? audioConnection,
    Map<String, ConnectionStatus>? captionConnections,
    Map<String, List<CaptionLine>>? captions,
    bool? audioSdkReady,
    DenoiseSnapshot? denoise,
    Object? error = _unchanged,
  }) {
    final current = _snapshot;
    _snapshot = BroadcastSnapshot(
      phase: phase ?? current.phase,
      broadcastId: identical(broadcastId, _unchanged) ? current.broadcastId : broadcastId as String?,
      audioConnection: audioConnection ?? current.audioConnection,
      captionConnections: captionConnections ?? current.captionConnections,
      captions: captions ?? current.captions,
      audioSdkReady: audioSdkReady ?? current.audioSdkReady,
      denoise: denoise ?? current.denoise,
      error: identical(error, _unchanged) ? current.error : error as String?,
    );
    // A copy, because a listener may remove itself while it is called.
    for (final listener in _listeners.toList()) {
      listener();
    }
  }
}
