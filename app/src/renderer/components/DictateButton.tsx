import { useEffect, useRef, useState } from 'react';
import { call, errorText } from '../api';
import { t } from '../i18n';
import { ContinuousListener, isLikelyNoise } from '../voice/listener';
import { Icon } from './bits';

/** Told to the voice bar: while a field takes dictation, the bar lets go of the microphone (and takes it back after). */
export const DICTATION_EVENT = 'amw:dictation';

type State = 'off' | 'starting' | 'listening' | 'transcribing';

/**
 * A microphone for one text field: what is said is transcribed and added to the field, segment by segment, until
 * clicked again. Nothing is sent anywhere else.
 */
export function DictateButton({ onText, label }: { onText: (text: string) => void; label: string }) {
  const [state, setState] = useState<State>('off');
  const [error, setError] = useState('');
  const listener = useRef<ContinuousListener | null>(null);
  const pending = useRef(0);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const release = () => {
    listener.current?.stop(true);
    listener.current = null;
    window.dispatchEvent(new CustomEvent(DICTATION_EVENT, { detail: false }));
  };
  useEffect(() => () => {
    if (listener.current) release();
  }, []);

  const transcribe = async (wav: Uint8Array<ArrayBuffer>) => {
    pending.current++;
    setState('transcribing');
    try {
      const { text } = await call('voice:transcribe', { audio: wav, mimeType: 'audio/wav' });
      if (text.trim() && !isLikelyNoise(text)) onTextRef.current(text.trim());
    } catch (e) {
      setError(errorText(e));
    } finally {
      pending.current--;
      setState(listener.current ? 'listening' : pending.current ? 'transcribing' : 'off');
    }
  };

  const start = async () => {
    setError('');
    setState('starting');
    window.dispatchEvent(new CustomEvent(DICTATION_EVENT, { detail: true }));
    try {
      if (!(await call('voice:ensureMic', {}))) throw new Error(t('Microphone access is off.'));
      const l = new ContinuousListener({ onUtterance: (wav) => void transcribe(wav) });
      listener.current = l;
      await l.start();
      setState('listening');
    } catch (e) {
      release();
      setState('off');
      setError(errorText(e));
    }
  };
  const stop = () => {
    release();
    setState(pending.current ? 'transcribing' : 'off');
  };

  const on = state === 'listening' || state === 'starting';
  return (
    <span className="dictate">
      <button type="button" className={`icon-btn dictate-btn${on ? ' on' : ''}`} aria-pressed={on} aria-label={on ? t('Stop dictation') : label}
        title={on ? t('Stop dictation') : label} onClick={() => (on ? stop() : void start())}>
        <Icon name="mic" size={14} />
      </button>
      {state === 'transcribing' && <span className="small muted">{t('Transcribing…')}</span>}
      {error && <span className="small error-text" role="status">{error}</span>}
    </span>
  );
}
