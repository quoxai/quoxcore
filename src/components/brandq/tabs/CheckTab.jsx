import { useState } from 'react';
import { checkText, describeError } from '../lib/api.js';
import { layerNames } from '../lib/brandShape.js';

function excerpt(text, index, len) {
  const start = Math.max(0, index - 24);
  const end = Math.min(text.length, index + len + 24);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/**
 * Check: POST .../check with the pasted text and an optional channel. Writes
 * nothing: the server runs the rule checker and returns pass/fail with every
 * rule's result. A busy or timed-out checker means the text was NOT judged,
 * and the page says so rather than calling it on brand.
 */
export default function CheckTab({ authFetch, orgId, brand, definition }) {
  const channels = layerNames(definition, 'channels');
  const [text, setText] = useState('');
  const [channel, setChannel] = useState('');
  const [state, setState] = useState({ running: false, error: null, result: null, checked: '' });

  async function run(e) {
    e.preventDefault();
    if (!text.trim()) return;
    setState({ running: true, error: null, result: null, checked: text });
    try {
      const result = await checkText(authFetch, orgId, brand.slug, { text, channel });
      setState({ running: false, error: null, result, checked: text });
    } catch (err) {
      setState({ running: false, error: describeError(err), result: null, checked: text });
    }
  }

  const result = state.result;
  const results = Array.isArray(result?.results) ? result.results : [];
  const failed = results.filter((r) => r.status === 'fail');
  const hard = failed.filter((r) => r.severity === 'hard');
  const soft = failed.filter((r) => r.severity !== 'hard');
  const notEvaluated = results.filter((r) => r.status === 'not_evaluated');

  return (
    <div className="qx-stack" data-testid="brandq-check">
      <form className="qx-card qx-stack qx-stack--compact" onSubmit={run}>
        <label className="qx-field">
          <span className="qx-field__label">Text to check</span>
          <textarea className="qx-textarea" rows={8} value={text} onChange={(e) => setText(e.target.value)} aria-label="Text to check" placeholder="Paste a draft here" />
        </label>
        <div className="qx-row qx-row--apart qx-row--wrap" style={{ alignItems: 'center' }}>
          <label className="qx-row qx-row--tight" style={{ alignItems: 'center' }}>
            <span>Channel</span>
            <select className="qx-select" aria-label="Check channel" value={channel} onChange={(e) => setChannel(e.target.value)}>
              <option value="">none (brand only)</option>
              {channels.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <button type="submit" className="qx-btn qx-btn--primary" disabled={state.running || !text.trim()}>
            {state.running ? 'Checking…' : 'Check'}
          </button>
        </div>
        <span className="qx-hint qx-hint--sm">
          Same check as <code className="qx-code">quox brand check {brand.slug} draft.txt{channel ? ` --channel ${channel}` : ''}</code>. Nothing is saved.
        </span>
      </form>

      {state.error && <div className="qx-banner qx-banner--error" data-testid="brandq-check-error">{state.error}</div>}

      {result && (
        <div className="qx-card qx-stack qx-stack--compact" data-testid="brandq-check-result">
          <div className="qx-row qx-row--apart qx-row--wrap">
            {result.pass ? (
              <span className="qx-pill qx-pill--success">PASS</span>
            ) : (
              <span className="qx-pill qx-pill--danger">FAIL</span>
            )}
            <span className="qx-row qx-row--tight">
              <span className="qx-pill qx-pill--ghost qx-pill--xs">{result.hardFails} hard</span>
              <span className="qx-pill qx-pill--ghost qx-pill--xs">{result.softFails} soft</span>
              <span className="qx-pill qx-pill--ghost qx-pill--xs">revision {result.revision}</span>
            </span>
          </div>
          {failed.length === 0 && <span>No rule failed.</span>}
          {[['Hard findings', hard], ['Soft findings', soft]].map(([title, rows]) => rows.length > 0 && (
            <div key={title} className="qx-stack qx-stack--tight">
              <strong>{title}</strong>
              {rows.map((r) => (
                <div key={r.ruleId} className="qx-host-row qx-stack qx-stack--tight" data-testid="brandq-finding">
                  <div className="qx-row qx-row--tight qx-row--wrap" style={{ alignItems: 'center' }}>
                    <code className="qx-code">{r.ruleId}</code>
                    <span className={`qx-severity ${r.severity === 'hard' ? 'qx-severity--high' : 'qx-severity--low'}`}>{r.severity}</span>
                    {r.layer && <span className="qx-chip qx-chip--xs">{r.layer}</span>}
                  </div>
                  {r.message && <span>{r.message}</span>}
                  {(r.matches || []).slice(0, 5).map((m, i) => (
                    <span key={`${m.index}-${i}`} className="qx-hint qx-hint--sm">
                      at {m.index}: {excerpt(state.checked, m.index, (m.text || '').length)}
                    </span>
                  ))}
                </div>
              ))}
            </div>
          ))}
          {notEvaluated.length > 0 && (
            <span className="qx-hint qx-hint--sm">
              Not evaluated (judgement rules, no deterministic test): {notEvaluated.map((r) => r.ruleId).join(', ')}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
