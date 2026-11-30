import 'package:http/http.dart' as http;

import 'conversation_api.dart';
import 'http_client.dart';

/// The API takes up to 30 caption languages. This example offers five.
const maxCaptionLanguages = 5;

class StartBroadcastInput {
  const StartBroadcastInput({required this.sourceLanguage, required this.captionLanguages, this.clientVad = true});

  /// The language the speaker uses. A Broadcast cannot change it.
  final String sourceLanguage;

  /// The languages to translate into: one to [maxCaptionLanguages], none of them the source.
  final List<String> captionLanguages;

  /// The app's VAD marks the end of each utterance (`client_vad`).
  final bool clientVad;
}

/// Why [input] cannot start a Broadcast, or null when it can.
String? broadcastInputProblem(StartBroadcastInput input) {
  final captions = input.captionLanguages;
  if (input.sourceLanguage.isEmpty) return 'Select a source language.';
  if (captions.isEmpty || captions.length > maxCaptionLanguages) {
    return 'Select one to $maxCaptionLanguages caption languages.';
  }
  if (captions.contains(input.sourceLanguage)) return 'A caption language must differ from the source language.';
  if (captions.toSet().length != captions.length) return 'Select each caption language once.';
  return null;
}

/// Creates a Broadcast with all it needs: its languages, and whether the app's VAD marks the end of
/// each utterance. Unlike a Conversation, no settings call follows.
Future<String> createBroadcast(RealtimeEndpoints endpoints, StartBroadcastInput input, {http.Client? client}) async {
  final response = await postJson(
    '${endpoints.apiBaseUrl}/v1/broadcasts',
    body: {
      'source_languages': [input.sourceLanguage],
      'target_languages': input.captionLanguages,
      'transcription': {'client_vad': input.clientVad},
    },
    client: client,
  );
  final broadcastId = response is Map ? response['broadcast_id'] : null;
  if (broadcastId is! String || broadcastId.isEmpty) throw StateError('Broadcast response is missing broadcast_id.');
  return broadcastId;
}

/// Completes once the Broadcast is over, whether or not this call was the one that ended it.
Future<void> endBroadcast(RealtimeEndpoints endpoints, String broadcastId, {http.Client? client}) async {
  try {
    await postJson(
      '${endpoints.apiBaseUrl}/v1/broadcasts/${Uri.encodeComponent(broadcastId)}/end',
      retryNetworkFailure: true,
      client: client,
    );
  } on RealtimeApiError catch (error) {
    // 410: already ended. 404: gone, so it can no longer be ended.
    if (error.status == 410 || error.status == 404) return;
    rethrow;
  }
}

/// The captions of one language: the transcript for the source language, a translation for the
/// others. [afterOrderSeq] is the last `order_seq` whose final this client has; the server first
/// sends the finals stored after it. Without it the server sends only live captions.
String buildCaptionWebSocketUrl(RealtimeEndpoints endpoints, String broadcastId, String language, [int? afterOrderSeq]) {
  final url =
      '${endpoints.websocketBaseUrl}/v1/broadcasts/${Uri.encodeComponent(broadcastId)}/results/'
      '${Uri.encodeComponent(language)}?include_preview=true&include_tts=false';
  return afterOrderSeq == null ? url : '$url&after_order_seq=$afterOrderSeq';
}

String buildBroadcastAudioWebSocketUrl(RealtimeEndpoints endpoints, String broadcastId) {
  return '${endpoints.websocketBaseUrl}/v1/audio?broadcast_id=${Uri.encodeComponent(broadcastId)}&audio_format=opus';
}
