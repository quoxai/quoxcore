'use strict';

/**
 * Fleet hardware health parser (HYPERION-NEXT P10).
 *
 * Pure functions from the output of the allowlisted bare-metal reads (ipmitool chassis/sdr/sel/fru,
 * dmidecode -t 17, storcli /c0 reads, smartctl -H, sensors, kernel journal lines) to ONE normalised
 * host report:
 *   { host, checked_at, overall, components, findings, dimms, power_restore_policy, sel_info, events, gaps }
 *
 * Every finding carries a plain-English meaning and action so a person (or chat) can act on it
 * without reading IPMI. Noise is classified as info on purpose: a cold room ("Lower Non-critical going
 * low" on an ambient sensor), chassis intrusion from racking, a cleared log and "ns" / "No Reading"
 * sensors must never page anyone.
 *
 * No I/O here. Time is passed in (checked_at), never read from the clock, so fixtures are stable.
 */

const RECENT_DAYS = 30;          // a critical SEL event inside this window is a live fault
const ACTIVE_MCE_DAYS = 14;      // kernel machine-check lines inside this window are an active warning
const DAY_MS = 24 * 60 * 60 * 1000;
const SEV_RANK = { ok: 0, info: 0, warn: 1, fault: 2 };
const COMPONENTS = ['fans', 'psu', 'temps', 'memory', 'cpu', 'raid', 'disks', 'power'];
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// ---------------------------------------------------------------------------
// Section split (the combined dump format the fixtures use)
// ---------------------------------------------------------------------------

/** Split a `=== NAME` sectioned dump into { host, sections: { NAME: text } }. */
function splitDump(text) {
  const sections = {};
  let host = null;
  let cur = null;
  for (const line of String(text || '').split('\n')) {
    const m = /^=== (\S+)(?: (.*))?$/.exec(line);
    if (m) {
      if (m[1] === 'HOST') { host = (m[2] || '').trim() || null; cur = null; continue; }
      if (m[1] === 'END') { cur = null; continue; }
      if (m[1] === 'RAID' && (m[2] || '').trim() === 'none') { sections.RAID_NONE = ''; cur = null; continue; }
      cur = m[1];
      sections[cur] = '';
      continue;
    }
    if (cur) sections[cur] += (sections[cur] ? '\n' : '') + line;
  }
  return { host, sections };
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

const TZ_OFFSET = { GMT: 0, UTC: 0, BST: 60, CET: 60, CEST: 120, EST: -300, EDT: -240, PST: -480, PDT: -420 };

/** "11/07/2026" + "03:05:55 AM GMT" -> ISO string, or null when unparseable (e.g. Pre-Init). */
function selTime(date, time) {
  const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(date || '').trim());
  const t = /^(\d{1,2}):(\d{2}):(\d{2})(?:\s*(AM|PM))?(?:\s+([A-Z]{2,5}))?$/.exec(String(time || '').trim());
  if (!d || !t) return null;
  let hh = Number(t[1]);
  if (t[4] === 'PM' && hh < 12) hh += 12;
  if (t[4] === 'AM' && hh === 12) hh = 0;
  const off = TZ_OFFSET[t[5] || 'UTC'] ?? 0;
  const ms = Date.UTC(Number(d[3]), Number(d[1]) - 1, Number(d[2]), hh, Number(t[2]), Number(t[3])) - off * 60000;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** "Nov 06 06:49:29" (year inferred from checkedAt) or "2026-11-06T06:49:29+0000" -> ISO, else null. */
function journalTime(line, checkedAtMs) {
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})([+-]\d{2}:?\d{2}|Z)?/.exec(line);
  if (iso) {
    const tz = iso[2] ? (iso[2] === 'Z' ? 'Z' : iso[2].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : 'Z';
    const ms = Date.parse(iso[1] + tz);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const m = /^([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2})/.exec(line);
  if (!m || MONTHS[m[1].toLowerCase()] === undefined) return null;
  const ref = new Date(checkedAtMs);
  let year = ref.getUTCFullYear();
  const month = MONTHS[m[1].toLowerCase()];
  if (month > ref.getUTCMonth()) year -= 1; // a December line read in January is last year
  return new Date(Date.UTC(year, month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]))).toISOString();
}

const NO_DATE = 'date not recorded by the BMC';
const dayLabel = (iso) => (iso ? iso.slice(0, 10) : NO_DATE);

/**
 * The REAL dates of a run of events. SEL entries stamped "Pre-Init <counter>" (logged before the BMC clock was
 * set) have no date; they count, but never stand in for one. -> { first, last, dated, undated } (ISO or null)
 */
function datedSpan(evs) {
  const ts = (evs || []).map((e) => e && e.ts).filter(Boolean).sort();
  return { first: ts[0] || null, last: ts[ts.length - 1] || null, dated: ts.length, undated: (evs || []).length - ts.length };
}

/** "on 2026-11-07" / "between 2026-11-07 and 2026-11-08" (+ how many had no date) / "(date not recorded by the BMC)". */
function spanText(span) {
  if (!span.first) return `(${NO_DATE})`;
  const a = dayLabel(span.first); const b = dayLabel(span.last);
  const when = a === b ? `on ${a}` : `between ${a} and ${b}`;
  return span.undated ? `${when} (plus ${span.undated} with no date recorded by the BMC)` : when;
}

/** Title suffix for one event: " on 2026-11-07" or " (date not recorded by the BMC)". */
const onDay = (iso) => (iso ? ` on ${dayLabel(iso)}` : ` (${NO_DATE})`);

/** Fields every finding built from logged events carries: dated first + last occurrence, and its basis. */
const eventDates = (span) => ({ basis: 'events', last_seen: span.last });
const ageDays = (iso, nowMs) => (iso ? (nowMs - Date.parse(iso)) / DAY_MS : Infinity);

// ---------------------------------------------------------------------------
// Per-command parsers
// ---------------------------------------------------------------------------

/** `ipmitool chassis status` -> { power_on, restore_policy, faults{...}, intrusion_active } | null */
function parseChassis(text) {
  const kv = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^([^:]+?)\s*:\s*(.*)$/.exec(line);
    if (m) kv[m[1].trim().toLowerCase()] = m[2].trim();
  }
  if (!('system power' in kv)) return null;
  const tf = (k) => kv[k] === 'true';
  return {
    power_on: kv['system power'] === 'on',
    restore_policy: kv['power restore policy'] || null,
    faults: {
      power_overload: tf('power overload'),
      main_power_fault: tf('main power fault'),
      power_control_fault: tf('power control fault'),
      drive_fault: tf('drive fault'),
      cooling_fault: tf('cooling/fan fault'),
    },
    intrusion_active: kv['chassis intrusion'] === 'active',
  };
}

/** `ipmitool sdr elist` -> [{ name, id, status, entity, reading, value, unit }] */
function parseSdr(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const p = line.split('|').map((s) => s.trim());
    if (p.length < 5 || !p[0]) continue;
    const reading = p.slice(4).join(' | ');
    const num = /^(-?\d+(?:\.\d+)?)\s+(RPM|degrees C|Volts|Amps|Watts|percent)$/.exec(reading);
    out.push({ name: p[0], id: p[1], status: p[2], entity: p[3], reading, value: num ? Number(num[1]) : null, unit: num ? num[2] : null });
  }
  return out;
}

/** `ipmitool sel info` -> { entries, percent_used, free_bytes, last_add, overflow } | null */
function parseSelInfo(text) {
  const kv = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^([^:]+?)\s*:\s*(.*)$/.exec(line);
    if (m) kv[m[1].trim().toLowerCase()] = m[2].trim();
  }
  if (!('entries' in kv)) return null;
  const last = /^(\S+)\s+(.+)$/.exec(kv['last add time'] || '');
  return {
    entries: Number(kv.entries) || 0,
    percent_used: kv['percent used'] && /\d/.test(kv['percent used']) ? Number(kv['percent used'].replace('%', '')) : null,
    free_bytes: kv['free space'] ? Number((kv['free space'].match(/\d+/) || [null])[0]) : null,
    last_add: last ? selTime(last[1], last[2]) : null,
    overflow: kv.overflow === 'true',
  };
}

/** `ipmitool sel elist` -> [{ record_id, ts, raw_time, sensor, event, direction, detail }] */
function parseSel(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const p = line.split('|').map((s) => s.trim());
    if (p.length < 5 || !/^[0-9a-fA-F]+$/.test(p[0])) continue;
    let dir = -1;
    for (let i = p.length - 1; i >= 4; i--) if (p[i] === 'Asserted' || p[i] === 'Deasserted') { dir = i; break; }
    const event = (dir === -1 ? p.slice(4) : p.slice(4, dir)).filter((x, i, a) => x || i < a.length - 1).join(' | ').replace(/\s+\|\s*$/, '').trim();
    out.push({
      record_id: p[0].toLowerCase(),
      ts: selTime(p[1], p[2]),
      raw_time: `${p[1]} ${p[2]}`.trim(),
      sensor: p[3],
      event,
      direction: dir === -1 ? null : p[dir],
      detail: dir === -1 ? '' : p.slice(dir + 1).join(' | '),
    });
  }
  return out;
}

/** `ipmitool fru print 0` -> { product, board, manufacturer } */
function parseFru(text) {
  const kv = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*([^:]+?)\s*:\s*(.*?)\s*$/.exec(line);
    if (m) kv[m[1].toLowerCase()] = m[2];
  }
  const clean = (v) => (v && v !== 'REDACTED' ? v : null);
  return { product: clean(kv['product name']) || clean(kv['board product']), board: clean(kv['board product']), manufacturer: clean(kv['product manufacturer']) };
}

/** Size text -> GB (number) or null for an empty slot. */
function sizeGb(v) {
  const m = /^(\d+(?:\.\d+)?)\s*(GB|MB|TB|GiB|MiB|TiB)\b/i.exec(String(v || '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2].toUpperCase().replace('I', '');
  return u === 'MB' ? n / 1024 : u === 'TB' ? n * 1024 : n;
}

/**
 * `dmidecode -t 17` -> { count, total_gb, empty_slots, slots:[{ locator, size_gb, type, speed, part }] }.
 * Accepts the real multi-line output and the tab-joined (paste) form the fixtures were captured in:
 * both are a sequence of `Key: value` tokens where each `Size:` starts a new device.
 */
function parseDimms(text) {
  const re = /(?:^|[\t\n])[ \t]*(Size|Locator|Type|Speed|Part Number):[ \t]*([^\t\n]*)/g;
  const devices = [];
  let cur = null;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const key = m[1];
    const val = m[2].trim();
    if (key === 'Size') { cur = { size: val }; devices.push(cur); continue; }
    if (!cur) continue;
    if (key === 'Locator' && cur.locator === undefined) cur.locator = val;
    else if (key === 'Type' && cur.type === undefined) cur.type = val;
    else if (key === 'Speed' && cur.speed === undefined) cur.speed = val;
    else if (key === 'Part Number' && cur.part === undefined) cur.part = val;
  }
  if (devices.length === 0) return null;
  const slots = [];
  let empty = 0;
  for (const d of devices) {
    const gb = sizeGb(d.size);
    if (gb === null) { empty += 1; continue; }
    slots.push({ locator: d.locator || null, size_gb: gb, type: d.type || null, speed: d.speed || null, part: d.part || null });
  }
  return { count: slots.length, total_gb: slots.reduce((a, s) => a + s.size_gb, 0), empty_slots: empty, slots };
}

/** EDAC sysfs counter lines -> { ce, ue } | null */
function parseEdac(text) {
  let ce = 0; let ue = 0; let seen = false;
  for (const line of String(text || '').split('\n')) {
    const m = /\/(ce_count|ue_count)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    seen = true;
    if (m[1] === 'ce_count') ce += Number(m[2]); else ue += Number(m[2]);
  }
  return seen ? { ce, ue } : null;
}

// Kernel lines that are boot-time chatter, not hardware errors.
const KERNEL_NOISE = /(HEST corrected error threshold|EDAC sbridge: Seeking|Giving out device to module|EDAC\s+\S+:\s+Ver:|EDAC MC\d+: Giving|mce: CPU\d+: Thermal monitoring enabled|mce: Using \d+ MCE banks)/i;
const KERNEL_MCE = /(Machine check events logged|\[Hardware Error\]|mce: .*error)/i;
const KERNEL_EDAC_ERR = /EDAC .*\b(CE|UE)\b.*error/i;

/** Kernel journal lines -> { mce:[{ts,line}], edac:[{ts,line}] } (noise dropped). */
function parseKernelHw(text, checkedAtMs) {
  const mce = []; const edac = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim() || KERNEL_NOISE.test(line)) continue;
    const ts = journalTime(line, checkedAtMs);
    if (KERNEL_EDAC_ERR.test(line)) edac.push({ ts, line: line.trim() });
    else if (KERNEL_MCE.test(line)) mce.push({ ts, line: line.trim() });
  }
  return { mce, edac };
}

/** storcli `/c0 show` (or the grep of it) -> { product, status } */
function parseStorcliCtrl(text) {
  const t = String(text || '');
  const product = (/Product Name\s*=\s*(.+)/.exec(t) || [])[1];
  const status = (/Controller Status\s*=\s*(.+)/.exec(t) || [])[1];
  if (!product && !status) return null;
  return { product: product ? product.trim() : null, status: status ? status.trim() : null };
}

/** storcli `/c0/bbu show` -> [{ model, state, temp }] */
function parseBbu(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(BBU|CVPM\S*|CacheVault\S*)\s+(\S+)\s+.*?(\d+)C\b/.exec(line.trim());
    if (m) out.push({ model: m[1], state: m[2], temp_c: Number(m[3]) });
  }
  return out;
}

/** storcli `/c0/vall show` -> [{ vd, type, state, size, name }] */
function parseVd(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(\d+\/\d+)\s+(\S+)\s+(\S+)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+([\d.]+ [KMGT]B)\s*(\S*)/.exec(line.trim());
    if (m) out.push({ vd: m[1], type: m[2], state: m[3], size: m[4], name: m[5] || null });
  }
  return out;
}

/** storcli `/c0/eall/sall show` -> [{ slot, did, state, size, intf, med, model }] */
function parsePd(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(\d+:\d+)\s+(\d+)\s+(\S+)\s+\S+\s+([\d.]+ [KMGT]B)\s+(\S+)\s+(\S+)\s+\S+\s+\S+\s+\S+\s+(\S+)/.exec(line.trim());
    if (m) out.push({ slot: m[1], did: Number(m[2]), state: m[3], size: m[4], intf: m[5], med: m[6], model: m[7] });
  }
  return out;
}

/** storcli `/c0/eall/sall show all` error counters -> [{ drive, media, other, predictive, smart_alert }] */
function parsePdErr(text) {
  const flat = String(text || '').replace(/\s+/g, ' ');
  const out = [];
  const re = /Drive (\/c\d+\/e\d+\/s\d+) State :(.*?)(?=Drive \/c\d+\/e\d+\/s\d+ :|$)/g;
  let m;
  while ((m = re.exec(flat)) !== null) {
    const body = m[2];
    const num = (k) => { const x = new RegExp(`${k} = (\\d+)`).exec(body); return x ? Number(x[1]) : null; };
    const sa = /S\.M\.A\.R\.T alert flagged by drive = (\w+)/.exec(body);
    out.push({ drive: m[1], media: num('Media Error Count'), other: num('Other Error Count'), predictive: num('Predictive Failure Count'), smart_alert: sa ? sa[1] === 'Yes' : null });
  }
  return out;
}

/** SMART lines ("<dev> <result line>") or raw `smartctl -H` output keyed by device -> [{ device, health }] */
function parseSmart(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(\/dev\/\S+)\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    out.push({ device: m[1], health: smartHealth(m[2]) });
  }
  return out;
}

function smartHealth(t) {
  const s = String(t || '');
  if (/result:\s*PASSED|SMART Health Status:\s*OK/i.test(s)) return 'passed';
  if (/result:\s*FAILED|SMART Health Status:\s*(?!OK)\S+/i.test(s)) return 'failed';
  return 'unknown';
}

/** `smartctl --scan` -> ['/dev/sda', ...] (only whole /dev/sdX nodes, the shape the allowlist admits) */
function parseSmartScan(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(\/dev\/sd[a-z]{1,2})\b/.exec(line.trim());
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** `sensors` -> [{ label, value_c }] for temperature lines */
function parseSensors(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^([^:]+):\s*\+?(-?\d+(?:\.\d+)?)\s*°C/.exec(line);
    if (m) out.push({ label: m[1].trim(), value_c: Number(m[2]) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

const isNs = (s) => s.status === 'ns' || /^(No Reading|Disabled)$/i.test(s.reading);
const isFanSensor = (s) => s.unit === 'RPM';
const isTempSensor = (s) => s.unit === 'degrees C';
const LOWER_BAD = /^(lcr|lnr)$/;
const UPPER_CRIT = /^(ucr|unr)$/;

function finding(severity, component, key, title, meaning, action, evidence, firstSeen = null, extra = {}) {
  return { severity, component, key, title, meaning, action, evidence: [].concat(evidence || []).filter(Boolean), first_seen: firstSeen, ...extra };
}

function firstAsserted(sel, pred) {
  const hits = sel.filter((e) => e.direction === 'Asserted' && pred(e) && e.ts).sort((a, b) => a.ts.localeCompare(b.ts));
  return hits.length ? hits[0].ts : null;
}

function selLine(e) {
  return `SEL ${e.record_id} ${e.raw_time}: ${e.sensor} | ${e.event}${e.direction ? ` | ${e.direction}` : ''}${e.detail ? ` | ${e.detail}` : ''}`;
}

function fanFindings(sdr, sel, chassis) {
  const out = [];
  const fans = sdr.filter((s) => isFanSensor(s) && !isNs(s));
  const red = sdr.find((s) => /^Fan Redundancy$/i.test(s.name) && !isNs(s));
  const redLost = !!(red && /Redundancy Lost/i.test(red.reading));
  const failed = [];
  for (const f of fans) {
    const dead = f.value === 0 || LOWER_BAD.test(f.status);
    const low = !dead && f.status === 'lnc';
    if (!dead && !low) continue;
    const fanSel = sel.filter((e) => e.sensor === `Fan ${f.name}`);
    const thr = fanSel.map((e) => /Threshold (\d+) RPM/.exec(e.detail)).filter(Boolean).map((m) => Number(m[1]));
    const minRpm = fanSel.filter((e) => /Lower Critical/i.test(e.event)).map((e) => /Threshold (\d+) RPM/.exec(e.detail)).filter(Boolean).map((m) => Number(m[1]))[0] || (thr.length ? Math.min(...thr) : null);
    const drops = fanSel.filter((e) => e.direction === 'Asserted' && /Lower Critical/i.test(e.event)).length;
    const since = firstAsserted(sel, (e) => e.sensor === `Fan ${f.name}` && /Lower (Critical|Non-critical)/i.test(e.event));
    const minTxt = minRpm ? `, below the ${minRpm} RPM minimum` : ', below its minimum';
    if (dead) failed.push(f.name);
    const spare = redLost ? 'The server runs on its other fans but has no spare cooling.' : 'The server runs on its other fans.';
    out.push(finding(dead ? 'fault' : 'warn', 'fans', `fan:${f.name}`,
      dead ? `Fan ${f.name} has failed` : `Fan ${f.name} is running slow`,
      `Fan ${f.name} reads ${f.reading}${minTxt}. ${dead ? spare : 'It is below its warning threshold and may be failing.'}${drops > 1 ? ` It dropped below the minimum ${drops} times in the visible event log, so it is failing intermittently.` : ''}`,
      dead ? `Replace fan ${f.name}.` : `Check fan ${f.name} and plan a replacement.`,
      [`SDR ${f.name}: status ${f.status}, ${f.reading}`, redLost ? `SDR Fan Redundancy: ${red.reading}` : null, chassis && chassis.faults.cooling_fault ? 'chassis status: Cooling/Fan Fault true' : null, drops ? `SEL: ${drops} lower-critical drops for ${f.name}` : null],
      since));
  }
  if (redLost && failed.length === 0) {
    out.push(finding('fault', 'fans', 'fan:redundancy', 'Fan redundancy lost',
      'The server reports it has lost its spare cooling, but no single fan reads as failed right now. A fan may be failing intermittently.',
      'Check every fan in the server management console and replace any that are failing.',
      [`SDR Fan Redundancy: ${red.reading}`], firstAsserted(sel, (e) => /Fan Redundancy/i.test(e.sensor) && /Redundancy Lost/i.test(e.event))));
  } else if (chassis && chassis.faults.cooling_fault && failed.length === 0 && !out.length) {
    out.push(finding('fault', 'fans', 'fan:chassis', 'Cooling fault reported',
      'The server management controller reports a cooling or fan fault.',
      'Check the fans in the server management console.', ['chassis status: Cooling/Fan Fault true']));
  }
  return out;
}

function psuFindings(sdr, sel, chassis) {
  const out = [];
  const red = sdr.find((s) => /^PS Redundancy$/i.test(s.name) && !isNs(s));
  if (red && /Redundancy Lost|Insufficient/i.test(red.reading)) {
    out.push(finding('fault', 'psu', 'psu:redundancy', 'Power supply redundancy lost',
      'The server is running on one power supply. If that one fails or loses power, the server goes down.',
      'Check both power supplies are seated and cabled to live power, and replace a failed unit.',
      [`SDR PS Redundancy: ${red.reading}`]));
  }
  for (const s of sdr) {
    if (isNs(s) || !/^10\./.test(s.entity)) continue;
    if (/Failure detected|Predictive failure|AC lost|Power Supply input lost|Config Error/i.test(s.reading)) {
      out.push(finding('fault', 'psu', `psu:${s.entity}`, `Power supply ${s.entity.split('.')[1]} reports a problem`,
        `Power supply ${s.entity.split('.')[1]} reports "${s.reading}".`, 'Check its power cable and replace the power supply if the fault stays.',
        [`SDR ${s.name} (${s.entity}): ${s.reading}`]));
    }
  }
  // Past AC loss that has since been restored: history, not a fault.
  const lost = sel.filter((e) => /Power Supply/i.test(e.sensor) && /AC lost|input lost/i.test(e.event));
  const lastLost = lost.filter((e) => e.direction === 'Asserted').pop();
  if (lastLost && !out.length) {
    const restored = lost.some((e) => e.direction === 'Deasserted' && e.ts && lastLost.ts && e.ts >= lastLost.ts);
    // The latest DATED loss names the day; an undated (Pre-Init) entry never stands in for a date.
    const lostSpan = datedSpan(lost.filter((e) => e.direction === 'Asserted'));
    out.push(finding('info', 'psu', 'psu:ac-lost-history', `A power supply lost AC power${onDay(lostSpan.last)}`,
      `A power supply lost its input power${onDay(lostSpan.last)}${restored ? ' and it came back' : ''}. This is usually a cable or power strip, not the supply itself.`,
      restored ? 'No action needed unless it happens again.' : 'Check the power supply cable and its power source.',
      lost.slice(-2).map(selLine), lostSpan.first, eventDates(lostSpan)));
  }
  if (chassis && (chassis.faults.main_power_fault || chassis.faults.power_overload || chassis.faults.power_control_fault)) {
    const which = Object.entries({ 'main power fault': chassis.faults.main_power_fault, 'power overload': chassis.faults.power_overload, 'power control fault': chassis.faults.power_control_fault }).filter(([, v]) => v).map(([k]) => k);
    out.push(finding('fault', 'power', 'power:chassis', 'The server reports a power fault',
      `The server management controller reports: ${which.join(', ')}.`, 'Check the power supplies and the power feed, then the server management console.',
      which.map((w) => `chassis status: ${w} true`)));
  }
  return out;
}

function tempFindings(sdr, sel, nowMs, sensorsTemps) {
  const out = [];
  for (const s of sdr) {
    if (!isTempSensor(s) || isNs(s)) continue;
    if (UPPER_CRIT.test(s.status)) {
      out.push(finding('fault', 'temps', `temp:${s.name}`, `${s.name} is too hot`, `${s.name} reads ${s.reading}, above its critical limit. The server may throttle or shut down.`, 'Check airflow, fans and the room temperature now.', [`SDR ${s.name}: status ${s.status}, ${s.reading}`]));
    } else if (s.status === 'unc') {
      out.push(finding('warn', 'temps', `temp:${s.name}`, `${s.name} is running warm`, `${s.name} reads ${s.reading}, above its warning limit.`, 'Check airflow and the room temperature.', [`SDR ${s.name}: status ${s.status}, ${s.reading}`]));
    } else if (/^(lnc|lcr|lnr)$/.test(s.status)) {
      out.push(finding('info', 'temps', `temp:${s.name}:cold`, `${s.name} is reading cold`, `${s.name} reads ${s.reading}, below its low limit. A cold room is harmless to the server.`, 'No action needed.', [`SDR ${s.name}: status ${s.status}, ${s.reading}`]));
    }
  }
  for (const t of sensorsTemps || []) {
    if (t.value_c >= 90) out.push(finding('warn', 'temps', `temp:sensors:${t.label}`, `${t.label} is running hot`, `${t.label} reads ${t.value_c} C.`, 'Check airflow and cooling.', [`sensors ${t.label}: ${t.value_c} C`]));
  }
  // SEL history, grouped per sensor + direction of the excursion.
  const groups = new Map();
  for (const e of sel) {
    if (!/^Temperature /.test(e.sensor) || e.direction !== 'Asserted') continue;
    const low = /going low/i.test(e.event);
    const crit = /Critical/i.test(e.event) && !/Non-critical/i.test(e.event);
    const k = `${e.sensor}|${low ? 'low' : 'high'}|${crit ? 'crit' : 'nc'}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  for (const [k, evs] of groups) {
    const [sensor, dir, level] = k.split('|');
    const name = sensor.replace(/^Temperature /, '');
    const last = evs[evs.length - 1];
    const span = datedSpan(evs);
    if (dir === 'low') {
      out.push(finding('info', 'temps', `temp:${name}:cold-history`, `${name} dipped below its low limit ${evs.length} time${evs.length === 1 ? '' : 's'}`,
        `${name} went below its low warning limit ${evs.length} time${evs.length === 1 ? '' : 's'} ${spanText(span)}. That is a cold room, not a server fault.`,
        'No action needed.', [selLine(last)], span.first, eventDates(span)));
      continue;
    }
    const recent = ageDays(span.last, nowMs) <= RECENT_DAYS;
    const sev = level === 'crit' ? (recent ? 'fault' : 'warn') : (recent ? 'warn' : 'info');
    out.push(finding(sev, 'temps', `temp:${name}:hot-history`, `${name} went above its ${level === 'crit' ? 'critical' : 'warning'} limit ${evs.length} time${evs.length === 1 ? '' : 's'}`,
      `${name} went above its ${level === 'crit' ? 'critical' : 'warning'} high limit ${evs.length} time${evs.length === 1 ? '' : 's'} ${spanText(span)}.${recent ? '' : span.last ? ' The last time was more than 30 days ago.' : ''}`,
      recent ? 'Check airflow, fans and the room temperature.' : 'No action needed unless it happens again.', [selLine(last)], span.first, { past: !recent, ...eventDates(span) }));
  }
  return out;
}

function dimmList(e) {
  const m = /(DIMM\s*[A-Z]?\d+(?:\s*,\s*DIMM\s*[A-Z]?\d+)*)/i.exec(`${e.event} ${e.detail}`);
  return m ? m[1].replace(/\s+/g, '').split(',') : [];
}

function memoryFindings(sel, edac, kernel, dimms, baseline, nowMs) {
  const out = [];
  // Uncorrectable ECC: a critical memory event.
  const ue = sel.filter((e) => /^Memory /.test(e.sensor) && /Uncorrectable ECC|Uncorr/i.test(`${e.sensor} ${e.event}`) && e.direction !== 'Deasserted');
  if (ue.length) {
    const last = ue[ue.length - 1];
    const span = datedSpan(ue);
    const recent = ageDays(span.last, nowMs) <= RECENT_DAYS;
    const mods = [...new Set(ue.flatMap(dimmList))];
    const where = mods.length ? ` on ${mods.join(' and ')}` : '';
    out.push(finding(recent ? 'fault' : 'warn', 'memory', 'memory:uncorrectable', recent ? `Uncorrectable memory errors${where}` : `Past uncorrectable memory errors${where}`,
      `The server logged ${ue.length} uncorrectable memory error${ue.length === 1 ? '' : 's'}${where} ${spanText(span)}. Uncorrectable errors can crash the server or corrupt data.${recent ? '' : ' None in the last 30 days, but the modules are suspect.'}`,
      mods.length ? `Reseat ${mods.join(' and ')}, run a memory test, and replace them if errors return.` : 'Run a memory test and replace any failing module.',
      [selLine(last)], span.first, { event_severity: 'critical', past: !recent, dimms: mods, ...eventDates(span) }));
  }
  // Correctable error rate crossed the warning / critical threshold.
  const warnEv = sel.filter((e) => /Mem ECC Warning/i.test(e.sensor) && e.direction === 'Asserted' && /Critical/i.test(e.event) && !/Non-critical/i.test(e.event));
  if (warnEv.length) {
    const last = warnEv[warnEv.length - 1];
    const span = datedSpan(warnEv);
    const recent = ageDays(span.last, nowMs) <= RECENT_DAYS;
    out.push(finding(recent ? 'warn' : 'info', 'memory', 'memory:ecc-rate', `Correctable memory errors crossed the critical rate ${warnEv.length} time${warnEv.length === 1 ? '' : 's'}`,
      `Memory corrected so many errors that the rate crossed its critical threshold ${warnEv.length} time${warnEv.length === 1 ? '' : 's'} ${spanText(span)}. Corrected errors do no harm yet, but a rising rate usually means a module is wearing out.${recent ? '' : ' None in the last 30 days.'}`,
      'Watch for repeats. If it keeps happening, find the module in the server management console and replace it.', [selLine(last)], span.first, { past: !recent, ...eventDates(span) }));
  }
  if (edac && edac.ue > 0) out.push(finding('fault', 'memory', 'memory:edac-ue', 'The kernel counted uncorrectable memory errors', `Linux counted ${edac.ue} uncorrectable memory error${edac.ue === 1 ? '' : 's'} since boot.`, 'Run a memory test and replace the failing module.', [`EDAC ue_count total ${edac.ue}`]));
  if (edac && edac.ce > 0) out.push(finding('warn', 'memory', 'memory:edac-ce', 'The kernel counted corrected memory errors', `Linux corrected ${edac.ce} memory error${edac.ce === 1 ? '' : 's'} since boot. A module may be wearing out.`, 'Watch the count. If it keeps rising, replace the module.', [`EDAC ce_count total ${edac.ce}`]));
  const kEdac = (kernel && kernel.edac) || [];
  if (kEdac.length) out.push(finding('warn', 'memory', 'memory:kernel-edac', 'The kernel logged memory error reports', `The kernel logged ${kEdac.length} memory error report${kEdac.length === 1 ? '' : 's'}.`, 'Check which module the reports name and plan a replacement.', kEdac.slice(-2).map((x) => x.line), datedSpan(kEdac).first, eventDates(datedSpan(kEdac))));
  if (dimms && baseline && Number.isFinite(baseline.count) && (dimms.count < baseline.count || dimms.total_gb < baseline.total_gb)) {
    out.push(finding('fault', 'memory', 'memory:missing', 'Memory missing or unseated',
      `The server now sees ${dimms.count} memory modules (${dimms.total_gb} GB), down from ${baseline.count} (${baseline.total_gb} GB). A module has failed, been disabled, or is unseated.`,
      'Check the server management console for a disabled module, then reseat or replace it.',
      [`dmidecode: ${dimms.count} modules, ${dimms.total_gb} GB; baseline ${baseline.count} modules, ${baseline.total_gb} GB`]));
  }
  return out;
}

function cpuFindings(sel, kernel, nowMs) {
  const out = [];
  const mc = sel.filter((e) => /^Processor /.test(e.sensor) && /Non-recoverable|IERR|Machine Ch/i.test(`${e.sensor} ${e.event}`) && e.direction !== 'Deasserted');
  if (mc.length) {
    const last = mc[mc.length - 1];
    const span = datedSpan(mc);
    const recent = ageDays(span.last, nowMs) <= RECENT_DAYS;
    out.push(finding(recent ? 'fault' : 'warn', 'cpu', 'cpu:machine-check', recent ? 'Processor crashed with a machine check' : `Past processor machine check${onDay(span.last)}`,
      `The processor hit a non-recoverable machine check ${mc.length} time${mc.length === 1 ? '' : 's'} ${spanText(span)}. That is a critical hardware error: the server crashed or rebooted each time. It is often caused by a failing memory module.${recent ? '' : ' None in the last 30 days.'}`,
      'Check the memory errors logged at the same time first, then the processor. Replace the faulty part if it repeats.',
      [selLine(last)], span.first, { event_severity: 'critical', past: !recent, ...eventDates(span) }));
  }
  const lines = (kernel && kernel.mce) || [];
  if (lines.length) {
    const active = lines.filter((l) => ageDays(l.ts, nowMs) <= ACTIVE_MCE_DAYS);
    const set = active.length ? active : lines;
    const span = datedSpan(set);
    out.push(finding(active.length ? 'warn' : 'info', 'cpu', 'cpu:kernel-mce',
      active.length ? `The kernel is logging hardware errors (${active.length} in the last ${ACTIVE_MCE_DAYS} days)` : 'The kernel logged hardware errors in the past',
      `Linux logged "Machine check events" ${set.length} time${set.length === 1 ? '' : 's'} ${spanText(span)}. These are hardware errors the system recovered from, usually corrected memory or cache errors. A steady stream means a part is degrading.`,
      active.length ? 'Read the machine check details (rasdaemon or mcelog) to find the failing part, and watch the rate.' : 'No action needed unless they return.',
      set.slice(-2).map((x) => x.line), span.first, { active: active.length > 0, count: set.length, ...eventDates(span) }));
  }
  return out;
}

function raidFindings(sdr, sel, raid, nowMs) {
  const out = [];
  const batt = sdr.filter((s) => /^ROMB Battery$/i.test(s.name) && !isNs(s));
  // The controller is the authority on its own battery. When storcli is readable and every BBU says
  // Optimal, a BMC Low/Failed reading is a sensor disagreement (seen live 2026-11-20 after a battery
  // swap: the BMC flapped Failed every 15-30 s while the controller kept write-back on), not a fault.
  const ctrlBbu = raid && raid.bbu && raid.bbu.length ? raid.bbu : null;
  const ctrlSaysOptimal = !!ctrlBbu && ctrlBbu.every((x) => /Optimal/i.test(x.state));
  for (const b of batt) {
    if (/Low|Failed|Failure/i.test(b.reading) && ctrlSaysOptimal) {
      out.push(finding('info', 'raid', 'raid:battery', 'Battery sensor disagrees with the RAID controller',
        `The server's management chip reads the RAID cache battery as "${b.reading}", but the RAID controller itself reports the battery Optimal, so write caching is still on. Usually a stale or flapping sensor after a battery swap, not a failed battery.`,
        'No replacement needed. If it persists, reset the management chip, then reseat the battery cable at the next maintenance window.',
        [`SDR ${b.name}: ${b.reading}`].concat(ctrlBbu.map((x) => `storcli BBU State ${x.state}`))));
    } else if (/Low|Failed|Failure/i.test(b.reading)) {
      const since = firstAsserted(sel, (e) => /ROMB Battery/i.test(e.sensor) && /Low|Failed/i.test(e.event));
      const failedCount = sel.filter((e) => /ROMB Battery/i.test(e.sensor) && /Failed/i.test(e.event) && e.direction === 'Asserted').length;
      out.push(finding('fault', 'raid', 'raid:battery', `RAID cache battery ${/Low/i.test(b.reading) ? 'is low' : 'has failed'}`,
        `The RAID controller's cache battery reads "${b.reading}"${since ? ` and has been reporting trouble since ${dayLabel(since)}` : ''}${failedCount ? `, including ${failedCount} "Failed" event${failedCount === 1 ? '' : 's'}` : ''}. Without a good battery the controller turns off its write cache (disks get slower) and data still in the cache can be lost in a power cut.`,
        'Replace the RAID controller battery.', [`SDR ${b.name}: ${b.reading}`].concat(sel.filter((e) => /ROMB Battery/i.test(e.sensor)).slice(-1).map(selLine)), since));
    }
  }
  if (!raid) return out;
  if (raid.ctrl && raid.ctrl.status && !/Optimal/i.test(raid.ctrl.status)) out.push(finding('warn', 'raid', 'raid:controller', 'RAID controller is not optimal', `The RAID controller (${raid.ctrl.product || 'controller 0'}) reports "${raid.ctrl.status}".`, 'Check the controller in the server management console.', [`storcli Controller Status = ${raid.ctrl.status}`]));
  for (const b of raid.bbu || []) {
    if (!/Optimal/i.test(b.state)) out.push(finding('fault', 'raid', 'raid:bbu', 'RAID cache battery is not optimal', `The RAID cache battery reports "${b.state}". Write caching may be off and cached data is at risk in a power cut.`, 'Replace the RAID controller battery.', [`storcli BBU State ${b.state}`]));
  }
  for (const v of raid.vds || []) {
    if (v.state === 'Optl') continue;
    const degraded = /Dgrd|Pdgd/i.test(v.state);
    out.push(finding('fault', 'raid', `raid:vd:${v.vd}`, `RAID volume ${v.name || v.vd} is ${degraded ? 'degraded' : 'offline'}`,
      degraded ? `RAID volume ${v.name || v.vd} has lost a disk and has no redundancy left. One more failure loses data.` : `RAID volume ${v.name || v.vd} is ${v.state}. Its data is not reachable.`,
      'Replace the failed disk and let the volume rebuild.', [`storcli VD ${v.vd} ${v.type} state ${v.state}`]));
  }
  for (const p of raid.pds || []) {
    if (/^(Onln|UGood|JBOD|GHS|DHS|Rbld|Cpybck)$/.test(p.state)) continue;
    out.push(finding('fault', 'disks', `disk:pd:${p.slot}`, `Disk in slot ${p.slot} is ${p.state}`, `The disk in slot ${p.slot} (${p.model}, ${p.size}) reports state ${p.state}.`, 'Replace the disk.', [`storcli PD ${p.slot} state ${p.state}`]));
  }
  for (const e of raid.pdErrors || []) {
    if (e.predictive > 0 || e.smart_alert) out.push(finding('fault', 'disks', `disk:predict:${e.drive}`, `Disk ${e.drive} is predicted to fail`, `Disk ${e.drive} reports ${e.predictive || 0} predictive failure${e.predictive === 1 ? '' : 's'}${e.smart_alert ? ' and a SMART alert' : ''}.`, 'Replace the disk before it fails.', [`storcli ${e.drive}: predictive ${e.predictive}, SMART alert ${e.smart_alert ? 'Yes' : 'No'}`]));
    else if (e.media > 0) out.push(finding('warn', 'disks', `disk:media:${e.drive}`, `Disk ${e.drive} has media errors`, `Disk ${e.drive} has logged ${e.media} media error${e.media === 1 ? '' : 's'}. A few are normal over a disk's life; a rising count is not.`, 'Watch the count and replace the disk if it keeps rising.', [`storcli ${e.drive}: media errors ${e.media}`]));
  }
  return out;
}

function diskFindings(smart, chassis) {
  const out = [];
  for (const d of smart || []) {
    if (d.health === 'failed') out.push(finding('fault', 'disks', `disk:smart:${d.device}`, `Disk ${d.device} failed its SMART health check`, `Disk ${d.device} reports its own health as FAILED. It is likely to stop working soon.`, 'Back up anything on it and replace the disk.', [`smartctl -H ${d.device}: FAILED`]));
  }
  if (chassis && chassis.faults.drive_fault) out.push(finding('fault', 'disks', 'disk:chassis', 'The server reports a drive fault', 'The server management controller reports a drive fault.', 'Check the disks in the server management console.', ['chassis status: Drive Fault true']));
  return out;
}

function chassisFindings(chassis, selInfo, sel) {
  const out = [];
  if (chassis && chassis.restore_policy === 'always-off') {
    out.push(finding('warn', 'power', 'power:restore-policy', 'Server stays off after a power cut', 'The power restore policy is "always-off": after a power cut this server will not start again on its own.', 'Set the power restore policy to "previous" or "always-on" in the server management console if the server should come back by itself.', ['chassis status: Power Restore Policy always-off']));
  }
  if (selInfo && selInfo.percent_used !== null && selInfo.percent_used >= 90) {
    out.push(finding('warn', 'chassis', 'sel:full', selInfo.percent_used >= 100 ? 'Hardware event log is full' : 'Hardware event log is nearly full',
      `The hardware event log is ${selInfo.percent_used}% full (${selInfo.entries} entries). When it is full, new hardware events may not be recorded.`,
      'Save a copy of the log, then clear it from the server management console.', [`sel info: ${selInfo.entries} entries, ${selInfo.percent_used}% used`]));
  }
  const cleared = sel.filter((e) => /Log area reset\/cleared/i.test(e.event)).pop();
  if (cleared) out.push(finding('info', 'chassis', 'sel:cleared', `Hardware event log was cleared${onDay(cleared.ts)}`, `The hardware event log was cleared${onDay(cleared.ts)}, so it only holds events since then.`, 'No action needed.', [selLine(cleared)], cleared.ts || null, eventDates(datedSpan([cleared]))));
  const intr = sel.filter((e) => /Physical Security|Intrusion/i.test(e.sensor) && e.direction === 'Asserted');
  if (intr.length || (chassis && chassis.intrusion_active)) {
    out.push(finding('info', 'chassis', 'chassis:intrusion', 'Chassis lid was opened', `The chassis intrusion switch fired${intr.length ? ` ${intr.length} time${intr.length === 1 ? '' : 's'}` : ''}. This is normal when the server is racked or serviced.`, 'No action needed unless nobody opened the server.', intr.slice(-1).map(selLine).concat(chassis && chassis.intrusion_active ? ['chassis status: Chassis Intrusion active'] : []), datedSpan(intr).first, intr.length ? eventDates(datedSpan(intr)) : {}));
  }
  const pulled = sel.filter((e) => /Drive Slot/i.test(e.sensor) && /Drive Present/i.test(e.event) && e.direction === 'Deasserted');
  if (pulled.length) out.push(finding('info', 'disks', 'disk:removed-history', 'A drive was removed in the past', `The event log shows a drive bay emptied ${pulled.length} time${pulled.length === 1 ? '' : 's'}, most recently${onDay(datedSpan(pulled).last)}.`, 'No action needed if the drive was removed on purpose.', pulled.slice(-1).map(selLine), datedSpan(pulled).first, eventDates(datedSpan(pulled))));
  return out;
}

/** Severity of a SEL event for the events store (noise is info). */
function classifySelEvent(e) {
  const t = `${e.sensor} ${e.event}`;
  if (e.direction === 'Deasserted') return 'info';
  if (/Log area reset|Physical Security|Intrusion|Drive Present|Power Optimized|^Unknown/i.test(t)) return 'info';
  if (/^Temperature /.test(e.sensor) && /going low/i.test(e.event)) return 'info';
  if (/Non-recoverable|Uncorrectable|Uncorr|Failed|Failure|AC lost|Redundancy Lost/i.test(t)) return 'fault';
  if (/Lower Critical|Upper Critical/i.test(e.event) && !/Non-critical/i.test(e.event)) return 'fault';
  if (/Critical|Non-critical|Low\b|Warning/i.test(t)) return 'warn';
  return 'info';
}

/** The live readings behind the findings, so "how hot is it / are the fans ok" is answered from the stored report
 * (no approval card). Sensors with no reading (ns / Disabled) are left out, never invented. */
function sensorSnapshot(sdr) {
  const live = sdr.filter((s) => !isNs(s));
  const red = (re) => { const r = live.find((s) => re.test(s.name)); return r ? r.reading : null; };
  return {
    temps: live.filter(isTempSensor).map((s) => ({ name: s.name, value: s.value, unit: 'C', status: s.status })),
    fans: sdr.filter((s) => isFanSensor(s) && s.status !== 'ns').map((s) => ({ name: s.name, rpm: s.value, status: s.status })),
    fan_redundancy: red(/^Fan Redundancy$/i),
    psu_redundancy: red(/^PS Redundancy$/i),
  };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/**
 * Build the normalised host report.
 * @param {object} p
 * @param {string} p.host
 * @param {string} p.checked_at ISO time of the collection (drives "recent" and "active" windows)
 * @param {object} p.sections  raw text per read: CHASSIS, SDR, SELINFO, SEL, FRU, DIMM, EDAC, MCE, RAID_CTRL,
 *                             RAID_BBU, RAID_VD, RAID_PD, RAID_PD_ERR, RAID_NONE, SMART, HWMON (any may be missing)
 * @param {object} [p.baseline] { count, total_gb } DIMM baseline for this host
 * @param {string[]} [p.gaps]  reads that could not run (missing binary, refused), carried into the report
 */
function buildReport({ host, checked_at, sections = {}, baseline = null, gaps = [] }) {
  const nowMs = Date.parse(checked_at);
  if (!Number.isFinite(nowMs)) throw new Error('checked_at must be an ISO timestamp');
  const has = (k) => typeof sections[k] === 'string';
  const chassis = has('CHASSIS') ? parseChassis(sections.CHASSIS) : null;
  const sdr = has('SDR') ? parseSdr(sections.SDR) : [];
  const selInfo = has('SELINFO') ? parseSelInfo(sections.SELINFO) : null;
  const sel = has('SEL') ? parseSel(sections.SEL) : [];
  const fru = has('FRU') ? parseFru(sections.FRU) : null;
  const dimms = has('DIMM') ? parseDimms(sections.DIMM) : null;
  const edac = has('EDAC') ? parseEdac(sections.EDAC) : null;
  const kernel = has('MCE') ? parseKernelHw(sections.MCE, nowMs) : null;
  const raidPresent = has('RAID_CTRL') || has('RAID_BBU') || has('RAID_VD') || has('RAID_PD');
  const raid = raidPresent ? {
    ctrl: has('RAID_CTRL') ? parseStorcliCtrl(sections.RAID_CTRL) : null,
    bbu: has('RAID_BBU') ? parseBbu(sections.RAID_BBU) : [],
    vds: has('RAID_VD') ? parseVd(sections.RAID_VD) : [],
    pds: has('RAID_PD') ? parsePd(sections.RAID_PD) : [],
    pdErrors: has('RAID_PD_ERR') ? parsePdErr(sections.RAID_PD_ERR) : [],
  } : null;
  const smart = has('SMART') ? parseSmart(sections.SMART) : null;
  const temps = has('HWMON') ? parseSensors(sections.HWMON) : [];

  const findings = [
    ...fanFindings(sdr, sel, chassis),
    ...psuFindings(sdr, sel, chassis),
    ...tempFindings(sdr, sel, nowMs, temps),
    ...memoryFindings(sel, edac, kernel, dimms, baseline, nowMs),
    ...cpuFindings(sel, kernel, nowMs),
    ...raidFindings(sdr, sel, raid, nowMs),
    ...diskFindings(smart, chassis),
    ...chassisFindings(chassis, selInfo, sel),
  ];
  findings.sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity]);

  // Component roll-up: worst non-info finding, else ok when we had data for it, else unknown.
  const dataFor = {
    fans: sdr.some(isFanSensor),
    psu: sdr.some((s) => /^PS Redundancy$/i.test(s.name) || /^10\./.test(s.entity)),
    temps: sdr.some(isTempSensor) || temps.length > 0,
    memory: !!dimms || !!edac || sel.length > 0,
    cpu: sel.length > 0 || !!kernel,
    raid: !!raid || sdr.some((s) => /^ROMB Battery$/i.test(s.name) && !isNs(s)),
    disks: !!raid || (smart && smart.some((d) => d.health !== 'unknown')),
    power: !!chassis,
  };
  const components = {};
  for (const c of COMPONENTS) {
    const worst = findings.filter((f) => f.component === c && f.severity !== 'info').reduce((w, f) => (SEV_RANK[f.severity] > SEV_RANK[w] ? f.severity : w), 'ok');
    components[c] = worst !== 'ok' ? worst : dataFor[c] ? 'ok' : 'unknown';
  }
  const overall = findings.some((f) => f.severity === 'fault') ? 'fault' : findings.some((f) => f.severity === 'warn') ? 'warn' : 'ok';

  const events = sel.map((e) => ({ ...e, severity: classifySelEvent(e) }));
  const reachable = !!(chassis || sdr.length || selInfo);

  return {
    host,
    checked_at: new Date(nowMs).toISOString(),
    overall: reachable ? overall : 'unknown',
    components,
    findings,
    dimms,
    power_restore_policy: chassis ? chassis.restore_policy : null,
    model: fru ? fru.product : null,
    sel_info: selInfo,
    sensors: sensorSnapshot(sdr),
    raid_controller: raid && raid.ctrl ? raid.ctrl.product : null,
    events,
    gaps: [...gaps],
  };
}

/** Convenience: build a report straight from a `=== SECTION` dump (the fixture format). */
function reportFromDump(text, { checked_at, host, baseline, gaps } = {}) {
  const d = splitDump(text);
  return buildReport({ host: host || d.host, checked_at, sections: d.sections, baseline, gaps });
}

module.exports = {
  RECENT_DAYS, ACTIVE_MCE_DAYS, COMPONENTS,
  splitDump, selTime, journalTime,
  parseChassis, parseSdr, parseSelInfo, parseSel, parseFru, parseDimms, parseEdac, parseKernelHw,
  parseStorcliCtrl, parseBbu, parseVd, parsePd, parsePdErr, parseSmart, parseSmartScan, smartHealth, parseSensors,
  classifySelEvent, buildReport, reportFromDump,
};
