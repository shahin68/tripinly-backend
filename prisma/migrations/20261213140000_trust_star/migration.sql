-- Two worlds phase 4: the trust star. Set and cleared by the worker's trust job.
ALTER TABLE "users" ADD COLUMN "trustedAt" TIMESTAMP(3);
