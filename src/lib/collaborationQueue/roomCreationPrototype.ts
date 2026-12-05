import { createHash, randomUUID } from "node:crypto";
import type { QueueClient } from "./store";
import { tryLockOwnerMembership } from "./idleCharacterMutation";

/** Local-only transaction experiment; caller must validate room fields/limits. */
export async function createRoomWithMembershipLock(client: QueueClient, input: {
  roomId: string; userId: string; title: string; mode: "brainstorm" | "scene";
  sceneCanonical: boolean; characterIds: string[]; requestId?: string;
}) {
  if (!input.characterIds.length || new Set(input.characterIds).size !== input.characterIds.length) throw new Error("Invalid members");
  await client.query("BEGIN");
  try {
    if (!await tryLockOwnerMembership(client, input.userId)) {
      await client.query("ROLLBACK");
      return { kind: "busy" as const };
    }
    const payloadHash = createHash("sha256").update(JSON.stringify([input.title, input.mode, input.sceneCanonical, input.characterIds])).digest("hex");
    if (input.requestId) {
      const previous = await client.query("SELECT payload_hash,room_id FROM collaboration_room_creation_requests WHERE user_id=$1 AND request_id=$2", [input.userId, input.requestId]);
      if (previous.rows.length) {
        await client.query("COMMIT");
        if (previous.rows[0].payload_hash !== payloadHash) return { kind: "request_conflict" as const };
        if (!previous.rows[0].room_id) return { kind: "room_deleted" as const };
        return { kind: "existing" as const, roomId: previous.rows[0].room_id as string };
      }
    }
    // Validation must happen inside the lock and transaction, never from a stale snapshot.
    const owned = await client.query("SELECT id FROM characters WHERE user_id=$1 AND id=ANY($2::uuid[])", [input.userId, input.characterIds]);
    if (owned.rows.length !== input.characterIds.length) {
      await client.query("ROLLBACK");
      return { kind: "character_not_found" as const };
    }
    await client.query("INSERT INTO brainstorm_rooms(id,user_id,title,mode,scene_canonical) VALUES($1,$2,$3,$4,$5)", [input.roomId, input.userId, input.title, input.mode, input.sceneCanonical]);
    // now() is constant for a transaction. Separate PostgreSQL timestamps by
    // one microsecond so existing ORDER BY created_at preserves selection order.
    // Use SQL arithmetic: JavaScript Date loses PostgreSQL's microsecond precision.
    for (const [index, characterId] of input.characterIds.entries()) {
      await client.query("INSERT INTO brainstorm_room_members(id,room_id,character_id,created_at) VALUES($1,$2,$3,transaction_timestamp()+($4 * interval '1 microsecond'))", [randomUUID(), input.roomId, characterId, index]);
    }
    if (input.requestId) {
      await client.query("INSERT INTO collaboration_room_creation_requests(user_id,request_id,payload_hash,room_id) VALUES($1,$2,$3,$4)", [input.userId, input.requestId, payloadHash, input.roomId]);
    }
    await client.query("COMMIT");
    return { kind: "created" as const, roomId: input.roomId };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve original error. */ }
    throw error;
  }
}
