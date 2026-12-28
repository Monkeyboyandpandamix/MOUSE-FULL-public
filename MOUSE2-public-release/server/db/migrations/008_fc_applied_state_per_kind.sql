-- FC-STATE-TIME: who applied each of mission, fence and profile, and when.
-- appliedAt/appliedBy stay as the most recent write of any kind.
ALTER TABLE fc_applied_state ADD COLUMN missionAppliedAt TEXT;
ALTER TABLE fc_applied_state ADD COLUMN missionAppliedBy TEXT;
ALTER TABLE fc_applied_state ADD COLUMN fenceAppliedAt TEXT;
ALTER TABLE fc_applied_state ADD COLUMN fenceAppliedBy TEXT;
ALTER TABLE fc_applied_state ADD COLUMN profileAppliedAt TEXT;
ALTER TABLE fc_applied_state ADD COLUMN profileAppliedBy TEXT;
-- Older rows kept one time/user for all three kinds. It is copied to each kind
-- that has a hash (the true per-kind time of those older writes is not known).
UPDATE fc_applied_state SET missionAppliedAt = appliedAt, missionAppliedBy = appliedBy WHERE missionHash IS NOT NULL;
UPDATE fc_applied_state SET fenceAppliedAt = appliedAt, fenceAppliedBy = appliedBy WHERE fenceHash IS NOT NULL;
UPDATE fc_applied_state SET profileAppliedAt = appliedAt, profileAppliedBy = appliedBy WHERE profileHash IS NOT NULL;
