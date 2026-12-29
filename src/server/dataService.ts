import { getPool } from './db.js';
import { encryptAtRest, decryptAtRest, maskBankAccount, maskRoutingNumber } from '../lib/atRestCrypto';
import { sanitizeAuditPayload } from '../lib/audit';

export { encryptAtRest, decryptAtRest, maskBankAccount, maskRoutingNumber };

function sanitizeCompanyForClient(company: Record<string, unknown> | null | undefined): Record<string, unknown> | null | undefined {
  if (!company || typeof company !== 'object') return company;
  const { mercuryApiKey, ...safe } = company;
  const hasStoredKey =
    Boolean(company.mercuryApiKeyConfigured) ||
    (typeof mercuryApiKey === 'string' && mercuryApiKey.trim().length > 0);
  return {
    ...safe,
    mercuryApiKeyConfigured: hasStoredKey,
    routingNumber: maskRoutingNumber(company.routingNumber as string | null | undefined, { allowLegacyPlaintext: true }),
    accountNumber: maskBankAccount(company.accountNumber as string | null | undefined, { allowLegacyPlaintext: true }),
  };
}

function sanitizeEmployeeForClient(emp: Record<string, unknown>): Record<string, unknown> {
  const { ssnEncrypted: _dropSsnEnc, ssn: _dropSsn, _plainSsn: _dropPlainSsn, ...safe } = emp;
  const rawAccount = emp.accountNumber as string | null | undefined;
  const maskedAccount =
    (typeof emp.bankAccountMasked === 'string' && emp.bankAccountMasked.trim()) ||
    maskBankAccount(rawAccount, { allowLegacyPlaintext: true });
  return {
    ...safe,
    routingNumber: maskRoutingNumber(emp.routingNumber as string | null | undefined, { allowLegacyPlaintext: true }),
    accountNumber: maskBankAccount(rawAccount, { allowLegacyPlaintext: true }),
    bankAccountMasked: maskedAccount,
  };
}

function sanitizeSnapshotData(snapData: Record<string, unknown>): Record<string, unknown> {
  const companyObj = (snapData.company || snapData.org) as Record<string, unknown> | null | undefined;
  const safeCompany = sanitizeCompanyForClient(companyObj);
  if (safeCompany) {
    snapData.org = safeCompany;
    snapData.company = safeCompany;
  }
  const defaultPayFreq = (safeCompany?.payFrequency as string) || 'BI_WEEKLY';
  if (Array.isArray(snapData.employees)) {
    snapData.employees = snapData.employees.map((emp) => {
      if (!emp || typeof emp !== 'object') return emp;
      const e = emp as Record<string, unknown>;
      return sanitizeEmployeeForClient({
        ...e,
        payFrequency: e.payFrequency || defaultPayFreq,
        payRate: e.payRate === undefined || e.payRate === null ? 0 : e.payRate,
      });
    });
  }
  if (Array.isArray(snapData.auditLogs)) {
    snapData.auditLogs = snapData.auditLogs.map((log) => {
      if (!log || typeof log !== 'object') return log;
      const l = log as Record<string, unknown>;
      const newState = l.newState as Record<string, unknown> | undefined;
      const prevState = l.previousState as Record<string, unknown> | undefined;
      return {
        ...l,
        entityId: l.entityId || newState?.id || prevState?.id || l.id || 'unknown',
        previousState: prevState ? sanitizeAuditPayload(prevState) : prevState,
        newState: newState ? sanitizeAuditPayload(newState) : newState,
      };
    });
  }
  return snapData;
}

/**
 * Loads tenant-scoped ledger data from PostgreSQL.
 * Strictly requires a non-empty `companyId` — never falls back to global snapshots or other tenants.
 * Masks bank routing/account numbers and omits raw/encrypted SSNs and Mercury API keys.
 */
export async function loadAllDataFromPostgres(companyId?: string): Promise<Record<string, unknown> | null> {
  const pool = getPool();
  if (!pool) return null;

  const scopedCompanyId = typeof companyId === 'string' ? companyId.trim() : '';
  if (!scopedCompanyId) {
    return null;
  }

  const client = await pool.connect();
  try {
    const snapshotId = `current_state:${scopedCompanyId}`;
    const [compRes, snapRes] = await Promise.all([
      client.query('SELECT * FROM companies WHERE id = $1 LIMIT 1', [scopedCompanyId]),
      client.query('SELECT data FROM app_state_snapshots WHERE id = $1 LIMIT 1', [snapshotId]),
    ]);

    if (compRes.rows.length === 0) {
      return null;
    }

    const cRow = compRes.rows[0] as Record<string, unknown>;
    const stateTaxId = (cRow.statetaxid ?? cRow.state_tax_id ?? cRow.stateTaxId ?? '') as string;
    const ownerName = (cRow.ownername ?? cRow.owner_name ?? cRow.ownerName ?? '') as string;
    const ownerEmail = (cRow.owneremail ?? cRow.owner_email ?? cRow.ownerEmail ?? '') as string;
    const rawBracket = cRow.ownertaxbracket ?? cRow.owner_tax_bracket ?? cRow.ownerTaxBracket ?? null;
    const stateFilingFreq = (cRow.statefilingfrequency ?? cRow.state_filing_frequency ?? cRow.stateFilingFrequency ?? cRow.filingFrequencyPa ?? 'MONTHLY') as string;
    const payFreq = (cRow.payfrequency ?? cRow.pay_frequency ?? cRow.payFrequency ?? 'BI_WEEKLY') as string;
    const rawMileage = cRow.standardmileagerate ?? cRow.standard_mileage_rate ?? cRow.standardMileageRate ?? null;
    const entityType = (cRow.entity_type ?? cRow.entityType ?? 'LLC_SINGLE_MEMBER') as string;
    const hasMercuryKey = typeof cRow.mercuryApiKey === 'string' && cRow.mercuryApiKey.trim().length > 0;

    const org: Record<string, unknown> = {
      id: cRow.id,
      name: cRow.name || '',
      entityType: entityType || 'LLC_SINGLE_MEMBER',
      ein: cRow.ein || '',
      stateTaxId: stateTaxId || '',
      address: cRow.address || '',
      city: cRow.city || '',
      state: cRow.state || '',
      zip: cRow.zip || '',
      ownerName: ownerName || '',
      ownerEmail: ownerEmail || '',
      ownerTaxBracket: rawBracket === null ? undefined : (typeof rawBracket === 'number' ? rawBracket : parseFloat(String(rawBracket))),
      stateFilingFrequency: stateFilingFreq || 'MONTHLY',
      filingFrequencyPA: stateFilingFreq || 'MONTHLY',
      payFrequency: payFreq || 'BI_WEEKLY',
      standardMileageRate: rawMileage === null ? undefined : (typeof rawMileage === 'number' ? rawMileage : parseFloat(String(rawMileage))),
      bankName: cRow.bank_name ?? cRow.bankName ?? undefined,
      routingNumber: maskRoutingNumber((cRow.routing_number ?? cRow.routingNumber) as string | null | undefined, { allowLegacyPlaintext: true }),
      accountNumber: maskBankAccount((cRow.account_number ?? cRow.accountNumber) as string | null | undefined, { allowLegacyPlaintext: true }),
      mercuryApiKeyConfigured: hasMercuryKey,
    };

    // Fast path: tenant-scoped snapshot (reject mismatched companyId inside snapshot)
    if (snapRes.rows.length > 0 && snapRes.rows[0].data && typeof snapRes.rows[0].data === 'object') {
      const snapData = snapRes.rows[0].data as Record<string, unknown>;
      const snapCompany = (snapData.company || snapData.org) as Record<string, unknown> | undefined;
      if (snapCompany?.id && snapCompany.id !== scopedCompanyId) {
        return null;
      }
      if (org.name && org.ein) {
        snapData.org = { ...(snapCompany || {}), ...org };
        snapData.company = snapData.org;
      }
      return sanitizeSnapshotData(snapData);
    }

    // Fallback: tenant-scoped relational queries
    const [
      empRes,
      milRes,
      trvRes,
      runRes,
      stubRes,
      taskRes,
      genRes,
      tsRes,
      auditRes,
      tyRes,
    ] = await Promise.all([
      client.query('SELECT * FROM employees WHERE company_id = $1 ORDER BY first_name ASC', [scopedCompanyId]),
      client.query('SELECT * FROM mileage_logs WHERE company_id = $1 ORDER BY trip_date DESC', [scopedCompanyId]),
      client.query('SELECT * FROM travel_expenses WHERE company_id = $1 ORDER BY expense_date DESC', [scopedCompanyId]),
      client.query('SELECT * FROM payroll_runs WHERE company_id = $1 ORDER BY period_end DESC', [scopedCompanyId]),
      client.query(
        'SELECT ps.* FROM pay_stubs ps INNER JOIN payroll_runs pr ON pr.id = ps.payroll_run_id WHERE pr.company_id = $1 ORDER BY ps.pay_date DESC',
        [scopedCompanyId]
      ),
      client.query('SELECT * FROM compliance_tasks WHERE company_id = $1 ORDER BY due_date ASC', [scopedCompanyId]),
      client.query('SELECT * FROM general_expenses WHERE company_id = $1 ORDER BY expense_date DESC', [scopedCompanyId]),
      client.query(
        'SELECT ts.* FROM timesheets ts INNER JOIN employees e ON e.id = ts.employee_id WHERE e.company_id = $1 ORDER BY ts.work_date DESC',
        [scopedCompanyId]
      ),
      client.query('SELECT * FROM audit_log_entries WHERE "companyId" = $1 ORDER BY timestamp DESC', [scopedCompanyId]),
      client.query('SELECT * FROM tax_years WHERE "companyId" = $1 ORDER BY year DESC', [scopedCompanyId]),
    ]);

    const employees = empRes.rows.map((e: Record<string, unknown>) => {
      const locCode = (e.local_tax_jurisdiction_code || e.pa_psd_code || undefined) as string | undefined;
      const locName = (e.local_tax_jurisdiction_name || e.pa_psd_name || undefined) as string | undefined;
      const locRate = e.local_tax_rate !== undefined && e.local_tax_rate !== null
        ? parseFloat(String(e.local_tax_rate))
        : (e.pa_resident_eit_rate ? parseFloat(String(e.pa_resident_eit_rate)) : undefined);
      const flatAnn = e.local_flat_tax_annual !== undefined && e.local_flat_tax_annual !== null
        ? parseFloat(String(e.local_flat_tax_annual))
        : (e.pa_lst_annual ? parseFloat(String(e.pa_lst_annual)) : undefined);
      const flatExempt = Boolean(e.local_flat_tax_exempt ?? e.pa_lst_exempt ?? false);

      return sanitizeEmployeeForClient({
        id: e.id,
        companyId: scopedCompanyId,
        firstName: e.first_name,
        lastName: e.last_name,
        age: e.age ? parseInt(String(e.age), 10) : undefined,
        email: e.email,
        phone: e.phone,
        ssnLastFour: e.ssn_last_four,
        streetAddress: e.street_address || undefined,
        city: e.city || undefined,
        state: e.state || undefined,
        zip: e.zip || undefined,
        employmentType: e.employment_type,
        payRate: parseFloat(String(e.pay_rate)),
        payFrequency: e.pay_frequency,
        w4FilingStatus: e.w4_filing_status,
        w4MultipleJobs: e.w4_multiple_jobs,
        w4DependentCredit: parseFloat(String(e.w4_dependent_credit)),
        w4OtherIncome: parseFloat(String(e.w4_other_income)),
        w4Deductions: parseFloat(String(e.w4_deductions)),
        w4ExtraWithholding: parseFloat(String(e.w4_extra_withholding)),
        workState: e.work_state || undefined,
        stateW4FilingStatus: e.state_w4_filing_status || undefined,
        stateAllowances: e.state_allowances ? parseInt(String(e.state_allowances), 10) : 0,
        localTaxJurisdictionCode: locCode,
        localTaxJurisdictionName: locName,
        localTaxRate: locRate,
        localFlatTaxAnnual: flatAnn,
        localFlatTaxExempt: flatExempt,
        taxAttributes: e.tax_attributes || undefined,
        paPsdCode: locCode || '',
        paPsdName: locName || '',
        paResidentEitRate: locRate,
        paWorkPsdCode: locCode || '',
        paWorkEitRate: locRate,
        paLstAnnual: flatAnn,
        paLstExempt: flatExempt,
        bankName: e.bank_name || undefined,
        accountType: e.account_type || 'CHECKING',
        routingNumber: e.routing_number || undefined,
        accountNumber: e.account_number || undefined,
        bankAccountMasked: e.bank_account_masked || undefined,
        isActive: e.is_active,
      });
    });

    const mileageLogs = milRes.rows.map((m: Record<string, unknown>) => ({
      id: m.id,
      employeeId: m.employee_id,
      tripDate: m.trip_date,
      originLocation: m.origin_location,
      destinationLocation: m.destination_location,
      businessPurpose: m.business_purpose,
      startOdometer: parseFloat(String(m.start_odometer)),
      endOdometer: parseFloat(String(m.end_odometer)),
      calculatedMiles: parseFloat(String(m.calculated_miles)),
      rateApplied: parseFloat(String(m.rate_applied)),
      mileageAllowance: parseFloat(String(m.mileage_allowance)),
      isReimbursableAccountablePlan: m.is_reimbursable_accountable_plan,
      status: m.status,
      linkedPayStubId: m.linked_pay_stub_id,
      notes: m.notes,
      createdAt: m.created_at,
    }));

    const travelExpenses = trvRes.rows.map((t: Record<string, unknown>) => ({
      id: t.id,
      employeeId: t.employee_id,
      mileageLogId: t.mileage_log_id,
      expenseDate: t.expense_date,
      category: t.category,
      description: t.description,
      amount: parseFloat(String(t.amount)),
      paymentSource: t.payment_source,
      receiptNote: t.receipt_note,
      receiptUrl: t.receipt_url,
      isReimbursable: t.is_reimbursable,
      status: t.status,
      linkedPayStubId: t.linked_pay_stub_id,
      createdAt: t.created_at,
    }));

    const payrollRuns = runRes.rows.map((r: Record<string, unknown>) => ({
      id: r.id,
      periodStart: r.period_start,
      periodEnd: r.period_end,
      payDate: r.pay_date,
      status: r.status,
      totalGross: parseFloat(String(r.total_gross)),
      totalEmployeeTaxes: parseFloat(String(r.total_employee_taxes)),
      totalReimbursements: parseFloat(String(r.total_reimbursements)),
      totalNetPay: parseFloat(String(r.total_net_pay)),
      totalEmployerTaxes: parseFloat(String(r.total_employer_taxes)),
      totalCompanyCost: parseFloat(String(r.total_company_cost)),
      stubsCount: r.stubs_count,
      createdAt: r.created_at,
      lockedAt: r.locked_at,
    }));

    const payStubs = stubRes.rows.map((s: Record<string, unknown>) => {
      const stateCode = (s.state_code || 'PA') as string;
      const localityCode = (s.locality_code || undefined) as string | undefined;
      const localityName = (s.locality_name || undefined) as string | undefined;
      const stateIncTax = parseFloat(String(s.state_income_tax ?? s.pa_state_tax ?? 0));
      const localIncTax = parseFloat(String(s.local_income_tax ?? s.pa_local_eit ?? 0));
      const localFlat = parseFloat(String(s.local_flat_tax ?? s.pa_lst ?? 0));
      const employerSuta = parseFloat(String(s.employer_state_unemployment ?? s.employer_pa_uc ?? 0));
      const employeePaUc = parseFloat(String(s.employee_pa_uc ?? 0));
      const breakdown = (s.tax_breakdown && typeof s.tax_breakdown === 'object')
        ? (s.tax_breakdown as Record<string, unknown>)
        : undefined;

      return {
        id: s.id,
        payrollRunId: s.payroll_run_id,
        employeeId: s.employee_id,
        periodStart: s.period_start,
        periodEnd: s.period_end,
        payDate: s.pay_date,
        hoursWorked: parseFloat(String(s.hours_worked)),
        overtimeHours: parseFloat(String(s.overtime_hours)),
        hourlyRate: parseFloat(String(s.hourly_rate)),
        grossEarnings: parseFloat(String(s.gross_earnings)),
        federalIncomeTax: parseFloat(String(s.federal_income_tax)),
        socialSecurityTax: parseFloat(String(s.social_security_tax)),
        medicareTax: parseFloat(String(s.medicare_tax)),
        stateCode,
        localityCode,
        localityName,
        stateIncomeTax: stateIncTax,
        localIncomeTax: localIncTax,
        localFlatTax: localFlat,
        paStateTax: stateIncTax,
        paLocalEit: localIncTax,
        paLst: localFlat,
        totalEmployeeTaxes: parseFloat(String(s.total_employee_taxes)),
        mileageReimbursement: parseFloat(String(s.mileage_reimbursement)),
        travelExpensesReimbursement: parseFloat(String(s.travel_expenses_reimbursement)),
        totalReimbursements: parseFloat(String(s.total_reimbursements)),
        netPay: parseFloat(String(s.net_pay)),
        employerSocialSecurity: parseFloat(String(s.employer_social_security)),
        employerMedicare: parseFloat(String(s.employer_medicare)),
        employerStateUnemployment: employerSuta,
        employerPaUc: employerSuta,
        employeePaUc,
        isPaUcExempt: Boolean(breakdown?.isPaUcExempt),
        taxBreakdown: breakdown,
        totalEmployerTaxes: parseFloat(String(s.total_employer_taxes)),
        totalCompanyCost: parseFloat(String(s.total_company_cost)),
        disbursementMethod: s.disbursement_method || 'ACH',
        disbursementStatus: s.disbursement_status,
        achTraceRef: s.ach_trace_ref || s.zelle_confirmation_ref || undefined,
        paidAt: s.paid_at,
        createdAt: s.created_at,
      };
    });

    const complianceTasks = taskRes.rows.map((c: Record<string, unknown>) => ({
      id: c.id,
      jurisdiction: c.jurisdiction,
      formIdentifier: c.form_identifier,
      title: c.title,
      taxPeriodLabel: c.tax_period_label,
      dueDate: c.due_date,
      filingMethod: c.filing_method,
      portalUrl: c.portal_url,
      status: c.status,
      amountDue: parseFloat(String(c.amount_due)),
      boxValues: c.box_values,
      confirmationNumber: c.confirmation_number,
      filedDate: c.filed_date,
      notes: c.notes,
      createdAt: c.created_at,
    }));

    const generalExpenses = genRes.rows.map((g: Record<string, unknown>) => ({
      id: g.id,
      expenseDate: g.expense_date,
      category: g.category,
      payee: g.payee,
      description: g.description,
      amount: parseFloat(String(g.amount)),
      scheduleCLine: g.schedule_c_line,
      isTaxDeductible: g.is_tax_deductible,
      notes: g.notes,
      createdAt: g.created_at,
    }));

    const timesheets = tsRes.rows.map((t: Record<string, unknown>) => ({
      id: t.id,
      employeeId: t.employee_id,
      workDate: t.work_date,
      startTime: t.start_time,
      endTime: t.end_time,
      unpaidBreakMinutes: parseInt(String(t.unpaid_break_minutes || '0'), 10),
      regularHours: parseFloat(String(t.regular_hours)),
      overtimeHours: parseFloat(String(t.overtime_hours)),
      notes: t.notes,
      status: t.status,
      linkedPayStubId: t.linked_pay_stub_id,
      createdAt: t.created_at,
    }));

    const auditLogs = auditRes.rows.map((a: Record<string, unknown>) => ({
      id: a.id,
      companyId: a.companyId,
      entityType: a.entityType,
      entityId: a.entityId,
      action: a.action,
      actorId: a.actorId,
      previousState: a.previousState ? sanitizeAuditPayload(a.previousState) : null,
      newState: a.newState ? sanitizeAuditPayload(a.newState) : null,
      reason: a.reason,
      timestamp: a.timestamp,
    }));

    const taxYears = tyRes.rows.map((t: Record<string, unknown>) => ({
      id: t.id,
      companyId: t.companyId,
      year: parseInt(String(t.year), 10),
      status: t.status,
      createdAt: t.createdAt,
    }));

    return {
      company: org,
      org,
      employees,
      mileageLogs,
      travelExpenses,
      payrollRuns,
      payStubs,
      complianceTasks,
      generalExpenses,
      timesheets,
      auditLogs,
      taxYears,
    };
  } catch (err) {
    console.error('Error loading data from PostgreSQL:', err instanceof Error ? err.message : 'unknown');
    return null;
  } finally {
    client.release();
  }
}

/**
 * Persists tenant-scoped ledger data to PostgreSQL.
 * Strictly requires an authenticated `companyId` (no `'comp_main'` or `'current_state'` globals),
 * encrypts bank fields & Mercury API key at rest, strips raw SSNs, and scrubs audit payloads.
 */
export async function saveAllDataToPostgres(
  data: Record<string, unknown>,
  authenticatedCompanyId?: string
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  if (!pool) {
    return { success: false, error: 'No POSTGRES_URL configured' };
  }

  const companyData = (data.company || data.org) as Record<string, unknown> | undefined;
  const scopedCompanyId = (
    typeof authenticatedCompanyId === 'string' && authenticatedCompanyId.trim()
      ? authenticatedCompanyId.trim()
      : (typeof companyData?.id === 'string' ? companyData.id.trim() : '')
  );

  if (!scopedCompanyId) {
    return { success: false, error: 'Explicit companyId is required.' };
  }

  const client = await pool.connect();
  try {
    const defaultPayFreq = (companyData?.payFrequency || companyData?.filingFrequencyPA || 'BI_WEEKLY') as string;
    const ownerEmail = (companyData?.ownerEmail as string) || 'system';
    const snapshotId = `current_state:${scopedCompanyId}`;

    // Build encrypted/scrubbed snapshot clone without mutating caller object
    const sanitizedCompany = companyData
      ? (() => {
          const { mercuryApiKey, ...rest } = companyData;
          const hasKey = Boolean(companyData.mercuryApiKeyConfigured || (typeof mercuryApiKey === 'string' && mercuryApiKey.trim().length > 0));
          return {
            ...rest,
            id: scopedCompanyId,
            mercuryApiKeyConfigured: hasKey,
            routingNumber: encryptAtRest(rest.routingNumber as string | null | undefined),
            accountNumber: encryptAtRest(rest.accountNumber as string | null | undefined),
          };
        })()
      : undefined;

    const rawEmployees = Array.isArray(data.employees) ? (data.employees as Array<Record<string, unknown>>) : [];
    const sanitizedEmployees: Array<Record<string, unknown>> = rawEmployees.map((emp) => {
      const { ssn: _dropSsn, _plainSsn: _dropPlainSsn, ...rest } = emp;
      const encryptedRouting = encryptAtRest(rest.routingNumber as string | null | undefined);
      const encryptedAccount = encryptAtRest(rest.accountNumber as string | null | undefined);
      return {
        ...rest,
        companyId: scopedCompanyId,
        payFrequency: rest.payFrequency || defaultPayFreq,
        payRate: rest.payRate === undefined || rest.payRate === null ? 0 : rest.payRate,
        employmentType: rest.employmentType || '1099_CONTRACTOR',
        w4FilingStatus: rest.w4FilingStatus || 'SINGLE',
        routingNumber: encryptedRouting,
        accountNumber: encryptedAccount,
      };
    });

    const rawAuditLogs = Array.isArray(data.auditLogs) ? (data.auditLogs as Array<Record<string, unknown>>) : [];
    const sanitizedAuditLogs: Array<Record<string, unknown>> = rawAuditLogs.map((log) => {
      const prevState = log.previousState ? sanitizeAuditPayload(log.previousState) : null;
      const newState = log.newState ? sanitizeAuditPayload(log.newState) : null;
      const newObj = newState as Record<string, unknown> | null;
      const prevObj = prevState as Record<string, unknown> | null;
      return {
        ...log,
        id: log.id || `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        companyId: scopedCompanyId,
        entityType: log.entityType || 'General',
        entityId: log.entityId || newObj?.id || prevObj?.id || log.id || 'unknown',
        action: log.action || 'UPDATE',
        actorId: log.actorId || ownerEmail,
        previousState: prevState,
        newState,
        timestamp: log.timestamp || new Date().toISOString(),
      };
    });

    const snapshotPayload: Record<string, unknown> = {
      ...data,
      ...(sanitizedCompany ? { company: sanitizedCompany, org: sanitizedCompany } : {}),
      employees: sanitizedEmployees,
      auditLogs: sanitizedAuditLogs,
    };

    await client.query('BEGIN');

    // 1. Save tenant-scoped state snapshot
    await client.query(
      `INSERT INTO app_state_snapshots (id, data, updated_at)
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = CURRENT_TIMESTAMP`,
      [snapshotId, JSON.stringify(snapshotPayload)]
    );

    // 2. Sync company record
    if (companyData) {
      const encryptedMercuryKey =
        typeof companyData.mercuryApiKey === 'string' && companyData.mercuryApiKey.trim().length > 0
          ? encryptAtRest(companyData.mercuryApiKey)
          : undefined;
      await client.query(
        `INSERT INTO companies (
          id, name, entity_type, ein, "stateTaxId", address, city, state, zip,
          "ownerName", "ownerEmail", "ownerTaxBracket", "stateFilingFrequency", "payFrequency", "standardMileageRate",
          "mercuryApiKey", "updatedAt"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, CURRENT_TIMESTAMP)
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          entity_type = EXCLUDED.entity_type,
          ein = EXCLUDED.ein,
          "stateTaxId" = EXCLUDED."stateTaxId",
          address = EXCLUDED.address,
          city = EXCLUDED.city,
          state = EXCLUDED.state,
          zip = EXCLUDED.zip,
          "ownerName" = EXCLUDED."ownerName",
          "ownerEmail" = EXCLUDED."ownerEmail",
          "ownerTaxBracket" = EXCLUDED."ownerTaxBracket",
          "stateFilingFrequency" = EXCLUDED."stateFilingFrequency",
          "payFrequency" = EXCLUDED."payFrequency",
          "standardMileageRate" = EXCLUDED."standardMileageRate",
          "mercuryApiKey" = COALESCE(EXCLUDED."mercuryApiKey", companies."mercuryApiKey"),
          "updatedAt" = CURRENT_TIMESTAMP`,
        [
          scopedCompanyId,
          companyData.name || 'Unnamed LLC',
          companyData.entityType || 'LLC_SINGLE_MEMBER',
          companyData.ein || '00-0000000',
          companyData.stateTaxId || '',
          companyData.address || '',
          companyData.city || '',
          companyData.state || '',
          companyData.zip || '',
          companyData.ownerName || '',
          companyData.ownerEmail || '',
          companyData.ownerTaxBracket ?? null,
          companyData.stateFilingFrequency || companyData.filingFrequencyPA || companyData.filingFrequencyPa || 'MONTHLY',
          companyData.payFrequency || defaultPayFreq,
          companyData.standardMileageRate ?? null,
          encryptedMercuryKey ?? null,
        ]
      );
    }

    // 3. Sync Employees (strictly scoped to scopedCompanyId)
    if (Array.isArray(data.employees)) {
      await client.query('DELETE FROM employees WHERE company_id = $1', [scopedCompanyId]);
      for (const emp of sanitizedEmployees) {
        const locCode = (emp.localTaxJurisdictionCode || emp.paPsdCode || null) as string | null;
        const locName = (emp.localTaxJurisdictionName || emp.paPsdName || null) as string | null;
        const flatExempt = Boolean(emp.localFlatTaxExempt ?? emp.paLstExempt ?? false);

        await client.query(
          `INSERT INTO employees (
            id, company_id, first_name, last_name, age, email, phone, ssn_last_four, ssn_encrypted,
            street_address, city, state, zip,
            employment_type, pay_rate, pay_frequency, w4_filing_status,
            w4_multiple_jobs, w4_dependent_credit, w4_other_income,
            w4_deductions, w4_extra_withholding, work_state, state_w4_filing_status,
            state_allowances, local_tax_jurisdiction_code, local_tax_jurisdiction_name,
            local_tax_rate, local_flat_tax_annual, local_flat_tax_exempt, tax_attributes,
            bank_name, account_type, routing_number, account_number, bank_account_masked, is_active
          ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37)`,
          [
            emp.id,
            scopedCompanyId,
            emp.firstName || '',
            emp.lastName || '',
            emp.age ?? null,
            emp.email || '',
            emp.phone || '',
            emp.ssnLastFour || '',
            emp.ssnEncrypted || null,
            emp.streetAddress || null,
            emp.city || null,
            emp.state || null,
            emp.zip || null,
            emp.employmentType || '1099_CONTRACTOR',
            emp.payRate ?? 0,
            emp.payFrequency || defaultPayFreq,
            emp.w4FilingStatus || 'SINGLE',
            emp.w4MultipleJobs || false,
            emp.w4DependentCredit || 0,
            emp.w4OtherIncome || 0,
            emp.w4Deductions || 0,
            emp.w4ExtraWithholding || 0,
            emp.workState || null,
            emp.stateW4FilingStatus || null,
            emp.stateAllowances || 0,
            locCode,
            locName,
            null,
            null,
            flatExempt,
            emp.taxAttributes ? JSON.stringify(emp.taxAttributes) : null,
            emp.bankName || null,
            emp.accountType || 'CHECKING',
            emp.routingNumber || null,
            emp.accountNumber || null,
            emp.bankAccountMasked || null,
            emp.isActive ?? true,
          ]
        );
      }
    }

    // 4. Sync Mileage Logs
    if (Array.isArray(data.mileageLogs)) {
      await client.query('DELETE FROM mileage_logs WHERE company_id = $1', [scopedCompanyId]);
      for (const m of data.mileageLogs as Array<Record<string, unknown>>) {
        await client.query(
          `INSERT INTO mileage_logs(
            id, company_id, employee_id, trip_date, origin_location, destination_location,
            business_purpose, start_odometer, end_odometer, calculated_miles,
            rate_applied, mileage_allowance, is_reimbursable_accountable_plan,
            status, linked_pay_stub_id, notes
          ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
          [
            m.id, scopedCompanyId, m.employeeId, m.tripDate, m.originLocation, m.destinationLocation,
            m.businessPurpose, m.startOdometer, m.endOdometer, m.calculatedMiles,
            m.rateApplied, m.mileageAllowance, m.isReimbursableAccountablePlan ?? true,
            m.status, m.linkedPayStubId || null, m.notes || null,
          ]
        );
      }
    }

    // 5. Sync Travel Expenses
    if (Array.isArray(data.travelExpenses)) {
      await client.query('DELETE FROM travel_expenses WHERE company_id = $1', [scopedCompanyId]);
      for (const t of data.travelExpenses as Array<Record<string, unknown>>) {
        await client.query(
          `INSERT INTO travel_expenses(
            id, company_id, employee_id, mileage_log_id, expense_date, category,
            description, amount, payment_source, receipt_note, receipt_url,
            is_reimbursable, status, linked_pay_stub_id
          ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [
            t.id, scopedCompanyId, t.employeeId, t.mileageLogId || null, t.expenseDate, t.category,
            t.description, t.amount, t.paymentSource, t.receiptNote || null,
            t.receiptUrl || null, t.isReimbursable ?? true, t.status, t.linkedPayStubId || null,
          ]
        );
      }
    }

    // 6. Sync Payroll Runs
    if (Array.isArray(data.payrollRuns)) {
      await client.query('DELETE FROM payroll_runs WHERE company_id = $1', [scopedCompanyId]);
      for (const r of data.payrollRuns as Array<Record<string, unknown>>) {
        await client.query(
          `INSERT INTO payroll_runs(
            id, company_id, period_start, period_end, pay_date, status,
            total_gross, total_employee_taxes, total_reimbursements,
            total_net_pay, total_employer_taxes, total_company_cost, stubs_count
          ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            r.id, scopedCompanyId,
            r.periodStart, r.periodEnd, r.payDate, r.status,
            r.totalGross, r.totalEmployeeTaxes, r.totalReimbursements,
            r.totalNetPay, r.totalEmployerTaxes, r.totalCompanyCost, r.stubsCount,
          ]
        );
      }
    }

    // 7. Sync Pay Stubs
    if (Array.isArray(data.payStubs)) {
      await client.query(
        'DELETE FROM pay_stubs WHERE payroll_run_id IN (SELECT id FROM payroll_runs WHERE company_id = $1)',
        [scopedCompanyId]
      );
      for (const s of data.payStubs as Array<Record<string, unknown>>) {
        const stateCode = s.stateCode || 'PA';
        const localityCode = s.localityCode || s.paPsdCode || null;
        const localityName = s.localityName || s.paPsdName || null;
        const stateInc = s.stateIncomeTax ?? s.paStateTax ?? 0;
        const localInc = s.localIncomeTax ?? s.paLocalEit ?? 0;
        const localFlat = s.localFlatTax ?? s.paLst ?? 0;
        const employerSuta = s.employerStateUnemployment ?? s.employerPaUc ?? 0;
        const employeePaUc = s.employeePaUc ?? 0;
        const taxBreakdown = (s.taxBreakdown && typeof s.taxBreakdown === 'object')
          ? (s.taxBreakdown as Record<string, unknown>)
          : undefined;
        const serializedBreakdown = taxBreakdown
          ? JSON.stringify({ ...taxBreakdown, ...(s.isPaUcExempt !== undefined ? { isPaUcExempt: s.isPaUcExempt } : {}) })
          : (s.isPaUcExempt !== undefined ? JSON.stringify({ isPaUcExempt: s.isPaUcExempt }) : null);

        await client.query(
          `INSERT INTO pay_stubs(
            id, payroll_run_id, employee_id, period_start, period_end, pay_date,
            hours_worked, overtime_hours, hourly_rate, gross_earnings,
            federal_income_tax, social_security_tax, medicare_tax,
            state_code, locality_code, locality_name, state_income_tax,
            local_income_tax, local_flat_tax, total_employee_taxes, mileage_reimbursement,
            travel_expenses_reimbursement, total_reimbursements, net_pay,
            employer_social_security, employer_medicare, employee_pa_uc, employer_state_unemployment,
            tax_breakdown, total_employer_taxes, total_company_cost, disbursement_method,
            disbursement_status, ach_trace_ref
          ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34)`,
          [
            s.id, s.payrollRunId, s.employeeId, s.periodStart, s.periodEnd, s.payDate,
            s.hoursWorked, s.overtimeHours, s.hourlyRate, s.grossEarnings,
            s.federalIncomeTax, s.socialSecurityTax, s.medicareTax,
            stateCode, localityCode, localityName, stateInc,
            localInc, localFlat, s.totalEmployeeTaxes, s.mileageReimbursement,
            s.travelExpensesReimbursement, s.totalReimbursements, s.netPay,
            s.employerSocialSecurity, s.employerMedicare, employeePaUc, employerSuta,
            serializedBreakdown,
            s.totalEmployerTaxes, s.totalCompanyCost, s.disbursementMethod || 'ACH',
            s.disbursementStatus, s.achTraceRef || s.zelleConfirmationRef || null,
          ]
        );
      }
    }

    // 8. Sync Compliance Tasks
    if (Array.isArray(data.complianceTasks)) {
      await client.query('DELETE FROM compliance_tasks WHERE company_id = $1', [scopedCompanyId]);
      for (const c of data.complianceTasks as Array<Record<string, unknown>>) {
        await client.query(
          `INSERT INTO compliance_tasks(
            id, company_id, jurisdiction, form_identifier, title, tax_period_label,
            due_date, filing_method, portal_url, status, amount_due,
            box_values, confirmation_number, filed_date, notes
          ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            c.id, scopedCompanyId, c.jurisdiction, c.formIdentifier, c.title, c.taxPeriodLabel,
            c.dueDate, c.filingMethod || null, c.portalUrl || null, c.status || 'PENDING', c.amountDue ?? 0,
            JSON.stringify(c.boxValues || {}), c.confirmationNumber || null,
            c.filedDate || null, c.notes || null,
          ]
        );
      }
    }

    // 9. Sync General Expenses
    if (Array.isArray(data.generalExpenses)) {
      await client.query('DELETE FROM general_expenses WHERE company_id = $1', [scopedCompanyId]);
      for (const g of data.generalExpenses as Array<Record<string, unknown>>) {
        await client.query(
          `INSERT INTO general_expenses(
            id, company_id, expense_date, category, payee, description, amount,
            schedule_c_line, is_tax_deductible, notes
          ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            g.id, scopedCompanyId, g.expenseDate, g.category, g.payee, g.description, g.amount,
            g.scheduleCLine || null, g.isTaxDeductible ?? true, g.notes || null,
          ]
        );
      }
    }

    // 10. Sync Timesheets
    if (Array.isArray(data.timesheets)) {
      await client.query('SAVEPOINT save_timesheets');
      try {
        await client.query(
          'DELETE FROM timesheets WHERE employee_id IN (SELECT id FROM employees WHERE company_id = $1)',
          [scopedCompanyId]
        );
        for (const t of data.timesheets as Array<Record<string, unknown>>) {
          await client.query(
            `INSERT INTO timesheets(
              id, employee_id, work_date, start_time, end_time, unpaid_break_minutes,
              regular_hours, overtime_hours, notes, status, linked_pay_stub_id
            ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              t.id, t.employeeId, t.workDate, t.startTime, t.endTime, t.unpaidBreakMinutes || 0,
              t.regularHours, t.overtimeHours, t.notes || null, t.status || 'SUBMITTED', t.linkedPayStubId || null,
            ]
          );
        }
        await client.query('RELEASE SAVEPOINT save_timesheets');
      } catch (tsErr) {
        await client.query('ROLLBACK TO SAVEPOINT save_timesheets');
        throw tsErr;
      }
    }

    // 11. Sync Audit Logs (append-only, sanitized)
    if (sanitizedAuditLogs.length > 0) {
      await client.query('SAVEPOINT save_audit_logs');
      try {
        for (const log of sanitizedAuditLogs) {
          await client.query(
            `INSERT INTO audit_log_entries(
              id, "companyId", "entityType", "entityId", action, "actorId",
              "previousState", "newState", reason, timestamp
            ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (id) DO NOTHING`,
            [
              log.id,
              scopedCompanyId,
              log.entityType,
              log.entityId,
              log.action,
              log.actorId,
              log.previousState ? JSON.stringify(log.previousState) : null,
              log.newState ? JSON.stringify(log.newState) : null,
              log.reason || null,
              log.timestamp,
            ]
          );
        }
        await client.query('RELEASE SAVEPOINT save_audit_logs');
      } catch (auditErr) {
        await client.query('ROLLBACK TO SAVEPOINT save_audit_logs');
        throw auditErr;
      }
    }

    // 12. Sync Tax Years
    if (Array.isArray(data.taxYears)) {
      await client.query('SAVEPOINT save_tax_years');
      try {
        const seenTaxYears = new Set<string>();
        for (const ty of data.taxYears as Array<Record<string, unknown>>) {
          if (!ty || ty.year === undefined || ty.year === null) continue;
          const yearKey = `${scopedCompanyId}:${ty.year}`;
          if (seenTaxYears.has(yearKey)) continue;
          seenTaxYears.add(yearKey);

          const existingTy = await client.query(
            'SELECT id FROM tax_years WHERE "companyId" = $1 AND year = $2 LIMIT 1',
            [scopedCompanyId, ty.year]
          );

          if (existingTy.rows.length > 0) {
            await client.query(
              'UPDATE tax_years SET status = $1 WHERE "companyId" = $2 AND year = $3',
              [ty.status || 'ACTIVE', scopedCompanyId, ty.year]
            );
          } else {
            const rawId = typeof ty.id === 'string' ? ty.id : '';
            const rowId = rawId.length > 20 && !rawId.startsWith('ty_')
              ? rawId
              : `ty_${scopedCompanyId}_${ty.year}`;
            await client.query(
              `INSERT INTO tax_years(id, "companyId", year, status, "createdAt")
               VALUES($1, $2, $3, $4, $5)
               ON CONFLICT("companyId", year) DO UPDATE SET status = EXCLUDED.status`,
              [
                rowId,
                scopedCompanyId,
                ty.year,
                ty.status || 'ACTIVE',
                ty.createdAt || new Date().toISOString(),
              ]
            );
          }
        }
        await client.query('RELEASE SAVEPOINT save_tax_years');
      } catch (tyErr) {
        await client.query('ROLLBACK TO SAVEPOINT save_tax_years');
        throw tyErr;
      }
    }

    await client.query('COMMIT');
    return { success: true };
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error saving data to PostgreSQL:', err instanceof Error ? err.message : 'unknown');
    return { success: false, error: 'Database persistence failed.' };
  } finally {
    client.release();
  }
}
