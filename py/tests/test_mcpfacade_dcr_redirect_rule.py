"""Consume the vendored DCR redirect rule v0.1 corpus.

The documents are copied verbatim from the Factory contract
``contracts/dcr-redirect-rule/v0.1`` (THE-3923); see the directory's
PROVENANCE.md. The three runtimes run this same table: this file,
``runtime/mcpfacade/dcr_redirect_rule_conformance_test.go`` and
``ts/test/mcpfacade-dcr-redirect-rule.test.mjs``.
"""

from __future__ import annotations

import hashlib
import json
import unittest
from pathlib import Path
from typing import Any

from apptheory.mcpfacade import judge_dcr_redirect_uri

CORPUS = (
    Path(__file__).resolve().parents[2]
    / "contract-tests"
    / "conformance"
    / "dcr-redirect-rule-v0.1"
)

# The digest a consumer pins, as the contract's README states it. A change to
# the table, or to the vendored copy, fails here before any decision is judged.
VECTORS_SHA256 = "1482943e37347196d55453bff914e9a91ca1f6d777b7c122669c781645fa1683"

# The contract's closed default allowlist: the two first-party web callbacks the
# table is written against. A vector's ``web_allowlist`` replaces it.
DEFAULT_ALLOWLIST = (
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
)

# The contract's ``omitted`` notation for an absent ``application_type`` member:
# judge_dcr_redirect_uri takes None for absence, so the sentinel maps to None
# and the literal string ``omitted`` never reaches the rule as a type value.
OMITTED = "omitted"

REASON_CODES = (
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
)


def load_vectors() -> list[dict[str, Any]]:
    payload = (CORPUS / "fixtures" / "vectors.json").read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    if digest != VECTORS_SHA256:
        raise AssertionError(f"vendored vectors digest = {digest}, want {VECTORS_SHA256}")
    vectors: list[dict[str, Any]] = json.loads(payload.decode("utf-8"))
    return vectors


def decision(vector: dict[str, Any]) -> tuple[bool, str]:
    application_type = None if vector["application_type"] == OMITTED else vector["application_type"]
    allowlist = vector.get("web_allowlist", DEFAULT_ALLOWLIST)
    verdict = judge_dcr_redirect_uri(vector["redirect_uri"], application_type, allowlist)
    return (verdict.admitted, verdict.reason)


# AppTheory's own supplemental parity table (THE-4113). It lives outside the
# vendored contract directory on purpose: the accepted contract table is pinned by
# digest and is never edited here, while these rows probe edges the contract's 99
# vectors do not already decide. Every expectation in the file was computed by
# Factory's reference implementation (contracts/dcr-redirect-rule/v0.1/validate.py,
# decide) and never by this runtime — see contract-tests/supplemental/README.md.
SUPPLEMENTAL = (
    Path(__file__).resolve().parents[2]
    / "contract-tests"
    / "supplemental"
    / "dcr-redirect-rule-edges.json"
)

ADMITTING_REASONS = frozenset({"native_loopback", "allowlisted_web"})


def load_supplemental_vectors() -> list[dict[str, Any]]:
    vectors: list[dict[str, Any]] = json.loads(SUPPLEMENTAL.read_text(encoding="utf-8"))
    if not isinstance(vectors, list) or not vectors:
        raise AssertionError("the supplemental table must be a non-empty list of vectors")
    return vectors


class DCRRedirectRuleConformanceTests(unittest.TestCase):
    def test_table_carries_99_vectors(self) -> None:
        self.assertEqual(len(load_vectors()), 99)

    def test_every_vector_decides_as_the_table_states(self) -> None:
        for vector in load_vectors():
            with self.subTest(vector["id"]):
                admitted, reason = decision(vector)
                self.assertEqual(admitted, vector["expect"]["admitted"], vector["why"])
                self.assertEqual(reason, vector["expect"]["reason"], vector["why"])

    def test_table_covers_all_fifteen_reason_codes(self) -> None:
        seen = {vector["expect"]["reason"] for vector in load_vectors()}
        self.assertEqual(len(REASON_CODES), 15)
        self.assertEqual(seen, set(REASON_CODES))

    def test_supplemental_edge_table_decides_as_the_oracle_states(self) -> None:
        # The pinned table's digest assertion runs first.
        load_vectors()
        for vector in load_supplemental_vectors():
            with self.subTest(vector["id"]):
                reason = vector["expect"]["reason"]
                self.assertIn(reason, REASON_CODES)
                self.assertEqual(reason in ADMITTING_REASONS, vector["expect"]["admitted"])
                admitted, decided = decision(vector)
                self.assertEqual(admitted, vector["expect"]["admitted"], vector["why"])
                self.assertEqual(decided, reason, vector["why"])

    def test_vendored_contract_is_whole(self) -> None:
        files = sorted(
            str(path.relative_to(CORPUS)) for path in CORPUS.rglob("*") if path.is_file()
        )
        self.assertEqual(
            files,
            ["CHANGELOG.md", "PROVENANCE.md", "README.md", "fixtures/vectors.json", "schema.json"],
        )

    def test_hostile_redirect_shapes_are_refused_by_name(self) -> None:
        cases = (
            ("http://127.0.0.1@evil.example/cb", None, "userinfo_present"),
            ("http://127.0.0.1.evil.example/cb", None, "host_not_loopback"),
            ("http://evil.example/127.0.0.1/cb", None, "host_not_loopback"),
            ("http://127.0.0.10/cb", None, "host_not_loopback"),
            ("http://[::ffff:7f00:1]/cb", None, "host_not_loopback"),
            ("http://[::1]evil.example/cb", None, "authority_not_canonical"),
            ("http://127.0.0.1\\@evil.example/cb", None, "userinfo_present"),
            ("http://local%68ost/cb", None, "authority_not_canonical"),
            ("https://127.0.0.1/cb", "native", "scheme_not_allowed"),
            (" https://claude.ai/api/mcp/auth_callback", None, "whitespace_present"),
            ("HTTPS://claude.ai/api/mcp/auth_callback", None, "not_allowlisted"),
            ("http://127.0.0.1/cb", "native ", "application_type_unknown"),
            ("http://127.0.0.1/cb", "omitted", "application_type_unknown"),
            ("javascript:alert(1)", None, "scheme_not_allowed"),
            ("//evil.example/cb", None, "not_absolute"),
            ("http://:8080/cb", None, "not_absolute"),
            ("https://user@evil.example/cb", "web", "userinfo_present"),
        )
        for redirect_uri, application_type, reason in cases:
            with self.subTest(redirect_uri):
                verdict = judge_dcr_redirect_uri(redirect_uri, application_type, DEFAULT_ALLOWLIST)
                self.assertFalse(verdict.admitted, redirect_uri)
                self.assertEqual(verdict.reason, reason, redirect_uri)


if __name__ == "__main__":
    unittest.main()
