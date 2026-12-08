-- Disposable local _test DB fixture only; NOT a production migration.
-- Opaque snapshots are not an authorization to delete any storage object.
CREATE TABLE local_character_delete_inventory_test (
  operation_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  character_id uuid NOT NULL,
  avatar_url text,
  media text,
  message_image_urls text[] NOT NULL
);
