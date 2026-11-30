import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { VADToggle } from '../src/components/VADControl';
import { TranslationExample } from '../src/components/TranslationExample';

describe('VAD toggle availability', () => {
  it('can be turned on or off before Start and is locked while a session is active', () => {
    const props = { enabled: true, disabled: false, onChange: vi.fn() };
    const html = renderToStaticMarkup(createElement(VADToggle, props));
    expect(html).toContain('checked=""');
    expect(html).not.toContain('disabled=""');
    expect(html).toContain('Use Silero client VAD');
    const off = renderToStaticMarkup(createElement(VADToggle, { ...props, enabled: false }));
    expect(off).not.toContain('checked=""');
    expect(off).toContain('Use server VAD');
    const active = renderToStaticMarkup(createElement(VADToggle, { ...props, disabled: true }));
    expect(active).toContain('disabled=""');
  });
});

const screen = vi.hoisted(() => ({ audioSdkEnabled: true, phase: 'idle' }));
vi.mock('../src/config/realtimeSpeechConfig', () => ({
  realtimeSpeechConfig: {
    apiServerConfigured: true,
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

describe('client VAD on the full screen', () => {
  it.each(['idle', 'ended', 'error'])('starts checked and selectable with SDK mode in %s', (phase) => {
    screen.audioSdkEnabled = true;
    screen.phase = phase;
    const html = renderToStaticMarkup(createElement(TranslationExample));
    const checkbox = html.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0];
    expect(checkbox).toContain('aria-label="Voice Activity Detection"');
    expect(checkbox).toContain('checked=""');
    expect(checkbox).not.toContain('disabled=""');
    expect(html).toContain('Audio SDK: in use');
    expect(html).not.toContain('Disabled (audio-sdk)');
  });

  it('locks the VAD toggle while a session is active', () => {
    screen.audioSdkEnabled = true;
    screen.phase = 'recording';
    const html = renderToStaticMarkup(createElement(TranslationExample));
    const checkbox = html.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0];
    expect(checkbox).toContain('disabled=""');
    expect(checkbox).toContain('checked=""');
  });
});
