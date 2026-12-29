/**
 * Integer-cent currency arithmetic helpers with finiteness and overflow guards.
 */

const MAX_SAFE_DOLLARS = Number.MAX_SAFE_INTEGER / 100;

/**
 * Converts a finite dollar amount to rounded integer cents.
 * Throws if the value is non-finite or overflows safe integer range.
 */
export function toCents(amount: number, label = 'amount'): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new Error(`Invalid ${label}: must be a finite number.`);
  }
  if (Math.abs(amount) > MAX_SAFE_DOLLARS) {
    throw new Error(`Invalid ${label}: exceeds safe monetary range.`);
  }
  return Math.round((amount + Number.EPSILON * Math.sign(amount)) * 100);
}

/**
 * Converts integer cents back to dollars with 2-decimal precision.
 */
export function fromCents(cents: number): number {
  if (!Number.isSafeInteger(cents)) {
    throw new Error('Invalid cent amount: must be a safe integer.');
  }
  return cents / 100;
}

/**
 * Asserts a numeric value is finite and strictly positive (optional upper bound).
 */
export function assertPositiveFinite(value: unknown, label = 'amount', max?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${label}: must be a finite number greater than zero.`);
  }
  if (max !== undefined && value > max) {
    throw new Error(`Invalid ${label}: exceeds maximum allowed value.`);
  }
  return value;
}
