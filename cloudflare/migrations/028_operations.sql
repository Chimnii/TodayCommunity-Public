-- Only numeric totals, UTC timestamps and fixed, non-sensitive status codes.
-- One rolling week of hourly samples plus a day to compare matching hours.
CREATE TABLE IF NOT EXISTS operations_hourly (
  slot INTEGER PRIMARY KEY CHECK(slot BETWEEN 0 AND 191),
  hour_utc INTEGER NOT NULL CHECK(hour_utc >= 0 AND slot = hour_utc % 192),
  size_bytes INTEGER,
  rows_read INTEGER NOT NULL,
  rows_written INTEGER NOT NULL,
  runs INTEGER NOT NULL,
  sampled_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS operations_lanes (
  lane TEXT PRIMARY KEY CHECK(lane IN ('dc','finalize','fm','game','ai','curation')),
  sampled_at TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK(json_valid(state_json))
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS operations_account (
  slot INTEGER PRIMARY KEY CHECK(slot BETWEEN 0 AND 7),
  utc_day TEXT NOT NULL,
  rows_read INTEGER NOT NULL,
  rows_written INTEGER NOT NULL,
  sampled_at TEXT NOT NULL
);
