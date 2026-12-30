-- Add sequence_number column to Invoice model for numeric ordering
-- This fixes the issue where string-based invoiceNumber sorting causes
-- INV-2026-999 to sort above INV-2026-1000 lexicographically

ALTER TABLE "invoices" ADD COLUMN "sequence_number" INTEGER;

-- Add comment for documentation
COMMENT ON COLUMN "invoices"."sequence_number" IS 'Numeric sequence number for invoice ordering. Used for deterministic sorting instead of lexicographic invoiceNumber sorting.';
