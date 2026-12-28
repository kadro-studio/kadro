import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { formatNumber } from '../core/time';
import { useLang, useT, type Lang } from '../i18n';
import { Icon } from './Icon';

/** Value change callback: `final` is true when the gesture ends (one undo step). */
export type OnValue<T> = (value: T, final: boolean) => void;

function fmt(v: number, step: number, lang: Lang): string {
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  // A fixed number of decimals («1.20», not «1.2»): the text keeps its width while a slider is dragged. Rounded
  // first, as toFixed rounds, so that -0 and a value that rounds to zero from below (-0.004) read «0.00», not «-0.00».
  const shown = Number(v.toFixed(decimals));
  return formatNumber(shown === 0 ? 0 : shown, lang, decimals, decimals);
}

export interface KeyframeControl {
  animated: boolean;
  atKey: boolean;
  onToggle: () => void;
  onPrev: () => void;
  onNext: () => void;
}

export function SliderField({
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  onChange,
  defaultValue,
  keyframe,
  softMin,
  softMax,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** 's' (seconds) is shown in the interface language. */
  unit?: string;
  onChange: OnValue<number>;
  defaultValue?: number;
  keyframe?: KeyframeControl;
  /** Slider range start; the number field may still go down to `min`. */
  softMin?: number;
  /** Slider range end; the number field may still go up to `max`. */
  softMax?: number;
}) {
  const t = useT();
  const lang = useLang((s) => s.lang);
  const [text, setText] = useState(() => fmt(value, step, lang));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(fmt(value, step, lang));
  }, [value, step, focused, lang]);
  // The number as the box showed it when it got focus (null: left with Escape, nothing to commit). Leaving the box
  // commits only a number that was changed: it shows the value rounded, and committing that would move the value, or
  // set a keyframe.
  const shownAtFocus = useRef<string | null>(null);
  // Where the slider was moved to since its last commit (null: not moved). Letting it go (pointer or key, or leaving
  // it) commits that, and only after a move: tabbing onto the slider or clicking its thumb changes nothing. It is the
  // value asked for, not the one the slider shows by then: a field that shows another (a speed held at a limit) is
  // told what was asked for, as during the move.
  const moved = useRef<number | null>(null);
  // What holds the slider: the pointers pressed on it and the keys held on it. What they move shows live and is
  // committed when one is let go. A touch the browser takes over (pointercancel when a scroll starts) can still move
  // the slider: it lets go when the finger lifts; a mouse or a pen lets go at its pointercancel (no pointerup follows
  // it). A change while nothing holds the slider (assistive technology setting the value) is a step of its own,
  // committed at once. Leaving the slider commits what was moved and lets go of the keys, but not of a pointer still
  // pressed: the browser goes on dragging when the focus moves (Tab, or a question taking it), and the rest of that
  // drag is one more step, committed when the pointer is let go.
  const pointers = useRef(new Set<number>());
  const keys = useRef(new Set<string>());
  // The slider's value as the page last drew it. The browser keeps a range on its steps, so a value off them (a speed
  // stopped at a curve's limit, 1.13 on 0.05 steps) reads back as the nearest step (1.15). React reports that as a
  // change the next time the browser sends one (the 'change' after a drag, a click or a key): nothing was moved
  // there, and taking it would put the step in place of the value the field holds, as a second undo step.
  const rangeEl = useRef<HTMLInputElement>(null);
  const numEl = useRef<HTMLInputElement>(null);
  const drawn = useRef<string | null>(null);
  useLayoutEffect(() => {
    drawn.current = rangeEl.current?.value ?? null;
  });
  const letGo = () => {
    const v = moved.current;
    moved.current = null;
    if (v !== null) onChange(v, true);
  };
  const lift = (e: React.TouchEvent) => {
    if (!e.targetTouches.length) pointers.current.clear();
    letGo();
  };

  const commitText = () => {
    const was = shownAtFocus.current;
    shownAtFocus.current = null;
    const v = Number(text.replace(',', '.'));
    if (was !== null && text !== was && Number.isFinite(v)) onChange(Math.min(max, Math.max(min, v)), true);
    else setText(fmt(value, step, lang));
  };

  // Filled part of the track: from the zero point for bipolar ranges, else from the start.
  const lo = softMin ?? min;
  const hi = softMax ?? max;
  const pct = (v: number) => `${(Math.min(1, Math.max(0, (v - lo) / (hi - lo || 1))) * 100).toFixed(2)}%`;
  const origin = lo < 0 && hi > 0 ? 0 : lo;
  const fill = {
    '--fill-a': pct(Math.min(origin, value)),
    '--fill-b': pct(Math.max(origin, value)),
  } as React.CSSProperties;

  return (
    <div className="field slider-field">
      <label
        className="field-label"
        title={defaultValue !== undefined ? t('common.resetHint', { label }) : label}
        onDoubleClick={() => defaultValue !== undefined && onChange(defaultValue, true)}
      >
        {label}
      </label>
      <div className="slider-row">
        <input
          ref={rangeEl}
          type="range"
          min={lo}
          max={hi}
          step={step}
          value={Math.min(hi, softMin === undefined ? value : Math.max(softMin, value))}
          style={fill}
          onPointerDown={(e) => void pointers.current.add(e.pointerId)}
          onKeyDown={(e) => void keys.current.add(e.code || e.key)}
          onChange={(e) => {
            if (e.target.value === drawn.current) return;
            const v = Number(e.target.value);
            if (!pointers.current.size && !keys.current.size) return onChange(v, true);
            moved.current = v;
            onChange(v, false);
          }}
          onPointerUp={(e) => {
            pointers.current.delete(e.pointerId);
            letGo();
          }}
          onPointerCancel={(e) => {
            if (e.pointerType === 'touch') return;
            pointers.current.delete(e.pointerId);
            letGo();
          }}
          onTouchEnd={lift}
          onTouchCancel={lift}
          onKeyUp={(e) => {
            keys.current.delete(e.code || e.key);
            letGo();
          }}
          onBlur={() => {
            keys.current.clear();
            letGo();
          }}
        />
        <span
          className="num-box"
          // A press on the unit or on the box's edge goes to the number, as a press anywhere in the old field did.
          onMouseDown={(e) => {
            if (e.target === numEl.current) return;
            e.preventDefault();
            numEl.current?.focus();
          }}
        >
          <input
            ref={numEl}
            className="num-input"
            value={text}
            onFocus={(e) => {
              setFocused(true);
              shownAtFocus.current = e.target.value;
              e.target.select();
            }}
            onBlur={() => {
              setFocused(false);
              commitText();
            }}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') {
                // Leaves the box as it was: the blur that follows commits nothing.
                shownAtFocus.current = null;
                setText(fmt(value, step, lang));
                setFocused(false);
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
          {unit && <span className="unit">{unit === 's' ? t('common.sec') : unit}</span>}
        </span>
        {keyframe && <KeyframeButtons kf={keyframe} />}
      </div>
    </div>
  );
}

export function KeyframeButtons({ kf }: { kf: KeyframeControl }) {
  const t = useT();
  return (
    // Both arrows stand before the diamond, in room the row keeps for them (.kf-buttons): the diamond stays at the
    // row's right end, under the pointer that set the first keyframe, and the slider and the number box stay put.
    <span className="kf-buttons">
      {kf.animated && (
        <>
          <button className="icon-btn tiny" onClick={kf.onPrev} title="◀">
            <Icon name="chevronLeft" size={12} />
          </button>
          <button className="icon-btn tiny" onClick={kf.onNext} title="▶">
            <Icon name="chevronRight" size={12} />
          </button>
        </>
      )}
      <button
        className={`icon-btn tiny kf-toggle ${kf.atKey ? 'on' : kf.animated ? 'animated' : ''}`}
        onClick={kf.onToggle}
        title={t('p.keyframe')}
      >
        <Icon name="diamond" size={12} filled={kf.atKey} />
      </button>
    </span>
  );
}

export function SelectField<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="field">
      <label className="field-label">{label}</label>
      <select className="select" value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function ToggleField({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="field toggle-field">
      <span className="field-label">{label}</span>
      <input type="checkbox" className="switch" checked={value} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

export function ColorField({ label, value, onChange }: { label: string; value: string; onChange: OnValue<string> }) {
  const ref = useRef<HTMLInputElement>(null);
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onInput = () => cb.current(el.value, false);
    const onDone = () => cb.current(el.value, true);
    el.addEventListener('input', onInput);
    el.addEventListener('change', onDone);
    return () => {
      el.removeEventListener('input', onInput);
      el.removeEventListener('change', onDone);
    };
  }, []);
  return (
    <div className="field color-field">
      <label className="field-label">{label}</label>
      <div className="color-row">
        <input ref={ref} type="color" value={value.slice(0, 7)} onChange={() => undefined} />
        <span className="color-hex">{value.toUpperCase()}</span>
      </div>
    </div>
  );
}

export function TextField({
  label,
  value,
  onChange,
  multiline,
  inline,
  inputRef,
}: {
  inline?: boolean;
  label: string;
  value: string;
  onChange: OnValue<string>;
  multiline?: boolean;
  /** The field itself, for giving it the focus from outside. */
  inputRef?: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
}) {
  const [text, setText] = useState(value);
  const [focused, setFocused] = useState(false);
  // Typing in the multi-line field shows each change live (uncommitted); leaving the
  // field must commit it even though the value already matches, or the next edit
  // elsewhere (a font, a colour) would start from the text as it was before typing.
  const live = useRef(false);
  useEffect(() => {
    if (!focused) setText(value);
  }, [value, focused]);
  const common = {
    value: text,
    onFocus: () => setFocused(true),
    onBlur: () => {
      setFocused(false);
      if (live.current || text !== value) onChange(text, true);
      live.current = false;
    },
  };
  return (
    <div className={inline ? 'field inline-field' : 'field'}>
      <label className="field-label" title={label}>{label}</label>
      {multiline ? (
        <textarea
          ref={inputRef as Ref<HTMLTextAreaElement>}
          className="text-input"
          rows={3}
          {...common}
          // Enter starts a new line here, so Esc is the key that leaves the field. The text stays: the blur commits it.
          onKeyDown={(e) => e.key === 'Escape' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
          onChange={(e) => {
            setText(e.target.value);
            live.current = true;
            onChange(e.target.value, false);
          }}
        />
      ) : (
        <input
          ref={inputRef as Ref<HTMLInputElement>}
          className="text-input"
          {...common}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
      )}
    </div>
  );
}

/**
 * A folding section of the inspector. What the user opened or closed is stored and wins; until then `defaultOpen`
 * decides, read once when the section is mounted. Each new `forceOpen` number opens the section without storing that.
 */
export function Section({
  id,
  title,
  children,
  actions,
  defaultOpen = true,
  forceOpen,
}: {
  id: string;
  title: string;
  children: ReactNode;
  actions?: ReactNode;
  defaultOpen?: boolean;
  /** A counter: every new value (not 0) opens the section; the user can still close it. */
  forceOpen?: number;
}) {
  const storageKey = `vr.section.${id}`;
  const [open, setOpen] = useState(() => {
    if (forceOpen) return true;
    try {
      const stored = localStorage.getItem(storageKey);
      return stored === null ? defaultOpen : stored !== '0';
    } catch {
      return defaultOpen;
    }
  });
  // While rendering, not in an effect: the content is there when the parent's effects run (they focus a field in it).
  const [forced, setForced] = useState(forceOpen);
  if (forced !== forceOpen) {
    setForced(forceOpen);
    if (forceOpen) setOpen(true);
  }
  const toggle = () => {
    setOpen(!open);
    try {
      localStorage.setItem(storageKey, open ? '0' : '1');
    } catch {
      // storage unavailable
    }
  };
  return (
    <section className={`insp-section ${open ? 'open' : ''}`}>
      <header onClick={toggle}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        <span
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onKeyDown={(e) => {
            // Not Space: here, as on every other button, it plays and pauses (commands.ts).
            if (e.key !== 'Enter') return;
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) toggle();
          }}
        >
          {title}
        </span>
        <span className="section-actions" onClick={(e) => e.stopPropagation()}>
          {actions}
        </span>
      </header>
      {open && <div className="section-body">{children}</div>}
    </section>
  );
}

/** Hue/strength wheel (x, y in -1..1) with a brightness slider; double-click resets. */
export function ColorWheelField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: { x: number; y: number; l: number };
  onChange: OnValue<{ x: number; y: number; l: number }>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const pick = (e: React.PointerEvent | PointerEvent, final: boolean) => {
    const r = ref.current!.getBoundingClientRect();
    let x = ((e.clientX - r.left) / r.width) * 2 - 1;
    let y = -(((e.clientY - r.top) / r.height) * 2 - 1);
    const len = Math.hypot(x, y);
    if (len > 1) {
      x /= len;
      y /= len;
    }
    onChange({ ...value, x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }, final);
  };
  const r = Math.min(1, Math.hypot(value.x, value.y));
  return (
    <div className="wheel-field">
      <div
        ref={ref}
        className="wheel"
        title={label}
        onDoubleClick={() => onChange({ x: 0, y: 0, l: 0 }, true)}
        onPointerDown={(e) => {
          e.preventDefault();
          pick(e, false);
          const move = (ev: PointerEvent) => pick(ev, false);
          const up = (ev: PointerEvent) => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            pick(ev, true);
          };
          window.addEventListener('pointermove', move);
          window.addEventListener('pointerup', up);
        }}
      >
        <div className="wheel-dot" style={{ left: `${50 + value.x * 50}%`, top: `${50 - value.y * 50}%`, opacity: r > 0.01 ? 1 : 0.6 }} />
      </div>
      <span className="field-label">{label}</span>
      <input
        type="range"
        min={-100}
        max={100}
        value={Math.round(value.l * 100)}
        onChange={(e) => onChange({ ...value, l: Number(e.target.value) / 100 }, false)}
        onPointerUp={(e) => onChange({ ...value, l: Number((e.target as HTMLInputElement).value) / 100 }, true)}
        onKeyUp={(e) => onChange({ ...value, l: Number((e.target as HTMLInputElement).value) / 100 }, true)}
        onDoubleClick={() => onChange({ ...value, l: 0 }, true)}
      />
    </div>
  );
}

export function IconButton({
  icon,
  title,
  onClick,
  active,
  current,
  label,
  disabled,
  size = 16,
  className = '',
}: {
  icon: Parameters<typeof Icon>[0]['name'];
  title: string;
  onClick: () => void;
  active?: boolean;
  current?: boolean;
  label?: string;
  disabled?: boolean;
  size?: number;
  className?: string;
}) {
  return (
    <button className={`icon-btn ${active ? 'active' : ''} ${current ? 'current' : ''} ${label ? 'labelled' : ''} ${className}`} title={title} onClick={onClick} disabled={disabled}>
      <Icon name={icon} size={size} />
      {label && <span className="btn-label">{label}</span>}
    </button>
  );
}
