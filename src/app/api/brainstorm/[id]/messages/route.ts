import { localQueueApiEnabled } from "@/lib/collaborationQueue/localGate";
import { localFencedDeleteRoute } from "@/lib/collaborationQueue/localFencedDeleteRoute";
import { NextResponse } from "next/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { brainstormMessages, brainstormRoomMembers, brainstormRooms, characters } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { ensureDb } from "@/lib/dbReady";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  await ensureDb();
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: "Kamu belum masuk." }, { status: 401 });
  const { id } = await ctx.params;
  const [room] = await db.select().from(brainstormRooms).where(eq(brainstormRooms.id, id)).limit(1);
  if (!room || room.userId !== user.id) return NextResponse.json({ error: "Meja tidak ditemukan." }, { status: 404 });

  const before = new URL(req.url).searchParams.get("before");
  let cursorFound = false;
  if (before) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(before)) {
      return NextResponse.json({ error: "Penanda riwayat tidak valid." }, { status: 400 });
    }
    const [cursor] = await db.select({ id: brainstormMessages.id })
      .from(brainstormMessages)
      .where(and(eq(brainstormMessages.roomId, id), eq(brainstormMessages.id, before)))
      .limit(1);
    if (!cursor) return NextResponse.json({ error: "Penanda riwayat tidak ditemukan." }, { status: 400 });
    cursorFound = true;
  }
  const msgs = await db
    .select()
    .from(brainstormMessages)
    .where(and(eq(brainstormMessages.roomId, id), cursorFound
      ? sql`(${brainstormMessages.createdAt}, ${brainstormMessages.id}) < (SELECT "created_at", "id" FROM "brainstorm_messages" WHERE "room_id" = ${id} AND "id" = ${before})`
      : undefined))
    .orderBy(desc(brainstormMessages.createdAt), desc(brainstormMessages.id))
    .limit(201);
  const hasMore = msgs.length > 200;
  if (hasMore) msgs.pop();
  msgs.reverse();

  // Enrich assistant messages with character name/avatar
  const charMap = new Map<string, { name: string; avatarUrl: string | null }>();
  const memberRows = await db
    .select({ characterId: brainstormRoomMembers.characterId, name: characters.name, avatarUrl: characters.avatarUrl })
    .from(brainstormRoomMembers)
    .innerJoin(characters, eq(characters.id, brainstormRoomMembers.characterId))
    .where(eq(brainstormRoomMembers.roomId, id));
  for (const r of memberRows) charMap.set(r.characterId, { name: r.name, avatarUrl: r.avatarUrl });

  const out = msgs.map((m) => {
    const meta = m.characterId ? charMap.get(m.characterId) : null;
    return {
      id: m.id,
      roomId: m.roomId,
      role: m.role,
      characterId: m.characterId,
      characterName: meta?.name ?? null,
      characterAvatarUrl: meta?.avatarUrl ?? null,
      content: m.content,
      imageUrl: m.imageUrl,
      attachmentName: m.attachmentName,
      attachmentText: m.attachmentText,
      isVoiceNote: m.isVoiceNote,
      emotion: m.emotion,
      createdAt: m.createdAt.toISOString(),
    };
  });

  return NextResponse.json({ messages: out, hasMore, nextBefore: hasMore ? msgs[0]?.id : null });
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  // Only the disposable local queue test mode blocks the legacy writer.
  // Production and ordinary development never enter this branch.
  if (localQueueApiEnabled(process.env)) {
    const { id } = await ctx.params;
    return localFencedDeleteRoute(req, id, "history");
  }
  await ensureDb();
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: "Kamu belum masuk." }, { status: 401 });
  const { id } = await ctx.params;
  const [room] = await db.select().from(brainstormRooms).where(eq(brainstormRooms.id, id)).limit(1);
  if (!room || room.userId !== user.id) return NextResponse.json({ error: "Meja tidak ditemukan." }, { status: 404 });
  await db.delete(brainstormMessages).where(eq(brainstormMessages.roomId, id));
  await db.update(brainstormRooms).set({ updatedAt: new Date() }).where(eq(brainstormRooms.id, id));
  return NextResponse.json({ ok: true });
}
