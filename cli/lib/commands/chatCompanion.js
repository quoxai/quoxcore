import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Explicit local opt-in only. A display failure must not interrupt a chat. */
export async function loadChatCompanion(path, { output = process.stdout, warn = console.error, display = {} } = {}) {
  if (!path || !output.isTTY) return null;
  try {
    const mod = await import(pathToFileURL(resolve(path)).href);
    const c = await mod.createCompanion({ output, ...display });
    if (!c || !['event', 'write', 'close', 'suspend'].every(k => typeof c[k] === 'function')) {
      try { c?.close?.(); } catch {}
      throw new Error('Expected createCompanion() with event/write/close/suspend');
    }
    let active = true;
    const stop = async () => { active = false; try { await c.close(); } catch {} };
    return {
      event(e) { if (active) try { c.event(e); } catch { stop(); } },
      write(text) { if (!active) output.write(text); else c.write(text); },
      // Trace writes to stderr: relinquish the block first to prevent overlap.
      suspend() { if (active) try { c.suspend(); } catch { stop(); } },
      close: stop,
    };
  } catch (e) {
    warn('Dragon companion unavailable; continuing normal chat: ' + e.message);
    return null;
  }
}
