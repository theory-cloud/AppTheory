# Vendored contract: `dcr-redirect-rule` v0.1

Source: Factory `contracts/dcr-redirect-rule/v0.1` (Linear THE-3923; the paired
contract review is CLEAR / CLEAR at the reviewed digests — rounds 0 through 6,
operator approval 2026-12-20). Vendored verbatim, with the source `README.md`,
`CHANGELOG.md`, `schema.json`, and `fixtures/vectors.json`, so AppTheory CI pins
the runtime's redirect-URI admission against the contract rather than against a
local paraphrase.

- Do not edit the vendored documents to make AppTheory pass. If the contract is
  wrong, stop and report to Factory instead of forking the semantics here.
- Re-vendor by copying the whole directory from the Factory contract again, so a
  revision cannot land half-applied.
- `validate.py` is not vendored: it resolves Factory's shared
  `contracts/_lib/mini_json_schema.py` beside the contract directory. The
  contract's README keeps the command that runs it in the Factory checkout.
- The digest a consumer pins is the table's, as the README states it:
  `fixtures/vectors.json` sha256
  `1482943e37347196d55453bff914e9a91ca1f6d777b7c122669c781645fa1683`. All three
  runtime controls assert it before judging any vector, so an edited or
  half-vendored table fails before it can pass.
- Consumers, one port per runtime:
  - Go: `runtime/mcpfacade/dcr_redirect_rule_conformance_test.go`
  - TypeScript: `ts/test/mcpfacade-dcr-redirect-rule.test.mjs`
  - Python: `py/tests/test_mcpfacade_dcr_redirect_rule.py`

Each port runs the table's 99 vectors through the runtime's implementation of
the rule (`JudgeDCRRedirectURI` / `judgeDCRRedirectURI` /
`judge_dcr_redirect_uri` — R2 the application type as sent, R3 to R10 the byte
grammar, R11 the branch) and asserts both the decision and the reason code, plus
that the table decides all fifteen reason codes and nothing else.

## What conforms, and what the contract says this runtime's own check is

The rule's engine now lives in the runtime in all three languages, and each of
the three rungs of the facade's `/register` admission calls it: the runtime's
`validDCRRedirectURI` (`_valid_dcr_redirect_uri`, `validDCRRedirectURI`) is the
contract's byte grammar — no parser, no trim, no Unicode fold — with the native
loopback branch for `http` (exactly `127.0.0.1`, `::1`, `localhost`) and the
shape-check `https` branch.

The contract's own "Unproven / planned surfaces" section names that last branch:
*the AppTheory runtime's check admits any https URI (a shape check); the web
rule here is enforced by the admission in front of it.* Under the rule, a `web`
client is admitted only as an exact member of the deployment's closed https
allowlist (R11), and that allowlist is a deployment input the facade does not
hold — the admission in front of the runtime (TheoryMCP's facade admission, or
the provider's own rule) is where it is applied. So the divergence from this
table's default-allowlist web vectors is a property of the contract's stated
scope for the runtime, not a gap in the engine: the engine decides all 99
vectors with the fixture's allowlist, and the facade's own check keeps the shape
of the bytes it always had — now over the contract's grammar, which refuses
whitespace instead of accepting a trimmed value and refuses malformed escapes
and non-ASCII look-alikes that a language parser admitted.
