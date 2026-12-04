import type { QueueClient } from "./store";

/** Prototype only. All room writers must use this lock before this is safe in a route. */
async function withIdleRoom<T>(client: QueueClient, roomId: string, userId: string, mutate: () => Promise<T>) {
  await client.query("BEGIN");
  try {
    const room = await client.query("SELECT id FROM brainstorm_rooms WHERE id=$1 AND user_id=$2 AND mode IN ('brainstorm','scene') FOR UPDATE", [roomId, userId]);
    if (!room.rows.length) throw new Error("Room not found");
    const writer = await client.query("SELECT 1 FROM collaboration_legacy_writers WHERE room_id=$1", [roomId]);
    if (writer.rows.length) { await client.query("COMMIT"); return { kind: "writer_active" as const }; }
    const queue = await client.query("SELECT 1 FROM collaboration_jobs WHERE room_id=$1 AND (status='active' OR continuity_finalized_at IS NULL)", [roomId]);
    if (queue.rows.length) { await client.query("COMMIT"); return { kind: "queue_active" as const }; }
    const value = await mutate();
    await client.query("COMMIT");
    return { kind: "completed" as const, value };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve original error. */ }
    throw error;
  }
}

/** A single transaction clears history and updates the room, only when idle. */
export function clearIdleRoomHistory(client: QueueClient, roomId: string, userId: string) {
  return withIdleRoom(client, roomId, userId, async () => {
    await client.query("DELETE FROM brainstorm_messages WHERE room_id=$1", [roomId]);
    await client.query("UPDATE brainstorm_rooms SET updated_at=clock_timestamp() WHERE id=$1 AND user_id=$2", [roomId, userId]);
  });
}

/** Delete only the owned idle room; existing FK cascades determine dependent data. */
export function deleteIdleRoom(client: QueueClient, roomId: string, userId: string) {
  return withIdleRoom(client, roomId, userId, async () => {
    await client.query("DELETE FROM brainstorm_rooms WHERE id=$1 AND user_id=$2", [roomId, userId]);
  });
}
