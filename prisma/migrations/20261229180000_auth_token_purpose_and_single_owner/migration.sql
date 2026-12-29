-- CreateEnum
CREATE TYPE "ResetTokenPurpose" AS ENUM ('PASSWORD_RESET', 'INVITE');

-- AlterTable: isolate password reset vs invite token purposes & scope invites to company
ALTER TABLE "password_reset_tokens"
  ADD COLUMN "purpose" "ResetTokenPurpose" NOT NULL DEFAULT 'PASSWORD_RESET',
  ADD COLUMN "company_id" TEXT,
  ADD COLUMN "invited_display_name" TEXT;

-- CreateIndex
CREATE INDEX "password_reset_tokens_company_id_idx" ON "password_reset_tokens"("company_id");

-- CreateIndex
CREATE INDEX "password_reset_tokens_user_id_purpose_idx" ON "password_reset_tokens"("user_id", "purpose");

-- AddForeignKey
ALTER TABLE "password_reset_tokens"
  ADD CONSTRAINT "password_reset_tokens_company_id_fkey"
  FOREIGN KEY ("company_id") REFERENCES "companies"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- Ensure single active OWNER per company at database level
CREATE UNIQUE INDEX IF NOT EXISTS "company_single_owner"
  ON "company_memberships" ("company_id")
  WHERE "role" = 'OWNER' AND "status" = 'ACTIVE';
