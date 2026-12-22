/**
 * quox#2222 VULCAN changes (2026-12-14): text the window posts into a slot on its own (/oculus on shares, /observe
 * notes) can be RELAYED off the box to Discord/Telegram. Mask secret shapes before any such post. The transcript
 * scrubber (transcript.js scrub: JWT, Bearer, sk-, gh*_ / xox* / AKIA, key=value, PIN/card shapes) runs first; the
 * shapes it does not know come after. A long run is masked only when it looks random (letters AND digits, or 48+
 * hex), so a 40-character commit SHA and ordinary words stay readable.
 */
import { scrub } from './transcript.js';

const SHAPES = [
  [/-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*KEY-----|$)/g, '[redacted-private-key]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/:@]+:[^\s\/@]+@/gi, '$1[redacted]@'],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g, '[redacted-key]'],
  [/\bwhsec_[A-Za-z0-9+\/=]{8,}/g, '[redacted-key]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, '[redacted-key]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[redacted-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-key]'],
  [/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]'],
  [/\b(?:gsk|hf)_[A-Za-z0-9]{20,}/g, '[redacted-key]'],
];

const LONG_HEX = /\b[0-9a-fA-F]{48,}\b/g;
const LONG_B64 = /(?<![A-Za-z0-9+\/_=-])[A-Za-z0-9+\/_-]{40,}={0,2}(?![A-Za-z0-9+\/_=-])/g;
const looksRandom = (t) => /[A-Za-z]/.test(t) && /\d/.test(t) && /[A-Z]/.test(t) && /[a-z]/.test(t);

/** -> the text with every secret shape masked; never throws. */
export function maskForRelay(text) {
  let out = String(text ?? '');
  for (const [re, rep] of SHAPES) out = out.replace(re, rep);
  out = scrub(out);
  out = out.replace(LONG_HEX, '[redacted-hex]');
  out = out.replace(LONG_B64, (m) => (looksRandom(m) ? '[redacted-blob]' : m));
  return out;
}
