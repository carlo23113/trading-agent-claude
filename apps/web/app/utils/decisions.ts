import type { Api } from '@xau/contracts';

type Schemas = Api.components['schemas'];
export type DecisionItem = Schemas['DecisionDto'];
export type DecisionPage = Schemas['DecisionPageDto'];

const ERRORS: Record<string, string> = {
  TIMEOUT: 'The model took too long.',
  REFUSAL: 'The model declined to answer.',
  INVALID_OUTPUT: 'The model’s answer was not usable.',
  WRONG_SNAPSHOT: 'The model referred to other data.',
  UNKNOWN_CANDIDATE: 'The model chose a proposal that does not exist.',
  INVALID_EVIDENCE: 'The model gave evidence that does not exist or does not fit.',
  FORBIDDEN_TOOL: 'The model tried to do something it may not.',
  INVALID_TOOL_ARGUMENTS: 'The model asked for data incorrectly.',
  TOO_MANY_TOOL_CALLS: 'The model asked for data too many times.',
  TOKEN_LIMIT: 'The model used too much text.',
  PROVIDER_ERROR: 'The model failed.',
  SERVICE_UNAVAILABLE: 'The analysis service did not answer.',
  ANSWER_REFUSED: 'The answer did not match the question.',
  EXPIRED: 'The answer came after the proposal expired.',
  INTERRUPTED: 'The worker stopped before the answer was recorded.',
};

export function decisionLabel({ candidate }: DecisionItem): string {
  if (!candidate) return 'Wait';
  return `Selected ${candidate.side === 'BUY' ? 'buy' : 'sell'} proposal`;
}
/** Our own words for a failure; otherwise the recorded explanation. */
export function explanation({ run, decision }: DecisionItem): string {
  if (run.errorCode) return ERRORS[run.errorCode] ?? run.errorCode;
  return decision.summary;
}
export function decidedBy({ run }: DecisionItem): string {
  if (run.status === 'SKIPPED') return 'Rules, no model asked';
  if (!run.model) return 'No model answer';
  return `${run.provider === 'MOCK' ? 'Fake model' : run.provider} ${run.model}`;
}
