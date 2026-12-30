-- Bind sessions to a single company membership.
-- Existing sessions keep NULL and are rejected (and revoked) on next validation.
ALTER TABLE "sessions" ADD COLUMN "membership_id" TEXT;

CREATE INDEX "sessions_membership_id_idx" ON "sessions"("membership_id");

ALTER TABLE "sessions"
ADD CONSTRAINT "sessions_membership_id_fkey"
FOREIGN KEY ("membership_id") REFERENCES "company_memberships"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
