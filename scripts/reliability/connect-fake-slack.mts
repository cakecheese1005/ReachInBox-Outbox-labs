// Stores a Slack integration that points at the FAKE Slack server (test DB only).
import { connectFakeSlack } from '../../apps/api/src/test/helpers.ts';
import { prisma } from '../../apps/api/src/lib/prisma.ts';
if (!process.env.DATABASE_URL?.includes('_test')) throw new Error('test database only');
const user = await prisma.user.findFirstOrThrow({ where: { email: 'live@test.local' } });
await connectFakeSlack(user.id);
console.log('fake slack connected for', user.id);
await prisma.$disconnect();
process.exit(0);
