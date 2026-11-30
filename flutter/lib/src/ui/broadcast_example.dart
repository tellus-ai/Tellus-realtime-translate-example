import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../api/broadcast_api.dart';
import '../api/conversation_api.dart';
import '../audio/native_microphone.dart';
import '../config/realtime_speech_config.dart';
import '../realtime/broadcast_session.dart';
import '../realtime/realtime_translation_session.dart' show errorText;
import '../realtime/types.dart';
import 'caption_list.dart';
import 'connection_status.dart';
import 'denoise_control.dart';
import 'language_chips.dart';
import 'styles.dart';

// No session is running: Start is possible.
const _stoppedPhases = {SessionPhase.idle, SessionPhase.ended, SessionPhase.error};
// The session is starting or stopping: Stop and the denoise switch have to wait.
const _busyPhases = {SessionPhase.creating, SessionPhase.configuring, SessionPhase.connecting, SessionPhase.stopping};

/// The broadcast mode: one source language, up to five caption languages, and the captions of
/// each language.
class BroadcastExample extends StatefulWidget {
  const BroadcastExample({super.key, this.session});

  /// Widget tests pass a session that does not use the native SDK. The screen creates its own.
  final BroadcastSession? session;

  @override
  State<BroadcastExample> createState() => _BroadcastExampleState();
}

class _BroadcastExampleState extends State<BroadcastExample> {
  // One session for the lifetime of the screen. Each Start opens a new Broadcast in it.
  late final BroadcastSession _session =
      widget.session ??
      BroadcastSession(
        RealtimeEndpoints(
          apiBaseUrl: RealtimeSpeechConfig.apiBaseUrl,
          websocketBaseUrl: RealtimeSpeechConfig.websocketBaseUrl,
          appOrigin: RealtimeSpeechConfig.appOrigin,
        ),
        NativeMicrophone(denoiseEnabled: RealtimeSpeechConfig.denoiseInitiallyEnabled),
      );
  late final void Function() _unsubscribe;
  late final AppLifecycleListener _lifecycleListener;

  String _sourceLanguage = 'ko-KR';
  final _captionLanguages = {'en-US', 'ja-JP'};
  // The language whose captions are shown. Null shows the first caption language.
  String? _shownLanguage;
  String? _startError;

  @override
  void initState() {
    super.initState();
    _unsubscribe = _session.subscribe(() => setState(() {}));
    // The microphone does not keep capturing in the background, so the session pauses with the app.
    _lifecycleListener = AppLifecycleListener(
      onStateChange: (state) {
        final phase = _session.snapshot.phase;
        if (state != AppLifecycleState.resumed && (phase == SessionPhase.recording || phase == SessionPhase.reconnecting)) {
          unawaited(_session.pause());
        }
      },
    );
  }

  @override
  void dispose() {
    _lifecycleListener.dispose();
    _unsubscribe();
    unawaited(_session.stop());
    super.dispose();
  }

  /// The source language cannot be a caption language as well.
  void _selectSource(String code) {
    setState(() {
      _sourceLanguage = code;
      _captionLanguages.remove(code);
    });
  }

  void _toggleCaption(String code) {
    setState(() {
      if (!_captionLanguages.remove(code)) _captionLanguages.add(code);
    });
  }

  bool _canSelectCaption(String code) {
    return code != _sourceLanguage && (_captionLanguages.contains(code) || _captionLanguages.length < maxCaptionLanguages);
  }

  Future<void> _start() async {
    setState(() {
      _startError = null;
      _shownLanguage = null;
    });
    try {
      await _session.start(
        StartBroadcastInput(
          sourceLanguage: _sourceLanguage,
          // In the order of the language list, whatever the order of the taps.
          captionLanguages: [for (final code in supportedLanguages.keys) if (_captionLanguages.contains(code)) code],
          clientVad: RealtimeSpeechConfig.clientVad,
        ),
      );
    } catch (error) {
      // start() throws only for input it rejects. Failures after that are in the snapshot.
      if (mounted) setState(() => _startError = errorText(error));
    }
  }

  @override
  Widget build(BuildContext context) {
    final snapshot = _session.snapshot;
    final phase = snapshot.phase;
    final active = !_stoppedPhases.contains(phase);
    final busy = _busyPhases.contains(phase);
    final error = _startError ?? snapshot.error;
    // The source language first, then the caption languages of the last Start.
    final languages = snapshot.captions.keys.toList();
    final shown = languages.contains(_shownLanguage) ? _shownLanguage : languages.skip(1).firstOrNull;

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
                'Broadcast Captions Example',
                style: TextStyle(color: AppColors.heading, fontSize: 30, fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 8),
              const Text(
                'One speaker, captions in up to five languages. Replace the widgets in this area to apply your own design.',
                style: TextStyle(color: AppColors.muted, height: 1.5),
              ),
              if (!RealtimeSpeechConfig.apiKeyConfigured)
                const ErrorText('Set API_KEY in flutter/.env and restart npm start.'),

              LanguageChips(
                label: 'Source Language',
                selected: {_sourceLanguage},
                enabled: !active,
                onSelected: _selectSource,
              ),
              LanguageChips(
                label: 'Caption Languages (${_captionLanguages.length}/$maxCaptionLanguages)',
                selected: _captionLanguages,
                enabled: !active,
                onSelected: _toggleCaption,
                canSelect: _canSelectCaption,
              ),
              DenoiseToggle(
                snapshot: snapshot.denoise,
                disabled: busy || phase == SessionPhase.reconnecting,
                onChanged: (enabled) => unawaited(_session.setDenoiseEnabled(enabled)),
              ),

              const SizedBox(height: 24),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  FilledButton(
                    onPressed: active ||
                            !RealtimeSpeechConfig.apiKeyConfigured ||
                            snapshot.denoise.updating ||
                            _captionLanguages.isEmpty
                        ? null
                        : _start,
                    child: const Text('Start'),
                  ),
                  if (phase == SessionPhase.recording)
                    FilledButton(onPressed: () => unawaited(_session.pause()), child: const Text('Pause'))
                  else
                    FilledButton(
                      onPressed: phase == SessionPhase.paused ? () => unawaited(_session.resume()) : null,
                      child: const Text('Resume'),
                    ),
                  FilledButton(
                    style: FilledButton.styleFrom(backgroundColor: AppColors.danger),
                    onPressed: !active || busy ? null : () => unawaited(_session.stop()),
                    child: const Text('Stop'),
                  ),
                ],
              ),

              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    ConnectionChip(label: 'Audio', status: snapshot.audioConnection),
                    for (final MapEntry(key: language, value: status) in snapshot.captionConnections.entries)
                      ConnectionChip(label: language, status: status),
                  ],
                ),
              ),
              StatusText('Status: ${phase.name}'),
              DenoiseStatus(snapshot: snapshot.denoise),
              if (error != null) ErrorText(error),

              // One tab per language: the transcript of the source language, then each translation.
              if (languages.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 18),
                  child: Wrap(
                    spacing: 8,
                    children: [
                      for (final language in languages)
                        ChoiceChip(
                          label: Text(language == languages.first ? '$language (source)' : language),
                          selected: language == shown,
                          showCheckmark: false,
                          onSelected: (_) => setState(() => _shownLanguage = language),
                        ),
                    ],
                  ),
                ),
              CaptionList(lines: snapshot.captions[shown] ?? const []),
            ],
          ),
        ),
      ),
    );
  }
}
