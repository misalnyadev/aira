import { randomUUID } from "node:crypto";
import type { QueueClient } from "./store";

/** Prototype only: every legacy write must participate before this can protect a real route. */
async function transaction<T>(client: QueueClient, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try { const value = await fn(); await client.query("COMMIT"); return value; }
  catch (error) { try { await client.query("ROLLBACK"); } catch { /* preserve original error */ } throw error; }
}
async function lockRoom(client: QueueClient, roomId: string, userId: string) {
  const room = await client.query("SELECT id FROM brainstorm_rooms WHERE id=$1 AND user_id=$2 AND mode IN ('brainstorm','scene') FOR UPDATE", [roomId, userId]);
  if (!room.rows.length) throw new Error("Room not found");
}

/** Acquires a persistent gate. It deliberately has no automatic timeout or retry. */
export async function acquireLegacyWriter(client: QueueClient, roomId: string, userId: string) {
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const job = await client.query("SELECT 1 FROM collaboration_jobs WHERE room_id=$1 AND (status='active' OR continuity_finalized_at IS NULL)", [roomId]);
    if (job.rows.length) return { kind: "queue_active" as const };
    const existing = await client.query("SELECT 1 FROM collaboration_legacy_writers WHERE room_id=$1", [roomId]);
    if (existing.rows.length) return { kind: "writer_active" as const };
    const token = randomUUID();
    await client.query("INSERT INTO collaboration_legacy_writers(room_id,token) VALUES($1,$2)", [roomId, token]);
    return { kind: "acquired" as const, token };
  });
}

/**
 * All writes from a legacy operation must run via this fence in the same
 * transaction; callback must not commit, roll back, or call a provider.
 */
export async function withLegacyWriter<T>(client: QueueClient, roomId: string, userId: string, token: string, write: () => Promise<T>) {
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const gate = await client.query("SELECT 1 FROM collaboration_legacy_writers WHERE room_id=$1 AND token=$2", [roomId, token]);
    if (!gate.rows.length) return { kind: "stale" as const };
    return { kind: "written" as const, value: await write() };
  });
}

/** Caller must ensure its provider work has stopped. Losing the token requires a future explicit recovery design. */
export async function releaseLegacyWriter(client: QueueClient, roomId: string, userId: string, token: string) {
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const result = await client.query("DELETE FROM collaboration_legacy_writers WHERE room_id=$1 AND token=$2 RETURNING room_id", [roomId, token]);
    return result.rows.length === 1;
  });
}
