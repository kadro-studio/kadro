// The pre-export check in the export dialog (batch B, B1b; design-b1b.md): a button, then the findings or one line
// saying it found no problems. Advice only: it never blocks or changes the export.
import { useEffect, useRef, useState } from 'react';
import type { Finding, Side } from '../core/precheck';
import { formatDuration } from '../core/time';
import { useT, type I18nKey } from '../i18n';
import { precheckFailText, startPrecheck, type PrecheckOptions, type PrecheckResult, type PrecheckRun } from '../store/precheck';
import { zoneName } from '../store/safezones';
import { Icon } from '../ui/Icon';

type State = { phase: 'idle' } | { phase: 'running' } | { phase: 'done'; result: PrecheckResult };

/**
 * The check's state for the export dialog. A change of preset, format or range clears it (the findings were for the
 * old ones); closing the dialog cancels a running check.
 */
export function usePrecheck(o: PrecheckOptions) {
  const [state, setState] = useState<State>({ phase: 'idle' });
  const run = useRef<PrecheckRun | null>(null);
  const cancel = () => {
    run.current?.cancel();
    run.current = null;
    setState({ phase: 'idle' });
  };
  const key = `${o.presetId}|${o.format}|${o.range ? `${o.range.start}-${o.range.end}` : ''}`;
  const lastKey = useRef(key);
  useEffect(() => {
    if (lastKey.current === key) return;
    lastKey.current = key;
    cancel();
  }, [key]);
  useEffect(() => () => run.current?.cancel(), []);
  const start = () => {
    run.current?.cancel();
    const r = startPrecheck(o);
    run.current = r;
    setState({ phase: 'running' });
    const settle = (result: PrecheckResult | null) => {
      // A check cancelled or replaced meanwhile says nothing.
      if (run.current !== r) return;
      run.current = null;
      setState(result ? { phase: 'done', result } : { phase: 'idle' });
    };
    r.done.then(settle, (e: unknown) => settle({ findings: [], errors: [precheckFailText(e)], ms: 0 }));
  };
  return { state, start, cancel, running: state.phase === 'running' };
}

const WHERE: Record<string, I18nKey> = {
  'top,bottom': 'pc.where.topBottom',
  'left,right': 'pc.where.leftRight',
  top: 'pc.where.top',
  bottom: 'pc.where.bottom',
  left: 'pc.where.left',
  right: 'pc.where.right',
};

function findingText(t: ReturnType<typeof useT>, f: Finding): string {
  // 1.0 -> "1", 0.5 -> "0.5" in every language.
  const one = (x: number) => {
    const r = Math.round(Math.abs(x) * 10) / 10;
    return (x < 0 && r > 0 ? '−' : '') + (Number.isInteger(r) ? String(r) : r.toFixed(1));
  };
  switch (f.kind) {
    case 'unread':
      return t(f.broke ? 'pc.readBroke' : f.what === 'sound' ? 'pc.unreadSound' : 'pc.unread', { name: f.name, time: formatDuration(f.at) });
    case 'silence':
      return f.all ? t('pc.silentAll') : t('pc.silence', { s: one(f.seconds) });
    case 'black':
      return f.all ? t('pc.blackAll') : t(f.capped ? 'pc.blackLong' : 'pc.black', { s: one(f.seconds) });
    case 'bars':
      return t('pc.bars', { where: t(WHERE[(f.sides as Side[]).join(',')] ?? 'pc.where.around'), at: formatDuration(f.at), fill: t('layout.fill') });
    case 'length':
      return t('pc.length', { len: formatDuration(f.seconds), limit: formatDuration(f.limit) });
    case 'loudness':
      return t(f.loud ? 'pc.loud' : 'pc.quiet', { lufs: one(f.lufs), target: one(f.target), tool: t('enh.loudness') });
    case 'zone': {
      const names = f.platforms.map((p) => zoneName(p, t));
      const text = f.text.length > 40 ? `${f.text.slice(0, 39)}…` : f.text;
      return t('pc.zone', { platforms: names.join(', '), n: f.count, text, at: formatDuration(f.at) });
    }
  }
}

/**
 * The button, Cancel while the check runs, and the findings. The button stays where it is while the check runs,
 * disabled, saying so and no narrower than it was, with Cancel to its right: the second click of a double-click lands
 * on it and not on Cancel.
 */
export function PrecheckPanel({ check, disabled }: { check: ReturnType<typeof usePrecheck>; disabled: boolean }) {
  const t = useT();
  const { state, running } = check;
  const [width, setWidth] = useState(0);
  return (
    <div className="pc">
      <div className="pc-head">
        <button
          className="btn small pc-run"
          disabled={disabled || running}
          aria-busy={running || undefined}
          title={t('pc.hint')}
          style={running && width ? { minWidth: width } : undefined}
          onClick={(e) => {
            setWidth(e.currentTarget.getBoundingClientRect().width);
            check.start();
          }}
        >
          <Icon name="eye" size={14} />
          {t(running ? 'pc.running' : state.phase === 'done' ? 'pc.again' : 'pc.run')}
        </button>
        {running && (
          <button className="btn small pc-cancel" onClick={check.cancel}>
            {t('common.cancel')}
          </button>
        )}
      </div>
      {state.phase === 'done' && <PrecheckList result={state.result} />}
    </div>
  );
}

function PrecheckList({ result }: { result: PrecheckResult }) {
  const t = useT();
  if (!result.findings.length && !result.errors.length) {
    return (
      <div className="pc-clean" data-kind="clean">
        <Icon name="check" size={16} />
        <span>{t('pc.clean')}</span>
      </div>
    );
  }
  return (
    <div className="pc-list">
      {result.findings.map((f, i) => (
        <div key={i} className="pc-item" data-kind={f.kind}>
          <Icon name="alert" size={15} />
          <span>{findingText(t, f)}</span>
        </div>
      ))}
      {result.errors.map((e, i) => (
        <div key={`e${i}`} className="pc-item pc-error" data-kind="error">
          <Icon name="info" size={15} />
          <span>{t('pc.failed', { err: e })}</span>
        </div>
      ))}
      <div className="pc-note">{t('pc.note')}</div>
    </div>
  );
}
