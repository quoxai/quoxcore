## Where it lives
- Collector-resident (no own container): `services/collector/lib/contactsq/*`, SQLite `CONTACTSQ_DB_PATH` (default `/var/lib/quox/contactsq.db`, in the backup manifest). HTTP `/api/v1/contactsq/*`. Agent tools `services/collector/lib/contactsqTools.js`. CLI `cli/lib/commands/contacts.js`. Dashboard `src/components/contactsq/` at `/contacts` (deep links `?contact=<id>&pane=overview|reach|consent|timeline|relationships|facts|privacy|edit`, `?tab=people|suppressions|grants|compliance|settings`; Call places a governed human dial).
- Voice consumer: quox-voice `quox_voice/contacts.py` (caller-ID greeting, suppressions) and `contact_dialer.py` (the bridge LONG-POLLS `/leases/dial-queue`; the collector container cannot reach the voice services, they bind 127.0.0.1).

## Who can do what (the actor matters)
- Service key callers (the voice bridge) pass `org_id` in the body (house pattern).

## Common recipes
```
quox contacts add --given Sarah --family Lee --nickname Sal   # structured names; a bare <name> still works (split: last word = family)
quox -p moo contacts edit <id> --given ... --family ... --display ''   # '' clears a display-name override
quox contacts add --given Ann --family Lee --organisation "Acme" --job-title CTO   # every contact has a name AND an organisation (found by name or created, linked works_at)
quox -p moo contacts edit <id> --organisation ''   # clears it ; --organisation X --job-title Y moves/changes
quox contacts search "sarah"                 # phonetic (Sean/Shawn/Shaun), flags ambiguity: ask, never guess
quox contacts resolve +447700900123 --greeting
quox -p moo contacts call <id> --reason "..."   # human dial: the phone bridge redeems the lease and rings
quox -p moo contacts show <id> --full        # raw identifiers, human only
quox -p moo contacts import file.csv         # DRY RUN by default; add --commit
quox -p moo contacts merge <survivor> <loser> --yes ; quox -p moo contacts unmerge <merge-id>
quox -p moo contacts dsar <id> > dsar.json
quox -p moo contacts erase <id> --scope full --reason <code> --yes   # IRREVERSIBLE crypto-shred + tombstone
quox -p moo contacts unblock <phone|email> --reason <code> --yes     # lift a tombstone for a returning person
quox -p moo contacts grant add quox --preset receptionist            # standing grant: 20 service calls/day, no ask
quox -p moo contacts retention status ; quox -p moo contacts retention run --dry-run   # NOTE: without --dry-run it REALLY erases
quox -p moo contacts rewrap                  # re-wrap keys/upgrade v1 ciphertexts; idempotent
quox -p moo contacts sync add --credential <vault-cred-id> --label iCloud [--every 360]   # CardDAV ONE-WAY pull (iCloud: kind carddav_account / type icloud_contacts, Apple ID + app-specific password)
quox -p moo contacts sync run <id> --dry-run ; quox -p moo contacts sync run <id>        # counts only; upstream delete FLAGS source_removed, never erases
quox contacts brief                          # morning brief: candidates to review, lapsing consents, overdue notices, duplicates, sync status (counts/ids only; agents allowed)
quox contacts selftest [--agent]             # 8 read-path checks on a demo contact (never dials/sends); --agent proves an attached session's tool scope
quox contacts handoff <id> "<note>" ; quox contacts handoffs <id>   # per-contact open-thread notes (encrypted; humans read text, agents see existence + age); shown as "Open threads" on the record
quox contacts focus                          # the contact a human has open in the dashboard right now (30 min TTL, in memory)
```

## Gotchas (each cost real time)
- In an org whose Default QuoxHat hat is CUSTOMISED, template upgrades never add the contacts tools: CommanderQ only sees them after `hat_propose_switch` to the Assistant hat (then `hat_load_bundle('contacts')`) or an admin hat edit.
- A parallel session building the collector from a STALE worktree rolls ContactsQ code back on dev. If contacts features vanish, check `docker exec quox-collector ls lib/contactsq/` against main and rebuild from main.
- Collector event-loop stalls (LoopWatchdog) can delay the voice caller-ID lookup; the bridge waits 3s for the opener and passes a late name to the agent.
- Evidence (AEE/WARD) must carry ids/codes only. The no-PII invariant is pinned in `test/contactsq*.test.js`; never add a value, name or summary to an envelope payload.
- Master-key rotation: set new + PREVIOUS key, `contacts reindex`, then `contacts rewrap`. Suppressions/tombstones with no surviving identifier cannot be re-keyed (reported as `suppressions_unconvertible`): never drop `MASTER_ENCRYPTION_KEY_PREVIOUS` while any remain.

- qlarity's logged-in dev browser session is SHARED across sessions: a screenshot can catch another session's page (e.g. NotesQ). Re-shoot if the breadcrumb is wrong.

