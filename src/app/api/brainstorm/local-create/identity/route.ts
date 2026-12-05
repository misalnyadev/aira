import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { localQueueApiEnabled } from "@/lib/collaborationQueue/localGate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
/** Identity only for coordinating this isolated local test panel. */
export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  if (!localQueueApiEnabled(process.env)) return NextResponse.json({ error: "Tidak ditemukan." }, { status: 404, headers });
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: "Tidak ditemukan." }, { status: 404, headers });
  return NextResponse.json({ userId: user.id }, { headers });
}
