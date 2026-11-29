import type { WorkspaceSnapshot } from '../shared/types';
import { AccountLimits } from './components/SessionUsage';
import { t } from './i18n';
import { useTick } from './state';

/** The host's "Usage & limits" panel: upstream's account limits (per provider and machine). */
export function HostUsage({snapshot,onClose}: {snapshot: WorkspaceSnapshot;onClose:()=>void}) {
  const now = useTick(30_000);
  return <section className="host-usage" aria-label={t('Usage & limits')}>
    <header><strong>{t('Usage & limits')}</strong><button className="btn" onClick={onClose} aria-label={t('Close usage')}>×</button></header>
    <AccountLimits limits={snapshot.limits ?? {}} now={now} />
  </section>;
}
