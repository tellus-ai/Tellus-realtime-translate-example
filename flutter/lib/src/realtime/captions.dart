import 'types.dart';

/// One utterance in the captions of one language.
class CaptionLine {
  const CaptionLine({required this.orderSeq, required this.text, required this.isFinal});

  final int orderSeq;
  final String text;
  final bool isFinal;
}

/// Returns [lines] with [event] applied, sorted by `order_seq`. [lines] itself is not changed. A
/// caption socket carries one language, so the event is either the transcript or the translation
/// of its utterance.
List<CaptionLine> applyCaptionEvent(List<CaptionLine> lines, ResultEvent event) {
  final current = lines.where((line) => line.orderSeq == event.orderSeq).firstOrNull;
  final isFinal = event.eventType == ResultEventType.transcriptFinal || event.eventType == ResultEventType.translationFinal;
  // A final stands: a preview of the same `order_seq` that arrives after it is out of date.
  if (current != null && current.isFinal && !isFinal) return lines;
  final line = CaptionLine(orderSeq: event.orderSeq, text: event.text.trim(), isFinal: isFinal);
  return [...lines.where((item) => item.orderSeq != event.orderSeq), line]..sort((a, b) => a.orderSeq.compareTo(b.orderSeq));
}

/// The `after_order_seq` of a new caption socket: the last `order_seq` before the first preview.
/// The server sends the finals stored after it again, so a final missed while the socket was
/// closed still arrives. Null when there is no final yet.
int? lastFinalOrderSeq(List<CaptionLine> lines) {
  int? last;
  for (final line in lines) {
    if (!line.isFinal) break;
    last = line.orderSeq;
  }
  return last;
}

/// True while [lines] lack the final of one of [orderSeqs], the utterances that any language of
/// the Broadcast has shown so far.
bool awaitsCaptionFinal(List<CaptionLine> lines, Set<int> orderSeqs) {
  final finals = {for (final line in lines) if (line.isFinal) line.orderSeq};
  return !finals.containsAll(orderSeqs);
}
