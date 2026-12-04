/**
 * Fetch one conversation's signed evidence zip, write it, verify what was written. One implementation for
 * `quox evidence bundle` and the TUI's /evidence. The server scopes by the caller's org and refuses anything else.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveEndpoint } from '../api/endpoints.js';
import { verifyEvidenceBundle } from './bundleVerify.js';

export function defaultBundlePath(corr, now = new Date()) {
  const ts = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safe = String(corr).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
  return path.join(os.homedir(), 'quox-evidence', `${safe}-${ts}.zip`);
}

/** -> the id of the caller's newest chat conversation, or null. */
export async function newestConversationId(client) {
  const ep = resolveEndpoint('conversations.chat.list');
  const data = await client.get(ep.path, { service: ep.service, query: { limit: 1 } });
  const c = (data && data.conversations && data.conversations[0]) || null;
  return c ? c.id : null;
}

/**
 * @returns {Promise<{ path: string, corr: string, bytes: number, envelopes: number, receipts: number, verify: object }>}
 * @throws Error with the HTTP status named when the server refuses (404 = not your conversation or no evidence).
 */
export async function exportConversationBundle({ client, corr, out, now = new Date() }) {
  const ep = resolveEndpoint('evidence.bundle', { corr });
  const res = await client.get(ep.path, { service: ep.service, query: { format: 'zip' }, raw: true, timeout: 120000 });
  if (!res.ok) {
    let detail = res.statusText;
    try { const j = await res.json(); detail = j.error || JSON.stringify(j); } catch { /* keep statusText */ }
    const e = new Error(res.status === 404
      ? `No evidence for conversation ${corr} in your org (HTTP 404: ${detail}). Tool calls made before this fix are filed under per-command ids and are not part of the conversation.`
      : `Evidence bundle failed: HTTP ${res.status}: ${detail}`);
    e.status = res.status;
    throw e;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const file = path.resolve(out || defaultBundlePath(corr, now));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  const verify = await verifyEvidenceBundle(fs.readFileSync(file)); // what was written, not what was sent
  return { path: file, corr, bytes: buf.length, envelopes: verify.manifest?.counts?.envelopes ?? 0, receipts: verify.manifest?.counts?.ward_receipts ?? 0, receiptRows: verify.receipts || [], verify };
}
