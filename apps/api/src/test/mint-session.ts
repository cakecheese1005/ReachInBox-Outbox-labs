// TEST-ONLY: creates a user in the TEST database and prints a session cookie, so live
// multi-process tests can call the API without the browser round-trip to Google.
import { createUserWithSession, createSender } from './helpers.js';
import { prisma } from '../lib/prisma.js';

if (!process.env.DATABASE_URL?.includes('_test')) throw new Error('test database only');
const { user, cookie } = await createUserWithSession('live');
const sender = await createSender(user.id, 'live-sender@test.local');
console.log(JSON.stringify({ cookie, senderId: sender.id }));
await prisma.$disconnect();
process.exit(0);
