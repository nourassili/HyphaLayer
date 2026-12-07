"""Write-once source objects and the artifact key helper."""

from __future__ import annotations

import hashlib
from uuid import UUID

import pytest

from remediation.blobs import BlobExistsError, BlobStore, artifact_key, document_key


def test_put_new_refuses_to_replace(tmp_path) -> None:
    store = BlobStore(tmp_path)
    payload = b"%PDF-1.4 original"
    key = document_key(hashlib.sha256(payload).hexdigest())
    store.put_new(key, payload)

    with pytest.raises(BlobExistsError):
        store.put_new(key, b"%PDF-1.4 replacement")

    assert store.get(key) == payload


def test_artifact_key_names_the_step_object() -> None:
    job_id = UUID("00000000-0000-0000-0000-000000000001")
    assert artifact_key(job_id, 3) == "artifacts/00000000-0000-0000-0000-000000000001/3.pdf"


def test_document_key_rejects_a_non_hash() -> None:
    with pytest.raises(ValueError):
        document_key("../secrets")
