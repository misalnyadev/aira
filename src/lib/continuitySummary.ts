/** Shared formatting for room continuity; pure so queued and legacy turns agree. */
export type RoomTurnReply = { characterId: string | null; characterName: string | null; content: string };
export function buildRoomContinuitySummary(userText: string, hasImage: boolean, replies: readonly RoomTurnReply[]): string {
  const userLine = (userText.trim() || (hasImage ? "(pengguna membagikan gambar)" : "")).slice(0, 360);
  const replyGroups = new Map<string, { name: string; content: string }>();
  for (const reply of replies) {
    const content = reply.content.trim();
    if (!content) continue;
    const key = reply.characterId ?? reply.characterName ?? "character";
    const group = replyGroups.get(key) ?? { name: reply.characterName || "Karakter", content: "" };
    group.content = `${group.content} ${content}`.trim().slice(0, 250);
    replyGroups.set(key, group);
  }
  const replyLines = [...replyGroups.values()].map(({ name, content }) => `${name}: ${content}`);
  return [userLine ? `Pengguna: ${userLine}` : "Pengguna memulai giliran tanpa teks.", ...replyLines].join("\n").slice(0, 1_200);
}
