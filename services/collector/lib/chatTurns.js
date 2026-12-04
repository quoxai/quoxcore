'use strict';
/**
 * CHAT-TIMEOUTS: durable-enough chat turns. A multi-tool turn can run for minutes; a client that
 * gives up at its own timeout used to lose the answer while the server still performed the turn's
 * side effects (a "ghost" objective the user never heard about). With `async_turn: true` the
 * route answers 202 {turn_id} at once, runs the SAME handler in the background against a capturing
 * response, and `GET /chat/turns/:id` hands the exact status + body back when it is ready.
 *
 * Records are durable (SQLite, see createTurnStore). Turns are scoped to the principal that started them.
 */
const crypto = require('crypto');

const TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Turn records live in SQLite (pass the collector's better-sqlite3 handle) so a finished result
 * survives a collector restart: the collector restarts on every deploy. A turn still `running`
 * when the process died has lost its handler; on boot it is marked `error` (interrupted) rather
 * than left "running" forever. Rows older than ttlMs are retired by sweep().
 */
function createTurnStore({ db, ttlMs = TTL_MS } = {}) {
  if (!db) throw new Error('createTurnStore requires a better-sqlite3 db handle');
  db.exec(`CREATE TABLE IF NOT EXISTS chat_turns (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, session_id TEXT,
    http_status INTEGER, result_json TEXT, error TEXT, started INTEGER NOT NULL, touched INTEGER NOT NULL)`);
  db.prepare("UPDATE chat_turns SET status='error', error=?, touched=? WHERE status='running'")
    .run('interrupted by a collector restart; the turn may have partly run, check the conversation', Date.now());
  const ins = db.prepare('INSERT INTO chat_turns (id, owner, status, session_id, started, touched) VALUES (?,?,?,?,?,?)');
  const fin = db.prepare('UPDATE chat_turns SET status=?, http_status=?, result_json=?, error=?, touched=? WHERE id=? AND status=\'running\'');
  const sel = db.prepare('SELECT * FROM chat_turns WHERE id=?');
  const del = db.prepare('DELETE FROM chat_turns WHERE touched < ?');
  return {
    sweep() { del.run(Date.now() - ttlMs); },
    create(t) { ins.run(t.id, t.owner, 'running', t.session_id || null, t.started, t.started); },
    done(id, httpStatus, result) { fin.run('done', httpStatus, JSON.stringify(result ?? null), null, Date.now(), id); },
    fail(id, error) { fin.run('error', null, null, String(error), Date.now(), id); },
    get(id) {
      const r = sel.get(id);
      if (!r) return null;
      return { ...r, result: r.result_json != null ? JSON.parse(r.result_json) : null };
    },
  };
}

const ownerOf = (req) => (req.user ? `${req.user.org_id || req.user.orgId || ''}:${req.user.id || ''}` : (req.service ? 'service' : 'anon'));

function asyncChatTurn(storeOrGetter, getHandler) {
  return async (req, res, next) => {
    const wantsAsync = req.body?.async_turn === true || /respond-async/i.test(String(req.headers?.prefer || ''));
    // A plugin credential cannot poll GET /chat/turns/:id (not on the plugin allowlist), so it runs synchronously.
    if (!wantsAsync || req.pluginAuth) return next();
    const store = typeof storeOrGetter === 'function' ? storeOrGetter() : storeOrGetter;
    store.sweep();
    const turnId = `turn_${crypto.randomBytes(12).toString('hex')}`;
    const turn = { id: turnId, owner: ownerOf(req), started: Date.now(), session_id: req.body?.session_id || null };
    store.create(turn);
    const cap = {
      statusCode: 200,
      // Always "ended": the real request closes after the 202, which must not read as an abandoned turn.
      writableEnded: true,
      headersSent: false,
      status(c) { cap.statusCode = c; return cap; },
      json(b) { store.done(turnId, cap.statusCode, b); return cap; },
      setHeader() { return cap; },
      set() { return cap; },
      type() { return cap; },
      send(b) { return cap.json(b); },
      end() { store.done(turnId, cap.statusCode, null); return cap; },
    };
    const fin = () => store.fail(turnId, 'turn handler finished without a response');
    Promise.resolve()
      .then(() => getHandler()(req, cap))
      .then(fin, (e) => store.fail(turnId, e?.message || String(e)));
    return res.status(202).json({ turn_id: turnId, status: 'running', session_id: turn.session_id, poll: `/chat/turns/${turnId}` });
  };
}

function getTurnHandler(storeOrGetter) {
  return (req, res) => {
    const store = typeof storeOrGetter === 'function' ? storeOrGetter() : storeOrGetter;
    const t = store.get(req.params.id);
    if (!t || t.owner !== ownerOf(req)) return res.status(404).json({ error: 'turn_not_found', message: 'No such chat turn for this caller (it may have expired, or the collector restarted).' });
    const out = { turn_id: t.id, status: t.status, session_id: t.session_id, elapsed_ms: (t.status === 'running' ? Date.now() : t.touched) - t.started };
    if (t.status === 'done') { out.http_status = t.http_status; out.result = t.result; }
    if (t.status === 'error') out.error = t.error;
    return res.json(out);
  };
}

module.exports = { createTurnStore, asyncChatTurn, getTurnHandler };
