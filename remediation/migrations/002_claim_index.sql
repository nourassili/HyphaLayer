-- Supports claim(): due queued jobs, and leased jobs whose lease has expired.

CREATE INDEX jobs_claimable_idx ON jobs (next_run_at, id)
WHERE status IN ('queued', 'leased');
