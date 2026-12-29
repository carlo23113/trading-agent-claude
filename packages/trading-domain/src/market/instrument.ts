import type { Instrument } from '@xau/contracts';
import { Decimal } from 'decimal.js';

/** Reasons a broker's instrument must not be used as canonical XAUUSD. Empty means acceptable. */
export function instrumentRefusals(spec: Instrument, allowedAliases: readonly string[]): string[] {
  const reasons: string[] = [];
  if (!allowedAliases.includes(spec.brokerSymbol)) reasons.push('ALIAS_NOT_ALLOWED');
  if (spec.profitCurrency !== 'USD') reasons.push('PROFIT_CURRENCY_NOT_USD');
  if (!new Decimal(spec.point).eq(new Decimal(10).pow(-spec.digits)))
    reasons.push('POINT_DIGITS_MISMATCH');
  if (!new Decimal(spec.tickSize).mod(spec.point).isZero()) reasons.push('TICK_NOT_ON_POINT');
  return reasons;
}

/** Whether two specs describe the same trading terms, ignoring when and as what they were saved. */
export function sameTerms(a: Instrument, b: Instrument): boolean {
  const terms = (spec: Instrument): string =>
    JSON.stringify(
      Object.entries(spec)
        .filter(([key]) => key !== 'version' && key !== 'capturedAt')
        .sort(([x], [y]) => (x < y ? -1 : 1)),
    );
  return terms(a) === terms(b);
}
