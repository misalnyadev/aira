import type { QueueClient } from "./store";

/**
 * Experimental protocol for coordinating membership changes. Every operation
 * that adds/removes a room membership for this user MUST acquire this lock in
 * the same transaction before changing membership. Existing routes do not.
 */
export async function tryLockOwnerMembership(client: QueueClient, userId: string) {
  const result = await client.query("SELECT pg_try_advisory_xact_lock(1095320138, hashtext($1)) AS acquired", [userId]);
  return result.rows[0]?.acquired === true;
}

/**
 * Local prototype only: deletes database rows, not storage objects. It is not
 * safe to call from the real route until every membership writer cooperates.
 * NOWAIT prevents a character/room lock-order inversion from hanging workers.
 */
export async function deleteIdleCharacter(
  client: QueueClient,
  characterId: string,
  userId: string,
  options?: { captureInventory?: (client: QueueClient, characterId: string, userId: string) => Promise<void> },
) {
  await client.query("BEGIN");
  try {
    if (!await tryLockOwnerMembership(client, userId)) {
      await client.query("ROLLBACK");
      return { kind: "busy" as const };
    }
    const owned = await client.query("SELECT id FROM characters WHERE id=$1 AND user_id=$2", [characterId, userId]);
    if (!owned.rows.length) throw new Error("Character not found");
    // Never filter to just this owner's rooms: malformed foreign memberships
    // must also prevent deletion when their room is busy.
    const rooms = await client.query(`SELECT r.id FROM brainstorm_rooms r
      WHERE EXISTS (SELECT 1 FROM brainstorm_room_members m WHERE m.room_id=r.id AND m.character_id=$1)
      ORDER BY r.id FOR UPDATE OF r NOWAIT`, [characterId]);
    const ids = rooms.rows.map((room) => room.id as string);
    const active = await client.query(`SELECT 1 FROM collaboration_legacy_writers WHERE room_id=ANY($1::uuid[])
      UNION ALL SELECT 1 FROM collaboration_jobs WHERE room_id=ANY($1::uuid[]) AND (status='active' OR continuity_finalized_at IS NULL) LIMIT 1`, [ids]);
    if (active.rows.length) { await client.query("ROLLBACK"); return { kind: "room_active" as const }; }
    const locked = await client.query("SELECT id FROM characters WHERE id=$1 AND user_id=$2 FOR UPDATE NOWAIT", [characterId, userId]);
    if (!locked.rows.length) throw new Error("Character not found");
    // Only experimental callers can supply a transaction-local inventory writer.
    // Failure must roll back deletion; no external I/O belongs in this callback.
    if (options?.captureInventory) await options.captureInventory(client, characterId, userId);
    await client.query("DELETE FROM characters WHERE id=$1 AND user_id=$2", [characterId, userId]);
    await client.query("COMMIT");
    return { kind: "deleted" as const };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve original error. */ }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") return { kind: "busy" as const };
    throw error;
  }
}
