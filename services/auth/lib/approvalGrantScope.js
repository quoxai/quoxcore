/**
 * VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: what an approval-grant mint may sign.
 *
 * An approval card that can later mint a Bastion grant carries payload.grant_scope,
 * written by the collector WHEN THE CARD IS FILED from the same stored input the card
 * shows the human. Each entry:
 *   { action: 'exec'|'tool',
 *     targets: [exact host ids],                      // the request's target SET must equal this
 *     commands?: [exact command strings],             // exec: the command, or
 *     command_sha256s?: [sha256 of each command],     // exec: hashes (pack install: big commands)
 *     stdin_sha256?: hex,                             // exec: pinned stdin hash, or
 *     stdin_unbound?: true,                           // exec: stdin made after approval (wazuh secrets)
 *     tool_id?, params?,                              // tool: exact id + params (hashParams equality)
 *     multi_use: boolean }                            // false: each listed command mints once
 *
 * matchGrantScope() returns the candidate single-use slot keys for a request; the route
 * claims the first free one in approval_grant_mints. A command listed N times in an entry
 * has N slots.
 */
import { hashCommand, hashParams } from './approvalGrant.js';

const HEX64 = /^[0-9a-f]{64}$/;

function isNonEmptyStringArray(v) {
    return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x);
}

/** Structural check. A malformed scope is refused outright, never read as "no scope". */
export function isValidGrantScope(scope) {
    if (!Array.isArray(scope) || scope.length === 0) return false;
    return scope.every((e) => {
        if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
        if (!isNonEmptyStringArray(e.targets)) return false;
        if (e.multi_use !== undefined && typeof e.multi_use !== 'boolean') return false;
        if (e.action === 'exec') {
            const hasCmds = e.commands !== undefined;
            const hasShas = e.command_sha256s !== undefined;
            if (!hasCmds && !hasShas) return false;
            if (hasCmds && !isNonEmptyStringArray(e.commands)) return false;
            if (hasShas && !(isNonEmptyStringArray(e.command_sha256s) && e.command_sha256s.every((h) => HEX64.test(h)))) return false;
            if (e.stdin_sha256 !== undefined && !(typeof e.stdin_sha256 === 'string' && HEX64.test(e.stdin_sha256))) return false;
            if (e.stdin_unbound !== undefined && e.stdin_unbound !== true) return false;
            return true;
        }
        if (e.action === 'tool') {
            if (typeof e.tool_id !== 'string' || !e.tool_id) return false;
            if (e.params !== undefined && (e.params === null || typeof e.params !== 'object' || Array.isArray(e.params))) return false;
            return true;
        }
        return false;
    });
}

function sameTargetSet(a, b) {
    const sa = [...new Set(a)].sort();
    const sb = [...new Set(b)].sort();
    return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
}

/**
 * @returns {{ matched: boolean, multiUse: boolean, slotKeys: string[] }}
 *   matched false: no entry covers the request (409 grant_scope_mismatch).
 *   multiUse true: an entry covers it and may be reused (no slot claimed).
 *   slotKeys: the single-use slots that would cover it, in order.
 */
export function matchGrantScope(scope, { action, command, stdinSha256, toolId, params, targets }) {
    const slotKeys = [];
    let multiUse = false;
    scope.forEach((e, i) => {
        if (e.action !== action) return;
        if (!sameTargetSet(e.targets, targets)) return;
        let count = 0;
        let what;
        if (action === 'exec') {
            if (e.stdin_unbound !== true) {
                if (e.stdin_sha256 ? stdinSha256 !== e.stdin_sha256 : stdinSha256 !== undefined) return;
            }
            const h = hashCommand(command);
            count = (e.commands || []).filter((c) => hashCommand(c) === h).length
                + (e.command_sha256s || []).filter((x) => x === h).length;
            what = `cmd:${h}`;
        } else {
            if (e.tool_id !== toolId) return;
            if (hashParams(e.params || {}) !== hashParams(params || {})) return;
            count = 1;
            what = `tool:${hashParams(params || {})}`;
        }
        if (count === 0) return;
        if (e.multi_use === true) { multiUse = true; return; }
        for (let n = 0; n < count; n++) slotKeys.push(`e${i}:${what}:${n}`);
    });
    return { matched: multiUse || slotKeys.length > 0, multiUse, slotKeys };
}
