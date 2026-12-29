import { Employee, EmployeeBankHistory, AuditLogEntry } from '../../types';
import { parseStrictIsoDate, formatIsoDateParts } from '../../lib/dateUtils';

export interface ActiveBankAccount {
  bankName: string;
  accountType: 'CHECKING' | 'SAVINGS';
  routingNumber: string;
  accountNumber: string;
  bankAccountMasked: string;
}

/**
 * Safely masks a raw bank account number to show only the last 4 digits (•••• XXXX).
 */
export function maskAccountNumber(accountNumber: string): string {
  if (!accountNumber) return '•••• 0000';
  const clean = accountNumber.replace(/\D/g, '');
  if (clean.length < 4) return '•••• ' + clean.padStart(4, '0');
  return '•••• ' + clean.slice(-4);
}

/**
 * Resolves the employee's active direct deposit bank account for a specific payment date (YYYY-MM-DD).
 */
export function resolveActiveBankAccount(
  employee: Employee,
  bankHistory: EmployeeBankHistory[] = [],
  dateStr?: string
): ActiveBankAccount {
  const effectiveDateStr = dateStr ?? new Date().toISOString().split('T')[0];
  const targetParts = parseStrictIsoDate(effectiveDateStr);
  if (!targetParts) {
    throw new Error(`Invalid bank account effective date: expected valid YYYY-MM-DD.`);
  }
  const targetKey = formatIsoDateParts(targetParts);

  const activeRecord = (bankHistory || []).find((h) => {
    const startParts = parseStrictIsoDate(h.effectiveDate);
    if (!startParts) return false;
    const startKey = formatIsoDateParts(startParts);
    const endParts = h.endDate ? parseStrictIsoDate(h.endDate) : null;
    const endKey = endParts ? formatIsoDateParts(endParts) : '2099-12-31';
    return startKey <= targetKey && endKey >= targetKey;
  });

  if (activeRecord) {
    return {
      bankName: activeRecord.bankName,
      accountType: (activeRecord.accountType as 'CHECKING' | 'SAVINGS') || 'CHECKING',
      routingNumber: activeRecord.routingNumber,
      accountNumber: activeRecord.accountNumber,
      bankAccountMasked: activeRecord.bankAccountMasked || maskAccountNumber(activeRecord.accountNumber),
    };
  }

  // Fallback to employee profile bank attributes
  const rawAccount = employee.accountNumber || '';
  const masked = employee.bankAccountMasked || maskAccountNumber(rawAccount);

  return {
    bankName: employee.bankName || 'Direct Deposit Bank',
    accountType: employee.accountType || 'CHECKING',
    routingNumber: employee.routingNumber || '',
    accountNumber: rawAccount,
    bankAccountMasked: masked,
  };
}

/**
 * Creates an immutable AuditLogEntry for employee bank account updates with ZERO secret leakage.
 * Plain-text account numbers are strictly excluded from audit payloads.
 */
export function createBankUpdateAuditEntry(
  companyId: string,
  employeeId: string,
  actorId: string,
  previousMask: string,
  newMask: string,
  newBankName: string
): AuditLogEntry {
  return {
    id: `audit-bank-${Date.now()}`,
    companyId,
    entityType: 'EMPLOYEE_BANK_ACCOUNT',
    entityId: employeeId,
    action: 'UPDATE',
    actorId,
    previousState: {
      maskedAccount: previousMask || 'None',
    },
    newState: {
      bankName: newBankName,
      maskedAccount: newMask,
    },
    reason: 'Employee Direct Deposit Account Security Update',
    timestamp: new Date().toISOString(),
  };
}
