import { describe, expect, it } from 'vitest';
import { base32, matchingStep, otpauthUri, stepAt, totp } from '../../src/modules/auth/totp.js';

const secret = Buffer.from('12345678901234567890');

describe('authenticator codes', () => {
  // RFC 6238 appendix B, SHA-1, cut to six digits.
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ])('matches the standard at %i seconds', (seconds, code) => {
    expect(totp(secret, stepAt(seconds * 1000))).toBe(code);
  });
  it('accepts one step either side and nothing else', () => {
    const now = 1_800_000_000_000;
    const at = (offset: number) => matchingStep(secret, totp(secret, stepAt(now) + offset), now);
    expect([-2, -1, 0, 1, 2].map(at)).toEqual([
      null,
      stepAt(now) - 1,
      stepAt(now),
      stepAt(now) + 1,
      null,
    ]);
    for (const bad of ['', '12345', '1234567', 'abcdef', '１２３４５６'])
      expect(matchingStep(secret, bad, now)).toBeNull();
  });
  it('writes the key the way apps read it', () => {
    expect(base32(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(otpauthUri(secret, 'a+b@example.test')).toBe(
      'otpauth://totp/XAUUSD%20desk%3Aa%2Bb%40example.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=XAUUSD%20desk',
    );
  });
});
