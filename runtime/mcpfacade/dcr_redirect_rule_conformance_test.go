package mcpfacade

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The DCR redirect rule v0.1 conformance corpus, vendored verbatim from Factory
// `contracts/dcr-redirect-rule/v0.1` (see the directory's PROVENANCE.md). The
// three runtimes run this same table: this file, ts/test/mcpfacade-dcr-redirect
// rule's suite and py/tests/test_mcpfacade_dcr_redirect_rule.py.
const dcrRedirectRuleCorpusDir = "../../contract-tests/conformance/dcr-redirect-rule-v0.1"

// The digests a consumer pins, as the contract's README states them. A change to
// the table, or to the vendored copy, fails here before any decision is judged:
// a conformance claim is only about the bytes the digests name.
const (
	dcrRedirectRuleVectorsSHA256 = "1482943e37347196d55453bff914e9a91ca1f6d777b7c122669c781645fa1683"
	// dcrRedirectRuleVendoredFileCount is how many files the vendored directory
	// carries (README.md, CHANGELOG.md, schema.json, fixtures/vectors.json,
	// PROVENANCE.md — this repository's own note).
	dcrRedirectRuleVendoredFileCount = 5
)

// The contract's closed default allowlist: the two first-party web callbacks the
// fixture table is written against. A vector's `web_allowlist` replaces it.
var dcrRedirectRuleDefaultAllowlist = []string{
	"https://claude.ai/api/mcp/auth_callback",
	"https://claude.com/api/mcp/auth_callback",
}

// The contract's `omitted` notation for an absent `application_type` member:
// JudgeDCRRedirectURI takes nil for absence, so a vector's sentinel maps to nil
// and the literal string `omitted` never reaches the rule as a type value.
const dcrRedirectRuleOmittedApplicationType = "omitted"

type dcrRedirectRuleVector struct {
	ID              string   `json:"id"`
	ApplicationType string   `json:"application_type"`
	RedirectURI     string   `json:"redirect_uri"`
	WebAllowlist    []string `json:"web_allowlist"`
	Expect          struct {
		Admitted bool   `json:"admitted"`
		Reason   string `json:"reason"`
	} `json:"expect"`
	Why string `json:"why"`
}

func loadDCRRedirectRuleVectors(t *testing.T) []dcrRedirectRuleVector {
	t.Helper()

	payload, err := os.ReadFile(filepath.Join(dcrRedirectRuleCorpusDir, "fixtures", "vectors.json"))
	if err != nil {
		t.Fatalf("read vendored vectors: %v", err)
	}
	sum := sha256.Sum256(payload)
	if got := hex.EncodeToString(sum[:]); got != dcrRedirectRuleVectorsSHA256 {
		t.Fatalf("vendored vectors digest = %s, want %s", got, dcrRedirectRuleVectorsSHA256)
	}
	var vectors []dcrRedirectRuleVector
	if err := json.Unmarshal(payload, &vectors); err != nil {
		t.Fatalf("decode vendored vectors: %v", err)
	}
	if len(vectors) != 99 {
		t.Fatalf("vendored table carries %d vectors, want 99", len(vectors))
	}
	return vectors
}

// TestDCRRedirectRuleConformance runs the contract's table through the
// framework's implementation of the rule: every one of the 99 vectors, both the
// decision and the reason code, with the vector's own allowlist when it names
// one.
func TestDCRRedirectRuleConformance(t *testing.T) {
	for _, vector := range loadDCRRedirectRuleVectors(t) {
		t.Run(vector.ID, func(t *testing.T) {
			var applicationType *string
			if vector.ApplicationType != dcrRedirectRuleOmittedApplicationType {
				sent := vector.ApplicationType
				applicationType = &sent
			}
			allowlist := dcrRedirectRuleDefaultAllowlist
			if vector.WebAllowlist != nil {
				allowlist = vector.WebAllowlist
			}

			verdict := JudgeDCRRedirectURI(vector.RedirectURI, applicationType, allowlist)
			if verdict.Admitted != vector.Expect.Admitted {
				t.Fatalf("admitted = %v, want %v (%s): %s",
					verdict.Admitted, vector.Expect.Admitted, vector.Expect.Reason, vector.Why)
			}
			if string(verdict.Reason) != vector.Expect.Reason {
				t.Fatalf("reason = %q, want %q: %s", verdict.Reason, vector.Expect.Reason, vector.Why)
			}
		})
	}
}

// TestDCRRedirectRuleVectorsCoverEveryReasonCode pins the table's coverage of the
// fifteen reason codes, so a filter that skipped a code's vectors cannot pass.
func TestDCRRedirectRuleVectorsCoverEveryReasonCode(t *testing.T) {
	seen := map[DCRRedirectReason]int{}
	for _, vector := range loadDCRRedirectRuleVectors(t) {
		seen[DCRRedirectReason(vector.Expect.Reason)]++
	}
	want := []DCRRedirectReason{
		DCRRedirectReasonApplicationTypeUnknown,
		DCRRedirectReasonEmpty,
		DCRRedirectReasonWhitespacePresent,
		DCRRedirectReasonFragmentPresent,
		DCRRedirectReasonControlCharacter,
		DCRRedirectReasonNonASCII,
		DCRRedirectReasonMalformedEscape,
		DCRRedirectReasonNotAbsolute,
		DCRRedirectReasonSchemeNotAllowed,
		DCRRedirectReasonUserinfoPresent,
		DCRRedirectReasonAuthorityNotCanonical,
		DCRRedirectReasonHostNotLoopback,
		DCRRedirectReasonNotAllowlisted,
		DCRRedirectReasonNativeLoopback,
		DCRRedirectReasonAllowlistedWeb,
	}
	if len(want) != 15 {
		t.Fatalf("the contract names fifteen reason codes, this list has %d", len(want))
	}
	for _, reason := range want {
		if seen[reason] == 0 {
			t.Errorf("no vector decides %q", reason)
		}
		delete(seen, reason)
	}
	for reason, count := range seen {
		t.Errorf("%d vectors decide %q, which is not one of the contract's fifteen codes", count, reason)
	}
}

// TestDCRRedirectRuleVendoredCopyIsWhole pins the vendored directory: the five
// files and nothing else, so a re-vendor cannot land half-applied.
func TestDCRRedirectRuleVendoredCopyIsWhole(t *testing.T) {
	var files []string
	err := filepath.Walk(dcrRedirectRuleCorpusDir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		rel, relErr := filepath.Rel(dcrRedirectRuleCorpusDir, path)
		if relErr != nil {
			return relErr
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		t.Fatalf("walk vendored contract: %v", err)
	}
	if len(files) != dcrRedirectRuleVendoredFileCount {
		t.Fatalf("vendored contract carries %d files, want %d: %v",
			len(files), dcrRedirectRuleVendoredFileCount, files)
	}
}

// dcrRedirectRuleSupplementalPath is AppTheory's own supplemental parity table
// (THE-4113). It lives outside the vendored contract directory on purpose: the
// accepted contract table is pinned by digest and is never edited here, while
// these rows probe edges the contract's 99 vectors do not already decide. Every
// expectation in the file was computed by Factory's reference implementation
// (contracts/dcr-redirect-rule/v0.1/validate.py, decide) and never by this
// runtime — see contract-tests/supplemental/README.md.
const dcrRedirectRuleSupplementalPath = "../../contract-tests/supplemental/dcr-redirect-rule-edges.json"

func loadDCRRedirectRuleSupplementalVectors(t *testing.T) []dcrRedirectRuleVector {
	t.Helper()

	payload, err := os.ReadFile(dcrRedirectRuleSupplementalPath)
	if err != nil {
		t.Fatalf("read supplemental vectors: %v", err)
	}
	var vectors []dcrRedirectRuleVector
	if err := json.Unmarshal(payload, &vectors); err != nil {
		t.Fatalf("decode supplemental vectors: %v", err)
	}
	if len(vectors) == 0 {
		t.Fatal("supplemental table carries no vectors")
	}
	return vectors
}

// TestDCRRedirectRuleSupplementalVectors decides AppTheory's own edge rows
// through the same entry point as the contract's table, after the pinned table
// has been loaded (so the digest assertion runs first) and with the same
// application-type sentinel and default-allowlist handling.
func TestDCRRedirectRuleSupplementalVectors(t *testing.T) {
	loadDCRRedirectRuleVectors(t)

	known := map[DCRRedirectReason]bool{
		DCRRedirectReasonAllowlistedWeb:         true,
		DCRRedirectReasonNativeLoopback:         true,
		DCRRedirectReasonApplicationTypeUnknown: true,
		DCRRedirectReasonEmpty:                  true,
		DCRRedirectReasonWhitespacePresent:      true,
		DCRRedirectReasonFragmentPresent:        true,
		DCRRedirectReasonControlCharacter:       true,
		DCRRedirectReasonNonASCII:               true,
		DCRRedirectReasonMalformedEscape:        true,
		DCRRedirectReasonNotAbsolute:            true,
		DCRRedirectReasonSchemeNotAllowed:       true,
		DCRRedirectReasonUserinfoPresent:        true,
		DCRRedirectReasonAuthorityNotCanonical:  true,
		DCRRedirectReasonHostNotLoopback:        true,
		DCRRedirectReasonNotAllowlisted:         true,
	}
	if len(known) != 15 {
		t.Fatalf("the contract names fifteen reason codes, this set has %d", len(known))
	}

	for _, vector := range loadDCRRedirectRuleSupplementalVectors(t) {
		t.Run(vector.ID, func(t *testing.T) {
			if !known[DCRRedirectReason(vector.Expect.Reason)] {
				t.Fatalf("expect.reason = %q, which is not one of the contract's fifteen codes",
					vector.Expect.Reason)
			}
			if admitted := vector.Expect.Reason == string(DCRRedirectReasonNativeLoopback) ||
				vector.Expect.Reason == string(DCRRedirectReasonAllowlistedWeb); admitted != vector.Expect.Admitted {
				t.Fatalf("expect = %v/%q: an admitting reason with admitted=false or the reverse",
					vector.Expect.Admitted, vector.Expect.Reason)
			}

			var applicationType *string
			if vector.ApplicationType != dcrRedirectRuleOmittedApplicationType {
				sent := vector.ApplicationType
				applicationType = &sent
			}
			allowlist := dcrRedirectRuleDefaultAllowlist
			if vector.WebAllowlist != nil {
				allowlist = vector.WebAllowlist
			}

			verdict := JudgeDCRRedirectURI(vector.RedirectURI, applicationType, allowlist)
			if verdict.Admitted != vector.Expect.Admitted {
				t.Fatalf("admitted = %v, want %v (%s): %s",
					verdict.Admitted, vector.Expect.Admitted, vector.Expect.Reason, vector.Why)
			}
			if string(verdict.Reason) != vector.Expect.Reason {
				t.Fatalf("reason = %q, want %q: %s", verdict.Reason, vector.Expect.Reason, vector.Why)
			}
		})
	}
}

// TestDCRRedirectRuleHostileRedirectsAreRefused pins the shapes a byte grammar
// exists to refuse: each of these was admitted by at least one of the three
// drifting implementations before the contract, and none of them may be admitted
// by this one.
func TestDCRRedirectRuleHostileRedirectsAreRefused(t *testing.T) {
	allowlist := dcrRedirectRuleDefaultAllowlist
	cases := []struct {
		name            string
		applicationType *string
		redirectURI     string
		reason          DCRRedirectReason
	}{
		{"userinfo before loopback", nil, "http://127.0.0.1@evil.example/cb", DCRRedirectReasonUserinfoPresent},
		{"address-like name", nil, "http://127.0.0.1.evil.example/cb", DCRRedirectReasonHostNotLoopback},
		{"loopback as a subdomain", nil, "http://evil.example/127.0.0.1/cb", DCRRedirectReasonHostNotLoopback},
		{"octal loopback range", nil, "http://127.0.0.10/cb", DCRRedirectReasonHostNotLoopback},
		{"mapped loopback", nil, "http://[::ffff:7f00:1]/cb", DCRRedirectReasonHostNotLoopback},
		{"bytes after the bracket", nil, "http://[::1]evil.example/cb", DCRRedirectReasonAuthorityNotCanonical},
		{"authority with a backslash", nil, "http://127.0.0.1\\@evil.example/cb", DCRRedirectReasonUserinfoPresent},
		{"host escape", nil, "http://local%68ost/cb", DCRRedirectReasonAuthorityNotCanonical},
		{"https loopback for a native client", strPtr(DCRApplicationTypeNative), "https://127.0.0.1/cb", DCRRedirectReasonSchemeNotAllowed},
		{"allowlisted callback behind a pad", nil, " " + "https://claude.ai/api/mcp/auth_callback", DCRRedirectReasonWhitespacePresent},
		{"allowlisted callback with a case-folded scheme", nil, "HTTPS://claude.ai/api/mcp/auth_callback", DCRRedirectReasonNotAllowlisted},
		{"unknown application type", strPtr("native "), "http://127.0.0.1/cb", DCRRedirectReasonApplicationTypeUnknown},
		{"omitted sent as a type", strPtr("omitted"), "http://127.0.0.1/cb", DCRRedirectReasonApplicationTypeUnknown},
		{"javascript scheme", nil, "javascript:alert(1)", DCRRedirectReasonSchemeNotAllowed},
		{"protocol-relative", nil, "//evil.example/cb", DCRRedirectReasonNotAbsolute},
		{"empty host with a port", nil, "http://:8080/cb", DCRRedirectReasonNotAbsolute},
		{"userinfo with an https host", strPtr(DCRApplicationTypeWeb), "https://user@evil.example/cb", DCRRedirectReasonUserinfoPresent},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			verdict := JudgeDCRRedirectURI(testCase.redirectURI, testCase.applicationType, allowlist)
			if verdict.Admitted {
				t.Fatalf("admitted %q (%s), want refusal", testCase.redirectURI, verdict.Reason)
			}
			if verdict.Reason != testCase.reason {
				t.Fatalf("reason = %q, want %q", verdict.Reason, testCase.reason)
			}
		})
	}
}

// TestValidDCRRedirectURIKeepsTheShapeCheck pins the facade's own admission on
// the grammar: the same bytes the grammar refuses stay refused, whitespace is
// refused instead of accepted trimmed, and an https URI on any host is admitted
// exactly as the contract names this runtime's shape check.
func TestValidDCRRedirectURIKeepsTheShapeCheck(t *testing.T) {
	admitted := []string{
		"https://client.example/callback",
		"https://client.example/callback?a=%23b",
		"http://127.0.0.1:49152/cb",
		"http://[::1]/cb",
		"http://LOCALHOST/cb",
	}
	for _, candidate := range admitted {
		validated, ok := validDCRRedirectURI(candidate)
		if !ok {
			t.Errorf("refused %q, want admitted", candidate)
			continue
		}
		if validated != candidate {
			t.Errorf("validated = %q, want the value byte-identical", validated)
		}
	}

	refused := []string{
		"",
		" http://127.0.0.1/cb",
		"http://127.0.0.1/cb ",
		"http://127.0.0.1/cb\t",
		"https://client.example/callback#",
		"http://127.0.0.2/cb",
		"http://127.1/cb",
		"http://2130706433/cb",
		"http://[::01]/cb",
		"http://127.0.0.1/cb%zz",
		"http://loc%61lhost/cb",
		"http://localho\u017ft/cb",
		"http://127.0.0.1\u00a0/cb",
		"http://127.0.0.1/cb\u007f",
		"http://127.0.0.1:8080:8080/cb",
		"http://[::1]cb",
		"ftp://127.0.0.1/cb",
		"//127.0.0.1/cb",
		"http:127.0.0.1/cb",
	}
	for _, candidate := range refused {
		if _, ok := validDCRRedirectURI(candidate); ok {
			t.Errorf("admitted %q, want refused", candidate)
		}
	}
}

func strPtr(value string) *string { return &value }
