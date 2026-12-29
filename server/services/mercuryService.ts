/**
 * Mercury Bank API Service
 * Handles Mercury Sandbox & Production REST API integration for tax and salary disbursements.
 */

import { createHash } from 'node:crypto';
import { maskBankAccount, maskRoutingNumber } from '../../src/lib/atRestCrypto';
import { assertPositiveFinite } from '../../src/lib/money';
import { logWarn, logError } from '../../src/lib/logger';

const MAX_MERCURY_TRANSFER_DOLLARS = 10_000_000;

export interface MercuryAccount {
  id: string;
  name: string;
  accountNumber?: string;
  routingNumber?: string;
  availableBalance: number;
}

export interface MercuryAddressInput {
  address1?: string;
  address2?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

export interface MercuryRecipientInput {
  name: string;
  routingNumber: string;
  accountNumber: string;
  accountType?: 'businessChecking' | 'businessSavings' | 'personalChecking' | 'personalSavings' | 'checking' | 'savings' | 'CHECKING' | 'SAVINGS' | string;
  address?: MercuryAddressInput;
  note?: string;
}

export interface MercuryRecipientResult {
  id: string;
  name: string;
}

export interface MercuryPaymentInput {
  accountId?: string;
  recipientId?: string;
  recipientRoutingNumber?: string;
  recipientAccountNumber?: string;
  recipientAccountType?: MercuryRecipientInput['accountType'];
  recipientName?: string;
  amount: number;
  idempotencyKey?: string;
  paymentMethod?: 'ach' | 'wire';
  paymentReference?: string;
  txpAddenda?: string;
}

export interface MercuryPaymentResult {
  success: boolean;
  transferId: string;
  status: string;
  amount: number;
  txpAddenda?: string;
  message?: string;
  createdAt: string;
}

interface RawMercuryAccount {
  id?: unknown;
  name?: unknown;
  nickname?: unknown;
  accountNumber?: unknown;
  routingNumber?: unknown;
  availableBalance?: unknown;
  balance?: unknown;
}

/**
 * Derives a deterministic SHA-256 idempotency key from domain identifiers.
 */
export function deriveMercuryIdempotencyKey(...parts: Array<string | number>): string {
  const joined = parts.map((p) => String(p).trim()).join(':');
  return `tl_${createHash('sha256').update(joined, 'utf8').digest('hex').slice(0, 40)}`;
}

/**
 * Returns base URL for Mercury API based on environment.
 */
export function getMercuryBaseUrl(env: 'SANDBOX' | 'PRODUCTION' = 'SANDBOX'): string {
  return env === 'PRODUCTION'
    ? 'https://api.mercury.com/api/v1'
    : 'https://backend-sandbox.mercury.com/api/v1';
}

/**
 * Checks whether an API key is a non-production demo / test token.
 */
function isDemoKey(apiKey: string): boolean {
  if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') {
    return false;
  }
  const clean = (apiKey || '').trim().toLowerCase();
  return ['test', 'demo', 'sandbox', 'mock', 'sbx_test'].includes(clean);
}

function requireValidIdempotencyKey(key: string | undefined): string {
  const trimmed = typeof key === 'string' ? key.trim() : '';
  if (trimmed.length < 8 || trimmed.length > 255) {
    throw new Error('A deterministic idempotencyKey (8-255 characters) is required for Mercury transfers.');
  }
  return trimmed;
}

async function parseErrorStatusLog(response: Response, contextLabel: string): Promise<void> {
  const rawBody = await response.text();
  try {
    const parsed = JSON.parse(rawBody) as { message?: unknown; errors?: { message?: unknown } };
    const code = typeof parsed?.message === 'string' ? parsed.message.slice(0, 120) : undefined;
    logWarn(contextLabel, { status: response.status, hasParsedBody: true, detailCode: code ? 'present' : 'absent' });
  } catch (parseErr) {
    logWarn(`${contextLabel} (non-JSON error body)`, {
      status: response.status,
      bodyLength: rawBody.length,
      parseError: parseErr instanceof Error ? parseErr.message : 'unknown',
    });
  }
}

/**
 * Fetches available accounts from Mercury API with account/routing numbers masked.
 */
export async function fetchMercuryAccounts(
  apiKey: string,
  env: 'SANDBOX' | 'PRODUCTION' = 'SANDBOX'
): Promise<MercuryAccount[]> {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Mercury API key is required.');
  }

  if (env === 'SANDBOX' && isDemoKey(cleanKey)) {
    return [
      {
        id: 'sbx_acc_checking_01',
        name: 'Mercury Sandbox Checking (Demo)',
        accountNumber: '••••9876',
        routingNumber: '•••••6789',
        availableBalance: 50000.00,
      },
      {
        id: 'sbx_acc_treasury_02',
        name: 'Mercury Sandbox Treasury (Demo)',
        accountNumber: '••••5432',
        routingNumber: '•••••6789',
        availableBalance: 125000.00,
      },
    ];
  }

  const baseUrl = getMercuryBaseUrl(env);
  const response = await fetch(`${baseUrl}/accounts`, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: {
      'Authorization': `Bearer ${cleanKey}`,
      'Content-Type': 'application/json',
    },
  });

  if (!response.ok) {
    await parseErrorStatusLog(response, 'Mercury accounts request failed');
    if (response.status === 401) {
      throw new Error('Mercury authentication failed (401). Verify the configured API token.');
    }
    throw new Error(`Mercury API request failed (${response.status}).`);
  }

  const data = (await response.json()) as { accounts?: RawMercuryAccount[] } | RawMercuryAccount[];
  const rawAccounts = Array.isArray(data) ? data : (Array.isArray(data?.accounts) ? data.accounts : []);

  return rawAccounts.map((acc, index) => {
    const id = typeof acc.id === 'string' && acc.id.trim().length > 0 ? acc.id.trim() : '';
    if (!id) {
      throw new Error(`Mercury API returned an account without a valid id (index ${index}).`);
    }
    const rawBalance = typeof acc.availableBalance === 'number'
      ? acc.availableBalance
      : (typeof acc.balance === 'number' ? acc.balance : 0);

    return {
      id,
      name: (typeof acc.name === 'string' && acc.name.trim()) || (typeof acc.nickname === 'string' && acc.nickname.trim()) || 'Mercury Account',
      accountNumber: typeof acc.accountNumber === 'string' ? maskBankAccount(acc.accountNumber) : undefined,
      routingNumber: typeof acc.routingNumber === 'string' ? maskRoutingNumber(acc.routingNumber) : undefined,
      availableBalance: Number.isFinite(rawBalance) ? rawBalance : 0,
    };
  });
}

/**
 * Creates or retrieves a counterparty recipient in Mercury API.
 */
export async function createMercuryRecipient(
  apiKey: string,
  env: 'SANDBOX' | 'PRODUCTION' = 'SANDBOX',
  recipient: MercuryRecipientInput
): Promise<MercuryRecipientResult> {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Mercury API key is required.');
  }
  const baseUrl = getMercuryBaseUrl(env);

  const rawType = (recipient.accountType || '').toLowerCase();
  let electronicAccountType = 'businessChecking';
  if (rawType.includes('personal') && rawType.includes('savings')) {
    electronicAccountType = 'personalSavings';
  } else if (rawType.includes('personal')) {
    electronicAccountType = 'personalChecking';
  } else if (rawType.includes('savings')) {
    electronicAccountType = 'businessSavings';
  }

  const recipientAddr = recipient.address || {};
  const address = {
    address1: recipientAddr.address1 || '100 State St',
    city: recipientAddr.city || 'Harrisburg',
    region: recipientAddr.region || 'PA',
    postalCode: recipientAddr.postalCode || '17101',
    country: recipientAddr.country || 'US',
  };

  const payload = {
    name: recipient.name,
    emails: ['tax-remittance@taxledger.local'],
    electronicRoutingInfo: {
      accountNumber: recipient.accountNumber,
      routingNumber: recipient.routingNumber,
      electronicAccountType,
      address,
    },
  };

  const response = await fetch(`${baseUrl}/recipients`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: {
      'Authorization': `Bearer ${cleanKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    await parseErrorStatusLog(response, 'Mercury recipient creation failed');
    throw new Error(`Mercury recipient creation failed (${response.status}).`);
  }

  const data = (await response.json()) as { id?: unknown; name?: unknown };
  const id = typeof data.id === 'string' && data.id.trim().length > 0 ? data.id.trim() : '';
  if (!id) {
    throw new Error('Mercury recipient creation response missing required id.');
  }
  return {
    id,
    name: typeof data.name === 'string' && data.name.trim() ? data.name : recipient.name,
  };
}

/**
 * Resolves a valid account ID for Mercury transfer.
 */
async function resolveAccountId(apiKey: string, env: 'SANDBOX' | 'PRODUCTION', accountId?: string): Promise<string> {
  if (accountId && accountId !== 'acc_default' && accountId !== 'sbx_acc_simulated') {
    return accountId;
  }
  const accounts = await fetchMercuryAccounts(apiKey, env);
  if (accounts.length === 0) {
    throw new Error('No Mercury checking accounts found for this API key.');
  }
  const checkingAcc = accounts.find((a) => {
    const nameLower = (a.name || '').toLowerCase();
    return nameLower.includes('checking') || !nameLower.includes('savings');
  });
  return checkingAcc ? checkingAcc.id : accounts[0].id;
}

/**
 * Executes a validated ACH/wire transfer via Mercury API.
 */
async function executeMercuryTransfer(
  cleanKey: string,
  env: 'SANDBOX' | 'PRODUCTION',
  payment: MercuryPaymentInput,
  defaultReference: string,
  successPrefix: string
): Promise<MercuryPaymentResult> {
  const validatedAmount = assertPositiveFinite(payment.amount, 'payment.amount', MAX_MERCURY_TRANSFER_DOLLARS);
  const idempotencyKey = requireValidIdempotencyKey(payment.idempotencyKey);
  const baseUrl = getMercuryBaseUrl(env);
  const targetAccountId = await resolveAccountId(cleanKey, env, payment.accountId);

  let recipientId = payment.recipientId;
  if (!recipientId) {
    if (!payment.recipientRoutingNumber || !payment.recipientAccountNumber) {
      throw new Error(
        'Mercury recipientId or explicit recipientRoutingNumber and recipientAccountNumber are required.'
      );
    }
    const recResult = await createMercuryRecipient(cleanKey, env, {
      name: payment.recipientName || defaultReference,
      routingNumber: payment.recipientRoutingNumber,
      accountNumber: payment.recipientAccountNumber,
      accountType: payment.recipientAccountType,
    });
    recipientId = recResult.id;
  }

  const transferPayload = {
    recipientId,
    amount: Math.round(validatedAmount * 100) / 100,
    paymentMethod: payment.paymentMethod || 'ach',
    paymentReference: payment.txpAddenda || payment.paymentReference || defaultReference,
    idempotencyKey,
  };

  const endpoints = [
    `${baseUrl}/account/${encodeURIComponent(targetAccountId)}/send-money`,
    `${baseUrl}/account/${encodeURIComponent(targetAccountId)}/transactions`,
  ];

  let response: Response | null = null;
  let lastNetworkError = false;

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
        headers: {
          'Authorization': `Bearer ${cleanKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(transferPayload),
      });

      if (res.status === 404) {
        logWarn('Mercury transfer endpoint returned 404; trying fallback endpoint', { status: 404 });
        continue;
      }

      response = res;
      break;
    } catch (err) {
      lastNetworkError = true;
      logError('Mercury transfer network error', err, { env });
    }
  }

  if (!response) {
    if (lastNetworkError) {
      throw new Error('Mercury ACH transfer failed due to a network error.');
    }
    throw new Error('Mercury ACH transfer failed (404): transfer endpoint unavailable.');
  }

  if (!response.ok) {
    await parseErrorStatusLog(response, 'Mercury ACH transfer failed');
    throw new Error(`Mercury ACH transfer failed (${response.status}).`);
  }

  const data = (await response.json()) as { id?: unknown; status?: unknown; amount?: unknown; createdAt?: unknown };
  const transferId = typeof data.id === 'string' && data.id.trim().length > 0 ? data.id.trim() : '';
  if (!transferId) {
    throw new Error('Mercury ACH transfer response missing required transfer id.');
  }
  const confirmedAmount = typeof data.amount === 'number' && Number.isFinite(data.amount)
    ? data.amount
    : transferPayload.amount;

  return {
    success: true,
    transferId,
    status: typeof data.status === 'string' && data.status.trim() ? data.status : 'SENT',
    amount: confirmedAmount,
    txpAddenda: payment.txpAddenda,
    message: `${successPrefix} Transfer ID: ${transferId}`,
    createdAt: typeof data.createdAt === 'string' && data.createdAt.trim() ? data.createdAt : new Date().toISOString(),
  };
}

/**
 * Disburses a tax payment via Mercury API.
 */
export async function disburseMercuryTaxPayment(
  apiKey: string,
  env: 'SANDBOX' | 'PRODUCTION' = 'SANDBOX',
  payment: MercuryPaymentInput
): Promise<MercuryPaymentResult> {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Mercury API key is required.');
  }
  assertPositiveFinite(payment.amount, 'payment.amount', MAX_MERCURY_TRANSFER_DOLLARS);
  const idempotencyKey = requireValidIdempotencyKey(payment.idempotencyKey);

  if (env === 'SANDBOX' && isDemoKey(cleanKey)) {
    const mockId = `tr_sbx_${idempotencyKey.slice(0, 16)}`;
    return {
      success: true,
      transferId: mockId,
      status: 'SENT_SANDBOX_DEMO',
      amount: Math.round(payment.amount * 100) / 100,
      txpAddenda: payment.txpAddenda,
      message: `Demo Mercury ACH tax payment simulated successfully (${mockId}).`,
      createdAt: new Date().toISOString(),
    };
  }

  return executeMercuryTransfer(
    cleanKey,
    env,
    { ...payment, idempotencyKey },
    'Tax Remittance',
    'Tax payment successfully transmitted to Mercury API.'
  );
}

/**
 * Disburses employee net salary via Mercury API (ACH transfer to employee personal checking/savings).
 */
export async function disburseMercurySalaryPayment(
  apiKey: string,
  env: 'SANDBOX' | 'PRODUCTION' = 'SANDBOX',
  payment: MercuryPaymentInput
): Promise<MercuryPaymentResult> {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Mercury API key is required.');
  }
  assertPositiveFinite(payment.amount, 'payment.amount', MAX_MERCURY_TRANSFER_DOLLARS);
  const idempotencyKey = requireValidIdempotencyKey(payment.idempotencyKey);

  if (env === 'SANDBOX' && isDemoKey(cleanKey)) {
    const mockId = `tr_sal_sbx_${idempotencyKey.slice(0, 16)}`;
    return {
      success: true,
      transferId: mockId,
      status: 'SENT_SANDBOX_DEMO',
      amount: Math.round(payment.amount * 100) / 100,
      message: `Demo Mercury ACH salary payment simulated successfully (${mockId}).`,
      createdAt: new Date().toISOString(),
    };
  }

  return executeMercuryTransfer(
    cleanKey,
    env,
    {
      ...payment,
      idempotencyKey,
      recipientAccountType: payment.recipientAccountType || 'personalChecking',
    },
    'Payroll Salary',
    'Salary payment successfully transmitted to Mercury API.'
  );
}
