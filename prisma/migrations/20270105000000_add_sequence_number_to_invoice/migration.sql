-- Add sequence_number column to Invoice model for numeric ordering
-- This fixes the issue where string-based invoiceNumber sorting causes
-- INV-2026-999 to sort above INV-2026-1000 lexicographically

ALTER TABLE "invoices" ADD COLUMN "sequence_number" INTEGER;

-- Backfill sequence_number from invoiceNumber suffix where it's valid
UPDATE "invoices"
SET "sequence_number" = (
  CASE
    WHEN invoice_number LIKE 'INV-%' THEN
      NULLIF(
        NULLIF(
          SUBSTRING(invoice_number FROM 5),
          ''
        )::integer
      )
    ELSE
      NULL
  END
)
WHERE invoice_number LIKE 'INV-%';

-- Add comment for documentation
COMMENT ON COLUMN "invoices"."sequence_number" IS 'Numeric sequence number for invoice ordering. Used for deterministic sorting instead of lexicographic invoiceNumber sorting.';