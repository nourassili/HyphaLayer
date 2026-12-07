-- Initial remediation schema: clients, source documents, jobs, and step rows.
-- schema_migrations is created by migrate() before this file runs.

CREATE TABLE clients (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
    id uuid PRIMARY KEY,
    client_id uuid NOT NULL REFERENCES clients (id),
    source_sha256 text NOT NULL,
    byte_size bigint NOT NULL,
    blob_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (client_id, source_sha256)
);

CREATE TABLE jobs (
    id uuid PRIMARY KEY,
    client_id uuid NOT NULL REFERENCES clients (id),
    document_id uuid NOT NULL REFERENCES documents (id),
    pipeline_version text NOT NULL,
    status text NOT NULL DEFAULT 'queued',
    attempt int NOT NULL DEFAULT 0,
    lease_until timestamptz,
    leased_by text,
    last_step int NOT NULL DEFAULT 0,
    next_run_at timestamptz NOT NULL DEFAULT now(),
    failure_category text,
    failure_message text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (client_id, document_id, pipeline_version),
    CONSTRAINT jobs_status_check CHECK (
        status IN ('queued', 'leased', 'retry_wait', 'succeeded', 'needs_review', 'dead')
    )
);

CREATE TABLE job_steps (
    job_id uuid NOT NULL REFERENCES jobs (id),
    seq int NOT NULL,
    step_name text NOT NULL,
    tool_version text NOT NULL,
    input_sha256 text NOT NULL,
    output_sha256 text,
    output_blob_key text,
    audit_json jsonb,
    audit_diff jsonb,
    prompt_tokens int,
    completion_tokens int,
    cost_micros bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (job_id, seq),
    UNIQUE (job_id, step_name, input_sha256, tool_version)
);
