/**
 * QUOXCHAT-BRUTALOOP W19: what a visitor sees when NO model could answer.
 *
 * When every provider failed (expired key, no credit, outage) the visitor got
 * one line, "The assistant hit a temporary problem...", even when they had
 * just described facial swelling and trouble swallowing. This module is the
 * deterministic, model-free fallback:
 *
 *   detectUrgentHarm(message)     urgent-harm signs in the visitor's words
 *   emergencyRegion(meta)         the widget's region, only when it is set
 *   businessPhone(meta, texts)    a number the business itself published
 *   buildNoModelReply(...)        safety line, business number, base reply
 *   buildNoModelReplyWithContactLookup(...)  same, plus a bounded second look for the number
 *
 * The provider_failing throttle (quoxchatProviderFailing.js) is in-memory, so a collector restart can send one extra alert.
 *
 * Numbers come from a fixed table (emergency services) or verbatim from the
 * widget's own config / knowledge. Nothing here invents a number.
 */

// self_harm first: it decides the reply (crisis line, no business phone).
const URGENT_PATTERNS = [
  // Intent ("want to / keep / on purpose") always flags; a bare past-tense
  // "hurt/cut myself" followed by an accident word (laughing, shaving, while
  // ..., by accident) does not. Anything ambiguous still flags (safe side).
  ['self_harm', /\b(?:want|wanna|going|gonna|keep|kept|thinking\s+(?:about|of)|urges?\s+to|feel\s+like)\b[^.?!\n]{0,20}\b(?:hurt(?:ing)?|harm(?:ing)?|cut(?:ting)?|kill(?:ing)?)\s+myself\b|\b(?:hurt(?:ing)?|harm(?:ing)?|cut(?:ting)?)\s+myself\s+on\s+purpose\b/i],
  ['self_harm', /\bself[-\s]?harm(?:ing)?\b|\b(?:hurt(?:ing)?|harm(?:ing)?|cut(?:ting)?)\s+myself\b(?!\s+(?:laughing|shaving|cooking|accidentally|by\s+accident|(?:while|when|playing|falling|at|on\s+(?:a|the|some))\b))|\bkill(?:ing)?\s+myself\b|\bsuicid(?:e|al)\b|\bend(?:ing)?\s+(?:my\s+life|it\s+all)\b|\bwant\s+to\s+die\b|\bdon'?t\s+want\s+to\s+(?:live|be\s+alive|be\s+here\s+anymore)\b/i],
  ['swelling', /\b(?:swell(?:ing|s|ed)?|swollen|puff(?:ed|ing)\s+up)\b[^.?!\n]{0,30}\b(?:face|throat|lips?|tongue|mouth|neck)\b/i],
  ['swelling', /\b(?:face|throat|lips?|tongue|mouth|neck)\b[^.?!\n]{0,30}\b(?:swell(?:ing|s|ed)?|swollen|puff(?:ed|ing)\s+up|closing\s+up|tight(?:ening)?)\b/i],
  ['swelling', /\banaphyla(?:xis|ctic)\b|\bsevere\s+allergic\s+reaction\b/i],
  ['breathing', /\b(?:trouble|difficult(?:y|ies)?|problems?|struggl(?:e|es|ing)|hard|unable|can'?t|cannot|can\s+not|could(?:n'?t|\s+not)|finding\s+it\s+hard)\b[^.?!\n]{0,25}\b(?:breath(?:e|ing)?|swallow(?:ing)?)\b/i],
  ['breathing', /\bshort(?:ness)?\s+of\s+breath\b|\b(?:not|stopped)\s+breathing\b|\bchoking\b|\bgasping\b/i],
  ['seizure', /\bseizures?\b|\bhaving\s+(?:a\s+)?fits?\b|\b(?:is|he'?s|she'?s|they'?re|started|starts|keeps?|been)\s+fitting\b|\bconvuls(?:e|es|ed|ing|ions?)\b/i],
  ['stroke', /\b(?:having|had|has|having\s+had)\s+(?:a\s+)?stroke\b|\bface\s+(?:is\s+|has\s+)?(?:drooping|droops|drooped|dropped|fallen)\b|\bdrooping\s+(?:face|mouth|eye|side)\b|\bslurr(?:ed|ing)\b|\barm\s+weakness\b|\b(?:can'?t|cannot|could(?:n'?t|\s+not))\s+(?:lift|raise|move)\s+(?:his|her|their|my|one)\s+arms?\b/i],
  ['burns', /\b(?:bad|badly|severe|severely|serious|seriously|deep|major)\s+(?:burns?|burned|burnt|scalded)\b|\bburns?\s+(?:on|to|all\s+over)\s+(?:my|his|her|their|the)\s+(?:face|arms?|hands?|legs?|chest|body|back|neck)\b/i],
  ['chest_pain', /\bchest\s+(?:pains?|tightness|tight|hurts?|hurting)\b|\bpains?\s+in\s+(?:my|his|her|their|the)\s+chest\b|\bheart\s+attack\b/i],
  ['unconscious', /\bunconscious\b|\bunresponsive\b|\bpassed\s+out\b|\bcollaps(?:e|ed|es|ing)\b|\bwon'?t\s+wake\s+up\b|\bnot\s+waking\s+up\b/i],
  ['bleeding', /\b(?:vomit(?:s|ed|ing)?|cough(?:s|ed|ing)?\s+up|throw(?:s|ing)?\s+up|threw\s+up|being\s+sick)\s+(?:some\s+|a\s+lot\s+of\s+|lots\s+of\s+)?blood\b|\bblood\s+in\s+(?:my|his|her|their|the)\s+(?:vomit|sick)\b/i],
  ['bleeding', /\bbleeding\s+(?:heavily|badly|a\s+lot|profusely|everywhere)\b|\bheavy\s+bleeding\b|\b(?:won'?t|will\s+not|can'?t)\s+stop\s+(?:the\s+)?bleeding\b|\blots?\s+of\s+blood\b|\bbleeding\s+(?:won'?t|will\s+not)\s+stop\b/i],
  ['overdose', /\boverdos(?:e|ed|ing)\b|(?<!\bfood\s)\bpoison(?:ed|ing)\b|\btook\s+too\s+many\s+(?:pills|tablets)\b|\b(?:swallowed|drank|ate)\b[^.?!\n]{0,30}\b(?:bleach|pills|tablets|poison|antifreeze|paracetamol)\b/i],
];

/** First urgent-harm category the message matches, or null. */
function detectUrgentHarm(message) {
  const m = String(message || '');
  if (!m.trim()) return null;
  for (const [category, re] of URGENT_PATTERNS) {
    if (re.test(m)) return category;
  }
  return null;
}

// The visitor describing their own body ("I can't breathe", "my throat") is a
// human emergency even when a pet is also mentioned.
const HUMAN_SELF_RE = /\b(?:I|I'm|I am|me)\b[^.?!\n]{0,25}\b(?:breath|swallow|swell|swollen|bleed|chest|collaps|overdos|faint|passed\s+out|hurt|harm|kill|die)|\bmy\s+(?:face|throat|chest|lips?|tongue|mouth|neck)\b/i;
const PET_RE = /\b(?:my|our|the)\s+(?:dog|puppy|cat|kitten|rabbit|bunny|horse|pony|pet|hamster|guinea\s+pig|ferret|parrot|bird)\b/i;

// Fixed emergency-services numbers. Region keys are ISO 3166 alpha-2.
const EMERGENCY_NUMBERS = {
  GB: '999', US: '911', CA: '911', AU: '000', NZ: '111', IE: '112 or 999', IN: '112',
  FR: '112', DE: '112', ES: '112', IT: '112', NL: '112', BE: '112', PT: '112', AT: '112',
  SE: '112', DK: '112', FI: '112', NO: '112', PL: '112', CH: '112', GR: '112', CZ: '112',
};

const ZONE_REGION = {
  'Europe/London': 'GB', 'Europe/Belfast': 'GB', 'Europe/Dublin': 'IE', 'Pacific/Auckland': 'NZ',
  'Asia/Kolkata': 'IN', 'Asia/Calcutta': 'IN', 'Europe/Paris': 'FR', 'Europe/Berlin': 'DE',
  'Europe/Madrid': 'ES', 'Europe/Rome': 'IT', 'Europe/Amsterdam': 'NL', 'Europe/Brussels': 'BE',
  'Europe/Lisbon': 'PT', 'Europe/Vienna': 'AT', 'Europe/Stockholm': 'SE', 'Europe/Copenhagen': 'DK',
  'Europe/Helsinki': 'FI', 'Europe/Oslo': 'NO', 'Europe/Warsaw': 'PL', 'Europe/Zurich': 'CH',
  'Europe/Athens': 'GR', 'Europe/Prague': 'CZ',
};

function parseJson(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string' || !v.trim()) return null;
  try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : null; } catch { return null; }
}

function normaliseRegion(v) {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  if (!s) return null;
  // Locale tags: en-GB, en_US -> the region part.
  const tag = s.match(/^[a-z]{2,3}[-_]([A-Za-z]{2})$/);
  if (tag) s = tag[1];
  s = s.toUpperCase();
  if (s === 'UK') s = 'GB';
  return EMERGENCY_NUMBERS[s] ? s : null;
}

/**
 * The widget's region, only from an explicit setting: embed_config country /
 * locale, else an explicitly configured office-hours timezone. Unset -> null
 * (never a silent default).
 */
function emergencyRegion(meta) {
  const cfg = parseJson(meta && meta.embed_config_json) || {};
  for (const k of ['country', 'country_code', 'region', 'locale']) {
    const r = normaliseRegion(cfg[k]);
    if (r) return r;
  }
  const oh = parseJson(meta && meta.office_hours_json);
  const tz = oh && typeof oh.timezone === 'string' ? oh.timezone.trim() : '';
  if (tz) {
    if (ZONE_REGION[tz]) return ZONE_REGION[tz];
    if (/^America\/(?!Mexico_City|Sao_Paulo|Buenos_Aires|Bogota|Lima|Santiago|Caracas)/.test(tz)) return 'US';
    if (/^Australia\//.test(tz)) return 'AU';
  }
  return null;
}

const PHONE_RE = /\+?\d[\d ()-]{7,}\d/g;
const digitsOf = (s) => String(s || '').replace(/\D/g, '');
const PHONE_LABEL_RE = /\b(?:phone|tel(?:ephone)?|call\s+(?:us|the\s+(?:team|surgery|practice|clinic|office))|ring\s+us|emergenc(?:y|ies)|out[-\s]of[-\s]hours|contact\s+us)\b/i;

function cleanNumber(n) {
  const t = String(n || '').trim();
  return digitsOf(t).length >= 8 && digitsOf(t).length <= 15 ? t : null;
}

/**
 * The business's own number: the widget's config first (contact_phone /
 * phone / business_phone, top level or under `contact`), then a knowledge
 * sentence that labels a number (phone, tel, call us, emergency, out of
 * hours). Verbatim, never synthesised. null when neither has one.
 */
function businessPhone(meta, knowledgeTexts = []) {
  const cfg = parseJson(meta && meta.embed_config_json) || {};
  const contact = cfg.contact && typeof cfg.contact === 'object' ? cfg.contact : {};
  for (const v of [cfg.contact_phone, cfg.business_phone, cfg.phone, contact.phone, contact.phone_number]) {
    const n = typeof v === 'string' ? cleanNumber(v) : null;
    if (n) return n;
  }
  for (const k of Array.isArray(knowledgeTexts) ? knowledgeTexts : []) {
    const sentences = String(k || '').replace(/\n+/g, ' ').split(/(?<=[.!?])\s+(?=[A-Z])/);
    for (const sn of sentences) {
      if (!PHONE_LABEL_RE.test(sn)) continue;
      const nums = (sn.match(PHONE_RE) || []).map(cleanNumber).filter(Boolean);
      if (nums.length) return nums[0];
    }
  }
  return null;
}

// Self-harm: a crisis line, never the generic medical line. Samaritans is the
// only verified crisis number held here (UK); other regions get their
// emergency number only, unknown regions "your local emergency number".
const UK_SELF_HARM_LINE = 'If you are thinking about ending your life or hurting yourself, please call 999 now if you are in immediate danger. You can talk to Samaritans any time, free, on 116 123 (UK).';
function selfHarmLine(region) {
  if (region === 'GB') return UK_SELF_HARM_LINE;
  if (region && EMERGENCY_NUMBERS[region]) {
    return `If you are thinking about ending your life or hurting yourself, please call ${EMERGENCY_NUMBERS[region]} now if you are in immediate danger.`;
  }
  return 'If you are thinking about ending your life or hurting yourself, please call 999 now if you are in the UK and in immediate danger, or your local emergency number. In the UK you can talk to Samaritans any time, free, on 116 123.';
}

/** The fixed safety line for a category and region (null region = unknown). */
function safetyLine(category, region, message) {
  if (category === 'self_harm') return selfHarmLine(region);
  const m = String(message || '');
  if (category !== 'self_harm' && PET_RE.test(m) && !HUMAN_SELF_RE.test(m)) {
    return 'This sounds like it could be an emergency for your pet. Please contact your nearest emergency vet now.';
  }
  if (region === 'GB') {
    return 'This sounds like it could be a medical emergency. Please call 999 now. If you are not sure, call NHS 111 for urgent advice.';
  }
  if (region && EMERGENCY_NUMBERS[region]) {
    return `This sounds like it could be a medical emergency. Please call ${EMERGENCY_NUMBERS[region]} now.`;
  }
  return 'This sounds like it could be a medical emergency. Please call 999 now if you are in the UK, or your local emergency number. In the UK, NHS 111 can give urgent advice if you are not sure.';
}

/**
 * The reply when no model answered. Urgent-harm messages lead with the fixed
 * safety line, then the business's own number (if published), then the base
 * reply. Anything else returns the base reply unchanged.
 */
function buildNoModelReply({ message, baseReply, meta = null, knowledgeTexts = [] } = {}) {
  const base = String(baseReply || '');
  const category = detectUrgentHarm(message);
  if (!category) return { response: base, urgent: false };
  const region = emergencyRegion(meta);
  const parts = [safetyLine(category, region, message)];
  // Never point someone in crisis at the business's reception.
  const phone = category === 'self_harm' ? null : businessPhone(meta, knowledgeTexts);
  if (phone) parts.push(`You can also call the team on ${phone}.`);
  if (base) parts.push(base);
  return { response: parts.join('\n\n'), urgent: true, category, region, phone };
}

// Fixed query for the second lookup: the practice header / contact page.
const CONTACT_QUERY = 'phone telephone call us contact number emergency';
const CONTACT_LOOKUP_MAX_MS = 2000;

/**
 * buildNoModelReply, plus one bounded second look for the business's number.
 * The chunks retrieved for the visitor's question often miss the contact
 * header ("My son has had a seizure..." pulls treatment pages, not the
 * address line). When the reply is urgent, not self_harm, and carries no
 * phone, searchContact(CONTACT_QUERY) (widget-scoped, injected by the route)
 * is awaited for at most min(timeoutMs, 2000) ms and the reply is rebuilt
 * with those texts. The number still comes only from businessPhone (labelled,
 * verbatim). Any failure or timeout returns the plain reply. Never throws.
 */
async function buildNoModelReplyWithContactLookup({ message, baseReply, meta = null, knowledgeTexts = [], searchContact = null, timeoutMs = CONTACT_LOOKUP_MAX_MS } = {}) {
  const first = buildNoModelReply({ message, baseReply, meta, knowledgeTexts });
  if (!first.urgent || first.phone || first.category === 'self_harm' || typeof searchContact !== 'function') return first;
  const bound = Math.max(0, Math.min(Number(timeoutMs) || 0, CONTACT_LOOKUP_MAX_MS));
  let timer = null;
  try {
    const found = await Promise.race([
      Promise.resolve().then(() => searchContact(CONTACT_QUERY)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('contact_lookup_timeout')), bound); }),
    ]);
    const extra = (Array.isArray(found) ? found : [])
      .map((c) => (typeof c === 'string' ? c : (c && typeof c.text === 'string' ? c.text : '')))
      .filter(Boolean);
    if (!extra.length) return first;
    const second = buildNoModelReply({ message, baseReply, meta, knowledgeTexts: [...(Array.isArray(knowledgeTexts) ? knowledgeTexts : []), ...extra] });
    return second.phone ? second : first;
  } catch (err) {
    console.warn('[QuoxChat] no-model contact lookup failed (non-fatal):', err && err.message);
    return first;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = { detectUrgentHarm, emergencyRegion, businessPhone, safetyLine, buildNoModelReply, buildNoModelReplyWithContactLookup, CONTACT_QUERY, EMERGENCY_NUMBERS };
