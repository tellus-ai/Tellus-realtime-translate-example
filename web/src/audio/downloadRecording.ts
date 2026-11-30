import type { AudioRecordingFile } from './OggOpusRecording';

export async function downloadRecording(recording: AudioRecordingFile): Promise<string> {
  const response = await fetch(`/__tellus/recordings/${encodeURIComponent(recording.fileName)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/ogg', 'X-Tellus-Recording-Download': '1' },
    body: recording.data,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.message || 'Could not save to ~/download. Check that the local development server is running.');
  }
  const result = await response.json();
  return result.path;
}
