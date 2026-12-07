import { buildRoomContinuitySummary, type RoomTurnReply } from "./continuitySummary";
import { and, desc, eq, ne } from "drizzle-orm";
import { db } from "@/db";
import { characterContinuityMemories } from "@/db/schema";
import { formatContinuityMemoryBlock } from "./continuityMemoryFormatting";

const MAX_MEMORY_EVENTS = 8;

type RoomTurnParticipant = {
  characterId: string;
  memoryEnabled: boolean;
};

/**
 * Simpan satu ringkasan giliran bersama per karakter yang mengaktifkan ingatan
 * jangka panjang. `occurredAt` memakai waktu pesan user (UTC di DB, diformat WIB
 * saat diberikan ke model); menghapus pesan/ruang sumber ikut menghapus memorinya.
 * Writer opsional memungkinkan pemanggil eksperimen menggunakan koneksi yang
 * sama dengan transaksinya. Pemanggil lama tetap menggunakan db seperti biasa.
 */
export async function recordRoomTurnContinuityMemories({
  userId,
  roomId,
  sourceMessageId,
  sourceMode,
  sceneCanonical,
  roomTitle,
  userText,
  hasImage,
  occurredAt,
  participants,
  replies,
}: {
  userId: string;
  roomId: string;
  sourceMessageId: string;
  sourceMode: "brainstorm" | "scene";
  sceneCanonical: boolean;
  roomTitle: string;
  userText: string;
  hasImage: boolean;
  occurredAt: Date;
  participants: RoomTurnParticipant[];
  replies: RoomTurnReply[];
}, writer: Pick<typeof db, "insert"> = db): Promise<number> {
  const enabledParticipants = participants.filter((participant) => participant.memoryEnabled);
  if (!enabledParticipants.length || !replies.length) return 0;

  const continuityStatus =
    sourceMode === "brainstorm"
      ? "planning"
      : sceneCanonical
        ? "canon"
        : "practice";
  const summary = buildRoomContinuitySummary(userText, hasImage, replies);

  if (!summary.trim()) return 0;

  await writer
    .insert(characterContinuityMemories)
    .values(
      enabledParticipants.map((participant) => ({
        userId,
        characterId: participant.characterId,
        sourceRoomId: roomId,
        sourceMessageId,
        sourceMode,
        continuityStatus,
        title: roomTitle.trim().slice(0, 120),
        summary,
        occurredAt,
      }))
    )
    .onConflictDoNothing({
      target: [
        characterContinuityMemories.characterId,
        characterContinuityMemories.sourceMessageId,
      ],
    });

  return enabledParticipants.length;
}

/** Bangun konteks kronologis yang hanya berisi ruang yang diikuti karakter ini. */
export async function buildContinuityMemoryBlock({
  userId,
  characterId,
  excludeRoomId,
}: {
  userId: string;
  characterId: string;
  excludeRoomId?: string;
}): Promise<string> {
  const baseScope = [
    eq(characterContinuityMemories.userId, userId),
    eq(characterContinuityMemories.characterId, characterId),
  ];
  const where = excludeRoomId
    ? and(...baseScope, ne(characterContinuityMemories.sourceRoomId, excludeRoomId))
    : and(...baseScope);
  const newestFirst = await db
    .select({
      sourceMode: characterContinuityMemories.sourceMode,
      continuityStatus: characterContinuityMemories.continuityStatus,
      title: characterContinuityMemories.title,
      summary: characterContinuityMemories.summary,
      occurredAt: characterContinuityMemories.occurredAt,
    })
    .from(characterContinuityMemories)
    .where(where)
    .orderBy(desc(characterContinuityMemories.occurredAt))
    .limit(MAX_MEMORY_EVENTS);

  return formatContinuityMemoryBlock(newestFirst);
}
