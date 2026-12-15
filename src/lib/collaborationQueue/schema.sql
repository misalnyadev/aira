-- Staged migration only: not applied by ensureDb or the chat route yet.
CREATE TABLE collaboration_jobs (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
  user_message_id uuid NOT NULL REFERENCES brainstorm_messages(id) ON DELETE CASCADE,
  payload_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'completed')),
  expected_turn_count integer NOT NULL CHECK (expected_turn_count BETWEEN 0 AND 5),
  expected_turn_hash text NOT NULL CHECK (expected_turn_hash ~ '^[0-9a-f]{64}$'),
  expected_source_hash text NOT NULL CHECK (expected_source_hash ~ '^[0-9a-f]{64}$'),
  history_snapshot_ids uuid[] NOT NULL CHECK (cardinality(history_snapshot_ids) <= 119),
  history_snapshot_hash text NOT NULL CHECK (history_snapshot_hash ~ '^[0-9a-f]{64}$'),
  continuity_finalized_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX collaboration_jobs_one_active_room ON collaboration_jobs(room_id) WHERE status = 'active' OR continuity_finalized_at IS NULL;
-- Local prototype idempotency: tombstone survives room deletion to prevent recreation.
-- User lifecycle/retention is deliberately not a production migration.
CREATE TABLE collaboration_room_creation_requests (
  user_id uuid NOT NULL,
  request_id uuid NOT NULL,
  payload_hash text NOT NULL,
  room_id uuid REFERENCES brainstorm_rooms(id) ON DELETE SET NULL,
  PRIMARY KEY (user_id, request_id)
);
-- Experimental bridge: legacy writes require a token; never auto-expire it.
CREATE TABLE collaboration_legacy_writers (
  room_id uuid PRIMARY KEY REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
  gate_id uuid NOT NULL UNIQUE,
  token uuid NOT NULL UNIQUE,
  source_message_id uuid UNIQUE REFERENCES brainstorm_messages(id) ON DELETE SET NULL,
  continuity_finalized_at timestamptz,
  -- SHA-256 of JSON []: initially no saved reply bubbles. Local fixture only.
  reply_hash text NOT NULL DEFAULT '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Local-only resolution receipt. It records how a gate was closed, not
-- provider outcome. Deleting the room removes the receipt.
CREATE TABLE collaboration_legacy_resolutions (
  gate_id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
  resolution text NOT NULL CHECK (resolution IN ('finalized', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Experimental original participant snapshot, tied to the live writer gate.
CREATE TABLE collaboration_legacy_participants (
  room_id uuid NOT NULL REFERENCES collaboration_legacy_writers(room_id) ON DELETE CASCADE,
  character_id uuid NOT NULL,
  PRIMARY KEY (room_id, character_id)
);
-- Associate saved legacy bubbles with their fenced operation and turn order.
CREATE TABLE collaboration_legacy_bubbles (
  room_id uuid NOT NULL REFERENCES collaboration_legacy_writers(room_id) ON DELETE CASCADE,
  character_id uuid NOT NULL,
  turn_order integer NOT NULL CHECK (turn_order >= 0),
  bubble_index integer NOT NULL CHECK (bubble_index >= 0),
  message_id uuid NOT NULL UNIQUE REFERENCES brainstorm_messages(id) ON DELETE CASCADE,
  PRIMARY KEY (room_id, turn_order, bubble_index),
  UNIQUE (room_id, character_id, bubble_index)
);
-- Snapshot the room participants, not private memory contents.
CREATE TABLE collaboration_job_participants (
  job_id uuid NOT NULL REFERENCES collaboration_jobs(id) ON DELETE CASCADE,
  character_id uuid NOT NULL,
  PRIMARY KEY (job_id, character_id)
);
CREATE TABLE collaboration_turns (
  job_id uuid NOT NULL REFERENCES collaboration_jobs(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  character_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting', 'running', 'succeeded', 'failed', 'uncertain', 'skipped')),
  claim_id uuid,
  lease_until timestamptz,
  uncertainty_version integer NOT NULL DEFAULT 0 CHECK (uncertainty_version >= 0),
  bubble_count integer,
  bubble_hash text,
  uncertainty_reason text CHECK (uncertainty_reason IN ('unresolved', 'context_invalid')),
  failure_reason text CHECK (failure_reason IN ('unknown','rate_limit','timeout','authorization','payment','not_found',
    'provider_server','provider_other','safety_blocked','empty_response','network','no_provider',
    'identity_mismatch','empty_reply','member_unavailable','image_unavailable')),
  CHECK ((status = 'failed' AND failure_reason IS NOT NULL) OR (status <> 'failed' AND failure_reason IS NULL)),
  CHECK ((status = 'uncertain' AND uncertainty_reason IS NOT NULL) OR (status <> 'uncertain' AND uncertainty_reason IS NULL)),
  CHECK ((status = 'succeeded' AND bubble_count IS NOT NULL AND bubble_count > 0 AND bubble_hash IS NOT NULL AND bubble_hash ~ '^[0-9a-f]{64}$') OR
         (status <> 'succeeded' AND bubble_count IS NULL AND bubble_hash IS NULL)),
  PRIMARY KEY (job_id, ordinal),
  UNIQUE (job_id, character_id),
  CHECK ((status = 'running' AND claim_id IS NOT NULL AND lease_until IS NOT NULL) OR
         (status <> 'running' AND claim_id IS NULL AND lease_until IS NULL))
);
-- Preserves which committed bubbles belong to a turn, independently of
-- timestamps and unrelated room activity. Deleting a message removes its link.
CREATE TABLE collaboration_turn_messages (
  job_id uuid NOT NULL,
  ordinal integer NOT NULL,
  bubble_index integer NOT NULL CHECK (bubble_index >= 0),
  message_id uuid NOT NULL UNIQUE REFERENCES brainstorm_messages(id) ON DELETE CASCADE,
  PRIMARY KEY (job_id, ordinal, bubble_index),
  FOREIGN KEY (job_id, ordinal) REFERENCES collaboration_turns(job_id, ordinal) ON DELETE CASCADE
);
