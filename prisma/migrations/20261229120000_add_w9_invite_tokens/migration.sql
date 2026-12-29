-- CreateTable
CREATE TABLE "w9_invite_tokens" (
    "id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "employee_id" TEXT NOT NULL,
    "contractor_name" TEXT NOT NULL,
    "company_name" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "w9_invite_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "w9_invite_tokens_token_hash_key" ON "w9_invite_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "w9_invite_tokens_company_id_employee_id_idx" ON "w9_invite_tokens"("company_id", "employee_id");

-- CreateIndex
CREATE INDEX "w9_invite_tokens_expires_at_idx" ON "w9_invite_tokens"("expires_at");

-- AddForeignKey
ALTER TABLE "w9_invite_tokens" ADD CONSTRAINT "w9_invite_tokens_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
