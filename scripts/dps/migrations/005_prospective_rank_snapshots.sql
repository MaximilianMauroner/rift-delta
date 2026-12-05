CREATE TABLE IF NOT EXISTS lol_dps.players (
  player_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  platform_region TEXT NOT NULL,
  puuid TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (platform_region, puuid)
);

CREATE TABLE IF NOT EXISTS lol_dps.player_rank_snapshots (
  player_id INTEGER NOT NULL REFERENCES lol_dps.players(player_id) ON DELETE CASCADE,
  queue_type TEXT NOT NULL,
  tier TEXT NOT NULL,
  division TEXT NOT NULL,
  lp SMALLINT NOT NULL,
  wins INTEGER NOT NULL,
  losses INTEGER NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (player_id, queue_type, captured_at)
);

CREATE INDEX IF NOT EXISTS player_rank_snapshots_prune_idx
  ON lol_dps.player_rank_snapshots (captured_at);

CREATE TABLE IF NOT EXISTS lol_dps.rank_poll_runs (
  poll_run_id UUID PRIMARY KEY,
  platform_region TEXT NOT NULL,
  queue_type TEXT NOT NULL,
  regime TEXT NOT NULL,
  status TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  pages_fetched INTEGER NOT NULL DEFAULT 0,
  unique_puuids INTEGER NOT NULL DEFAULT 0,
  inserted_snapshots INTEGER NOT NULL DEFAULT 0,
  archive_object_key TEXT,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'lol_dps.archive_objects'::regclass
      AND conname = 'archive_objects_object_kind_check'
      AND pg_get_constraintdef(oid) LIKE '%rank-poll-source%'
  ) THEN
    ALTER TABLE lol_dps.archive_objects DROP CONSTRAINT IF EXISTS archive_objects_object_kind_check;
    ALTER TABLE lol_dps.archive_objects ADD CONSTRAINT archive_objects_object_kind_check
      CHECK (object_kind IN ('match-source', 'static-source', 'cohort-pack', 'rank-poll-source'));
  END IF;
END $$;

ALTER TABLE lol_dps.matches
  ADD COLUMN IF NOT EXISTS game_version_major_minor TEXT,
  ADD COLUMN IF NOT EXISTS sampling_regime TEXT,
  ADD COLUMN IF NOT EXISTS early_surrender BOOLEAN,
  ADD COLUMN IF NOT EXISTS surrender BOOLEAN,
  ADD COLUMN IF NOT EXISTS lobby_rank_coverage SMALLINT,
  ADD COLUMN IF NOT EXISTS lobby_rank_max_staleness_sec INTEGER,
  ADD COLUMN IF NOT EXISTS discovery_seed_rank INTEGER,
  ADD COLUMN IF NOT EXISTS discovery_inclusion_count INTEGER;

UPDATE lol_dps.matches SET sampling_regime = 'legacy_mixed' WHERE sampling_regime IS NULL;
ALTER TABLE lol_dps.matches ALTER COLUMN sampling_regime DROP DEFAULT;
ALTER TABLE lol_dps.matches ALTER COLUMN sampling_regime SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'lol_dps.matches'::regclass
      AND conname = 'matches_sampling_regime_check'
  ) THEN
    ALTER TABLE lol_dps.matches ADD CONSTRAINT matches_sampling_regime_check
      CHECK (sampling_regime IN ('legacy_mixed', 'legacy_enriched', 'apex_full_ladder'));
  END IF;
END $$;

ALTER TABLE lol_dps.participants
  ADD COLUMN IF NOT EXISTS pre_match_tier TEXT,
  ADD COLUMN IF NOT EXISTS pre_match_division TEXT,
  ADD COLUMN IF NOT EXISTS pre_match_lp SMALLINT,
  ADD COLUMN IF NOT EXISTS pre_match_wins INTEGER,
  ADD COLUMN IF NOT EXISTS pre_match_losses INTEGER,
  ADD COLUMN IF NOT EXISTS pre_match_captured_at TIMESTAMPTZ;
