/**
 * LlamaDeck: the full-screen live, READ-ONLY view of the org's local model servers (`quox llama deck`), in the
 * Quoxon look. Refreshes every intervalMs; r refreshes now, q quits. There are no write keys.
 *
 * Each refresh reads GET /api/v1/llama/status (required), /hw and /queue (optional, a failure is named on screen).
 * A failed status read never blanks the screen: the last good data stays, marked STALE, with the error named; with no
 * good data yet the error and its status are shown, never "no models". Lines come from llamaDeckLines (commands/
 * llama.js), which never puts a host address on screen. Props are injected (api, intervalMs) so the component is
 * testable without a network. api = { status(), hw(), queue() }.
 *
 * Refresh props live in refs so the fetch loop is created once (the LUCID deck ran out of memory when a changing prop
 * restarted its loop on every redraw).
 */
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Box, Text, useInput, useApp, useStdout } from 'ink';
import { llamaDeckLines, deckErrScrub } from '../../commands/llama.js';
import { c, gradient } from '../../quoxon/theme.js';

function errText(e) {
  return deckErrScrub((e && e.message) || e || 'no answer', null);
}

function summary(status) {
  const s = (status && status.summary) || {};
  const n = Number(s.hosts ?? (status && Array.isArray(status.hosts) ? status.hosts.length : 0)) || 0;
  const parts = [`${n} ${n === 1 ? 'host' : 'hosts'}`];
  if (n) parts.push(`${s.reachable || 0} up`);
  if (s.unreachable) parts.push(`${s.unreachable} down`);
  if (s.blocked) parts.push(`${s.blocked} blocked`);
  if (s.not_probed) parts.push(`${s.not_probed} not probed`);
  if (s.loaded_models !== undefined) parts.push(`${s.loaded_models} loaded`);
  return parts.join(' · ');
}

export function LlamaDeck({ api, intervalMs = 5000 }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const rows = (stdout && stdout.rows) || 24;
  const [view, setView] = useState(null);
  const [err, setErr] = useState(null);
  const [at, setAt] = useState(null);
  const inflight = useRef(false);
  const apiRef = useRef(api);
  apiRef.current = api;

  const refresh = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      const a = apiRef.current;
      const [st, hw, qu] = await Promise.allSettled([a.status(), a.hw(), a.queue()]);
      if (st.status === 'rejected') { setErr(st.reason); return; }
      // A 404 on hw means no host has pushed yet (the status row treats it the same way); any other failure is named.
      const hwMissing = hw.status === 'rejected' && Number(hw.reason && (hw.reason.status ?? hw.reason.statusCode)) === 404;
      setView({
        status: st.value || {},
        hw: hw.status === 'fulfilled' ? (hw.value || { hosts: [] }) : (hwMissing ? { hosts: [] } : null),
        hwErr: hw.status === 'rejected' && !hwMissing ? hw.reason : null,
        queue: qu.status === 'fulfilled' ? (qu.value || { hosts: [] }) : null,
        queueErr: qu.status === 'rejected' ? qu.reason : null,
      });
      setErr(null);
      setAt(Date.now());
    } finally {
      inflight.current = false;
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, intervalMs);
    return () => clearInterval(t);
  }, [refresh, intervalMs]);

  useInput((input) => {
    if (input === 'q') exit();
    else if (input === 'r') refresh();
  });

  const lines = view ? llamaDeckLines(view) : [];
  const room = Math.max(4, rows - 4);
  let shown = lines;
  if (lines.length > room) {
    shown = lines.slice(0, room - 1);
    shown.push({ text: `… ${lines.length - (room - 1)} more lines; narrow with --host <id>`, role: 'muted' });
  }
  const stale = err && view;
  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        {gradient(' 🦙 QLLAMA ').map((g, i) => <Text key={i} bold color={g.color}>{g.ch}</Text>)}
        <Text color={c('value')}> {view ? summary(view.status) : (err ? 'status read failed' : 'loading')}</Text>
        {stale ? <Text color={c('warn')}>  STALE: {errText(err).slice(0, 60)}</Text> : null}
      </Text>
      <Text> </Text>
      {err && !view ? <Text wrap="wrap" color={c('error')}>{errText(err)}</Text> : null}
      {err && !view ? <Text wrap="truncate" color={c('muted')}>Nothing below is a reading; retrying every {Math.round(intervalMs / 1000)}s.</Text> : null}
      {shown.map((l, i) => <Text key={i} wrap="truncate" color={c(l.role)}>{l.text}</Text>)}
      <Text> </Text>
      <Text wrap="truncate">
        <Text bold color={c('key')}>r</Text><Text color={c('value')}> refresh   </Text>
        <Text bold color={c('key')}>q</Text><Text color={c('value')}> quit   </Text>
        <Text color={c('muted')}>read-only  </Text>
        <Text color={c('value')}>{at ? `updated ${new Date(at).toISOString().slice(11, 19)} UTC, every ${Math.round(intervalMs / 1000)}s` : ''}</Text>
      </Text>
    </Box>
  );
}
