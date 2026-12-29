import { randomHex, sha256Hex } from '../../lib/isomorphicCrypto';
import { prisma } from '../../lib/prisma';
import { recordAuditLog } from '../../lib/audit';
import { logInfo, logError } from '../../lib/logger';
import { encryptTIN, maskTIN, validateTIN, normalizeTIN } from '../../lib/tinCrypto';
import { escapeCsvCell } from '../../lib/csv';
import { assertPositiveFinite } from '../../lib/money';
import type {
  Contractor1099Status,
  FormW9Record,
  TaxClassification,
} from '../../commercialTypes';

import { resolveActiveRuleSync } from '../rules-engine/taxRulesEngine';

/**
 * Resolves the statutory 1099-NEC reporting threshold dynamically from the active tax rule.
 * Never hardcodes the statutory threshold, strictly adhering to project invariants.
 * @param effectiveDate Optional effective date for rule resolution.
 * @returns Statutory threshold amount in dollars (e.g. 600.00).
 */
export function resolve1099NecThreshold(effectiveDate: Date = new Date()): number {
  const rule = resolveActiveRuleSync('US-FED', 'FED_1099_NEC_THRESHOLD', effectiveDate);
  const threshold = rule.payload.threshold ?? rule.payload.rate;
  if (threshold === undefined || threshold === null) {
    throw new Error('TaxRule FED_1099_NEC_THRESHOLD does not have a threshold or rate defined.');
  }
  return threshold;
}

export interface CertifyW9Input {
  companyId: string;
  employeeId: string;
  businessName?: string;
  taxClassification: TaxClassification | string;
  tinType: 'SSN' | 'EIN';
  tin: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
  certifiedSignature: string;
  ipAddress?: string;
}

export interface IrisPayeeExport {
  tinType: '1' | '2'; // 1=EIN, 2=SSN
  tinPlain: string;
  legalName: string;
  businessName?: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
  compensationAmount: number;
}

/**
 * Determines if a tax classification is exempt from standard Form 1099-NEC filing.
 * @param classification Tax classification enum string.
 * @returns True if entity is a C-Corp or S-Corp (exempt from nonemployee compensation reporting).
 */
export function isCorporateExempt(classification?: string | null): boolean {
  if (!classification) return false;
  const c = classification.toUpperCase();
  return c === 'C_CORPORATION' || c === 'S_CORPORATION' || c === 'LLC_C_CORP' || c === 'LLC_S_CORP';
}

/**
 * Evaluates contractor compliance and 1099-NEC threshold status.
 * @param ytdAmount Total nonemployee compensation paid to date in tax year.
 * @param threshold Statutory threshold resolved from TaxRulesEngine.
 * @param hasW9 Whether a certified FormW9Record exists.
 * @param classification Contractor's federal tax classification.
 * @returns Evaluated status enum.
 */
export function evaluateContractor1099Status(
  ytdAmount: number,
  threshold: number,
  hasW9: boolean,
  classification?: string | null
): Contractor1099Status {
  if (isCorporateExempt(classification)) {
    return 'EXEMPT_ENTITY';
  }
  if (!hasW9) {
    return 'MISSING_W9';
  }
  if (ytdAmount >= threshold) {
    return 'THRESHOLD_MET';
  }
  return 'BELOW_THRESHOLD';
}

/**
 * Generates a high-entropy single-use token and SHA-256 hash for W-9 invite links.
 * @returns Raw token to send in URL and hash to persist.
 */
export function generateW9TokenPair(): { rawToken: string; tokenHash: string } {
  const rawToken = randomHex(32);
  const tokenHash = sha256Hex(rawToken);
  return { rawToken, tokenHash };
}

const ALLOWED_TAX_CLASSIFICATIONS = new Set<string>([
  'INDIVIDUAL_SOLE_PROPRIETOR',
  'C_CORPORATION',
  'S_CORPORATION',
  'PARTNERSHIP',
  'LLC_DISREGARDED',
  'LLC_C_CORP',
  'LLC_S_CORP',
  'LLC_PARTNERSHIP',
  'OTHER',
]);

const US_STATE_CODE_RE = /^[A-Z]{2}$/;
const US_ZIP_CODE_RE = /^\d{5}(-\d{4})?$/;

export class W9ValidationError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'W9ValidationError';
    this.statusCode = statusCode;
  }
}

/**
 * Verifies an employee/contractor belongs to the target company. Throws 403/404-style error if not.
 */
export async function verifyContractorCompanyOwnership(companyId: string, employeeId: string): Promise<void> {
  if (!companyId || !employeeId) {
    throw new W9ValidationError('Both companyId and employeeId are required.', 400);
  }
  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId },
    select: { id: true, companyId: true },
  });
  if (!employee) {
    throw new W9ValidationError('Contractor does not belong to the specified company.', 403);
  }
}

function validateW9Input(input: CertifyW9Input): {
  cleanTin: string;
  taxClassification: string;
  state: string;
  zipCode: string;
  address: string;
  city: string;
  businessName: string | null;
  certifiedSignature: string;
} {
  if (input.tinType !== 'SSN' && input.tinType !== 'EIN') {
    throw new W9ValidationError('Invalid TIN type: expected SSN or EIN.');
  }
  const cleanTin = normalizeTIN(input.tin || '');
  if (!validateTIN(cleanTin, input.tinType)) {
    throw new W9ValidationError(`Invalid ${input.tinType} format.`);
  }
  const taxClassification = String(input.taxClassification || '').trim().toUpperCase();
  if (!ALLOWED_TAX_CLASSIFICATIONS.has(taxClassification)) {
    throw new W9ValidationError('Invalid tax classification.');
  }
  const state = String(input.state || '').trim().toUpperCase();
  if (!US_STATE_CODE_RE.test(state)) {
    throw new W9ValidationError('Invalid 2-letter state code.');
  }
  const zipCode = String(input.zipCode || '').trim();
  if (!US_ZIP_CODE_RE.test(zipCode)) {
    throw new W9ValidationError('Invalid ZIP code format.');
  }
  const address = String(input.address || '').trim();
  const city = String(input.city || '').trim();
  const certifiedSignature = String(input.certifiedSignature || '').trim();
  const businessName = input.businessName ? String(input.businessName).trim() : null;

  if (!address || address.length > 200) throw new W9ValidationError('Valid street address is required.');
  if (!city || city.length > 100) throw new W9ValidationError('Valid city is required.');
  if (!certifiedSignature || certifiedSignature.length > 150) {
    throw new W9ValidationError('Certified signature is required.');
  }
  if (businessName && businessName.length > 200) {
    throw new W9ValidationError('Business name exceeds maximum length.');
  }

  return { cleanTin, taxClassification, state, zipCode, address, city, businessName, certifiedSignature };
}

/**
 * Certifies and stores a Form W-9 submission with tenant ownership verification,
 * strict server-side validation, encrypted TIN, and audit record.
 * Never returns tinEncrypted or ipAddress.
 * @param input Submitted W-9 form fields.
 * @returns Saved FormW9Record DTO without sensitive ciphertext or IP address.
 */
export async function certifyFormW9(input: CertifyW9Input): Promise<FormW9Record> {
  const validated = validateW9Input(input);
  await verifyContractorCompanyOwnership(input.companyId, input.employeeId);

  const existing = await prisma.formW9Record.findUnique({
    where: { employeeId: input.employeeId },
    select: { companyId: true },
  });
  if (existing && existing.companyId !== input.companyId) {
    throw new W9ValidationError('W-9 record belongs to another company.', 403);
  }

  const tinEncrypted = encryptTIN(validated.cleanTin);
  const tinMasked = maskTIN(validated.cleanTin, input.tinType);
  const isEligible = !isCorporateExempt(validated.taxClassification);

  try {
    const record = await prisma.formW9Record.upsert({
      where: { employeeId: input.employeeId },
      create: {
        companyId: input.companyId,
        employeeId: input.employeeId,
        businessName: validated.businessName,
        taxClassification: validated.taxClassification,
        tinType: input.tinType,
        tinMasked,
        tinEncrypted,
        address: validated.address,
        city: validated.city,
        state: validated.state,
        zipCode: validated.zipCode,
        certifiedSignature: validated.certifiedSignature,
        certifiedAt: new Date(),
        ipAddress: input.ipAddress || null,
        is1099Eligible: isEligible,
      },
      update: {
        businessName: validated.businessName,
        taxClassification: validated.taxClassification,
        tinType: input.tinType,
        tinMasked,
        tinEncrypted,
        address: validated.address,
        city: validated.city,
        state: validated.state,
        zipCode: validated.zipCode,
        certifiedSignature: validated.certifiedSignature,
        certifiedAt: new Date(),
        ipAddress: input.ipAddress || null,
        is1099Eligible: isEligible,
      },
    });

    await recordAuditLog({
      companyId: input.companyId,
      entityType: 'FORM_W9',
      entityId: record.id,
      action: 'UPDATE',
      actorId: input.employeeId,
      newState: { tinMasked, taxClassification: validated.taxClassification, isEligible },
      reason: 'Contractor submitted and certified Form W-9 signature',
    });

    logInfo('Form W-9 certified successfully', { employeeId: input.employeeId, isEligible });
    return mapW9Record(record);
  } catch (error) {
    logError('Failed to certify Form W-9', error, { employeeId: input.employeeId });
    throw error;
  }
}

/**
 * Builds an IRS Publication 1220 compliant CSV manifest for IRIS/FIRE electronic 1099-NEC transmission.
 * Formula-neutralizes and RFC-4180 escapes all text cells including state.
 * @param payerEin Company EIN without hyphens.
 * @param payerName Company legal name.
 * @param taxYear 4-digit tax year string.
 * @param payees Array of payees meeting filing threshold.
 * @returns Formatted CSV manifest string.
 */
export function generateIrisCsvManifest(
  payerEin: string,
  payerName: string,
  taxYear: string,
  payees: IrisPayeeExport[]
): string {
  const cleanPayerEin = payerEin.replace(/[^0-9]/g, '');
  const cleanTaxYear = String(taxYear).replace(/[^0-9]/g, '');
  const headers = [
    'RecordType',
    'PayerTIN',
    'PayerName',
    'TaxYear',
    'PayeeTINType',
    'PayeeTIN',
    'PayeeName',
    'PayeeBusinessName',
    'PayeeAddress',
    'PayeeCity',
    'PayeeState',
    'PayeeZip',
    'Box1NonemployeeComp',
  ];

  let totalCompCents = 0;
  const rows = payees.map((p) => {
    const compAmount = assertPositiveFinite(p.compensationAmount, 'compensationAmount');
    const compCents = Math.round(compAmount * 100);
    totalCompCents += compCents;
    const stateClean = String(p.state || '').trim().toUpperCase();
    return [
      'B',
      cleanPayerEin,
      escapeCsvCell(payerName),
      cleanTaxYear,
      p.tinType === '1' ? '1' : '2',
      p.tinPlain.replace(/[^0-9]/g, ''),
      escapeCsvCell(p.legalName),
      p.businessName ? escapeCsvCell(p.businessName) : '""',
      escapeCsvCell(p.address),
      escapeCsvCell(p.city),
      escapeCsvCell(stateClean),
      p.zipCode.replace(/[^0-9]/g, ''),
      (compCents / 100).toFixed(2),
    ];
  });

  const footerRow = [
    'C',
    cleanPayerEin,
    escapeCsvCell(payerName),
    cleanTaxYear,
    payees.length.toString(),
    (totalCompCents / 100).toFixed(2),
  ];

  return [headers.join(','), ...rows.map((r) => r.join(',')), footerRow.join(',')].join('\n');
}

/**
 * Maps raw database FormW9Record to domain FormW9Record DTO, dropping tinEncrypted and ipAddress.
 * @param raw Prisma database entity.
 * @returns Clean DTO interface safe for API responses.
 */
function mapW9Record(raw: Record<string, unknown>): FormW9Record {
  const certifiedAt = raw.certifiedAt instanceof Date ? raw.certifiedAt.toISOString() : String(raw.certifiedAt ?? '');
  const createdAt = raw.createdAt instanceof Date ? raw.createdAt.toISOString() : undefined;
  const updatedAt = raw.updatedAt instanceof Date ? raw.updatedAt.toISOString() : undefined;
  return {
    id: String(raw.id),
    companyId: String(raw.companyId),
    employeeId: String(raw.employeeId),
    businessName: (raw.businessName as string | null) ?? null,
    taxClassification: String(raw.taxClassification),
    tinType: String(raw.tinType),
    tinMasked: String(raw.tinMasked),
    exemptPayeeCode: (raw.exemptPayeeCode as string | null) ?? null,
    fatcaCode: (raw.fatcaCode as string | null) ?? null,
    address: String(raw.address),
    city: String(raw.city),
    state: String(raw.state),
    zipCode: String(raw.zipCode),
    certifiedSignature: String(raw.certifiedSignature),
    certifiedAt,
    is1099Eligible: Boolean(raw.is1099Eligible),
    createdAt,
    updatedAt,
  };
}
