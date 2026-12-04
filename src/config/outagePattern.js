// "down" as an outage: a subject (is/went/site/api...) within a few words of a
// standalone "down". A bare /down/ also matched "jot this down", "write that
// down", "download", "markdown" and "breakdown" (AQ-9D scorecard, 2026-10-07).
export const OUTAGE_DOWN = /\b(?:is|are|was|were|went|go|goes|gone|going|been|it|site|server|service|host|api|app|website|everything)\b(?:\s+\w+){0,3}\s+down\b/

// NQ-KUMA-3: Uptime Kuma / monitor-list questions belong to VIGIL (beacon). "kuma" is matched on
// word boundaries so a host called kuma01 does not route here. "what's down" is the phrasing
// OUTAGE_DOWN misses because it has no subject word. Bare "monitor" is deliberately NOT here:
// it is a substring of "monitoring" (metrics, browser-q's "monitor website").
export const KUMA_ROUTE = /\bkuma\b|\bwhat(?:'s|\u2019s|s|\s+is|\s+are)?\s+(?:currently\s+|all\s+)?down\b|\b(?:add|create|new|pause|resume|delete|remove|edit|list)\s+(?:a\s+|an\s+|the\s+|my\s+|our\s+)?(?:uptime\s+)?monitors?\b/
