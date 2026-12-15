import { withLegacyWriter } from "./legacyWriterGate";
import type { QueueClient, promoteClaimedProviderKey, healClaimedProviderModel } from "./store";

type Scope = { roomId: string; userId: string; token: string; characterId: string };
type Promotion = Omit<Parameters<typeof promoteClaimedProviderKey>[1], "jobId" | "userId" | "ordinal" | "claimId">;
type Healing = Omit<Parameters<typeof healClaimedProviderModel>[1], "jobId" | "userId" | "ordinal" | "claimId" | "characterId">;

// The room lock in withLegacyWriter serializes each mutation with revocation.
// It does not cancel requests or prevent edits outside the locked transaction.
async function selectedParticipant(client: QueueClient, scope: Scope) {
  const result = await client.query(`SELECT 1 FROM collaboration_legacy_participants p
    JOIN brainstorm_room_members m ON m.room_id=p.room_id AND m.character_id=p.character_id
    JOIN characters c ON c.id=p.character_id
    WHERE p.room_id=$1 AND p.character_id=$2 AND c.user_id=$3 FOR SHARE OF m,c`, [scope.roomId, scope.characterId, scope.userId]);
  return result.rows.length > 0;
}

/** Conditional local legacy promotion; never returns keys or changes stale settings. */
export async function promoteLegacyProviderKey(client: QueueClient, scope: Scope, input: Promotion) {
  const fenced = await withLegacyWriter(client, scope.roomId, scope.userId, scope.token, async () => {
    if (!await selectedParticipant(client, scope)) return false;
    const result = await client.query(`UPDATE api_providers SET api_key=$4,backup_keys=$5,updated_at=clock_timestamp()
      WHERE id=$1 AND user_id=$2 AND api_key=$3 AND backup_keys IS NOT DISTINCT FROM $6
        AND type=$7 AND base_url IS NOT DISTINCT FROM $8 AND model IS NOT DISTINCT FROM $9 RETURNING id`,
      [input.providerId, scope.userId, input.expectedKey, input.newKey, input.newBackups,
        input.expectedBackups, input.expectedType, input.expectedBaseUrl, input.expectedModel]);
    return result.rows.length > 0;
  });
  return fenced.kind === "written" && fenced.value;
}

/** Heal model settings only while this local gate and original settings remain valid. */
export async function healLegacyProviderModel(client: QueueClient, scope: Scope, input: Healing) {
  const fenced = await withLegacyWriter(client, scope.roomId, scope.userId, scope.token, async () => {
    if (!await selectedParticipant(client, scope)) return false;
    const provider = await client.query(`SELECT type,base_url,api_key,backup_keys,model FROM api_providers
      WHERE id=$1 AND user_id=$2 FOR UPDATE`, [input.providerId, scope.userId]);
    const character = await client.query(`SELECT provider_id,model FROM characters WHERE id=$1 AND user_id=$2 FOR UPDATE`, [scope.characterId, scope.userId]);
    const p = provider.rows[0], c = character.rows[0];
    if (!p || !c || p.type !== input.providerType || p.base_url !== input.providerBaseUrl ||
        p.api_key !== input.providerKey || p.backup_keys !== input.providerBackups || p.model !== input.providerModel ||
        c.provider_id !== input.characterProviderId || c.model !== input.characterModel) return false;
    if (input.providerModel === input.deadModel) await client.query('UPDATE api_providers SET model=$2,updated_at=clock_timestamp() WHERE id=$1', [input.providerId, input.replacement]);
    if (input.characterModel?.trim() === input.deadModel) await client.query('UPDATE characters SET model=NULL,updated_at=clock_timestamp() WHERE id=$1 AND user_id=$2', [scope.characterId, scope.userId]);
    return true;
  });
  return fenced.kind === "written" && fenced.value;
}
