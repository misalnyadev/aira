import type { PoolClient } from "pg";
import type { ChatTurn } from "@/lib/ai/types";
import { ProviderPreflightError } from "@/lib/ai/providerPreflight";
import { queuedUserPrompt } from "./userPrompt";
import { acquireLegacyWriter, withLegacyWriter } from "./legacyWriterGate";
import { promoteLegacyProviderKey, healLegacyProviderModel } from "./legacyProviderWrites";
import { saveFencedLegacyUserWithMentions, saveFencedLegacyReply, finalizeAndReleaseFencedLegacy, readValidatedLegacyReplies } from "./legacyFencedWrites";

/** Local-only orchestration experiment, not the live chat route. The caller
 * validates the message and media first.
 * The provider callback must settle only after all its provider work stops.
 * A throw or uncertain provider result leaves the gate for manual inspection;
 * it is never retried or automatically released. */
type Message = Parameters<typeof saveFencedLegacyUserWithMentions>[4];
type Bubble = Parameters<typeof saveFencedLegacyReply>[5][number];
type Dependencies = {
  withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  generate(characterId: string, prior: readonly { characterId: string; bubbles: readonly Bubble[] }[], context: { promptText: string; history: readonly ChatTurn[]; index: number; total: number; beforeProviderRequest: () => Promise<boolean>; promoteProviderKey: (input: Parameters<typeof promoteLegacyProviderKey>[2]) => Promise<boolean>; healProviderModel: (input: Parameters<typeof healLegacyProviderModel>[2]) => Promise<boolean> }): Promise<
    { kind: "success"; bubbles: readonly Bubble[] } | { kind: "failed" }
  >;
};

export async function runFencedLegacyLocal(input: {
  roomId: string; userId: string; mode: "scene" | "brainstorm"; message: Message;
}, deps: Dependencies) {
  const { roomId, userId, mode } = input;
  const gate = await deps.withClient((client) => acquireLegacyWriter(client, roomId, userId));
  if (gate.kind !== "acquired") return gate;
  const user = await deps.withClient((client) => saveFencedLegacyUserWithMentions(client, roomId, userId, gate.token, input.message, mode));
  if (user.kind === "stale") return { kind: "stale" as const };
  const names = new Map(user.value.members.map((member) => [member.id, member.name]));
  const promptText = queuedUserPrompt(input.message);
  const history: ChatTurn[] = user.value.history.map((item) => {
    if (item.role === "user") {
      const text = item.content || (item.image_url && !item.attachment_text ? "(mengirim gambar tanpa teks)" : "");
      const file = item.attachment_text ? `Isi file "${item.attachment_name || "lampiran"}":\n<isi-file>\n${item.attachment_text}\n</isi-file>` : "";
      return { role: "user", content: [text, file].filter(Boolean).join("\n\n") };
    }
    return { role: "assistant", content: `[${names.get(item.character_id) ?? "Karakter"}]: ${item.content}` };
  });
  let addedSource = false;
  const replies: { characterId: string; bubbles: readonly Bubble[] }[] = [];
  const failed: string[] = [];
  for (const [index, characterId] of user.value.selected.entries()) {
    const beforeProviderRequest = async () => {
      const checked = await deps.withClient((client) => withLegacyWriter(client, roomId, userId, gate.token, async () => {
        const result = await client.query(`SELECT 1 FROM collaboration_legacy_participants p
          JOIN brainstorm_room_members m ON m.room_id=p.room_id AND m.character_id=p.character_id
          JOIN characters c ON c.id=p.character_id
          WHERE p.room_id=$1 AND p.character_id=$2 AND c.user_id=$3`, [roomId, characterId, userId]);
        if (!result.rows.length) throw new Error("Invalid selected participant");
        // Recheck previously saved replies before each identity/provider attempt.
        // The transaction ends before network I/O, so this is not a lock on it.
        const state = await client.query("SELECT reply_hash FROM collaboration_legacy_writers WHERE room_id=$1 AND token=$2", [roomId, gate.token]);
        if (!state.rows.length) throw new Error("Legacy gate changed");
        await readValidatedLegacyReplies(client, roomId, userId, state.rows[0].reply_hash);
      }));
      return checked.kind === "written";
    };
    if (!await beforeProviderRequest()) return { kind: "stale" as const };
    const scope = { roomId, userId, token: gate.token, characterId };
    const promoteProviderKey = (promotion: Parameters<typeof promoteLegacyProviderKey>[2]) => deps.withClient(client => promoteLegacyProviderKey(client, scope, promotion));
    const healProviderModel = (healing: Parameters<typeof healLegacyProviderModel>[2]) => deps.withClient(client => healLegacyProviderModel(client, scope, healing));
    // No lock is held during a provider call; revocation after preflight can race.
    let generated: Awaited<ReturnType<Dependencies["generate"]>>;
    try {
      generated = await deps.generate(characterId, replies.map((reply) => ({ characterId: reply.characterId, bubbles: reply.bubbles.map((bubble) => ({ ...bubble, createdAt: new Date(bubble.createdAt) })) })), { promptText, history: history.map((item) => ({ ...item })), index, total: user.value.selected.length, beforeProviderRequest, promoteProviderKey, healProviderModel });
    } catch (error) {
      if (error instanceof ProviderPreflightError && error.claimLost) return { kind: "stale" as const };
      // A request (including model discovery) can fail after revocation without
      // another provider preflight. Report a lost gate rather than a misleading
      // provider failure, but never mask the original error while the gate lives.
      if (!await beforeProviderRequest()) return { kind: "stale" as const };
      throw error;
    }
    if (generated.kind === "failed") { failed.push(characterId); continue; }
    const saved = await deps.withClient((client) => saveFencedLegacyReply(client, roomId, userId, gate.token, characterId, generated.bubbles));
    if (saved.kind === "stale") return { kind: "stale" as const };
    const bubbles = saved.value.map((row) => ({ content: row.content ?? "", emotion: row.emotion, createdAt: row.createdAt }));
    replies.push({ characterId, bubbles });
    if (!addedSource) { history.push({ role: "user", content: promptText }); addedSource = true; }
    for (const bubble of bubbles) history.push({ role: "assistant", content: `[${names.get(characterId) ?? "Karakter"}]: ${bubble.content}` });
  }
  const finalized = await deps.withClient((client) => finalizeAndReleaseFencedLegacy(client, roomId, userId, gate.token, {
    userId, roomId, sourceMessageId: user.value.message.id, sourceMode: mode,
    // Fenced finalization reloads all values below from persisted data.
    sceneCanonical: false, roomTitle: "", userText: "", hasImage: false,
    occurredAt: user.value.message.createdAt, participants: [], replies: [],
  }));
  if (finalized.kind === "stale") return { kind: "stale" as const };
  return { kind: "completed" as const, sourceMessageId: user.value.message.id, gateId: gate.gateId, replies, failed };
}
