# What each row's stack reserves

The examples harness runs a row only in a lane the container engine admitted for the
row's reserve (contract `local-harness-lane` v0.2, the reserves rule and L4). The
figures live in `scripts/local/examples-local.json` under `profile.reserves.bytes`,
one per resource key a row can hold plus the profile stack's own, and this file
records the conditions they were measured under.

A key with no figure fails the run closed before anything starts, and an explicit
zero is refused: a stack that reserves nothing is a stack nobody measured.

## The measurement this file records

| | |
| --- | --- |
| Command | `python3 scripts/local/run_examples_local.py --measure-reserves` |
| Figure set | `~/.cache/apptheory-examples-local/reserves/measured-20261214T034848.802+0000.json` |
| Date | 2026-12-14, 03:48–04:16 UTC |
| Engine | `f3964378-2625-435c-a8e6-ee36a3c33266` (arm64 Docker daemon, `colima` context) |
| Engine memory limit | 12,514,787,328 bytes (11.66 GiB) |
| Engine processors | 6 (`NCPU`) |
| Host | 18 processors, 51,539,607,552 bytes (48 GiB) |
| Admission fraction | 0.75, `floor(0.75 × 12,514,787,328)` = 9,386,090,496 bytes |
| Rows | all 112, one at a time, in manifest order, every row PASS |
| Other lanes | none: the engine held no other harness lane while the run measured |

The run is the harness's own measuring mode: it takes the checkout's lane and profile
container as any run does, runs **one row at a time**, and samples the engine once a
second with `docker stats --no-stream`. A row's own containers are the ones whose name
carries that row's lane prefix (`ex-<checkout>-<pid>-<row index>-…`), so a container a
lane that is not this run's started is never counted — including a lane **this row**
started, which is why `lanes:host-names`, whose containers all carry nested lanes'
prefixes, reads 0.0 MiB here and is the one key whose figure is arithmetic (below). The profile stack — DynamoDB
Local, moto, s3proxy, ElasticMQ — is live for the whole run, so it is sampled
separately over the whole run against its own project's name prefix rather than at the
end.

## From a peak to a declared figure

```
reserve = max(3 × peak, 256 MiB)   rounded up to whole 64 MiB
```

Three times the peak is the headroom: a row's stack spikes above its steady state
(installs, image extraction, the first synthesized request), and admission has to hold
the spike, not the average. The 64 MiB granule keeps the manifest readable. The 256 MiB
floor exists because a zero is not a declaration: a row that starts even one container
has paid for a container, and a row that starts nothing on the engine still holds a
resource key that must be admitted.

A row that holds two keys (the co-residence rows hold `ports:second-block` beside their
app family) is admitted on the **largest** of its declarations. A port key declares no
memory: the port bound in the pool covers it.

One key is not three times a peak: a row that starts lanes of its own declares, beside its
own lane's figure, one arbiter default for each lane it holds at once, because a nested
lane's containers are not the row's by name and no reading of this harness's sampler can
see them. `lanes:host-names` is that key and the section below is its arithmetic.

## The figures

Peaks are the largest value any row holding that key reached; a key whose rows start
nothing on the engine is listed with that reading, not as an absence.

| Resource key | Peak | Reserve | Rows | Note |
| --- | ---: | ---: | ---: | --- |
| `profile` | 203.5 MiB | 640 MiB | — | DynamoDB Local, moto, s3proxy, ElasticMQ, live for the whole run |
| `app:sqs-queue` | 614.3 MiB | 1856 MiB | 8 | heaviest family: ElasticMQ plus the functions and the SNS capture |
| `app:local-resources` | 571.0 MiB | 1728 MiB | 7 | moto-backed custom resources and SES capture |
| `app:multilang` | 559.2 MiB | 1728 MiB | 7 | three runtime images at once |
| `app:import-pipeline` | 541.0 MiB | 1664 MiB | 3 | CodeBuild import plus the worker |
| `app:ssr-site` | 339.3 MiB | 1024 MiB | 3 | SSR front plus assets |
| `app:lambda-role` | 325.5 MiB | 1024 MiB | 6 | SSM, Secrets Manager and the local issuer |
| `app:kinesis-cloudwatch-logs` | 279.2 MiB | 896 MiB | 3 | Kinesis front and the logs container |
| `app:lesser-parity` | 258.8 MiB | 832 MiB | 5 | REST, GraphQL and the worker |
| `app:microvm-controller` | 220.5 MiB | 704 MiB | 2 | MicroVM front |
| `app:local-tls` | 167.7 MiB | 512 MiB | 13 | TLS front, the auxiliary CA and the browser row |
| `app:hello-world` | 161.2 MiB | 512 MiB | 5 | |
| `app:local-iam` | 122.5 MiB | 384 MiB | 12 | |
| `app:edge-gateway` | 109.4 MiB | 384 MiB | 1 | |
| `app:restv1-router` | 53.1 MiB | 256 MiB | 7 | floor |
| `app:local-mcp-auth-facade` | 23.0 MiB | 256 MiB | 8 | floor |
| `mcp:resumable-sse` | 18.1 MiB | 256 MiB | 1 | floor |
| `app:media-cdn`, `app:path-routed-frontend`, `app:s3-vectors-semantic-search`, `app:ssr-only-provided-assets-site` | 0.0 MiB | 256 MiB | 1 each | floor: the row serves over the runner's own front on the host; the one container it starts (the bucket origin) lives for part of the row, under the engine's 1 s sample |
| `app:lambda-packaging` | 0.0 MiB | 256 MiB | 1 | floor: image builds and inspect, no long-lived container |
| `mcp:tools-only-go`, `mcp:tools-only-py`, `mcp:tools-only-ts`, `mcp:tools-resources-prompts`, `microvm:workloads`, `runtime:conformance`, `synth:all`, `table:rate-limits`, `testkit:py`, `testkit:ts`, `web-function:local`, `web-function:python`, `web-function:python-wsgi` | 0.0 MiB | 256 MiB | — | floor: the row runs on the host (`npm ci`, TypeScript, CDK synth, Go tests, a Go/Python/Node server process) and starts nothing on the engine; `synth:all` was sampled for 80 s of its row and reported nothing |

The nested-lane row needs a section of its own, because its figure is arithmetic and not
a peak:

| Resource key | Peak | Reserve | Rows | Note |
| --- | ---: | ---: | ---: | --- |
| `lanes:host-names` | 0.0 MiB by this sampler | 1280 MiB | 1 | the row's own lane at the 256 MiB floor, plus two nested lanes at the arbiter's 512 MiB default each |

`lanes:host-names` starts real runs on the engine, in lanes of its own: part A creates
`lane-alpha` and `lane-beta` and runs one application in each before either is taken
down, and part B creates `lane-gamma` and runs two roles in it. Those runs' containers
carry the **nested** lanes' name prefixes (`lane-alpha-run-a-…`), not the row's own
(`ex-<checkout>-<pid>-<row index>-…`), so the sampler above — which charges a container
to a row by the row's own prefix — cannot see them and reads 0.0 MiB however often it is
run. The row's admission is therefore not a measured peak but a stated figure:

```
reserve = own lane + nested lanes
        = 256 MiB (the floor; the row's own lane is admitted for the rest of the
                   declaration below)
        + 2 × 512 MiB (each nested lane, admitted at the arbiter's default because the
                       scenario starts them without a reserve:
                       `defaultLaneReserveBytes` in `internal/localrunner/arbiter.go`)
        = 1280 MiB
```

The two figures are the same figure. The pool charges the row its declaration, 1280 MiB;
the row's own lane is admitted at that declaration less the nested admissions (256 MiB),
and the two nested lanes at 512 MiB each, so what the engine holds for the row and what
the pool counts for it agree. `row_lane_reserve` in `run_examples_local.py` does that
subtraction and refuses a declaration that does not cover both, so this key cannot drift
back to counting one admission while the engine holds three.

`--measure-reserves` states the same arithmetic for this key: its table entry reads the
row's own lane's peak and adds the nested admissions, with a note saying which of the two
the reading is. That is the one key whose reserve is not three times a peak, and the note
is why.

`synth:all` is the row the harness samples the most and sees the least: it installs and
synthesizes each example on its own copy of the tree with the host's toolchain, so its
80 samples read the engine while it holds no container at all.

## Re-measuring

From a quiet engine — no other harness lane live, no row of your own in flight:

```bash
python3 scripts/local/run_examples_local.py --measure-reserves
```

It runs every row once, serially, prints a table of peaks and reserves per key and a
paste-ready `reserves.bytes` fragment, and writes the reading to
`~/.cache/apptheory-examples-local/reserves/measured-<timestamp>.json`. It removes
nothing and replaces no figure: the figures belong to the manifest, which a reviewer
changes on purpose.

Record beside a new reading: the engine identifier, its memory limit, its processor
count, the date, the rows it covered, whether any other lane was live, and any key the
reading could not catch - with the reason, so a floor is never mistaken for a peak.

## What the pool does with the figures

`python3 scripts/local/run_examples_local.py` prints every bound it computed and sizes
the pool as the smallest of them: the engine's memory at the `0.75` fraction against
the engine's usage, the live reservations of lanes that are not this run's and the
reserves of the rows pending; the engine's processor count; the host's available
memory against a 15% pressure headroom; and the free lane blocks inside the profile's
port range. `--workers N` is an upper bound on rows in flight and never a way past
admission. The bound arithmetic is in `docs/examples/local-harness.md`.
