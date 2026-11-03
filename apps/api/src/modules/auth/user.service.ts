import { prisma } from '../../lib/prisma.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { AuthUser, GoogleProfile } from './auth.types.js';

const authUserSelect = { id: true, email: true, name: true, avatarUrl: true } as const;

/**
 * Create-or-retrieve the user for a verified Google identity, keyed on `googleId`.
 * Profile fields are refreshed on every login (people change names and photos).
 *
 * Upsert is a single statement, so no explicit transaction is needed. If two first-time
 * logins for the same account race, the unique index on googleId lets only one INSERT win;
 * the loser gets P2002 (unique violation) and we retry, which then takes the update path.
 */
export async function upsertGoogleUser(profile: GoogleProfile): Promise<AuthUser> {
  const data = {
    email: profile.email,
    name: profile.name,
    avatarUrl: profile.avatarUrl,
    lastLoginAt: new Date(),
  };

  const run = () =>
    prisma.user.upsert({
      where: { googleId: profile.googleId },
      create: { googleId: profile.googleId, ...data },
      update: data,
      select: authUserSelect,
    });

  try {
    return await run();
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return run();
    }
    throw err;
  }
}

export function findAuthUserById(id: string): Promise<AuthUser | null> {
  return prisma.user.findUnique({ where: { id }, select: authUserSelect });
}
