/**
 * QUOXON incidents-tui (owner 2026-11-12: "what is claiming? and how/why use it... the flow isnt intuitive"):
 * the plain-words lifecycle of a governance incident, shared by `quox monitoring incidents` and quoxon's /incident.
 * Pure. Each surface passes `cmd(verb, extra)` to render its own command syntax (quox ... or /incident N ...).
 *
 * The states: open + unowned (nobody has it), assigned (handed to a slot, agent or person, not started; WAZ P12, an
 * incident handed on before that state existed reads as open + owned), investigating (someone claimed it and is on
 * it), then resolved / closed / false_positive.
 * Claim = "I take this on": it becomes yours and leaves the unowned queue (for Wazuh, the unowned ask in the inbox
 * is withdrawn), and it moves to investigating. Nothing runs on any host because of a claim.
 */

export const TERMINAL = ['resolved', 'closed', 'false_positive'];

/** assigned_to -> { kind: 'none'|'slot'|'agent'|'person', name } */
export function ownerOf(assignedTo) {
  const a = typeof assignedTo === 'string' ? assignedTo.trim() : '';
  if (!a) return { kind: 'none', name: '' };
  const m = /^(slot|agent):(.+)$/.exec(a);
  if (m) return { kind: m[1], name: m[2] };
  return { kind: 'person', name: a };
}

/** Short owner label for a table cell. */
export function ownerLabel(assignedTo, me = null) {
  const o = ownerOf(assignedTo);
  if (o.kind === 'none') return 'unowned';
  if (o.kind === 'person') return me && o.name === me ? 'you' : 'person';
  return o.name;
}

const defaultCmd = (id) => (verb, extra = '') => {
  if (verb === 'claim') return `quox monitoring incidents claim ${id}`;
  if (verb === 'assign') return `quox monitoring incidents assign ${id} ${extra || '<slot|agent>'}`;
  if (verb === 'resolve') return `quox monitoring incidents status ${id} resolved --resolution "${extra || '<what you did>'}"`;
  if (verb === 'false-positive') return `quox monitoring incidents status ${id} false_positive --resolution "${extra || '<why>'}"`;
  if (verb === 'attach') return `quox chat --agent ${extra}`;
  if (verb === 'say') return `quox slot say ${extra} "<message>"`;
  return '';
};
export const cliCmd = defaultCmd;

/**
 * The next steps for an incident in its state. -> { lead, short, steps: [{ cmd, why }] }
 * lead: one plain sentence about where it stands; short: fits a table row; steps: the commands, each with why.
 */
export function nextSteps(inc, { cmd = defaultCmd(inc?.id), me = null } = {}) {
  const st = inc?.status || 'open';
  if (TERMINAL.includes(st)) return { lead: `Nothing to do: it is ${st.replace('_', ' ')}.`, short: `nothing: it is ${st.replace('_', ' ')}`, steps: [] };
  const o = ownerOf(inc?.assigned_to);
  const sug = inc?.suggested_agent || null;
  const finish = [
    { cmd: cmd('resolve'), why: 'when it is fixed: say what was done' },
    { cmd: cmd('false-positive'), why: 'if it was not real: say why' },
  ];
  if (st === 'investigating' || (o.kind === 'person' && me && o.name === me)) {
    return { lead: `Being worked on${o.kind !== 'none' ? ` by ${ownerLabel(inc.assigned_to, me)}` : ''}.`, short: 'resolve "<what was done>" or false-positive "<why>"', steps: finish };
  }
  if (o.kind === 'none') {
    return {
      lead: 'Nobody has it yet.',
      short: sug ? `claim it, or assign it to ${sug}` : 'claim it, or assign it to a slot or agent',
      steps: [
        { cmd: cmd('claim'), why: 'take it on yourself. claim = it becomes yours and moves to investigating; nothing runs on the host' },
        { cmd: cmd('assign', sug || ''), why: sug ? `hand it on (${sug} is the suggested agent; a slot name works too)` : 'hand it on to a slot or agent by name' },
      ],
    };
  }
  if (o.kind === 'slot') {
    return { lead: `Handed to the ${o.name} slot, which was told in its slot.`, short: `${o.name} was told; it resolves it when done`, steps: finish };
  }
  if (o.kind === 'agent') {
    return {
      lead: `Assigned to the ${o.name} agent, but built-in agents only work inside a chat turn, so it will not pick this up by itself.`,
      short: `${o.name} will not act alone: ask it in chat`,
      steps: [
        { cmd: cmd('attach', o.name), why: `then ask it to look at incident ${inc?.id}` },
        { cmd: cmd('claim'), why: 'or take it on yourself' },
      ],
    };
  }
  return { lead: `A person has it (${o.name}).`, short: 'a person has it; resolve or false-positive when done', steps: finish };
}

/** nextSteps as { short, long } (long: one paragraph, for the CLI). */
export function nextStep(inc, opts = {}) {
  const n = nextSteps(inc, opts);
  return { short: n.short, long: [n.lead, ...n.steps.map((x) => `${x.cmd} (${x.why}).`)].join(' ') };
}

/** One line after a claim: what happened, what comes next. */
export function afterClaimLine(inc, { cmd = defaultCmd(inc?.id) } = {}) {
  return `It is yours now and ${inc?.status || 'investigating'}: it has left the unowned queue and nothing ran on any host. Next: fix it, then ${cmd('resolve')} (or ${cmd('false-positive')} if it was not real).`;
}

/** Lines after an assign: [{ text, tone }] with what happened to the hand-off and what comes next. */
export function afterAssignLines(data, { cmd = defaultCmd(data?.incident?.id) } = {}) {
  const a = data?.assignee || ownerOf(data?.incident?.assigned_to);
  const n = data?.notified || {};
  const out = [];
  if (a.kind === 'slot') {
    if (n.sent) out.push({ text: `${a.name} was told in its slot and replies there. Next: it resolves it when done, or you can: ${cmd('resolve')}.`, tone: 'ok' });
    else out.push({ text: `${a.name} was NOT told (${n.detail || n.reason || 'no reason given'}). Tell it yourself: ${cmd('say', a.name)}.`, tone: 'warn' });
  } else if (a.kind === 'agent') {
    out.push({ text: `${a.name} was not told: built-in agents only work inside a chat turn, so it will not pick it up by itself. Start it: ${cmd('attach', a.name)} and ask it to look at incident ${data?.incident?.id}.`, tone: 'warn' });
  }
  return out;
}

/** "Wazuh level 13 on host: rest" -> { host, title: rest }; anything else keeps its title. */
export function splitTitle(inc) {
  const t = String(inc?.title || '').replace(/\s+/g, ' ').trim();
  const ctx = inc && typeof inc.context_json === 'object' && inc.context_json ? inc.context_json : {};
  const m = /^Wazuh level \d+ on ([^:]+):\s*(.*)$/.exec(t);
  const host = ctx.agent_name || ctx.host || (m ? m[1] : '') || inc?.agent_id || '';
  return { host: String(host), title: m ? m[2] : t };
}
