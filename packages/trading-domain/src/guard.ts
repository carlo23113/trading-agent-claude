import {
  ContractError,
  parseContract,
  type AccountSnapshot,
  type ApprovedIntent,
} from '@xau/contracts';

export type RefusalCode =
  | 'INVALID_INTENT'
  | 'REAL_ACCOUNT_REFUSED'
  | 'ACCOUNT_IDENTITY_MISMATCH'
  | 'ACCOUNT_MISMATCH'
  | 'MODE_MISMATCH'
  | 'INTENT_EXPIRED'
  | 'INTENT_NOT_YET_VALID'
  | 'ENTRIES_NOT_ACTIVE'
  | 'STALE_STOP_EPOCH'
  | 'UNKNOWN_SNAPSHOT';

export type RunState = 'PAUSED' | 'RUNNING' | 'HALTED';

export interface ControlState {
  accountId: string;
  mode: ApprovedIntent['mode'];
  runState: RunState;
  stopEpoch: number;
}

/** What a control row looks like before any operator command. */
export const initialControlState = (
  accountId: string,
  mode: ApprovedIntent['mode'],
): ControlState => ({ accountId, mode, runState: 'PAUSED', stopEpoch: 0 });

/**
 * Refuses anything that is, or could be, real money. The trade mode has to agree with the
 * declared mode and data origin; an inconsistent identity is treated as real.
 */
export function accountRefusals(account: AccountSnapshot): RefusalCode[] {
  if (account.brokerTradeMode === 'REAL' || account.source === 'LIVE_BROKER')
    return ['REAL_ACCOUNT_REFUSED'];
  const consistent =
    account.mode === 'DEMO'
      ? account.brokerTradeMode === 'DEMO' && account.source === 'DEMO_BROKER'
      : account.brokerTradeMode === 'SIMULATED' && account.source === 'SIMULATED';
  return consistent ? [] : ['ACCOUNT_IDENTITY_MISMATCH'];
}

export interface GuardContext {
  account: AccountSnapshot;
  control: ControlState;
  now: Date;
  isKnownSnapshot: (snapshotId: string) => boolean;
}

export type GuardResult =
  | { allowed: true; intent: ApprovedIntent }
  | { allowed: false; reasons: RefusalCode[]; detail?: string };

/**
 * Authorisation gate every intent passes before an adapter sees it. This is not the risk
 * engine (Phase 5). It reports all refusals, so the journal shows the full picture.
 */
export function authorizeIntent(input: unknown, ctx: GuardContext): GuardResult {
  let intent: ApprovedIntent;
  try {
    intent = parseContract('ApprovedIntent', input);
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    return { allowed: false, reasons: ['INVALID_INTENT'], detail: error.message };
  }

  const { account, control } = ctx;
  const reasons = new Set<RefusalCode>(accountRefusals(account));
  const now = ctx.now.getTime();

  if (intent.accountId !== account.accountId || intent.accountId !== control.accountId)
    reasons.add('ACCOUNT_MISMATCH');
  if (intent.mode !== account.mode || intent.mode !== control.mode) reasons.add('MODE_MISMATCH');
  if (now >= Date.parse(intent.expiresAt)) reasons.add('INTENT_EXPIRED');
  if (now < Date.parse(intent.approvedAt)) reasons.add('INTENT_NOT_YET_VALID');

  // Only new exposure is gated on run state: pausing must never block protection or closing.
  if (intent.operation === 'OPEN') {
    if (control.runState !== 'RUNNING') reasons.add('ENTRIES_NOT_ACTIVE');
    if (intent.stopEpoch !== control.stopEpoch) reasons.add('STALE_STOP_EPOCH');
    if (intent.snapshotId === null || !ctx.isKnownSnapshot(intent.snapshotId))
      reasons.add('UNKNOWN_SNAPSHOT');
  }

  return reasons.size > 0 ? { allowed: false, reasons: [...reasons] } : { allowed: true, intent };
}
