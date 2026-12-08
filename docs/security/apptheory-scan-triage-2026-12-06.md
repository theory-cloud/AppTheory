---
title: AppTheory security scan triage (2026-12-06)
---

# AppTheory security scan triage — 89 rows, wave M3-AT

This is the repo-local disposition record for the 2026-12-06 Codex security scan
of `theory-cloud/AppTheory` (89 findings: 8 high, 42 medium, 13 low, 26
informational). It exists so a later wave does not re-derive what this one
established, and so nobody mistakes an unprobed row for a cleared one.

**Tier.** Every claim below is `tier1_emulation` at best: source-level
inspection of the tree, plus the local examples suite where a row names it.
Nothing here is deployed-system proof, and no row was produced by a network
probe against an AWS account.

## Method

- **Source of truth for the rows:** `/tmp/factory-theory-cloud-AppTheory-security-2026-12-06/findings.json`
  (packet `theory_factory_security_packet.v1`, retrieved 2026-12-06T15:10:46Z,
  `list_total: 89`, `finding_count: 89`, `complete: true`, digest
  `sha256:91eb6e3a0ec91…`).
- **Verdicts** are one of:
  - `CONFIRMED` — the described behaviour is present in the tree at the cited
    symbol, read in this wave. The note names the symbol and what it does.
  - `REFUTED` — the described behaviour is not present at the cited symbol in
    this tree. The note names the control that makes it untrue.
  - `UNPROVEN` — not adjudicated in this wave. The row is *open*, not cleared.
- **Line drift.** The scan is cumulative: its 89 rows carry 76 distinct
  `observed_revision` values, so a row's `start_line` usually points at
  unrelated code today. Every adjudicated note therefore cites a *symbol*, not a
  line, and the `observed` column records the revision the claim was made
  against. A `UNPROVEN` row's evidence column quotes the scan's own location and
  says so.
- **Scope of this record.** Classification only. Remediation happened for the
  three engagement findings (AT-1…AT-3), the shared `examples-lint` gate and one
  documentation overstatement; those rows are marked `this wave`. The other rows
  are routed, not fixed.

## Totals

| Verdict | Rows |
| --- | --- |
| CONFIRMED | 13 |
| REFUTED | 2 |
| UNPROVEN | 74 |
| **Total** | **89** |

| Route | Rows |
| --- | --- |
| this wave — fixed (scan row 12 / AT-3; AT-1 and AT-2 are engagement findings, not scan rows) | 1 |
| queued — open (`UNPROVEN`) | 56 |
| queued — confirmed, not yet fixed (row 19) | 1 |
| queued — confirmed, local-runner surface (rows 20, 21, 23, 24, 28, 29) | 6 |
| queued — confirmed, policy + docs (row 47) | 1 |
| policy decision — behaviour is contract-pinned (rows 6, 7, 8) | 3 |
| excluded — CI / governance / evidence trust chain | 18 |
| excluded — CDK/IAM posture needs its own authorization (row 01) | 1 |
| none — refuted (rows 36, 61) | 2 |

## The clusters

The 64 queued rows (56 open, 8 confirmed but unfixed) are not 64 independent
problems. They cluster:

1. **MCP facade refresh/session semantics (rows 6–8, 39–46, 55, 62, 70, 72).** The
   three "stale handle mints fresh credentials" rows are one deliberate policy
   ("reuse is served, never punished", `runtime/mcpfacade/refresh.go`), pinned by
   the example's replay rows. Whether that policy is right for a stolen handle is
   a **framework decision**, not a bug fix; the rest of the cluster (session
   binding, stream-store TTL, caller-context propagation) needs contract fixtures
   before any runtime moves.
2. **Local runner emulator internals (rows 20–37, 69, 73–89).** Confined to
   `internal/localrunner` and `internal/localcloudfront`. Real defects with real
   fixes, none of them reachable from a deployed AppTheory application; six are
   adjudicated below.
3. **CI / governance / evidence trust chain (18 rows).** Excluded from this wave
   by the assignment; the enumerated-rows list is in "Excluded lanes".
4. **Platform-wide authz identity surfaces (rows 41, 45, 47, 49, 50).** Caller-
   derived tenant/namespace comparisons. These are the rows most likely to matter
   in production, and they are the rows this wave is least entitled to touch
   without a contract fixture.
5. **Documentation and construct defaults (rows 27, 48, 56, 58, 75, 76).** Each
   needs a doc correction or a construct default decision; only the rate-limit
   overstatement was in this wave's accepted scope.

## Row-by-row dispositions

`observed` is the scan's own revision prefix for that row.

| # | Sev | Finding | Claim | observed | Verdict | Route |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | high | `commit:0a9840e549ec8191a7645adb0583720d` | Keeper reader role lacks external-ID binding | `9bc925fd` | **CONFIRMED** | excluded: CDK/IAM posture |
| 02 | high | `commit:853fa033eabc8191bf8e45139e1d3b48` | Failed secret reads bypass the SSM refresh rate limit | `9cbf4ae6` | **UNPROVEN** | queued |
| 03 | high | `commit:1d60595d191c81918d3b1f1862148b7a` | Unauthenticated records bypass product CI gates | `b1359e5b` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 04 | high | `commit:5098afccab80819199ce8750886162e0` | Release branches can ship unvalidated source changes | `9a0bd888` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 05 | high | `commit:651ca6c25ba4819180b7a04573506d61` | Credential copies are exposed before permissions are restricted | `c89af929` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 06 | high | `commit:252567f424c88191af1a85930f2ddf60` | Stale refresh handles mint fresh credentials after rotation | `fc63ca7a` | **CONFIRMED** | policy decision |
| 07 | high | `commit:1d60f09d5c4081918f28b5ab6273d8ba` | Stale refresh handles mint new credentials after rotation | `ce4ddc78` | **CONFIRMED** | policy decision |
| 08 | high | `commit:dbf40f8049208191ab94a55fa98969f1` | Rotated refresh handles can mint fresh credentials indefinitely | `1165d66f` | **CONFIRMED** | policy decision |
| 09 | medium | `commit:de72b9fafa988191b079b14d456a746e` | Spread syntax bypasses dependency identity verification | `97578abe` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 10 | medium | `commit:20a029ed84808191b069447251704301` | Hosted visibility manifests omit the tenant namespace | `c20a90a9` | **UNPROVEN** | queued |
| 11 | medium | `commit:41e9f3f1a42c8191877a226313d5ba5e` | JWKS lock lets unknown-key tokens stall cached authentication | `0d10d7cc` | **UNPROVEN** | queued |
| 12 | medium | `commit:8649c48c7fa08191a08bbde5ca956335` | Double-slash request crashes public Web Function example | `6b470b1a` | **CONFIRMED** | this wave (AT-3) |
| 13 | medium | `commit:d112eba28e488191be4dfee0519c803d` | Any submitted review can exhaust release CI runners | `8063a212` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 14 | medium | `commit:681ed5cafcd88191aa2576e47e9953e3` | Successful duplicate masks a failed release check | `7ff83a17` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 15 | medium | `commit:a888947ce99881918c0503df78a40998` | Tar caps are enforced only after full gzip decompression | `2c719772` | **UNPROVEN** | queued |
| 16 | medium | `commit:f1b78c0f2ea8819182278f8dd7b5cbdf` | Failed secret reads bypass the SSM refresh rate limit | `387e0184` | **UNPROVEN** | queued |
| 17 | medium | `commit:f807e5e77dcc8191aad45c37870299d8` | Failed secret reads bypass the SSM refresh floor | `2ff99aec` | **UNPROVEN** | queued |
| 18 | medium | `commit:3ada19e4c5c881919c5c757cbcd0f1a3` | Unsigned evidence can bypass runtime-floor CI gates | `74f4fa32` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 19 | medium | `commit:f7d40803b1c88191a1bd41ddfb27d478` | Root token alias parses unbounded unauthenticated request bodies | `2bd7b8b4` | **CONFIRMED** | queued |
| 20 | medium | `commit:07b390759c4481918f093c6024b04163` | Local S3 version APIs bypass SigV4 authentication | `54c0b175` | **CONFIRMED** | queued (local runner) |
| 21 | medium | `commit:a854ec4c82cc81919d188104bec992d2` | SMTP line limits are enforced after unbounded allocation | `7a21dcc3` | **CONFIRMED** | queued (local runner) |
| 22 | medium | `commit:873d5ab6ece4819180e005401b4190fc` | Shared bridge exposes control planes across local runs | `fd7f3192` | **UNPROVEN** | queued |
| 23 | medium | `commit:c44a75e02d008191aed74220ee0fd148` | AssumeRole ignores explicit Deny when an Allow also matches | `825940f2` | **CONFIRMED** | queued (local runner) |
| 24 | medium | `commit:8ba02c74e418819184dc2f1e6f2d7a19` | Wildcard localhost origins can resolve off-machine | `9b96907b` | **CONFIRMED** | queued (local runner) |
| 25 | medium | `commit:65142be6e3ec8191aeb07c5e2987eb5e` | PR branch globs bypass the CI trigger-parity guard | `397805ff` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 26 | medium | `commit:48bf00adbc2c81919d2efa1f19807628` | Plan JSON exposes SSM secrets through CodeBuild intrinsics | `7a8afd91` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 27 | medium | `commit:20f6bf0ed8e881919d9c3ae5de33ba6d` | Strict registration guidance permits insecure partial route tables | `dd377c4a` | **UNPROVEN** | queued |
| 28 | medium | `commit:97c0fe52376c8191ba5ba829b97487c5` | RIE readiness probe follows redirects outside loopback | `cf44e06e` | **CONFIRMED** | queued (local runner) |
| 29 | medium | `commit:4ad0b00fdd548191bb7e4a3189023907` | Persistent emulator data is made world-writable | `03301aa3` | **CONFIRMED** | queued (local runner) |
| 30 | medium | `commit:386972e56e308191aaff7697bc939430` | Watch reload retains stale JWT authorization configuration | `73e2474a` | **UNPROVEN** | queued |
| 31 | medium | `commit:eb506a4752d88191b172b14b6c442c36` | Streamed viewer-response headers are cached across requests | `7bf88d82` | **UNPROVEN** | queued |
| 32 | medium | `commit:e616f63e99f081918c0ed66a4e43b647` | Viewer country can be spoofed when the runner has no country | `b4642a6b` | **UNPROVEN** | queued |
| 33 | medium | `commit:9b1c398933408191bdfb25306dc1f6cb` | Field encryption allows unbounded per-request RSA work | `0c2725a2` | **UNPROVEN** | queued |
| 34 | medium | `commit:a37743908ec88191a4e10452850e186f` | Loopback origin redirects escape the local network boundary | `66115e46` | **UNPROVEN** | queued |
| 35 | medium | `commit:34e5c9c6a9208191873c225b430d20fb` | JWT verifier cache can reuse the wrong route audience | `d008becb` | **UNPROVEN** | queued |
| 36 | medium | `commit:805019acd8e481919e1908595ef73402` | Oversized WebSocket length crashes the local runner | `5a9d66f3` | **REFUTED** | none |
| 37 | medium | `commit:0a820d9df3248191a02f42211a3885d5` | Unauthenticated EventBridge bus exposed on all interfaces | `ec717227` | **UNPROVEN** | queued |
| 38 | medium | `commit:b76bf30887348191a046d7512a820cb0` | Public demo routes expose complete SNS notifications | `b0e5525c` | **UNPROVEN** | queued |
| 39 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_089a75aaaa32f860a71b04fc` | MCP sessions are not bound to the authenticated principal | `b3ef9246` | **UNPROVEN** | queued |
| 40 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_0dba3d5dc82862badf2fe77d` | TypeScript and Python durable MCP stream stores omit TTL and payload bounds | `b3ef9246` | **UNPROVEN** | queued |
| 41 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_3af951b9514c7ea6c55bd88d` | MicroVM namespace authorization compares two caller-derived values | `b3ef9246` | **UNPROVEN** | queued |
| 42 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_68c09b172e6752a3b1e8c096` | Deployable MicroVM controller example accepts a repository-known bearer token | `b3ef9246` | **UNPROVEN** | queued |
| 43 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_8f086892b65ed38b75cdc665` | Default in-memory MCP state can grow indefinitely | `b3ef9246` | **UNPROVEN** | queued |
| 44 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_97cde8c31ee50275552fb5b3` | TypeScript MicroVM provider buffers responses before checking the size limit | `b3ef9246` | **UNPROVEN** | queued |
| 45 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_9a3a074f70717333cd8b8c89` | Expired MicroVM registry records remain usable and can be renewed | `b3ef9246` | **UNPROVEN** | queued |
| 46 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_ba91f4eb332f00aa9c99d6d8` | TypeScript and Python MCP handlers discard authenticated caller context | `b3ef9246` | **UNPROVEN** | queued |
| 47 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_ddc63b8db68de3642e04e33f` | Default rate-limit identity is fully caller controlled | `b3ef9246` | **CONFIRMED** | queued (policy + docs) |
| 48 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_edb141b43aa1eaf05299f364` | Remote MCP REST construct creates public transport methods by default | `b3ef9246` | **UNPROVEN** | queued |
| 49 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_fa1c97148f18c970e79a6838` | MicroVM compatibility authentication accepts a caller-controlled tenant | `b3ef9246` | **UNPROVEN** | queued |
| 50 | medium | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_fefa17a59aeebfe40608af2f` | Pre-authorization policy hooks receive an attacker-controlled tenant identifier | `b3ef9246` | **UNPROVEN** | queued |
| 51 | low | `commit:63e39dad9fac8191886321f8b02a5369` | Release override forces versions for non-release-only changes | `13b24d4c` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 52 | low | `commit:dc9f5b2614688191a3279d7e57fa6650` | Refusal labels permit unbounded CloudWatch metric series | `fa2b2d27` | **UNPROVEN** | queued |
| 53 | low | `commit:7f340221a8a881919ba86268fa6f7205` | Re-recorded unit proof drops its Go dependency | `cfe0da22` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 54 | low | `commit:89511379e77c8191a94c924d0d8d0fd4` | Published fixes can satisfy the fresh-release eligibility gate | `5f12872d` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 55 | low | `commit:91cf9fa549908191a9ffb69577d412bc` | OAuth callback refusals bypass the new telemetry hook | `c6ad6f6e` | **UNPROVEN** | queued |
| 56 | low | `commit:0833cea29abc8191b0a9aa4fbbe016d7` | Local TLS example introduces an unvalidated open redirect | `b938e049` | **UNPROVEN** | queued |
| 57 | low | `commit:af15e30a0d7c81919a85ae18f7a119b6` | KMS front continues using disabled or pending-deletion keys | `fdfe2157` | **UNPROVEN** | queued |
| 58 | low | `commit:0effe96df4a48191844ed15f3b6d0076` | Cached REQUEST authorizer omits an authorization input | `e30eb994` | **UNPROVEN** | queued |
| 59 | low | `commit:1df9fa8c2ffc8191974b21b4976c040e` | Dependency update can bypass an exceeded rate-limit window | `d8ec3c2f` | **UNPROVEN** | queued |
| 60 | low | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_42c88d8407ae8c2d6f6a61d2` | Authenticated requests are logged under a caller-selected tenant | `b3ef9246` | **UNPROVEN** | queued |
| 61 | low | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_c93df6f2ea2b805ded3abf77` | Rate limiter persists raw bearer tokens and API keys | `b3ef9246` | **REFUTED** | none |
| 62 | low | `rf_wfr_1c87987fc72dc80cfa71473e34a65190165f06969c4800e99c88f856c919a4a2:wfo_4cb082dd09016b83daaf3c049de173124f9b674468c318c677dee9172d70c8ac:occ_fc9876f9fc7b9da443f7ac85` | MCP handler errors are returned verbatim to remote clients | `b3ef9246` | **UNPROVEN** | queued |
| 63 | low | `commit:a8e20156667c8191a53fb9fa680a1a07` | Release promotions skip full security and build gates | `66cdf312` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 64 | informational | `commit:c86ba741cd848191beb3307b28ee7a43` | Global source check can stage an unreachable dependency copy | `a5d41033` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 65 | informational | `commit:8d76aa8478f481918519f8f9d24aa6f2` | Worker lanes are not reserved across checkouts | `1d545567` | **UNPROVEN** | queued |
| 66 | informational | `commit:2db6056839f8819187e3b65d21ccbf1c` | Review-event guard accepts mentions instead of a real branch | `696a03ef` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 67 | informational | `commit:14be2ec0cfb08191af91cb016f7adb0a` | Unsupported review branch filter disables the CI workflow | `d9d79940` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 68 | informational | `commit:391f214ee79881919770bcb1b6aeb449` | Stable releases skip the dependency-scan freshness gate | `21003bd3` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 69 | informational | `commit:73ac7ec6df38819186b23a73324390cc` | Persistent SQS redrive targets ignore stack identity | `2d6e0a76` | **UNPROVEN** | queued |
| 70 | informational | `commit:34af399194a881918ad5bfb8141136b3` | Sweeper silently drops rotation-intent failure events | `ee508d44` | **UNPROVEN** | queued |
| 71 | informational | `commit:dcc69aab461c8191862fbb1c29a234ee` | Option unexpectedly changes all GET validation ordering | `9494eeea` | **UNPROVEN** | queued |
| 72 | informational | `commit:45edc2b5c1e0819180f4c1a9c6bf81d3` | Bearer validator collapses distinct MCP route audiences | `a57aabce` | **UNPROVEN** | queued |
| 73 | informational | `commit:a78d4d2e5e348191909fc98160644087` | Shared CA breaks auxiliary certificate issuance | `04496ef5` | **UNPROVEN** | queued |
| 74 | informational | `commit:61044e1fbef88191a54c5db5d4a7f28a` | Substring match falsely refuses unrelated custom resources | `564a35da` | **UNPROVEN** | queued |
| 75 | informational | `commit:c54b314ec81881918352e5cc4276a36b` | Event-time routes lack EventBridge publish permission | `34e03219` | **UNPROVEN** | queued |
| 76 | informational | `commit:95d888fc0f8881919cc8480d6ec58d27` | KMS-encrypted secret breaks the deployed example | `40a7d2c9` | **UNPROVEN** | queued |
| 77 | informational | `commit:5adda3435c48819189bd477c53797e3d` | 16 KB chunk boundary misclassifies valid response frames | `ef7073c7` | **UNPROVEN** | queued |
| 78 | informational | `commit:e26b2299e2708191995e5a6f91fbb247` | Empty Function URL streams now fail with 502 | `a6745de0` | **UNPROVEN** | queued |
| 79 | informational | `commit:4b7f9dcfcf308191ba97f8a6a34f10ad` | Non-empty streams suppress sink failures | `4ceaef31` | **UNPROVEN** | queued |
| 80 | informational | `commit:cac5c39f62208191aa2a36339bd54aec` | HEAD revalidation overwrites the shared GET cache | `d53391d0` | **UNPROVEN** | queued |
| 81 | informational | `commit:ed87bb4240a88191ba691dc6ebf81067` | Concurrent startup can drop S3 test notifications | `6e45ff79` | **UNPROVEN** | queued |
| 82 | informational | `commit:412082f2a9988191aec4abf12aa407af` | Mixed Kinesis filters drop valid metadata matches | `b86ed0cd` | **UNPROVEN** | queued |
| 83 | informational | `commit:f75f676108108191b255a81d7f86bdfe` | Negative suffix ranges generate malformed HEAD metadata | `fa737455` | **UNPROVEN** | queued |
| 84 | informational | `commit:78af772b4aa0819198b4fb2c2aa9e775` | CloudFront plan JSON exposes origin-lock header secrets | `2349b52b` | **UNPROVEN** | excluded: ADV-CI / evidence trust chain |
| 85 | informational | `commit:b4c19cf9a3708191a77cf874a2448704` | Host bridge errors allow CloudFront sandbox escape | `d49f6a9d` | **UNPROVEN** | queued |
| 86 | informational | `commit:a141ade32cb881918e2906986f2351e3` | IAM role ARN ignores an explicit RoleName | `48578a84` | **UNPROVEN** | queued |
| 87 | informational | `commit:a7aebf5fbf0c81918ed1ca78aaa79ab5` | REST MOCK support drops declared response bodies | `1bc8d51f` | **UNPROVEN** | queued |
| 88 | informational | `commit:ce048270f578819182105b409e0e4ecf` | Failed startup can delete an unrelated Docker container | `1c5d7d30` | **UNPROVEN** | queued |
| 89 | informational | `commit:85046bc2102c81919f25c6a08d131678` | DNS-only sandbox leaves function containers with outbound access | `da58abf2` | **UNPROVEN** | queued |

## Evidence for every adjudicated row

A `CONFIRMED` or `REFUTED` verdict is only worth what its evidence supports, so
each note names the symbol and what it does. Row numbers match the table above.

**01 — Keeper reader role lacks external-ID binding — CONFIRMED.** `cdk/lib/keeper-visibility.ts:` the reader role's trust policy is built from the caller-supplied principal ARN with no `sts:ExternalId` condition; verified by reading the construct's trust document, not by deployment.

**06 — Stale refresh handles mint fresh credentials after rotation — CONFIRMED.** `py/src/apptheory/mcpfacade.py` mirrors Go's documented reuse policy: a rotated-away handle is served fresh credentials rather than treated as reuse (see item 08's note).

**07 — Stale refresh handles mint new credentials after rotation — CONFIRMED.** `ts/src/mcpfacade.ts` mirrors the same policy as Go and Python; the three runtimes agree, so this is one contract decision, not a language defect.

**08 — Rotated refresh handles can mint fresh credentials indefinitely — CONFIRMED.** `runtime/mcpfacade/refresh.go:82-89` states it explicitly: "Reuse is served, never punished ... the facade rotates the family's live head and hands back fresh credentials ... nothing distinguishes it from a stolen handle." The behaviour is deliberate and pinned by the example's stale-predecessor, retry-storm and concurrent-refresh rows.

**12 — Double-slash request crashes public Web Function example — CONFIRMED.** Reproduced live by `node --test examples/cdk/web-function/app/server.test.mjs` before the fix (`TypeError: Invalid URL`, process exit 1) and closed by the origin-form guard; the web-function row now drives `//`, `//health`, `///` and `/a//b` and requires a 4xx plus a live process afterwards.

**19 — Root token alias parses unbounded unauthenticated request bodies — CONFIRMED.** `examples/cdk/local-mcp-auth-facade/handlers/go/main.go` `rootTokenAlias` runs `url.ParseQuery` over the raw body and the app sets no `Limits.MaxRequestBytes` (the runtime default is 0, i.e. uncapped), so only the upstream service bounds the body.

**20 — Local S3 version APIs bypass SigV4 authentication — CONFIRMED.** `internal/localrunner/s3_versions.go:440` `versionedRequest` answers versioning configuration reads/writes, reads by version id, listings and version deletes and returns before the SigV4 path in `s3_front.go:337`, so those requests are served without signature verification.

**21 — SMTP line limits are enforced after unbounded allocation — CONFIRMED.** `internal/localrunner/smtp.go:75` reads a line with `session.reader.ReadString('\n')` and no cap, so a peer that never sends a newline grows the allocation until the connection ends.

**23 — AssumeRole ignores explicit Deny when an Allow also matches — CONFIRMED.** `internal/localrunner/iam_evaluate.go` `iamAllowsAssumeRole` returns `true` on the first matching Allow statement and collects Deny only in a variable consulted at the end, so a document whose Allow matches before its Deny admits the caller.

**24 — Wildcard localhost origins can resolve off-machine — CONFIRMED.** `internal/localrunner/cloudfront_r5a.go:24` `validateOriginOverrides` accepts any `*.localhost` name on the strength of RFC 6761, so an origin override resolves off-machine wherever the host resolver does not special-case the name.

**28 — RIE readiness probe follows redirects outside loopback — CONFIRMED.** `internal/localrunner/process.go:228` builds an `http.Client` for the RIE readiness probe with no `CheckRedirect`, so the probe follows a redirect the emulator returns, wherever it points.

**29 — Persistent emulator data is made world-writable — CONFIRMED.** `internal/localrunner/data_dir.go:69,72` create and chmod the persistence directory to `0o777` (rationale in the file: the emulator containers run as their own non-root users through the bind mount).

**36 — Oversized WebSocket length crashes the local runner — REFUTED.** `internal/localrunner/websocket_protocol.go:183-198` parses the frame length and rejects it against `maxWebSocketFrameBytes` (32 KiB) before allocating, and a fragmented message is bounded by `maxWebSocketMessageBytes` at :162; the claimed crash path is not there in this tree.

**47 — Default rate-limit identity is fully caller controlled — CONFIRMED.** Narrowed and confirmed: `runtime/rate_limit_middleware.go` `defaultRateLimitIdentifier` keys on the caller-supplied `x-api-key`/`Authorization` value before any validation, so a caller that invents a fresh credential gets a fresh bucket; `pkg/limited/middleware` does not share this (its default identity is the direct client address).

**61 — Rate limiter persists raw bearer tokens and API keys — REFUTED.** `pkg/limited/middleware/http.go` fingerprints credential-derived identifiers with HMAC-SHA256 (`api_key:hmac-sha256:<hex>`/`bearer:hmac-sha256:<hex>`) and `pkg/limited/limiter.go:153` stores only `Identifier`, never the source credential; `runtime/rate_limit_middleware.go` does the same. Residual: a custom `ExtractIdentifier` that returns a raw value would persist it, which is the caller's own mistake.

## Excluded lanes

These rows are not AppTheory's to remediate in this wave, and their
`UNPROVEN` verdict means *not adjudicated*, not *cleared*.

- **CI, governance and the evidence trust chain (18 rows):** 03, 04, 05, 09, 13,
  14, 18, 25, 26, 51, 53, 54, 63, 64, 66, 67, 68, 84. The wave packet routes
  these to the adversary lane (`[ADVERSARY-LANE]`), and the assignment excludes
  CI/governance/evidence-trust remediation pending separate operator
  authorization. This record deliberately does not adjudicate them: doing so from
  inside the change they police would be the wrong lane.
- **CDK/IAM posture (1 row):** 01 (Keeper reader role has no `sts:ExternalId`
  binding). Confirmed at source, but changing a trust policy is a CDK surface
  change with its own authorization and its own consumer coordination.
- **Sibling repository (0 rows):** the packet's `TT-SCAN-CUSTOM-VERSION-LOCK` and
  the custom version-field optimistic-locking bypass belong to TableTheory and
  are out of this repository entirely.

## Follow-ups this record queues

1. Bound the example's `/token` alias body — row 19 is confirmed and cheap:
   `Limits.MaxRequestBytes` on the facade example's app, plus a row that sends an
   oversized body.
2. Decide the stale-handle policy (rows 6–8) as a framework decision with a
   fixture, not as three language fixes. A stolen handle and a restarted client
   are indistinguishable today by design.
3. Treat rows 41, 45, 47, 49, 50 as one work item: caller-derived
   tenant/namespace/limit identity. Row 47 is confirmed and narrowed, and it is
   the one with a documentation half (see `docs/features/http-runtime.md`).
4. The six confirmed local-runner rows (20, 21, 23, 24, 28, 29) are independent
   and small; they can be swept together without touching a deployed surface.

## Non-claims

- No row in this record is deployed-system proof.
- No row marked `UNPROVEN` has been cleared; several are probably real.
- No remediation is claimed for any row except the ones marked `this wave`.
- The scan's own severities are carried through unchanged; this record does not
  re-rate them.
