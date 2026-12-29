import type { ContractMap, ContractName } from './generated/schemas.js';
import type {
  RiskPolicy,
  DecisionRun,
  EconomicEvent,
  MacroSnapshot,
  AnalysisResult,
  StrategyEvaluation,
  ApprovedIntent,
  Bar,
  Candidate,
  Decision,
  Instrument,
  MarketSnapshot,
  Quote,
} from './generated/types.js';
import type { ContractIssue } from './validate.js';

/** Exact comparison of decimal strings, without going through binary floats. */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const scale = 20; // the widest fraction the schema patterns accept is 19 digits
  const toUnits = (value: string): bigint => {
    const negative = value.startsWith('-');
    const [whole = '0', fraction = ''] = value.replace('-', '').split('.');
    const units = BigInt(whole + fraction.padEnd(scale, '0'));
    return negative ? -units : units;
  };
  const [x, y] = [toUnits(a), toUnits(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

const lt = (a: string, b: string): boolean => compareDecimal(a, b) < 0;
const after = (a: string, b: string): boolean => Date.parse(a) > Date.parse(b);

/** stop < entry range < target for BUY; mirrored for SELL. */
function geometry(
  side: 'BUY' | 'SELL',
  entryMin: string,
  entryMax: string,
  stopLoss: string,
  takeProfit: string,
): ContractIssue[] {
  const issues: ContractIssue[] = [];
  if (lt(entryMax, entryMin)) issues.push({ path: '/entryMin', message: 'must be <= entryMax' });
  const [low, high] = side === 'BUY' ? [stopLoss, takeProfit] : [takeProfit, stopLoss];
  if (!lt(low, entryMin) || !lt(entryMax, high)) {
    issues.push({ path: '/stopLoss', message: `stop/target geometry is invalid for ${side}` });
  }
  return issues;
}

const rules: { [N in ContractName]?: (value: ContractMap[N]) => ContractIssue[] } = {
  Quote: (q: Quote) =>
    lt(q.bid, q.ask) ? [] : [{ path: '/bid', message: 'must be below ask (inverted quote)' }],

  Bar: (b: Bar) => {
    const issues: ContractIssue[] = [];
    if ([b.open, b.close, b.low].some((p) => lt(b.high, p)))
      issues.push({ path: '/high', message: 'must be the highest price' });
    if ([b.open, b.close, b.high].some((p) => lt(p, b.low)))
      issues.push({ path: '/low', message: 'must be the lowest price' });
    if (!after(b.closeAt, b.openAt))
      issues.push({ path: '/closeAt', message: 'must be after openAt' });
    if (after(b.closeAt, b.availableAt))
      issues.push({ path: '/availableAt', message: 'must not precede closeAt' });
    return issues;
  },

  Instrument: (i: Instrument) =>
    lt(i.volumeMax, i.volumeMin) ? [{ path: '/volumeMax', message: 'must be >= volumeMin' }] : [],

  MarketSnapshot: (s: MarketSnapshot) => [
    ...s.bars.flatMap((b, n) =>
      after(b.latestAvailableAt, s.asOf) || after(b.toCloseAt, s.asOf)
        ? [{ path: `/bars/${n}`, message: 'was not available at asOf (look-ahead)' }]
        : [],
    ),
    ...s.features.flatMap((f, n) =>
      after(f.availableAt, s.asOf)
        ? [{ path: `/features/${n}`, message: 'was not available at asOf (look-ahead)' }]
        : [],
    ),
  ],

  Candidate: (c: Candidate) => geometry(c.side, c.entryMin, c.entryMax, c.stopLoss, c.takeProfit),

  StrategyEvaluation: (e: StrategyEvaluation) => {
    const issues: ContractIssue[] = [];
    if ((e.outcome === 'CANDIDATE') !== e.candidates.length > 0)
      issues.push({ path: '/candidates', message: 'must be present exactly for CANDIDATE' });
    const known = new Set(e.evidence.map((item) => item.evidenceId));
    if (known.size !== e.evidence.length)
      issues.push({ path: '/evidence', message: 'must have unique IDs' });
    e.candidates.forEach((c, n) => {
      if (c.strategyId !== e.strategyId || c.strategyVersion !== e.strategyVersion)
        issues.push({ path: `/candidates/${n}`, message: 'belongs to another strategy' });
      if (!c.evidenceIds.every((id) => known.has(id)))
        issues.push({ path: `/candidates/${n}/evidenceIds`, message: 'must be in evidence' });
      issues.push(...semanticIssues('Candidate', c));
    });
    return issues;
  },

  AnalysisResult: (r: AnalysisResult) => [
    ...r.features.flatMap((f, n) =>
      after(f.availableAt, r.asOf)
        ? [{ path: `/features/${n}`, message: 'was not available at asOf (look-ahead)' }]
        : [],
    ),
    ...r.evaluations.flatMap((e, n) => {
      const issues = semanticIssues('StrategyEvaluation', e);
      if (e.evidence.some((item) => after(item.availableAt, r.asOf)))
        issues.push({ path: '/evidence', message: 'was not available at asOf (look-ahead)' });
      if (e.candidates.some((c) => c.snapshotId !== r.snapshotId))
        issues.push({ path: '/candidates', message: 'must belong to this snapshot' });
      if (e.candidates.some((c) => !after(c.expiresAt, r.asOf)))
        issues.push({ path: '/candidates', message: 'must not be expired already' });
      return issues.map((i) => ({ ...i, path: `/evaluations/${n}${i.path}` }));
    }),
  ],

  EconomicEvent: (e: EconomicEvent) => {
    const issues: ContractIssue[] = [];
    const released = e.status === 'RELEASED' || e.status === 'REVISED';
    if (released !== (e.releasedAt !== null))
      issues.push({ path: '/releasedAt', message: 'must be present exactly once released' });
    if (e.actual !== null && !released)
      issues.push({ path: '/actual', message: 'must not exist before the release' });
    if (e.releasedAt && after(e.releasedAt, e.observedAt))
      issues.push({ path: '/releasedAt', message: 'must not be in the future' });
    if (e.units === null && (e.forecast ?? e.previous ?? e.actual) !== null)
      issues.push({ path: '/units', message: 'must be given with a value' });
    return issues;
  },

  MacroSnapshot: (m: MacroSnapshot) => {
    const issues: ContractIssue[] = [];
    if ((m.riskFlag === 'BLOCKED') !== m.reasons.length > 0)
      issues.push({ path: '/reasons', message: 'must be present exactly when BLOCKED' });
    if (m.sources.some((s) => !s.healthy) && m.riskFlag !== 'BLOCKED')
      issues.push({ path: '/riskFlag', message: 'must be BLOCKED while a source is unhealthy' });
    m.events.forEach((e, n) => {
      if (after(e.observedAt, m.asOf) || (e.releasedAt && after(e.releasedAt, m.asOf)))
        issues.push({ path: `/events/${n}`, message: 'was not known at asOf (look-ahead)' });
      if (e.surprise !== null && (e.actual === null || e.forecast === null))
        issues.push({ path: `/events/${n}/surprise`, message: 'needs an actual and a forecast' });
    });
    return issues;
  },

  Decision: (d: Decision) => {
    const issues: ContractIssue[] = [];
    if (d.action === 'WAIT' && d.candidateId !== null)
      issues.push({ path: '/candidateId', message: 'must be null for WAIT' });
    if (d.action === 'WAIT' && d.reasonCode === 'SETUP_ELIGIBLE')
      issues.push({ path: '/reasonCode', message: 'SETUP_ELIGIBLE is only valid for SELECT' });
    if (d.action === 'SELECT') {
      if (d.candidateId === null)
        issues.push({ path: '/candidateId', message: 'is required for SELECT' });
      if (d.evidenceIds.length === 0)
        issues.push({ path: '/evidenceIds', message: 'must not be empty for SELECT' });
      if (d.reasonCode !== 'SETUP_ELIGIBLE')
        issues.push({ path: '/reasonCode', message: 'must be SETUP_ELIGIBLE for SELECT' });
    }
    return issues;
  },

  DecisionRun: (r: DecisionRun) => {
    const issues = semanticIssues('Decision', r.decision);
    if (r.errorCode !== null && r.decision.action !== 'WAIT')
      issues.push({ path: '/decision/action', message: 'must be WAIT after an error' });
    if (r.decision.snapshotId !== r.snapshotId)
      issues.push({ path: '/decision/snapshotId', message: 'must be the snapshot of the run' });
    return issues;
  },

  RiskPolicy: (p: RiskPolicy) => {
    const issues: ContractIssue[] = [];
    // Ceilings no reviewed policy may exceed, so a typing mistake cannot remove the protection.
    const within = (field: keyof RiskPolicy, min: string, max: string): void => {
      const value = String(p[field]);
      if (compareDecimal(value, min) <= 0 || lt(max, value))
        issues.push({ path: `/${field}`, message: `must be above ${min} and at most ${max}` });
    };
    within('riskPerTradePct', '0', '1');
    within('maxAggregateOpenRiskPct', '0', '2');
    within('maxDailyLossPct', '0', '5');
    within('maxDrawdownPct', '0', '20');
    within('minNetRewardRisk', '0', '20');
    within('maxQuantity', '0', '50');
    within('maxLeverage', '0', '30');
    within('minFreeMarginPct', '0', '99');
    const order = [
      'riskPerTradePct',
      'maxAggregateOpenRiskPct',
      'maxDailyLossPct',
      'maxDrawdownPct',
    ] as const;
    order.slice(1).forEach((field, n) => {
      if (lt(p[field], p[order[n]!]))
        issues.push({ path: `/${field}`, message: `must be at least ${order[n]}` });
    });
    return issues;
  },

  ApprovedIntent: (i: ApprovedIntent) => {
    const issues: ContractIssue[] = [];
    const need = (...fields: (keyof ApprovedIntent)[]): void => {
      for (const f of fields)
        if (i[f] === null)
          issues.push({ path: `/${f}`, message: `is required for ${i.operation}` });
    };
    if (!after(i.expiresAt, i.approvedAt))
      issues.push({ path: '/expiresAt', message: 'must be after approvedAt' });
    switch (i.operation) {
      case 'OPEN':
        need('side', 'quantity', 'entryMin', 'entryMax', 'stopLoss', 'takeProfit');
        need('snapshotId', 'candidateId');
        if (i.targetPositionId !== null)
          issues.push({ path: '/targetPositionId', message: 'must be null for OPEN' });
        if (i.side && i.entryMin && i.entryMax && i.stopLoss && i.takeProfit)
          issues.push(...geometry(i.side, i.entryMin, i.entryMax, i.stopLoss, i.takeProfit));
        break;
      case 'REDUCE':
      case 'CLOSE':
        need('targetPositionId', 'quantity');
        break;
      case 'MODIFY_PROTECTION':
        need('targetPositionId', 'stopLoss', 'takeProfit');
        break;
      case 'CANCEL':
        need('targetOrderId');
        break;
    }
    return issues;
  },
};

export function semanticIssues<N extends ContractName>(
  name: N,
  value: ContractMap[N],
): ContractIssue[] {
  return rules[name]?.(value) ?? [];
}
