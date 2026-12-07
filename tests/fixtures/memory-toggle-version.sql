-- Isolated test schema only. Not a migration or production protocol.
CREATE TABLE test_memory_toggle_versions (
  character_id uuid PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
  revision bigint NOT NULL
);
-- Negative versions are allocated only after recovery, never reused by normal
-- nonnegative versions. PostgreSQL sequences do not roll back. Test-only.
CREATE SEQUENCE test_memory_recovery_versions AS bigint INCREMENT BY -1 MINVALUE -9223372036854775808 MAXVALUE -1 START -1 NO CYCLE;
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
    UPDATE test_memory_toggle_versions
      SET revision = CASE WHEN revision < 0 THEN nextval('test_memory_recovery_versions') ELSE revision + 1 END
      WHERE character_id = NEW.id;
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
