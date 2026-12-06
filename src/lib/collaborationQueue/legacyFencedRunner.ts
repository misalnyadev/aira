import type { PoolClient } from "pg";
import { acquireLegacyWriter, withLegacyWriter } from "./legacyWriterGate";
import { saveFencedLegacyUser, saveFencedLegacyReply, finalizeAndReleaseFencedLegacy } from "./legacyFencedWrites";

/** Local-only orchestration experiment, not the live chat route. The caller
 * validates the message, media, member order and mention selection first.
 * The provider callback must settle only after all its provider work stops.
 * A throw or uncertain provider result leaves the gate for manual inspection;
 * it is never retried or automatically released. */
type Message = Parameters<typeof saveFencedLegacyUser>[4];
type Bubble = Parameters<typeof saveFencedLegacyReply>[5][number];
type Dependencies = {
  withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  generate(characterId: string, prior: readonly { characterId: string; bubbles: readonly Bubble[] }[]): Promise<
    { kind: "success"; bubbles: readonly Bubble[] } | { kind: "failed" }
  >;
};

export async function runFencedLegacyLocal(input: {
  roomId: string; userId: string; mode: "scene" | "brainstorm"; message: Message; characterIds: readonly string[];
}, deps: Dependencies) {
  if (new Set(input.characterIds).size !== input.characterIds.length || input.characterIds.length > 5) throw new Error("Invalid selected turns");
  const { roomId, userId, mode } = input;
  const gate = await deps.withClient((client) => acquireLegacyWriter(client, roomId, userId));
  if (gate.kind !== "acquired") return gate;
  const user = await deps.withClient((client) => saveFencedLegacyUser(client, roomId, userId, gate.token, input.message));
  if (user.kind === "stale") return { kind: "stale" as const };
  const replies: { characterId: string; bubbles: readonly Bubble[] }[] = [];
  const failed: string[] = [];
  for (const characterId of input.characterIds) {
    const checked = await deps.withClient((client) => withLegacyWriter(client, roomId, userId, gate.token, async () => {
      const result = await client.query(`SELECT 1 FROM collaboration_legacy_participants p
        JOIN brainstorm_room_members m ON m.room_id=p.room_id AND m.character_id=p.character_id
        JOIN characters c ON c.id=p.character_id
        WHERE p.room_id=$1 AND p.character_id=$2 AND c.user_id=$3`, [roomId, characterId, userId]);
      if (!result.rows.length) throw new Error("Invalid selected participant");
    }));
    if (checked.kind === "stale") return { kind: "stale" as const };
    // Revocation can race after this check; it does not cancel a provider call.
    const generated = await deps.generate(characterId, replies);
    if (generated.kind === "failed") { failed.push(characterId); continue; }
    const saved = await deps.withClient((client) => saveFencedLegacyReply(client, roomId, userId, gate.token, characterId, generated.bubbles));
    if (saved.kind === "stale") return { kind: "stale" as const };
    replies.push({ characterId, bubbles: generated.bubbles });
  }
  const finalized = await deps.withClient((client) => finalizeAndReleaseFencedLegacy(client, roomId, userId, gate.token, {
    userId, roomId, sourceMessageId: user.value.id, sourceMode: mode,
    // Fenced finalization reloads all values below from persisted data.
    sceneCanonical: false, roomTitle: "", userText: "", hasImage: false,
    occurredAt: user.value.createdAt, participants: [], replies: [],
  }));
  if (finalized.kind === "stale") return { kind: "stale" as const };
  return { kind: "completed" as const, sourceMessageId: user.value.id, gateId: gate.gateId, replies, failed };
}
