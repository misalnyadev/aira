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
  if (typeof body.expectedUserId !== "string" || !uuid.test(body.expectedUserId)) return reply({ error: "ID akun diperlukan." }, 400);
  if (body.expectedUserId.toLowerCase() !== user.id.toLowerCase()) return reply({ error: "Akun berubah. Masuk kembali ke akun asal." }, 409);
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

/** Read-only recovery: unknown does not prove that an in-flight POST failed. */
export async function GET(req: Request) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  const user = await requireUser();
  if (!user) return disabled();
  const params = new URL(req.url).searchParams;
  const expected = params.getAll("expectedUserId");
  if (expected.length !== 1 || !uuid.test(expected[0])) return reply({ error: "ID akun diperlukan." }, 400);
  if (expected[0].toLowerCase() !== user.id.toLowerCase()) return reply({ error: "Akun berubah. Masuk kembali ke akun asal." }, 409);
  const ids = params.getAll("requestId");
  if (ids.length !== 1 || !uuid.test(ids[0])) return reply({ error: "ID permintaan tidak valid." }, 400);
  try {
    const result = await pool.query(`SELECT r.id AS room_id FROM collaboration_room_creation_requests c
      LEFT JOIN brainstorm_rooms r ON r.id=c.room_id AND r.user_id=c.user_id
      WHERE c.user_id=$1 AND c.request_id=$2`, [user.id, ids[0]]);
    if (!result.rows.length) return reply({ status: "unknown" });
    if (!result.rows[0].room_id) return reply({ status: "unavailable" });
    return reply({ status: "created", roomId: result.rows[0].room_id });
  } catch {
    return reply({ error: "Status belum dapat diperiksa." }, 500);
  }
}
