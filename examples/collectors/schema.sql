-- ============================================================================
-- Shadow AI Monitor: events table and submission rollups
-- ============================================================================
-- PostgreSQL. The agent's collector CSV export has exactly these column names
-- (minus strong_classes), so a load can name the columns explicitly:
--
--   \copy shadow_ai_events (event_id, ts, site, app, type, action, classes,
--     total_identifiers, strong_identifiers, bytes, scanned_bytes,
--     unscanned_files, related_event_id, submission_id, device_id,
--     agent_version, subject, received_at)
--     FROM 'events.csv' CSV HEADER;
--
-- event_id is the dedupe key: at-least-once delivery means the same event can
-- arrive twice, so insert with ON CONFLICT (event_id) DO NOTHING.

CREATE TABLE IF NOT EXISTS shadow_ai_events (
    event_id            TEXT PRIMARY KEY,
    ts                  TIMESTAMPTZ NOT NULL,
    received_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    device_id           TEXT,
    agent_version       TEXT NOT NULL,
    site                TEXT NOT NULL,
    app                 TEXT,
    type                TEXT NOT NULL,   -- paste | drop | upload | visit | exception-request
    action              TEXT NOT NULL,   -- allowed | audited | warned | blocked
    related_event_id    TEXT,            -- exception-request: the contested event
    submission_id       TEXT,            -- upload/drop: links a submission's events
    classes             JSONB NOT NULL DEFAULT '{}',
    total_identifiers   INTEGER NOT NULL DEFAULT 0,
    strong_identifiers  INTEGER,
    strong_classes      JSONB,           -- not in the CSV export
    bytes               BIGINT NOT NULL DEFAULT 0,
    scanned_bytes       BIGINT,
    unscanned_files     INTEGER,
    subject             JSONB
);

CREATE INDEX IF NOT EXISTS idx_shadow_ai_ts ON shadow_ai_events (ts);
CREATE INDEX IF NOT EXISTS idx_shadow_ai_submission
    ON shadow_ai_events (device_id, submission_id) WHERE submission_id IS NOT NULL;

-- ============================================================================
-- Query 1: submission rollup without double-counting delta addenda
-- ============================================================================
-- A file submission can report up to two events sharing (device_id,
-- submission_id): the settled report, then an addendum that carries DELTA
-- counts and DELTA scanned_bytes with the SAME total bytes. So:
--   * classes / total / strong / scanned_bytes are SUMMED,
--   * bytes is MAXed (identical on both events),
--   * unscanned_files is an UPPER BOUND (the addendum sends 0 and the figure is
--     never corrected downwards),
--   * the final action is the strictest any event saw.
-- Single-event pastes have no submission_id and group by event_id instead.
-- Appeals are excluded: they carry the contested action for context, and
-- counting them would inflate enforcement numbers.

SELECT
    COALESCE(submission_id, event_id)          AS logical_submission_id,
    device_id,
    MIN(ts)                                   AS started_at,
    MAX(ts)                                   AS ended_at,
    MAX(site)                                 AS site,
    MAX(app)                                  AS app,
    MAX(type)                                 AS type,
    CASE
        WHEN BOOL_OR(action = 'blocked') THEN 'blocked'
        WHEN BOOL_OR(action = 'warned')  THEN 'warned'
        WHEN BOOL_OR(action = 'audited') THEN 'audited'
        ELSE 'allowed'
    END                                       AS final_action,
    MAX(bytes)                                AS submission_bytes,
    SUM(COALESCE(scanned_bytes, 0))            AS scanned_bytes,
    SUM(COALESCE(unscanned_files, 0))          AS unscanned_files_upper_bound,
    SUM(total_identifiers)                    AS total_identifiers,
    SUM(COALESCE(strong_identifiers, 0))       AS strong_identifiers,
    COUNT(*)                                  AS event_count,
    MAX(subject->>'user')                     AS subject_user
FROM shadow_ai_events
WHERE type IN ('paste', 'drop', 'upload')
GROUP BY COALESCE(submission_id, event_id), device_id
ORDER BY started_at DESC;

-- Per-class totals follow the same additive rule (jsonb_each over each event):
SELECT
    e.device_id,
    COALESCE(e.submission_id, e.event_id) AS logical_submission_id,
    j.key                                AS class,
    SUM(j.value::int)                    AS matches
FROM shadow_ai_events e, jsonb_each(e.classes) j
WHERE e.type IN ('paste', 'drop', 'upload')
GROUP BY 1, 2, 3
ORDER BY matches DESC;

-- ============================================================================
-- Query 2: open employee appeals (exception requests)
-- ============================================================================

SELECT
    appeal.ts               AS appealed_at,
    appeal.device_id,
    appeal.subject->>'user'  AS subject_user,
    appeal.site,
    appeal.action           AS contested_action,
    appeal.classes          AS flagged_classes,
    appeal.related_event_id AS original_event_id,
    orig.ts                 AS original_event_ts
FROM shadow_ai_events appeal
LEFT JOIN shadow_ai_events orig ON appeal.related_event_id = orig.event_id
WHERE appeal.type = 'exception-request'
ORDER BY appeal.ts DESC;

-- ============================================================================
-- DuckDB, straight from the collector's CSV export (no load step)
-- ============================================================================
-- SELECT COALESCE(submission_id, event_id) AS logical_submission_id,
--        device_id, MAX(bytes) AS submission_bytes,
--        SUM(COALESCE(scanned_bytes, 0)) AS scanned_bytes,
--        SUM(total_identifiers) AS total_identifiers
-- FROM read_csv_auto('events.csv')
-- WHERE type IN ('paste', 'drop', 'upload')
-- GROUP BY 1, 2;
