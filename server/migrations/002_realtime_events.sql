-- Durable fallback event log for realtime fan-out when Redis Pub/Sub is unavailable.
-- Each API instance polls only events newer than its startup cursor and prunes old rows,
-- so this table stays tiny and never replaces the authoritative match tables.

CREATE TABLE realtime_events (
  id bigserial PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  channel text NOT NULL,
  origin text NOT NULL,
  event jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX realtime_events_channel_id_idx ON realtime_events (channel, id);
CREATE INDEX realtime_events_created_at_idx ON realtime_events (created_at);
