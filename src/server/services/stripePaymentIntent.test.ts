import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoiceFindFirst: vi.fn(),
  invoiceUpdateMany: vi.fn(),
  expenseCreate: vi.fn(),
  transaction: vi.fn(),
  recordAuditLog: vi.fn(),
}));

vi.mock('../../lib/prisma', () => ({
  prisma: {
    invoice: { findFirst: mocks.invoiceFindFirst },
    $transaction: mocks.transaction,
  },
}));

vi.mock('../../lib/audit', () => ({
  recordAuditLog: mocks.recordAuditLog,
}));

import { processStripePaymentIntent, processStripeCheckoutCompleted } from './stripeWebhookService';

describe('processStripePaymentIntent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoiceFindFirst.mockResolvedValue({
      id: 'inv-1',
      companyId: 'comp-1',
      invoiceNumber: 'INV-2026-0001',
      status: 'SENT',
      totalAmount: 125.5,
    });
    mocks.invoiceUpdateMany.mockResolvedValue({ count: 1 });
    mocks.expenseCreate.mockResolvedValue({});
    mocks.recordAuditLog.mockResolvedValue(undefined);
    mocks.transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) =>
      cb({
        invoice: { updateMany: mocks.invoiceUpdateMany },
        generalExpense: { create: mocks.expenseCreate },
      })
    );
  });

  it('settles an invoice from a succeeded PaymentIntent using amount_received', async () => {
    const result = await processStripePaymentIntent('evt_pi_1', {
      id: 'pi_123',
      status: 'succeeded',
      amount: 20000,
      amount_received: 12550,
      currency: 'usd',
      metadata: { companyId: 'comp-1', invoiceId: 'inv-1', paymentMethodType: 'card' },
    });

    expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'PAID',
          amountPaid: 125.5,
          stripePaymentId: 'pi_123',
        }),
      })
    );
    expect(result.grossAmount).toBe(125.5);
    expect(result.merchantFee).toBe(3.94);
    expect(result.isDuplicate).toBe(false);
    expect(mocks.expenseCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 3.94 }) })
    );
  });

  it('rejects a PaymentIntent that has not succeeded', async () => {
    await expect(
      processStripePaymentIntent('evt_pi_2', {
        id: 'pi_processing',
        status: 'processing',
        amount: 12550,
        currency: 'usd',
        metadata: { companyId: 'comp-1', invoiceId: 'inv-1' },
      })
    ).rejects.toThrow(/not succeeded/);
    expect(mocks.invoiceFindFirst).not.toHaveBeenCalled();
  });

  it('settles a partial PaymentIntent and marks the invoice PARTIALLY_PAID', async () => {
    const result = await processStripePaymentIntent('evt_pi_3', {
      id: 'pi_short',
      status: 'succeeded',
      amount: 10000,
      amount_received: 10000,
      currency: 'usd',
      metadata: { companyId: 'comp-1', invoiceId: 'inv-1' },
    });
    expect(result.grossAmount).toBe(100);
    expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'PARTIALLY_PAID', amountPaid: 100 }),
      })
    );
  });

  describe('partial-payment settlement', () => {
    beforeEach(() => {
      mocks.invoiceFindFirst.mockResolvedValue({
        id: 'inv-partial',
        companyId: 'comp-1',
        invoiceNumber: 'INV-2026-0002',
        status: 'PARTIALLY_PAID',
        totalAmount: 100,
        amountPaid: 40,
      });
    });

    const baseSession = {
      id: 'cs_partial',
      payment_status: 'paid',
      currency: 'usd',
      payment_intent: 'pi_partial',
      metadata: { companyId: 'comp-1', invoiceId: 'inv-partial', paymentMethodType: 'card' as const },
    };

    it('settles the remaining balance and adds it to the existing amountPaid', async () => {
      const result = await processStripeCheckoutCompleted('evt_partial_ok', {
        ...baseSession,
        amount_total: 6000,
      });

      expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'PAID', amountPaid: 100 }),
        })
      );
      expect(result.grossAmount).toBe(60);
      expect(result.merchantFee).toBe(2.04);
      expect(result.netDeposit).toBe(57.96);
      expect(mocks.expenseCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ amount: 2.04 }) })
      );
    });

    it('settles a partial payment smaller than the remaining balance as PARTIALLY_PAID', async () => {
      const result = await processStripeCheckoutCompleted('evt_partial_short', {
        ...baseSession,
        amount_total: 5000,
      });
      expect(result.grossAmount).toBe(50);
      expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'PARTIALLY_PAID', amountPaid: 90 }),
        })
      );
    });

    it('rejects an overpayment larger than the remaining balance', async () => {
      await expect(
        processStripeCheckoutCompleted('evt_partial_over', {
          ...baseSession,
          amount_total: 7000,
        })
      ).rejects.toThrow(/exceeds remaining balance/);
      expect(mocks.transaction).not.toHaveBeenCalled();
    });
  });
});
