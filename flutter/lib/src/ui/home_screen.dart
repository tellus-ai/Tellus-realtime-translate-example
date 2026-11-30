import 'package:material_ui/material_ui.dart';

import 'broadcast_example.dart';
import 'styles.dart';
import 'translation_example.dart';

/// The first screen: the two modes of this example. Leaving a mode's screen stops its session.
class HomeScreen extends StatelessWidget {
  const HomeScreen({super.key});

  static void _open(BuildContext context, String title, Widget screen) {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => Scaffold(
          appBar: AppBar(title: Text(title), backgroundColor: AppColors.background),
          body: screen,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AppColors.background,
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'TELLUS REALTIME SPEECH',
                style: TextStyle(color: AppColors.muted, fontSize: 11, fontWeight: FontWeight.w700, letterSpacing: 1.5),
              ),
              const SizedBox(height: 8),
              const Text(
                'Realtime Speech Examples',
                style: TextStyle(color: AppColors.heading, fontSize: 30, fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 20),
              _ModeCard(
                title: 'Conversation',
                description: 'Two languages: each utterance with its translation.',
                onTap: () => _open(context, 'Conversation', const TranslationExample()),
              ),
              _ModeCard(
                title: 'Broadcast captions',
                description: 'One speaker, captions in up to five languages.',
                onTap: () => _open(context, 'Broadcast captions', const BroadcastExample()),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ModeCard extends StatelessWidget {
  const _ModeCard({required this.title, required this.description, required this.onTap});

  final String title;
  final String description;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Card(
      color: Colors.white,
      elevation: 0,
      margin: const EdgeInsets.only(top: 12),
      child: ListTile(
        title: Text(title, style: const TextStyle(color: AppColors.heading, fontWeight: FontWeight.w700)),
        subtitle: Text(description),
        trailing: const Icon(Icons.chevron_right),
        onTap: onTap,
      ),
    );
  }
}
