import crypto from 'node:crypto';
import { AppError } from './errors.js';

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string | undefined): ParsedSignatureHeader {
  if (!header || typeof header !== 'string') {
    throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
  }

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') {
      const parsed = Number.parseInt(val, 10);
      if (Number.isFinite(parsed)) timestamp = parsed;
    } else if (key === 'v1' && val.length > 0) {
      signatures.push(val.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) {
    throw new AppError(
      401,
      'INVALID_SIGNATURE_FORMAT',
      'X-Signature header must be formatted as t=<unix_seconds>,v1=<hex_hmac_sha256>',
    );
  }

  return { timestamp, signatures };
}

export function computeWebhookSignature(
  secret: string,
  timestampSeconds: number,
  rawBody: Buffer | string,
): string {
  const payload = Buffer.concat([
    Buffer.from(`${timestampSeconds}.`, 'utf8'),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8'),
  ]);
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyWebhookSignature(params: {
  secret: string;
  header: string | undefined;
  rawBody: Buffer;
  toleranceSeconds: number;
  nowMs?: number;
}): { timestamp: number } {
  const { secret, header, rawBody, toleranceSeconds, nowMs = Date.now() } = params;
  if (!secret) {
    throw new AppError(
      500,
      'WEBHOOK_SECRET_NOT_CONFIGURED',
      'PAYMENT_WEBHOOK_SECRET is not configured on the server',
    );
  }

  const parsed = parseSignatureHeader(header);
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - parsed.timestamp) > toleranceSeconds) {
    throw new AppError(
      401,
      'SIGNATURE_EXPIRED',
      'Webhook timestamp is outside the allowed replay tolerance window',
      { tolerance_seconds: toleranceSeconds },
    );
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  let matched = false;
  for (const sig of parsed.signatures) {
    if (!/^[0-9a-f]+$/.test(sig) || sig.length !== expectedHex.length) {
      continue;
    }
    const sigBuf = Buffer.from(sig, 'hex');
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook HMAC-SHA256 signature verification failed');
  }

  return { timestamp: parsed.timestamp };
}

export function sha256Hex(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}
