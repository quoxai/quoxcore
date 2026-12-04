// Host facts select expressions; the renderer never infers operational truth.
export function initialActivity(now = 0) {
  return { started: now, changed: now, received: now, turnId: null, phase: 'connecting',
    approvals: [], tools: [], issue: false, terminal: false };
}
const id = x => typeof x === 'string' && x.length <= 256 ? x : null;
export function activityEvent(s, e, now) {
  if (!e || typeof e !== 'object' || !Number.isFinite(now) || now < s.received) return s;
  if (e.turn_id && s.turnId && e.turn_id !== s.turnId && e.type !== 'turn.started') return s;
  let n = { ...s, received: now };
  const phase = p => { if (n.phase !== p) { n.phase = p; n.changed = now; } };
  const key = id(e.call_id) || id(e.approval_id);
  switch (e.type) {
    case 'turn.started':
      if (s.terminal || (id(e.turn_id) && e.turn_id !== s.turnId)) n = { ...initialActivity(now), approvals: s.approvals };
      n.turnId = id(e.turn_id) || s.turnId; phase('thinking'); break;
    case 'connected': phase('thinking'); break;
    case 'thinking':
      if (!s.terminal) phase(String(e.stage || '').includes('tool') ? 'working' : 'thinking'); break;
    case 'chunk': case 'text.delta':
      if (!s.terminal) phase('speaking'); break;
    case 'tool.started':
      if (s.terminal) return s;
      if (key && !n.tools.includes(key)) n.tools = [...n.tools, key].slice(-256);
      phase('working'); break;
    case 'tool.finished':
      if (s.terminal) return s;
      n.tools = n.tools.filter(k => k !== key);
      // Unknown and effect_unknown results are never promoted to success.
      if (e.status !== 'ok') n.issue = true;
      phase(n.tools.length ? 'working' : 'thinking'); break;
    case 'approval.requested':
      if (!key) return s;
      if (!n.approvals.includes(key)) n.approvals = [...n.approvals, key].slice(-256);
      break;
    case 'approval.resolved':
      if (!key || !n.approvals.includes(key)) return s;
      n.approvals = n.approvals.filter(k => k !== key);
      if (e.decision !== 'approved') n.issue = true;
      break;
    case 'error': n.issue = true; n.terminal = true; phase('error'); break;
    case 'turn.finished':
      if (s.terminal) return s;
      n.terminal = true;
      if (e.status !== 'completed' || n.tools.length) n.issue = true;
      phase(e.status === 'completed' ? 'complete' : 'error'); break;
    case 'done':
      // Legacy text completion is not a verified task outcome.
      if (!s.terminal) phase('response-ready'); break;
    case 'stream.closed':
      if (!s.terminal) { n.terminal = true; phase(s.phase === 'response-ready' ? 'response-ready' : 'disconnected'); }
      break;
    default: return s;
  }
  return n;
}

export function activityView(s, now) {
  const age = Math.max(0, now - s.changed);
  const view = (scene, caption, time = age) => ({ scene, caption, time, motionTime: Math.max(0, now - s.started) });
  if (s.approvals.length) return view('curious', 'Waiting for your approval.');
  if (s.issue) return view('concerned', 'Something needs attention.');
  if (s.phase === 'disconnected') return view('standby', 'Stream ended; outcome unknown.');
  if (!s.terminal && now - s.received > 30000) return view('standby', 'No recent activity update.');
  if (s.phase === 'complete') return age < 2600 ? view('proud', 'Turn completed.') : view('idle', 'Ready for the next message.');
  if (s.phase === 'response-ready') return view('idle', 'Response received.');
  if (s.phase === 'connecting') return view('standby', 'Connecting…');
  if (age < 250) return view('idle', 'Following the conversation.');
  if (s.tools.length || s.phase === 'working') {
    // A restrained visual flourish, at most once each 30 seconds of work.
    const t = age % 30000;
    return t >= 5000 && t < 9800 ? view('cluster', 'Working · Cluster Forge visual', t - 5000) : view('focus', 'Working.');
  }
  if (s.phase === 'thinking') return view('curious', 'Thinking.');
  return view('focus', 'Responding.');
}
