-- Save the last sampled UTC hour of each date only when its eight-day
-- slot is reused. There is no additional write per run or per hour.
CREATE TABLE IF NOT EXISTS operations_day_ends (
  slot INTEGER PRIMARY KEY CHECK(slot BETWEEN 0 AND 31),
  hour_utc INTEGER NOT NULL CHECK(hour_utc % 24 = 23 AND slot = (hour_utc / 24) % 32),
  size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
  sampled_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS operations_keep_day_end
AFTER UPDATE OF hour_utc ON operations_hourly
WHEN NEW.hour_utc > OLD.hour_utc AND OLD.hour_utc % 24 = 23 AND OLD.size_bytes > 0
BEGIN
  INSERT INTO operations_day_ends(slot,hour_utc,size_bytes,sampled_at)
  VALUES ((OLD.hour_utc / 24) % 32,OLD.hour_utc,OLD.size_bytes,OLD.sampled_at)
  ON CONFLICT(slot) DO UPDATE SET
    hour_utc=excluded.hour_utc,size_bytes=excluded.size_bytes,sampled_at=excluded.sampled_at
  WHERE hour_utc < excluded.hour_utc;
END;
