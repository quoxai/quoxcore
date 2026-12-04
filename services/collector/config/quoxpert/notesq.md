## What it is

```
# read
quox notes ls [--scope org|user|all] [--q text] [--collection c] [--tag t] [--pinned] [--archived exclude|only|include] [--limit n] [--props a,b]   # --props adds front-matter property columns (also on search)
quox notes search "runbook"
quox notes show <id> [--raw]                     # prints the /notes?note=<id> link too
quox notes facets [--scope org]
quox notes history <id>
quox notes related <id>
quox notes attachments <id>                      # files referenced by the note

# write (each one is a revision; 409 = the note moved on: re-show, merge, retry yourself)
quox notes new --scope org|user --title "Plan" [--collection c] [--tag t]... [--file f | --stdin]
quox notes edit <id> --file draft.md [--collection c] [--tag t]   # replaces the body; --tag replaces tags
quox notes append <id> "one more line"           # or --stdin / --file
quox notes tag <id> [--add t]... [--remove t]... [--collection c|--no-collection] [--pin|--unpin] [--archive|--unarchive]
quox notes duplicate <id>                        # "(copy)", keeps collection/tags, drops import bookkeeping
quox notes attach <id> photo.png                 # uploads (25 MB cap), appends the image/file link
quox notes restore <id> --rev 2                  # writes a NEW revision with rev 2's content
quox notes rm <id> --yes                         # soft delete, restorable; author or org admin
quox notes rm <id> --yes --purge                 # PERMANENT erase incl. history; HUMAN session only

# move data in and out
quox notes import <file.enex|vault.zip|notion.zip|.md> --dry-run      # always dry-run first
quox notes import <file> [--scope org|user] [--collection X]          # prints the job id
quox notes import-status <jobId>                 # re-check a job after a disconnect
quox notes download <fileId> [--out path] [--force]
quox notes export [--scope ...] [--collection c] [--tag t] --out notes.zip [--with-attachments]

# templates + scheduled notes (server-side, your time zone)
quox notes templates                             # built-ins: daily, weekly, meeting, decision; plus your notes with property template: true
quox notes new --template daily [--scope user] [--collection Daily]   # {{date}} {{weekday}} {{time}} {{week}} {{year}} {{title}} filled in
quox notes schedule add --template daily --at 07:30 [--weekly fri] [--tz Europe/London] [--scope user] [--collection Daily] [--title "Standup {{date}}"]
quox notes schedule [ls] | pause <id> | resume <id> | rm <id>   # one note per period, never doubled; 10 straight failures pause it

# AssistantQ wires (compose at the edge: read via the other plugin's route, write via NotesQ)
quox notes from-email <inbmsg_id> [--scope user|org] [--collection c] [--tag t]   # InboxQ email -> note (default personal); fetches body on demand
quox notes actions <id> [--priority p] [--yes]   # open tasks (- [ ] ...) -> Action-Q items linking back; re-runs skip sent ones
quox notes promote <id> --stream <streamId>      # appends a QuoxPlan stream note (title, link, excerpt); records promoted_to

# bulk authoring from a session (one governed job, max 200 notes, dry run unless --yes)
quox notes batch <folder|file.jsonl|-> [--scope org|user] [--collection c] [--session label] [--yes]
#   every note gets tag batch-<8 hex> + batch_id (+ batch_session); re-running the same batch skips existing notes (key, else root/path; JSONL key defaults to title)
quox notes batch-undo <batchId> [--yes]          # lists, then soft-deletes exactly that batch (matches batch_id, not just the tag)
quox notes split <id> [--level n] [--yes]        # headings become child notes (one batch), the original becomes a [[link]] index; prints the two-step undo
quox notes suggest <id> [--limit n]                # P5: other notes whose title appears as plain text in this one (mentions), then related-but-unlinked notes. Same notebook only (links never cross scopes)
quox notes suggest <id> --link <targetId>          # rewrite the first plain mention (never the note's own H1) into [[Title]], with base_hash
quox notes health [--scope org|user] [--stale-days n]  # exact/same-title/similar duplicates, stale-but-linked notes, broken [[links]]; dashboard twin: Health button, /notes?health=1
quox notes propose-skill <id> [--name n] [--category c] [--yes]   # P5: note becomes an EXPERIMENTAL skill (tag source:notesq:<id>); safety judge reviews it; NOT a human gate before running

# settings, licence, agent, proof
quox notes settings                              # NOTESQ_* values for this org
quox notes settings set agent-edit-policy read_only   # needs a HUMAN org admin (e.g. quox -p moo ...)
#   propose = an agent change made on its own files an Approvals card with a line diff and runs only on approval (quox -p moo inbox ls|show|respond); a direct request in your own chat is the approval; delete always asks
quox plugin licence notesq                       # governed? entitled? band (notesq@orgs=10)? org seats used
quox chat --agent notesq --no-stream "jot this down: ..."
quox aee query --intent quox.notes --limit 20    # evidence; corr = note id
quox notes scorecard                             # live proof run, ~10-15 min, cleans up after itself
```

## Recipe: loop on a subject (session authoring)

1. Draft an outline note: `quox notes new --scope user --title "<Subject>" --file outline.md` (one `##` per part).
2. Write the parts as files in a scratch folder named after the subject (frontmatter `title`, `collection`, `key: <subject>-<part>`), link siblings with `[[Title]]`. Research from Brain2 (`quox brain search`) or the session's own work; never invent facts.
3. `quox notes batch <folder>` (read the dry run), then `--yes`. Keep the printed batch id.
4. Rewrite the outline as the index (`quox notes edit`), or `quox notes split <id>` when the outline already holds the content.
5. Go deeper on a part: edit its file, re-run is safe (existing keys are skipped), or start a new batch for the sub-parts.

## Blog drafts (hand a post to the blog publisher, never publish)

```
quox blog draft submit --title "Conversation-led loops" --file draft.md [--hero hero.png] [--tag loops --tag chat]   # or --stdin; prints note id + hand-off id
quox blog draft list [--status draft|published]
quox blog draft show <noteId>                      # body + slot + hand-off id + status
quox blog draft mark-published <noteId> --url https://...   # PUBLISHER side only: records the URL, tells the originating conversation/objective
```

- In chat: the tool is `blog_draft_submit` (title, markdown, optional hero/tags). There is deliberately NO chat tool that publishes or marks published; a "publish to the blog" ask means submit the draft, then say plainly it is a draft.
- In an objective: a "publish to blog" step maps to `blog_draft_submit` and is held behind a before_task checkpoint ("approve before the step runs"). Approving the checkpoint submits the draft; it still does not publish.
- Status flows back: when the publisher runs `mark-published`, the draft note becomes `blog_status: published` with `blog_url`, the org inbox gets "Blog post published: <title>" with the URL, and the next turn of the originating conversation is told the URL.
- A partial failure is named, never hidden: if the slot post or inbox item fails, the draft is still saved and the answer says which half of the hand-off is missing.

## Gotchas (keep current)
- **Expired profile + service key in the env = wrong org.** With `QUOX_SERVICE_KEY`/`QUOX_ORG_ID` exported, an expired `-p <profile>` session silently runs as the box in the env org. Run cross-identity checks with those unset (`env -u QUOX_SERVICE_KEY -u QUOX_ORG_ID quox -p ...`).
- **Cross-org test identity:** profile `isotest-b` (its own org, not a member of QUOX DEVELOPMENT). Sessions expire after about 2h: `quox -p isotest-b login --email ... --password-stdin`.
- **Attached session = the NotesQ agent.** `quox agent attach notesq` leases the agent for this session (`attach-status`, `attach-heartbeat`); `quox agent exec notesq --tool notesq_create --input '{"title":"...","markdown":"...","scope":"org"}'` runs a tool AS the agent, witnessed. A write from an attached session is agent-initiated, so it lands in Approvals (the platform cannot see that a human typed the ask); the human approves it with `quox -p moo inbox respond <id>` or in Approvals.
- **Agent-edit bar:** an agent revision shows "Edited by an agent", View changes and Undo above the note (Undo = restore, itself undoable). It renders a few seconds after the note on a busy box; screenshot with `--wait-ms 10000`, not `--wait-for '[data-testid="nq-agentbar"]'` (that waits too briefly).
- **Text size** is per device (localStorage `quox.notesq.textZoom`), so a CLI or a fresh browser always starts at 100%. The look (slate, tinted toolbar, pane rails, text size) is now global; see the glass-design-system skill, "The NotesQ look".
- Cortex/CommanderQ `brain_save` writes into the caller's PRIVATE NotesQ notebook (evidenced as `quox.notes.create` from that agent). Voice "note this" uses it.

## Honest limits

- Same-org other-user personal-note isolation is unit-tested; the live run needs a second VERIFIED user.
- `related` is lexical until embeddings are backfilled, then hybrid.
- Import has been driven with format-faithful fixtures, not yet a real Evernote/Notion export.

