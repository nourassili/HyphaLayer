-- retry_wait jobs become claimable when next_run_at is due.

DROP INDEX IF EXISTS jobs_claimable_idx;

CREATE INDEX jobs_claimable_idx ON jobs (next_run_at, id)
WHERE status IN ('queued', 'leased', 'retry_wait');
