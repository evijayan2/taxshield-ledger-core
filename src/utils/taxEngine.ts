import { Employee, MileageLog, ComplianceTask, EmployeeResidenceHistory, EmployeeWorkLocationHistory, PayStubTaxLine, EmployeeBenefitElection, CompanyTaxSetting, SutaRateResolution, CompanyEntityType } from '../types';
import { resolveActiveRuleSync, computeFederalWithholdingFromRule } from '../server/rules-engine/taxRulesEngine';
import { logWarn } from '../lib/logger';
import { findDistrictByPsdCode } from './paSchoolDistricts';
import { resolvePayPeriodResidences } from '../server/services/residenceHistoryService';
import { resolveEmployeeJurisdictions } from '../server/services/jurisdictionResolver';
import { calculateBenefitDeductions, clampBenefitDeductions } from '../server/services/benefitDeductionEngine';
import { resolveSutaRate } from '../server/services/sutaExperienceService';

/**
 * Get current system calendar year.
 */
export function getCurrentCalendarYear(): number {
  return new Date().getFullYear();
}

/**
 * Returns true if a given tax year is strictly in the future (greater than current calendar year).
 */
export function isFutureYear(year?: number): boolean {
  const currentYear = getCurrentCalendarYear();
  const targetYear = year || currentYear;
  return targetYear > currentYear;
}

/**
 * Returns true if a date string falls in a future tax year (greater than current calendar year).
 */
export function isFutureDateString(dateStr?: string): boolean {
  if (!dateStr) return false;
  const year = getRecordYear(dateStr);
  return year > getCurrentCalendarYear();
}

/**
 * Helper error message for future year restriction.
 */
export function getFutureYearLockMessage(year: number, actionName: string = 'adding entries or filing returns'): string {
  const currentYear = getCurrentCalendarYear();
  return `Action locked: Tax year ${year} is in the future (current system year is ${currentYear}). ${actionName} is strictly prohibited until tax year ${year} begins.`;
}

/**
 * Safely parse calendar year from an ISO date string, period label, or formatted string.
 */
export function getRecordYear(dateStr?: string): number {
  if (!dateStr) return getCurrentCalendarYear();
  const match = dateStr.match(/\b(20\d\d)\b/);
  if (match) return parseInt(match[1], 10);
  const parsedDate = new Date(dateStr);
  if (!isNaN(parsedDate.getTime())) return parsedDate.getFullYear();
  return getCurrentCalendarYear();
}

/**
 * Determine tax year for a ComplianceTask entity.
 */
export function getTaskTaxYear(task: ComplianceTask): number {
  if (task.taxYear && typeof task.taxYear === 'number') {
    return task.taxYear;
  }
  if (task.taxPeriodLabel) {
    const labelMatch = task.taxPeriodLabel.match(/\b(20\d\d)\b/);
    if (labelMatch) return parseInt(labelMatch[1], 10);
  }
  if (task.dueDate) {
    const dueMatch = task.dueDate.match(/^20\d\d/);
    if (dueMatch) return parseInt(dueMatch[0], 10);
  }
  return getCurrentCalendarYear();
}


/**
 * Generate default compliance tasks baseline for a given tax year.
 */
export function createDefaultComplianceTasks(year: number): ComplianceTask[] {
  return [
    {
      id: `comp_pa_sit_${year}`,
      taxYear: year,
      jurisdiction: 'PA_MYPATH_SIT',
      formIdentifier: 'REV_1667',
      title: 'PA myPATH Form REV-1667 (State Withholding Return)',
      taxPeriodLabel: `${year} Monthly / Quarterly`,
      dueDate: `${year}-09-15`,
      status: 'READY_TO_FILE',
      amountDue: 0.00,
      boxValues: {
        'box1_gross': { label: 'Total PA Gross Compensation', value: '$0.00', helper: 'Total wages paid to PA residents and for PA work' },
        'box2_tax_withheld': { label: 'PA Income Tax Withheld', value: '$0.00', helper: 'Exact PA statutory withholding resolved from active TaxRuleVersion' },
        'box3_remittance': { label: 'Total Remittance Amount', value: '$0.00', helper: 'Paid via myPATH electronic bank debit / credit' }
      }
    },
    {
      id: `comp_fed_941_${year}`,
      taxYear: year,
      jurisdiction: 'FEDERAL_IRS',
      formIdentifier: 'FORM_941',
      title: 'IRS Form 941 (Employer Quarterly Federal Tax Return)',
      taxPeriodLabel: `${year} Q3 (Jul - Sep)`,
      dueDate: `${year}-10-31`,
      status: 'READY_TO_FILE',
      amountDue: 0.00,
      boxValues: {
        'box1_employees': { label: '1. Number of employees paid in period', value: '0' },
        'box2_wages': { label: '2. Wages, tips, and other compensation', value: '$0.00' },
        'box3_fed_tax': { label: '3. Federal income tax withheld from wages', value: '$0.00' },
        'box5a_ss_wages': { label: '5a. Taxable social security wages', value: '$0.00', helper: 'Both employee and employer statutory Social Security rates' },
        'box5c_med_wages': { label: '5c. Taxable Medicare wages', value: '$0.00', helper: 'Both employee and employer statutory Medicare rates' },
        'box10_total_taxes': { label: '10. Total taxes after adjustments', value: '$0.00' }
      }
    },
    {
      id: `comp_pa_uc_${year}`,
      taxYear: year,
      jurisdiction: 'PA_MYPATH_UC',
      formIdentifier: 'PA_UC_2',
      title: 'PA Unemployment Compensation Return (Form UC-2 / UC-2A)',
      taxPeriodLabel: `${year} Q3 (Jul - Sep)`,
      dueDate: `${year}-10-31`,
      status: 'PENDING',
      amountDue: 0.00,
      boxValues: {
        'total_wages': { label: 'Gross PA UC Covered Wages', value: '$0.00' },
        'employer_contribution': { label: 'Employer UC Contribution', value: '$0.00' },
        'employee_withholding': { label: 'Employee UC Tax Withholding', value: '$0.00' }
      }
    },
    {
      id: `comp_w2_w3_${year}`,
      taxYear: year,
      jurisdiction: 'SSA_W2',
      formIdentifier: 'W2_W3',
      title: 'Year-End Forms W-2 / W-3 Portal Package (SSA BSO & myPATH)',
      taxPeriodLabel: `${year} Annual Filing`,
      dueDate: `${year + 1}-01-31`,
      status: 'PENDING',
      amountDue: 0.00,
      boxValues: {
        'box1_wages': { label: 'Box 1: Wages, tips, other compensation', value: '$0.00' },
        'box2_fed_withheld': { label: 'Box 2: Federal income tax withheld', value: '$0.00' },
        'box3_ss_wages': { label: 'Box 3: Social security wages', value: '$0.00' },
        'box4_ss_tax': { label: 'Box 4: Social security tax withheld', value: '$0.00' },
        'box5_med_wages': { label: 'Box 5: Medicare wages and tips', value: '$0.00' },
        'box6_med_tax': { label: 'Box 6: Medicare tax withheld', value: '$0.00' },
        'box16_pa_wages': { label: 'Box 16: State wages (PA)', value: '$0.00' },
        'box17_pa_tax': { label: 'Box 17: State income tax (PA)', value: '$0.00' },
        'box18_local_wages': { label: 'Box 18: Local wages, tips, etc.', value: '$0.00' },
        'box19_local_tax': { label: 'Box 19: Local income tax (EIT)', value: '$0.00' }
      }
    },
    {
      id: `comp_local_eit_${year}`,
      taxYear: year,
      jurisdiction: 'LOCAL_EIT',
      formIdentifier: 'PA_LOCAL_EIT',
      title: 'PA Local EIT & LST Quarterly Return (Act 32 PSD)',
      taxPeriodLabel: `${year} Q3 (Jul - Sep)`,
      dueDate: `${year}-10-31`,
      status: 'READY_TO_FILE',
      amountDue: 0.00,
      boxValues: {
        'local_wages': { label: 'Gross Local Taxable Compensation', value: '$0.00' },
        'local_eit_tax': { label: 'Local Earned Income Tax (EIT) Withheld', value: '$0.00' },
        'local_lst_tax': { label: 'Local Services Tax (LST) Withheld', value: '$0.00' },
        'total_local_remittance': { label: 'Total Remittance to Local Collector', value: '$0.00' }
      }
    }
  ];
}

/**
 * Dynamic Tax Rate Getter (resolves from Tax Rules Engine)
 */
export const getActiveRates = (effectiveDate?: Date) => {
  const defDate = effectiveDate ?? new Date();
  const now = defDate;
  const paSit = resolveActiveRuleSync('PA-STATE', 'PA_SIT_RATE', now);
  const ficaSs = resolveActiveRuleSync('US-FED', 'FED_FICA_SS', now);
  const ficaMed = resolveActiveRuleSync('US-FED', 'FED_FICA_MEDICARE', now);
  const paUc = resolveActiveRuleSync('PA-STATE', 'PA_UC_EMPLOYER', now);
  const futa = resolveActiveRuleSync('US-FED', 'FED_FUTA', now);

  if (
    paSit.payload.rate === undefined ||
    ficaSs.payload.rate === undefined ||
    ficaMed.payload.rate === undefined ||
    paUc.payload.rate === undefined ||
    futa.payload.rate === undefined
  ) {
    throw new Error('Required tax rate missing from Tax Rules Engine payload');
  }

  return {
    paSitRate: paSit.payload.rate,
    socialSecurityRate: ficaSs.payload.rate,
    socialSecurityWageCap: typeof ficaSs.payload.wageCap === 'number' ? ficaSs.payload.wageCap : undefined,
    medicareRate: ficaMed.payload.rate,
    paEmployerUcRate: paUc.payload.rate,
    futaRate: futa.payload.rate,
    futaWageCap: typeof futa.payload.wageCap === 'number' ? futa.payload.wageCap : undefined,
  };
};

/**
 * Applies an annual statutory wage cap given prior year-to-date cumulative wages.
 */
function applyAnnualWageCap(currentWages: number, priorCumulativeWages: number = 0, wageCap?: number): number {
  if (currentWages <= 0) return 0;
  if (wageCap === undefined || wageCap === null || wageCap <= 0) return currentWages;
  const remainingCap = Math.max(0, wageCap - Math.max(0, priorCumulativeWages));
  return Math.min(currentWages, remainingCap);
}

function resolveLocalEitRate(localityCode?: string, effectiveDate?: Date): number {
  if (!localityCode) return 0;
  const defDate = effectiveDate ?? new Date();
  if (localityCode === 'DE-LOCAL-WILMINGTON' || localityCode.includes('WILMINGTON')) {
    const rule = resolveActiveRuleSync('DE-LOCAL-WILMINGTON', 'DE_WILMINGTON_EIT', defDate);
    if (typeof rule.payload.rate !== 'number') {
      throw new Error(`Required DE local rule [${rule.ruleCode}] has no rate payload.`);
    }
    return rule.payload.rate;
  }
  const psdCode = localityCode.replace('PA-PSD-', '').replace('PA_LOCAL_EIT_', '');
  if (!/^\d{6}$/.test(psdCode)) {
    throw new Error(`Local tax jurisdiction [${localityCode}] is not mapped to a TaxRuleVersion.`);
  }
  const rule = resolveActiveRuleSync(`PA-PSD-${psdCode}`, `PA_LOCAL_EIT_${psdCode}`, defDate);
  if (typeof rule.payload.rate !== 'number') {
    throw new Error(`Required local EIT rule [${rule.ruleCode}] has no rate payload.`);
  }
  return rule.payload.rate;
}

function resolveLocalServicesTaxAnnualAmount(localityCode: string | undefined, applies: boolean, exempt: boolean, effectiveDate?: Date): number {
  if (!applies || exempt) return 0;
  const defDate = effectiveDate ?? new Date();
  const psdCode = localityCode?.replace('PA-PSD-', '').replace('PA_LOCAL_LST_', '');
  if (!psdCode || !/^\d{6}$/.test(psdCode)) {
    return 0;
  }
  try {
    const rule = resolveActiveRuleSync(`PA-PSD-${psdCode}`, `PA_LOCAL_LST_${psdCode}`, defDate);
    const amount = rule.payload.rate ?? rule.payload.ratePerMile;
    return typeof amount === 'number' ? amount : 0;
  } catch (err) {
    logWarn('No active local LST rule found; defaulting annual LST amount to 0', {
      localityCode: psdCode,
      error: err,
    });
    return 0;
  }
}

/**
 * Calculate Federal Income Tax Withholding using dynamic rules engine brackets
 */
export function calculateFederalIncomeTax(
  grossPay: number,
  payFrequency: Employee['payFrequency'],
  w4Status: Employee['w4FilingStatus'],
  multipleJobs: boolean = false,
  dependentCredit: number = 0,
  otherIncome: number = 0,
  deductions: number = 0,
  extraWithholding: number = 0,
  effectiveDate?: Date
): number {
  const periodsPerYear = {
    WEEKLY: 52,
    BI_WEEKLY: 26,
    SEMI_MONTHLY: 24,
    MONTHLY: 12,
  }[payFrequency ?? 'BI_WEEKLY'] ?? 26;

  const defDate = effectiveDate ?? new Date();
  const annualizedGross = (grossPay * periodsPerYear) + otherIncome - deductions;
  if (annualizedGross <= 0) return extraWithholding;

  const rule = resolveActiveRuleSync('US-FED', 'FED_FIT_WITHHOLDING', defDate);
  let annualTax = computeFederalWithholdingFromRule(annualizedGross, w4Status, rule);

  annualTax = Math.max(0, annualTax - dependentCredit);
  const periodTax = (annualTax / periodsPerYear) + extraWithholding;
  return Math.round(periodTax * 100) / 100;
}

/**
 * Compute Gross-to-Net Pay & Employer Costs driven by dynamic rules engine
 */
export function calculateGrossToNet(
  employee: Employee,
  hoursWorked: number,
  overtimeHours: number = 0,
  approvedMileageReimbursement: number = 0,
  approvedTravelReimbursement: number = 0,
  residenceHistory: EmployeeResidenceHistory[] = [],
  periodStart?: string,
  periodEnd?: string,
  workLocationHistory: EmployeeWorkLocationHistory[] = [],
  effectiveDate?: Date,
  benefitDeductions?: EmployeeBenefitElection[],
  companyTaxSettings?: CompanyTaxSetting[],
  companyEntityType?: CompanyEntityType,
  priorCumulativeWages: number = 0
) {
  const isSalaried = employee.employmentType === 'W2_SALARY';
  const regularEarnings = isSalaried
    ? (hoursWorked > 0 ? employee.payRate : 0)
    : hoursWorked * employee.payRate;
  const overtimeEarnings = isSalaried ? 0 : overtimeHours * (employee.payRate * 1.5);
  const grossEarnings = Math.round((regularEarnings + overtimeEarnings) * 100) / 100;

  const elections = benefitDeductions || employee.benefitElections || [];
  const rawDeductions = calculateBenefitDeductions(grossEarnings, elections, employee);
  const wageBases = rawDeductions.wageBases;

  const defDate = effectiveDate
    ? new Date(effectiveDate)
    : periodStart
      ? new Date(periodStart)
      : periodEnd
        ? new Date(periodEnd)
        : new Date();

  const rates = getActiveRates(defDate);

  const federalIncomeTax = calculateFederalIncomeTax(
    wageBases.fitTaxableWages,
    employee.payFrequency,
    employee.w4FilingStatus,
    employee.w4MultipleJobs ?? false,
    employee.w4DependentCredit ?? 0,
    employee.w4OtherIncome ?? 0,
    employee.w4Deductions ?? 0,
    employee.w4ExtraWithholding ?? 0,
    defDate
  );

  const isCorporateEntity = companyEntityType === 'S_CORP' || companyEntityType === 'C_CORP';
  const rel = employee.relationshipToOwner || (employee.age !== undefined && employee.age < 18 ? 'CHILD_UNDER_18' : 'NONE');
  const isFicaExempt = !isCorporateEntity && rel === 'CHILD_UNDER_18';
  const isPaUcExempt = !isCorporateEntity && (rel === 'CHILD_UNDER_18' || rel === 'CHILD_18_TO_20' || rel === 'SPOUSE' || rel === 'PARENT');
  const isFutaExempt = !isCorporateEntity && (rel === 'CHILD_UNDER_18' || rel === 'CHILD_18_TO_20' || rel === 'SPOUSE');

  const cappedSsWages = applyAnnualWageCap(wageBases.ssTaxableWages, priorCumulativeWages, rates.socialSecurityWageCap);
  const socialSecurityTax = isFicaExempt ? 0 : Math.round(cappedSsWages * rates.socialSecurityRate * 100) / 100;
  const medicareTax = isFicaExempt ? 0 : Math.round(wageBases.medicareTaxableWages * rates.medicareRate * 100) / 100;

  const rawWorkState = employee.workState || employee.state || (employee.paPsdCode ? 'PA' : undefined);
  if (!rawWorkState) {
    throw new Error(`Employee [${employee.id || (employee.firstName + ' ' + employee.lastName)}] is missing state jurisdiction.`);
  }
  const workState = rawWorkState.toUpperCase();
  const residentState = (employee.state || employee.workState || workState).toUpperCase();
  const stateCode = workState;
  const localityCode = employee.localTaxJurisdictionCode || (employee.paPsdCode ? `PA-PSD-${employee.paPsdCode}` : undefined);
  let localityName: string | undefined = undefined;

  if ((workState === 'PA' || residentState === 'PA') && employee.paPsdCode) {
    const psdMatch = findDistrictByPsdCode(employee.paPsdCode);
    if (psdMatch) {
      localityName = psdMatch.name;
    }
  }

  if (!localityName && employee.localTaxJurisdictionCode) {
    if (employee.localTaxJurisdictionCode.startsWith('PA-PSD-')) {
      const cleanCode = employee.localTaxJurisdictionCode.replace('PA-PSD-', '');
      const locMatch = findDistrictByPsdCode(cleanCode);
      if (locMatch) {
        localityName = locMatch.name;
      }
    } else {
      localityName = employee.localTaxJurisdictionName;
    }
  }

  if (!localityName) {
    localityName = employee.localTaxJurisdictionName || employee.paPsdName || undefined;
  }

  let stateIncomeTax = 0;
  let stateDisplayName = `${stateCode} State Income Tax`;
  let sutaDisplayName = `${stateCode} State Unemployment`;

  const sutaResolution = resolveSutaRate({
    stateCode,
    companyTaxSettings,
    effectiveDate: defDate,
  });

  if (stateCode === 'DE') {
    stateDisplayName = 'Delaware State Income Tax';
    sutaDisplayName = 'DE Unemployment Insurance (SUTA)';
    const deSitRule = resolveActiveRuleSync('DE-STATE', 'DE_SIT_BRACKETS', defDate);
    if (deSitRule?.payload?.brackets && Array.isArray(deSitRule.payload.brackets)) {
      const periods = employee.payFrequency === 'WEEKLY' ? 52 : employee.payFrequency === 'BI_WEEKLY' ? 26 : employee.payFrequency === 'SEMI_MONTHLY' ? 24 : 12;
      const annualizedGross = wageBases.stateTaxableWages * periods;
      let annualTax = 0;
      const matchingBracket = deSitRule.payload.brackets.find((b: any) => {
        const low = b.over ?? b.incomeFrom ?? 0;
        const high = b.max ?? b.incomeTo ?? null;
        return annualizedGross > low && (high === null || high === undefined || annualizedGross <= high);
      });
      if (matchingBracket) {
        const low = matchingBracket.over ?? matchingBracket.incomeFrom ?? 0;
        const rateVal = matchingBracket.rate ?? matchingBracket.marginalRate ?? 0;
        const taxableExcess = annualizedGross - low;
        annualTax = (matchingBracket.baseTax || 0) + (taxableExcess * rateVal);
      }
      stateIncomeTax = Math.round((annualTax / periods) * 100) / 100;
    }
  } else if (stateCode === 'NJ') {
    stateDisplayName = 'New Jersey Gross Income Tax';
    sutaDisplayName = 'NJ Employer SUI Tax';
    const njSitRule = resolveActiveRuleSync('NJ-STATE', 'NJ_SIT_BRACKETS');
    if (njSitRule?.payload?.brackets && Array.isArray(njSitRule.payload.brackets)) {
      const periods = employee.payFrequency === 'WEEKLY' ? 52 : employee.payFrequency === 'BI_WEEKLY' ? 26 : employee.payFrequency === 'SEMI_MONTHLY' ? 24 : 12;
      const annualizedGross = wageBases.stateTaxableWages * periods;
      let annualTax = 0;
      const matchingBracket = njSitRule.payload.brackets.find((b: any) => {
        const low = b.over ?? b.incomeFrom ?? 0;
        const high = b.max ?? b.incomeTo ?? null;
        return annualizedGross > low && (high === null || high === undefined || annualizedGross <= high);
      });
      if (matchingBracket) {
        const low = matchingBracket.over ?? matchingBracket.incomeFrom ?? 0;
        const rateVal = matchingBracket.rate ?? matchingBracket.marginalRate ?? 0;
        const taxableExcess = annualizedGross - low;
        annualTax = (matchingBracket.baseTax || 0) + (taxableExcess * rateVal);
      }
      stateIncomeTax = Math.round((annualTax / periods) * 100) / 100;
    }
  } else if (stateCode === 'NY') {
    stateDisplayName = 'New York State Personal Income Tax';
    sutaDisplayName = 'NY Employer SUTA Tax';
    const nySitRule = resolveActiveRuleSync('NY-STATE', 'NY_SIT_BRACKETS', defDate);
    if (nySitRule?.payload?.brackets && Array.isArray(nySitRule.payload.brackets)) {
      const periods = employee.payFrequency === 'WEEKLY' ? 52 : employee.payFrequency === 'BI_WEEKLY' ? 26 : employee.payFrequency === 'SEMI_MONTHLY' ? 24 : 12;
      const annualizedGross = wageBases.stateTaxableWages * periods;
      let annualTax = 0;
      const matchingBracket = nySitRule.payload.brackets.find((b: any) => {
        const low = b.over ?? b.incomeFrom ?? 0;
        const high = b.max ?? b.incomeTo ?? null;
        return annualizedGross > low && (high === null || high === undefined || annualizedGross <= high);
      });
      if (matchingBracket) {
        const low = matchingBracket.over ?? matchingBracket.incomeFrom ?? 0;
        const rateVal = matchingBracket.rate ?? matchingBracket.marginalRate ?? 0;
        const taxableExcess = annualizedGross - low;
        annualTax = (matchingBracket.baseTax || 0) + (taxableExcess * rateVal);
      }
      stateIncomeTax = Math.round((annualTax / periods) * 100) / 100;
    }
  } else if (stateCode === 'OH') {
    stateDisplayName = 'Ohio Personal Income Tax';
    sutaDisplayName = 'OH Employer SUTA Tax';
    const ohSitRule = resolveActiveRuleSync('OH-STATE', 'OH_SIT_BRACKETS', defDate);
    if (ohSitRule?.payload?.brackets && Array.isArray(ohSitRule.payload.brackets)) {
      const periods = employee.payFrequency === 'WEEKLY' ? 52 : employee.payFrequency === 'BI_WEEKLY' ? 26 : employee.payFrequency === 'SEMI_MONTHLY' ? 24 : 12;
      const annualizedGross = wageBases.stateTaxableWages * periods;
      let annualTax = 0;
      const matchingBracket = ohSitRule.payload.brackets.find((b: any) => {
        const low = b.over ?? b.incomeFrom ?? 0;
        const high = b.max ?? b.incomeTo ?? null;
        return annualizedGross > low && (high === null || high === undefined || annualizedGross <= high);
      });
      if (matchingBracket) {
        const low = matchingBracket.over ?? matchingBracket.incomeFrom ?? 0;
        const rateVal = matchingBracket.rate ?? matchingBracket.marginalRate ?? 0;
        const taxableExcess = annualizedGross - low;
        annualTax = (matchingBracket.baseTax || 0) + (taxableExcess * rateVal);
      }
      stateIncomeTax = Math.round((annualTax / periods) * 100) / 100;
    }
  } else if (stateCode === 'FL' || stateCode === 'TX') {
    stateDisplayName = `${stateCode} Personal Income Tax (0.00%)`;
    sutaDisplayName = stateCode === 'FL' ? 'FL Reemployment Tax' : 'TX Unemployment SUTA';
    stateIncomeTax = 0;
  } else if (stateCode === 'PA') {
    stateDisplayName = 'PA State Personal Income Tax';
    sutaDisplayName = 'PA Employer UC';
    stateIncomeTax = Math.round(wageBases.stateTaxableWages * rates.paSitRate * 100) / 100;
  } else {
    throw new Error(`Unsupported state income tax jurisdiction [${stateCode}]. Active tax rule versions are required in the Tax Rules Engine.`);
  }

  const cappedSutaWages = applyAnnualWageCap(wageBases.sutaTaxableWages, priorCumulativeWages, sutaResolution.wageCap);
  const employerStateUnemployment = isPaUcExempt
    ? 0
    : Math.round(cappedSutaWages * sutaResolution.rate * 100) / 100;

  const cappedFutaWages = applyAnnualWageCap(wageBases.futaTaxableWages, priorCumulativeWages, rates.futaWageCap);
  const employerFuta = isFutaExempt
    ? 0
    : Math.round(cappedFutaWages * rates.futaRate * 100) / 100;

  let employeePaUc = 0;
  let employeePaUcRate = 0;
  if (stateCode === 'PA' && !isPaUcExempt && grossEarnings > 0) {
    const paUcEeRule = resolveActiveRuleSync('PA-STATE', 'PA_UC_EMPLOYEE', defDate);
    if (typeof paUcEeRule.payload.rate !== 'number') {
      throw new Error('Required PA employee UC rate missing from Tax Rules Engine payload.');
    }
    employeePaUcRate = paUcEeRule.payload.rate;
    employeePaUc = Math.round(grossEarnings * employeePaUcRate * 100) / 100;
  }

  const effectiveEitRate = resolveLocalEitRate(localityCode);

  let localIncomeTax = Math.round(wageBases.localTaxableWages * effectiveEitRate * 100) / 100;
  const taxLines: PayStubTaxLine[] = [];

  // Federal & FICA Tax Lines
  taxLines.push({
    id: `tl-fed-${Date.now()}-1`,
    payStubId: '',
    jurisdictionType: 'FEDERAL',
    jurisdictionCode: 'US-FED-FIT',
    jurisdictionName: 'Federal Income Tax',
    taxableWages: wageBases.fitTaxableWages,
    taxRate: 0,
    taxWithheld: federalIncomeTax,
    startDate: periodStart || null,
    endDate: periodEnd || null,
  });
  taxLines.push({
    id: `tl-fed-${Date.now()}-2`,
    payStubId: '',
    jurisdictionType: 'FEDERAL',
    jurisdictionCode: 'US-FED-SS',
    jurisdictionName: 'Social Security',
    taxableWages: isFicaExempt ? 0 : wageBases.ssTaxableWages,
    taxRate: rates.socialSecurityRate,
    taxWithheld: socialSecurityTax,
    startDate: periodStart || null,
    endDate: periodEnd || null,
  });
  taxLines.push({
    id: `tl-fed-${Date.now()}-3`,
    payStubId: '',
    jurisdictionType: 'FEDERAL',
    jurisdictionCode: 'US-FED-MED',
    jurisdictionName: 'Medicare',
    taxableWages: isFicaExempt ? 0 : wageBases.medicareTaxableWages,
    taxRate: rates.medicareRate,
    taxWithheld: medicareTax,
    startDate: periodStart || null,
    endDate: periodEnd || null,
  });

  // State Tax Line
  taxLines.push({
    id: `tl-state-${Date.now()}`,
    payStubId: '',
    jurisdictionType: 'STATE',
    jurisdictionCode: stateCode,
    jurisdictionName: stateDisplayName,
    taxableWages: wageBases.stateTaxableWages,
    taxRate: rates.paSitRate || 0,
    taxWithheld: stateIncomeTax,
    startDate: periodStart || null,
    endDate: periodEnd || null,
  });

  // Multi-locality / Residence Sub-interval Resolution
  if (periodStart && periodEnd) {
    const intervals = resolvePayPeriodResidences(employee, residenceHistory, periodStart, periodEnd);
    if (intervals.length > 1) {
      const totalWorkdays = intervals.reduce((sum, i) => sum + i.workdays, 0) || 1;
      let sumLocalTax = 0;

      for (let idx = 0; idx < intervals.length; idx++) {
        const interval = intervals[idx];
        const share = interval.workdays / totalWorkdays;
        const intervalWages = Math.round(wageBases.localTaxableWages * share * 100) / 100;
        const intervalRate = resolveLocalEitRate(interval.psdCode || localityCode);
        const intervalTax = Math.round(intervalWages * intervalRate * 100) / 100;
        sumLocalTax += intervalTax;

        taxLines.push({
          id: `tl-local-${Date.now()}-${idx + 1}`,
          payStubId: '',
          jurisdictionType: 'LOCAL_EIT',
          jurisdictionCode: interval.psdCode || localityCode || 'PA-LOCAL',
          jurisdictionName: interval.localJurisdictionName || localityName || 'Local EIT',
          taxableWages: intervalWages,
          taxRate: intervalRate,
          taxWithheld: intervalTax,
          startDate: interval.startDate,
          endDate: interval.endDate,
        });
      }

      localIncomeTax = sumLocalTax;
    } else {
      taxLines.push({
        id: `tl-local-${Date.now()}-1`,
        payStubId: '',
        jurisdictionType: 'LOCAL_EIT',
        jurisdictionCode: localityCode || 'PA-LOCAL',
        jurisdictionName: localityName || 'Local EIT',
        taxableWages: wageBases.localTaxableWages,
        taxRate: effectiveEitRate,
        taxWithheld: localIncomeTax,
        startDate: periodStart,
        endDate: periodEnd,
      });
    }
  } else {
    taxLines.push({
      id: `tl-local-${Date.now()}-1`,
      payStubId: '',
      jurisdictionType: 'LOCAL_EIT',
      jurisdictionCode: localityCode || 'PA-LOCAL',
      jurisdictionName: localityName || 'Local EIT',
      taxableWages: wageBases.localTaxableWages,
      taxRate: effectiveEitRate,
      taxWithheld: localIncomeTax,
      startDate: null,
      endDate: null,
    });
  }

  const periodsPerYear = employee.payFrequency === 'WEEKLY' ? 52 : employee.payFrequency === 'BI_WEEKLY' ? 26 : employee.payFrequency === 'SEMI_MONTHLY' ? 24 : 12;
  const isFlatExempt = employee.localFlatTaxExempt ?? employee.paLstExempt ?? false;
  const flatAnnual = resolveLocalServicesTaxAnnualAmount(
    localityCode,
    workState === 'PA' || residentState === 'PA',
    isFlatExempt,
  );
  const localFlatTax = (grossEarnings === 0 || isFlatExempt || flatAnnual === 0) ? 0 : Math.round((flatAnnual / periodsPerYear) * 100) / 100;

  if (localFlatTax > 0) {
    taxLines.push({
      id: `tl-lst-${Date.now()}`,
      payStubId: '',
      jurisdictionType: 'LOCAL_LST',
      jurisdictionCode: localityCode || 'PA-LST',
      jurisdictionName: workState === 'PA' || residentState === 'PA' ? 'PA Local Services Tax (LST)' : 'Local Flat Tax',
      taxableWages: grossEarnings,
      taxRate: 0,
      taxWithheld: localFlatTax,
      startDate: periodStart || null,
      endDate: periodEnd || null,
    });
  }

  const paStateTax = stateIncomeTax;
  const paLocalEit = localIncomeTax;
  const paLst = localFlatTax;

  if (employeePaUc > 0) {
    taxLines.push({
      id: `tl-pa-uc-ee-${Date.now()}`,
      payStubId: '',
      jurisdictionType: 'STATE',
      jurisdictionCode: 'PA-UC-EE',
      jurisdictionName: 'PA Employee UC Withholding',
      taxableWages: grossEarnings,
      taxRate: employeePaUcRate,
      taxWithheld: employeePaUc,
      startDate: periodStart || null,
      endDate: periodEnd || null,
    });
  }

  const totalEmployeeTaxes = Math.round((federalIncomeTax + socialSecurityTax + medicareTax + stateIncomeTax + localIncomeTax + localFlatTax + employeePaUc) * 100) / 100;
  const totalReimbursements = Math.round((approvedMileageReimbursement + approvedTravelReimbursement) * 100) / 100;
  const netPayBeforeDeductions = Math.round((grossEarnings - totalEmployeeTaxes + totalReimbursements) * 100) / 100;

  const finalDeductions = clampBenefitDeductions(rawDeductions, netPayBeforeDeductions);
  const netPay = Math.max(0, Math.round((netPayBeforeDeductions - finalDeductions.clampedDeductions) * 100) / 100);

  const employerSocialSecurity = socialSecurityTax;
  const employerMedicare = medicareTax;
  const employerPaUc = employerStateUnemployment;
  const totalEmployerTaxes = Math.round((employerSocialSecurity + employerMedicare + employerStateUnemployment + employerFuta) * 100) / 100;

  const totalCompanyCost = Math.round((grossEarnings + totalEmployerTaxes + totalReimbursements + finalDeductions.totalEmployerContributions) * 100) / 100;

  const taxBreakdown = {
    workState,
    residentState,
    state: {
      code: stateCode,
      name: stateDisplayName,
      amount: stateIncomeTax
    },
    locality: localityName || localityCode ? {
      code: localityCode,
      name: localityName || localityCode,
      amount: localIncomeTax
    } : null,
    flatLocalTax: localFlatTax > 0 ? {
      name: workState === 'PA' || residentState === 'PA' ? 'PA Local Services Tax (LST)' : 'Local Flat Tax',
      amount: localFlatTax
    } : null,
    suta: {
      state: stateCode,
      name: sutaDisplayName,
      amount: employerStateUnemployment,
      rate: sutaResolution.rate,
      rateBps: sutaResolution.rateBps,
      source: sutaResolution.source,
      noticeReference: sutaResolution.noticeReference,
      wageCap: sutaResolution.wageCap,
    }
  };

  return {
    grossEarnings,
    regularEarnings,
    overtimeEarnings,
    federalIncomeTax,
    socialSecurityTax,
    medicareTax,
    stateCode,
    localityCode,
    localityName,
    stateIncomeTax,
    localIncomeTax,
    localFlatTax,
    employerStateUnemployment,
    sutaResolution,
    taxBreakdown,
    taxLines,
    paStateTax,
    paLocalEit,
    effectiveEitRate,
    paLst,
    employeePaUc,
    totalEmployeeTaxes,
    approvedMileageReimbursement,
    approvedTravelReimbursement,
    totalReimbursements,
    netPay,
    employerSocialSecurity,
    employerMedicare,
    employerPaUc,
    employerFuta,
    totalEmployerTaxes,
    totalCompanyCost,
    isFicaExempt,
    isPaUcExempt,
    isFutaExempt,
    relationshipToOwner: rel,
    deductionResult: finalDeductions,
    totalBenefitDeductions: finalDeductions.clampedDeductions,
    totalPreTaxDeductions: finalDeductions.totalPreTaxDeductions,
    totalPostTaxDeductions: finalDeductions.totalPostTaxDeductions,
    uncollectedDeductions: finalDeductions.uncollectedDeductions,
    benefitDeductionLines: finalDeductions.itemizedDeductions,
    statutoryWageBases: wageBases
  };
}

/**
 * Validate IRS 5-Point Mileage Audit Readiness
 */
export function validateIrs5PointMileage(trip: Partial<MileageLog>): {
  isValid: boolean;
  score: number;
  missingFields: string[];
  warnings: string[];
} {
  const missingFields: string[] = [];
  const warnings: string[] = [];
  let score = 0;

  if (trip.tripDate) score += 20;
  else missingFields.push('Point 1: Trip Date is required');

  if (trip.originLocation && trip.originLocation.trim().length > 3) score += 10;
  else missingFields.push('Point 2a: Specific Origin Address/Location required');

  if (trip.destinationLocation && trip.destinationLocation.trim().length > 3) score += 10;
  else missingFields.push('Point 2b: Specific Destination Address/Location required');

  if (trip.businessPurpose && trip.businessPurpose.trim().length >= 8) {
    score += 20;
    const vagueKeywords = ['meeting', 'errand', 'drive', 'work', 'client', 'business'];
    if (vagueKeywords.includes(trip.businessPurpose.trim().toLowerCase())) {
      warnings.push('Business purpose is vague. Specific context required.');
    }
  } else {
    missingFields.push('Point 3: Detailed Business Purpose required');
  }

  if (trip.startOdometer !== undefined && trip.startOdometer > 0) score += 20;
  else missingFields.push('Point 4: Starting Odometer reading is required');

  if (trip.endOdometer !== undefined && trip.endOdometer > (trip.startOdometer || 0)) {
    score += 20;
  } else {
    missingFields.push('Point 5: Ending Odometer must be greater than Start Odometer');
  }

  return {
    isValid: missingFields.length === 0,
    score,
    missingFields,
    warnings
  };
}

/**
 * Calculate Pass-Through Tax Benefit for Owner Form 1040
 */
export function calculatePassThroughSavings(
  totalGrossWages: number,
  totalEmployerTaxes: number,
  totalMileageAllowance: number,
  totalTravelExpenses: number,
  totalGeneralExpenses: number,
  ownerTaxBracketPercent?: number,
  ownerPaTaxRate?: number
) {
  if (ownerTaxBracketPercent === undefined) {
    throw new Error('An explicit owner marginal tax-bracket assumption is required for a tax-impact simulation.');
  }
  const paRate = ownerPaTaxRate ?? getActiveRates().paSitRate;
  const totalBusinessLossExpenses =
    totalGrossWages +
    totalEmployerTaxes +
    totalMileageAllowance +
    totalTravelExpenses +
    totalGeneralExpenses;

  const federalTaxSavings = totalBusinessLossExpenses * (ownerTaxBracketPercent / 100);
  const paStateTaxSavings = totalBusinessLossExpenses * paRate;
  const totalEstimatedTaxSavings = federalTaxSavings + paStateTaxSavings;

  return {
    totalBusinessLossExpenses: Math.round(totalBusinessLossExpenses * 100) / 100,
    federalTaxSavings: Math.round(federalTaxSavings * 100) / 100,
    paStateTaxSavings: Math.round(paStateTaxSavings * 100) / 100,
    totalEstimatedTaxSavings: Math.round(totalEstimatedTaxSavings * 100) / 100
  };
}
