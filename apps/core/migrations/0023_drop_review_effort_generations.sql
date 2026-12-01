-- Explicit reset generations are retired with shared fallback state. Existing
-- frozen snapshots keep their explicit controls; generation-only entries are
-- ignored at issuance.
DROP TABLE IF EXISTS review_effort_generations;
