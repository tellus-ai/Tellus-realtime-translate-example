import type { AudioCapture, AudioCaptureConfig, AudioChunk } from '@tellus-ai/audio-sdk-mobile';
import { attachEngineAuthorization, type EngineAuthorizationController } from '@tellus-ai/audio-sdk-mobile/authorization';

// Denoise starts off. When it is turned on, it runs in close_talk mode: a near-speech gate turns sound
// that is not close to the microphone into silence (about 330 ms more delay, attenuation capped).
// The values are the engine defaults (SDK 0.3.15 / engine 0.4.15), written out so they can be tuned.
export const DENOISE_SETTINGS = {
  denoiseMode: 'close_talk',
  closeTalkThresholdDb: 30,
  denoiseAttenuationLimitDb: 12,
  closeTalkHoldMs: 250,
  closeTalkKeepGapDb: 4,
  closeTalkLevelMarginDb: 2,
  closeTalkLevelMinDbfs: -20,
} as const satisfies AudioCaptureConfig;

export interface MicrophoneRecorder {
  readonly audioSdkReady: boolean;
  readonly denoiseEnabled: boolean;
  setDenoiseEnabled(enabled: boolean): Promise<boolean>;
  prepare(clientVad: boolean): Promise<void>;
  /** `getAccessToken` is called for the first approval and again for every renewal. */
  authorize(socket: WebSocket, conversationId: string, getAccessToken: () => Promise<string>, onError: (error: Error) => void): Promise<void>;
  releaseAuthorization(): void;
  start(onFrame: (frame: AudioChunk) => void, onError: (error: Error) => void): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
}

/** OS 마이크·DSP·VAD·인코더는 SDK capture가 소유한다. 앱은 전송 payload만 전달한다. */
export class NativeMicrophone implements MicrophoneRecorder {
  private capture?: AudioCapture;
  private authorization?: EngineAuthorizationController;
  private callback?: Parameters<AudioCapture['start']>[0];
  private generation = 0;
  // Off unless EXPO_PUBLIC_TELLUS_DENOISE=true. The switch on the screen changes it at any time.
  private denoise = process.env.EXPO_PUBLIC_TELLUS_DENOISE === 'true';

  get audioSdkReady(): boolean { return Boolean(this.capture); }
  get denoiseEnabled(): boolean { return this.denoise; }

  async setDenoiseEnabled(enabled: boolean): Promise<boolean> {
    const capture = this.capture;
    if (capture) {
      await capture.setDenoiseEnabled(enabled);
      const status = await capture.getStatus();
      if (capture !== this.capture) return this.denoise;
      this.denoise = status.denoiseEnabled;
      if (this.denoise !== enabled) throw new Error('Audio SDK did not apply the requested denoise setting.');
    } else this.denoise = enabled;
    return this.denoise;
  }

  async prepare(clientVad: boolean): Promise<void> {
    await this.stop();
    const generation = ++this.generation;
    try {
      // Load the native module here so an unavailable SDK becomes a visible session error.
      const { AudioEngine } = require('@tellus-ai/audio-sdk-mobile') as typeof import('@tellus-ai/audio-sdk-mobile');
      const engine = await AudioEngine.init({
        micEnabled: true, processing: { sampleRate: 16000, chunkDurationMs: 20 },
        transport: { codec: 'opus', bitrateBps: 64000 },
        denoiseEnabled: this.denoise, vadEnabled: clientVad, ...DENOISE_SETTINGS,
        echoCancellationEnabled: true, micAgc2Enabled: false,
      });
      if (generation !== this.generation) return;
      const capture = engine.createCapture();
      this.capture = capture;
      const status = await capture.getStatus();
      if (capture === this.capture) this.denoise = status.denoiseEnabled;
    } catch (error) {
      throw new Error(`Audio SDK is required but could not be initialized: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async authorize(socket: WebSocket, conversationId: string, getAccessToken: () => Promise<string>, onError: (error: Error) => void): Promise<void> {
    if (!this.capture) throw new Error('Audio capture is unavailable.');
    this.releaseAuthorization();
    this.authorization = attachEngineAuthorization(socket, this.capture, {
      conversationId, getAccessToken, onError,
    });
    await this.authorization.ready;
  }

  releaseAuthorization(): void {
    this.authorization?.dispose();
    this.authorization = undefined;
  }

  async start(onFrame: (frame: AudioChunk) => void, onError: (error: Error) => void): Promise<void> {
    if (!this.capture) throw new Error('Audio capture is unavailable.');
    this.callback = (error, chunk) => { if (error) onError(error); else if (chunk) onFrame(chunk); };
    await this.capture.start(this.callback);
  }

  async pause(): Promise<void> { await this.capture?.pause(); }

  async resume(): Promise<void> {
    if (!this.capture || !this.callback) throw new Error('Unable to resume the microphone stream.');
    const status = await this.capture.getStatus();
    if (status.state === 'stopped') await this.capture.start(this.callback);
    else await this.capture.resume();
  }

  async stop(): Promise<void> {
    ++this.generation;
    const capture = this.capture;
    this.capture = undefined;
    try {
      const status = await capture?.getStatus();
      if (status?.state === 'running' || status?.state === 'paused') await capture?.stop();
    }
    finally {
      this.releaseAuthorization();
      await capture?.dispose();
      this.callback = undefined;
    }
  }
}
