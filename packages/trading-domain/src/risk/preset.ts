import type { RiskPolicy } from '@xau/contracts';

/** The README's example limits for paper trading. Starting assumptions, not advice. */
export const EXAMPLE_RISK_POLICY: RiskPolicy = {
  schemaVersion: '1.0',
  riskPerTradePct: '0.25',
  maxAggregateOpenRiskPct: '0.50',
  maxDailyLossPct: '1.00',
  maxDrawdownPct: '3.00',
  maxOpenPositions: 1,
  maxEntriesPerDay: 3,
  maxConsecutiveLosses: 2,
  cooldownMinutes: 15,
  minNetRewardRisk: '2.0',
  maxSpreadPoints: 50,
  maxSlippagePoints: 10,
  maxQuantity: '1.00',
  maxLeverage: '10',
  minFreeMarginPct: '50',
  maxDecisionAgeMs: 30000,
  allowStopWidening: false,
  allowAveragingDown: false,
  allowPyramiding: false,
};
