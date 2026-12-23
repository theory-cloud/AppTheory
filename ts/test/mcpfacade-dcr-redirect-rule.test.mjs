import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { judgeDCRRedirectURI } from "../dist/mcpfacade.js";

// The vendored DCR redirect rule v0.1 corpus (Factory contract
// `contracts/dcr-redirect-rule/v0.1`, THE-3923). The documents are copied
// verbatim; see the directory's PROVENANCE.md. The three runtimes run this same
// table: this file, runtime/mcpfacade/dcr_redirect_rule_conformance_test.go and
// py/tests/test_mcpfacade_dcr_redirect_rule.py.
const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS = join(HERE, "..", "..", "contract-tests", "conformance", "dcr-redirect-rule-v0.1");

// The digest a consumer pins, as the contract's README states it. A change to
// the table, or to the vendored copy, fails here before any decision is judged.
const VECTORS_SHA256 = "1482943e37347196d55453bff914e9a91ca1f6d777b7c122669c781645fa1683";

// The contract's closed default allowlist: the two first-party web callbacks the
// table is written against. A vector's `web_allowlist` replaces it.
const DEFAULT_ALLOWLIST = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

// The contract's `omitted` notation for an absent `application_type` member:
// judgeDCRRedirectURI takes null for absence, so the sentinel maps to null and
// the literal string `omitted` never reaches the rule as a type value.
const OMITTED = "omitted";

const REASON_CODES = [
  "application_type_unknown",
  "empty",
  "whitespace_present",
  "fragment_present",
  "control_character",
  "non_ascii",
  "malformed_escape",
  "not_absolute",
  "scheme_not_allowed",
  "userinfo_present",
  "authority_not_canonical",
  "host_not_loopback",
  "not_allowlisted",
  "native_loopback",
  "allowlisted_web",
];

function loadVectors() {
  const payload = readFileSync(join(CORPUS, "fixtures", "vectors.json"));
  const digest = createHash("sha256").update(payload).digest("hex");
  assert.equal(digest, VECTORS_SHA256, "vendored vectors digest");
  const vectors = JSON.parse(payload.toString("utf8"));
  assert.equal(vectors.length, 99, "the contract's table carries 99 vectors");
  return vectors;
}

test("the dcr redirect rule v0.1 table decides every vector in this runtime", () => {
  for (const vector of loadVectors()) {
    const applicationType = vector.application_type === OMITTED ? null : vector.application_type;
    const allowlist = vector.web_allowlist ?? DEFAULT_ALLOWLIST;
    const verdict = judgeDCRRedirectURI(vector.redirect_uri, applicationType, allowlist);
    assert.equal(
      verdict.admitted,
      vector.expect.admitted,
      `${vector.id} admitted (${vector.why})`,
    );
    assert.equal(
      verdict.reason,
      vector.expect.reason,
      `${vector.id} reason (${vector.why})`,
    );
  }
});

test("the table covers all fifteen reason codes and nothing else", () => {
  const seen = new Set();
  for (const vector of loadVectors()) {
    seen.add(vector.expect.reason);
  }
  for (const reason of REASON_CODES) {
    assert.ok(seen.has(reason), `no vector decides ${reason}`);
  }
  assert.equal(seen.size, REASON_CODES.length, "the table decides an unknown reason code");
});

// AppTheory's own supplemental parity table (THE-4113). It lives outside the
// vendored contract directory on purpose: the accepted contract table is pinned
// by digest and is never edited here, while these rows probe edges the contract's
// 99 vectors do not already decide. Every expectation in the file was computed by
// Factory's reference implementation (contracts/dcr-redirect-rule/v0.1/validate.py,
// decide) and never by this runtime — see contract-tests/supplemental/README.md.
const SUPPLEMENTAL = join(HERE, "..", "..", "contract-tests", "supplemental", "dcr-redirect-rule-edges.json");

function loadSupplementalVectors() {
  const vectors = JSON.parse(readFileSync(SUPPLEMENTAL, "utf8"));
  assert.ok(Array.isArray(vectors), "the supplemental table is a list of vectors");
  assert.ok(vectors.length > 0, "the supplemental table carries vectors");
  return vectors;
}

test("the supplemental edge table decides every vector in this runtime", () => {
  loadVectors(); // the pinned table's digest assertion runs first
  const admitting = new Set(["native_loopback", "allowlisted_web"]);
  for (const vector of loadSupplementalVectors()) {
    assert.ok(REASON_CODES.includes(vector.expect.reason), `${vector.id} expect.reason`);
    assert.equal(
      admitting.has(vector.expect.reason),
      vector.expect.admitted,
      `${vector.id} expect: an admitting reason with admitted=false or the reverse`,
    );
    const applicationType = vector.application_type === OMITTED ? null : vector.application_type;
    const allowlist = vector.web_allowlist ?? DEFAULT_ALLOWLIST;
    const verdict = judgeDCRRedirectURI(vector.redirect_uri, applicationType, allowlist);
    assert.equal(
      verdict.admitted,
      vector.expect.admitted,
      `${vector.id} admitted (${vector.why})`,
    );
    assert.equal(verdict.reason, vector.expect.reason, `${vector.id} reason (${vector.why})`);
  }
});

test("the vendored contract is whole", () => {
  const files = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const rel = prefix === "" ? entry : `${prefix}/${entry}`;
      if (statSync(path).isDirectory()) {
        walk(path, rel);
      } else {
        files.push(rel);
      }
    }
  };
  walk(CORPUS, "");
  assert.deepEqual(files.sort(), [
    "CHANGELOG.md",
    "PROVENANCE.md",
    "README.md",
    "fixtures/vectors.json",
    "schema.json",
  ]);
});

test("hostile redirect shapes are refused by name", () => {
  const allowlist = DEFAULT_ALLOWLIST;
  const cases = [
    ["http://127.0.0.1@evil.example/cb", null, "userinfo_present"],
    ["http://127.0.0.1.evil.example/cb", null, "host_not_loopback"],
    ["http://evil.example/127.0.0.1/cb", null, "host_not_loopback"],
    ["http://127.0.0.10/cb", null, "host_not_loopback"],
    ["http://[::ffff:7f00:1]/cb", null, "host_not_loopback"],
    ["http://[::1]evil.example/cb", null, "authority_not_canonical"],
    ["http://127.0.0.1\\@evil.example/cb", null, "userinfo_present"],
    ["http://local%68ost/cb", null, "authority_not_canonical"],
    ["https://127.0.0.1/cb", "native", "scheme_not_allowed"],
    [" https://claude.ai/api/mcp/auth_callback", null, "whitespace_present"],
    ["HTTPS://claude.ai/api/mcp/auth_callback", null, "not_allowlisted"],
    ["http://127.0.0.1/cb", "native ", "application_type_unknown"],
    ["http://127.0.0.1/cb", "omitted", "application_type_unknown"],
    ["javascript:alert(1)", null, "scheme_not_allowed"],
    ["//evil.example/cb", null, "not_absolute"],
    ["http://:8080/cb", null, "not_absolute"],
    ["https://user@evil.example/cb", "web", "userinfo_present"],
  ];
  for (const [redirectURI, applicationType, reason] of cases) {
    const verdict = judgeDCRRedirectURI(redirectURI, applicationType, allowlist);
    assert.equal(verdict.admitted, false, `${JSON.stringify(redirectURI)} must be refused`);
    assert.equal(verdict.reason, reason, `${JSON.stringify(redirectURI)} reason`);
  }
});
