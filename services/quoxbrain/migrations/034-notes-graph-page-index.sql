-- 034-notes-graph-page-index.sql (QORTEX-VNEXT P1): the /brain/graph node page
-- (ORDER BY updated_at DESC, id LIMIT 800) matched every visible note through
-- the scope OR, read each row (bodies included) and sorted them all in a temp
-- b-tree: about 140 of 300 ms per graph call on a 10k-note corpus, and the
-- dev brain (45k notes) saw 504s. This index lets getBrainGraph walk notes in
-- page order and stop once the page is full, checking scope from the index.
-- Additive.
CREATE INDEX IF NOT EXISTS idx_notes_graph_page ON notes(updated_at DESC, id, scope, org_id, owner_user_id, vault_id);
