// The fakes of the native microphone, the WebSockets and the REST answers that the session tests
// share.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:tellus_audio_sdk/tellus_audio_sdk.dart';
import 'package:tellus_flutter_example/src/audio/native_microphone.dart';
import 'package:tellus_flutter_example/src/realtime/realtime_socket.dart';

class FakeMicrophone implements MicrophoneRecorder {
  @override
  bool audioSdkReady = true;
  @override
  bool denoiseEnabled = true;

  /// The capture was started and has not been stopped. A pause does not change this.
  bool started = false;
  bool capturing = false;

  Object? prepareError;
  Object? resumeError;

  /// The next denoise change fails with this.
  Object? denoiseError;

  /// The first engine approval fails with this.
  Object? authorizationError;

  /// Packets that the capture still delivers while it stops.
  int lastPackets = 0;

  /// A start, an engine approval and a pause finish only when these complete.
  Future<void> startGate = Future.value();
  Future<void> authorizationGate = Future.value();
  Future<void> pauseGate = Future.value();

  /// Each socket that was given to the engine approval, and whether it was open at that moment.
  final authorizations = <(EngineAuthorizationSocket, bool)>[];

  /// The session that the last engine approval named, the token it sent on `/v1/audio`, and how it
  /// gets the next one.
  String? authorizedSession;
  String? authorizedWith;
  Future<String> Function()? getAccessToken;

  void Function(AudioChunk chunk)? _onFrame;
  void Function(Object error)? _onError;
  void Function(Object error)? _onAuthorizationError;
  int _sequence = 0;

  @override
  Future<bool> setDenoiseEnabled(bool enabled) async {
    final error = denoiseError;
    denoiseError = null;
    if (error != null) throw error;
    return denoiseEnabled = enabled;
  }

  /// The `vad` of the last prepare().
  bool? preparedWithVad;

  @override
  Future<void> prepare({required bool vad}) async {
    preparedWithVad = vad;
    if (prepareError case final error?) throw error;
  }

  @override
  Future<void> authorize(
    EngineAuthorizationSocket socket,
    String conversationId,
    Future<String> Function() getAccessToken,
    void Function(Object error) onError,
  ) async {
    authorizations.add((socket, socket.isOpen));
    authorizedSession = conversationId;
    this.getAccessToken = getAccessToken;
    _onAuthorizationError = onError;
    authorizedWith = await getAccessToken();
    await authorizationGate;
    if (authorizationError case final error?) throw error;
  }

  @override
  void releaseAuthorization() => capturing = false;

  @override
  Future<void> start(void Function(AudioChunk chunk) onFrame, void Function(Object error) onError) async {
    await startGate;
    _onFrame = onFrame;
    _onError = onError;
    started = true;
    capturing = true;
  }

  @override
  Future<void> pause() async {
    capturing = false;
    await pauseGate;
  }

  @override
  Future<void> resume() async {
    if (resumeError case final error?) throw error;
    capturing = true;
  }

  @override
  Future<void> stop() async {
    for (; lastPackets > 0; lastPackets--) {
      emit();
    }
    _onFrame = null;
    started = false;
    capturing = false;
  }

  /// The capture delivers one 20 ms Opus packet.
  void emit({String? gateEvent}) {
    _onFrame?.call(
      AudioChunk(
        gateEvent: gateEvent,
        data: Uint8List(30),
        codec: 'opus',
        sampleRate: 16000,
        sample: 0,
        sampleCount: 320,
        validSampleCount: 320,
        timestamp: 0,
        rms: 0,
        sequence: _sequence++,
      ),
    );
  }

  /// The capture reports an error.
  void fail(Object error) => _onError?.call(error);

  /// The Audio SDK reports that an approved capture lost its approval.
  void loseAuthorization(Object error) => _onAuthorizationError?.call(error);
}

class FakeSocket extends RealtimeSocket {
  FakeSocket(this.url, this.headers, this._timeline)
    : kind = url.contains('/v1/audio?') ? SocketKind.audio : SocketKind.result;

  final String url;
  final Map<String, String> headers;
  final SocketKind kind;
  final List<String> _timeline;

  /// What the client sent: a `String` for a text frame, bytes for an audio frame.
  final sent = <Object>[];
  bool closed = false;
  bool _open = false;
  final _messages = StreamController<String>.broadcast();
  final _done = Completer<void>();

  @override
  bool get isOpen => _open;

  @override
  Stream<String> get messages => _messages.stream;

  @override
  Future<void> get done => _done.future;

  @override
  void send(String text) {
    sent.add(text);
    _timeline.add(describe(text));
  }

  @override
  void sendBytes(List<int> data) {
    sent.add(data);
    _timeline.add(describe(data));
  }

  @override
  void close() {
    if (closed) return;
    _end();
    _timeline.add('${kind.name} close');
  }

  /// The server accepts the connection. Neither socket sends a ready message.
  void open() {
    _open = true;
    onOpen?.call();
  }

  void receive(Map<String, Object?> message) {
    final text = jsonEncode(message);
    _messages.add(text);
    onMessage?.call(text);
  }

  /// A close that the client did not start.
  void serverClose(int code, [String reason = '']) {
    _end();
    onClose?.call(code, reason);
  }

  void _end() {
    _open = false;
    closed = true;
    if (!_done.isCompleted) _done.complete();
  }

  bool get detached => onOpen == null && onMessage == null && onClose == null && onError == null;

  List<Map<String, dynamic>> get statuses => [
    for (final item in sent)
      if (item is String) jsonDecode(item) as Map<String, dynamic>,
  ];

  static String describe(Object frame) {
    return frame is String ? 'audio.status ${(jsonDecode(frame) as Map)['mic']['state']}' : 'audio frame';
  }
}

http.Response plainJson(int status, Object? body) => http.Response.bytes(utf8.encode(jsonEncode(body)), status);

/// An answer in the envelope of the REST API.
http.Response envelope(int status, [Object? data = const <String, Object?>{}, String message = 'ok']) {
  return plainJson(status, {
    'statusCode': '$status',
    'message': [message],
    'data': data,
  });
}

Map<String, Object?> systemError(int code, String reason, String message, [Map<String, Object?> data = const {}]) {
  return {
    'type': 'system.error',
    'statusCode': '$code',
    'message': [message],
    'data': {'reason': reason, ...data},
  };
}
