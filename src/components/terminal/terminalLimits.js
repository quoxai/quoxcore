/**
 * terminalLimits: turn a terminal cap refusal into words a person can act on
 * (DEVSUITE-TERMINAL P14). Two caps exist and today they refuse with no
 * explanation:
 *   - /cli (the quox-webterm sandbox): user_cap, browser terminals per person
 *     in this org; total_cap, the whole sandbox. An idle one ends after its
 *     idle timeout (no typing).
 *   - /terminal shell (the collector): session_limit, scope 'person' (shell
 *     sessions one person holds) or 'server' (everyone's), INCLUDING ones
 *     parked for reconnect after a tab closed. The server already ends your own oldest parked one to make room,
 *     so a refusal means the rest are in use by others or are theirs.
 *
 * The numbers come from the server's error frame (limit, idleMinutes,
 * graceMinutes). An older server sends only the message, so the number is
 * read from it; nothing here is a second copy of a cap value.
 */

function numberFrom(value, message) {
    if (Number.isFinite(value) && value > 0) return value;
    const m = /(\d+)/.exec(String(message || ''));
    return m ? Number(m[1]) : null;
}

function minutes(value) {
    return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * @param {{error?: string, code?: string, message?: string, limit?: number,
 *   idleMinutes?: number, graceMinutes?: number}} frame  the server's error frame
 * @returns {{code: string, title: string, detail: string}|null}  null when the
 *   frame is not a cap refusal
 */
export function describeTerminalRefusal(frame) {
    if (!frame || typeof frame !== 'object') return null;
    const code = frame.error || frame.code;
    const limit = numberFrom(frame.limit, frame.message);
    const n = limit === null ? 'the maximum number of' : String(limit);

    if (code === 'user_cap') {
        const idle = minutes(frame.idleMinutes);
        return {
            code,
            title: `Limit reached: ${n} browser terminals per person in this org.`,
            detail: 'Every open Quox CLI tab or app counts as one, on any device. Close one you no longer need to free a slot'
                + (idle ? `, or wait: a terminal with no typing ends after ${idle} minutes.` : '.'),
        };
    }
    if (code === 'total_cap') {
        const idle = minutes(frame.idleMinutes);
        return {
            code,
            title: `The browser terminal is full: ${n} sessions for everyone on this server.`,
            detail: 'A slot frees when someone closes a terminal'
                + (idle ? ` or one sits idle for ${idle} minutes.` : '.')
                + ' Try again shortly.',
        };
    }
    if (code === 'session_limit') {
        const grace = minutes(frame.graceMinutes);
        if (frame.scope === 'person') {
            return {
                code,
                title: `Limit reached: ${n} shell sessions per person.`,
                detail: 'Your parked sessions count too: a closed terminal tab keeps its shell'
                    + (grace ? ` for ${grace} minutes` : '')
                    + ' so you can reconnect. Your parked shells were already ended to make room, so all of yours are open.'
                    + ' Close a terminal you no longer need to free a slot.',
            };
        }
        return {
            code,
            title: `Limit reached: ${n} shell sessions on this server, shared by everyone.`,
            detail: 'Parked sessions count too: a closed terminal tab keeps its shell'
                + (grace ? ` for ${grace} minutes` : '')
                + ' so you can reconnect. Your own parked shells were already ended to make room, so every slot is in use.'
                + ' Reconnect to or close a terminal you have open, or wait for a parked one to expire.',
        };
    }
    return null;
}

/** One line for places that show a single string (the /cli error strip). */
export function refusalText(frame) {
    const d = describeTerminalRefusal(frame);
    return d ? `${d.title} ${d.detail}` : null;
}
