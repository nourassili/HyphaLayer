-- Fair claim: remember when each client was last served, and find that client's due jobs.

ALTER TABLE clients
    ADD COLUMN last_claimed_at timestamptz;

CREATE INDEX jobs_client_claimable_idx ON jobs (client_id, next_run_at, id)
WHERE status IN ('queued', 'leased', 'retry_wait');
