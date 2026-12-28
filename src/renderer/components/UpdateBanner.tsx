// The small card in the corner: a new version is ready (installed copy) or available to download (portable copy),
// what moved in Simple mode, or what the app was just updated to. Which of them shows: cornerCard in store/updates.ts.
// App.tsx draws it before the messages, which stand above it.
import { SOURCE_URL } from '../../shared/brand';
import { useT } from '../i18n';
import { usePrefs } from '../store/prefs';
import { closeSimpleNews, cornerCard, restartToUpdate, useUpdates } from '../store/updates';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/controls';

const openNotes = (version: string) => window.open(`${SOURCE_URL}/releases/tag/v${version}`);

export function UpdateBanner() {
  const t = useT();
  const updates = useUpdates();
  const simpleMode = usePrefs((p) => p.simpleMode);
  const { status, updatedTo } = updates;
  const card = cornerCard(updates, simpleMode);
  if (card === 'simple') {
    // Stays until it is answered; closed in any other way (the app was quit), it comes again at the next start.
    return (
      <div className="update-banner news" role="status">
        <Icon name="sparkles" size={18} />
        <div className="update-text">
          <strong>{t('simple.news.t')}</strong>
          <span>{t('simple.news.d')}</span>
        </div>
        <IconButton icon="close" title={t('common.close')} onClick={closeSimpleNews} />
        <div className="news-actions">
          {updatedTo && (
            <button className="btn small" onClick={() => openNotes(updatedTo)}>
              {t('upd.whatsNew')}
            </button>
          )}
          <button className="btn small primary" onClick={closeSimpleNews}>
            {t('simple.news.ok')}
          </button>
        </div>
      </div>
    );
  }
  if (card === 'updated' && updatedTo) {
    return (
      <div className="update-banner" role="status">
        <Icon name="sparkles" size={18} />
        <div className="update-text">
          <strong>{t('upd.updated', { v: updatedTo })}</strong>
          <span>{t('upd.updatedHint')}</span>
        </div>
        <button className="btn small primary" onClick={() => openNotes(updatedTo)}>
          {t('upd.whatsNew')}
        </button>
        <IconButton icon="close" title={t('common.close')} onClick={() => useUpdates.setState({ updatedTo: null })} />
      </div>
    );
  }
  if (card !== 'version' || (status.state !== 'ready' && status.state !== 'available')) return null;
  return (
    <div className="update-banner" role="status">
      <Icon name="sparkles" size={18} />
      <div className="update-text">
        <strong>{t('upd.title', { v: status.version })}</strong>
        <span>{t(status.state === 'ready' ? 'upd.readyHint' : 'upd.availableHint')}</span>
      </div>
      {status.state === 'ready' ? (
        <button className="btn small primary" onClick={() => void restartToUpdate()}>
          {t('upd.restart')}
        </button>
      ) : (
        <button className="btn small primary" onClick={() => window.open(status.url)}>
          {t('upd.download')}
        </button>
      )}
      <IconButton icon="close" title={t('upd.later')} onClick={() => useUpdates.setState({ dismissed: true })} />
    </div>
  );
}
