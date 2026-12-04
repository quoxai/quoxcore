-- VULCAN MCP-07 expiry (owner decision 3a, 2026-11-09): user-minted qmcp_ tokens expire, 90 days by default.
-- NULL = no expiry: every token minted before this migration keeps working (the list shows it as no expiry so it
-- can be rotated). The validate route refuses a token whose expires_at has passed.
ALTER TABLE mcp_tokens ADD COLUMN expires_at TEXT;
