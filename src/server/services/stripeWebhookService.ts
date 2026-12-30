import crypto from 'crypto';
import { prisma } from '../../lib/prisma';
import { recordAuditLog } from '../../lib/audit';
import { logInfo, logError } from '../../lib/logger';
import { toCents, fromCents } from '../../lib/money';
import { isValidStatusTransition, type InvoiceStatus } from './invoicingService';

export interface StripeWebhookSessionPayload {
  id: string;
  payment_status: string;
  amount_total: number; // in cents
  currency: string;
  payment_intent?: string;
  metadata?: {
    companyId?: string;
    invoiceId?: string;
    taxYearId?: string;
    paymentMethodType?: 'card' | 'ach';
  };
}

export interface StripeWebhookPaymentIntentPayload {
  id: string;
  status?: string;
  amount: number; // in cents
  amount_received?: number; // in cents
  currency: string;
  metadata?: {
    companyId?: string;
    invoiceId?: string;
    taxYearId?: string;
    paymentMethodType?: 'card' | 'ach';
  };
}

export interface SplitSettlementResult {
  invoiceId: string;
  invoiceNumber: string;
  grossAmount: number;
  merchantFee: number;
  netDeposit: number;
  isDuplicate: boolean;
}

/**
 * Calculates estimated Stripe processing fee based on payment rail using integer-cent math.
 * @param amountInDollars Total transaction dollar amount.
 * @param rail Payment rail: 'card' (2.9% + $0.30) or 'ach' (0.8% capped at $5.00).
 * @returns Processing fee in dollars, rounded to 2 decimals.
 */
export function calculateStripeFee(amountInDollars: number, rail: 'card' | 'ach' = 'card'): number {
  if (!Number.isFinite(amountInDollars) || amountInDollars <= 0) return 0;
  const amountCents = toCents(amountInDollars, 'amountInDollars');
  if (rail === 'ach') {
    const feeCents = Math.min(Math.round(amountCents * 0.008), 500);
    return fromCents(feeCents);
  }
  // Standard card: 2.9% + $0.30
  const feeCents = Math.round(amountCents * 0.029) + 30;
  return fromCents(feeCents);
}

/**
 * Verifies the Stripe webhook signature header using HMAC-SHA256.
 * @param payload Raw request body string.
 * @param signatureHeader Stripe-Signature header value (t=timestamp,v1=signature).
 * @param webhookSecret Stripe webhook endpoint secret.
 * @param toleranceSeconds Max allowed age in seconds (default 300s).
 * @returns True if signature is cryptographically valid.
 */
export function verifyStripeSignature(
  payload: string,
  signatureHeader: string,
  webhookSecret: string,
  toleranceSeconds: number = 300
): boolean {
  if (!payload || !signatureHeader || !webhookSecret) return false;

  const elements = signatureHeader.split(',');
  let timestamp = '';
  const signatures: string[] = [];

  for (const element of elements) {
    const eqIdx = element.indexOf('=');
    if (eqIdx === -1) continue;
    const key = element.slice(0, eqIdx).trim();
    const val = element.slice(eqIdx + 1).trim();
    if (key === 't') timestamp = val;
    if (key === 'v1' && val) signatures.push(val);
  }

  if (!timestamp || signatures.length === 0) return false;

  const currentTime = Math.floor(Date.now() / 1000);
  const eventTime = parseInt(timestamp, 10);
  if (isNaN(eventTime) || Math.abs(currentTime - eventTime) > toleranceSeconds) {
    return false; // Stale or future timestamp
  }

  const signedPayload = `${timestamp}.${payload}`;
  const hmac = crypto.createHmac('sha256', webhookSecret).update(signedPayload, 'utf8').digest('hex');
  const hmacBuf = Buffer.from(hmac, 'utf8');
  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, 'utf8');
    return hmacBuf.length === sigBuf.length && crypto.timingSafeEqual(hmacBuf, sigBuf);
  });
}

/**
 * Atomically processes a completed Stripe checkout session and posts split ledger entries.
 * Enforces payment_status === 'paid', currency === 'usd', integer-cent match against
 * the remaining invoice balance, legal invoice status transition, and atomic replay guard.
 * @param eventId Unique Stripe event ID for idempotency deduplication.
 * @param session Parsed session payload.
 * @returns Settlement breakdown.
 */
export async function processStripeCheckoutCompleted(
  eventId: string,
  session: StripeWebhookSessionPayload
): Promise<SplitSettlementResult> {
  const invoiceId = session.metadata?.invoiceId;
  const companyId = session.metadata?.companyId;

  if (!invoiceId || !companyId) {
    throw new Error('Stripe session metadata missing required invoiceId or companyId');
  }
  if (session.payment_status !== 'paid') {
    throw new Error(`Stripe session ${session.id} is not paid.`);
  }
  if (typeof session.currency !== 'string' || session.currency.toLowerCase() !== 'usd') {
    throw new Error(`Stripe session ${session.id} uses unsupported currency.`);
  }
  if (typeof session.amount_total !== 'number' || !Number.isSafeInteger(session.amount_total) || session.amount_total <= 0) {
    throw new Error(`Stripe session ${session.id} has invalid amount_total.`);
  }

  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, companyId },
  });

  if (!invoice) {
    throw new Error(`Invoice ${invoiceId} for company ${companyId} not found`);
  }

  const currentStatus = invoice.status as InvoiceStatus;
  if (currentStatus === 'PAID') {
    logInfo('Invoice already settled; skipping duplicate event', { invoiceId, eventId });
    return {
      invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      grossAmount: invoice.totalAmount,
      merchantFee: 0,
      netDeposit: invoice.totalAmount,
      isDuplicate: true,
    };
  }

  if (!isValidStatusTransition(currentStatus, 'PAID')) {
    throw new Error(`Cannot settle invoice ${invoiceId}: invalid transition from ${currentStatus} to PAID.`);
  }

  const totalCents = toCents(invoice.totalAmount, 'invoice.totalAmount');
  const alreadyPaidCents = invoice.amountPaid ? toCents(invoice.amountPaid, 'invoice.amountPaid') : 0;
  const remainingCents = Math.max(totalCents - alreadyPaidCents, 0);
  if (session.amount_total <= 0) {
    throw new Error(`Stripe session amount mismatch for invoice ${invoiceId}.`);
  }
  if (session.amount_total > remainingCents) {
    throw new Error(`Stripe session amount exceeds remaining balance for invoice ${invoiceId}.`);
  }

  const grossAmount = fromCents(session.amount_total);
  const totalPaidAmount = fromCents(alreadyPaidCents + session.amount_total);
  const rail = session.metadata?.paymentMethodType === 'ach' ? 'ach' : 'card';
  const merchantFee = calculateStripeFee(grossAmount, rail);
  const netDeposit = fromCents(session.amount_total - toCents(merchantFee, 'merchantFee'));

  const isPartialPayment = session.amount_total < remainingCents;
  const finalStatus: InvoiceStatus = isPartialPayment ? 'PARTIALLY_PAID' : 'PAID';

  if (!isValidStatusTransition(currentStatus, finalStatus)) {
    throw new Error(`Cannot settle invoice ${invoiceId}: invalid transition from ${currentStatus} to ${finalStatus}.`);
  }

  try {
    const settled = await prisma.$transaction(async (tx) => {
      // 1. Atomic conditional claim prevents concurrent replay/double-processing
      const claim = await tx.invoice.updateMany({
        where: {
          id: invoiceId,
          companyId,
          status: { in: ['SENT', 'VIEWED', 'OVERDUE', 'PARTIALLY_PAID'] },
        },
        data: {
          status: finalStatus,
          amountPaid: totalPaidAmount,
          stripePaymentId: session.payment_intent || session.id,
        },
      });

      if (claim.count !== 1) {
        // Duplicate - invoice already settled; still record audit inside transaction
        await recordAuditLog({
          companyId,
          entityType: 'INVOICE',
          entityId: invoiceId,
          action: 'UPDATE',
          actorId: 'STRIPE_WEBHOOK',
          newState: { status: finalStatus, grossAmount, amountPaid: totalPaidAmount, merchantFee, netDeposit, eventId },
          reason: `Settled via Stripe ${rail.toUpperCase()}; fee recorded under Schedule C Line 10 (duplicate settlement ignored)`,
        });
        return false;
      }

      // 2. Post merchant processing fee as Schedule C Line 10 operating expense
      await tx.generalExpense.create({
        data: {
          companyId,
          expenseDate: new Date().toISOString().split('T')[0],
          payee: 'Stripe, Inc.',
          category: 'COMMISSIONS_AND_FEES',
          scheduleCLine: 'Line 10',
          amount: merchantFee,
          description: `Merchant processing fee for invoice ${invoice.invoiceNumber}`,
          isTaxDeductible: true,
          notes: `Auto-recorded by Stripe webhook event ${eventId}`,
        },
      });

      // 3. Immutable audit trail - now inside transaction
      await recordAuditLog({
        companyId,
        entityType: 'INVOICE',
        entityId: invoiceId,
        action: 'UPDATE',
        actorId: 'STRIPE_WEBHOOK',
        newState: { status: finalStatus, grossAmount, amountPaid: totalPaidAmount, merchantFee, netDeposit, eventId },
        reason: `Settled via Stripe ${rail.toUpperCase()}; fee recorded under Schedule C Line 10`,
      });

      return true;
    });

    if (!settled) {
      logInfo('Invoice already claimed by concurrent webhook; skipping duplicate fee entry', { invoiceId, eventId });
      return {
        invoiceId,
        invoiceNumber: invoice.invoiceNumber,
        grossAmount: invoice.totalAmount,
        merchantFee: 0,
        netDeposit: invoice.totalAmount,
        isDuplicate: true,
      };
    }

    logInfo('Stripe webhook settlement completed', { invoiceId, grossAmount, merchantFee, netDeposit });
    return {
      invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      grossAmount,
      merchantFee,
      netDeposit,
      isDuplicate: false,
    };
  } catch (error) {
    logError('Failed processing Stripe webhook settlement', error, { invoiceId, eventId });
    throw error;
  }
}

/**
 * Settles an invoice from a Stripe `payment_intent.succeeded` event.
 * Maps PaymentIntent fields (`amount_received`/`amount`, `currency`, `metadata`)
 * to the checkout settlement path so both Stripe event shapes work.
 * @param eventId Unique Stripe event ID for idempotency deduplication.
 * @param paymentIntent Parsed PaymentIntent payload.
 * @returns Settlement breakdown.
 */
export async function processStripePaymentIntent(
  eventId: string,
  paymentIntent: StripeWebhookPaymentIntentPayload
): Promise<SplitSettlementResult> {
  if (!paymentIntent || typeof paymentIntent !== 'object') {
    throw new Error('Stripe PaymentIntent payload is missing.');
  }
  if (paymentIntent.status !== 'succeeded') {
    throw new Error(`Stripe PaymentIntent ${paymentIntent.id} is not succeeded.`);
  }
  const settledCents =
    typeof paymentIntent.amount_received === 'number' ? paymentIntent.amount_received : paymentIntent.amount;
  const session: StripeWebhookSessionPayload = {
    id: paymentIntent.id,
    payment_status: 'paid',
    amount_total: settledCents,
    currency: paymentIntent.currency,
    payment_intent: paymentIntent.id,
    metadata: paymentIntent.metadata,
  };
  return processStripeCheckoutCompleted(eventId, session);
}
