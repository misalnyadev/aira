import { NextResponse } from "next/server";
import { pool } from "@/db";
import { requireUser } from "@/lib/auth";
import { localQueueApiEnabled, localQueueSameOrigin } from "@/lib/collaborationQueue/localGate";
import { clearIdleRoomHistory, deleteIdleRoom } from "@/lib/collaborationQueue/idleRoomMutations";
import type { QueueClient } from "@/lib/collaborationQueue/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const disabled = () => reply({ error: "Tidak ditemukan." }, 404);

/** Destructive operations for isolated local testing only; not the live DELETE endpoints. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  if (!localQueueSameOrigin(req.url, req.headers.get("origin"), req.headers.get("host"), req.headers.get("x-forwarded-proto"))) return reply({ error: "Origin tidak valid." }, 403);
  const { id } = await ctx.params;
  if (!uuid.test(id)) return disabled();
  const user = await requireUser();
  if (!user) return disabled();
  const body = await req.json().catch(() => null);
  if (!body || (body.action !== "clear_history" && body.action !== "delete_room") || body.confirm !== true) {
    return reply({ error: "Aksi dan konfirmasi diperlukan." }, 400);
  }
  if (body.expectedUserId !== undefined) {
    if (typeof body.expectedUserId !== "string" || !uuid.test(body.expectedUserId)) return reply({ error: "Akun tidak valid." }, 400);
    if (body.expectedUserId.toLowerCase() !== user.id.toLowerCase()) return reply({ error: "Akun berubah." }, 409);
  }
  try {
    const raw = await pool.connect();
    try {
      const client: QueueClient = { query: (text, values) => raw.query(text, values) };
      const result = body.action === "clear_history"
        ? await clearIdleRoomHistory(client, id, user.id)
        : await deleteIdleRoom(client, id, user.id);
      if (result.kind !== "completed") return reply({ error: "Ruang sedang dipakai. Periksa antrean atau gate dahulu." }, 409);
      return reply({ completed: true });
    } finally { raw.release(); }
  } catch (error) {
    if (error instanceof Error && error.message === "Room not found") return disabled();
    return reply({ error: "Operasi belum dapat diproses. Periksa status dan riwayat." }, 500);
  }
}
