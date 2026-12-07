-- Isolated test schema only. Not a migration or production protocol.
CREATE TABLE test_memory_toggle_versions (
  character_id uuid PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision > 0)
);
CREATE FUNCTION test_record_memory_toggle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.memory_enabled IS DISTINCT FROM NEW.memory_enabled THEN
    INSERT INTO test_memory_toggle_versions(character_id, revision) VALUES (NEW.id, 1)
    ON CONFLICT(character_id) DO UPDATE SET revision = test_memory_toggle_versions.revision + 1;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER test_memory_toggle_revision AFTER UPDATE OF memory_enabled ON characters
FOR EACH ROW EXECUTE FUNCTION test_record_memory_toggle();
-- The local fixture must also record writes made with replica trigger mode.
ALTER TABLE characters ENABLE ALWAYS TRIGGER test_memory_toggle_revision;
