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
 * Callers must validate attachments and supply the original participant/reply
 * snapshot; this module does not prove that snapshot belongs to one turn.
 */
const fence = <T>(client: PoolClient, roomId: string, userId: string, token: string, write: (db: NodePgDatabase) => Promise<T>) =>
  withLegacyWriter({ query: (text, values) => client.query(text, values) }, roomId, userId, token, () => write(drizzle(client)));

type UserMessage = { content: string; imageUrl: string | null; attachmentName: string | null; attachmentText: string | null };
type Reply = { content: string; emotion: string | null; createdAt: Date };

/** Input must already be validated, including attachment ownership. */
export async function saveFencedLegacyUser(client: PoolClient, roomId: string, userId: string, token: string, message: UserMessage) {
  return fence(client, roomId, userId, token, async (db) => {
    const [row] = await db.insert(brainstormMessages).values({ roomId, role: "user", ...message }).returning();
    return row;
  });
}

/** Save a complete talent turn atomically; publish only after this returns written. */
export async function saveFencedLegacyReply(client: PoolClient, roomId: string, userId: string, token: string, characterId: string, bubbles: readonly Reply[]) {
  if (!bubbles.length || bubbles.some((bubble) => !bubble.content.trim())) throw new Error("Invalid bubbles");
  return fence(client, roomId, userId, token, async (db) => {
    const member = await client.query(`SELECT 1 FROM brainstorm_room_members m JOIN characters c ON c.id=m.character_id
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
      WHERE m.id=$1 AND m.room_id=$2 AND m.role='user' AND r.user_id=$3 AND r.mode=$4`,
      [input.sourceMessageId, roomId, userId, input.sourceMode]);
    if (!source.rows.length) throw new Error("Invalid continuity source");
    const ids = input.participants.map((participant) => participant.characterId);
    if (new Set(ids).size !== ids.length || ids.length > 5) throw new Error("Invalid continuity participants");
    // Lock the toggle rows through the insert so a concurrent settings change
    // cannot interleave between checking a toggle and saving its memory.
    const current = await client.query(`SELECT c.id,c.memory_enabled FROM characters c
      JOIN brainstorm_room_members m ON m.character_id=c.id AND m.room_id=$1
      WHERE c.user_id=$2 AND c.id=ANY($3::uuid[]) ORDER BY c.id FOR SHARE OF c`, [roomId, userId, ids]);
    if (current.rows.length !== ids.length) throw new Error("Invalid continuity participants");
    const toggles = new Map(current.rows.map((row) => [row.id as string, row.memory_enabled === true]));
    const participants = input.participants.map((participant) => ({ characterId: participant.characterId, memoryEnabled: toggles.get(participant.characterId) === true }));
    const count = await recordRoomTurnContinuityMemories({ ...input, participants }, db);
    await db.update(brainstormRooms).set({ updatedAt: new Date() }).where(eq(brainstormRooms.id, roomId));
    return count;
  });
}
