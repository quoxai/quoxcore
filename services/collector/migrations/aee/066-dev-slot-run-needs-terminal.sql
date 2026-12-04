-- RUN-TTY (2026-11-14): the sender says a run request needs the human's terminal (`--needs-terminal`: it prompts, for a
-- password or a y/N), so the human's window runs it there on y instead of in the background, where a prompt has no
-- terminal and the command dies (exit 2). Set only on a run message; 0 everywhere else.
ALTER TABLE dev_slot_messages ADD COLUMN run_needs_terminal INTEGER NOT NULL DEFAULT 0;
