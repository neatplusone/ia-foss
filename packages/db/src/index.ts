/**
 * Database access. Re-exports the generated Prisma client and a lazily-constructed
 * singleton so apps share one connection pool per process.
 */
import { PrismaClient } from '@prisma/client';

export * from '@prisma/client';

// Cache the client on globalThis, not a module-local variable. Next.js dev hot-reloads re-evaluate
// this module, which would otherwise build a NEW PrismaClient (and a new connection pool) on every
// reload until Postgres runs out of connection slots ("too many database connections"). globalThis
// survives module re-evaluation, so dev reuses one pool; in production the module loads once, so
// this stays a plain singleton.
const globalForPrisma = globalThis as unknown as { __iaFossPrisma?: PrismaClient };

export function getPrisma(): PrismaClient {
  if (!globalForPrisma.__iaFossPrisma) {
    globalForPrisma.__iaFossPrisma = new PrismaClient();
  }
  return globalForPrisma.__iaFossPrisma;
}

export type Db = PrismaClient;
