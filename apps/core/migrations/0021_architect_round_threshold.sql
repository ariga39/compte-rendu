-- Total consecutive non-approval rounds, including the current one, before the
-- optional Architect stage runs. Three preserves the previous fixed behavior.
ALTER TABLE review_configuration ADD COLUMN architect_round_threshold INTEGER
  NOT NULL DEFAULT 3 CHECK (architect_round_threshold > 0);
