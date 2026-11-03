import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { env } from '../config/env.js';

// Prisma 7 talks to Postgres through a driver adapter (node-postgres here).
const adapter = new PrismaPg({ connectionString: env.DATABASE_URL });

// One client per process. It manages its own connection pool.
export const prisma = new PrismaClient({ adapter });

export async function disconnectPrisma(): Promise<void> {
  await prisma.$disconnect();
}
