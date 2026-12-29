/**
 * Structured Logger utility for TaxLedger.
 * Provides level-based structured logging for audit and production diagnostics.
 */

export interface LogPayload {
  message: string;
  context?: Record<string, unknown>;
  error?: Error | unknown;
}

/**
 * Formats structured log output as JSON string.
 */

const REDACT_LOG_KEY = /^(ssn|ssnlastfour|ssnlast4|ssnencrypted|tin|tinplain|tinencrypted|ein|routing|routingnumber|account|accountnumber|bankaccount|bankaccountmasked|password|passwordhash|secret|secretkey|encryptionkey|mercuryapikey|apikey|token|rawtoken|tokenhash|accesstoken|refreshtoken|reseturl|inviteurl|cookie|setcookie|authorization|certifiedsignature|email|owneremail|phone|address|streetaddress|ipaddress|firstname|lastname|dob|achtraceref)$/i;

const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/g;

function redactString(input: string): string {
  return input
    .replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
    .replace(SSN_PATTERN, '[REDACTED_SSN]');
}

function redactContext(val: unknown, seen = new WeakSet<object>()): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactString(val);
  if (typeof val !== 'object') return val;
  if (seen.has(val)) return '[Circular]';
  seen.add(val);
  if (Array.isArray(val)) return val.map((item) => redactContext(item, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = REDACT_LOG_KEY.test(k) ? '[REDACTED]' : redactContext(v, seen);
  }
  return out;
}

function formatLog(level: string, payload: LogPayload): string {
  const isProd = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  const errorDetails =
    payload.error instanceof Error
      ? {
          error: redactString(payload.error.message),
          ...(!isProd && payload.error.stack ? { stack: redactString(payload.error.stack) } : {}),
        }
      : {};
  const logEntry = {
    timestamp: new Date().toISOString(),
    level,
    message: redactString(payload.message),
    ...(payload.context ? { context: redactContext(payload.context) } : {}),
    ...errorDetails,
  };
  return JSON.stringify(logEntry);
}

/**
 * Log informational messages.
 */
export function logInfo(message: string, context?: Record<string, unknown>): void {
  const formatted = formatLog('INFO', { message, context });
  if (typeof process !== 'undefined' && process.stdout?.write) {
    process.stdout.write(`${formatted}\n`);
  } else {
    console.info(formatted);
  }
}

/**
 * Log warning messages.
 */
export function logWarn(message: string, context?: Record<string, unknown>): void {
  const formatted = formatLog('WARN', { message, context });
  if (typeof process !== 'undefined' && process.stdout?.write) {
    process.stdout.write(`${formatted}\n`);
  } else {
    console.warn(formatted);
  }
}

/**
 * Log error messages.
 */
export function logError(message: string, error?: Error | unknown, context?: Record<string, unknown>): void {
  const formatted = formatLog('ERROR', { message, error, context });
  if (typeof process !== 'undefined' && process.stderr?.write) {
    process.stderr.write(`${formatted}\n`);
  } else {
    console.error(formatted);
  }
}
