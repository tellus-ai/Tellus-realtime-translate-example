import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { VADToggle } from '../src/components/VADControl';
import { TranslationExample } from '../src/components/TranslationExample';

describe('VAD toggle availability', () => {
  it('offers client VAD with the SDK and keeps an active session locked', () => {
    const props = { enabled: true, disabled: false, onChange: vi.fn() };
    const html = renderToStaticMarkup(createElement(VADToggle, props));
    expect(html).toContain('checked=""');
    expect(html).not.toContain('disabled=""');
    expect(html).toContain('Use audio-sdk client VAD');
    const active = renderToStaticMarkup(createElement(VADToggle, { ...props, disabled: true }));
    expect(active).toContain('disabled=""');
  });

  it('shows server VAD when the user turns client VAD off', () => {
    const html = renderToStaticMarkup(createElement(VADToggle, { enabled: false, disabled: false, onChange: vi.fn() }));
    expect(html).not.toContain('checked=""');
    expect(html).toContain('Use server VAD');
  });
});

const screen = vi.hoisted(() => ({ audioSdkEnabled: true, phase: 'idle' }));
vi.mock('../src/config/realtimeSpeechConfig', () => ({
  realtimeSpeechConfig: {
    apiKeyConfigured: true,
    get audioSdkEnabled() { return screen.audioSdkEnabled; },
  },
}));
vi.mock('../src/hooks/useRealtimeTranslation', () => ({
  useRealtimeTranslation: () => ({
    phase: screen.phase, audioSdkReady: false, rows: [], error: null,
    denoise: { enabled: false, applied: null, updating: false, error: null },
    resultConnection: 'closed', audioConnection: 'closed',
    vad: { enabled: false, ready: false, mode: 'disabled', gate: 'closed', level: 'off' },
    start() {}, pause() {}, resume() {}, stop() {}, setDenoiseEnabled() {},
  }),
}));

describe('client VAD on the example screen', () => {
  it.each(['idle', 'ended', 'error'])('selects client VAD by default and leaves it unlocked in %s', (phase) => {
    screen.audioSdkEnabled = true;
    screen.phase = phase;
    const html = renderToStaticMarkup(createElement(TranslationExample));
    const checkbox = html.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0];
    expect(checkbox).not.toContain('disabled=""');
    expect(checkbox).toContain('checked=""');
    expect(html).toContain('Audio SDK: in use');
  });

  it('locks the VAD selection while a session is active', () => {
    screen.audioSdkEnabled = true;
    screen.phase = 'recording';
    const html = renderToStaticMarkup(createElement(TranslationExample));
    const checkbox = html.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0];
    expect(checkbox).toContain('disabled=""');
  });
});
