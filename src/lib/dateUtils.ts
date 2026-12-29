/**
 * Strict UTC/date-only YYYY-MM-DD parsing and arithmetic utilities.
 * Prevents local-timezone day shifts, impossible calendar dates, and silent "today" fallbacks.
 */

export interface DateParts {
  year: number;
  month: number; // 1-12
  day: number;   // 1-31
}

/**
 * Validates that (year, month, day) represents a real Gregorian calendar date.
 */
export function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Parses a strict YYYY-MM-DD string (or ISO timestamp starting with YYYY-MM-DDT) into validated parts.
 * Returns null if format or calendar date is invalid.
 */
export function parseStrictIsoDate(input: string | null | undefined): DateParts | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isRealCalendarDate(year, month, day)) return null;
  return { year, month, day };
}

/**
 * Parses a strict YYYY-MM-DD string and returns a UTC Date at 00:00:00.000Z, or throws.
 */
export function requireStrictIsoDate(input: string | null | undefined, label = 'date'): DateParts {
  const parts = parseStrictIsoDate(input);
  if (!parts) {
    throw new Error(`Invalid ${label}: expected valid YYYY-MM-DD date.`);
  }
  return parts;
}

/**
 * Formats validated date parts as YYYY-MM-DD.
 */
export function formatIsoDateParts(parts: DateParts): string {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/**
 * Adds integer days to a strict YYYY-MM-DD date string using UTC arithmetic (no DST/TZ drift).
 */
export function addDaysUtc(dateStr: string, days: number): string {
  if (!Number.isInteger(days)) {
    throw new Error('days must be an integer');
  }
  const parts = requireStrictIsoDate(dateStr, 'date');
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return formatIsoDateParts({
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  });
}
