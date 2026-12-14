import { NextResponse } from "next/server";
import { asc, eq, getTableColumns, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { brainstormRoomMembers, brainstormRooms, characters } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { getSupportedDocumentMimeType, MAX_DOCUMENT_TEXT_CHARS, sanitizeAttachmentFileName } from "@/lib/chatAttachmentTypes";
import { buildMemoryExtrasForTurn, generateBubbles, loadUserChatSettings, pickProviderCandidates } from "@/lib/chatEngine";
import { readImageAsBase64 } from "@/lib/uploads";
import { QueueContextIntegrityError, createQueue, findQueueReplay, findActiveQueue, readQueueStatus, resolveUncertainTurn, finalizeQueueContinuity, type QueueClient } from "@/lib/collaborationQueue/store";
import { processQueuedTurn } from "@/lib/collaborationQueue/worker";
import { readLocalGuardedMemory } from "@/lib/collaborationQueue/localMemorySnapshot";
import { localQueueApiEnabled, localQueueSameOrigin } from "@/lib/collaborationQueue/localGate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 90;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// This experimental endpoint is deliberately impossible to enable in a
// production build, including Vercel previews; it is not the live chat path.
function disabled() { return NextResponse.json({ error: "Tidak ditemukan." }, { status: 404 }); }
async function withClient<T>(fn: (client: QueueClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { return await fn({ query: (text, values) => client.query(text, values) }); }
  finally { client.release(); }
}
// Only for explicitly configured, isolated local test databases. The test
// fixture must be installed manually; nothing applies this schema on startup.
function revisionExperimentEnabled() {
  return localQueueApiEnabled(process.env) && process.env.COLLABORATION_QUEUE_REVISION_TEST === "1";
}
async function loadRoom(userId: string, roomId: string) {
  const [room] = await db.select().from(brainstormRooms).where(eq(brainstormRooms.id, roomId)).limit(1);
  if (!room || room.userId !== userId || (room.mode !== "scene" && room.mode !== "brainstorm")) return null;
  const mode: "scene" | "brainstorm" = room.mode;
  // Do not read team notes into the queue snapshot. Participants' ordinary
  // identity fields still feed the existing room anchor and prompt.
  const queueCharacter = { ...getTableColumns(characters), sharedTeamMemory: sql<string>`''::text` };
  if (revisionExperimentEnabled()) {
    // Character data and revision must come from the same SQL snapshot.
    const rows = await db.select({ character: { ...queueCharacter, memorySummary: sql<string>`''::text` },
      revision: sql<string | null>`CASE WHEN EXISTS (SELECT 1 FROM pg_trigger t
        WHERE t.tgrelid='characters'::regclass AND t.tgname='test_memory_toggle_revision'
          AND t.tgenabled='A' AND t.tgfoid='test_record_memory_toggle()'::regprocedure)
        THEN (select revision::text from test_memory_toggle_versions where character_id=${characters.id}) ELSE NULL END` })
      .from(brainstormRoomMembers).innerJoin(characters, eq(characters.id, brainstormRoomMembers.characterId))
      .where(eq(brainstormRoomMembers.roomId, roomId)).orderBy(asc(brainstormRoomMembers.createdAt));
    const settings = await loadUserChatSettings(userId);
    return { mode, sceneCanonical: room.sceneCanonical, members: rows.map((row) => row.character),
      memoryRevisions: Object.fromEntries(rows.map((row) => [row.character.id, row.revision])), ...settings };
  }
  const rows = await db.select({ character: queueCharacter }).from(brainstormRoomMembers).innerJoin(characters, eq(characters.id, brainstormRoomMembers.characterId))
    .where(eq(brainstormRoomMembers.roomId, roomId)).orderBy(asc(brainstormRoomMembers.createdAt));
  const settings = await loadUserChatSettings(userId);
  return { mode, sceneCanonical: room.sceneCanonical, members: rows.map((row) => row.character), ...settings };
}
async function getAuthorizedRoom(roomId: string) {
  if (!uuid.test(roomId)) return null;
  const user = await requireUser();
  if (!user) return null;
  const [room] = await db.select({ userId: brainstormRooms.userId }).from(brainstormRooms).where(eq(brainstormRooms.id, roomId)).limit(1);
  return room?.userId === user.id ? user : null;
}
async function statusForRoom(roomId: string, userId: string, jobId: string) {
  const status = await withClient((client) => readQueueStatus(client, jobId, userId));
  return status.roomId === roomId ? status : null;
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  const { id: roomId } = await ctx.params;
  const user = await getAuthorizedRoom(roomId);
  if (!user) return disabled();
  try {
    const requested = new URL(req.url).searchParams.get("jobId");
    if (requested && !uuid.test(requested)) return NextResponse.json({ error: "ID antrean tidak valid." }, { status: 400 });
    const id = requested || await withClient((client) => findActiveQueue(client, roomId, user.id));
    if (!id) return NextResponse.json({ queue: null });
    const queue = await statusForRoom(roomId, user.id, id);
    return queue ? NextResponse.json({ queue }) : disabled();
  } catch (error) {
    if (error instanceof Error && error.message === "Queue not found") return disabled();
    return NextResponse.json({ error: "Status antrean belum dapat dibaca." }, { status: 500 });
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  if (!localQueueSameOrigin(req.url, req.headers.get("origin"), req.headers.get("host"), req.headers.get("x-forwarded-proto"))) return NextResponse.json({ error: "Origin tidak valid." }, { status: 403 });
  const { id: roomId } = await ctx.params;
  const user = await getAuthorizedRoom(roomId);
  if (!user) return disabled();
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Permintaan tidak valid." }, { status: 400 });
  const id = typeof body.jobId === "string" ? body.jobId : "";
  if (!uuid.test(id)) return NextResponse.json({ error: "ID antrean tidak valid." }, { status: 400 });
  try {
    if (body.action === "create") {
      const content = typeof body.content === "string" ? body.content.trim() : "";
      const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() || null : null;
      const attachmentText = typeof body.attachmentText === "string" ? body.attachmentText.trim().slice(0, MAX_DOCUMENT_TEXT_CHARS + 100) : "";
      const attachmentName = attachmentText && typeof body.attachmentName === "string" ? sanitizeAttachmentFileName(body.attachmentName) : null;
      if (attachmentText && (!attachmentName || !getSupportedDocumentMimeType(attachmentName))) return NextResponse.json({ error: "Jenis file lampiran tidak didukung." }, { status: 400 });
      if (!content && !imageUrl && !attachmentText) return NextResponse.json({ error: "Pesan tidak boleh kosong." }, { status: 400 });
      const input = { id, roomId, userId: user.id, content, imageUrl, attachmentName, attachmentText: attachmentText || null, characterIds: [], resolveMentionsInTransaction: true };
      if (imageUrl) {
        // An exact committed replay needs no media read. A new job still must
        // validate ownership/access before insertion; never hold a room lock over R2.
        const replay = await withClient((client) => findQueueReplay(client, input));
        if (replay) return NextResponse.json({ created: replay });
        if (!await readImageAsBase64(imageUrl, user.id)) {
          // Another request might have committed while validation was in flight.
          const lateReplay = await withClient((client) => findQueueReplay(client, input));
          if (lateReplay) return NextResponse.json({ created: lateReplay });
          return NextResponse.json({ error: "Gambar tidak dapat dibaca atau tidak diizinkan. Jika permintaan lain masih berjalan, periksa status sebelum mengulang." }, { status: 400 });
        }
      }
      const created = await withClient((client) => createQueue(client, input));
      return NextResponse.json({ created });
    }
    if (body.action !== "step" && body.action !== "resolve" && body.action !== "finalize") return NextResponse.json({ error: "Aksi tidak valid." }, { status: 400 });
    const queue = await statusForRoom(roomId, user.id, id);
    if (!queue) return disabled();
    if (body.action === "finalize") {
      const result = await withClient((client) => finalizeQueueContinuity(client, id, user.id));
      return NextResponse.json({ result });
    }
    if (body.action === "resolve") {
      if (!Number.isSafeInteger(body.ordinal) || body.ordinal < 0 || !Number.isSafeInteger(body.uncertaintyVersion) || body.uncertaintyVersion < 1 || (body.choice !== "retry" && body.choice !== "skip")) {
        return NextResponse.json({ error: "Pilihan pemulihan tidak valid." }, { status: 400 });
      }
      if (body.choice === "retry" && body.confirmProviderMayStillRun !== true) {
        return NextResponse.json({ error: "Konfirmasi risiko panggilan dan biaya ganda diperlukan sebelum mengizinkan retry." }, { status: 400 });
      }
      const changed = await withClient((client) => resolveUncertainTurn(client, id, user.id, body.ordinal, body.choice, body.uncertaintyVersion));
      return NextResponse.json({ changed });
    }
    if (!Number.isSafeInteger(body.ordinal) || body.ordinal < 0 || !Number.isSafeInteger(body.uncertaintyVersion) || body.uncertaintyVersion < 0) {
      return NextResponse.json({ error: "Giliran atau versi tidak valid." }, { status: 400 });
    }
    const memoryRevisionGuard = revisionExperimentEnabled() ? async (ownerId: string, characterId: string, revision: string) =>
      withClient(async (client) => {
        const result = await client.query(`SELECT 1 FROM characters c LEFT JOIN test_memory_toggle_versions v ON v.character_id=c.id
          WHERE c.id=$1 AND c.user_id=$2 AND c.memory_enabled=true AND v.revision::text=$3
            AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid='characters'::regclass AND t.tgname='test_memory_toggle_revision'
              AND t.tgenabled='A' AND t.tgfoid='test_record_memory_toggle()'::regprocedure)`, [characterId, ownerId, revision]);
        return result.rows.length === 1;
      }) : undefined;
    const guardedMemoryReader = revisionExperimentEnabled()
      ? (input: Parameters<typeof readLocalGuardedMemory>[1]) => withClient((client) => readLocalGuardedMemory(client, input))
      : undefined;
    const result = await processQueuedTurn(id, user.id, { withClient, loadRoom, loadImage: readImageAsBase64, memoryRevisionGuard, guardedMemoryReader,
      turnDeps: { pickProviderCandidates, buildMemoryExtrasForTurn, buildTeamMemoryContext: async () => "", generateBubbles } },
      { ordinal: body.ordinal, uncertaintyVersion: body.uncertaintyVersion });
    return NextResponse.json({ result });
  } catch (error) {
    if (error instanceof QueueContextIntegrityError) return NextResponse.json({ code: "QUEUE_CONTEXT_INTEGRITY", error: "Giliran atau jawaban antrean tidak lengkap atau tidak sesuai. Periksa status dan riwayat sebelum melanjutkan." }, { status: 409 });
    if (error instanceof Error && error.message === "Room not found") return disabled();
    if (error instanceof Error && error.message === "Invalid room members") return NextResponse.json({ error: "Anggota ruangan tidak valid." }, { status: 400 });
    if (error instanceof Error && (error.message === "Room has an active queue" || error.message === "Room has a legacy writer" || error.message === "Request ID conflict")) {
      return NextResponse.json({ error: "Antrean masih aktif atau ID permintaan sudah dipakai untuk pesan lain." }, { status: 409 });
    }
    // Never expose database/provider error text, source content or keys.
    return NextResponse.json({ error: "Antrean belum dapat diproses. Periksa status sebelum mencoba lagi." }, { status: 500 });
  }
}
