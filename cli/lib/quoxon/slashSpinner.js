/**
 * INSTANT-FEEDBACK (owner 2026-10-26: "no spinner... I want a whirly thing like the npm install cursor"): one shared
 * helper for every async slash command. The dispatcher wraps the handler; if it is still pending after `firstMs`
 * (under 100 ms) a `⠋ <verb>…` line appears and turns at `frameMs`; it goes away when the handler settles (the result
 * line or the error replaces it), when the handler prints its first line (`stop`), or after `maxMs`.
 */
export const SPIN_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** `/inbox read all` -> `inbox`; the verb is the command word without its slash. */
export const spinnerVerb = (line) => String(line || '').trim().split(/\s+/)[0].replace(/^\/+/, '') || 'working';
export const spinnerText = (verb, i = 0) => `${SPIN_FRAMES[i % SPIN_FRAMES.length]} ${verb}…`;

/**
 * Run `fn` (returns a value or a promise). show(text) paints a frame, hide() clears it. register(stop) hands the caller
 * a way to cancel the spinner early. Always resolves/rejects exactly as fn does.
 */
export async function runWithSpinner(fn, { verb, show, hide, register, firstMs = 80, frameMs = 80, maxMs = 60000 } = {}) {
  let frame = 0, shown = false, done = false, first = null, iv = null, cap = null;
  const stop = () => {
    done = true;
    if (first) { clearTimeout(first); first = null; }
    if (iv) { clearInterval(iv); iv = null; }
    if (cap) { clearTimeout(cap); cap = null; }
    if (shown) { shown = false; hide?.(); }
  };
  first = setTimeout(() => {
    first = null;
    if (done) return;
    shown = true; show?.(spinnerText(verb, frame++));
    iv = setInterval(() => { if (!done) show?.(spinnerText(verb, frame++)); }, frameMs);
    cap = setTimeout(stop, maxMs);
  }, firstMs);
  register?.(stop);
  try { return await fn(); } finally { stop(); }
}
