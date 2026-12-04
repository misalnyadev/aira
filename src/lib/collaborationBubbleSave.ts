/**
 * Persist a complete talent turn in one database operation before publishing it.
 * The supplied insert must itself be atomic (e.g. one PostgreSQL INSERT).
 * This helper does not implement a durable queue or cross-request idempotency.
 */
export async function saveCollaborationBubbles<TInput, TSaved>(
  rows: readonly TInput[],
  insert: (rows: readonly TInput[]) => Promise<TSaved[]>,
  publish: (row: TSaved) => void,
): Promise<TSaved[]> {
  if (!rows.length) return [];
  const saved = await insert(rows);
  for (const row of saved) publish(row);
  return saved;
}
