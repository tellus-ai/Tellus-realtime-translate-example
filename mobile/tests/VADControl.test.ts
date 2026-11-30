import { act, createElement } from 'react';
import { Switch } from 'react-native';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { VADToggle } from '../src/components/VADControl';
import { TranslationExample } from '../src/components/TranslationExample';
import { useRealtimeTranslation } from '../src/hooks/useRealtimeTranslation';

function vadSwitch(renderer: ReactTestRenderer) {
  return renderer.root.findAllByType(Switch).find((node) => node.props.accessibilityLabel === 'Voice Activity Detection')!;
}

const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previousActEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
beforeAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment; });

describe('VAD switch availability', () => {
  it('changes VAD before a session and locks it while one is active', async () => {
    const onChange = jest.fn();
    const props = { enabled: true, disabled: false, onChange };
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(createElement(VADToggle, props)); });
    expect(vadSwitch(renderer).props.disabled).toBe(false);
    expect(vadSwitch(renderer).props.value).toBe(true);
    await act(async () => { vadSwitch(renderer).props.onValueChange(false); });
    expect(onChange).toHaveBeenCalledWith(false);

    await act(async () => { renderer.update(createElement(VADToggle, { ...props, disabled: true })); });
    expect(vadSwitch(renderer).props.disabled).toBe(true);
    expect(vadSwitch(renderer).props.value).toBe(true);
    onChange.mockClear();
    await act(async () => { vadSwitch(renderer).props.onValueChange(false); });
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => { renderer.unmount(); });
  });
});

let mockSdkEnabled = true;
jest.mock('../src/config/realtimeSpeechConfig', () => ({
  realtimeSpeechConfig: { apiKeyConfigured: true, get audioSdkEnabled() { return mockSdkEnabled; } },
}));
jest.mock('../src/hooks/useRealtimeTranslation', () => ({ useRealtimeTranslation: jest.fn() }));
const mockRealtime = jest.mocked(useRealtimeTranslation);

function unpreparedSession(phase: 'idle' | 'ended' | 'error') {
  mockRealtime.mockReturnValue({
    phase, conversationId: null, audioSdkReady: false, recordingAvailable: false, rows: [], error: null,
    denoise: { enabled: true, applied: null, updating: false, error: null },
    resultConnection: 'closed', audioConnection: 'closed',
    vad: { enabled: false, ready: false, mode: 'disabled', gate: 'closed' },
    start: jest.fn(), pause: jest.fn(), resume: jest.fn(), stop: jest.fn(), setDenoiseEnabled: jest.fn(),
    downloadAudio: jest.fn(),
  });
}

describe('client VAD on the screen', () => {
  it.each(['idle', 'ended', 'error'] as const)('is on by default with the SDK and can be turned off in %s', async (phase) => {
    mockSdkEnabled = true;
    unpreparedSession(phase);
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(createElement(TranslationExample)); });
    expect(vadSwitch(renderer).props.disabled).toBe(false);
    expect(vadSwitch(renderer).props.value).toBe(true);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Disabled while using audio-sdk');
    await act(async () => { vadSwitch(renderer).props.onValueChange(false); });
    expect(vadSwitch(renderer).props.value).toBe(false);
    await act(async () => { renderer.unmount(); });
  });

  it('starts with client VAD by default and locks the switch while a session is active', async () => {
    mockSdkEnabled = true;
    unpreparedSession('idle');
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(createElement(TranslationExample)); });
    const start = renderer.root.findAll((node) => node.props.label === 'Start' && typeof node.props.onPress === 'function')[0]!;
    await act(async () => { start.props.onPress(); });
    expect(mockRealtime.mock.results.at(-1)!.value.start).toHaveBeenCalledWith(expect.objectContaining({ clientVad: true }));

    mockRealtime.mockReturnValue({ ...mockRealtime.mock.results.at(-1)!.value, phase: 'recording' });
    await act(async () => { renderer.update(createElement(TranslationExample)); });
    expect(vadSwitch(renderer).props.disabled).toBe(true);
    await act(async () => { renderer.unmount(); });
  });
});
