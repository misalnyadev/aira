import { createHash } from "node:crypto";
import { selectMentionedTalents } from "@/lib/talentMentions";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { brainstormMessages, brainstormRooms } from "@/db/schema";
import { recordRoomTurnContinuityMemories } from "@/lib/continuityMemory";
import { withLegacyWriter } from "./legacyWriterGate";
import { queuedUserPrompt } from "./userPrompt";

/**
 * Experimental persistence only, not used by the existing chat route. The
 * dedicated client is used both for the fence and for all Drizzle writes.
 * Never call a provider or publish a stream event from inside these functions.
 * Callers must validate attachments. History deletion and coordination of other
 * writers are not yet covered by this prototype.
 */
const fence = <T>(client: PoolClient, roomId: string, userId: string, token: string, write: (db: NodePgDatabase) => Promise<T>) =>
  withLegacyWriter({ query: (text, values) => client.query(text, values) }, roomId, userId, token, () => write(drizzle(client)));

type UserMessage = { content: string; imageUrl: string | null; attachmentName: string | null; attachmentText: string | null };
type Reply = { content: string; emotion: string | null; createdAt: Date };

/** Input must already be validated, including attachment ownership. */
export async function saveFencedLegacyUser(client: PoolClient, roomId: string, userId: string, token: string, message: UserMessage) {
  return fence(client, roomId, userId, token, async (db) => (await saveSource(client, db, roomId, userId, message, false)).message);
}

/** Resolve mention selection in the same fenced transaction as the source and participant snapshot. */
export async function saveFencedLegacyUserWithMentions(client: PoolClient, roomId: string, userId: string, token: string, message: UserMessage, mode: "scene" | "brainstorm") {
  return fence(client, roomId, userId, token, (db) => saveSource(client, db, roomId, userId, message, true, mode));
}

async function saveSource(client: PoolClient, db: NodePgDatabase, roomId: string, userId: string, message: UserMessage, resolve: boolean, mode?: "scene" | "brainstorm") {
  const gate = await client.query("SELECT source_message_id FROM collaboration_legacy_writers WHERE room_id=$1", [roomId]);
  if (gate.rows[0]?.source_message_id) throw new Error("Legacy source already saved");
  if (resolve) {
    const room = await client.query("SELECT mode FROM brainstorm_rooms WHERE id=$1 AND user_id=$2", [roomId, userId]);
    if (room.rows[0]?.mode !== mode) throw new Error("Invalid room mode");
  }
  const members = await client.query(`SELECT m.character_id,c.user_id,c.name FROM brainstorm_room_members m
    JOIN characters c ON c.id=m.character_id WHERE m.room_id=$1 ORDER BY m.created_at,m.id FOR SHARE OF m,c`, [roomId]);
  if (members.rows.length < (resolve && mode === "brainstorm" ? 2 : 1) || members.rows.length > 5 || members.rows.some((member) => member.user_id !== userId)) throw new Error("Invalid room members");
  const selected = resolve ? selectMentionedTalents(message.content, members.rows.map((member) => ({ id: member.character_id as string, name: member.name as string }))).map((member) => member.id) : [];
  const [row] = await db.insert(brainstormMessages).values({ roomId, role: "user", ...message }).returning();
  await client.query("UPDATE collaboration_legacy_writers SET source_message_id=$2 WHERE room_id=$1", [roomId, row.id]);
  for (const member of members.rows) await client.query("INSERT INTO collaboration_legacy_participants(room_id,character_id) VALUES($1,$2)", [roomId, member.character_id]);
  // Snapshot the same bounded history used by the legacy route. Do not hold
  // the room lock while a provider runs or read later unrelated messages.
  const history = resolve ? await client.query(`SELECT id,role,character_id,content,image_url,attachment_name,attachment_text
    FROM brainstorm_messages WHERE room_id=$1 ORDER BY created_at DESC,id DESC LIMIT 120`, [roomId]) : { rows: [] };
  return { message: row, selected, members: members.rows.map((member) => ({ id: member.character_id as string, name: member.name as string })),
    history: history.rows.reverse().filter((item) => item.id !== row.id) };

}

type LegacyReplyFingerprint = { turn_order: number; bubble_index: number; expected_character_id: string; id: string; content: string; emotion: string | null };
function legacyReplyHash(rows: LegacyReplyFingerprint[]) {
  return createHash("sha256").update(JSON.stringify(rows.map(row => [row.turn_order, row.bubble_index, row.expected_character_id, row.id, row.content, row.emotion]))).digest("hex");
}

/** Snapshot validation only; non-participating writers may still race this read. */
export async function readValidatedLegacyReplies(client: PoolClient, roomId: string, userId: string, expectedHash: string) {
  // One snapshot includes malformed rows rather than silently dropping them.
  const bubbleRows = await client.query(`SELECT b.turn_order,b.bubble_index,b.character_id AS expected_character_id,
        m.id,m.room_id,m.role,m.character_id,m.content,m.emotion,c.name AS character_name,p.character_id AS participant_id
      FROM collaboration_legacy_bubbles b LEFT JOIN brainstorm_messages m ON m.id=b.message_id
      LEFT JOIN collaboration_legacy_participants p ON p.room_id=b.room_id AND p.character_id=b.character_id
      LEFT JOIN characters c ON c.id=b.character_id AND c.user_id=$2
      WHERE b.room_id=$1 ORDER BY b.turn_order,b.bubble_index`, [roomId, userId]);
  let turn = -1, index = 0, speaker: string | null = null;
  const speakers = new Set<string>();
  for (const row of bubbleRows.rows) {
    if (row.turn_order !== turn) {
      if (row.turn_order !== turn + 1 || speakers.has(row.expected_character_id)) throw new Error("Invalid legacy reply integrity");
      turn = row.turn_order; index = 0; speaker = row.expected_character_id;
      speakers.add(row.expected_character_id);
    }
    if (row.bubble_index !== index++ || row.expected_character_id !== speaker || !row.participant_id ||
        !row.id || row.room_id !== roomId || row.role !== "assistant" || row.character_id !== speaker ||
        typeof row.content !== "string" || !row.content.trim()) throw new Error("Invalid legacy reply integrity");
  }
  if (legacyReplyHash(bubbleRows.rows) !== expectedHash) throw new Error("Invalid legacy reply integrity");
  return bubbleRows.rows;
}

/** Save a complete talent turn atomically; publish only after this returns written. */
export async function saveFencedLegacyReply(client: PoolClient, roomId: string, userId: string, token: string, characterId: string, bubbles: readonly Reply[]) {
  if (!bubbles.length || bubbles.some((bubble) => !bubble.content.trim())) throw new Error("Invalid bubbles");
  return fence(client, roomId, userId, token, async (db) => {
    const gate = await client.query("SELECT continuity_finalized_at,reply_hash FROM collaboration_legacy_writers WHERE room_id=$1", [roomId]);
    if (gate.rows[0]?.continuity_finalized_at) throw new Error("Legacy turn already finalized");
    const member = await client.query(`SELECT 1 FROM brainstorm_room_members m JOIN characters c ON c.id=m.character_id
      JOIN collaboration_legacy_participants p ON p.room_id=m.room_id AND p.character_id=c.id
      WHERE m.room_id=$1 AND c.id=$2 AND c.user_id=$3 FOR SHARE OF m,c`, [roomId, characterId, userId]);
    if (!member.rows.length) throw new Error("Invalid room member");
    const prior = await readValidatedLegacyReplies(client, roomId, userId, gate.rows[0].reply_hash);
    const existing = await client.query("SELECT 1 FROM collaboration_legacy_bubbles WHERE room_id=$1 AND character_id=$2", [roomId, characterId]);
    if (existing.rows.length) throw new Error("Legacy turn already saved");
    const order = await client.query("SELECT COALESCE(MAX(turn_order),-1)+1 AS next FROM collaboration_legacy_bubbles WHERE room_id=$1", [roomId]);
    const saved = await db.insert(brainstormMessages).values(
      bubbles.map((bubble) => ({ roomId, role: "assistant", characterId, ...bubble })),
    ).returning();
    for (const [index, message] of saved.entries()) {
      await client.query("INSERT INTO collaboration_legacy_bubbles(room_id,character_id,turn_order,bubble_index,message_id) VALUES($1,$2,$3,$4,$5)", [roomId, characterId, order.rows[0].next, index, message.id]);
    }
    const fingerprints = [...prior, ...saved.map((message, index) => ({ turn_order: order.rows[0].next, bubble_index: index,
      expected_character_id: characterId, id: message.id, content: message.content!, emotion: message.emotion }))];
    await client.query("UPDATE collaboration_legacy_writers SET reply_hash=$2 WHERE room_id=$1", [roomId, legacyReplyHash(fingerprints)]);
    return saved;
  });
}

/** Existing experimental finalization retains the gate for explicit release. */
export function finalizeFencedLegacy(client: PoolClient, roomId: string, userId: string, token: string, input: Parameters<typeof recordRoomTurnContinuityMemories>[0]) {
  return finalizeLegacy(client, roomId, userId, token, input, false);
}

/**
 * Experimental atomic finalization and gate release. Caller must guarantee all
 * provider work has stopped. This cannot cancel an already running provider.
 */
export function finalizeAndReleaseFencedLegacy(client: PoolClient, roomId: string, userId: string, token: string, input: Parameters<typeof recordRoomTurnContinuityMemories>[0]) {
  return finalizeLegacy(client, roomId, userId, token, input, true);
}

async function finalizeLegacy(client: PoolClient, roomId: string, userId: string, token: string, input: Parameters<typeof recordRoomTurnContinuityMemories>[0], release: boolean) {
  if (input.roomId !== roomId || input.userId !== userId) throw new Error("Invalid continuity scope");
  return fence(client, roomId, userId, token, async (db) => {
    const source = await client.query(`SELECT m.content,m.image_url,m.attachment_name,m.attachment_text,m.created_at,r.mode,r.scene_canonical,r.title,g.gate_id,g.continuity_finalized_at,g.reply_hash FROM brainstorm_messages m JOIN brainstorm_rooms r ON r.id=m.room_id
      JOIN collaboration_legacy_writers g ON g.room_id=r.id AND g.source_message_id=m.id
      WHERE m.id=$1 AND m.room_id=$2 AND m.role='user' AND r.user_id=$3 AND r.mode=$4`,
      [input.sourceMessageId, roomId, userId, input.sourceMode]);
    if (!source.rows.length) throw new Error("Invalid continuity source");
    const releaseGate = async () => {
      if (!release) return;
      await client.query("INSERT INTO collaboration_legacy_resolutions(gate_id,room_id,resolution) VALUES($1,$2,'finalized')", [source.rows[0].gate_id, roomId]);
      const deleted = await client.query("DELETE FROM collaboration_legacy_writers WHERE room_id=$1 AND token=$2 RETURNING room_id", [roomId, token]);
      if (deleted.rows.length !== 1) throw new Error("Legacy gate changed");
    };
    if (source.rows[0].continuity_finalized_at) { await releaseGate(); return 0; }
    // Use the persisted original participant set, never the caller-supplied
    // list. Only currently owned characters with memory enabled receive it.
    const current = await client.query(`SELECT c.id,c.memory_enabled FROM collaboration_legacy_participants p
      JOIN characters c ON c.id=p.character_id WHERE p.room_id=$1 AND c.user_id=$2 ORDER BY c.id FOR SHARE OF c`, [roomId, userId]);
    const participants = current.rows.map((row) => ({ characterId: row.id as string, memoryEnabled: row.memory_enabled === true }));
    const sourceRow = source.rows[0];
    const bubbleRows = await readValidatedLegacyReplies(client, roomId, userId, sourceRow.reply_hash);
    const count = await recordRoomTurnContinuityMemories({
      userId, roomId, sourceMessageId: input.sourceMessageId, sourceMode: sourceRow.mode,
      sceneCanonical: sourceRow.scene_canonical, roomTitle: sourceRow.title,
      userText: queuedUserPrompt({ content: sourceRow.content, imageUrl: sourceRow.image_url, attachmentName: sourceRow.attachment_name, attachmentText: sourceRow.attachment_text }),
      hasImage: Boolean(sourceRow.image_url), occurredAt: sourceRow.created_at, participants,
      replies: bubbleRows.map((row) => ({ characterId: row.character_id, characterName: row.character_name, content: row.content })),
    }, db);
    await db.update(brainstormRooms).set({ updatedAt: new Date() }).where(eq(brainstormRooms.id, roomId));
    await client.query("UPDATE collaboration_legacy_writers SET continuity_finalized_at=clock_timestamp() WHERE room_id=$1", [roomId]);
    await releaseGate();
    return count;
  });
}
