"""Write-once local blob store for source PDFs and later step artifacts."""

from __future__ import annotations

import os
import re
from pathlib import Path
from uuid import UUID, uuid4

_SHA256 = re.compile(r"^[0-9a-f]{64}$")


class BlobExistsError(FileExistsError):
    """The key is already stored. put_new never replaces it."""

    def __init__(self, key: str) -> None:
        super().__init__(key)
        self.key = key


class BlobStore:
    """Files under a caller-supplied root. Keys are relative and slash-separated."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def put_new(self, key: str, data: bytes) -> None:
        """Store bytes at key. Raises BlobExistsError when the key is already present.

        Bytes land in a temp file and are published with link(2), which fails if the
        destination exists. A crash before the link leaves no readable object at key.
        """
        path = self.path_for(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.parent / f".{path.name}.{uuid4().hex}.tmp"
        try:
            temporary.write_bytes(data)
            try:
                os.link(temporary, path)
            except FileExistsError as exc:
                raise BlobExistsError(key) from exc
        finally:
            temporary.unlink(missing_ok=True)

    def get(self, key: str) -> bytes | None:
        path = self.path_for(key)
        if not path.is_file():
            return None
        return path.read_bytes()

    def exists(self, key: str) -> bool:
        return self.path_for(key).is_file()

    def path_for(self, key: str) -> Path:
        relative = _relative_key(key)
        path = (self.root / relative).resolve()
        root = self.root.resolve()
        if path != root and root not in path.parents:
            raise ValueError(f"blob key escapes the store root: {key}")
        return path


def document_key(sha256: str) -> str:
    """Content-addressed source object. Shared by every client with these bytes."""
    if not _SHA256.fullmatch(sha256):
        raise ValueError("source sha256 must be 64 lowercase hex characters")
    return f"documents/{sha256}.pdf"


def artifact_key(job_id: UUID, seq: int) -> str:
    """Output object for one future step. Nothing in this package writes it yet."""
    if seq < 0:
        raise ValueError("artifact seq must be zero or greater")
    return f"artifacts/{job_id}/{seq}.pdf"


def _relative_key(key: str) -> Path:
    if not key or "\\" in key:
        raise ValueError(f"invalid blob key: {key}")
    parts = key.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError(f"invalid blob key: {key}")
    return Path(*parts)
