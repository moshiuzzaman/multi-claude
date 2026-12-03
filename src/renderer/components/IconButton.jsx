import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon.jsx';

const SHOW_AFTER_MS = 220;
const GAP = 9; // between the button and its tooltip
const EDGE = 8; // kept clear of the window's edges

/**
 * A tooltip in the app's own style, for anything that has no words on it.
 * `label` is what the thing does; `hint` adds one line of detail.
 *
 * Drawn at page level so a panel's rounded, clipped edges never cut it off.
 * The wrapper takes the pointer events, so a disabled button still explains
 * itself (a disabled button gets no mouse events of its own).
 */
export function Tip({ label, hint, children }) {
  const anchor = useRef(null);
  const bubble = useRef(null);
  const timer = useRef(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);

  const show = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(true), SHOW_AFTER_MS);
  }, []);
  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(false);
    setPos(null);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  // Scrolling or resizing moves the button out from under the tooltip.
  useEffect(() => {
    if (!open) return undefined;
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [open, hide]);

  // Placed once its size is known: above the button, or below when there is
  // no room, and never off the side of the window.
  useLayoutEffect(() => {
    if (!open || !anchor.current || !bubble.current) return;
    const a = anchor.current.getBoundingClientRect();
    const b = bubble.current.getBoundingClientRect();
    const below = a.top - GAP - b.height < EDGE;
    const centre = a.left + a.width / 2;
    const left = Math.min(Math.max(centre - b.width / 2, EDGE), window.innerWidth - b.width - EDGE);
    setPos({
      left,
      top: below ? a.bottom + GAP : a.top - GAP - b.height,
      arrow: Math.min(Math.max(centre - left, 12), b.width - 12),
      below
    });
  }, [open, label, hint]);

  if (!label) return children;
  return (
    <span className="tip-anchor" ref={anchor}
          onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide} onMouseDown={hide}>
      {children}
      {open && createPortal(
        <div
          ref={bubble}
          role="tooltip"
          className={`tip${pos ? ' shown' : ''}${pos && pos.below ? ' below' : ''}`}
          style={pos ? { left: pos.left, top: pos.top, '--tip-arrow': `${pos.arrow}px` } : { left: 0, top: 0 }}
        >
          <span className="tip-label">{label}</span>
          {hint && <span className="tip-hint">{hint}</span>}
        </div>,
        document.body
      )}
    </span>
  );
}

/**
 * A square button showing only an icon, explained by a tooltip.
 * tone: 'plain' (default), 'strong' (the row's main action), 'accent'
 * (needs attention) or 'danger' (destructive).
 * `text` adds a word beside the icon, for the one action that must be read.
 */
export default function IconButton({ icon, label, hint, tone = 'plain', text, onClick, disabled, spin = false }) {
  const cls = ['icon-btn', `tone-${tone}`, text ? 'with-text' : '', spin ? 'spin' : ''].filter(Boolean).join(' ');
  return (
    <Tip label={label} hint={hint}>
      <button type="button" className={cls} onClick={onClick} disabled={disabled} aria-label={label}>
        <Icon name={icon} size={16} className="btn-icon" />
        {text && <span>{text}</span>}
      </button>
    </Tip>
  );
}
