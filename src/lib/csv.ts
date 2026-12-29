/**
 * Shared CSV escaping and formula-injection neutralization helpers.
 */

const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula injection by prefixing leading =, +, -, @, tab, or CR with '.
 */
export function neutralizeCsvFormula(value: string): string {
  return CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value;
}

/**
 * Formats a value as an RFC 4180 quoted CSV cell with formula-injection neutralization.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  const safe = neutralizeCsvFormula(String(value));
  return `"${safe.replace(/"/g, '""')}"`;
}
