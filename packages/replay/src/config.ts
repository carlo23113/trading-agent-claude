import type { AppConfig } from '@xau/config';
import type { BacktestConfig, RiskPolicy } from '@xau/contracts';

/** Today's settings, written out in full so that a later change cannot alter an old result. */
export const backtestConfig = (
  config: AppConfig,
  policy: RiskPolicy,
  period: { from: string; to: string },
): BacktestConfig => ({
  schemaVersion: '1.0',
  seed: config.market.simulatorSeed,
  from: `${period.from}T00:00:00.000Z`,
  to: `${period.to}T00:00:00.000Z`,
  strategies: config.analysis.enabledStrategies,
  policy,
  riskTimeZone: config.riskDayTimezone,
  startingBalance: config.paper.startingBalance,
  terms: config.paper.terms,
  marketLimits: config.market.limits,
  calendarLimits: config.calendar.limits,
  modelLimits: config.llm.limits,
});
