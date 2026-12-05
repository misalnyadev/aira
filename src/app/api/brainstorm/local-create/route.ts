import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { pool } from "@/db";
import { requireUser } from "@/lib/auth";
import { MAX_COLLABORATION_MEMBERS } from "@/lib/collaborationRoom";
import { localQueueApiEnabled, localQueueSameOrigin } from "@/lib/collaborationQueue/localGate";
import { createRoomWithMembershipLock } from "@/lib/collaborationQueue/roomCreationPrototype";
import type { QueueClient } from "@/lib/collaborationQueue/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const disabled = () => reply({ error: "Tidak ditemukan." }, 404);

/** Isolated local-test adapter, not the live room creation API. */
export async function POST(req: Request) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  if (!localQueueSameOrigin(req.url, req.headers.get("origin"), req.headers.get("host"), req.headers.get("x-forwarded-proto"))) return reply({ error: "Origin tidak valid." }, 403);
  const user = await requireUser();
  if (!user) return disabled();
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return reply({ error: "Body tidak valid." }, 400);
  const mode = body.mode ?? "brainstorm";
  if ((mode !== "brainstorm" && mode !== "scene") || (body.title !== undefined && typeof body.title !== "string") ||
      (body.sceneCanonical !== undefined && typeof body.sceneCanonical !== "boolean") || typeof body.requestId !== "string" || !uuid.test(body.requestId) || !Array.isArray(body.characterIds) ||
      body.characterIds.length > MAX_COLLABORATION_MEMBERS || body.characterIds.some((id: unknown) => typeof id !== "string" || !uuid.test(id.trim()))) {
    return reply({ error: "Pilihan ruang tidak valid." }, 400);
  }
  const characterIds = [...new Set<string>(body.characterIds.map((id: string) => id.trim().toLowerCase()))];
  if (characterIds.length < (mode === "scene" ? 1 : 2)) return reply({ error: "Jumlah karakter tidak valid." }, 400);
  const title = (body.title?.trim() || (mode === "scene" ? "Adegan Baru" : "Meja Diskusi Baru")).slice(0, 80);
  const roomId = randomUUID();
  try {
    const raw = await pool.connect();
    try {
      const client: QueueClient = { query: (text, values) => raw.query(text, values) };
      const result = await createRoomWithMembershipLock(client, { roomId, userId: user.id, mode, title, sceneCanonical: mode === "scene" && body.sceneCanonical === true, characterIds, requestId: body.requestId.toLowerCase() });
      if (result.kind === "busy") return reply({ error: "Keanggotaan sedang diubah. Coba lagi setelah operasi selesai." }, 409);
      if (result.kind === "character_not_found") return reply({ error: "Salah satu karakter tidak ditemukan." }, 404);
      if (result.kind === "request_conflict") return reply({ error: "ID permintaan sudah dipakai dengan pilihan berbeda." }, 409);
      if (result.kind === "room_deleted") return reply({ error: "Ruang dari permintaan ini sudah dihapus. Gunakan ID baru untuk membuat ruang baru." }, 410);
      return reply({ roomId: result.roomId, existing: result.kind === "existing" }, result.kind === "existing" ? 200 : 201);
    } finally { raw.release(); }
  } catch {
    return reply({ error: "Ruang belum dapat dibuat. Periksa daftar ruang sebelum mencoba lagi." }, 500);
  }
}
