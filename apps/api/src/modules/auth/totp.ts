import { createHmac, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30_000;
const DIGITS = 6;
/** Steps either side of now that are accepted, for clocks that differ a little. */
const DRIFT = 1;

export function base32(bytes: Uint8Array): string {
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) ?? [])
    .map((five) => ALPHABET[Number.parseInt(five.padEnd(5, '0'), 2)])
    .join('');
}

export const stepAt = (now: number): number => Math.floor(now / STEP_MS);

/** RFC 6238 with the settings every authenticator app supports: SHA-1, six digits, 30 seconds. */
export function totp(secret: Uint8Array, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = mac.at(-1)! & 0xf;
  const number = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(number).padStart(DIGITS, '0');
}

/** The step a code belongs to, or null if it is wrong. */
export function matchingStep(secret: Uint8Array, code: string, now: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  let found: number | null = null;
  for (let step = stepAt(now) - DRIFT; step <= stepAt(now) + DRIFT; step++)
    if (timingSafeEqual(Buffer.from(totp(secret, step)), Buffer.from(code))) found = step;
  return found;
}

/** What the QR code holds. */
export function otpauthUri(secret: Uint8Array, email: string): string {
  const issuer = 'XAUUSD desk';
  const query = new URLSearchParams({ secret: base32(secret), issuer }).toString();
  // Some apps show a plus sign instead of a space.
  return `otpauth://totp/${encodeURIComponent(`${issuer}:${email}`)}?${query.replaceAll('+', '%20')}`;
}
