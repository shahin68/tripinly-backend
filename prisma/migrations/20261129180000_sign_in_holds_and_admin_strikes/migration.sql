-- The sign-in of an account deleted while suspended, as a keyed hash, so the
-- same Google or Apple account can't sign up again for a while.
CREATE TABLE "sign_in_holds" (
    "hash" TEXT NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sign_in_holds_pkey" PRIMARY KEY ("hash")
);

CREATE INDEX "sign_in_holds_until_idx" ON "sign_in_holds"("until");

-- A strike an admin gives by hand, with or without a report.
ALTER TYPE "ModerationAction" ADD VALUE 'strike_user';
