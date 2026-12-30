import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { AppConfig } from '@xau/config';
import type { Prisma } from '@xau/db';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { RequestUser } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { APP_CONFIG } from '../../common/tokens.js';
import { AuditService } from '../audit/audit.service.js';
import { base32, matchingStep, otpauthUri } from './totp.js';

const RECOVERY_CODES = 10;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;

type Refusal = 'WRONG' | 'USED' | 'LOCKED';
export interface CodeUse {
  /** Signing in answers 401, confirming an action 403. */
  purpose: 'SIGN_IN' | 'CONFIRM';
  /** Recovery codes get you in and turn this off. They do not start trading. */
  allowRecovery: boolean;
}

/** Authenticator-app codes as a second step. One row per user; no row means it is off. */
@Injectable()
export class MfaService {
  private readonly key: Buffer;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.key = Buffer.from(hkdfSync('sha256', config.sessionSecret, '', 'xau:mfa:secret', 32));
  }

  async status(userId: string): Promise<{ enabled: boolean; recoveryCodesLeft: number }> {
    const row = await this.prisma.userMfa.findUnique({ where: { userId } });
    return row?.enabledAt
      ? { enabled: true, recoveryCodesLeft: row.recoveryHashes.length }
      : { enabled: false, recoveryCodesLeft: 0 };
  }

  /** A new secret that does nothing until a code from it is confirmed. */
  async setup(user: RequestUser): Promise<{ secret: string; uri: string }> {
    const secret = randomBytes(20);
    const fresh = { secret: this.encrypt(secret, user.id), lastStep: null, failures: 0 };
    await this.locked(user.id, async (tx, row) => {
      if (row?.enabledAt) throw alreadyOn();
      await tx.userMfa.upsert({
        where: { userId: user.id },
        update: fresh,
        create: { userId: user.id, ...fresh },
      });
    });
    return { secret: base32(secret), uri: otpauthUri(secret, user.email) };
  }

  /** Turns it on, ends the user's other sessions and returns the recovery codes, once. */
  async enable(user: RequestUser, code: string, correlationId: string): Promise<string[]> {
    const outcome = await this.locked(user.id, async (tx, row) => {
      if (row?.enabledAt) throw alreadyOn();
      if (!row) throw new ConflictException({ code: 'NOT_SET_UP', message: 'Start again' });
      const refusal = await this.use(tx, row, code, false, correlationId);
      if (refusal) return { refusal };
      const codes = Array.from({ length: RECOVERY_CODES }, () => base32(randomBytes(10)));
      await tx.userMfa.update({
        where: { userId: user.id },
        data: { enabledAt: new Date(), recoveryHashes: codes.map((c) => this.recoveryHash(c)) },
      });
      await tx.session.updateMany({
        where: { userId: user.id, id: { not: user.sessionId }, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.record(tx, user.id, 'auth.mfa_enabled', correlationId);
      return { codes };
    });
    if (outcome.refusal) throw refused(outcome.refusal, 'CONFIRM');
    return outcome.codes!.map((c) => c.match(/.{4}/g)!.join('-'));
  }

  async disable(userId: string, correlationId: string): Promise<void> {
    await this.locked(userId, async (tx) => {
      await tx.userMfa.deleteMany({ where: { userId } });
      await this.record(tx, userId, 'auth.mfa_disabled', correlationId);
    });
  }

  /** Passes if this is off for the user. Otherwise a correct code is needed, and is used up. */
  async require(
    userId: string,
    code: string | undefined,
    { purpose, allowRecovery }: CodeUse,
    correlationId: string,
  ): Promise<void> {
    // A refusal is returned, not thrown, or the count of failures would be rolled back.
    const refusal = await this.locked(userId, async (tx, row) => {
      if (!row?.enabledAt) return null;
      if (!code) return 'MISSING' as const;
      return this.use(tx, row, code, allowRecovery, correlationId);
    });
    if (refusal) throw refused(refusal, purpose);
  }

  private async use(
    tx: Prisma.TransactionClient,
    row: MfaRow,
    input: string,
    allowRecovery: boolean,
    correlationId: string,
  ): Promise<Refusal | null> {
    const { userId } = row;
    const code = input.replace(/[\s-]/g, '').toUpperCase();
    const hash = this.recoveryHash(code);
    // Long enough that guessing is hopeless, so these work during a lock too.
    if (allowRecovery && row.recoveryHashes.includes(hash)) {
      const left = row.recoveryHashes.filter((h) => h !== hash);
      await tx.userMfa.update({
        where: { userId },
        data: { recoveryHashes: left, failures: 0, lockedUntil: null },
      });
      await this.record(tx, userId, 'auth.recovery_code_used', correlationId, {
        left: left.length,
      });
      return null;
    }
    if (row.lockedUntil && row.lockedUntil > new Date()) return 'LOCKED';

    const step = matchingStep(this.decrypt(row.secret, userId), code, Date.now());
    if (step === null) {
      const locks = row.failures + 1 >= MAX_FAILURES;
      await tx.userMfa.update({
        where: { userId },
        data: locks
          ? { failures: 0, lockedUntil: new Date(Date.now() + LOCK_MS) }
          : { failures: { increment: 1 } },
      });
      await this.record(tx, userId, 'auth.code_failed', correlationId, { locked: locks });
      return locks ? 'LOCKED' : 'WRONG';
    }
    // Someone who saw a code being typed must not be able to use it as well.
    if (row.lastStep !== null && step <= row.lastStep) return 'USED';
    await tx.userMfa.update({ where: { userId }, data: { lastStep: step, failures: 0 } });
    return null;
  }

  /** Attempts for one user take turns, so simultaneous guesses are all counted. */
  private locked<T>(
    userId: string,
    work: (tx: Prisma.TransactionClient, row: MfaRow | null) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      return work(tx, await tx.userMfa.findUnique({ where: { userId } }));
    });
  }

  private record(
    tx: Prisma.TransactionClient,
    actorId: string,
    eventType: string,
    correlationId: string,
    details: Prisma.InputJsonObject = {},
  ): Promise<void> {
    return this.audit.record({ actorType: 'USER', actorId, eventType, correlationId, details }, tx);
  }

  private recoveryHash(code: string): string {
    return createHmac('sha256', this.config.sessionSecret).update(`recovery:${code}`).digest('hex');
  }

  /** Bound to the user, so a secret copied to another row does not work there. */
  private encrypt(secret: Buffer, userId: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv).setAAD(Buffer.from(userId));
    const data = Buffer.concat([cipher.update(secret), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }
  private decrypt(stored: string, userId: string): Buffer {
    const bytes = Buffer.from(stored, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12))
      .setAAD(Buffer.from(userId))
      .setAuthTag(bytes.subarray(12, 28));
    try {
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    } catch {
      throw new Error(
        'The authenticator secret cannot be read. If SESSION_SECRET changed, run `pnpm mfa:reset`.',
      );
    }
  }
}

type MfaRow = Prisma.UserMfaGetPayload<object>;

const alreadyOn = () =>
  new ConflictException({ code: 'MFA_ALREADY_ON', message: 'Two-step sign-in is already on' });

const ANSWERS = {
  MISSING: ['MFA_REQUIRED', 'Enter the code from your authenticator app'],
  WRONG: ['WRONG_CODE', 'The code is incorrect'],
  USED: ['CODE_USED', 'That code was already used. Wait for the next one'],
  LOCKED: [
    'CODES_LOCKED',
    'Too many wrong codes. Wait 15 minutes, or sign in with a recovery code',
  ],
} as const;
function refused(reason: Refusal | 'MISSING', purpose: CodeUse['purpose']): HttpException {
  const [code, message] = ANSWERS[reason];
  if (reason === 'LOCKED') return new HttpException({ code, message }, 429);
  return purpose === 'SIGN_IN'
    ? new UnauthorizedException({ code, message })
    : new ForbiddenException({ code, message });
}
