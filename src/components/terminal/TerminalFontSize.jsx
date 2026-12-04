/**
 * TerminalFontSize: the "−  14px  +" text-size control for xterm surfaces.
 *
 * The chosen size is a per-viewer preference, kept in localStorage per
 * surface (quox.cli.fontSize, quox.terminal.fontSize) as a convenience only.
 * A missing, unreadable or out-of-range value falls back to the default.
 * TerminalEmbed applies the size to the live terminal and refits, which
 * resizes the PTY through the ordinary resize path.
 */

import { useState, useCallback } from 'react';
import './TerminalEmbed.css';

export const FONT_SIZE_MIN = 10;
export const FONT_SIZE_MAX = 24;
export const FONT_SIZE_DEFAULT = 14;

export const CLI_FONT_SIZE_KEY = 'quox.cli.fontSize';
export const TERMINAL_FONT_SIZE_KEY = 'quox.terminal.fontSize';

export function clampFontSize(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return FONT_SIZE_DEFAULT;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, v));
}

export function readFontSize(storageKey) {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null || raw === '') return FONT_SIZE_DEFAULT;
    const n = Number(raw);
    if (!Number.isFinite(n)) return FONT_SIZE_DEFAULT;
    return clampFontSize(n);
  } catch (e) {
    return FONT_SIZE_DEFAULT;
  }
}

function writeFontSize(storageKey, n) {
  try { window.localStorage.setItem(storageKey, String(n)); } catch (e) { /* preference only */ }
}

/** Font size state for one surface, persisted under storageKey. */
export function useTerminalFontSize(storageKey) {
  const [fontSize, setFontSizeState] = useState(() => readFontSize(storageKey));

  const setFontSize = useCallback((next) => {
    setFontSizeState((prev) => {
      const value = clampFontSize(typeof next === 'function' ? next(prev) : next);
      writeFontSize(storageKey, value);
      return value;
    });
  }, [storageKey]);

  const increase = useCallback(() => setFontSize((s) => s + 1), [setFontSize]);
  const decrease = useCallback(() => setFontSize((s) => s - 1), [setFontSize]);
  const reset = useCallback(() => setFontSize(FONT_SIZE_DEFAULT), [setFontSize]);

  return { fontSize, setFontSize, increase, decrease, reset };
}

export default function TerminalFontSizeControl({ fontSize, onIncrease, onDecrease, onReset }) {
  // Clicks inside a pane header must not also refocus or select the pane twice.
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  return (
    <div className="terminal-font-size" role="group" aria-label="Terminal text size">
      <button
        type="button"
        className="qx-btn qx-btn--sm qx-btn--ghost terminal-font-size__btn"
        onClick={stop(onDecrease)}
        disabled={fontSize <= FONT_SIZE_MIN}
        aria-label="Decrease text size"
        title="Decrease text size"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>
      <span className="terminal-font-size__value" aria-live="polite">{fontSize}px</span>
      <button
        type="button"
        className="qx-btn qx-btn--sm qx-btn--ghost terminal-font-size__btn"
        onClick={stop(onIncrease)}
        disabled={fontSize >= FONT_SIZE_MAX}
        aria-label="Increase text size"
        title="Increase text size"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>
      {onReset && (
        <button
          type="button"
          className="qx-btn qx-btn--sm qx-btn--ghost terminal-font-size__btn"
          onClick={stop(onReset)}
          disabled={fontSize === FONT_SIZE_DEFAULT}
          aria-label="Reset text size"
          title={`Reset text size to ${FONT_SIZE_DEFAULT}px`}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="1 4 1 10 7 10" />
            <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
          </svg>
        </button>
      )}
    </div>
  );
}
