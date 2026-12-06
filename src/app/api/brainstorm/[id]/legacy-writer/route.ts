import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, pool } from "@/db";
import { brainstormRooms } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { localQueueApiEnabled, localQueueSameOrigin } from "@/lib/collaborationQueue/localGate";
import { readLegacyWriter, readLegacyResolution, revokeLegacyWriter } from "@/lib/collaborationQueue/legacyWriterGate";
import type { QueueClient } from "@/lib/collaborationQueue/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const warning = "Panggilan provider mungkin masih berjalan atau sudah dikenakan biaya. Mencabut gate tidak membatalkan panggilan atau memastikan hasilnya. Periksa riwayat sebelum melanjutkan.";
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const disabled = () => reply({ error: "Tidak ditemukan." }, 404);
async function authorized(roomId: string) {
  if (!uuid.test(roomId)) return null;
  const user = await requireUser();
  if (!user) return null;
  const [room] = await db.select({ userId: brainstormRooms.userId, mode: brainstormRooms.mode }).from(brainstormRooms).where(eq(brainstormRooms.id, roomId)).limit(1);
  return room?.userId === user.id && (room.mode === "scene" || room.mode === "brainstorm") ? user : null;
}
async function withClient<T>(fn: (client: QueueClient) => Promise<T>) {
  const client = await pool.connect();
  try { return await fn({ query: (text, values) => client.query(text, values) }); }
  finally { client.release(); }
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  const { id } = await ctx.params;
  const user = await authorized(id);
  if (!user) return disabled();
  const params = new URL(req.url).searchParams;
  const expected = params.getAll("expectedUserId");
  if (expected.length > 1 || (expected.length && !uuid.test(expected[0]))) return reply({ error: "ID akun tidak valid." }, 400);
  if (expected.length && expected[0].toLowerCase() !== user.id.toLowerCase()) return reply({ error: "Akun berubah." }, 409);
  const requested = params.getAll("gateId");
  if (requested.length > 1 || (requested.length === 1 && !uuid.test(requested[0]))) return reply({ error: "ID gate tidak valid." }, 400);
  try {
    if (requested.length) {
      const resolution = await withClient((client) => readLegacyResolution(client, id, user.id, requested[0]));
      return reply({ resolution, warning });
    }
    const gate = await withClient((client) => readLegacyWriter(client, id, user.id));
    return reply({ gate, userId: user.id, warning });
  } catch { return reply({ error: "Status gate belum dapat dibaca." }, 500); }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!localQueueApiEnabled(process.env)) return disabled();
  if (!localQueueSameOrigin(req.url, req.headers.get("origin"), req.headers.get("host"), req.headers.get("x-forwarded-proto"))) return reply({ error: "Origin tidak valid." }, 403);
  const { id } = await ctx.params;
  const user = await authorized(id);
  if (!user) return disabled();
  const body = await req.json().catch(() => null);
  if (!body || typeof body.gateId !== "string" || !uuid.test(body.gateId) || body.confirmProviderMayStillRun !== true) return reply({ error: "ID gate dan konfirmasi risiko diperlukan." }, 400);
  if (body.expectedUserId !== undefined && (typeof body.expectedUserId !== "string" || !uuid.test(body.expectedUserId))) return reply({ error: "ID akun tidak valid." }, 400);
  if (body.expectedUserId !== undefined && body.expectedUserId.toLowerCase() !== user.id.toLowerCase()) return reply({ error: "Akun berubah." }, 409);
  try {
    const revoked = await withClient((client) => revokeLegacyWriter(client, id, user.id, body.gateId, true));
    return revoked ? reply({ revoked: true, warning }) : reply({ error: "Gate sudah berubah atau tidak ada. Periksa status kembali." }, 409);
  } catch { return reply({ error: "Gate belum dapat dicabut. Periksa status kembali." }, 500); }
}
