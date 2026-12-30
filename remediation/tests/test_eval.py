"""Frozen eval hashes, small-edit scoring, a no-model report, and comparison."""

from __future__ import annotations

import json
import psycopg

from remediation.blobs import BlobStore
from remediation.eval import (
    compare_reports,
    default_eval_root,
    load_manifest,
    run_eval,
    small_edit_accepted,
)


def test_manifest_hashes_match_and_seven_of_ten_are_held_out() -> None:
    files = load_manifest()
    assert len(files) == 10
    held_out = [row for row in files if row["split"] == "held_out"]
    assert len(held_out) == 7
    root = default_eval_root()
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    for row in manifest["files"]:
        data = (root / row["path"]).read_bytes()
        assert data.startswith(b"%PDF")
        matched = next(item for item in files if item["id"] == row["id"])
        assert matched["sha256"] == row["sha256"]


def test_font_or_heading_leftovers_are_small_edit_accepted_not_rubric_pass() -> None:
    assert small_edit_accepted("needs_review", ["font_embedding"]) is True
    assert small_edit_accepted("needs_review", ["font_embedding", "heading_hierarchy"]) is True
    assert small_edit_accepted("succeeded", []) is True


def test_alt_text_tables_scans_and_encrypted_files_are_not_small_edit_accepted() -> None:
    assert small_edit_accepted("needs_review", ["figure_alt_text", "font_embedding"]) is False
    assert small_edit_accepted("needs_review", ["table_headers", "font_embedding"]) is False
    assert small_edit_accepted("needs_review", ["structure_tree", "tagged_pdf"]) is False
    assert small_edit_accepted("needs_review", ["audit_error"]) is False
    assert small_edit_accepted("needs_review", []) is False


def test_no_model_run_writes_held_out_rates(conn: psycopg.Connection, blobs: BlobStore) -> None:
    report = run_eval(conn, blobs, live_model=False)
    held = report["held_out"]
    assert held["files"] == 7
    assert "small_edit_acceptance" in held
    assert "rubric_pass_rate" in held
    assert "mean_iterations" in held
    assert "mean_cost_per_page" in held
    assert "mean_duration_ms" in held
    assert held["mean_duration_ms"] >= 0
    by_id = {row["id"]: row for row in report["files"]}
    text = by_id["text-agenda"]
    assert text["status"] == "needs_review"
    assert text["rubric_passed"] is False
    assert set(text["remaining_checks"]) <= {"font_embedding", "heading_hierarchy"}
    assert text["small_edit_accepted"] is True
    assert by_id["figure-no-alt"]["small_edit_accepted"] is False
    assert by_id["scan"]["small_edit_accepted"] is False
    assert by_id["encrypted"]["small_edit_accepted"] is False
    table = by_id["table-no-headers"]
    if "table_headers" in table["remaining_checks"]:
        assert table["small_edit_accepted"] is False


def test_compare_reports_held_out_acceptance_change() -> None:
    before = {
        "held_out": {
            "small_edit_acceptance": 0.4,
            "rubric_pass_rate": 0.0,
            "mean_iterations": 1.0,
            "mean_cost_per_page": 0.0,
            "mean_duration_ms": 10.0,
        }
    }
    after = {
        "held_out": {
            "small_edit_acceptance": 0.7,
            "rubric_pass_rate": 0.1,
            "mean_iterations": 1.2,
            "mean_cost_per_page": 4.0,
            "mean_duration_ms": 12.0,
        }
    }
    delta = compare_reports(before, after)
    assert delta["sentence"] == "Acceptance moved from 40% to 70%."
    assert delta["small_edit_acceptance_delta"] == 0.3
