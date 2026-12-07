import { NextResponse } from "next/server";
import { pool } from "@/db";
import { requireUser } from "@/lib/auth";
import { clearIdleRoomHistory, deleteIdleRoom } from "./idleRoomMutations";
import { deleteIdleCharacter } from "./idleCharacterMutation";
import { localQueueDeleteRouteExperimentEnabled, localQueueSameOrigin } from "./localGate";
import type { QueueClient } from "./store";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * Isolated local-route experiment. No production or ordinary development
 * invocation. The explicit expected account prevents a stale test tab from
 * deleting after the session switches; this is not a production API design.
 */
export async function localFencedDeleteRoute(req: Request, id: string, action: "history" | "room" | "character") {
  if (!localQueueDeleteRouteExperimentEnabled(process.env)) return reply({ error: "Aksi lama dinonaktifkan selama uji antrean lokal." }, 409);
  if (!localQueueSameOrigin(req.url, req.headers.get("origin"), req.headers.get("host"), req.headers.get("x-forwarded-proto"))) return reply({ error: "Origin tidak valid." }, 403);
  const user = await requireUser();
  if (!user || !uuid.test(id)) return reply({ error: "Tidak ditemukan." }, 404);
  const expected = req.headers.get("x-local-expected-user-id");
  if (!expected || !uuid.test(expected) || expected.toLowerCase() !== user.id.toLowerCase()) return reply({ error: "Akun belum dikonfirmasi atau berubah." }, 409);
  try {
    const raw = await pool.connect();
    try {
      const client: QueueClient = { query: (text, values) => raw.query(text, values) };
      // Character deletion in this disposable fixture intentionally removes
      // DB rows only; it does not exercise production media cleanup.
      const result = action === "character" ? await deleteIdleCharacter(client, id, user.id)
        : action === "history" ? await clearIdleRoomHistory(client, id, user.id) : await deleteIdleRoom(client, id, user.id);
      if (result.kind !== "completed" && result.kind !== "deleted") return reply({ error: "Karakter atau ruang sedang dipakai. Periksa antrean dan riwayat." }, 409);
      return reply({ ok: true });
    } finally { raw.release(); }
  } catch (error) {
    if (error instanceof Error && (error.message === "Room not found" || error.message === "Character not found")) return reply({ error: "Tidak ditemukan." }, 404);
    return reply({ error: "Hasil belum pasti. Periksa status dan riwayat sebelum mengulang." }, 500);
  }
}
