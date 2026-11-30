import { devServerOrigin } from '../config/exampleServer';
import type { AudioRecordingFile } from './OggOpusRecording';

export async function downloadRecording(recording: AudioRecordingFile): Promise<string> {
  const serverUrl = devServerOrigin();
  if (!serverUrl) throw new Error('Connect to the local Expo development server to save to ~/download on the Mac.');
  const response = await fetch(`${serverUrl}/__tellus/recordings/${encodeURIComponent(recording.fileName)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/ogg', 'X-Tellus-Recording-Download': '1' },
    body: recording.data,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.message || 'Could not save to ~/download. Check the Expo development server on the Mac.');
  }
  const result = await response.json();
  return result.path;
}
