import { hash } from 'argon2';
import { existsSync } from 'node:fs';
import { loadConfig } from '@xau/config';
import { createPrisma, initPaperAccount } from '@xau/db';

const envFile = new URL('../../../.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

const config = loadConfig(process.env);
if (config.appEnv !== 'local' && config.appEnv !== 'ci')
  throw new Error('Fixture seeding is only allowed in local and ci environments');

const email = process.env['SEED_OWNER_EMAIL']?.trim().toLowerCase();
const password = process.env['SEED_OWNER_PASSWORD'];
if (!email || !password || password.length < 12) {
  console.error('Set SEED_OWNER_EMAIL and a SEED_OWNER_PASSWORD of 12+ characters in .env first.');
  process.exit(1);
}

const prisma = createPrisma(config.databaseUrl);
try {
  const passwordHash = await hash(password);
  await prisma.$transaction(async (tx) => {
    // Re-seeding never resets an existing password or run state.
    const owner = await tx.user.upsert({
      where: { email },
      update: {},
      create: { email, passwordHash, role: 'OWNER' },
    });
    const account = await tx.brokerAccount.upsert({
      where: {
        brokerServer_accountIdentifier: { brokerServer: 'simulator', accountIdentifier: 'SIM-1' },
      },
      update: {},
      create: {
        ownerId: owner.id,
        mode: 'PAPER',
        brokerServer: 'simulator',
        accountIdentifier: 'SIM-1',
        currency: 'USD',
        expectedTradeMode: 'SIMULATED',
        enabled: true,
      },
    });
    await tx.controlState.upsert({
      where: { accountId: account.id },
      update: {},
      create: { accountId: account.id, mode: 'PAPER' },
    });
    await initPaperAccount(tx, account.id, config.paper.startingBalance);
    console.log(`Seeded owner ${email} and simulated account ${account.id}.`);
  });
} finally {
  await prisma.$disconnect();
}
