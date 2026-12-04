// Plain-language slot attach (owner 2026-10-28): "attach to hitl slot" is a request for /slot hitl, so the window
// OFFERS that command (y/N) instead of sending the sentence to the model. Only these two phrasings match.
const ATTACH = /^\s*(?:attach\s+(?:me\s+)?to\s+(?:the\s+)?|attach\s+(?:the\s+)?|join\s+(?:the\s+)?)([A-Za-z0-9][A-Za-z0-9._-]{0,63})\s+slot\s*[.!]?\s*$/i;
export function parseSlotAttach(text) {
  if (typeof text !== 'string' || text.includes('\n') || text.startsWith('/')) return null;
  const m = ATTACH.exec(text);
  return m ? m[1] : null;
}
