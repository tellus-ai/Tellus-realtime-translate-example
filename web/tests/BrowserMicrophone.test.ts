import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserMicrophone } from '../src/audio/BrowserMicrophone';

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  capture: { stop: vi.fn(), getStatus: vi.fn(), setDenoiseEnabled: vi.fn() },
  engine: { createCapture: vi.fn(), dispose: vi.fn() },
}));
vi.mock('@tellus-ai/audio-sdk-web', () => ({ AudioEngine: { init: sdk.init } }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('document', { baseURI: 'https://example.test/' });
  sdk.init.mockResolvedValue(sdk.engine);
  sdk.engine.createCapture.mockReturnValue(sdk.capture);
  sdk.capture.getStatus.mockResolvedValue({ state: 'stopped', denoiseEnabled: false });
});

describe('browser SDK denoise', () => {
  it('applies a pre-start selection instead of the environment default', async () => {
    const microphone = new BrowserMicrophone();
    await microphone.setDenoiseEnabled(true);
    sdk.capture.getStatus.mockResolvedValue({ state: 'stopped', denoiseEnabled: true });
    await microphone.prepare(false);
    expect(sdk.init).toHaveBeenCalledWith(expect.objectContaining({ denoiseEnabled: true }), expect.anything());
    expect(microphone.denoiseEnabled).toBe(true);
  });

  it('starts with denoise off, in close_talk mode with the engine default settings written out', async () => {
    const microphone = new BrowserMicrophone();
    expect(microphone.denoiseEnabled).toBe(false);
    await microphone.prepare(false);
    expect(sdk.init).toHaveBeenCalledWith(expect.objectContaining({
      denoiseEnabled: false,
      denoiseMode: 'close_talk', closeTalkThresholdDb: 30, denoiseAttenuationLimitDb: 12,
      closeTalkHoldMs: 250, closeTalkKeepGapDb: 4, closeTalkLevelMarginDb: 2, closeTalkLevelMinDbfs: -20,
    }), expect.anything());
  });

  it('changes the existing SDK capture and reads its applied state without restarting it', async () => {
    const microphone = new BrowserMicrophone();
    await microphone.prepare(false);
    sdk.capture.getStatus.mockResolvedValue({ state: 'running', denoiseEnabled: true });
    await expect(microphone.setDenoiseEnabled(true)).resolves.toBe(true);
    expect(sdk.capture.setDenoiseEnabled).toHaveBeenCalledWith(true);
    expect(microphone.denoiseEnabled).toBe(true);
    expect(sdk.init).toHaveBeenCalledOnce();
    expect(sdk.engine.dispose).not.toHaveBeenCalled();
  });

  it('keeps the last setting when the SDK rejects the change', async () => {
    const microphone = new BrowserMicrophone();
    await microphone.prepare(false);
    sdk.capture.setDenoiseEnabled.mockRejectedValueOnce(new Error('model_not_ready'));
    await expect(microphone.setDenoiseEnabled(true)).rejects.toThrow('model_not_ready');
    expect(microphone.denoiseEnabled).toBe(false);
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('required browser Audio SDK', () => {
  it('loads the VAD model and enables SDK VAD only when client VAD is requested', async () => {
    const microphone = new BrowserMicrophone();
    expect(microphone.audioSdkReady).toBe(false);
    await microphone.prepare(true);
    expect(sdk.init).toHaveBeenLastCalledWith(
      expect.objectContaining({ vadEnabled: true }),
      expect.objectContaining({ encryptedModels: [
        'https://example.test/tellus-audio/models/denoise.temc',
        'https://example.test/tellus-audio/models/vad.temc',
      ] }),
    );
    expect(microphone.audioSdkReady).toBe(true);
    await microphone.prepare(false);
    expect(sdk.init).toHaveBeenLastCalledWith(
      expect.objectContaining({ vadEnabled: false }),
      expect.objectContaining({ encryptedModels: ['https://example.test/tellus-audio/models/denoise.temc'] }),
    );
    await microphone.stop();
    expect(microphone.audioSdkReady).toBe(false);
    expect(sdk.engine.dispose).toHaveBeenCalledTimes(2);
  });

  it('reports initialization failure without enabling SDK capture', async () => {
    sdk.init.mockRejectedValueOnce(new Error('missing WASM engine'));
    const microphone = new BrowserMicrophone();
    await expect(microphone.prepare(false)).rejects.toThrow('Audio SDK is required but could not be initialized: missing WASM engine');
    expect(microphone.audioSdkReady).toBe(false);
    expect(sdk.engine.createCapture).not.toHaveBeenCalled();
  });

  it('disposes initialization that completes after stop without enabling capture', async () => {
    let resolve!: (engine: typeof sdk.engine) => void;
    sdk.init.mockReturnValueOnce(new Promise<typeof sdk.engine>((done) => { resolve = done; }));
    const microphone = new BrowserMicrophone();
    const preparing = microphone.prepare(false);
    await vi.waitFor(() => expect(sdk.init).toHaveBeenCalledOnce());
    await microphone.stop();
    resolve(sdk.engine);
    await preparing;
    expect(microphone.audioSdkReady).toBe(false);
    expect(sdk.engine.createCapture).not.toHaveBeenCalled();
    expect(sdk.engine.dispose).toHaveBeenCalledOnce();
  });
});
