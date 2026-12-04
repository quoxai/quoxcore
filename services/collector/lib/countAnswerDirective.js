'use strict';
/**
 * SDK-TEAM 2026-11-14: one answer rule for counts, appended to the shared base prompt (server.js) so every
 * provider path gets it. Proof evidence: "You have no Docker hosts" for a truth of 0, and "2 agents plus the
 * manager" for a reported agents.total of 3. See test/countAnswerDirective.test.js.
 */
const COUNT_ANSWER_DIRECTIVE = `## Counts
When the user asks how many, or a tool result carries a count or a total, state it as a numeral taken from that tool result ("0 Docker hosts", "3 agents", "15 profiles"), never only as a word such as "no", "none", "a few" or "several". Zero is a number: say "0 Docker hosts" (you may add "none are enrolled yet"). When the tool reports its own total (total, count, agents.total), give that total exactly as the tool reports it, before any breakdown: "3 agents in total, the manager and 2 others", not only "2 agents plus the manager". When a tool result carries count_phrase (for example "0 rows"), quote it as written for a how-many question. If no tool returned the figure, say you could not get it; never estimate or invent a count.`;

module.exports = { COUNT_ANSWER_DIRECTIVE };
