/**
 * /connect: the one-time "connect my X" page (VAULT-OAUTH P2).
 *
 * Quox hands a person a link `<app address>/connect#t=<ticket>`. The ticket rides the #fragment, which
 * the browser never sends, so it never reaches a request line, an access log or a Referer. This page:
 *   1. reads #t= once and strips it from the address bar straight away;
 *   2. POSTs it to /api/auth/connect/open (signed-in session, must be the person the link was made
 *      for) and gets back a form token plus the field DEFINITIONS from the vault registry;
 *   3. renders the form (secret fields are password inputs, autocomplete off);
 *   4. POSTs the fields once to /api/auth/connect/submit (CSRF via authFetch); the server runs a
 *      live test before anything is stored, and answers in plain words.
 *   P6 (kind oauth, Google): one button POSTs the form token to /api/auth/connect/oauth/start and goes
 *   to the consent URL it returns; Google comes back to /api/connect/google/callback, which answers.
 * Headers (no-referrer, frame-ancestors 'none', X-Frame-Options DENY) are set on this page by
 * nginx (location = /connect). No per-page CSS: global qx-* classes only.
 */
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { extractTicket } from './connectTicketLink';

/** https, or plain http only to this machine (dev). The server enforces the same rule on submit. */
export function pageTransportIsSafe(loc = window.location) {
    if (loc.protocol === 'https:') return true;
    const h = String(loc.hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.endsWith('.localhost');
}

/** Reads #t= once and strips the fragment from the address bar. Returns { ticket, problem }. */
function readTicketOnce() {
    const read = extractTicket(window.location.hash);
    if (window.location.hash) {
        try { window.history.replaceState(null, '', window.location.pathname); } catch { /* best effort */ }
    }
    return read;
}

export default function ConnectView() {
    const { authFetch, isAuthenticated, loading } = useAuth();
    const ticketRef = useRef(undefined);
    const linkProblem = useRef(null);
    if (ticketRef.current === undefined) {
        const read = readTicketOnce();
        ticketRef.current = read.ticket;
        linkProblem.current = read.problem;
    }

    // phase: loading | nolink | truncated | insecure | signin | invalid | form | submitting | oauth | redirecting | done | failed
    const [phase, setPhase] = useState('loading');
    const [info, setInfo] = useState(null); // { label, form_token, fields }
    const [values, setValues] = useState({});
    const [message, setMessage] = useState('');
    const opened = useRef(false);

    useEffect(() => {
        if (loading || opened.current) return;
        // No server call for these two: there is no whole ticket to send, and saying "expired" would be untrue.
        if (!ticketRef.current) { setPhase(linkProblem.current === 'truncated' ? 'truncated' : 'nolink'); return; }
        // Plain http on a network: show why, and do not even open the link (it stays unused).
        if (!pageTransportIsSafe()) { ticketRef.current = null; setPhase('insecure'); return; }
        if (!isAuthenticated) { setPhase('signin'); return; }
        opened.current = true;
        (async () => {
            try {
                const r = await authFetch('/api/auth/connect/open', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ticket: ticketRef.current }),
                });
                ticketRef.current = null;
                const body = await r.json().catch(() => null);
                if (r.status === 426) { setPhase('insecure'); return; }
                if (r.status === 403) { setMessage(body?.message || 'Only the person the link was made for can use it.'); setPhase('failed'); return; }
                if (!r.ok || !body || !body.form_token) { setPhase('invalid'); return; }
                if (body.secure_transport === false) { setPhase('insecure'); return; }
                // P6: Google consent. One button sends the person to Google; Google sends them back to Quox.
                if (body.kind === 'oauth') { setInfo(body); setPhase('oauth'); return; }
                if (body.kind !== 'secret_form') { setMessage(`${body.label} connects through its own sign-in page, which Quox does not offer yet.`); setPhase('failed'); return; }
                const initial = {};
                for (const f of body.fields || []) {
                    if (f.type === 'boolean') initial[f.key] = f.default === true;
                    else initial[f.key] = f.default != null && !f.secret ? String(f.default) : '';
                }
                setValues(initial);
                setInfo(body);
                setPhase('form');
            } catch {
                setPhase('invalid');
            }
        })();
    }, [loading, isAuthenticated, authFetch]);

    const submit = async (e) => {
        e.preventDefault();
        if (!info) return;
        setPhase('submitting');
        setMessage('');
        try {
            const r = await authFetch('/api/auth/connect/submit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ form_token: info.form_token, fields: values }),
            });
            const body = await r.json().catch(() => ({}));
            if (r.status === 426) { setValues({}); setPhase('insecure'); return; }
            if (r.status === 400) { setMessage(body.message || 'Please check the form.'); setPhase('form'); return; }
            // Past this point the link is spent: drop every typed value from memory.
            setValues({});
            if (r.ok && body.status === 'connected') { setMessage(body.summary); setPhase('done'); return; }
            if (body.status === 'failed') { setMessage(body.summary); setPhase('failed'); return; }
            if (r.status === 403) { setMessage(body.message || 'You do not have permission to save credentials in this organisation.'); setPhase('failed'); return; }
            setPhase('invalid');
        } catch {
            setMessage('Quox could not be reached. Nothing was sent twice; ask Quox for a new link if this keeps happening.');
            setPhase('failed');
        }
    };

    const startConsent = async () => {
        if (!info) return;
        setPhase('redirecting');
        setMessage('');
        try {
            const r = await authFetch('/api/auth/connect/oauth/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ form_token: info.form_token }),
            });
            const body = await r.json().catch(() => ({}));
            if (r.ok && typeof body.authorize_url === 'string' && body.authorize_url.startsWith('https://')) {
                window.location.assign(body.authorize_url);
                return;
            }
            if (r.status === 409) { setMessage(body.message || 'This Quox is not set up for that sign-in yet.'); setPhase('failed'); return; }
            setPhase('invalid');
        } catch {
            setMessage('Quox could not be reached.');
            setPhase('failed');
        }
    };

    const set = (key, v) => setValues((prev) => ({ ...prev, [key]: v }));
    const fields = info?.fields || [];
    const main = fields.filter((f) => f.required || f.secret);
    const extra = fields.filter((f) => !f.required && !f.secret);

    const renderField = (f) => {
        if (f.type === 'boolean') {
            return (
                <label key={f.key} className="qx-checkbox">
                    <input type="checkbox" checked={Boolean(values[f.key])} onChange={(e) => set(f.key, e.target.checked)} />
                    <span className="qx-checkbox__box" />
                    {f.label}
                </label>
            );
        }
        return (
            <div key={f.key} className="qx-field">
                <label className={`qx-field__label${f.required ? ' qx-field__label--required' : ''}`} htmlFor={`connect-${f.key}`}>{f.label}</label>
                <input
                    id={`connect-${f.key}`}
                    className="qx-input"
                    name={f.key}
                    type={f.secret ? 'password' : (f.type === 'number' ? 'number' : 'text')}
                    autoComplete="off"
                    spellCheck={false}
                    required={f.required}
                    placeholder={f.placeholder || ''}
                    value={values[f.key] ?? ''}
                    onChange={(e) => set(f.key, e.target.value)}
                />
                {f.help ? <span className="qx-field__hint">{f.help}</span> : null}
            </div>
        );
    };

    const icon = (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
        </svg>
    );

    return (
        <div className="qx-view">
            <div className="qx-pad">
                <div className="qx-card qx-stack" style={{ maxWidth: 480, margin: '48px auto' }}>
                    <h1 className="qx-section-title">{info ? `Connect ${info.label}` : 'Connect'}</h1>

                    {phase === 'loading' && <div className="qx-spinner" aria-label="Loading" />}

                    {phase === 'nolink' && (
                        <div className="qx-banner qx-banner--info">
                            This page opens from a connect link. Ask Quox in chat to connect your account (for example "connect my Gmail"), then open the link it gives you.
                        </div>
                    )}

                    {phase === 'truncated' && (
                        <div className="qx-banner qx-banner--warn">
                            This link looks cut short, so nothing was sent and it is still unused. Copy the whole link from Quox (it may have wrapped onto two lines), or ask Quox for a new one.
                        </div>
                    )}

                    {phase === 'insecure' && (
                        <div className="qx-banner qx-banner--warn">
                            This Quox is open over plain http, so a password typed here could be read by anyone on the network. Quox will not take it this way. Open Quox at its https address, then ask Quox for a new link.
                        </div>
                    )}

                    {phase === 'signin' && (
                        <div className="qx-banner qx-banner--info">
                            Sign in to Quox first, then open the link from Quox again. The link still works until it expires.
                            {' '}<a href="/login">Sign in</a>
                        </div>
                    )}

                    {phase === 'invalid' && (
                        <div className="qx-banner qx-banner--warn">
                            This connect link is not valid any more. Links work once, for ten minutes, and only for the person they were made for. Ask Quox for a new one.
                        </div>
                    )}

                    {(phase === 'form' || phase === 'submitting') && (
                        <form className="qx-stack" onSubmit={submit} autoComplete="off">
                            <p className="qx-field__hint">
                                What you type here goes straight to your Quox vault. It is never shown in chat or written to a log. Quox tests it first and keeps nothing if the test fails.
                            </p>
                            {message && <div className="qx-banner qx-banner--error">{message}</div>}
                            {main.map(renderField)}
                            {extra.length > 0 && (
                                <details className="qx-disclosure">
                                    <summary className="qx-disclosure__head">Server settings (already filled in)</summary>
                                    <div className="qx-disclosure__body qx-stack qx-stack--tight">{extra.map(renderField)}</div>
                                </details>
                            )}
                            <button type="submit" className="qx-btn qx-btn--primary" disabled={phase === 'submitting'}>
                                {icon} {phase === 'submitting' ? 'Testing the connection' : 'Test and connect'}
                            </button>
                        </form>
                    )}

                    {(phase === 'oauth' || phase === 'redirecting') && (
                        <div className="qx-stack">
                            <p className="qx-field__hint">
                                {info?.label} connects through Google. Google asks you to allow access, then sends you back to Quox. Quox never sees your Google password, and tests the access before it keeps anything.
                            </p>
                            <button type="button" className="qx-btn qx-btn--primary" onClick={startConsent} disabled={phase === 'redirecting'}>
                                {icon} {phase === 'redirecting' ? 'Opening Google' : 'Continue to Google'}
                            </button>
                        </div>
                    )}

                    {phase === 'done' && <div className="qx-banner qx-banner--success">{message}. You can close this page and go back to Quox.</div>}
                    {phase === 'failed' && (
                        <div className="qx-banner qx-banner--error">
                            {message} Ask Quox for a new link to try again.
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
