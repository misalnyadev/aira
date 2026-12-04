import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { brainstormMessages, brainstormRooms } from "@/db/schema";
import { recordRoomTurnContinuityMemories } from "@/lib/continuityMemory";
import { withLegacyWriter } from "./legacyWriterGate";

/**
 * Experimental persistence only, not used by the existing chat route. The
 * dedicated client is used both for the fence and for all Drizzle writes.
 * Never call a provider or publish a stream event from inside these functions.
 * Callers must validate attachments and supply authentic reply content; reply
 * linkage and history deletion are not yet covered by this prototype.
 */
const fence = <T>(client: PoolClient, roomId: string, userId: string, token: string, write: (db: NodePgDatabase) => Promise<T>) =>
  withLegacyWriter({ query: (text, values) => client.query(text, values) }, roomId, userId, token, () => write(drizzle(client)));

type UserMessage = { content: string; imageUrl: string | null; attachmentName: string | null; attachmentText: string | null };
type Reply = { content: string; emotion: string | null; createdAt: Date };

/** Input must already be validated, including attachment ownership. */
export async function saveFencedLegacyUser(client: PoolClient, roomId: string, userId: string, token: string, message: UserMessage) {
  return fence(client, roomId, userId, token, async (db) => {
    const gate = await client.query("SELECT source_message_id FROM collaboration_legacy_writers WHERE room_id=$1", [roomId]);
    if (gate.rows[0]?.source_message_id) throw new Error("Legacy source already saved");
    const members = await client.query(`SELECT m.character_id,c.user_id FROM brainstorm_room_members m
      JOIN characters c ON c.id=m.character_id WHERE m.room_id=$1 ORDER BY m.character_id FOR SHARE OF m,c`, [roomId]);
    if (!members.rows.length || members.rows.length > 5 || members.rows.some((member) => member.user_id !== userId)) throw new Error("Invalid room members");
    const [row] = await db.insert(brainstormMessages).values({ roomId, role: "user", ...message }).returning();
    await client.query("UPDATE collaboration_legacy_writers SET source_message_id=$2 WHERE room_id=$1", [roomId, row.id]);
    for (const member of members.rows) await client.query("INSERT INTO collaboration_legacy_participants(room_id,character_id) VALUES($1,$2)", [roomId, member.character_id]);
    return row;
  });
}

/** Save a complete talent turn atomically; publish only after this returns written. */
export async function saveFencedLegacyReply(client: PoolClient, roomId: string, userId: string, token: string, characterId: string, bubbles: readonly Reply[]) {
  if (!bubbles.length || bubbles.some((bubble) => !bubble.content.trim())) throw new Error("Invalid bubbles");
  return fence(client, roomId, userId, token, async (db) => {
    const member = await client.query(`SELECT 1 FROM brainstorm_room_members m JOIN characters c ON c.id=m.character_id
      JOIN collaboration_legacy_participants p ON p.room_id=m.room_id AND p.character_id=c.id
      WHERE m.room_id=$1 AND c.id=$2 AND c.user_id=$3`, [roomId, characterId, userId]);
    if (!member.rows.length) throw new Error("Invalid room member");
    return db.insert(brainstormMessages).values(
      bubbles.map((bubble) => ({ roomId, role: "assistant", characterId, ...bubble })),
    ).returning();
  });
}

/** Uses the existing continuity behavior and updates the room in one fenced transaction. */
export async function finalizeFencedLegacy(client: PoolClient, roomId: string, userId: string, token: string, input: Parameters<typeof recordRoomTurnContinuityMemories>[0]) {
  if (input.roomId !== roomId || input.userId !== userId) throw new Error("Invalid continuity scope");
  return fence(client, roomId, userId, token, async (db) => {
    const source = await client.query(`SELECT 1 FROM brainstorm_messages m JOIN brainstorm_rooms r ON r.id=m.room_id
      JOIN collaboration_legacy_writers g ON g.room_id=r.id AND g.source_message_id=m.id
      WHERE m.id=$1 AND m.room_id=$2 AND m.role='user' AND r.user_id=$3 AND r.mode=$4`,
      [input.sourceMessageId, roomId, userId, input.sourceMode]);
    if (!source.rows.length) throw new Error("Invalid continuity source");
    // Use the persisted original participant set, never the caller-supplied
    // list. Only currently owned characters with memory enabled receive it.
    const current = await client.query(`SELECT c.id,c.memory_enabled FROM collaboration_legacy_participants p
      JOIN characters c ON c.id=p.character_id WHERE p.room_id=$1 AND c.user_id=$2 ORDER BY c.id FOR SHARE OF c`, [roomId, userId]);
    const participants = current.rows.map((row) => ({ characterId: row.id as string, memoryEnabled: row.memory_enabled === true }));
    const count = await recordRoomTurnContinuityMemories({ ...input, participants }, db);
    await db.update(brainstormRooms).set({ updatedAt: new Date() }).where(eq(brainstormRooms.id, roomId));
    return count;
  });
}
