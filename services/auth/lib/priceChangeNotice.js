/**
 * QC-BRUTALOOP-W18 #4: admin visibility for price-change notices. A notice
 * ("From 1 January 2026, all room hire prices rise by 10% ...") changes figures
 * listed in a SIBLING source that never mentions the new date. Nothing in the
 * old file says so, so Go live passed with no warning. Pure; no I/O.
 *
 * Minimal duplicate of the collector's lib/quoxchatPriceChange.js notice
 * detection (the services do not share code); both are pinned by the same
 * fixture, services/collector/test/fixtures/w18-price-change-corpus.json.
 */
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const STOP = new Set(['all', 'the', 'a', 'an', 'our', 'your', 'and', 'of', 'are', 'is', 'unchanged', 'price', 'prices', 'fee', 'fees', 'rate', 'rates', 'per', 'for', 'will', 'remain', 'stay', 'same', 'not', 'change', 'changed']);
const stem = (w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stem);
const VERB = '(?:rise|rises|increase|increases|go(?:es)? up|fall|falls|decrease|decreases|drop|drops)';
// W19: "our private fees WILL rise by 8%" (future tense) is a notice too.
const MODAL = '(?:(?:will|shall)\\s+|are\\s+going\\s+to\\s+)?';
const NOTICE_RE = new RegExp(`(?:^|[\\s,])(?:all\\s+)?([a-z][a-z \\-]{2,40}?)\\s+(?:prices?|rates?|fees?|charges?)\\s+${MODAL}${VERB}\\s+by\\s+\\d+(?:\\.\\d+)?\\s*%`, 'i');
const TO_RE = /(?:^|[\s,])(?:the\s+)?([a-z][a-z \-]{2,40}?)\s+(?:prices?|rates?|fees?)\s+(?:(?:will|shall)\s+)?(?:rises?|changes?|increases?|goes?\s+up|falls?)\s+to\s+£\s?\d/i;

function isoOf(y, mi, d) {
  return `${String(y).padStart(4, '0')}-${String(mi + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
const monIdx = (s) => MONTHS.indexOf(String(s).slice(0, 3).toLowerCase());
/** All dates in a text as ISO strings (month-only dates use day 1). */
export function datesIn(text) {
  const out = [];
  const s = String(text || '');
  for (const m of s.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON}\\b\\.?,?\\s+(\\d{4})\\b`, 'gi'))) out.push(isoOf(m[3], monIdx(m[2]), Number(m[1])));
  for (const m of s.matchAll(new RegExp(`\\b${MON}\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi'))) out.push(isoOf(m[3], monIdx(m[1]), Number(m[2])));
  for (const m of s.matchAll(new RegExp(`\\b${MON}\\b\\.?,?\\s+(\\d{4})\\b`, 'gi'))) out.push(isoOf(m[2], monIdx(m[1]), 1));
  return [...new Set(out)].sort();
}

// W19: the date a change takes effect, anchored by "from", "on or after",
// "with effect from" (so a letter's own date is not mistaken for it).
const ANCHOR = '(?:with\\s+effect\\s+from|effective\\s+(?:from|on)|starting(?:\\s+(?:from|on))?|as\\s+of|on\\s+or\\s+after|from)\\s+(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?';
const anchoredDate = (s) => {
  const m = new RegExp(`\\b${ANCHOR}((?:\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?)?${MON}\\b\\.?(?:\\s+\\d{1,2}(?:st|nd|rd|th)?)?,?\\s+\\d{4})`, 'i').exec(String(s || ''));
  // One date expression: the day form sorts after its month-only reading.
  return m ? datesIn(m[1]).slice(-1)[0] || null : null;
};
// "Lab fees are not changing." / "NHS charges ... are not affected": the subject is excluded.
const NOT_CHANGING_RE = /^(.*?)\b(?:is|are)\b.*\bnot\s+(?:changing|affected|going\s+up|rising|increasing)\b/i;

function parseNotice(text) {
  const sents = String(text || '').split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  const exclusions = new Set();
  for (const s of sents) {
    if (/\bunchanged\b|\bunaffected\b/i.test(s)) for (const w of words(s.replace(/\b(?:unchanged|unaffected)\b/ig, ''))) if (!STOP.has(w)) exclusions.add(w);
    const nc = NOT_CHANGING_RE.exec(s);
    if (nc) for (const w of words(nc[1])) if (!STOP.has(w) && w !== 'charge') exclusions.add(w);
  }
  const docAnchored = sents.map(anchoredDate).find(Boolean) || null;
  for (const s of sents) {
    const m = NOTICE_RE.exec(s) || TO_RE.exec(s);
    if (!m) continue;
    const cat = m[1].replace(/^(?:from\b.*?,\s*)/i, '').replace(/^(?:all|the|our)\s+/i, '').trim();
    const catWords = words(cat).filter((w) => !STOP.has(w));
    const d = anchoredDate(s) || datesIn(s)[0] || docAnchored;
    if (!catWords.length || !d) continue;
    return { cat_words: catWords, effective: d, exclusions: [...exclusions], sentence: s.slice(0, 300) };
  }
  return null;
}

/** What a file contributes to the check: { price_notice, price_digest } (either may be null). */
export function extractPriceInfo({ filename = '', text = '' } = {}) {
  const t = String(text || '').slice(0, 200000);
  const lines = t.split(/\r?\n/);
  const first = lines.find((l) => l.trim()) || '';
  // W19: XLSX rows read "Fee (£): 140", the currency symbol in the column header.
  const priced = lines.filter((l) => /[£$€]\s?\d|\([£$€]\)\s*:?\s*\d/.test(l)).slice(0, 40).map((l) => l.trim().slice(0, 200));
  return {
    price_notice: parseNotice(t),
    price_digest: priced.length ? {
      title_words: words(`${String(filename).replace(/\.[a-z0-9]{1,5}$/i, '')} ${first}`).slice(0, 20),
      lines: priced,
      dates: datesIn(t).slice(0, 20),
    } : null,
  };
}

const cfgOf = (r) => {
  let c = r?.config_json;
  if (typeof c === 'string') { try { c = JSON.parse(c); } catch { c = null; } }
  return c && typeof c === 'object' ? c : {};
};

const todayIso = (now) => { const d = now instanceof Date ? now : new Date(now ?? Date.now()); return isoOf(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };

/**
 * Rows ({ id?, name, config_json }) -> [{ name, notice, effective, future }] for
 * each priced, still active source whose category a later notice changes and
 * which carries no date on or after the notice's effective date. W19: future is
 * true when the effective date is after today (the list is still current until
 * then: "changes on <date>", not superseded).
 */
export function sourcesChangedByNotice(rows, { now = new Date() } = {}) {
  const today = todayIso(now);
  const list = Array.isArray(rows) ? rows : [];
  const out = [];
  for (const n of list) {
    const nc = cfgOf(n);
    const notice = nc.price_notice;
    if (!notice || nc.superseded === true || !Array.isArray(notice.cat_words)) continue;
    const excl = new Set(notice.exclusions || []);
    for (const s of list) {
      if (s === n) continue;
      const sc = cfgOf(s);
      const dg = sc.price_digest;
      if (!dg || sc.superseded === true || sc.price_notice) continue;
      if ((dg.dates || []).some((d) => d >= notice.effective)) continue;
      const titleHit = notice.cat_words.every((w) => (dg.title_words || []).includes(w));
      const live = (dg.lines || []).filter((l) => { const lw = new Set(words(l)); return ![...excl].some((x) => lw.has(x)); });
      if (!live.length) continue;
      const lineHit = live.some((l) => { const lw = new Set(words(l)); return notice.cat_words.every((w) => lw.has(w)); });
      if (!titleHit && !lineHit) continue;
      out.push({ id: s.id, name: s.name, notice: n.name, notice_id: n.id, effective: notice.effective, future: notice.effective > today });
    }
  }
  return out;
}

const FULL_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "2026-12-01" -> "1 December 2026" */
export const fmtIsoDate = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '')); return m ? `${Number(m[3])} ${FULL_MONTHS[Number(m[2]) - 1]} ${m[1]}` : String(iso || ''); };
/** W19: the list is still current; the notice changes it on a future date. */
export const futurePriceChangeMessage = (name, notice, effective) => `${name} lists figures that change on ${fmtIsoDate(effective)} (${notice}): they stay current until then, so keep the file and add the new figures, dated from ${fmtIsoDate(effective)}, before that date`;
export const priceChangeMessage = (name, notice) => `${name} lists figures a later notice changes (${notice}): add current figures or mark the old file reference-only`;
