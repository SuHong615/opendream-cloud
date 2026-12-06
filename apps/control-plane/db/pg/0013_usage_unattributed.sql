-- P0-M2.5: usage attribution flag. Rows that fall back to the org default team without an
-- explicit/workspace team are marked unattributed so billing can surface the gap.
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS unattributed boolean NOT NULL DEFAULT false;
