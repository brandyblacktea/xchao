-- A2 隔离 PG 临时 fixture（非 A1 governance_workflow / 0015；对接前须映射到真实 schema）
CREATE TABLE IF NOT EXISTS a2_drafter_save (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);

CREATE TABLE IF NOT EXISTS a2_drafter_workflow (
  id uuid PRIMARY KEY,
  save_id uuid NOT NULL REFERENCES a2_drafter_save (id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  status text NOT NULL CHECK (
    status IN ('awaiting_drafter', 'awaiting_review', 'awaiting_seal', 'withdrawn')
  ),
  content_revision integer NOT NULL,
  drafter_character_id text NOT NULL,
  drafter_appointment_id text,
  org_revision integer NOT NULL,
  source_version integer NOT NULL,
  edict_body text,
  route_mode text NOT NULL DEFAULT 'drafter' CHECK (route_mode = 'drafter')
);

CREATE TABLE IF NOT EXISTS a2_drafter_attempt (
  attempt_id text PRIMARY KEY,
  workflow_id uuid NOT NULL REFERENCES a2_drafter_workflow (id) ON DELETE CASCADE,
  base_content_revision integer NOT NULL,
  base_org_revision integer NOT NULL,
  base_source_version integer NOT NULL,
  input_fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'superseded', 'completed', 'failed')),
  created_at_ms bigint NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS a2_drafter_attempt_one_active
  ON a2_drafter_attempt (workflow_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS a2_drafter_entitlement_epoch (
  save_id uuid NOT NULL,
  user_id uuid NOT NULL,
  character_id text NOT NULL,
  node text NOT NULL,
  epoch bigint NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  PRIMARY KEY (save_id, user_id, character_id, node)
);

CREATE TABLE IF NOT EXISTS a2_drafter_authority_issuance (
  issuance_id bigserial PRIMARY KEY,
  save_id uuid NOT NULL,
  user_id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  node text NOT NULL,
  org_revision integer NOT NULL,
  drafter_character_id text NOT NULL,
  drafter_appointment_id text,
  content_revision integer,
  source_version integer,
  entitlement_epoch bigint NOT NULL DEFAULT 1 CHECK (entitlement_epoch >= 1),
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS a2_drafter_issuance_wf_idx
  ON a2_drafter_authority_issuance (workflow_id, issuance_id);

CREATE TABLE IF NOT EXISTS a2_drafter_entitlement (
  save_id uuid NOT NULL,
  user_id uuid NOT NULL,
  character_id text NOT NULL,
  node text NOT NULL,
  PRIMARY KEY (save_id, user_id, character_id, node)
);
