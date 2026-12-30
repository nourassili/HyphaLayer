# Remediation

Postgres schema, idempotent enqueue, and a worker that remediates PDFs marked `fix`. Submitting the same bytes again for the same client and pipeline version returns the existing job and does not write a second copy of the file.

The worker audits the PDF, applies metadata and tagging without a model, re-audits the output, and leaves the job in `needs_review`. Alt text, link descriptions, OCR, and publishing are out of this slice.

## Environment

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres 16. Required. |
| `BLOB_ROOT` | Folder for source PDFs and output artifacts. Default: `./blobs` next to this package. |
| `WORKER_ID` | Name this worker uses when it claims a job. Default: `worker-1`. |

MyceliaCheck's scanner reads the same `DATABASE_URL`. When a clerk marks a stored PDF `fix`, the scanner enqueues it here.

## Run

```bash
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/remediation
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -e ".[dev]"
python -m remediation.worker
```

`--once` claims whatever is due and exits.

## Tests

Tests need Postgres 16. They create and drop a database per test, so the role in `DATABASE_URL` must be allowed to create databases. The database named in the URL only has to exist.

```bash
docker run --rm --name remediation-pg \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=remediation \
  -p 5432:5432 \
  postgres:16
```

```bash
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/remediation
pytest
```

Any reachable Postgres 16 works with the same `DATABASE_URL`. The container above is the setup these tests expect.

PDF scripts in `pdf_tools/` are copied from the ada-pdf-compliance plugin by Anita Srinivasan and remain under the MIT License in `pdf_tools/LICENSE`.
