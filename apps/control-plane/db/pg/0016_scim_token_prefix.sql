-- P0-M2.5: expose only a non-secret SCIM token prefix in list responses.
-- Existing rows keep NULL because their plaintext prefix was never persisted.
ALTER TABLE scim_tokens ADD COLUMN IF NOT EXISTS prefix text;
CREATE INDEX IF NOT EXISTS idx_scim_tokens_prefix ON scim_tokens(prefix);
