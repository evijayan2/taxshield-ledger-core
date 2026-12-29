import { PrismaClient } from '@prisma/client';
import { logError, logInfo } from './logger';

declare global {
  // eslint-disable-next-line no-var
  var globalPrisma: PrismaClient | undefined;
}

const isBrowser = typeof window !== 'undefined' || typeof process === 'undefined' || !process.env;
const isDev = !isBrowser && process.env?.NODE_ENV === 'development';
const isProd = !isBrowser && process.env?.NODE_ENV === 'production';

/**
 * Resolves the Prisma database URL, preferring isolated preview variables on Vercel previews.
 */
function resolvePrismaDatabaseUrl(): string | undefined {
  if (isBrowser) return undefined;
  const env = process.env;
  if (env.VERCEL_ENV === 'preview') {
    const previewUrl =
      env.PREVIEW_DATABASE_URL ||
      env.PREVIEW_POSTGRES_PRISMA_URL ||
      env.PREVIEW_POSTGRES_URL ||
      env.PREVIEW_POSTGRES_URL_NON_POOLING;
    if (previewUrl) return previewUrl;
  }
  return (
    env.DATABASE_URL ||
    env.POSTGRES_PRISMA_URL ||
    env.POSTGRES_URL ||
    env.POSTGRES_URL_NON_POOLING ||
    env.LOCAL_POSTGRES_URL
  );
}

const databaseUrl = resolvePrismaDatabaseUrl();

/**
 * Singleton instance of PrismaClient shared by core services and the OSS server.
 */
export const prisma: PrismaClient =
  globalThis.globalPrisma ||
  new PrismaClient({
    ...(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : {}),
    ...(isBrowser ? {} : { log: isDev ? ['query', 'error', 'warn'] : ['error'] }),
  });

if (!isBrowser && !isProd) {
  globalThis.globalPrisma = prisma;
}

/**
 * Connect to PostgreSQL via Prisma Client.
 */
export async function connectDatabase(): Promise<boolean> {
  if (isBrowser) {
    return true;
  }
  try {
    await prisma.$connect();
    logInfo('Successfully connected to PostgreSQL database via Prisma');
    return true;
  } catch (error) {
    logError('Failed to connect to database via Prisma', error);
    return false;
  }
}
