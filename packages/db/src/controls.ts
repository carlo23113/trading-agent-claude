import { EXAMPLE_RISK_POLICY, openPaperAccount } from '@xau/trading-domain';
import type { RiskPolicy } from '@xau/contracts';
import { createHash } from 'node:crypto';
import type { ControlState, Prisma } from './generated/prisma/client.js';

type Tx = Prisma.TransactionClient;
const json = (value: unknown) => value as Prisma.InputJsonObject;

/**
 * Locks an account. Everything that changes trading state takes this lock first, so a stop and an
 * order can never pass each other unnoticed.
 */
export async function lockControl(tx: Tx, accountId: string): Promise<ControlState> {
  await tx.$queryRaw`SELECT 1 FROM control_state WHERE account_id = ${accountId}::uuid FOR UPDATE`;
  return tx.controlState.findUniqueOrThrow({ where: { accountId } });
}

export interface StopRequest {
  accountId: string;
  status: 'PAUSED' | 'HALTED';
  reason: string;
  /** Also close every managed position. */
  flatten?: boolean;
  at: number;
  /** Absent when the system stops itself. */
  userId?: string;
  correlationId?: string;
}

/**
 * Stops new entries. The epoch moves, so every order approved before this is void. Never weakens
 * a halt, and never touches positions or their stops.
 */
export async function stopEntries(tx: Tx, request: StopRequest): Promise<ControlState> {
  const { accountId, reason, at, flatten = false } = request;
  const current = await lockControl(tx, accountId);
  const status = current.status === 'HALTED' ? 'HALTED' : request.status;
  if (current.status === status && !(flatten && !current.flattenRequestedAt)) return current;
  const next = await tx.controlState.update({
    where: { accountId },
    data: {
      status,
      stopEpoch: { increment: 1 },
      ...(current.status === status ? {} : { reason }),
      ...(flatten ? { flattenRequestedAt: new Date(at) } : {}),
    },
  });
  await tx.auditEvent.create({
    data: {
      actorType: request.userId ? 'USER' : 'SYSTEM',
      actorId: request.userId ?? null,
      correlationId: request.correlationId ?? null,
      accountId,
      eventType: flatten ? 'control.flatten' : `control.${status.toLowerCase()}`,
      details: { from: current.status, to: status, reason, stopEpoch: next.stopEpoch },
    },
  });
  return next;
}

export const policyHash = (policy: RiskPolicy): string =>
  createHash('sha256')
    .update(JSON.stringify(policy, Object.keys(policy).sort()))
    .digest('hex');

export async function addPolicy(
  tx: Tx,
  accountId: string,
  policy: RiskPolicy,
  approvedBy: string | null,
) {
  const latest = await tx.riskPolicy.findFirst({
    where: { accountId },
    orderBy: { version: 'desc' },
  });
  return tx.riskPolicy.create({
    data: {
      accountId,
      version: (latest?.version ?? 0) + 1,
      limits: json(policy),
      contentHash: policyHash(policy),
      approvedBy,
    },
  });
}

/** Gives a paper account its simulated money and the example limits, unless it has them. */
export async function initPaperAccount(
  tx: Tx,
  accountId: string,
  startingBalance: string,
): Promise<void> {
  await tx.simulatorAccount.upsert({
    where: { accountId },
    update: {},
    create: { accountId, startingBalance, state: json(openPaperAccount(startingBalance)) },
  });
  if ((await tx.riskPolicy.count({ where: { accountId } })) === 0)
    await addPolicy(tx, accountId, EXAMPLE_RISK_POLICY, null);
}
