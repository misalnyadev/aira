import { NextResponse } from "next/server";
import { asc, eq } from "drizzle-orm";
import { db, pool } from "@/db";
import { brainstormRoomMembers, brainstormRooms, characters } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { getSupportedDocumentMimeType, MAX_DOCUMENT_TEXT_CHARS, sanitizeAttachmentFileName } from "@/lib/chatAttachmentTypes";
import { buildMemoryExtrasForTurn, generateBubbles, loadUserChatSettings, pickProviderCandidates } from "@/lib/chatEngine";
import { generateCollaborationTurn } from "@/lib/collaborationTurn";
import { checkProviderPreflight } from "@/lib/ai/providerPreflight";
import { buildTeamMemoryContext } from "@/lib/teamMemory";
import { readImageAsBase64 } from "@/lib/uploads";
import { localQueueApiEnabled, localQueueSameOrigin } from "@/lib/collaborationQueue/localGate";
import { runFencedLegacyLocal } from "@/lib/collaborationQueue/legacyFencedRunner";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 90;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const disabled = () => reply({ error: "Tidak ditemukan." }, 404);

/** Local experiment only. Not idempotent: an ambiguous response must never be automatically retried. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  if (!localQueueSameOrigin(req.url, req.headers.get("origin"), req.headers.get("host"), req.headers.get("x-forwarded-proto"))) return reply({ error: "Origin tidak valid." }, 403);
  const { id: roomId } = await ctx.params;
  if (!uuid.test(roomId)) return disabled();
  const user = await requireUser();
  if (!user) return disabled();
  const [room] = await db.select().from(brainstormRooms).where(eq(brainstormRooms.id, roomId)).limit(1);
  if (!room || room.userId !== user.id || (room.mode !== "scene" && room.mode !== "brainstorm")) return disabled();
  const mode: "scene" | "brainstorm" = room.mode;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return reply({ error: "Permintaan tidak valid." }, 400);
  if (body.expectedUserId !== undefined && (typeof body.expectedUserId !== "string" || !uuid.test(body.expectedUserId))) return reply({ error: "ID akun tidak valid." }, 400);
  if (body.expectedUserId !== undefined && body.expectedUserId.toLowerCase() !== user.id.toLowerCase()) return reply({ error: "Akun berubah." }, 409);
  const content = typeof body.content === "string" ? body.content.trim() : "";
  const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() || null : null;
  const attachmentText = typeof body.attachmentText === "string" ? body.attachmentText.trim().slice(0, MAX_DOCUMENT_TEXT_CHARS + 100) : "";
  const attachmentName = attachmentText && typeof body.attachmentName === "string" ? sanitizeAttachmentFileName(body.attachmentName) : null;
  if (attachmentText && (!attachmentName || !getSupportedDocumentMimeType(attachmentName))) return reply({ error: "Jenis file lampiran tidak didukung." }, 400);
  if (!content && !imageUrl && !attachmentText) return reply({ error: "Pesan tidak boleh kosong." }, 400);
  try {
    const image = await readImageAsBase64(imageUrl, user.id);
    if (imageUrl && !image) return reply({ error: "Gambar tidak dapat dibaca atau tidak diizinkan." }, 400);
    const result = await runFencedLegacyLocal({ roomId, userId: user.id, mode, message: { content, imageUrl, attachmentName, attachmentText: attachmentText || null } }, {
      withClient: async (fn) => { const client = await pool.connect(); try { return await fn(client); } finally { client.release(); } },
      generate: async (characterId, _prior, context) => {
        const rows = await db.select().from(brainstormRoomMembers).innerJoin(characters, eq(characters.id, brainstormRoomMembers.characterId))
          .where(eq(brainstormRoomMembers.roomId, roomId)).orderBy(asc(brainstormRoomMembers.createdAt));
        const members = rows.map((row) => row.characters);
        const character = members.find((item) => item.id === characterId && item.userId === user.id);
        if (!character || members.some((item) => item.userId !== user.id)) throw new Error("Member unavailable");
        const { profile, autoFallback } = await loadUserChatSettings(user.id);
        const turn = await generateCollaborationTurn({ userId: user.id, roomId, character, members, mode,
          sceneCanonical: room.sceneCanonical, index: context.index, total: context.total,
          // The local fenced experiment must not rotate keys/providers after
          // an ambiguous paid result; leave its gate for explicit inspection.
          promptText: context.promptText, image, history: [...context.history], profile, autoFallback, stopOnAmbiguousError: true, setStage: () => {} },
        { pickProviderCandidates, buildMemoryExtrasForTurn, buildTeamMemoryContext,
          generateBubbles: async (args) => {
            // Every identity attempt and each adapter request checks the gate;
            // the check cannot cancel a request already sent.
            await checkProviderPreflight(context.beforeProviderRequest);
            return generateBubbles({ ...args, beforeProviderRequest: context.beforeProviderRequest,
              promoteProviderKey: context.promoteProviderKey,
              healProviderModel: ({ candidate, character, deadModel, replacement }) => context.healProviderModel({
                providerId: candidate.id, providerType: candidate.type, providerBaseUrl: candidate.baseUrl,
                providerKey: candidate.apiKey, providerBackups: candidate.backupKeys, providerModel: candidate.model,
                characterProviderId: character.providerId, characterModel: character.model, deadModel, replacement,
              }),
            });
          },
        });
        if (turn.kind !== "success") return { kind: "failed" as const };
        return { kind: "success" as const, bubbles: turn.bubbles.map((bubble, index) => ({ ...bubble, createdAt: new Date(Date.now() + context.index * 100 + index + 1) })) };
      },
    });
    if (result.kind === "writer_active" || result.kind === "queue_active") return reply({ error: "Ruang masih digunakan. Periksa status dan riwayat." }, 409);
    if (result.kind === "stale") return reply({ error: "Gate berubah. Periksa status dan riwayat; provider mungkin masih berjalan." }, 409);
    return reply({ result });
  } catch {
    return reply({ error: "Hasil belum pasti. Jangan kirim ulang otomatis; periksa gate dan riwayat." }, 500);
  }
}
