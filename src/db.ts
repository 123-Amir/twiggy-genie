import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from './generated/prisma/client.js';

export type Db = PrismaClient;
export type Tx = Prisma.TransactionClient;

export const createDb = (url: string): Db =>
  new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });

/**
 * Runs `fn` in a transaction holding a row lock on the user, so every cart and order
 * write for one user is serialised. This closes add/preview/place/cancel races.
 */
export function withUserLock<T>(db: Db, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
      return fn(tx);
    },
    { maxWait: 10_000, timeout: 15_000 },
  );
}
