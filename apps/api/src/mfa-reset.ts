/** For someone who lost both the phone and the recovery codes. Needs access to this machine. */
import { existsSync } from 'node:fs';
import { loadConfig } from '@xau/config';
import { createPrisma } from '@xau/db';

const envFile = new URL('../../../.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

const email = process.argv[2]?.trim().toLowerCase();
if (!email) {
  console.error('Usage: pnpm mfa:reset <email>');
  process.exit(1);
}
const prisma = createPrisma(loadConfig(process.env).databaseUrl);
try {
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) throw new Error('No user has that email address');
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.userMfa.deleteMany({ where: { userId: user.id } });
    await tx.session.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.auditEvent.create({
      data: { actorType: 'SYSTEM', actorId: user.id, eventType: 'auth.mfa_reset' },
    });
    console.log(
      count > 0
        ? 'Two-step sign-in is off and all sessions are ended.'
        : 'Two-step sign-in was already off. All sessions are ended.',
    );
  });
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
