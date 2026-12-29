import { ExtractedReceiptResult, GeneralExpenseCategory, ReceiptOcrField } from '../../types';
import { logInfo, logWarn } from '../../lib/logger';
import { KNOWN_MERCHANT_RULES, SCHEDULE_C_LINE_MAP, CATEGORY_KEYWORDS } from './ocrRules';

/**
 * Parses numeric currency strings with 2 decimal digits precision.
 */
function parseAmount(valStr: string): number | null {
  const trimmed = valStr.trim();
  const isNegative = trimmed.startsWith('-') || trimmed.endsWith('-') || /^\(.*\)$/.test(trimmed);
  const cleaned = trimmed.replace(/[^0-9.]/g, '');
  const num = parseFloat(cleaned);
  if (isNaN(num)) return null;
  const rounded = Math.round(num * 100) / 100;
  return isNegative ? -rounded : rounded;
}

/**
 * Extracts a normalized YYYY-MM-DD date from receipt lines.
 */
function extractDate(lines: string[]): ReceiptOcrField<string> {
  const isoPattern = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/;
  const usPattern = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/;
  const monthMap: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
  const writtenPattern = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i;

  for (const line of lines) {
    const writtenMatch = line.match(writtenPattern);
    if (writtenMatch) {
      const month = monthMap[writtenMatch[1].toLowerCase().slice(0, 3)];
      const day = writtenMatch[2].padStart(2, '0');
      return { value: `${writtenMatch[3]}-${month}-${day}`, rawText: line.trim(), confidence: 'high' };
    }
    const isoMatch = line.match(isoPattern);
    if (isoMatch) {
      return { value: `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`, rawText: line.trim(), confidence: 'high' };
    }
    const usMatch = line.match(usPattern);
    if (usMatch) {
      const year = usMatch[3].length === 2 ? `20${usMatch[3]}` : usMatch[3];
      return { value: `${year}-${usMatch[1].padStart(2, '0')}-${usMatch[2].padStart(2, '0')}`, rawText: line.trim(), confidence: 'high' };
    }
  }
  return { value: null, confidence: 'low' };
}

/**
 * Locates key financial figures (subtotal, tax, total) from lines.
 */
function extractAmounts(lines: string[]): { total: ReceiptOcrField<number>; subtotal?: ReceiptOcrField<number>; tax?: ReceiptOcrField<number> } {
  let totalVal: number | null = null;
  let subtotalVal: number | null = null;
  let taxVal: number | null = null;
  const numRegex = /[-$]?\s*(\d+[.,]\d{2,3})(-)?/;
  const candidateAmounts: number[] = [];

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    // Ignore lines that represent item counts, change, or barcode figures
    if (/change\s+0\.00|total\s*items|total\s*qty|total\s*quantity/i.test(line)) {
      continue;
    }
    const match = line.match(numRegex);
    if (!match) continue;

    const cleaned = match[1].replace(/[^0-9.]/g, '');
    let num = parseFloat(cleaned);
    if (isNaN(num)) continue;
    num = Math.round(num * 100) / 100;

    candidateAmounts.push(num);

    if (!totalVal && /total|balance due|amount paid|amount due|visa|mastercard|amex|credit|debit|rf\b|refund/i.test(line) && !/subtotal|sub-total|tax/i.test(line)) {
      totalVal = num;
    } else if (!subtotalVal && /subtotal|sub-total|sub total/i.test(line)) {
      subtotalVal = num;
    } else if (!taxVal && /tax|sales tax|vat/i.test(line)) {
      taxVal = num;
    }
  }

  // Cross-reconciliation: If subtotal and tax are present, verify if their sum matches an amount on the receipt
  if (subtotalVal !== null && taxVal !== null) {
    const expected = Math.round((subtotalVal + taxVal) * 100) / 100;
    if (candidateAmounts.includes(expected)) {
      totalVal = expected;
    } else if (totalVal === null) {
      totalVal = expected;
    }
  }

  // Fallback: If totalVal was not identified by keyword, but amounts exist, pick the highest amount
  if (totalVal === null && candidateAmounts.length > 0) {
    totalVal = Math.max(...candidateAmounts);
  }

  return {
    total: { value: totalVal, confidence: totalVal !== null ? 'high' : 'low' },
    subtotal: subtotalVal !== null ? { value: subtotalVal, confidence: 'high' } : undefined,
    tax: taxVal !== null ? { value: taxVal, confidence: 'high' } : undefined,
  };
}

/**
 * Extracts merchant/vendor from receipt text and header.
 */
function extractVendor(lines: string[]): { vendor: ReceiptOcrField<string>; matchedRuleCategory?: GeneralExpenseCategory } {
  // First, check full receipt text for known merchant aliases with word-boundary matching
  const fullTextUpper = lines.join('\n').toUpperCase();
  for (const rule of KNOWN_MERCHANT_RULES) {
    for (const alias of rule.aliases) {
      const escaped = alias.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
      const pattern = new RegExp(`(^|[^a-zA-Z0-9])${escaped}([^a-zA-Z0-9]|$)`, 'i');
      if (pattern.test(fullTextUpper)) {
        return {
          vendor: { value: rule.name, rawText: alias, confidence: 'high' },
          matchedRuleCategory: rule.category,
        };
      }
    }
  }

  // Second, examine top 10 header lines, filtering out noise, symbols, and receipt boilerplate terms
  const headerLines = lines.slice(0, 10);
  const boilerplateRegex = /invoice|receipt|order|return|refund|cashier|customer|member|terminal|transaction|subtotal|total|balance due|change|items|visa|mastercard|amex|entry:?|approved|auth\b|welcome|store\s*#|reg:\s*\d+/i;

  for (const line of headerLines) {
    const cleaned = line.trim().replace(/^[^a-zA-Z0-9]+/, '');
    const letterCount = cleaned.replace(/[^a-zA-Z]/g, '').length;
    const hasVowel = /[aeiouy]/i.test(cleaned);
    const nonSymbolLength = cleaned.replace(/[^a-zA-Z0-9\s]/g, '').length;
    const ratio = nonSymbolLength / Math.max(1, cleaned.length);

    if (
      letterCount >= 3 &&
      hasVowel &&
      ratio > 0.6 &&
      !boilerplateRegex.test(cleaned) &&
      !/^\d+$/.test(cleaned) &&
      !/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(cleaned)
    ) {
      return { vendor: { value: cleaned, rawText: cleaned, confidence: 'medium' } };
    }
  }

  return { vendor: { value: null, confidence: 'low' } };
}

/**
 * Recommends Schedule C category and line based on vendor and keywords.
 */
function suggestCategory(vendorName: string | null, fullText: string, ruleCategory?: GeneralExpenseCategory): {
  category: ReceiptOcrField<GeneralExpenseCategory>;
  scheduleCLine: ReceiptOcrField<string>;
} {
  if (ruleCategory) {
    const lineInfo = SCHEDULE_C_LINE_MAP[ruleCategory];
    return {
      category: { value: ruleCategory, confidence: 'high' },
      scheduleCLine: { value: `${lineInfo.line} (${lineInfo.description})`, confidence: 'high' },
    };
  }
  const lowerText = `${vendorName ?? ''} ${fullText}`.toLowerCase();
  for (const [cat, keywords] of Object.entries(CATEGORY_KEYWORDS) as [GeneralExpenseCategory, string[]][]) {
    if (keywords.some((kw) => lowerText.includes(kw))) {
      const lineInfo = SCHEDULE_C_LINE_MAP[cat];
      return {
        category: { value: cat, confidence: 'medium' },
        scheduleCLine: { value: `${lineInfo.line} (${lineInfo.description})`, confidence: 'medium' },
      };
    }
  }
  return {
    category: { value: 'OTHER', confidence: 'low' },
    scheduleCLine: { value: 'Line 27a (Other expenses)', confidence: 'low' },
  };
}

/**
 * Parses raw receipt OCR text into structured expense fields.
 * Always returns with status: 'unconfirmed' per AGENTS.md safety rules.
 *
 * @param rawText - Plain text extracted by OCR engine
 * @param options - Optional file metadata (name, url)
 * @returns ExtractedReceiptResult with detected fields and confidence ratings
 */
export function parseReceiptText(
  rawText: string,
  options?: { fileName?: string; fileUrl?: string }
): ExtractedReceiptResult {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const dateField = extractDate(lines);
  const amounts = extractAmounts(lines);
  const { vendor, matchedRuleCategory } = extractVendor(lines);
  const { category, scheduleCLine } = suggestCategory(vendor.value, rawText, matchedRuleCategory);
  const isRefund = /return|refund/i.test(rawText);
  const notes = isRefund ? 'Detected receipt return/refund' : undefined;

  return {
    scanId: `scan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    status: 'unconfirmed',
    vendor,
    date: dateField,
    totalAmount: amounts.total,
    subtotal: amounts.subtotal,
    taxAmount: amounts.tax,
    suggestedCategory: category,
    suggestedScheduleCLine: scheduleCLine,
    receiptFileName: options?.fileName,
    receiptFileUrl: options?.fileUrl,
    rawExtractedText: rawText,
    notes,
    createdAt: new Date().toISOString(),
  };
}

const MAX_RECEIPT_BYTES = 10 * 1024 * 1024; // 10 MB
const OCR_TIMEOUT_MS = 15_000;
const ALLOWED_IMAGE_DATA_URL = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/;

function hasValidImageMagicBytes(buffer: Buffer, mimeSubtype?: string): boolean {
  if (buffer.length < 12) return false;
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebp =
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (mimeSubtype === 'png') return isPng;
  if (mimeSubtype === 'jpeg') return isJpeg;
  if (mimeSubtype === 'webp') return isWebp;
  return isPng || isJpeg || isWebp;
}

function decodeAndValidateImageBuffer(payload: { fileUrl?: string; base64Data?: string }): Buffer {
  if (payload.fileUrl !== undefined && payload.fileUrl !== '') {
    const match = payload.fileUrl.match(ALLOWED_IMAGE_DATA_URL);
    if (!match) {
      throw new Error('Invalid fileUrl: only data:image/(png|jpeg|webp);base64,... URIs are allowed.');
    }
    const mimeSubtype = match[1];
    const b64Body = match[2].replace(/\s+/g, '');
    const estimatedBytes = Math.floor((b64Body.length * 3) / 4);
    if (estimatedBytes > MAX_RECEIPT_BYTES) {
      throw new Error('Receipt image exceeds maximum allowed size of 10MB.');
    }
    const buffer = Buffer.from(b64Body, 'base64');
    if (buffer.length === 0 || buffer.length > MAX_RECEIPT_BYTES) {
      throw new Error('Receipt image decoded size is invalid or exceeds 10MB.');
    }
    if (!hasValidImageMagicBytes(buffer, mimeSubtype)) {
      throw new Error('Receipt image bytes do not match the declared image MIME type.');
    }
    return buffer;
  }

  if (payload.base64Data) {
    const b64Body = payload.base64Data.replace(/\s+/g, '');
    const estimatedBytes = Math.floor((b64Body.length * 3) / 4);
    if (estimatedBytes > MAX_RECEIPT_BYTES) {
      throw new Error('Receipt image exceeds maximum allowed size of 10MB.');
    }
    const buffer = Buffer.from(b64Body, 'base64');
    if (buffer.length === 0 || buffer.length > MAX_RECEIPT_BYTES) {
      throw new Error('Receipt image decoded size is invalid or exceeds 10MB.');
    }
    if (!hasValidImageMagicBytes(buffer)) {
      throw new Error('Receipt image bytes do not match a supported format (PNG, JPEG, WebP).');
    }
    return buffer;
  }

  throw new Error('No image bytes provided for OCR processing.');
}

async function recognizeWithTimeout(buffer: Buffer, timeoutMs: number): Promise<string> {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('eng');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('OCR processing timed out.')), timeoutMs);
    });
    const ret = await Promise.race([worker.recognize(buffer), timeoutPromise]);
    return ret.data.text;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      await worker.terminate();
    } catch (terminateErr) {
      logWarn('Failed to terminate OCR worker cleanly', { error: terminateErr });
    }
  }
}

/**
 * Asynchronously processes receipt scan payloads from client uploads.
 * Only validated base64 image data URIs (png/jpeg/webp, <=10MB) or raw base64/text are accepted
 * to prevent SSRF and local file reads.
 *
 * @param payload - Scan payload containing rawText, base64Data, or validated data:image URI
 * @returns Promise resolving to ExtractedReceiptResult
 */
export async function processReceiptScan(payload: {
  rawText?: string;
  base64Data?: string;
  fileName?: string;
  fileUrl?: string;
}): Promise<ExtractedReceiptResult> {
  let text = payload.rawText || '';

  // Always reject disallowed fileUrl schemes/paths even if rawText is supplied
  if (payload.fileUrl !== undefined && payload.fileUrl !== '' && !ALLOWED_IMAGE_DATA_URL.test(payload.fileUrl)) {
    throw new Error('Invalid fileUrl: only data:image/(png|jpeg|webp);base64,... URIs are allowed.');
  }

  if (!text) {
    const isImage =
      Boolean(payload.fileUrl) ||
      Boolean(payload.fileName && /\.(png|jpe?g|webp)$/i.test(payload.fileName));

    if (isImage) {
      const imageBuffer = decodeAndValidateImageBuffer(payload);
      text = await recognizeWithTimeout(imageBuffer, OCR_TIMEOUT_MS);
    } else if (payload.base64Data) {
      const b64Body = payload.base64Data.replace(/\s+/g, '');
      const estimatedBytes = Math.floor((b64Body.length * 3) / 4);
      if (estimatedBytes > MAX_RECEIPT_BYTES) {
        throw new Error('Receipt text payload exceeds maximum allowed size of 10MB.');
      }
      const buffer = Buffer.from(b64Body, 'base64');
      text = buffer.toString('utf-8');
    }
  }

  logInfo('Processing receipt OCR scan', { fileName: payload.fileName, textLength: text.length });
  return parseReceiptText(text, { fileName: payload.fileName, fileUrl: payload.fileUrl });
}
