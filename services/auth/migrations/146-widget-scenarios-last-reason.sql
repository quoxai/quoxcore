-- quox#1964: keep the plain reason a scenario last failed for (which rubric
-- rule, in words), so Go live, readiness and the dashboard can say why a
-- security check failed instead of showing an empty note.
ALTER TABLE widget_scenarios ADD COLUMN last_reason TEXT;
