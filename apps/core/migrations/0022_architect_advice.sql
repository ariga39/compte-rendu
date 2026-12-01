-- The optional Architect disposition and its exact rationale/next step. Both
-- columns stay NULL unless a successful Architect reply was parsed and the
-- primary review was published with its rendered section. Historical rows are
-- backfilled separately; examples of a started, failed or skipped stage never
-- write here.
ALTER TABLE review_runs ADD COLUMN architect_disposition TEXT
  CHECK (architect_disposition IN ('continue', 'merge-with-follow-ups', 'split-pull-request', 'rewrite'));
ALTER TABLE review_runs ADD COLUMN architect_advice TEXT
  CHECK (architect_advice IS NULL OR length(architect_advice) > 0);
