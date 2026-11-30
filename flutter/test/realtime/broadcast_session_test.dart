import 'dart:async';
import 'dart:convert';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:tellus_flutter_example/src/api/broadcast_api.dart';
import 'package:tellus_flutter_example/src/api/conversation_api.dart';
import 'package:tellus_flutter_example/src/realtime/broadcast_session.dart';
import 'package:tellus_flutter_example/src/realtime/realtime_socket.dart';
import 'package:tellus_flutter_example/src/realtime/types.dart';

import '../support/fakes.dart';

const endpoints = RealtimeEndpoints(
  apiBaseUrl: 'https://example.test',
  websocketBaseUrl: 'wss://example.test',
  appOrigin: 'https://app.example.test',
);
const input = StartBroadcastInput(sourceLanguage: 'ko-KR', captionLanguages: ['en-US', 'ja-JP']);
const createPath = '/v1/broadcasts';
const endPath = '/v1/broadcasts/broadcast-1/end';
const tokenPath = '/v1/access-tokens';
const oneMs = Duration(milliseconds: 1);
const open = ConnectionStatus.open;
const closed = ConnectionStatus.closed;

/// A message of a caption socket. A preview carries `order_seq` in `data`, a final in its item.
Map<String, Object?> caption(String type, String language, int orderSeq, String text) {
  final isTranscript = type.startsWith('transcript.');
  final isFinal = type.endsWith('.final');
  return {
    'type': type,
    'data': {
      'broadcast_id': 'broadcast-1',
      'language': language,
      if (!isFinal) 'order_seq': orderSeq,
      isTranscript ? 'utterances' : 'translations': [
        {
          if (isFinal) 'order_seq': orderSeq,
          isTranscript ? 'transcript' : 'translation': text,
          if (!isTranscript) 'target_language': language,
          'start_ms': 0,
          'end_ms': 480,
        },
      ],
    },
  };
}

/// One test: a session, the fake server it talks to, and the fake clock.
class Harness {
  Harness(this.async) {
    session = BroadcastSession(
      endpoints,
      microphone,
      httpClient: MockClient(_answer),
      connectSocket: (url, headers) {
        final socket = FakeSocket(url, headers, timeline);
        sockets.add(socket);
        timeline.add('connect ${label(socket)}');
        // Like a real connection, it opens after the caller has attached its handlers.
        scheduleMicrotask(() => onConnect(socket));
        return socket;
      },
      now: now,
    );
  }

  final FakeAsync async;
  final microphone = FakeMicrophone();
  late final BroadcastSession session;

  /// What the client sent, opened and requested, in the order it happened.
  final timeline = <String>[];
  final requests = <http.Request>[];
  final sockets = <FakeSocket>[];

  /// What the server does with a new connection. Tests replace it to refuse one.
  late void Function(FakeSocket socket) onConnect = accept;
  int createStatus = 201;
  int tokensIssued = 0;

  /// Whether a successful `POST /end` is followed by `broadcast.ended` and 1000 on every socket.
  bool sendsEnded = true;

  DateTime now() => DateTime.utc(2026).add(async.elapsed);

  void accept(FakeSocket socket) {
    timeline.add('open ${label(socket)}');
    socket.open();
  }

  static String label(FakeSocket socket) {
    return socket.kind == SocketKind.audio ? 'audio' : RegExp(r'/results/([^?]+)').firstMatch(socket.url)![1]!;
  }

  Future<http.Response> _answer(http.Request request) async {
    final path = request.url.path;
    requests.add(request);
    timeline.add('POST $path');
    if (path == createPath) {
      return createStatus == 201
          ? envelope(201, {'broadcast_id': 'broadcast-1', 'settings_revision': 1})
          : envelope(createStatus, null, 'Invalid languages.');
    }
    if (path == tokenPath) {
      return plainJson(201, {
        'access_token': 'token-${tokensIssued += 1}',
        'expires_at_ms': now().add(const Duration(minutes: 15)).millisecondsSinceEpoch,
      });
    }
    if (path == endPath && sendsEnded) {
      // The server closes `/v1/audio`, then ends every caption socket.
      for (final socket in sockets.where((socket) => socket.isOpen).toList()) {
        if (socket.kind == SocketKind.result) socket.receive({'type': 'broadcast.ended', 'data': {'broadcast_id': 'broadcast-1'}});
        socket.serverClose(1000, 'broadcast_ended');
      }
    }
    return envelope(200);
  }

  /// Runs everything that is ready to run without moving the clock.
  void flush() => async.elapse(Duration.zero);

  void start([StartBroadcastInput startInput = input]) {
    session.start(startInput);
    flush();
  }

  /// A function that tells whether [operation] has completed.
  bool Function() completion(Future<void> operation) {
    var completed = false;
    operation.whenComplete(() => completed = true);
    return () => completed;
  }

  /// Checks that the next socket is opened exactly [delay] from now, and returns it.
  FakeSocket reopenedAfter(Duration delay) {
    final count = sockets.length;
    async.elapse(delay - oneMs);
    expect(sockets, hasLength(count));
    async.elapse(oneMs);
    expect(sockets.length, greaterThan(count));
    return sockets.last;
  }

  /// The current socket of a caption language.
  FakeSocket captions(String language) => sockets.lastWhere((socket) => label(socket) == language);
  FakeSocket get audioSocket => sockets.lastWhere((socket) => socket.kind == SocketKind.audio);
  BroadcastSnapshot get snapshot => session.snapshot;
  (SessionPhase, String? error) get state => (snapshot.phase, snapshot.error);
  List<String> get paths => [for (final request in requests) request.url.path];
  Object? bodyOf(String path) => jsonDecode(requests.firstWhere((request) => request.url.path == path).body);

  /// The captions of [language] as `(order_seq, text, final)`.
  List<(int, String, bool)> lines(String language) => [
    for (final line in snapshot.captions[language]!) (line.orderSeq, line.text, line.isFinal),
  ];

  /// Each `audio.status` sent on [socket] as `(boundary_sample, mic.state, vad.event)`.
  static List<(Object?, Object?, Object?)> statusesOf(FakeSocket socket) => [
    for (final status in socket.statuses) (status['boundary_sample'], (status['mic'] as Map)['state'], (status['vad'] as Map)['event']),
  ];
}

void sessionTest(String description, void Function(Harness h) body) {
  test(description, () => fakeAsync((async) => body(Harness(async))));
}

void main() {
  group('start', () {
    sessionTest('creates the Broadcast with its settings and gets a token, then opens every caption socket before /v1/audio', (h) {
      h.start();

      expect(h.paths, [createPath, tokenPath]);
      // The app holds no API key: its server adds it.
      for (final request in h.requests) {
        expect(request.headers, {'Content-Type': 'application/json', 'X-Tellus-Example-Api': '1'});
      }
      expect(h.bodyOf(createPath), {
        'source_languages': ['ko-KR'],
        'target_languages': ['en-US', 'ja-JP'],
        'transcription': {'client_vad': true},
      });
      expect(h.bodyOf(tokenPath), {'session_kind': 'broadcast', 'session_id': 'broadcast-1'});
      expect(h.microphone.preparedWithVad, isTrue);

      // The source language has captions too: its transcript.
      expect(h.sockets.map((socket) => socket.url), [
        'wss://example.test/v1/broadcasts/broadcast-1/results/ko-KR?include_preview=true&include_tts=false',
        'wss://example.test/v1/broadcasts/broadcast-1/results/en-US?include_preview=true&include_tts=false',
        'wss://example.test/v1/broadcasts/broadcast-1/results/ja-JP?include_preview=true&include_tts=false',
        'wss://example.test/v1/audio?broadcast_id=broadcast-1&audio_format=opus',
      ]);
      for (final socket in h.sockets) {
        expect(socket.headers, {'Origin': 'https://app.example.test', 'Authorization': 'Bearer token-1'});
      }
      expect(h.timeline.skip(2), [
        'connect ko-KR', 'connect en-US', 'connect ja-JP',
        'open ko-KR', 'open en-US', 'open ja-JP',
        'connect audio', 'open audio',
        'audio.status capturing',
      ]);
      // The engine approval names the Broadcast, on an open `/v1/audio`.
      expect(h.microphone.authorizations.single, (h.audioSocket, true));
      expect((h.microphone.authorizedSession, h.microphone.authorizedWith), ('broadcast-1', 'token-1'));

      expect(h.state, (SessionPhase.recording, null));
      expect(h.snapshot.broadcastId, 'broadcast-1');
      expect(h.snapshot.captionConnections, {'ko-KR': open, 'en-US': open, 'ja-JP': open});
      expect(h.snapshot.audioConnection, open);
      expect(h.microphone.capturing, isTrue);
    });

    sessionTest('refuses languages that a Broadcast in this example cannot take, before any request', (h) {
      for (final (captions, message) in [
        (<String>[], 'Select one to 5 caption languages.'),
        (['en-US', 'ja-JP', 'zh-CN', 'vi-VN', 'es-ES', 'fr-FR'], 'Select one to 5 caption languages.'),
        (['en-US', 'ko-KR'], 'A caption language must differ from the source language.'),
        (['en-US', 'en-US'], 'Select each caption language once.'),
      ]) {
        expect(
          () => h.session.start(StartBroadcastInput(sourceLanguage: 'ko-KR', captionLanguages: captions)),
          throwsA(isA<ArgumentError>().having((error) => error.message, 'message', message)),
        );
      }
      h.flush();
      expect(h.requests, isEmpty);
      expect(h.state, (SessionPhase.idle, null));
    });

    sessionTest('fails the start and ends the Broadcast when the server refuses a caption socket', (h) {
      h.onConnect = (socket) {
        if (Harness.label(socket) != 'ja-JP') return h.accept(socket);
        socket.receive(systemError(1008, 'language_not_in_broadcast', 'ja-JP is not a language of this broadcast.'));
        socket.serverClose(1008, 'language_not_in_broadcast');
      };
      h.start();

      expect(h.state, (SessionPhase.error, 'ja-JP is not a language of this broadcast. (language_not_in_broadcast)'));
      // No audio without every caption socket.
      expect(h.sockets.where((socket) => socket.kind == SocketKind.audio), isEmpty);
      expect(h.sockets.every((socket) => socket.closed && socket.detached), isTrue);
      expect(h.microphone.started, isFalse);
      expect(h.paths.last, endPath);
    });

    sessionTest('shows the error when the Broadcast cannot be created, and has nothing to end', (h) {
      h.createStatus = 400;
      h.start();

      expect(h.state, (SessionPhase.error, 'Invalid languages.'));
      expect(h.sockets, isEmpty);
      expect(h.paths, [createPath]);
      expect(h.microphone.started, isFalse);
    });
  });

  group('captions', () {
    sessionTest('shows the transcript and each translation under its own language, previews until the finals', (h) {
      h.start();
      h.captions('ko-KR').receive(caption('transcript.preview', 'ko-KR', 0, '안녕하세요, 저녁'));
      h.captions('en-US').receive(caption('translation.preview', 'en-US', 0, 'Good evening'));
      h.flush();
      expect(h.lines('ko-KR'), [(0, '안녕하세요, 저녁', false)]);
      expect(h.lines('en-US'), [(0, 'Good evening', false)]);

      h.captions('ko-KR').receive(caption('transcript.final', 'ko-KR', 0, '안녕하세요, 저녁 뉴스입니다.'));
      h.captions('en-US').receive(caption('translation.final', 'en-US', 0, 'Good evening, this is the evening news.'));
      // A preview that arrives after its final is out of date.
      h.captions('en-US').receive(caption('translation.preview', 'en-US', 0, 'Good evening'));
      // Finals of different utterances arrive as they finish; the lines stay in order.
      h.captions('ja-JP').receive(caption('translation.final', 'ja-JP', 1, '天気です。'));
      h.captions('ja-JP').receive(caption('translation.final', 'ja-JP', 0, 'こんばんは。'));
      h.flush();

      expect(h.lines('ko-KR'), [(0, '안녕하세요, 저녁 뉴스입니다.', true)]);
      expect(h.lines('en-US'), [(0, 'Good evening, this is the evening news.', true)]);
      expect(h.lines('ja-JP'), [(0, 'こんばんは。', true), (1, '天気です。', true)]);
    });
  });

  group('audio', () {
    sessionTest('sends capturing first, then each speech gate transition of the SDK VAD before the audio it starts at', (h) {
      h.start();
      h.microphone.emit();
      h.microphone.emit(gateEvent: 'speech_gate_opened');
      h.microphone.emit();
      h.microphone.emit(gateEvent: 'speech_gate_closed');

      expect(h.audioSocket.sent.map(FakeSocket.describe), [
        'audio.status capturing', 'audio frame', 'audio.status capturing', 'audio frame', 'audio frame',
        'audio.status capturing', 'audio frame',
      ]);
      expect(Harness.statusesOf(h.audioSocket), [
        (0, 'capturing', null),
        (320, 'capturing', 'speech_gate_opened'),
        (960, 'capturing', 'speech_gate_closed'),
      ]);
      // The caption sockets only receive.
      for (final language in ['ko-KR', 'en-US', 'ja-JP']) {
        expect(h.captions(language).sent, isEmpty);
      }
    });

    sessionTest('Pause closes an open speech gate and sends paused; Resume sends capturing', (h) {
      h.start();
      h.microphone.emit(gateEvent: 'speech_gate_opened');
      h.session.pause();
      h.flush();

      expect(h.state, (SessionPhase.paused, null));
      expect(h.microphone.capturing, isFalse);
      expect(Harness.statusesOf(h.audioSocket).skip(1), [
        (0, 'capturing', 'speech_gate_opened'),
        (320, 'capturing', 'speech_gate_closed'),
        (320, 'paused', null),
      ]);
      // Nothing goes out while paused, and the caption sockets stay open.
      h.microphone.emit();
      expect(h.audioSocket.sent.whereType<List<int>>(), hasLength(1));
      expect(h.snapshot.captionConnections.values, everyElement(open));

      h.session.resume();
      h.flush();
      expect(h.state, (SessionPhase.recording, null));
      expect(h.microphone.capturing, isTrue);
      expect(Harness.statusesOf(h.audioSocket).last, (320, 'capturing', null));
    });
  });

  group('stop', () {
    sessionTest('sends idle, waits for the last translation, ends the Broadcast and then waits for broadcast.ended', (h) {
      h.start();
      h.microphone.emit(gateEvent: 'speech_gate_opened');
      h.captions('ko-KR').receive(caption('transcript.final', 'ko-KR', 0, '안녕하세요.'));
      h.captions('en-US').receive(caption('translation.final', 'en-US', 0, 'Hello.'));
      final stopped = h.completion(h.session.stop());
      h.flush();

      expect(h.state, (SessionPhase.stopping, null));
      expect(Harness.statusesOf(h.audioSocket).skip(2), [(320, 'capturing', 'speech_gate_closed'), (320, 'idle', null)]);
      // ja-JP still lacks the translation of the utterance the others show.
      expect(h.paths, isNot(contains(endPath)));

      h.captions('ja-JP').receive(caption('translation.final', 'ja-JP', 0, 'こんにちは。'));
      h.flush();
      // `/v1/audio` closes before `POST /end`, the caption sockets after their `broadcast.ended`.
      expect(h.timeline.skip(h.timeline.indexOf('audio close')), [
        'audio close', 'POST $endPath', 'result close', 'result close', 'result close',
      ]);
      expect(h.state, (SessionPhase.ended, null));
      expect(stopped(), isTrue);
      expect(h.snapshot.captionConnections.values, everyElement(closed));
      expect(h.lines('ja-JP'), [(0, 'こんにちは。', true)]);
      expect(h.microphone.started, isFalse);
    });

    sessionTest('waits two seconds at most for a final that does not come', (h) {
      h.start();
      h.captions('ko-KR').receive(caption('transcript.final', 'ko-KR', 0, '안녕하세요.'));
      h.session.stop();
      h.async.elapse(const Duration(seconds: 2) - oneMs);
      expect(h.paths, isNot(contains(endPath)));
      h.async.elapse(oneMs);
      expect(h.paths.last, endPath);
      expect(h.state, (SessionPhase.ended, null));
    });
  });

  group('reconnect', () {
    sessionTest('reopens a caption socket after its last final and keeps recording meanwhile', (h) {
      h.start();
      final english = h.captions('en-US');
      english.receive(caption('translation.final', 'en-US', 0, 'One.'));
      english.receive(caption('translation.final', 'en-US', 1, 'Two.'));
      english.receive(caption('translation.preview', 'en-US', 2, 'Thr'));
      english.serverClose(1006);
      h.flush();

      expect(h.state, (SessionPhase.recording, null));
      expect(h.snapshot.captionConnections['en-US'], closed);
      expect(h.microphone.capturing, isTrue);
      h.microphone.emit();
      expect(h.audioSocket.sent.whereType<List<int>>(), hasLength(1));

      final reopened = h.reopenedAfter(const Duration(seconds: 1));
      expect(
        reopened.url,
        'wss://example.test/v1/broadcasts/broadcast-1/results/en-US?include_preview=true&include_tts=false&after_order_seq=1',
      );
      // The token is still valid.
      expect(reopened.headers['Authorization'], 'Bearer token-1');
      expect(h.snapshot.captionConnections['en-US'], open);
      // The stored final arrives again and replaces the preview.
      reopened.receive(caption('translation.final', 'en-US', 2, 'Three.'));
      h.flush();
      expect(h.lines('en-US'), [(0, 'One.', true), (1, 'Two.', true), (2, 'Three.', true)]);
    });

    sessionTest('reopens /v1/audio with a new engine approval, counting samples from 0 again', (h) {
      h.start();
      h.microphone.emit();
      h.microphone.emit();
      final first = h.audioSocket;
      first.serverClose(1011, 'internal_error');
      h.flush();

      expect(h.state, (SessionPhase.reconnecting, null));
      expect(h.microphone.capturing, isFalse);

      final reopened = h.reopenedAfter(const Duration(seconds: 1));
      h.flush();
      expect(reopened.kind, SocketKind.audio);
      expect(h.microphone.authorizations.map((authorization) => authorization.$1), [first, reopened]);
      expect(h.state, (SessionPhase.recording, null));
      expect(h.microphone.capturing, isTrue);
      h.microphone.emit();
      expect(Harness.statusesOf(reopened), [(0, 'capturing', null)]);
      expect(reopened.sent.map(FakeSocket.describe), ['audio.status capturing', 'audio frame']);
      // The caption sockets were not touched.
      expect(h.sockets.where((socket) => socket.kind == SocketKind.result), hasLength(3));
    });

    sessionTest('gets a new token for a reconnect once the first one is about to expire', (h) {
      h.start();
      h.async.elapse(const Duration(minutes: 14));
      h.captions('ko-KR').serverClose(1012);

      h.async.elapse(const Duration(seconds: 2));
      expect(h.paths.where((path) => path == tokenPath), hasLength(2));
      expect(h.captions('ko-KR').headers['Authorization'], 'Bearer token-2');
      expect(h.snapshot.captionConnections['ko-KR'], open);
    });
  });

  group('when the Broadcast ends or is refused', () {
    sessionTest('shows the Broadcast as ended when the server ends it, without POST /end', (h) {
      h.start();
      h.captions('en-US').receive({'type': 'broadcast.ended', 'data': {'broadcast_id': 'broadcast-1'}});
      h.flush();

      expect(h.state, (SessionPhase.ended, null));
      expect(h.paths, isNot(contains(endPath)));
      expect(h.sockets.every((socket) => socket.closed && socket.detached), isTrue);
      expect(h.microphone.started, isFalse);
    });

    sessionTest('leaves the Broadcast open when another device takes over its audio', (h) {
      h.start();
      h.audioSocket.serverClose(1008, 'audio_connection_replaced');
      h.flush();

      expect(h.state, (SessionPhase.error, 'Another device or tab took over the audio of this session.'));
      expect(h.paths, isNot(contains(endPath)));
    });

    sessionTest('stops with the reason when /v1/audio is refused, and ends the Broadcast', (h) {
      h.start();
      h.audioSocket.receive(systemError(1008, 'auth_failed', 'Authentication failed.'));
      h.audioSocket.serverClose(1008, 'auth_failed');
      h.flush();

      expect(h.state, (SessionPhase.error, 'Authentication failed. (auth_failed)'));
      expect(h.paths.last, endPath);
      expect(h.snapshot.captionConnections.values, everyElement(closed));
      expect(h.microphone.started, isFalse);
    });
  });
}
