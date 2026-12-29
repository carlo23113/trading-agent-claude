import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';

@Injectable()
export class AuditService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Pass the transaction when the event must commit together with the change it describes. */
  async record(
    event: Prisma.AuditEventUncheckedCreateInput,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    await tx.auditEvent.create({ data: event });
  }
}
