-- Nullable provenance preserves all historical entries and the append-only journal contract.
ALTER TABLE "admin_journal" ADD COLUMN "via" text;
