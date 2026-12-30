import type { Api } from '@xau/contracts';
import { isNewsReason, newsReason } from './calendar';

type Schemas = Api.components['schemas'];
export type Risk = Schemas['RiskDto'];
export type PositionPage = Schemas['PositionPageDto'];
export type PositionItem = Schemas['PositionDto'];
export type OrderPage = Schemas['OrderPageDto'];
export type OrderItem = Schemas['OrderDto'];

const CODES: Record<string, string> = {
  // Why the account is stopped, or cannot start.
  OPERATOR: 'Stopped by you.',
  REVIEWED: 'Reviewed after a halt.',
  API_RESTARTED: 'The server restarted.',
  WORKER_RESTARTED: 'The worker restarted.',
  UNKNOWN_OUTCOME: 'The result of an order was unclear.',
  MISSING_PROTECTION: 'A position had no stop or target.',
  UNRECOGNISED_EXPOSURE: 'The broker’s positions do not match ours.',
  BALANCE_UNEXPLAINED: 'The balance does not match the recorded trades.',
  DRAWDOWN_LIMIT: 'The drawdown limit was reached.',
  DAILY_LOSS_LIMIT: 'The daily loss limit was reached.',
  CONSECUTIVE_LOSSES: 'Too many losses in a row today.',
  HALTED: 'Halted. It must be reviewed first.',
  WORKER_NOT_RUNNING: 'The worker is not running.',
  NO_RISK_POLICY: 'No risk limits are set.',
  ACCOUNT_NOT_READ: 'The account has not been read yet.',
  MARKET_NOT_FRESH: 'Market data is not up to date, or the market is closed.',
  ORDER_UNRESOLVED: 'An order is not finished.',
  CLOSING_ALL: 'Positions are being closed.',
  // Why a proposal or order was refused.
  ENTRIES_NOT_ACTIVE: 'Entries were not running.',
  QUOTE_STALE: 'The price was too old.',
  DECISION_TOO_OLD: 'The decision was too old.',
  CANDIDATE_EXPIRED: 'The proposal had expired.',
  POSITION_OPEN: 'A position was already open.',
  ORDER_PENDING: 'Another order was not finished.',
  MAX_ENTRIES_PER_DAY: 'No entries left today.',
  COOLDOWN: 'Too soon after the last close.',
  SPREAD_TOO_WIDE: 'The spread was too wide.',
  PRICE_OUTSIDE_ENVELOPE: 'The price had left the entry range.',
  INVALID_GEOMETRY: 'The stop or target was on the wrong side.',
  STOP_TOO_CLOSE: 'The stop or target was too close.',
  NO_RISK_BUDGET: 'No risk allowance was left.',
  BELOW_MIN_LOT: 'Even the smallest size would risk too much.',
  MARGIN: 'Not enough free margin, or too much leverage.',
  REWARD_RISK_TOO_LOW: 'After costs, the reward was too small for the risk.',
  STALE_STOP_EPOCH: 'Entries were stopped after approval.',
  POLICY_CHANGED: 'The limits changed after approval.',
  INTENT_EXPIRED: 'The order expired.',
  BROKER_REJECTED: 'The broker refused it.',
  NEVER_ARRIVED: 'The order never reached the broker.',
  REMAINDER_CANCELLED: 'Only part was filled. The rest was cancelled.',
  POSITION_NOT_FOUND: 'The position was already closed.',
  TIMEOUT: 'The broker did not answer.',
  INTERRUPTED: 'The worker stopped before the answer.',
};
/** Unknown codes are shown as they are, never hidden. */
export function codeText(code: string): string {
  const news = code.replace(/^NEWS:/, '');
  if (news !== code) return isNewsReason(news) ? newsReason(news) : code;
  return CODES[code] ?? code;
}
export const codesText = (codes: readonly string[]): string => codes.map(codeText).join(' ');

/** Losses left so little room that proposals are refused for size, without any halt. */
export const isStalled = (risk: Risk): boolean => (risk.ledger?.tooLargeSince ?? 0) > 0;
export function stallText({ ledger }: Risk): string {
  if (!ledger) return '';
  const n = ledger.tooLargeSince;
  const refused = `${n} ${n === 1 ? 'proposal has' : 'proposals have'} been refused since the last approved one.`;
  const [limit, next] =
    ledger.squeezedBy === 'DAILY_LOSS_LIMIT'
      ? ['daily loss', 'The daily allowance is renewed tomorrow.']
      : [
          'drawdown',
          'This does not end by itself. If you decide to go on, halt the account and review it, which measures drawdown from the current equity.',
        ];
  return `Losses have used up most of the ${limit} limit. A new trade may risk $${ledger.nextTradeRisk}, which was too little for even the smallest size. ${refused} ${next}`;
}

/** Null means unknown, which must never read as paused or running. */
export function runText(risk: Risk | null): string {
  if (!risk) return 'Entry state unknown.';
  if (risk.runState === 'RUNNING') {
    if (!risk.workerActive) return 'Entries are on, but the worker is not running.';
    return isStalled(risk)
      ? 'Entries are on, but losses leave too little room to trade.'
      : 'New entries are running.';
  }
  return risk.runState === 'HALTED' ? 'Halted. No new entries.' : 'New entries are paused.';
}

const OPERATIONS: Record<OrderItem['operation'], string> = {
  OPEN: 'Open',
  CLOSE: 'Close',
  MODIFY_PROTECTION: 'Set stop and target',
};
const STATES: Record<string, string> = {
  APPROVED: 'Approved',
  DISPATCHING: 'Sent',
  ACKNOWLEDGED: 'Accepted',
  PARTIAL: 'Partly filled',
  FILLED: 'Filled',
  REJECTED: 'Refused',
  CANCELLED: 'Cancelled',
  EXPIRED: 'Not sent',
  UNKNOWN: 'Unclear, being checked',
};
const EXITS: Record<string, string> = {
  STOP_LOSS: 'Stop',
  TAKE_PROFIT: 'Target',
  CLOSED: 'Closed by order',
};
export const operationText = (o: OrderItem): string => OPERATIONS[o.operation];
export const stateText = (state: string): string => STATES[state] ?? state;
export function positionText(p: PositionItem): string {
  if (p.status === 'OPEN_PROTECTED') return 'Open';
  if (p.status === 'OPEN_UNPROTECTED') return 'Open without a stop';
  return EXITS[p.exitReason ?? ''] ?? 'Closed';
}
/** Result as a multiple of the planned risk. */
export const resultInRisk = (p: PositionItem): string =>
  `${(Number(p.realizedPnl) / Number(p.initialRisk)).toFixed(2)}R`;
