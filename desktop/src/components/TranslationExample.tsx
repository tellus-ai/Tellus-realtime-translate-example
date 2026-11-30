import { useState } from 'react';
import { realtimeSpeechConfig } from '../config/realtimeSpeechConfig';
import { useRealtimeTranslation } from '../hooks/useRealtimeTranslation';
import { ConnectionStatus } from './ConnectionStatus';
import { TranslationPanels } from './TranslationPanels';
import { VADStatus, VADToggle } from './VADControl';
import { DenoiseStatus, DenoiseToggle } from './DenoiseControl';

const LANGUAGES = [
  ['ko-KR', '한국어 (Korean)'],
  ['en-US', 'English'],
  ['zh-CN', '中文 (Chinese)'],
  ['ja-JP', '日本語 (Japanese)'],
  ['vi-VN', 'Tiếng Việt (Vietnamese)'],
  ['ru-RU', 'Русский (Russian)'],
  ['de-DE', 'Deutsch (German)'],
  ['th-TH', 'ไทย (Thai)'],
  ['pl-PL', 'Polski (Polish)'],
  ['es-ES', 'Español (Spanish)'],
  ['fr-FR', 'Français (French)'],
] as const;

export function TranslationExample() {
  const realtime = useRealtimeTranslation();
  const [sourceLanguage, setSourceLanguage] = useState('ko-KR');
  const [targetLanguage, setTargetLanguage] = useState('en-US');
  const [clientVad, setClientVad] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [downloadMessage, setDownloadMessage] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const audioSdkEnabled = realtimeSpeechConfig.audioSdkEnabled !== false;
  const apiServerConfigured = realtimeSpeechConfig.apiServerConfigured;
  const active = ['preparing-audio', 'creating', 'configuring', 'connecting', 'recording', 'paused', 'reconnecting', 'stopping'].includes(realtime.phase);
  const busy = ['preparing-audio', 'creating', 'configuring', 'connecting', 'stopping'].includes(realtime.phase);

  async function downloadAudio() {
    setDownloading(true);
    setDownloadMessage(null);
    setDownloadError(null);
    try { setDownloadMessage(`Saved: ${await realtime.downloadAudio()}`); }
    catch (error) { setDownloadError(error instanceof Error ? error.message : String(error)); }
    finally { setDownloading(false); }
  }

  return (
    <main className="example-shell">
      <header>
        <p className="eyebrow">Tellus Realtime Speech</p>
        <h1>Realtime Translation Example</h1>
        <p>Replace the components and CSS in this area to apply your own design.</p>
      </header>

      <section className="setup-panel">
        {!apiServerConfigured && <p className="error" role="alert">Start the app with npm run dev, or set TELLUS_EXAMPLE_API_URL to the server that holds the API key.</p>}
        <label>
          Source Language
          <select value={sourceLanguage} disabled={active} onChange={(event) => setSourceLanguage(event.target.value)}>
            {LANGUAGES.map(([code, label]) => <option value={code} key={code}>{label}</option>)}
          </select>
        </label>
        <VADToggle enabled={clientVad} disabled={active} onChange={setClientVad} />
        <DenoiseToggle snapshot={realtime.denoise} disabled={busy || realtime.phase === 'reconnecting'} audioSdkEnabled={audioSdkEnabled}
          onChange={(enabled) => void realtime.setDenoiseEnabled(enabled)} />
        <label>
          Target Language
          <select value={targetLanguage} disabled={active} onChange={(event) => setTargetLanguage(event.target.value)}>
            {LANGUAGES.map(([code, label]) => <option value={code} key={code}>{label}</option>)}
          </select>
        </label>
      </section>

      <section className="control-panel">
        <button disabled={active || downloading || realtime.denoise.updating || !apiServerConfigured} onClick={() => {
          setDownloadMessage(null); setDownloadError(null);
          void realtime.start({ sourceLanguage, targetLanguage, clientVad });
        }}>
          Start
        </button>
        {realtime.phase === 'recording' ? (
          <button onClick={() => void realtime.pause()}>Pause</button>
        ) : (
          <button disabled={realtime.phase !== 'paused'} onClick={() => void realtime.resume()}>Resume</button>
        )}
        <button className="danger" disabled={!active || busy} onClick={() => void realtime.stop()}>Stop</button>
        <button disabled={active || !realtime.recordingAvailable || downloading} onClick={() => void downloadAudio()}>
          {downloading ? 'Saving…' : 'Download Audio'}
        </button>
      </section>

      <p className="phase">After Stop, Download Audio saves the audio that the SDK captured to ~/download as an Ogg (Opus) file.</p>
      {downloadMessage && <p className="phase" role="status">{downloadMessage}</p>}
      {downloadError && <p className="error" role="alert">{downloadError}</p>}

      <ConnectionStatus result={realtime.resultConnection} audio={realtime.audioConnection} />
      <p className="phase">Status: {realtime.phase}</p>
      <p className="phase">Audio SDK: {audioSdkEnabled ? 'in use' : 'not in use'}</p>
      <DenoiseStatus snapshot={realtime.denoise} audioSdkEnabled={audioSdkEnabled} />
      <VADStatus snapshot={realtime.vad} />
      {realtime.error && <p className="error" role="alert">{realtime.error}</p>}
      <TranslationPanels rows={realtime.rows} targetLanguage={targetLanguage} />
    </main>
  );
}
