import { ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { AppConfig } from '@xau/config';
import { hash, verify } from 'argon2';
import { createHmac, randomBytes } from 'node:crypto';
import type { RequestUser } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { APP_CONFIG } from '../../common/tokens.js';
import { AuditService } from '../audit/audit.service.js';
import { MfaService } from './mfa.service.js';

/** What someone types to prove it is them. The code is needed once two-step sign-in is on. */
export interface Proof {
  password: string;
  code?: string | undefined;
}

@Injectable()
export class AuthService {
  /** Verified for unknown users, so response time does not reveal which emails exist. */
  private readonly decoy = hash(randomBytes(32).toString('hex'));

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async login(
    email: string,
    { password, code }: Proof,
    correlationId: string,
  ): Promise<{ token: string; expiresAt: Date; user: Omit<RequestUser, 'sessionId'> }> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    const matches = await verify(user?.passwordHash ?? (await this.decoy), password);
    if (!user || !matches || user.disabledAt) {
      await this.audit.record({
        actorType: 'ANONYMOUS',
        actorId: user?.id ?? null,
        eventType: 'auth.login_failed',
        correlationId,
      });
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Email or password is incorrect',
      });
    }

    const use = { purpose: 'SIGN_IN', allowRecovery: true } as const;
    await this.mfa.require(user.id, code, use, correlationId);

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.config.sessionTtlMinutes * 60_000);
    await this.prisma.$transaction(async (tx) => {
      const session = await tx.session.create({
        data: { userId: user.id, tokenHash: this.digest(token), expiresAt },
      });
      await this.audit.record(
        {
          actorType: 'USER',
          actorId: user.id,
          eventType: 'auth.login',
          entityId: session.id,
          correlationId,
        },
        tx,
      );
    });
    return { token, expiresAt, user: { id: user.id, email: user.email, role: user.role } };
  }

  /** Asked again before anything that allows more risk, so an open session is not enough. */
  async confirm(
    user: RequestUser,
    { password, code }: Proof,
    correlationId: string,
    allowRecovery = false,
  ): Promise<void> {
    const { passwordHash } = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!(await verify(passwordHash, password))) {
      await this.audit.record({
        actorType: 'USER',
        actorId: user.id,
        eventType: 'auth.confirmation_failed',
        correlationId,
      });
      throw new ForbiddenException({
        code: 'WRONG_PASSWORD',
        message: 'The password is incorrect',
      });
    }
    await this.mfa.require(user.id, code, { purpose: 'CONFIRM', allowRecovery }, correlationId);
  }

  async authenticate(token: string): Promise<RequestUser | null> {
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: this.digest(token) },
      include: { user: true },
    });
    if (!session || session.revokedAt || session.expiresAt <= new Date() || session.user.disabledAt)
      return null;
    const { id, email, role } = session.user;
    return { id, email, role, sessionId: session.id };
  }

  async logout(user: RequestUser, correlationId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.session.update({
        where: { id: user.sessionId },
        data: { revokedAt: new Date() },
      });
      await this.audit.record(
        {
          actorType: 'USER',
          actorId: user.id,
          eventType: 'auth.logout',
          entityId: user.sessionId,
          correlationId,
        },
        tx,
      );
    });
  }

  private digest(token: string): string {
    return createHmac('sha256', this.config.sessionSecret).update(token).digest('hex');
  }
}
