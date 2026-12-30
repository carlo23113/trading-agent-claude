// Empties the browser-test database, so that no run can be blocked or satisfied by an earlier one.
import { createPrisma } from '../../packages/db/dist/index.js';

const url = process.env['DATABASE_URL'];
if (!url || !/_e2e_test$/.test(new URL(url).pathname))
  throw new Error('Refusing to empty a database whose name does not end in _e2e_test');

const prisma = createPrisma(url);
try {
  const tables = await prisma.$queryRaw`
    SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => t.name).join(', ')} CASCADE`);
} finally {
  await prisma.$disconnect();
}
