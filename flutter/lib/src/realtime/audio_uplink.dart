import 'dart:convert';

import 'package:tellus_audio_sdk/tellus_audio_sdk.dart';

import 'realtime_socket.dart';

/// What the app sends on `/v1/audio`: each Opus packet of the microphone as one binary frame, and
/// `audio.status` with the microphone state and the speech gate transitions of the Audio SDK's
/// VAD. A Conversation and a Broadcast send the same.
class AudioUplink {
  /// [clientVad] is the `client_vad` that the session saved in its settings.
  AudioUplink({required this.clientVad});

  final bool clientVad;
  int _statusSequence = 0;
  int _sampleCursor = 0;
  bool _gateOpen = false;

  /// A new `/v1/audio` socket counts samples from 0, with a closed speech gate.
  void restart() {
    _sampleCursor = 0;
    _gateOpen = false;
  }

  void sendChunk(RealtimeSocket socket, AudioChunk chunk) {
    // The gate event applies at the first sample of this chunk, so it goes out before the audio.
    final event = chunk.gateEvent;
    if (clientVad && (event == 'speech_gate_opened' || event == 'speech_gate_closed')) {
      _gateOpen = event == 'speech_gate_opened';
      sendStatus(socket, 'capturing', event: event);
    }
    if (chunk.data.isEmpty) return;
    socket.sendBytes(chunk.data);
    _sampleCursor += chunk.sampleCount;
  }

  /// Ends an utterance the app's speech gate left open, before audio stops for Pause or Stop.
  void closeGate(RealtimeSocket? socket) {
    if (!clientVad || !_gateOpen) return;
    _gateOpen = false;
    sendStatus(socket, 'capturing', event: 'speech_gate_closed');
  }

  /// `mic.state` is `capturing`, `paused` or `idle`. `boundary_sample` is the number of samples
  /// sent on this socket so far.
  void sendStatus(RealtimeSocket? socket, String state, {String? event}) {
    if (socket == null || !socket.isOpen) return;
    _statusSequence += 1;
    socket.send(
      jsonEncode({
        'type': 'audio.status',
        'version': 1,
        'status_seq': _statusSequence,
        'boundary_sample': _sampleCursor,
        'mic': {'state': state},
        'vad': {'enabled': clientVad, 'event': ?event},
      }),
    );
  }
}
