import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:tellus_flutter_example/main.dart';
import 'package:tellus_flutter_example/src/realtime/broadcast_session.dart';
import 'package:tellus_flutter_example/src/realtime/captions.dart';
import 'package:tellus_flutter_example/src/realtime/realtime_translation_session.dart';
import 'package:tellus_flutter_example/src/realtime/types.dart';
import 'package:tellus_flutter_example/src/ui/broadcast_example.dart';
import 'package:tellus_flutter_example/src/ui/language_chips.dart';
import 'package:tellus_flutter_example/src/ui/translation_example.dart';

// These tests do not load the native Audio SDK: the app loads it only after Start, and Start is
// never tapped here.

/// A session that stays in one state and counts the calls to [pause].
class _FixedSession implements RealtimeTranslationSession {
  _FixedSession(this.snapshot);

  @override
  final SessionSnapshot snapshot;
  int pauseCalls = 0;

  @override
  void Function() subscribe(void Function() listener) => () {};

  @override
  Future<void> pause() async {
    pauseCalls += 1;
  }

  @override
  Future<void> stop() async {}

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// The broadcast counterpart of [_FixedSession].
class _FixedBroadcastSession implements BroadcastSession {
  _FixedBroadcastSession(this.snapshot);

  @override
  final BroadcastSnapshot snapshot;

  @override
  void Function() subscribe(void Function() listener) => () {};

  @override
  Future<void> stop() async {}

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

bool _enabled(WidgetTester tester, String label) {
  return tester.widget<FilledButton>(find.widgetWithText(FilledButton, label)).onPressed != null;
}

/// The chip of a language in the row whose label starts with [row].
Finder _chip(String row, String language) {
  return find.descendant(
    of: find.ancestor(of: find.textContaining(row), matching: find.byType(LanguageChips)),
    matching: find.widgetWithText(ChoiceChip, language),
  );
}

ChoiceChip _chipOf(WidgetTester tester, Finder chip) => tester.widget<ChoiceChip>(chip);

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.tap(finder);
  await tester.pump();
}

void main() {
  testWidgets('opens the Conversation from the home screen, with Start disabled until an API key is configured', (tester) async {
    // `flutter test` passes no --dart-define, so the API key counts as not configured.
    await tester.pumpWidget(const TranslationApp());
    await tester.tap(find.text('대화 (Conversation)'));
    await tester.pumpAndSettle();

    expect(find.text('Realtime Translation Example'), findsOneWidget);
    expect(find.text('Set API_KEY in flutter/.env and restart npm start.'), findsOneWidget);
    // Once as a source language and once as a target language.
    expect(find.widgetWithText(ChoiceChip, 'English'), findsNWidgets(2));
    expect(find.text('Noise Reduction (Denoise)'), findsOneWidget);
    expect(find.text('Status: idle'), findsOneWidget);
    for (final label in ['Start', 'Resume', 'Stop', 'Download Audio']) {
      expect(_enabled(tester, label), isFalse, reason: label);
    }
  });

  testWidgets('while recording, shows Pause, Stop and the translation, and pauses with the app', (tester) async {
    final session = _FixedSession(
      const SessionSnapshot(
        phase: SessionPhase.recording,
        resultConnection: ConnectionStatus.open,
        audioConnection: ConnectionStatus.open,
        rows: [
          TranslationRow(
            orderSeq: 1,
            sourceLanguage: 'ko-KR',
            source: TranslationText(text: '안녕하세요', isFinal: true),
            translations: {'en-US': TranslationText(text: 'Hello', isFinal: false)},
          ),
        ],
      ),
    );
    await tester.pumpWidget(MaterialApp(home: TranslationExample(session: session)));

    expect(find.text('Status: recording'), findsOneWidget);
    expect(find.text('Audio: open'), findsOneWidget);
    expect(find.text('Resume'), findsNothing);
    expect(_enabled(tester, 'Pause'), isTrue);
    expect(_enabled(tester, 'Stop'), isTrue);
    expect(_enabled(tester, 'Start'), isFalse);
    expect(find.text('안녕하세요'), findsOneWidget);
    expect(find.text('Hello'), findsOneWidget);

    // The app leaves the foreground.
    addTearDown(() => tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed));
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    expect(session.pauseCalls, 1);
  });

  testWidgets('shows the two modes and comes back from the Broadcast screen', (tester) async {
    await tester.pumpWidget(const TranslationApp());
    expect(find.text('대화 (Conversation)'), findsOneWidget);
    expect(find.text('방송 자막 (Broadcast)'), findsOneWidget);

    await tester.tap(find.text('방송 자막 (Broadcast)'));
    await tester.pumpAndSettle();
    expect(find.text('Broadcast Captions Example'), findsOneWidget);
    expect(find.text('Set API_KEY in flutter/.env and restart npm start.'), findsOneWidget);
    expect(find.text('Noise Reduction (Denoise)'), findsOneWidget);
    expect(find.text('Status: idle'), findsOneWidget);
    for (final label in ['Start', 'Resume', 'Stop']) {
      expect(_enabled(tester, label), isFalse, reason: label);
    }

    await tester.tap(find.byType(BackButton));
    await tester.pumpAndSettle();
    expect(find.text('Realtime Speech Examples'), findsOneWidget);
  });

  testWidgets('broadcast: one source language and one to five other caption languages', (tester) async {
    await tester.pumpWidget(const MaterialApp(home: BroadcastExample()));
    expect(find.text('Caption Languages (2/5)'), findsOneWidget);
    // The source language cannot be a caption language.
    expect(_chipOf(tester, _chip('Caption', '한국어 (Korean)')).onSelected, isNull);

    // A caption language that becomes the source leaves the captions.
    await _tap(tester, _chip('Source', 'English'));
    expect(find.text('Caption Languages (1/5)'), findsOneWidget);
    expect(_chipOf(tester, _chip('Caption', 'English')).selected, isFalse);
    expect(_chipOf(tester, _chip('Caption', 'English')).onSelected, isNull);
    expect(_chipOf(tester, _chip('Caption', '한국어 (Korean)')).onSelected, isNotNull);

    // Five at most: the others are off until one is removed.
    for (final language in ['한국어 (Korean)', '中文 (Chinese)', 'Tiếng Việt (Vietnamese)', 'Español (Spanish)']) {
      await _tap(tester, _chip('Caption', language));
    }
    expect(find.text('Caption Languages (5/5)'), findsOneWidget);
    expect(_chipOf(tester, _chip('Caption', 'Français (French)')).onSelected, isNull);
    await _tap(tester, _chip('Caption', '日本語 (Japanese)'));
    expect(find.text('Caption Languages (4/5)'), findsOneWidget);
    expect(_chipOf(tester, _chip('Caption', 'Français (French)')).onSelected, isNotNull);
  });

  testWidgets('broadcast: while recording, shows every connection and the captions of the chosen language', (tester) async {
    final session = _FixedBroadcastSession(
      const BroadcastSnapshot(
        phase: SessionPhase.recording,
        audioConnection: ConnectionStatus.open,
        captionConnections: {'ko-KR': ConnectionStatus.open, 'en-US': ConnectionStatus.open, 'ja-JP': ConnectionStatus.connecting},
        captions: {
          'ko-KR': [CaptionLine(orderSeq: 0, text: '안녕하세요', isFinal: true)],
          'en-US': [CaptionLine(orderSeq: 0, text: 'Hello', isFinal: false)],
          'ja-JP': [],
        },
      ),
    );
    await tester.pumpWidget(MaterialApp(home: BroadcastExample(session: session)));

    expect(find.text('Status: recording'), findsOneWidget);
    for (final label in ['Audio: open', 'ko-KR: open', 'en-US: open', 'ja-JP: connecting']) {
      expect(find.text(label), findsOneWidget, reason: label);
    }
    expect(_enabled(tester, 'Pause'), isTrue);
    expect(_enabled(tester, 'Stop'), isTrue);
    expect(_enabled(tester, 'Start'), isFalse);
    // The languages of a running Broadcast do not change.
    expect(_chipOf(tester, _chip('Caption', 'Français (French)')).onSelected, isNull);

    // The first caption language shows first, then the tab of another language.
    expect(find.text('Hello'), findsOneWidget);
    expect(find.text('안녕하세요'), findsNothing);
    await _tap(tester, find.widgetWithText(ChoiceChip, 'ko-KR (source)'));
    expect(find.text('안녕하세요'), findsOneWidget);
    expect(find.text('Hello'), findsNothing);
  });
}
