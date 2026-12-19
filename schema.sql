-- Barangay Salawagan Document Services — SQLite schema
-- Created automatically by scripts/local-server.js on first run. Open database/salawagan.db in VS Code
-- (e.g. with the "SQLite Viewer" or "SQLite" extension) to browse the tables.
-- Each row keeps its full record in `data` (JSON) plus searchable columns beside it.

CREATE TABLE IF NOT EXISTS users (
  id        TEXT PRIMARY KEY,
  seq       INTEGER NOT NULL,
  role      TEXT,            -- admin | staff | resident
  name      TEXT,
  username  TEXT,
  email     TEXT,
  status    TEXT,
  data      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  id          TEXT PRIMARY KEY,
  seq         INTEGER NOT NULL,
  ref         TEXT,
  user_id     TEXT,
  document    TEXT,
  status      TEXT,
  created_at  TEXT,
  data        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activities (
  id      TEXT PRIMARY KEY,
  seq     INTEGER NOT NULL,
  actor   TEXT,
  action  TEXT,
  time    TEXT,
  data    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id       TEXT PRIMARY KEY,
  seq      INTEGER NOT NULL,
  user_id  TEXT,
  title    TEXT,
  is_read  INTEGER,
  time     TEXT,
  data     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_income (
  id        TEXT PRIMARY KEY,
  seq       INTEGER NOT NULL,
  staff_id  TEXT,
  date      TEXT,
  amount    REAL,
  data      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS master_residents (
  seq      INTEGER PRIMARY KEY,
  name     TEXT,
  address  TEXT,
  purok    TEXT,
  email    TEXT,
  data     TEXT NOT NULL
);

-- Settings, counters, queue state and anything else that is not a list of records
CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_requests_user   ON requests(user_id);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);
CREATE INDEX IF NOT EXISTS idx_notif_user      ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_users_email     ON users(email);

-- Read-only convenience view: every payment attempt, flattened for easy querying
CREATE VIEW IF NOT EXISTS v_payments AS
SELECT r.ref                                        AS request_ref,
       r.document                                   AS document,
       json_extract(r.data, '$.payment.id')         AS payment_id,
       json_extract(r.data, '$.payment.amount')     AS amount,
       json_extract(r.data, '$.payment.method')     AS method,
       json_extract(r.data, '$.payment.status')     AS payment_status,
       json_extract(r.data, '$.payment.time')       AS paid_at
FROM requests r
WHERE json_extract(r.data, '$.payment') IS NOT NULL;
