# Supplemental DCR redirect rule parity vectors

`dcr-redirect-rule-edges.json` is a **supplemental parity table for AppTheory's own three
runtimes**. It is not the contract, and it never replaces the contract's table.

## What lives here, and what does not

- The contract is Factory `contracts/dcr-redirect-rule/v0.1` (ACCEPTED, THE-3923). Its 99-vector
  table is vendored **verbatim** under `contract-tests/conformance/dcr-redirect-rule-v0.1/` and is
  pinned by `fixtures/vectors.json` sha256
  `1482943e37347196d55453bff914e9a91ca1f6d777b7c122669c781645fa1683`. That directory is
  byte-identical to the vendored copy every other consumer pins; nothing here edits it.
- This directory is **outside** that vendored directory on purpose. A supplemental row is a parity
  probe of an edge the accepted table does not already pin, written and owned by AppTheory. It may
  not be vendored into the contract directory, and a disagreement on a supplemental row is **never**
  answered by editing the vendored table — if a row here shows the contract and a runtime disagree,
  that is a report to Factory and a runtime bug to fix, not a change to the contract.
- The two tables are separate files with separate loaders, so a stale or edited supplemental row
  cannot weaken the pinned table's digest check.

## Oracle: Factory's reference implementation, never this repository's runtimes

Every `expect` value in `dcr-redirect-rule-edges.json` was computed by Factory's own reference
implementation, `decide(application_type, redirect_uri, allowlist)` in
`contracts/dcr-redirect-rule/v0.1/validate.py`, read-only from the Factory checkout
(`python3 -B`, no bytecode written into the contract directory):

- The digest-pinned contract table was decided first as an oracle self-check: `decide` reproduced
  all **99/99** of its `expect` values, decision and reason, so the oracle call itself is verified
  before it is used for a row that no contract table states.
- Each supplemental row's `web_allowlist` (when it carries one) is passed to `decide` in place of
  `DEFAULT_ALLOWLIST`; a row without one is decided against the same default allowlist the three
  test loaders use — the two first-party callbacks
  `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`, which is
  Factory's `DEFAULT_ALLOWLIST` byte for byte.
- No expectation here was copied from Go, TypeScript, or Python output.

## Shape

A top-level JSON list of objects, the same shape the three loaders already read from the pinned
table, so the same `judge*` entry points (`JudgeDCRRedirectURI` / `judgeDCRRedirectURI` /
`judge_dcr_redirect_uri`) are used for both:

| Field | Meaning |
| --- | --- |
| `id` | `SUPP-NN`, unique within this file |
| `application_type` | `web`, `native`, or the contract's `omitted` sentinel for an absent member (mapped to `nil` / `null` / `None` by each loader) |
| `redirect_uri` | the value the rule judges, exactly as the client would send it |
| `web_allowlist` | optional; the deployment's closed https allowlist for this row. Omitted means the default allowlist |
| `expect` | `{"admitted": <bool>, "reason": <one of the contract's fifteen reason codes>}` |
| `why` | a short observation of the row's inputs, not a rule statement |

## What the rows cover

The five edge classes the PR #1457 Sanity round recorded as unpinned (THE-4113):

1. **Astral-plane non-ASCII** — `SUPP-01`, `SUPP-02`: code points above U+007E in a path, one of
   them named by the row's own allowlist; `non_ascii` decides before any comparison.
2. **A lone `\` in the authority without `@`** — `SUPP-03`, and `SUPP-04` for the precedence
   variant: `authority_not_canonical` when only the backslash is present, `userinfo_present` when
   an `@` is there too.
3. **An IPvFuture-style bracketed host** — `SUPP-05`, `SUPP-06`: brackets that do not carry an IP
   literal's text (`[v7.abc]`, `[v1.fe]`) are `authority_not_canonical`.
4. **`http:///cb`** — `SUPP-07`, `SUPP-08`: an empty host, `not_absolute`, for a stated type and for
   the omitted member alike.
5. **Well-formed percent-escapes in the path** — `SUPP-09` to `SUPP-12`: `%20`, `%09`, `%1F` are
   the three literal characters `%`, hex, hex, so R4 and R6 never see a space or a control; nothing
   decodes them, so a loopback path admits them, an allowlist member that carries one is
   admitted only as the exact bytes it names, and the escaped form of a first-party callback is
   not that callback.

## Run

Each runtime's existing conformance test runs both tables:

- Go: `runtime/mcpfacade/dcr_redirect_rule_conformance_test.go`
- TypeScript: `ts/test/mcpfacade-dcr-redirect-rule.test.mjs`
- Python: `py/tests/test_mcpfacade_dcr_redirect_rule.py`
