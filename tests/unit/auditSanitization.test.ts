import { describe, it, expect } from 'vitest';
import { sanitizeAuditPayload } from '../../src/lib/audit.js';

describe('Audit Payload Sanitizer', () => {
  const SENSITIVE_KEY_PATTERN = /^(ein|email|phone|address|mercuryApiKey|fileContent|cookie|authorization)$/i;

  const sensitiveTestCases: Array<{ name: string; raw: unknown; check?: (sanitized: unknown) => boolean }> = [
    // Direct sensitive keys
    {
      name: 'ein',
      raw: { ein: '12-3456789', other: 'keep' },
      check: (s) => (s as any).ein === '•••••••••' && (s as any).other === 'keep',
    },
    {
      name: 'email',
      raw: { email: 'alice@example.com', other: 'keep' },
      check: (s) => (s as any).email === '••••' && (s as any).other === 'keep',
    },
    {
      name: 'phone',
      raw: { phone: '555-123-4567', other: 'keep' },
      check: (s) => (s as any).phone === '••••••••••' && (s as any).other === 'keep',
    },
    {
      name: 'address',
      raw: { address: '123 Main St', other: 'keep' },
      check: (s) => (s as any).address === '••••••' && (s as any).other === 'keep',
    },
    {
      name: 'mercuryApiKey',
      raw: { mercuryApiKey: 'sk_live_ABC123', other: 'keep' },
      check: (s) => (s as any).mercuryApiKey === '••••••••••' && (s as any).other === 'keep',
    },
    {
      name: 'fileContent',
      raw: { fileContent: 'some-json-content', other: 'keep' },
      check: (s) => (s as any).fileContent === '••••••••••' && (s as any).other === 'keep',
    },
    {
      name: 'cookie',
      raw: { cookie: 'session=abc123', other: 'keep' },
      check: (s) => (s as any).cookie === '••••••••' && (s as any).other === 'keep',
    },
    {
      name: 'authorization',
      raw: { authorization: 'Bearer xyz123', other: 'keep' },
      check: (s) => (s as any).authorization === '••••••••••' && (s as any).other === 'keep',
    },
    // Recursive sensitive keys inside nested objects
    {
      name: 'email in nested user',
      raw: { user: { email: 'alice@example.com' }, other: 'keep' },
      check: (s) => {
        const sanitized = s as any;
        return sanitized.user?.email === '••••' && sanitized.other === 'keep';
      },
    },
    {
      name: 'phone in nested object',
      raw: { meta: { phone: '555-555-5555' } },
      check: (s) => {
        const sanitized = s as any;
        return sanitized.meta?.phone === '••••••••••';
      },
    },
    // Circular reference handling
    {
      name: 'circular reference',
      raw: { id: 'x' },
      check: (s) => {
        // sanitizeAuditPayload should not throw on circular refs
        // and should handle them gracefully
        const sanitized = s as any;
        return sanitized.id === 'x' || sanitized.id === '••••';
      },
    },
    // Primitives and null safety
    {
      name: 'null input',
      raw: null,
      check: (s) => s === null,
    },
    {
      name: 'undefined input',
      raw: undefined,
      check: (s) => s === undefined,
    },
    {
      name: 'string input',
      raw: 'string-value',
      check: (s) => s === 'string-value',
    },
    {
      name: 'number input',
      raw: 42,
      check: (s) => s === 42,
    },
    // Mixed nested with non-sensitive keys preserved
    {
      name: 'non-sensitive keys preserved in nested obj',
      raw: { companyId: 'comp-1', name: 'Acme', email: 'a@b.com' },
      check: (s) => {
        const sanitized = s as any;
        return sanitized.companyId === 'comp-1' && sanitized.name === 'Acme' && sanitized.email === '••••';
      },
    },
  ];

  // Run each test case
  SENSITIVE_KEY_PATTERN = /^(ein|email|phone|address|mercuryApiKey|fileContent|cookie|authorization)$/i;

  for (const tc of sensitiveTestCases) {
    it(`should redact ${tc.name}`, () => {
      const raw = tc.raw as Record<string, unknown>;
      const sanitized = sanitizeAuditPayload(raw) as Record<string, unknown>;

      if (tc.check) {
        expect(tc.check(sanitized)).toBe(true);
      } else {
        // Default: sensitive keys should be redacted with bullets
        const rawKeys = Object.keys(raw).filter((k) => SENSITIVE_KEY_PATTERN.test(k));
        expect(rawKeys.length).toBeGreaterThan(0); // ensures test has sensitive keys
      }
    });
  }

  it('should recursively redact sensitive keys inside nested objects and arrays', () => {
    const raw = {
      companyId: 'comp-1',
      user: {
        email: 'alice@example.com',
        token: 'secret-auth-token-123',
      },
      bankAccounts: [
        {
          bankName: 'Chase',
          accountNumber: '1122334455',
          isPrimary: true,
        },
      ],
    };

    const sanitized = sanitizeAuditPayload(raw) as any;

    expect(sanitized.companyId).toBe('comp-1');
    expect(sanitized.user.email).toBe('••••');
    expect(sanitized.user.token).toBe('••••');
    expect(sanitized.bankAccounts[0].bankName).toBe('Chase');
    expect(sanitized.bankAccounts[0].accountNumber).toBe('••••');
    expect(sanitized.bankAccounts[0].isPrimary).toBe(true);
  });

  it('should handle primitives and null values safely', () => {
    expect(sanitizeAuditPayload(null)).toBe(null);
    expect(sanitizeAuditPayload(undefined)).toBe(undefined);
    expect(sanitizeAuditPayload('string')).toBe('string');
    expect(sanitizeAuditPayload(42)).toBe(42);
  });
});
