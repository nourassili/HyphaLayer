# Remediation

Postgres schema, idempotent enqueue, and a worker that remediates PDFs marked `fix`. Submitting the same bytes again for the same client and pipeline version returns the existing job and does not write a second copy of the file.

The worker claims the least recently served client that has due work, then that client's oldest job, so one client's dump cannot starve another client. After three consecutive model-provider errors, claiming pauses for one minute. The worker audits the PDF, applies metadata and tagging, re-audits the output, and marks the job `succeeded` only when the final audit passes the acceptance rubric. Otherwise it leaves the job in `needs_review` and records `invalid_structure`, `missing_alt_text`, `broken_tables`, or `loop_not_converging` when the final audit or the stop reason matches. Other leftovers stay `human_review`. When `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is set, the model chooses the next tool after each result: OCR, describe, generate structure, fix metadata, pikepdf follow-up, re-audit, or stop. The harness still refuses illegal writes, keeps encrypted files away from writers, enforces token, cost, pass, and step caps, and decides success from the acceptance rubric. A scan is OCRed with the vision model, which writes a searchable text layer to a new artifact, and tagging waits until that text is present. Describe still renders pages and asks a vision model for alt text and link descriptions. Page images are sent to the configured provider. Original PDFs are kept. Publishing is out of this slice.

With no model key, the worker keeps the previous no-model metadata and tagging path. A scan still stops as `scanned` before any writer.

## Environment

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres 16. Required. |
| `BLOB_ROOT` | Folder for source PDFs and output artifacts. Default: `./blobs` next to this package. |
| `WORKER_ID` | Name this worker uses when it claims a job. Default: `worker-1`. |
| `ANTHROPIC_API_KEY` | Optional. Used first for OCR, vision alt text, and link descriptions. |
| `ANTHROPIC_BASE_URL` | Optional Anthropic messages URL, including Azure. |
| `ANTHROPIC_MODEL` | Optional. Default: `claude-sonnet-5-5`. |
| `OPENAI_API_KEY` | Optional. Used when no Anthropic key is set. |
| `OPENAI_MODEL` | Optional. Default: `gpt-4o-mini`. |
| `MAX_FIX_PASSES` | Optional. Fix passes per job. Default: `3`. |
| `MAX_AGENT_STEPS` | Optional. Tool calls per job when a model key is set. Default: `12`. |
| `MAX_JOB_TOKENS` | Optional. Prompt plus completion tokens per job, including decide and OCR turns. Default: `100000`. |
| `MAX_JOB_COST_MICROS` | Optional. Cost budget per job, in micros. Default: `500000`. |
| `COST_MICROS_PER_1K_TOKENS` | Optional. Budget rate used to fill `cost_micros`. Default: `1000`. This is not a live provider price. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional. When set, job, decide, OCR, tool, and model spans are exported over OTLP. Page images and API keys are not attached to spans. |

The worker reads `.env` in the current directory and leaves variables that are already set. MyceliaCheck's scanner reads the same `DATABASE_URL`. When a clerk marks a stored PDF `fix`, the scanner enqueues it here.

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

## Eval

The frozen set is `eval/manifest.json` and the PDFs in `eval/fixtures/`. Seven of the ten files are held out. A default run clears model keys and writes a no-model baseline.

```bash
remediation-eval run --out eval-report.json
remediation-eval compare before.json after.json
```

Held-out small-edit acceptance counts a file when the rubric passes, or when the only remaining checks are `font_embedding` or `heading_hierarchy`. The quoted bar is 70%. Pass `--live-model` to keep a configured vision key.

## Tests

Tests need Postgres 16. They create and drop a database per test, so the role in `DATABASE_URL` must be allowed to create databases. The database named in the URL only has to exist. Tests clear model keys so they do not call a live API.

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
