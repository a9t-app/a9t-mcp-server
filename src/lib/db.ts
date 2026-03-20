import pg from "pg";

/**
 * Connection pool for the app database (any Postgres — including hosted Supabase).
 */
export function createDatabasePool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}
