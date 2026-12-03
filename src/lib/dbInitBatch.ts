import { sql, type SQL } from "drizzle-orm";

// Keep the original order and bound transaction/lock duration per batch.
export function buildDbInitBatches(statements: readonly SQL[], batchSize = 12): SQL[] {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("Invalid batch size");
  const batches: SQL[] = [];
  for (let start = 0; start < statements.length; start += batchSize) {
    // A simple-query batch is one implicit transaction. The transaction-scoped
    // lock serializes schema batches across serverless instances, including
    // when connections are managed by a transaction pooler.
    batches.push(sql.join([
      sql.raw("SELECT pg_advisory_xact_lock(1095320137, 1145194825)"),
      ...statements.slice(start, start + batchSize),
    ], sql.raw(";\n")));
  }
  return batches;
}

function isDeadlock(error: unknown): boolean {
  // Drizzle wraps pg errors in `cause`; do not inspect or log SQL or params.
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if ("code" in current && current.code === "40P01") return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

export async function runDbInitBatches(
  batches: readonly SQL[],
  execute: (batch: SQL, index: number) => Promise<unknown>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  for (let index = 0; index < batches.length; index++) {
    for (let attempt = 0; ; attempt++) {
      try {
        await execute(batches[index], index);
        break;
      } catch (error) {
        if (!isDeadlock(error) || attempt >= 2) throw error;
        console.info(`[db-init] schema batch ${index + 1}/${batches.length} deadlock; retrying`);
        await wait(100 * (attempt + 1) + Math.floor(Math.random() * 100));
      }
    }
  }
}
