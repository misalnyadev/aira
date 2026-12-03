import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { defaultSslConfig, explicitPgSslMode } from "./sslConfig";

const databaseUrl: string = process.env.DATABASE_URL ?? "";

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
};

function buildPool(): Pool {
  return new Pool({
    connectionString: explicitPgSslMode(databaseUrl),
    ssl: defaultSslConfig(databaseUrl),
    // Serverless: jangan menahan koneksi terlalu banyak / terlalu lama.
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 15_000,
  });
}

export const pool = globalForDb.__arenaNextJsPostgresqlPool ?? buildPool();

if (process.env.NODE_ENV !== "production") {
  globalForDb.__arenaNextJsPostgresqlPool = pool;
}

export const db = drizzle(pool);
