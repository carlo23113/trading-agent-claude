import { parseContract, type EconomicEvent } from '@xau/contracts';
import {
  DAY,
  pageChanges,
  type CalendarPage,
  type CalendarProvider,
  type CalendarSourceState,
} from '@xau/trading-domain';
import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The first poll saves months of events, on a machine that may still be busy starting up. */
const SAVE_LIMIT_MS = 30_000;

/** Calendar events with every version ever observed, and the health of their providers. */
export class CalendarStore {
  constructor(private readonly prisma: PrismaClient) {}

  /** Records what a poll changed. All of it is stored, or on any invalid event none of it. */
  async savePage(provider: CalendarProvider, page: CalendarPage, at: number): Promise<number> {
    return this.prisma.$transaction(
      async (tx) => {
        const row = await tx.calendarSource.upsert({
          where: { provider: provider.id },
          update: {},
          create: { provider: provider.id, source: provider.source },
        });
        const known = await latestVersions(tx, provider.id);
        const changes = pageChanges({ provider, page, known, observedAt: at, sha256 });
        await tx.economicEvent.createMany({
          data: changes.map((e) => ({ provider: e.provider, externalId: e.providerEventId })),
          skipDuplicates: true,
        });
        const rows = await tx.economicEvent.findMany({
          where: {
            provider: provider.id,
            externalId: { in: changes.map((e) => e.providerEventId) },
          },
        });
        const ids = new Map(rows.map((r) => [r.externalId, r.id]));
        await tx.economicEventVersion.createMany({
          data: changes.map((e) => ({
            eventId: ids.get(e.providerEventId)!,
            version: e.revision,
            scheduledAt: new Date(e.scheduledAt),
            releasedAt: e.releasedAt && new Date(e.releasedAt),
            observedAt: new Date(e.observedAt),
            forecast: e.forecast,
            previous: e.previous,
            actual: e.actual,
            impact: e.impact,
            status: e.status,
            payloadHash: e.payloadHash,
            document: e as unknown as Prisma.InputJsonObject,
          })),
        });
        const before = new Map(known.map((e) => [e.providerEventId, e]));
        for (const e of changes) {
          // The first poll sees everything for the first time, so nothing in it is news.
          const kind = row.trackedSince && alertKind(before.get(e.providerEventId), e, at);
          if (!kind) continue;
          await tx.auditEvent.create({
            data: {
              actorType: 'SYSTEM',
              eventType: 'calendar.alert',
              entityId: `${e.provider}/${e.providerEventId}`,
              details: { kind, scheduledAt: e.scheduledAt },
            },
          });
        }
        await tx.calendarSource.update({
          where: { provider: provider.id },
          data: {
            trackedSince: row.trackedSince ?? new Date(at),
            lastSuccessAt: new Date(at),
            coverageFrom: new Date(page.coverageFrom),
            coverageTo: new Date(page.coverageTo),
          },
        });
        return changes.length;
      },
      { maxWait: SAVE_LIMIT_MS, timeout: SAVE_LIMIT_MS },
    );
  }

  /** Leaves the last success in place: its age is what eventually blocks entries. */
  async markFailure(provider: CalendarProvider, at: number, error: string): Promise<void> {
    const failure = { lastFailureAt: new Date(at), lastError: error.slice(0, 500) };
    await this.prisma.calendarSource.upsert({
      where: { provider: provider.id },
      update: failure,
      create: { provider: provider.id, source: provider.source, ...failure },
    });
  }

  async sources(providers: readonly string[]): Promise<CalendarSourceState[]> {
    const rows = await this.prisma.calendarSource.findMany({
      where: { provider: { in: [...providers] } },
    });
    return rows.map((r) => ({
      provider: r.provider,
      trackedSince: r.trackedSince?.toISOString() ?? null,
      lastSuccessAt: r.lastSuccessAt?.toISOString() ?? null,
      coverageFrom: r.coverageFrom?.toISOString() ?? null,
      coverageTo: r.coverageTo?.toISOString() ?? null,
    }));
  }

  /** Every version observed by `asOf`, oldest first. */
  async versions(providers: readonly string[], asOf: number): Promise<EconomicEvent[]> {
    const rows = await this.prisma.economicEventVersion.findMany({
      where: { event: { provider: { in: [...providers] } }, observedAt: { lte: new Date(asOf) } },
      orderBy: [{ observedAt: 'asc' }, { version: 'asc' }],
      select: { document: true },
    });
    return rows.map((r) => parseContract('EconomicEvent', r.document));
  }
}

async function latestVersions(
  tx: Prisma.TransactionClient,
  provider: string,
): Promise<EconomicEvent[]> {
  const rows = await tx.economicEvent.findMany({
    where: { provider },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  return rows.flatMap((r) => r.versions.map((v) => parseContract('EconomicEvent', v.document)));
}

/** Changes to a high-impact US release that an operator should hear about. */
function alertKind(before: EconomicEvent | undefined, e: EconomicEvent, at: number) {
  if (e.impact !== 'HIGH' || e.currency !== 'USD') return null;
  if (!before) {
    const lead = Date.parse(e.scheduledAt) - at;
    return lead > 0 && lead < DAY ? 'ANNOUNCED_AT_SHORT_NOTICE' : null;
  }
  if (before.scheduledAt !== e.scheduledAt) return 'RESCHEDULED';
  const changed = before.status !== e.status;
  if (changed && ['DELAYED', 'CANCELLED', 'UNKNOWN'].includes(e.status)) return e.status;
  return null;
}
