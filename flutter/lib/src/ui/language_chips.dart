import 'package:material_ui/material_ui.dart';

import 'styles.dart';

/// The languages of this example, with the name on their chip.
const supportedLanguages = {
  'ko-KR': '한국어 (Korean)',
  'en-US': 'English',
  'zh-CN': '中文 (Chinese)',
  'ja-JP': '日本語 (Japanese)',
  'vi-VN': 'Tiếng Việt (Vietnamese)',
  'ru-RU': 'Русский (Russian)',
  'de-DE': 'Deutsch (German)',
  'th-TH': 'ไทย (Thai)',
  'pl-PL': 'Polski (Polish)',
  'es-ES': 'Español (Spanish)',
  'fr-FR': 'Français (French)',
};

/// A labelled row with a chip per language. [selected] holds one code for a single choice, or
/// several for the caption languages of a Broadcast. [canSelect] turns off the chips that cannot
/// be picked right now.
class LanguageChips extends StatelessWidget {
  const LanguageChips({
    super.key,
    required this.label,
    required this.selected,
    required this.enabled,
    required this.onSelected,
    this.canSelect,
  });

  final String label;
  final Set<String> selected;
  final bool enabled;
  final ValueChanged<String> onSelected;
  final bool Function(String code)? canSelect;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(top: 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: const TextStyle(color: AppColors.label, fontSize: 13, fontWeight: FontWeight.w700)),
          const SizedBox(height: 7),
          Wrap(
            spacing: 8,
            children: [
              for (final MapEntry(key: code, value: name) in supportedLanguages.entries)
                ChoiceChip(
                  label: Text(name),
                  selected: selected.contains(code),
                  showCheckmark: false,
                  onSelected: enabled && (canSelect?.call(code) ?? true) ? (_) => onSelected(code) : null,
                ),
            ],
          ),
        ],
      ),
    );
  }
}
