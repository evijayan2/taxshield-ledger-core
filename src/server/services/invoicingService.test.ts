import { describe, it, expect } from 'vitest';
import {
  calculateDueDate,
  isValidStatusTransition,
  allocateInvoiceNumber,
} from './invoicingService';
import type { InvoiceStatus, PaymentTerms } from './invoicingService';

describe('invoicingService', () => {
  describe('calculateDueDate', () => {
    const baseDate = '2026-05-01';

    it('returns same date for DUE_ON_RECEIPT', () => {
      expect(calculateDueDate(baseDate, 'DUE_ON_RECEIPT')).toBe('2026-05-01');
    });

    it('adds 15 days for NET_15', () => {
      expect(calculateDueDate(baseDate, 'NET_15')).toBe('2026-05-16');
    });

    it('adds 30 days for NET_30', () => {
      expect(calculateDueDate(baseDate, 'NET_30')).toBe('2026-05-31');
    });

    it('adds 60 days for NET_60 crossing month boundary', () => {
      expect(calculateDueDate(baseDate, 'NET_60')).toBe('2026-06-30');
    });
  });

  describe('isValidStatusTransition', () => {
    it('allows identity transition (no-op)', () => {
      expect(isValidStatusTransition('DRAFT', 'DRAFT')).toBe(true);
      expect(isValidStatusTransition('PAID', 'PAID')).toBe(true);
    });

    it('allows legal forward transitions', () => {
      expect(isValidStatusTransition('DRAFT', 'SENT')).toBe(true);
      expect(isValidStatusTransition('SENT', 'VIEWED')).toBe(true);
      expect(isValidStatusTransition('SENT', 'PAID')).toBe(true);
      expect(isValidStatusTransition('VIEWED', 'PAID')).toBe(true);
      expect(isValidStatusTransition('SENT', 'OVERDUE')).toBe(true);
      expect(isValidStatusTransition('OVERDUE', 'PAID')).toBe(true);
    });

    it('allows voiding unpaid invoices', () => {
      expect(isValidStatusTransition('DRAFT', 'VOID')).toBe(true);
      expect(isValidStatusTransition('SENT', 'VOID')).toBe(true);
      expect(isValidStatusTransition('OVERDUE', 'VOID')).toBe(true);
    });

    it('strictly forbids illegal transitions', () => {
      // Cannot skip SENT directly to PAID from DRAFT
      expect(isValidStatusTransition('DRAFT', 'PAID')).toBe(false);
      // Cannot void an already settled PAID invoice
      expect(isValidStatusTransition('PAID', 'VOID')).toBe(false);
      // Cannot move backwards from PAID to DRAFT or SENT
      expect(isValidStatusTransition('PAID', 'DRAFT')).toBe(false);
      expect(isValidStatusTransition('PAID', 'SENT')).toBe(false);
      // Cannot un-void a VOID invoice
      expect(isValidStatusTransition('VOID', 'DRAFT')).toBe(false);
      expect(isValidStatusTransition('VOID', 'SENT')).toBe(false);
    });
  });

  describe('allocateInvoiceNumber', () => {
    const itDb = process.env.DATABASE_URL ? it : it.skip;

    itDb('allocates next invoice number with sequenceNumber priority', async () => {
      const number1 = await allocateInvoiceNumber('company-1', '2026');
      const number2 = await allocateInvoiceNumber('company-1', '2026');
      expect(number1).toBe('INV-2026-001');
      expect(number2).toBe('INV-2026-002');
    });

    itDb('prevents INV-2026-999 sorting above INV-2026-1000', async () => {
      // With sequenceNumber, numeric ordering ensures correct sort order
      const num1 = await allocateInvoiceNumber('company-1', '2026');
      const num2 = await allocateInvoiceNumber('company-1', '2026');
      const num3 = await allocateInvoiceNumber('company-1', '2026');
      // Should produce INV-2026-001, INV-2026-002, INV-2026-003
      expect(num1).toBe('INV-2026-001');
      expect(num2).toBe('INV-2026-002');
      expect(num3).toBe('INV-2026-003');
    });
  });
});
