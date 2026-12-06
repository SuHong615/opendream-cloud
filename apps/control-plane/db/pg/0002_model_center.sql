-- 0002_model_center.sql — PostgreSQL translation of db/migrations/0002_model_center.sql.
-- kind is normalized to `custom` at the DB layer; the original provider preset is stored in preset_id.
ALTER TABLE model_providers ADD COLUMN IF NOT EXISTS api_key_cipher text;
ALTER TABLE model_providers ADD COLUMN IF NOT EXISTS default_model_id text;
ALTER TABLE model_providers ADD COLUMN IF NOT EXISTS is_active integer NOT NULL DEFAULT 0;
ALTER TABLE model_providers ADD COLUMN IF NOT EXISTS preset_id text;
ALTER TABLE model_providers ADD COLUMN IF NOT EXISTS models_synced_at bigint;

CREATE UNIQUE INDEX IF NOT EXISTS uq_provider_active_per_org
  ON model_providers(COALESCE(org_id,'')) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_provider_preset ON model_providers(preset_id);
