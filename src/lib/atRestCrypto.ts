import { encryptString, decryptString } from './tinCrypto';

export const ENC_PREFIX = 'enc:v1:';

export interface DecryptAtRestOptions {
  /**
   * When true, returns non-prefixed legacy plaintext values verbatim.
   * Defaults to false so callers fail closed unless explicitly running a migration/compatibility path.
   */
  allowLegacyPlaintext?: boolean;
  key?: Buffer | string;
}

/**
 * Checks whether a stored string carries the versioned at-rest encryption prefix.
 */
export function isEncryptedAtRest(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

/**
 * Encrypts a non-empty string with AES-256-GCM and prefixes it with `enc:v1:`.
 * Already-encrypted values are returned unchanged.
 */
export function encryptAtRest(value: string | null | undefined, key?: Buffer | string): string | null {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (isEncryptedAtRest(trimmed)) return trimmed;
  return `${ENC_PREFIX}${encryptString(trimmed, key)}`;
}

/**
 * Decrypts an `enc:v1:`-prefixed string stored at rest.
 * Fails closed (returns undefined) on invalid ciphertext or unprefixed values unless allowLegacyPlaintext is true.
 */
export function decryptAtRest(
  value: string | null | undefined,
  options?: DecryptAtRestOptions
): string | undefined {
  if (!value || typeof value !== 'string') return undefined;
  if (!isEncryptedAtRest(value)) {
    return options?.allowLegacyPlaintext ? value : undefined;
  }
  try {
    return decryptString(value.slice(ENC_PREFIX.length), options?.key);
  } catch {
    return undefined;
  }
}

/**
 * Masks a bank account number (showing only last 4 digits). Handles encrypted values without exposing ciphertext.
 */
export function maskBankAccount(value: string | null | undefined, options?: DecryptAtRestOptions): string | undefined {
  if (!value || typeof value !== 'string') return undefined;
  const plain = isEncryptedAtRest(value) ? decryptAtRest(value, options) : value;
  if (!plain) return '••••';
  const digits = plain.replace(/\D/g, '');
  if (digits.length < 4) return '••••';
  return `••••${digits.slice(-4)}`;
}

/**
 * Masks an ABA routing number (showing only last 4 digits). Handles encrypted values without exposing ciphertext.
 */
export function maskRoutingNumber(value: string | null | undefined, options?: DecryptAtRestOptions): string | undefined {
  if (!value || typeof value !== 'string') return undefined;
  const plain = isEncryptedAtRest(value) ? decryptAtRest(value, options) : value;
  if (!plain) return '•••••';
  const digits = plain.replace(/\D/g, '');
  if (digits.length < 4) return '•••••';
  return `•••••${digits.slice(-4)}`;
}
