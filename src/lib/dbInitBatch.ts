import { sql, type SQL } from "drizzle-orm";

// Keep the original order and bound transaction/lock duration per batch.
export function buildDbInitBatches(statements: readonly SQL[], batchSize = 12): SQL[] {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("Invalid batch size");
  const batches: SQL[] = [];
  for (let start = 0; start < statements.length; start += batchSize) {
    batches.push(sql.join(statements.slice(start, start + batchSize), sql.raw(";\n")));
  }
  return batches;
}

export async function runDbInitBatches(
  batches: readonly SQL[],
  execute: (batch: SQL, index: number) => Promise<unknown>,
): Promise<void> {
  for (let index = 0; index < batches.length; index++) {
    await execute(batches[index], index);
  }
}
