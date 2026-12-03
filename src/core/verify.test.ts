import assert from "node:assert/strict";
import { test } from "node:test";
import type { NanoClient } from "./api.js";
import { classifyRow, countRecent, verifyMarker } from "./verify.js";

// Rows shaped like nano's search results on OCSF data: dotted top-level keys plus nested objects.
const authRow = {
  class_uid: 3002,
  "device.hostname": "lt-eng-025.corp.local",
  "user.name": "mjones",
  event: { metadata: { log_source: "windows_event" } },
  unmapped: { client_ip: "10.0.0.5" },
};

test("an OCSF event with a real class (3002) is parsed", () => {
  assert.equal(classifyRow(authRow).state, "parsed");
  assert.equal(classifyRow({ class_uid: "4002" }).state, "parsed");
});

test("class_uid 0 or missing is not counted as parsed", () => {
  assert.equal(classifyRow({ class_uid: 0, message: "x" }).state, "unknown");
  assert.equal(classifyRow({ message: "x" }).state, "unknown");
  assert.equal(classifyRow({ class_uid: null }).state, "unknown");
});

test("top-level legacy keys alone no longer count as parsed", () => {
  assert.equal(classifyRow({ src_ip: "10.0.0.1", user: "mjones" }).state, "unknown");
});

test("the generic lane is reported as generic", () => {
  assert.equal(classifyRow({ metadata: { parser_type: "generic" } }).state, "generic");
  assert.equal(classifyRow({ "metadata.parser_type": "generic" }).state, "generic");
  assert.equal(classifyRow({ metadata: '{"parser_type":"generic"}' }).state, "generic");
});

test("an OCSF parse failure is read from unmapped.parse_error (nested or dotted)", () => {
  assert.deepEqual(classifyRow({ class_uid: 0, unmapped: { parse_error: "bad shape" } }), {
    state: "failed",
    error: "bad shape",
  });
  assert.deepEqual(classifyRow({ "unmapped.parse_error": "bad shape" }), {
    state: "failed",
    error: "bad shape",
  });
  assert.equal(classifyRow({ metadata: { parse_error: "not json" } }).state, "failed");
  assert.equal(classifyRow({ class_uid: 3002, unmapped: { parse_error: "" } }).state, "parsed");
});

test("an unmapped.parse_fallback marker counts as a failure; false does not", () => {
  assert.equal(classifyRow({ class_uid: 0, unmapped: { parse_fallback: true } }).state, "failed");
  assert.equal(classifyRow({ class_uid: 4002, unmapped: { parse_fallback: false } }).state, "parsed");
});

// What the OCSF generic lane actually stores: metadata rebuilt as { log_source }, the original
// record (marker and any parse error included) kept under `unmapped`.
const genericOcsfRow = {
  class_uid: 0,
  metadata: { log_source: "fooba" },
  unmapped: { metadata: { parser_type: "generic", original_source_type: "fooba" }, message: "x" },
};

test("the OCSF generic lane row (marker under unmapped.metadata) is generic", () => {
  assert.equal(classifyRow(genericOcsfRow).state, "generic");
  assert.equal(classifyRow({ class_uid: 0, "unmapped.metadata.parser_type": "generic" }).state, "generic");
  assert.equal(classifyRow({ class_uid: 0, unmapped: { "metadata.parser_type": "generic" } }).state, "generic");
});

test("a pre-OCSF failure routed through the generic lane is a failure, not generic", () => {
  const row = {
    ...genericOcsfRow,
    unmapped: { metadata: { parser_type: "generic", parse_error: "not json" } },
  };
  assert.deepEqual(classifyRow(row), { state: "failed", error: "not json" });
});

function fakeClient(results: Record<string, unknown>[], queries: string[]): NanoClient {
  return {
    search: async (query: string) => {
      queries.push(query);
      return { results } as never;
    },
  } as unknown as NanoClient;
}

test("countRecent searches metadata.log_source and tallies OCSF rows", async () => {
  const queries: string[] = [];
  const rows = [
    authRow,
    { class_uid: 0 },
    { metadata: { parser_type: "generic" } },
    { class_uid: 0, unmapped: { parse_error: "format mismatch" } },
  ];
  const r = await countRecent(fakeClient(rows, queries), "windows_event");
  assert.deepEqual(queries, ['metadata.log_source="windows_event"']);
  assert.equal(r.count, 4);
  assert.equal(r.parsed, 1);
  assert.equal(r.generic, 1);
  assert.equal(r.parseFailed, 1);
  assert.equal(r.parseError, "format mismatch");
});

test("verifyMarker searches metadata.log_source", async () => {
  const queries: string[] = [];
  const r = await verifyMarker(
    fakeClient([{ class_uid: 0, raw_data: "nano-connect marker-123" }], queries),
    "cisco_asa",
    "marker-123",
    { timeoutMs: 5_000 },
  );
  assert.equal(r.arrived, true);
  assert.deepEqual(queries, ['metadata.log_source="cisco_asa"']);
});

// nano/spool OCSF 1.10.0 search row shapes (flat dotted keys as returned by nanosiem-search).
test("nano/spool OCSF 1.10.0 normalized row reports parsed and metadata.version", () => {
  const row = {
    class_uid: 6003,
    class_name: "API Activity",
    category_uid: 6,
    source_type: "audit",
    "metadata.log_source": "audit",
    "metadata.version": "1.10.0",
  };
  const classified = classifyRow(row);
  assert.equal(classified.state, "parsed");
  assert.equal(classified.ocsfVersion, "1.10.0");
});

test("nano/spool quarantined row (class_uid 0 + unmapped._fingerprint) counts as generic", () => {
  const dotted = {
    class_uid: 0,
    source_type: "custom_feed",
    "metadata.log_source": "custom_feed",
    "metadata.version": "1.10.0",
    "unmapped._fingerprint": "fp-abc123",
  };
  assert.equal(classifyRow(dotted).state, "generic");
  assert.equal(classifyRow(dotted).ocsfVersion, "1.10.0");

  const nested = {
    class_uid: 0,
    metadata: { version: "1.10.0", log_source: "custom_feed" },
    unmapped: { _fingerprint: "fp-abc123" },
  };
  assert.equal(classifyRow(nested).state, "generic");
});

test("nano/spool VRL / pipeline failure (unmapped._vrl_error) counts as failed before generic", () => {
  const dotted = {
    class_uid: 0,
    "metadata.version": "1.10.0",
    "unmapped._fingerprint": "pipefail:1234",
    "unmapped._vrl_error": "vrl_runtime_error",
  };
  assert.deepEqual(classifyRow(dotted), {
    state: "failed",
    error: "vrl_runtime_error",
    ocsfVersion: "1.10.0",
  });

  const nested = {
    class_uid: 0,
    unmapped: { _fingerprint: "fp-1", _vrl_error: "parse_json failed" },
  };
  assert.deepEqual(classifyRow(nested), {
    state: "failed",
    error: "parse_json failed",
  });
});

test("countRecent preserves OCSF 1.10.0 version and tallies nano/spool rows", async () => {
  const queries: string[] = [];
  const rows = [
    { class_uid: 6003, "metadata.log_source": "audit", "metadata.version": "1.10.0", source_type: "audit" },
    { class_uid: 0, "metadata.version": "1.10.0", "unmapped._fingerprint": "fp-1" },
    { class_uid: 0, "metadata.version": "1.10.0", "unmapped._fingerprint": "fp-2", "unmapped._vrl_error": "bad field" },
  ];
  const r = await countRecent(fakeClient(rows, queries), "audit");
  assert.equal(r.count, 3);
  assert.equal(r.parsed, 1);
  assert.equal(r.generic, 1);
  assert.equal(r.parseFailed, 1);
  assert.equal(r.parseError, "bad field");
  assert.equal(r.ocsfVersion, "1.10.0");
});
