/** Order intent lifecycle, README section 9. The database enforces the same table. */
export const INTENT_TRANSITIONS = {
  APPROVED: ['EXPIRED', 'DISPATCHING'],
  DISPATCHING: ['ACKNOWLEDGED', 'PARTIAL', 'FILLED', 'UNKNOWN', 'REJECTED'],
  ACKNOWLEDGED: ['PARTIAL', 'FILLED', 'CANCELLED'],
  PARTIAL: ['FILLED', 'CANCELLED'],
  UNKNOWN: ['ACKNOWLEDGED', 'PARTIAL', 'FILLED', 'REJECTED', 'CANCELLED'],
  FILLED: [],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
} as const satisfies Record<string, readonly string[]>;

export type IntentState = keyof typeof INTENT_TRANSITIONS;

export const canMove = (from: IntentState, to: IntentState): boolean =>
  (INTENT_TRANSITIONS[from] as readonly string[]).includes(to);

/** States in which exposure may still appear, so the risk stays reserved. */
export const ACTIVE_INTENTS = (Object.keys(INTENT_TRANSITIONS) as IntentState[]).filter(
  (state) => INTENT_TRANSITIONS[state].length > 0,
);
