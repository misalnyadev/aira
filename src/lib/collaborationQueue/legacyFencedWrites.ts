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
 * Callers must validate room membership, source-message ownership, attachments,
 * and current memory permissions; this module does not perform those checks.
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
  return fence(client, roomId, userId, token, (db) => db.insert(brainstormMessages).values(
    bubbles.map((bubble) => ({ roomId, role: "assistant", characterId, ...bubble })),
  ).returning());
}

/** Uses the existing continuity behavior and updates the room in one fenced transaction. */
export async function finalizeFencedLegacy(client: PoolClient, roomId: string, userId: string, token: string, input: Parameters<typeof recordRoomTurnContinuityMemories>[0]) {
  if (input.roomId !== roomId || input.userId !== userId) throw new Error("Invalid continuity scope");
  return fence(client, roomId, userId, token, async (db) => {
    const count = await recordRoomTurnContinuityMemories(input, db);
    await db.update(brainstormRooms).set({ updatedAt: new Date() }).where(eq(brainstormRooms.id, roomId));
    return count;
  });
}
