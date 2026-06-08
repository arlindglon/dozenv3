import { PrismaClient } from '@prisma/client'

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

// Detect environment
const isVercel = process.env.VERCEL === '1';
const isProduction = process.env.NODE_ENV === 'production';
const dbUrl = process.env.DATABASE_URL || '';
const isPostgres = dbUrl.includes('postgresql') || dbUrl.includes('postgres:');
const isSqlite = dbUrl.includes('file:');

// Configure Prisma client based on environment
function createPrismaClient(): PrismaClient {
  const config: ConstructorParameters<typeof PrismaClient>[0] = {
    log: isProduction ? ['error'] : ['query', 'error'],
  };

  // For PostgreSQL on Vercel/serverless, add connection limit to prevent pool exhaustion
  if (isPostgres && isVercel && !dbUrl.includes('connection_limit')) {
    const separator = dbUrl.includes('?') ? '&' : '?';
    config.datasources = {
      db: {
        url: `${dbUrl}${separator}connection_limit=1&pool_timeout=20`,
      },
    };
  }

  return new PrismaClient(config);
}

export const db = globalForPrisma.prisma ?? createPrismaClient();

// In development, cache the Prisma client to prevent hot-reload issues
if (!isProduction) globalForPrisma.prisma = db

// Graceful shutdown for serverless
if (isVercel || isPostgres) {
  process.on('beforeExit', async () => {
    try {
      await db.$disconnect();
    } catch {
      // Ignore disconnect errors during shutdown
    }
  });
}
