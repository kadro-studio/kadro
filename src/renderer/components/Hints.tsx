import { Fragment } from 'react';
import { create } from 'zustand';
import { emptySlot } from '../core/project';
import type { Clip } from '../core/types';
import { useT } from '../i18n';
import { bindingsOf, comboLabel } from '../keymap';
import { toast, useEditor } from '../store/editor';
import { setPrefs, usePrefs } from '../store/prefs';
import { Icon } from '../ui/Icon';

type Tip = 'media' | 'kf';
const KEY = 'vr.hiddenTips';
const useTips = create<{ hidden: Tip[] }>(() => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    if (Array.isArray(saved)) return { hidden: saved };
  } catch {
    // Storage may be unavailable.
  }
  return { hidden: [] };
});

useTips.subscribe(({ hidden }) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(hidden));
  } catch {
    // Keep the dismissal for this session.
  }
});

export function hideTip(id: Tip) {
  const { hidden } = useTips.getState();
  if (!hidden.includes(id)) useTips.setState({ hidden: [...hidden, id] });
}

export function resetTips() {
  useTips.setState({ hidden: [] });
}

function useTip(id: Tip) {
  const enabled = usePrefs((p) => p.showHints);
  const hidden = useTips((s) => s.hidden.includes(id));
  return enabled && !hidden;
}

export function MediaTip() {
  const t = useT();
  // The tip is about files: a double-click on an unfilled template slot asks for its file instead.
  const hasFile = useEditor((s) => s.project.media.some((m) => !emptySlot(m)));
  // A double-click puts the file in another place in Simple mode (LeftPanel.tsx, addFromBin).
  const simple = usePrefs((p) => p.simpleMode);
  if (!useTip('media') || !hasFile) return null;
  return (
    <div className="media-tip">
      <Icon name="info" size={14} />
      <span>{t(simple ? 'media.tipSimple' : 'media.tip')}</span>
      <button className="icon-btn tiny" title={t('common.hideTip')} onClick={() => hideTip('media')}>
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}

export function KeyframeHint({ clip }: { clip: Clip }) {
  const t = useT();
  const simple = usePrefs((p) => p.simpleMode);
  if (!useTip('kf') || simple || Object.values(clip.keyframes).some((keys) => keys?.length)) return null;
  return <div className="kf-hint">{t('insp.kfHint')}<Icon name="diamond" size={12} /></div>;
}

const commands = [['split', 'sc.split'], ['playPause', 'sc.playPause'], ['undo', 'menu.undo']] as const;

export function TimelineHints() {
  const t = useT();
  const enabled = usePrefs((p) => p.showHints);
  const keymap = usePrefs((p) => p.keymap);
  if (!enabled) return null;
  const items = commands.flatMap(([id, label]) => {
    const combo = bindingsOf(id, keymap)[0];
    if (!combo) return [];
    // Format each raw key separately so "Num +" remains one keycap; a plus stands between the keycaps of a combination.
    return [<span className="hint-command" key={id}>
      {combo.split('+').map((code, i) => <Fragment key={code}>{i > 0 && '+'}<kbd>{comboLabel(code)}</kbd></Fragment>)}
      {t(label)}
    </span>];
  });
  if (!items.length) return null;
  return (
    <div className="tl-hints">
      <Icon name="info" size={14} />
      <span>{t('hints.label')}</span>
      {items}
      <button className="link-btn" onClick={() => {
        setPrefs({ showHints: false });
        toast(t('hints.hidden'));
      }}>{t('hints.hide')} <Icon name="close" size={12} /></button>
    </div>
  );
}
