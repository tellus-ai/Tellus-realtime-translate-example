import type { ClientVadSnapshot } from '../../electron/shared/realtimeTypes';
import './VADStyles.css';

export function VADToggle({ enabled, disabled, onChange }: {
  enabled: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <label className="vad-option" aria-disabled={disabled}>
      <span>Voice Activity Detection</span>
      <span className="vad-toggle-row">
        <input
          type="checkbox"
          aria-label="Voice Activity Detection"
          checked={enabled}
          disabled={disabled}
          onChange={(event) => { if (!disabled) onChange(event.target.checked); }}
        />
        {enabled ? 'Use Silero client VAD' : 'Use server VAD'}
      </span>
    </label>
  );
}

export function VADStatus({ snapshot }: { snapshot: ClientVadSnapshot }) {
  return (
    <p className="phase">
      Client VAD: {snapshot.enabled
        ? `${snapshot.ready ? 'Ready' : 'Loading model'} · ${snapshot.gate} · ${snapshot.level}`
        : 'Off'}
    </p>
  );
}
