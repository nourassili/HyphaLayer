# Remediation

Postgres schema and idempotent enqueue for PDF remediation jobs. Submitting the same bytes again for the same client and pipeline version returns the existing job and does not write a second copy of the file.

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
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -e ".[dev]"
pytest
```

Any reachable Postgres 16 works with the same `DATABASE_URL`. The container above is the setup these tests expect.
