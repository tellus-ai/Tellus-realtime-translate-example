import 'package:material_ui/material_ui.dart';

import '../realtime/captions.dart';
import 'styles.dart';

/// The captions of one language, one card per utterance.
class CaptionList extends StatelessWidget {
  const CaptionList({super.key, required this.lines});

  final List<CaptionLine> lines;

  @override
  Widget build(BuildContext context) {
    if (lines.isEmpty) {
      return Container(
        width: double.infinity,
        margin: const EdgeInsets.only(top: 20),
        padding: const EdgeInsets.all(32),
        decoration: BoxDecoration(
          border: Border.all(color: const Color(0xFFB8C2CE)),
          borderRadius: BorderRadius.circular(12),
        ),
        child: const Text(
          'Start speaking to see the captions here.',
          textAlign: TextAlign.center,
          style: TextStyle(color: Color(0xFF65758A)),
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 20),
      child: Column(
        spacing: 12,
        children: [
          for (final line in lines)
            Opacity(
              key: ValueKey(line.orderSeq),
              // Preview text is dimmed until the final text replaces it.
              opacity: line.isFinal ? 1 : 0.6,
              child: Container(
                width: double.infinity,
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(12)),
                child: Text(line.text, style: const TextStyle(color: AppColors.heading, fontSize: 17, height: 1.5)),
              ),
            ),
        ],
      ),
    );
  }
}
