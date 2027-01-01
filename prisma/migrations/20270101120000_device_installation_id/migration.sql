-- Firebase replaces push tokens with installation IDs: says which of the two a device registered.
ALTER TABLE "devices" ADD COLUMN "isInstallationId" BOOLEAN NOT NULL DEFAULT false;
