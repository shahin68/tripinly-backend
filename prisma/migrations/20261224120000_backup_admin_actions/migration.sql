-- Admin tools for backups (docs/cookbook.md, "Backups and restores").
ALTER TYPE "ModerationAction" ADD VALUE IF NOT EXISTS 'restore_trip';
ALTER TYPE "ModerationAction" ADD VALUE IF NOT EXISTS 'redelete_account';
