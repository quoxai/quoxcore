## When to use RepoBrain (reach for it BEFORE grep)

- "Where is X?" / "How does Y work?" / "What depends on Z?"
- You need to find a file, component, function, or class you have not seen yet.
- You are about to grep for a symbol name, RepoBrain knows definitions.
- You are starting a task and need to map which files are involved.
- Any question about code structure, architecture, or "how does X flow".
- Before editing a hub file, ask "what imports `<file>`?" for blast radius.

## Connect and index a repo (the governed front door)

1. **Paste a repo URL + pin** (branch/tag/commit). The engine clones and indexes it.
2. **Connect GitHub** and pick repos from the org-scoped credential the `github`
   plugin already manages.

## When NOT to use this sub-skill

- Operating Quox generally (agents, workflows, fleet) → `quoxpert-cli` / `quoxpert-mcp`.
- The knowledge graph of everything (notes, sources, memory), not code structure →
  that is **Brain2** (RepoBrain's peer), a different surface.
- Building a `.quoxplugin` → `quoxpert-plugin-sdk`.

## The adoption rules (ship these, they are the deliverable)

1. **RepoBrain before grep** for any "where/how/what-depends" question. It is 42x
   cheaper and returns definitions, not text matches.
2. **Announce every query** (the `🧠 REPOBRAIN │` grammar line) so usage is visible.
3. **Two-step:** query for `file:line`, then Read only that section.
4. **Blast radius before hub edits:** `repobrain query "what imports <file>?"` before
   touching anything imported by many files.
5. **Trust the live index, report drift:** if a result disagrees with the code on
   disk (you just edited it, or the index is stale), trust disk and reindex, do not
   guess around it.

