-- Shared fallback state is retired. New requests never read or copy it; the
-- historical per-request fallback columns remain for evidence.
DROP TABLE IF EXISTS route_effort_state;
