import { readEnv } from './env.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const env = readEnv();
const baseUrl = env.TELLUS_AUDIO_DOWNLOAD_BASE_URL?.trim()
  || env.REALTIME_SPEECH_HTTP_URL?.trim()
  || 'https://public.speech.tellus.ai.kr';
const installationToken = env.TELLUS_AUDIO_ENGINE_TOKEN;
const platform = env.TELLUS_AUDIO_ENGINE_PLATFORM?.trim();

try {
  if (!installationToken) throw new Error('Set TELLUS_AUDIO_ENGINE_TOKEN to your Tellus-issued installation token in flutter/.env. API_KEY is the runtime API key from the Tellus API Console.');
  if (platform && platform !== 'ios' && platform !== 'android') throw new Error('Set TELLUS_AUDIO_ENGINE_PLATFORM to ios or android, or leave it empty for both.');
  // The installer reads the two values from its environment. `.env` is merged here, so the process
  // environment still wins and the REALTIME_SPEECH_HTTP_URL fallback applies.
  const setupEnv = { ...process.env, TELLUS_AUDIO_ENGINE_TOKEN: installationToken, TELLUS_AUDIO_DOWNLOAD_BASE_URL: baseUrl };
  const platformArgs = platform ? ['--platform', platform] : [];
  // `tellus_audio_sdk` is a git dependency (pubspec.yaml), so `flutter pub get` fetches the plugin,
  // and the plugin's own installer puts the native engine into it.
  for (const [command, ...args] of [
    ['flutter', 'pub', 'get'],
    ['dart', 'run', 'tellus_audio_sdk:install', ...platformArgs],
    ['dart', 'run', 'tellus_audio_sdk:check', ...platformArgs],
  ]) {
    const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env: setupEnv });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    if (process.exitCode !== 0) break;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'SDK setup failed.');
  process.exitCode = Number.isInteger(error.status) && error.status > 0 ? error.status : 1;
}
