import assert from "node:assert/strict";
import { test } from "node:test";
import { DOCUMENT_STATUSES } from "@hyphalayer/types";
import { TRANSITIONS, allowedFrom, canTransition, failureReason } from "../src/documents/lifecycle.ts";

test("every status has a rule, and every rule points at a real status", () => {
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), [...DOCUMENT_STATUSES].sort());
  for (const targets of Object.values(TRANSITIONS)) for (const t of targets) assert.ok(DOCUMENT_STATUSES.includes(t));
});

test("the happy path runs queued to ready in order", () => {
  const path = ["queued", "extracting", "extracted", "assessing", "ready"] as const;
  for (let i = 0; i < path.length - 1; i++) assert.ok(canTransition(path[i], path[i + 1]), `${path[i]} -> ${path[i + 1]}`);
});

test("steps cannot be skipped or run backwards", () => {
  assert.equal(canTransition("queued", "extracted"), false);
  assert.equal(canTransition("queued", "ready"), false);
  assert.equal(canTransition("extracted", "extracting"), false);
  assert.equal(canTransition("ready", "assessing"), false);
});

test("failed is only left by re-queueing, and ready cannot fail", () => {
  assert.deepEqual(TRANSITIONS.failed, ["queued"]);
  assert.equal(canTransition("ready", "failed"), false);
  for (const s of ["queued", "extracting", "extracted", "assessing"] as const) assert.ok(canTransition(s, "failed"), s);
});

test("a retried job may enter extracting again", () => {
  assert.ok(canTransition("extracting", "extracting"));
  assert.deepEqual(allowedFrom("extracting").sort(), ["extracting", "queued"]);
});

test("failure reasons are never empty and are capped", () => {
  assert.equal(failureReason(new Error("  boom \n at line 3 ")), "boom at line 3");
  assert.equal(failureReason(new Error("")), "Unknown error");
  assert.equal(failureReason(undefined), "Unknown error");
  assert.equal(failureReason("plain string"), "plain string");
  assert.equal(failureReason(new Error("x".repeat(5_000))).length, 1_000);
});
