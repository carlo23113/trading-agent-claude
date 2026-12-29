import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * Nothing resumes by itself. Any account left RUNNING by a previous process is paused before the
 * API listens, and its epoch moves so older approvals become stale. HALTED is left alone: it
 * needs a human. If the database is unreachable this throws and the API does not start.
 */
@Injectable()
export class StartupPauseService implements OnApplicationBootstrap {
  private readonly logger = new Logger(StartupPauseService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const paused = await tx.controlState.updateManyAndReturn({
        where: { status: 'RUNNING' },
        data: { status: 'PAUSED', reason: 'API_RESTARTED', stopEpoch: { increment: 1 } },
      });
      for (const { accountId, stopEpoch } of paused)
        await this.audit.record(
          {
            actorType: 'SYSTEM',
            accountId,
            eventType: 'control.paused_on_startup',
            details: { stopEpoch },
          },
          tx,
        );
      if (paused.length > 0) this.logger.warn(`Paused ${paused.length} account(s) on startup`);
    });
  }
}
