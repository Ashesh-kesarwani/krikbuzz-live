-- Krikbuzz Live — initial schema (PostgreSQL 14+ / Neon compatible).
-- All ball, prediction and summary history is scoped by cycle so every T20 loop is isolated.

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND position('@' IN email) > 1),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE matches (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]+$'),
  title text NOT NULL,
  venue text NOT NULL,
  overs_per_innings int NOT NULL DEFAULT 20 CHECK (overs_per_innings BETWEEN 1 AND 20),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cycles (
  id bigserial PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  number int NOT NULL CHECK (number >= 1),
  status text NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'completed')),
  batting_first text NOT NULL CHECK (batting_first IN ('mum', 'che')),
  winner_team text CHECK (winner_team IN ('mum', 'che')),
  result_text text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (match_id, number),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);

-- Exactly one live cycle per match, enforced by the database.
CREATE UNIQUE INDEX cycles_one_live_per_match
  ON cycles (match_id) WHERE status = 'live';

CREATE TABLE innings (
  id bigserial PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle_id bigint NOT NULL REFERENCES cycles(id) ON DELETE CASCADE,
  innings int NOT NULL CHECK (innings IN (1, 2)),
  batting_team text NOT NULL CHECK (batting_team IN ('mum', 'che')),
  bowling_team text NOT NULL CHECK (bowling_team IN ('mum', 'che')),
  runs int NOT NULL DEFAULT 0 CHECK (runs >= 0),
  wickets int NOT NULL DEFAULT 0 CHECK (wickets BETWEEN 0 AND 10),
  legal_balls int NOT NULL DEFAULT 0 CHECK (legal_balls BETWEEN 0 AND 120),
  extras int NOT NULL DEFAULT 0 CHECK (extras >= 0),
  fours int NOT NULL DEFAULT 0 CHECK (fours >= 0),
  sixes int NOT NULL DEFAULT 0 CHECK (sixes >= 0),
  striker_index int NOT NULL DEFAULT 0 CHECK (striker_index BETWEEN 0 AND 10),
  non_striker_index int NOT NULL DEFAULT 1 CHECK (non_striker_index BETWEEN 0 AND 10),
  next_batter_index int NOT NULL DEFAULT 2 CHECK (next_batter_index BETWEEN 0 AND 11),
  current_bowler text NOT NULL,
  target int CHECK (target IS NULL OR target >= 1),
  status text NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'completed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cycle_id, innings),
  CHECK (batting_team <> bowling_team),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);

-- At most one innings in progress per cycle.
CREATE UNIQUE INDEX innings_one_live_per_cycle
  ON innings (cycle_id) WHERE status = 'live';

CREATE TABLE match_runtime (
  match_id text PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
  current_cycle_id bigint NOT NULL REFERENCES cycles(id),
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE balls (
  id bigserial PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle_id bigint NOT NULL REFERENCES cycles(id) ON DELETE CASCADE,
  innings_id bigint NOT NULL REFERENCES innings(id) ON DELETE CASCADE,
  seq bigint NOT NULL CHECK (seq > 0),
  innings int NOT NULL CHECK (innings IN (1, 2)),
  over_no int NOT NULL CHECK (over_no BETWEEN 1 AND 20),
  ball_in_over int NOT NULL CHECK (ball_in_over BETWEEN 1 AND 6),
  legal boolean NOT NULL,
  batter text NOT NULL,
  non_striker text NOT NULL,
  bowler text NOT NULL,
  runs_bat int NOT NULL DEFAULT 0 CHECK (runs_bat >= 0),
  extra_runs int NOT NULL DEFAULT 0 CHECK (extra_runs >= 0),
  total_runs int GENERATED ALWAYS AS (runs_bat + extra_runs) STORED,
  extra_type text CHECK (extra_type IN ('wide', 'noball', 'bye', 'legbye')),
  wicket boolean NOT NULL DEFAULT false,
  wicket_type text CHECK (wicket_type IN ('bowled', 'caught', 'lbw', 'stumped')),
  dismissed_batter text,
  commentary text,
  commentary_source text CHECK (commentary_source IN ('ai', 'template')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, seq),
  CHECK (
    (extra_type IS NULL AND extra_runs = 0) OR
    (extra_type IS NOT NULL AND extra_runs >= 1)
  ),
  CHECK (extra_type IS DISTINCT FROM 'wide' OR runs_bat = 0),
  CHECK (extra_type IS NULL OR extra_type NOT IN ('bye', 'legbye') OR runs_bat = 0),
  CHECK (NOT wicket OR legal),
  CHECK (
    (wicket AND wicket_type IS NOT NULL AND dismissed_batter IS NOT NULL) OR
    (NOT wicket AND wicket_type IS NULL AND dismissed_batter IS NULL)
  ),
  CHECK ((commentary IS NULL) = (commentary_source IS NULL))
);

CREATE INDEX balls_cycle_innings_over_idx ON balls (cycle_id, innings, over_no);
CREATE INDEX balls_innings_idx ON balls (innings_id);

CREATE TABLE predictions (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id text NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle_id bigint NOT NULL REFERENCES cycles(id) ON DELETE CASCADE,
  innings int NOT NULL CHECK (innings IN (1, 2)),
  over_no int NOT NULL CHECK (over_no BETWEEN 1 AND 20),
  bucket text NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points int CHECK (points IN (0, 3, 10)),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (user_id, cycle_id, innings, over_no),
  CHECK ((points IS NULL) = (settled_at IS NULL))
);

CREATE INDEX predictions_settlement_idx ON predictions (cycle_id, innings, over_no);
CREATE INDEX predictions_user_idx ON predictions (user_id, cycle_id);

CREATE TABLE chat_messages (
  id bigserial PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text text NOT NULL CHECK (char_length(btrim(text)) BETWEEN 1 AND 280),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chat_messages_match_idx ON chat_messages (match_id, id);
CREATE INDEX chat_messages_rate_idx ON chat_messages (user_id, created_at DESC);

CREATE TABLE innings_summaries (
  id bigserial PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle_id bigint NOT NULL REFERENCES cycles(id) ON DELETE CASCADE,
  innings int NOT NULL CHECK (innings IN (1, 2)),
  summary text NOT NULL CHECK (char_length(btrim(summary)) > 0),
  highlights jsonb NOT NULL CHECK (
    jsonb_typeof(highlights) = 'array' AND
    jsonb_array_length(highlights) = 3 AND
    jsonb_typeof(highlights -> 0) = 'string' AND
    jsonb_typeof(highlights -> 1) = 'string' AND
    jsonb_typeof(highlights -> 2) = 'string'
  ),
  source text NOT NULL DEFAULT 'template' CHECK (source IN ('ai', 'template')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cycle_id, innings)
);

CREATE TABLE push_subscriptions (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id);
