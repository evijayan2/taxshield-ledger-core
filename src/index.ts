export * from './types';
export * from './commercialTypes';
export * from './utils/validators';
export * from './server/services/payrollScheduleEngine';
export * from './server/services/timesheetLockService';
export * from './server/services/jurisdictionResolver';
export * from './server/services/coverageMatrixService';
export * from './server/services/newYearRolloverService';
export * from './server/services/depreciationService';
export * from './server/services/homeOfficeService';
export * from './server/services/taxSimulatorService';
export * from './server/services/ocrService';
export * from './server/services/ocrRules';
export * from './lib/isomorphicCrypto';
export * from './lib/tinFormatting';
export * from './lib/tinCrypto';
export * from './lib/atRestCrypto';
export * from './lib/csv';
export * from './lib/dateUtils';
export * from './lib/logger';
export * from './lib/audit';
export * from './lib/money';
export { prisma } from './lib/prisma';
export * from './server/services/invoicingService';
export * from './server/services/stripeWebhookService';
export * from './server/services/contractorComplianceService';
export * from './server/services/bankParserService';
export * from './server/services/reconciliationService';
export * from './server/services/auditReadinessService';
export * from './server/services/benefitDeductionEngine';
export * from './server/services/sutaExperienceService';
export * from './server/services/nachaRecordBuilders';
export * from './server/services/nachaGenerator';
export * from './server/services/payrollLiabilityService';
export * from './payrollLiabilityTypes';
export * from './providerAuditTypes';
export * from './server/services/providerPayrollParser';
export * from './server/services/providerAuditService';
export * from './server/services/form941And940Service';
export * from './server/services/efw2Generator';
export * from './server/services/taxUploadTemplateService';
export * from './server/rules-engine/taxRulesEngine';
export * from './utils/localTaxDistricts';
export * from './utils/paSchoolDistricts';
export * from './utils/supportedStates';
export * from './utils/taxEngine';
export * from '../prisma/fixtures/index';

export const TAXSHIELD_LEDGER_CORE_VERSION = '0.2.0';

export type RuntimeProfile = 'core' | 'oss' | 'saas';

export interface SharedCoreContract {
  readonly version: string;
  readonly runtimeProfile: RuntimeProfile;
  readonly domainLayer: 'shared-core';
}

export const sharedCoreContract: SharedCoreContract = {
  version: TAXSHIELD_LEDGER_CORE_VERSION,
  runtimeProfile: 'core',
  domainLayer: 'shared-core',
};


