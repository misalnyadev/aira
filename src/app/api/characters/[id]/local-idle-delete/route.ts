import { NextResponse } from "next/server";
import { pool } from "@/db";
import { requireUser } from "@/lib/auth";
import { localQueueApiEnabled, localQueueSameOrigin } from "@/lib/collaborationQueue/localGate";
import { deleteIdleCharacter } from "@/lib/collaborationQueue/idleCharacterMutation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const disabled = () => reply({ error: "Tidak ditemukan." }, 404);

/** Dummy database only: cascades database rows, deliberately does not delete media. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  if (!localQueueSameOrigin(req.url, req.headers.get("origin"), req.headers.get("host"), req.headers.get("x-forwarded-proto"))) return reply({ error: "Origin tidak valid." }, 403);
  const { id } = await ctx.params;
  if (!uuid.test(id)) return disabled();
  const user = await requireUser();
  if (!user) return disabled();
  const body = await req.json().catch(() => null);
  if (!body || body.confirm !== true || typeof body.expectedUserId !== "string" || !uuid.test(body.expectedUserId)) return reply({ error: "Akun dan konfirmasi diperlukan." }, 400);
  if (body.expectedUserId.toLowerCase() !== user.id.toLowerCase()) return reply({ error: "Akun berubah." }, 409);
  try {
    const raw = await pool.connect();
    try {
      const result = await deleteIdleCharacter({ query: (text, values) => raw.query(text, values) }, id, user.id);
      if (result.kind !== "deleted") return reply({ error: "Karakter atau ruang sedang dipakai. Periksa antrean dan gate." }, 409);
      return reply({ deleted: true });
    } finally { raw.release(); }
  } catch (error) {
    if (error instanceof Error && error.message === "Character not found") return disabled();
    return reply({ error: "Hasil belum pasti. Periksa karakter dan ruang sebelum mengambil keputusan." }, 500);
  }
}
