-- Isolated test schema only. Not a migration or production protocol.
CREATE TABLE test_memory_toggle_versions (
  character_id uuid PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision >= 0)
);
-- Seed existing test characters; creation installs an explicit zero version.
INSERT INTO test_memory_toggle_versions(character_id, revision) SELECT id, 0 FROM characters;
CREATE FUNCTION test_initialize_memory_toggle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO test_memory_toggle_versions(character_id, revision) VALUES (NEW.id, 0);
  RETURN NEW;
END;
$$;
CREATE TRIGGER test_memory_toggle_initialize AFTER INSERT ON characters
FOR EACH ROW EXECUTE FUNCTION test_initialize_memory_toggle();
ALTER TABLE characters ENABLE ALWAYS TRIGGER test_memory_toggle_initialize;
CREATE FUNCTION test_record_memory_toggle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.memory_enabled IS DISTINCT FROM NEW.memory_enabled THEN
    UPDATE test_memory_toggle_versions SET revision = revision + 1 WHERE character_id = NEW.id;
    -- If the revision is missing, do not recreate it: guarded readers will
    -- remain quarantined, while the user can still switch memory off.
    -- This does not handle other SQL errors or repair the missing revision.
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER test_memory_toggle_revision AFTER UPDATE OF memory_enabled ON characters
FOR EACH ROW EXECUTE FUNCTION test_record_memory_toggle();
-- The local fixture must also record writes made with replica trigger mode.
ALTER TABLE characters ENABLE ALWAYS TRIGGER test_memory_toggle_revision;
