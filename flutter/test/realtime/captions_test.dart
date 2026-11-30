import 'package:flutter_test/flutter_test.dart';
import 'package:tellus_flutter_example/src/realtime/captions.dart';
import 'package:tellus_flutter_example/src/realtime/types.dart';

ResultEvent event(ResultEventType type, int orderSeq, String text) => ResultEvent(
  sessionId: 'b1',
  eventType: type,
  orderSeq: orderSeq,
  text: text,
  sourceLanguage: null,
  targetLanguage: 'en-US',
);

CaptionLine line(int orderSeq, {bool isFinal = true}) => CaptionLine(orderSeq: orderSeq, text: '$orderSeq', isFinal: isFinal);

void main() {
  test('a preview replaces the open line, and a final replaces the preview for good', () {
    var lines = applyCaptionEvent(const [], event(ResultEventType.translationPreview, 4, ' Good '));
    lines = applyCaptionEvent(lines, event(ResultEventType.translationPreview, 4, 'Good evening'));
    expect(lines.map((line) => (line.text, line.isFinal)), [('Good evening', false)]);
    lines = applyCaptionEvent(lines, event(ResultEventType.translationFinal, 4, 'Good evening.'));
    lines = applyCaptionEvent(lines, event(ResultEventType.translationPreview, 4, 'Good'));
    lines = applyCaptionEvent(lines, event(ResultEventType.translationFinal, 2, 'Hello.'));
    expect(lines.map((line) => (line.orderSeq, line.text, line.isFinal)), [(2, 'Hello.', true), (4, 'Good evening.', true)]);
  });

  test('reconnects after the last final before the first preview, or without after_order_seq', () {
    expect(lastFinalOrderSeq(const []), isNull);
    expect(lastFinalOrderSeq([line(0, isFinal: false)]), isNull);
    expect(lastFinalOrderSeq([line(0), line(1), line(2, isFinal: false), line(3)]), 1);
    expect(lastFinalOrderSeq([line(0), line(1)]), 1);
  });

  test('a language awaits the final of every utterance that another language shows', () {
    expect(awaitsCaptionFinal([line(0), line(1)], {0, 1}), isFalse);
    expect(awaitsCaptionFinal([line(0)], {0, 1}), isTrue);
    expect(awaitsCaptionFinal([line(0), line(1, isFinal: false)], {0, 1}), isTrue);
  });
}
