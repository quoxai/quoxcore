# Brand discovery question bank (CO P1)

`questionBank.json` is the data behind `quox brand gaps` / `quox brand discover` and
`coverage.js`. Contract: `docs/BRAND_CANON_P1_CONTRACT.md` ("Question bank", "Coverage").

## Source and IP rule
Built from the owner's local working file `~/contentops-plan/BRAND_DISCOVERY_QUESTION_BANK.md`
(139 workbook items in 10 sections, plus our gap questions G1 to G5). Every `prompt` is OUR plain
SMB rewording; the consultant workbook's original question text is never reproduced. Generic
vocabulary (value words, traits, archetype names) is kept; archetype notes are our own words.
`tests/brand-discovery-bank.test.js` checks a sample of originals never appears as a prompt.

## Ids
Item ids are the workbook ids (`1c.1`, `6b.5`) and gap ids (`G1.1`), so `source.ref` on an
answered entry points straight back at the question. `5a.personas` is the one synthetic id.

## Impact rule (1 to 5)
```
impact = base(tier) + (changes_content ? 1 : 0)
base: quick 4, fine-tune 3, deep 1
```
So quick + content = 5, quick = 4, fine-tune + content = 4, fine-tune = 3, deep + content = 2,
deep = 1. `changes_content` is true when the answer changes what ContentQ writes or checks
(voice rules, judgement tests, facts and claims, visual tokens, channels, positioning lines, story
bank); false for founder-only "Bible" colour, private targets, lead-scoring fit and naming work.

## Collapses and omissions
- Section 5a profile rows (5a.1 to 5a.31) are ONE structured question, `market.personas`, with a
  `fields` array (one sub-field per row). 5a.0 (segments), 5a.32 and 5a.33 (channels) stay separate.
- Competitors 6a.1 to 6a.3 and the repeat 6b.1 are one item (`6a.1`, `source_ids`); 9a.7 merges into 9a.3.
- `not_asked` lists the rows never asked, each with its reason (dropped, merged, derived, process step).
- The test asserts all 139 workbook ids are accounted for exactly once.

## Other fields
- `options_ref` names a list in `lists` (`value_words`, `traits`, `archetypes`); simple fixed
  choices (cadence, payment options, platforms) are inline `options` on the item.
- `depends_on` never points at a deeper tier than the item (so quick never blocks on fine-tune).
- `quick_order` is the 12-step quick mode as item ids; coverage uses it as a tie-break.
- `value_words` holds 104 unique words: the source note says 105, but its own count (108 entries
  less 4 duplicates) is 104, which is what the list holds.

## Regenerating
The generator reads the private workbook file and is not committed. Hand edits to the JSON are
fine; keep the bank test green.
