import { describe, expect, it } from 'vitest';
import { grouped, qrPath } from '../app/utils/account';
import { isStalled, stallText, type Risk } from '../app/utils/trading';

describe('account', () => {
  it('draws a QR code with its quiet border', () => {
    const { size, path } = qrPath('otpauth://totp/test?secret=ABC');
    expect(size).toBeGreaterThanOrEqual(21 + 8);
    expect(path).toMatch(/^(M\d+ \d+h1v1h-1z)+$/);
    // The first corner square starts after the border.
    expect(path.startsWith('M4 4')).toBe(true);
  });
  it('groups the key for typing', () => {
    expect(grouped('ABCDEFGHIJ')).toBe('ABCD EFGH IJ');
  });
});

describe('a stall without a halt', () => {
  const risk = (over: object) =>
    ({ ledger: { nextTradeRisk: '4.10', squeezedBy: 'DRAWDOWN_LIMIT', ...over } }) as Risk;
  it('is reported once proposals are refused, with the way out', () => {
    expect(isStalled(risk({ tooLargeSince: 0 }))).toBe(false);
    expect(isStalled({ ledger: null } as Risk)).toBe(false);
    const stalled = risk({ tooLargeSince: 3 });
    expect(isStalled(stalled)).toBe(true);
    expect(stallText(stalled)).toMatch(/drawdown limit.*\$4\.10.*3 proposals have.*review it/);
    const daily = stallText(risk({ tooLargeSince: 1, squeezedBy: 'DAILY_LOSS_LIMIT' }));
    expect(daily).toMatch(/daily loss limit.*1 proposal has.*tomorrow/);
  });
});
