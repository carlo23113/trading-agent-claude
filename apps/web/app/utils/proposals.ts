import type { Api } from '@xau/contracts';
import { isNewsReason, newsReason } from './calendar';

type Schemas = Api.components['schemas'];
export type Evaluation = Schemas['EvaluationDto'];
export type EvaluationPage = Schemas['EvaluationPageDto'];
type Contract = Evaluation['evaluation'];
export type Candidate = Contract['candidates'][number];
export type Evidence = Contract['evidence'][number];

const OUTCOMES: Record<Contract['outcome'], string> = {
  CANDIDATE: 'Proposal',
  NO_SETUP: 'No setup',
  NOT_ELIGIBLE: 'Not allowed',
  DISABLED: 'Strategy off',
};
const REASONS: Record<string, string> = {
  OUTSIDE_SESSION: 'London and New York are closed.',
  SPREAD_TOO_WIDE: 'The spread is too wide.',
  NO_TREND: 'H1 and H4 do not show the same trend.',
  M15_AGAINST_TREND: 'M15 has turned against the trend.',
  NO_PULLBACK: 'Price has not pulled back.',
  PULLBACK_TOO_DEEP: 'The pullback went too far.',
  SWING_BROKEN: 'The last M15 swing was broken.',
  TRIGGER_TOO_OLD: 'The confirming candle is too old.',
  NO_TRIGGER: 'No M5 candle has confirmed the turn.',
  ENTRY_RANGE_BELOW_TICK: 'The entry range is smaller than one tick.',
  STOP_TOO_CLOSE: 'The stop would be too close.',
  STOP_TOO_FAR: 'The stop would be too far away.',
  TARGET_TOO_CLOSE: 'A price level leaves too little room for profit.',
  DATA_NOT_FRESH: 'Market data was not up to date.',
  CODE_CHANGED: 'The strategy code changed without a new version.',
  UNKNOWN_VERSION: 'This strategy version does not exist.',
};
const EVIDENCE: Record<Evidence['kind'], string> = {
  TREND: 'Trend',
  PULLBACK: 'Pullback',
  TRIGGER: 'Confirming candle',
  STOP_LEVEL: 'Stop level',
  TARGET_LEVEL: 'Target level',
};

export const outcomeLabel = (outcome: Contract['outcome']): string => OUTCOMES[outcome];
export const evidenceLabel = (kind: Evidence['kind']): string => EVIDENCE[kind];
export function reasonLabel(code: string): string {
  if (isNewsReason(code)) return newsReason(code);
  const [name, detail] = code.split(':');
  return name === 'WARMING_UP' ? `Not enough history for ${detail}.` : (REASONS[code] ?? code);
}

/** Reward divided by risk at the least favourable entry. For display only. */
export function rewardRisk(c: Candidate): string {
  const entry = Number(c.side === 'BUY' ? c.entryMax : c.entryMin);
  return (Math.abs(Number(c.takeProfit) - entry) / Math.abs(entry - Number(c.stopLoss))).toFixed(1);
}
export const isExpired = (c: Candidate, now: number): boolean => Date.parse(c.expiresAt) <= now;
