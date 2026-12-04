## Commands

```bash
quox qlarity health                 # is it up, what does egress allow
quox qlarity allowlist              # which origins may be inspected
quox qlarity inspectors             # the named reads available
quox qlarity sessions               # open sessions for this org
quox qlarity close <sessionId>

# The one you will actually use: open, read, print, close.
quox qlarity read <url> --inspector <name> [--selector <css>] [--json]

# CLI, the response, or the AEE envelope (key names only are witnessed).
quox qlarity login <origin> --credential <browser_login idOrLabel>
quox qlarity screenshot <url> --session <id> --wait-until load --settle 4000
# Use load + --settle, or --wait-for <css> when you know a landmark element.
```

```bash
# Why is this element invisible?
quox qlarity read http://localhost:5173/ --inspector computed_style \
  --selector '.card' --properties opacity,visibility,display,z-index

# The pseudo-element check, before blaming the wrapper
quox qlarity read http://localhost:5173/ --inspector pseudo_style --selector '.card'

# What is in storage?
quox qlarity read http://localhost:5173/ --inspector storage --key quox-token

# Does the selector match anything at all?
quox qlarity read http://localhost:5173/ --inspector count --selector '.card'
```

## The named inspectors

| Inspector | Use it for |
|---|---|
| `computed_style` | resolved CSS; narrow with `--properties` |
| `pseudo_style` | `::before` / `::after` rules — check this early |
| `text_content` | what an element actually says |
| `attribute` | one attribute of the first match |
| `count` | does the selector match anything |
| `bounding_box` | position and size, for layout questions |
| `storage` | localStorage / sessionStorage, one key or a full dump |

## Which one to use, today

- Console, network errors, screenshots, computed styles, pseudo-elements,
  DOM reads, storage → **either**, and Qlarity if the target is governed or
  multi-tenant, or the inspection should leave an evidence trail
- Anything on a shared or customer-facing instance → **Qlarity**, because
  clarify-mcp shares one browser context and persists cookies to disk

```bash
quox qlarity read <url> --inspector count --selector x   # then, on the session:
#   POST /sessions/:id/screenshot   { selector?, full_page? }
```

## Suggested rules

    - Before asking a human to check, describe, or test a live dev page,
      inspect it yourself with Qlarity (`quox qlarity read <url> --inspector
      <name>`, the dashboard Qlarity view, or the `qlarity_*` agent tools). A
      runtime or visual question DevTools would answer in seconds, answer it
      directly, don't guess and don't hand it back to the user.
    - If you skip, name the reason first: the service is unlicensed, the origin
      is not on the allowlist, the page is behind a login, or the dev server is
      down. "Faster if you check" is not a reason, and the skip reason goes in
      the message before the question.
    - Diagnosing an invisible or mispositioned element: run the pseudo-element
      check (`--inspector pseudo_style`) before blaming the wrapper or z-index.
      The two hardest UI bugs on this estate were both `::before`/`::after`
      causes misread as wrapper problems.
    - Arbitrary JS (`eval`) is always an approval, never a free read. Reach for
      the named inspectors (computed_style, pseudo_style, storage, count)
      first; eval is the escape hatch and it routes through HITL.
    - Inspection is unauthenticated (it sees what a logged-out visitor sees) and
      the allowlist is per-deployment. Check `quox qlarity health` and
      `STATUS_AND_LIMITS_QLARITY.md` before trusting a result.

## Tips users see

- **Inspect a live page**: `quox qlarity screenshot` (beta; shows when: qlarity)

