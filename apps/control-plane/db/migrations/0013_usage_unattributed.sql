-- P0-M2.5: usage attribution flag. Rows that fall back to the org default team without an
-- explicit/workspace team are marked unattributed so billing can surface the gap.
ALTER TABLE usage_records ADD COLUMN unattributed INTEGER NOT NULL DEFAULT 0;
