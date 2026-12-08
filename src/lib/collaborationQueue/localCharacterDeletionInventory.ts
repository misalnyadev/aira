import type { QueueClient } from "./store";
import { deleteIdleCharacter } from "./idleCharacterMutation";

/**
 * Isolated database-test prototype, not a migration or cleanup worker.
 * Captures the legacy route's inputs in the same transaction as deletion, but
 * does not authorize or perform storage deletion. The fixture table must be
 * installed only in a disposable local test database. Never expose this data
 * through an API, logs, or UI.
 */
export function deleteIdleCharacterWithInventory(
  client: QueueClient, characterId: string, userId: string, operationId: string,
) {
  return deleteIdleCharacter(client, characterId, userId, {
    captureInventory: async (tx, id, owner) => {
      // Lock every current message, even those without an image, before taking
      // the snapshot. NOWAIT avoids waiting behind an editor holding a row.
      // This relies on normal validated FK enforcement to prevent new messages
      // from joining the locked character; it is not a production guarantee.
      await tx.query("SELECT id FROM messages WHERE character_id=$1 ORDER BY id FOR UPDATE NOWAIT", [id]);
      // The character row and all known rooms are already locked by the caller.
      // No FK to characters: the receipt must survive the cascade.
      await tx.query(`INSERT INTO local_character_delete_inventory_test
        (operation_id, user_id, character_id, avatar_url, media, message_image_urls)
        SELECT $1, c.user_id, c.id, c.avatar_url, c.media,
          ARRAY(SELECT m.image_url FROM messages m WHERE m.character_id=c.id AND m.image_url IS NOT NULL ORDER BY m.id)
        FROM characters c WHERE c.id=$2 AND c.user_id=$3`, [operationId, id, owner]);
    },
  });
}
