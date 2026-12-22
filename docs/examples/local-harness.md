---
title: Local examples harness
---

# Local examples harness

`make examples-local` runs every classified AppTheory example against local
backends and asserts each one's real outcome. Nothing reaches AWS: the harness
sets its own endpoint overrides and static dummy credentials, and its preflight
refuses to start when a DynamoDB client would resolve anywhere else.

```bash
make examples-local        # run everything that is classified
make examples-local-down   # stop this checkout's profile container
```

The convention follows TableTheory's merged local harness (TableTheory
`origin/staging` at `8dcf8904`, 2026-11-01): the same DynamoDB Local image pin,
the same endpoint and credential semantics, the same classification manifest,
the same "a skip is a failure" rule, and the same preflight proof of SDK
resolution.

## What the harness owns

| Piece | Where it lives |
| --- | --- |
| DynamoDB Local profile | `scripts/local/docker-compose.yml` — `amazon/dynamodb-local@sha256:…` (3.1.0), loopback, in-memory |
| Classification manifest | `scripts/local/examples-local.json` |
| Harness | `scripts/local/run_examples_local.py` |
| Endpoint-resolution preflight | `scripts/local/cmd/examples-local-preflight` |
| Rate-limit table provisioning | `scripts/local/cmd/rate-limit-table` |
| Built-asset runtime proof | `scripts/local/verify-lambda-assets.py` |
| Lambda runtime image pins | `scripts/local/examples-local.json` (`lambda.images`) |
| Runner emulator pins | `scripts/local/examples-local.json` (`containers.moto`, `containers.s3proxy`, `containers.sqs` and their endpoints; `mail` pins the Mailpit sink, its SMTP and HTTP ports, version, licence and recorded size) |
| Local runner | `cmd/apptheory-local` with `internal/localrunner`; `session` provides the JSON command channel |
| Self-tests | `scripts/local/test_examples_local.py` |
| Runtime API conformance | `scripts/local/runtime_api_conformance.py` (row `runtime-api-conformance`, L2) |
| Container daemon selection | `scripts/local/docker_daemon.py`, which asks `apptheory-local docker-profile`; there is no second implementation of the model |
| CI job | `.github/workflows/examples-local.yml` |

## Requirements

- Docker (on macOS, colima) with the daemon running, for DynamoDB Local, the
  runner's emulator containers and the official Lambda runtime images.
- Node.js 24+ and npm, for the TypeScript examples and each example's CDK CLI.
- An AWS CLI on `PATH` that starts. `upload-assets.sh` runs the real host CLI;
  the harness does not install a fallback, and a missing or unusable CLI fails
  that row with a named requirement error.
- Python 3.14 to run the harness and the repo's Go toolchain for the runner
  rows. Install the harness's Python dependencies once:

  ```bash
  python3 -m pip install -r scripts/local/requirements-examples.txt
  ```

  The field-level encryption row decrypts with the AWS Encryption SDK from that
  file; without it the row fails with a named requirement error. The local-TLS
  rows also need Playwright's Chromium for the browser row:

  ```bash
  python3 -m playwright install chromium
  ```

  Without it the browser row fails with a named requirement error; the other
  local-TLS rows run without a browser.

## Classes

- **L1** — runs fully locally; no cloud dependency.
- **L2** — runs locally with an emulator and a named fidelity limit.
- **L3** — exercised as fully as possible locally, plus a named cloud gap from
  the docs/125 true-limit list.
- **I** — infrastructure-only: the CDK app is synthesized and hash-checked, and
  has no runtime process.

A handler that a CDK definition would connect to a cloud event source is L3
when the harness invokes it with a generated event, because that event source is
the named gap. A handler-only row has no deployment surface to emulate — the
handler is its entire surface — so it is L1 unless a different named gap
applies. `examples/mcp/resumable-sse` is handler-only and L2: it runs fully
locally, and its named fidelity limit is that the local invoke transport
forwards each chunk at the handler's pace instead of Lambda's streaming cap, not
that it lacks an event source. The manifest has no pending row; the validator
still fails closed on a row that declares no class.

Every classified example is verified by a real process, real HTTP behavior or a
real synthesized template. There are no fake apps, fake repositories or mocked
success; unit-test fakes never count as example verification.

## Endpoint and credential semantics

The harness sets this environment for every child process and removes anything
that could redirect it: every inherited `AWS_*` variable (a profile, a session
token, an inherited endpoint), the old endpoint names, and the proxy variables
`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` in both cases.

```bash
AWS_REGION=us-east-1
AWS_DEFAULT_REGION=us-east-1
AWS_ACCESS_KEY_ID=dummy
AWS_SECRET_ACCESS_KEY=dummy
AWS_EC2_METADATA_DISABLED=true
AWS_CONFIG_FILE=/dev/null
AWS_SHARED_CREDENTIALS_FILE=/dev/null
AWS_ENDPOINT_URL=http://127.0.0.1:<leased port>
AWS_ENDPOINT_URL_DYNAMODB=http://127.0.0.1:<leased port>
DYNAMODB_ENDPOINT=http://127.0.0.1:<leased port>
DDB_ENDPOINT=http://127.0.0.1:<leased port>
```

`AWS_ENDPOINT_URL_DYNAMODB` is the AWS-standard override the Go SDK resolves;
`DYNAMODB_ENDPOINT` and `DDB_ENDPOINT` are the conventions the examples read;
`AWS_ENDPOINT_URL` keeps every other SDK client on the same local profile. The
harness also pins `APPTHEORY_RATE_LIMIT_TABLE_NAME` for the rate-limited
example.

## Concurrency isolation

Two sessions, reviewers or checkout copies on one host must never share or
recreate each other's DynamoDB. The harness therefore derives, per checkout:

- a **checkout identifier** from the absolute checkout path (SHA-256, 8 hex
  characters);
- a **compose project** `apptheory-examples-local-<id>`, one per checkout: the
  profile container is the thing the lease alone serves;
- a **lane** for the profile container, `<id>-p<lease>`, which holds a whole
  block of ports from the dedicated `8130–8479` range and is admitted for what
  the profile stack declares it reserves;
- an exclusive `flock` under `~/.cache/apptheory-examples-local/`, so the same
  checkout cannot run twice at once.

The port and compose project are overridable only through the harness
(`--slot`, `--port`, `--external`), never through operator environment
variables. `--external` tells the harness that CI supplies DynamoDB Local as a
service container: it waits for the leased port instead of starting a compose
container that would fight for it.

## Worker concurrency

A row starts only in a lane the runner admitted for that row's reserve. The run
asks the engine what it can carry, prints every bound it computed with the reason
it applied, and sizes the pool as the smallest of them:

```bash
make examples-local                       # the pool the bounds allow
make examples-local EXAMPLES_WORKERS=4    # four rows in flight at most
make examples-local EXAMPLES_WORKERS=1    # serial reference
python3 scripts/local/run_examples_local.py --workers 2
```

`EXAMPLES_WORKERS` is harness-only. It is not an operator environment variable
for deploys, no example reads it, and the Makefile only forwards it to this
harness as `--workers`. `--workers N` is an **upper bound**: it never lets a row
past admission, and the pool is what the four bounds allow when it is absent. The
harness refuses anything that is not a whole number of at least 1 before it takes
a lease or creates a lane. `--workers 1` stays serial.

The header prints the pool and one line per bound, with the binding bound
marked:

```
  pool:       6 row(s) in flight, within 5 bound(s)
    * memory      4 rows  floor(0.75 x 12514787328) = 9386090496 bytes; usage when the run started ...
      processors  6 rows  the engine reports 6 processors (NCPU); the rows' containers run on the
                           engine, not on the host, so the engine's count is the one that bounds the pool
      host       37 rows  the host reports ... bytes available (vm_stat free + inactive + speculative
                           pages) against ... total; 15% of it (...) is kept as pressure headroom ...
      ports      30 rows  the profile's range 8130-8479 holds 35 slots of 10 ports, and a block is as
                           wide as the row that asks for it (1 slot(s), 2 slot(s), 5 slot(s) pending);
                           30 slots are free now (1 span(s) this run already holds, 0 held by another
                           lane, and any slot with a listener on it is not counted); the smallest
                           needs first, 30 row(s) fit, and the widest need is 5 slot(s) (50 ports)
      workers     4 rows  --workers 4 is an upper bound on rows in flight, whatever the other bounds allow
  binding:    memory
```

- **memory** — the contract's arithmetic (`local-harness-lane` v0.2, L4): the
  engine's memory limit, its usage when the run started, the live reservations of
  lanes that are not this run's, this run's own profile stack, and the reserves of
  the rows pending. The runner counts every live reservation including the run's
  own profile lane, so the rows' share is what the fraction leaves after it. The
  fraction is `0.75` and it is not configurable; no flag, environment variable or
  argument lets a row past it.
- **processors** — the **engine's** processor count as the daemon reports it
  (`NCPU`), not the host's: the rows' containers run on the engine.
- **host** — the builds run on the host (`npm ci`, TypeScript, the CDK synth,
  `go build`), so the host's own memory is read too. The reading is `vm_stat`'s
  free, inactive and speculative pages on macOS and `MemAvailable` on Linux; 15%
  of the host's total is kept as pressure headroom, one row is charged 512 MiB,
  and no new row starts while the reading is under the headroom. Rows already in
  flight finish, and the seconds the reading held a dispatch back are recorded
  against the host bound.
- **ports** — a row's ports are its lane's block, and **a block is as wide as the
  row needs**. The profile is `8130–8479`: 350 ports, counted in `35` slots of
  `ports.stride` = `10` ports, every block starting on a slot boundary. The width
  each row shape asks for:

  | Row shape | Its lane's block | Why |
  | --- | --- | --- |
  | an ordinary row | **1 slot** (`10` ports) | it binds its listeners from `port_base` upward, and one slot is that budget |
  | a `ports:second-block` row | **5 slots** (`SECOND_BLOCK_OFFSET + stride` = `50` ports) | its second co-resident run starts at `port_base + 40`, and its own claim has to cover that range |
  | a row that starts lanes of its own (`lane-host-names`) | **1 slot for itself, and a second slot held for the lanes it starts** | a nested lane cannot be allocated inside the row's own claim |

  `ports.laneBlock` (`50`) is the **widest** block the harness hands out: the
  profile container's own lane takes it, and a row whose shape would ask for more
  is refused before anything starts, so no shape can outgrow the manifest.

  The bound is the **largest number of pending rows that fit, the smallest needs
  first**, placed by the same allocator the dispatch then uses — so the number the
  run prints is a number the run can start, and a row it cannot place is a wait,
  not a failure. A slot is free when no span this run holds covers it (the profile
  container's, the blocks of the rows in flight, a nested row's second slot), no
  span another lane holds covers it, and nothing holds any of its ports. A port is
  free only when a connection to it is **refused**: a listener that answers, and a
  forwarder with nothing behind it, both hold the port the runner would refuse to
  bind. The reading of *another lane* is the runner's own (`apptheory-local lane
  ports`):
  a claim whose lane is live or cannot be tested holds its span, and a dead lane's
  claim is ignored — the same rule admission applies to a dead owner's reservation
  (L5) — so a lane that died without taking its namespaces down neither shrinks
  the pool nor makes a row wait. A listener still answers, so a leftover container
  still takes its slot out.

  A `ports:second-block` row's second run is inside its own block by construction,
  so no row is pinned to a particular lane and no two lanes can be handed
  overlapping ports. The range is loopback, unprivileged and outside the operating
  system's ephemeral range; widening it is what removed the pin, and it is why
  `MAX_EXAMPLES_WORKERS` and the slot claims are gone.

  If any bound leaves no row at all, the run stops before anything starts, prints
  every bound and the reason it applied, and exits non-zero.

Every row gets its own **lane**, created for it and taken down with it:

```
apptheory-local lane up     --lane-id <id> --role app --port-base <the block's first port> \
                            --port-block <what the row binds: 10, or 50 for a ports:second-block row> --json
apptheory-local lane admit  --lane-id <id> --reserve-bytes <reserve> --wait 20s --json
  ... the row runs, every sub-invocation it makes passing --lane <id> ...
apptheory-local lane down   --lane-id <id>
```

So a reservation never covers more than what is running in it, an idle lane holds
no reservation at all, and a row that leaves a container behind is cleaned by the
lane it started it in. The id starts with this run's marker, so the census that
closes the run finds anything a row left behind.

**A refusal is a wait, not a failure.** When the runner refuses a lane after its
bounded wait (20 s), or the allocator finds no free block, the row goes back to
the pending set and is offered again after a 2 s backoff; the run continues, and
the wait is recorded in the schedule document. After 60 refusals a row is
recorded as a failure that names the numbers, so a permanent shortage is a
verdict rather than a hang. A row whose reserve alone exceeds what the fraction
leaves can never be admitted, so the run stops before anything starts and prints
the numbers instead.

### What the harness labels, and the proof it left nothing behind

Everything the harness itself creates with a plain `docker` or Compose command —
the profile container, its network, and the lambda-asset proof's containers —
carries the harness's own label and the owner marker the rows already carry:

| Label | Value |
| --- | --- |
| `theorycloud.harness` | `apptheory-examples-local` |
| `theorycloud.owner-pid` | the pid of the process that created it |
| `theorycloud.owner-started-at` | the instant that process started (`ps -o lstart=`) |
| `theorycloud.marker` | this run's marker, `ex-<checkout>-<pid>` |

Ownership is the pid **and** that instant, exactly as a lane's owner is: a pid that
answers with another start instant is a reused pid and its owner is gone, and a pid
whose start instant cannot be read is unknown, so it holds. `scripts/local/docker-compose.yml`
carries the four labels on the service and on the profile's network, and the harness
passes their values to Compose.

After the rows and the lane census the run proves its own: **no container, network
or volume carrying this harness's label has a dead owner** — a leftover is named
with its class, id, name, owner pid and marker, and the run fails. The proof reads
and removes nothing. A live owner's objects belong to a session using them and are
left alone, and an object without the label is never listed at all, because the
listing is by label. `run_examples_local.py --down` removes exactly the objects
carrying this checkout's own marker whose owner is gone and reports every object it
keeps, with the reason.

### What each row's stack reserves

Each harness declares what its stack reserves, in bytes, beside the rows in
`scripts/local/examples-local.json` (`reserves.bytes`): one figure per resource
key a row can hold, plus the profile stack's own. The figure is the family's
measured peak with three times the headroom, in whole 64 MiB granules, never
below 256 MiB, and the conditions it was measured under are in
`scripts/local/reserves.md`. A row that holds two keys is admitted on the largest
of them. A key with no declared reserve fails closed before anything starts, and
an explicit zero is refused: a stack that reserves nothing is a stack nobody
measured.

One key's figure is not three times a peak. `lanes:host-names` starts lanes of its
own, and the containers those lanes start carry the nested lanes' name prefixes,
not the row's: the pool charges the row its declaration and the row's own lane is
admitted at that declaration less one arbiter default for each nested lane it holds
at once, so the figure the engine holds for the row and the figure the pool counts
for it are the same figure. `scripts/local/reserves.md` states the arithmetic.

To re-measure, from a quiet engine:

```bash
python3 scripts/local/run_examples_local.py --measure-reserves
```

It runs the rows one at a time, reads the peak each row's own containers reached
on the engine (identified by the row's lane marker, so a lane another harness is
running at the same time is not counted — and neither is a lane the row itself
started, which is why the nested-lane key's entry adds the nested admissions to a
0.0 MiB reading and says so in a note), and prints the block the manifest
carries: per resource key its peak, its sample count and the reserve it suggests,
then the same figures as a paste-ready `reserves.bytes` fragment. It writes the
measurement to `~/.cache/apptheory-examples-local/reserves/measured-<timestamp>.json`
so a reviewer can see what the figures came from. The run it needs is a serial
one on a machine holding no other lane; record the engine identifier, its memory
limit, its processor count and the date beside the figures.

### Dispatch order

Among the rows a lane may take, the one whose chain has the most **unfinished
typical seconds** goes first, ties broken by manifest index. A chain is every
pending row that shares a resource key with this one, this row included: rows
that share an example serialize, so the lane that starts the longest chain keeps
the whole run short. The figures are `typicalSeconds` in the manifest, carried
from one recorded measurement and used for order only — never to decide whether
a row runs, and never learned from a previous run, so two runs of one head
dispatch in the same order. No row can be starved: the chain figure changes only
as rows finish, every row's figure is positive, and a row that is the last of its
chain is still the head of that chain, so each pending row is reached in turn
until the set is empty. Rows still report in manifest order with stable ids.

A run binds its listeners from its lane's port block upward, so two rows never
bind the same listener, and the outer Docker-validation and checkout locks stay
where they were — outside this harness, held once per run, never per worker.

To retry one failed row without running the full harness, pass `--only` with its
runner name:

```bash
python3 scripts/local/run_examples_local.py --only examples/cdk/local-iam/scripts/port-pinning.sh --workers 1
```

The filter selects the row set; it is kept separate from the integer upper bound,
so the selected row is still reported and dispatched exactly once.

Rows are allowed to overlap only when they hold no common resource:

| Resource key | Held by |
| --- | --- |
| `app:<example>` | every row that drives that CDK example: its DynamoDB tables, queues, buckets, `node_modules` and CDK staging tree |
| `synth:all` | `cdk-synth-all`, which works on its own copy of the tree: one install per example, and it synthesizes there |
| `host:sns-18120` | `sqs-sns-targets`, which binds the fixed SNS capture port |
| `ports:second-block` | the four co-residence rows that start a second run at `port_base + 40`: such a row asks for a 50-port block, so its second run is inside the block its own lane claimed |
| `mcp:*`, `testkit:*`, `microvm:workloads`, `table:rate-limits`, `runtime:conformance` | the standalone rows that use that surface |

`cdk-synth-all` installs and synthesizes each example on a copy of the tree it
creates under the harness state directory and removes when the row ends, so it
touches no tree of the checkout and holds only its own `synth:all` key: a lane may
run it while another lane runs an app row, and no app row ever finds a dependency
tree removed underneath it. A row without a declared resource set fails closed
before the run starts, so a new example cannot become concurrent by accident. The
header reports the pool and every bound, and every row line ends with its own
elapsed seconds and the lane it ran in, so a developer can see which rows overlap
and where the time goes. The summary, `counts:` line, schedule document and exit
code are the same as a serial run.

### The schedule document

Every run writes one schedule document to
`~/.cache/apptheory-examples-local/schedule/` — under the harness's state
directory, never committed — and prints a summary of it before its `RESULT` line.
It is the record of where the run's seconds went, and the only place the run says
why it was not faster:

- the **pool**, its size, the bound that set it, and every bound the run computed
  with the reason it applied (`memory`, `processors`, `host`, `ports`, and
  `workers` when the caller passed `--workers`), each with the numbers it used;
- the **peak number of rows in flight**, and the seconds each bound held a row
  back: the lane waits admission refused, the dispatch waits under a bound, and
  the waits for a resource key, for the primary worker and for a free worker are
  each recorded against the row that waited;
- **busy and idle seconds per lane**, measured over one interval — the start of
  dispatch to the last teardown — so a lane busy for ten of 150 seconds reports
  140 idle and an unused lane reports the whole interval. Preflight, the parity
  suite and reporting are recorded beside the interval and are not folded into it;
- the **five longest rows** and the **five longest serialized chains**, which are
  what a reader starts from when deciding whether a row or a chain is the critical
  path;
- every row's own record: its index, label, runner, resource keys, the lane it ran
  in, its start, end, duration and status, and its setup, execution and cleanup
  seconds, so the document replays the run.

Resource totals overlap across workers and are never summed. A document that
cannot be written is reported and drops the summary; it never turns a passing run
into a failing one, and it cannot hide a failing one either, because the verdict
is the rows' and the exit code is unchanged.

### The two-lane scenario

`scripts/local/lane_host_names.py` is the scenario that proves a run is served at
its lane's own host names and that a role address can be withdrawn. It is also a
row of the harness (`lane-host-names`), so every harness run proves it; run it
alone when you are changing lane host-name handling, the certificate a lane
issues, or withdrawal:

```bash
python3 scripts/local/lane_host_names.py             # both parts
python3 scripts/local/lane_host_names.py --part a     # two lanes at once
python3 scripts/local/lane_host_names.py --part b     # a joined peer and its withdrawal
python3 scripts/local/lane_host_names.py --self-test  # the scenario's own unit tests
python3 scripts/local/lane_host_names.py --runner <path to apptheory-local>
```

Part A allocates two lanes inside the port span the caller hands in, admits both,
and runs the same small entrypoint in each with `--tls --tls-host
<role>.<lane>.localhost`. For each lane an HTTPS client that trusts only that
lane's CA gets the answer at the lane's own name, resolved by the operating
system; each lane's CA does not verify the other lane's leaf, and the same address
answers under its own CA immediately before and after, so a refused connection or
a timeout is a failure of the scenario and not evidence. The two lanes' ports,
host names and state directories are disjoint, and taking one lane down leaves the
other serving.

Part B joins a second role to one lane, publishes its address with a commit and
tree, and runs a peer that joins the lane and maps that lane host name into its
function containers. Three things are required, and the part's proved list names
them as what they are: the joined run's log carries the mapping; the joined run's
containers were **created** with the peer's lane host name in their own
configuration (`docker inspect`, `HostConfig.ExtraHosts`), which is what a process
inside one resolves; and the peer answers at its lane host name over the lane's CA.
The request itself is made from this host — a request made from inside a function
container is not made and not claimed. The peer is then stopped by what started it,
its address is withdrawn from a separate process, and the first role's address is
still published.

Two ownership rules bind it. The lanes registry is the daemon's unless the caller
names `--lane-root`, so every admission counts every other live reservation on the
engine; lane identifiers carry a per-run token so they are unique in a root other
runs also use. And it removes exactly one directory — its own — on success and on
every failure, through `scripts/local/cleanup_safety.py`; the lanes it allocates
are taken down by their own `lane down`, which is what releases a lane's
reservation, its port-block claim and its directory.

## Discovery and the manifest

Entrypoints are discovered from the tree, not from a hand-maintained list:

- `examples/**/*.go` that declares `func main` is a Go entrypoint;
- a Go file with `//go:build ignore` is a reference document, not an entrypoint
  (`examples/migration/rate-limited-http/before`);
- `examples/**/*.sh` is a shell runner;
- files under `examples/` with a runtime suffix (`.ts`, `.mts`, `.cts`, `.js`,
  `.mjs`, `.cjs`, `.py`) are runtime entrypoints;
- any other executable file under that tree is a runner.

These are not entrypoints, and discovery skips them by documented convention:

| Rule | Covers |
| --- | --- |
| `node_modules`, `cdk.out`, `dist`, `vendor`, `__pycache__`, `.venv`, `.cdk-asset-stage` | dependency trees, build output and the CDK staging trees the examples generate |
| `lib/`, `test/`, `tests/`, `assets/` | support modules, tests and static content inside an example |
| `*.test.*`, `*.spec.*`, `*_test.*` | test files |
| first lines contain `Code generated ... DO NOT EDIT` | generated output |

`bin/` is deliberately not excluded: a CDK app entrypoint such as
`examples/cdk/hello-world/bin/apptheory-hello-world.ts` is a real entrypoint
and is classified like any other runtime file.

The run fails when the tree contains an entrypoint the manifest does not
classify, when a row names a file that does not exist (pending rows included),
when a row declares both a class and a pending milestone, when a runner id is
unknown or reused, or when the profile drifts onto a reserved port. A
`coveredBy` row may point at the row that executes it, which is how the CDK app
entrypoints share the synth row.

The self-tests (`make examples-local-selftest`) build throwaway trees and pin
these rules, so a validator that stops failing closed fails the harness.

## Fidelity table

`scripts/local/examples-local.json` classifies 156 rows: 155 entrypoints plus the
`runtime-api-conformance` suite. The classes are 35 L1, 95 L2, 10 L3 and 16 I;
111 rows execute a runner (110 entrypoints and the suite) and 45 entrypoints are
covered by another row's real run. The harness's `counts:` line reports every
row as passed or failed; a covered row shares its target's result.

Classes: **L1** runs fully locally with no cloud dependency. **L2** runs locally
with an emulator and the named fidelity limit in its row. **L3** is exercised as
fully as possible locally and its named gap is a docs/125 true limit; the only
permitted reasons are AWS-only services with no emulator (the MicroVM managed
provider, Bedrock, S3 Vectors), real network properties (the edge network and
edge TLS), IAM policy evaluation in general, managed rule content owned by AWS,
third-party identity providers, deploy-time-only resources, examples whose
subject is a real AWS account or deployed stack, and runtime state in a
memory-only emulator. **I** is infrastructure-only: the CDK app is synthesized
and hash-checked, has no runtime process, and fails closed to the synth proof.

### L1 rows

| Row | Class | How it is verified | Named limit or gap |
| --- | --- | --- | --- |
| `examples/testkit/ts.mjs` | L1 | TypeScript testkit example: HTTP API v2 request/response, EventBridge workload envelopes and schedules, and DynamoDB stream normalization, all in process with no AWS. | — |
| `examples/testkit/ts-streaming.mjs` | L1 | TypeScript testkit streaming example: Lambda Function URL streaming chunks, cookies, header mutation and late-error framing. | — |
| `examples/testkit/py.py` | L1 | Python testkit example: HTTP API v2 request/response, EventBridge workload envelopes and schedules, and DynamoDB stream normalization, all in process with no AWS. | — |
| `examples/mcp/tools-only-ts/server.mjs` | L1 | TypeScript MCP Streamable HTTP server: initialize, tools/list, tools/call and the exported Lambda entry, driven by the real server and the MCP testkit. | — |
| `examples/mcp/tools-only-py/server.py` | L1 | Python MCP Streamable HTTP server: initialize, tools/list, tools/call and the exported Lambda entry, driven by the real server and the MCP testkit. | — |
| `examples/mcp/tools-only/main.go` | L1 | Go MCP tools-only server: the real binary runs in a warm provided.al2023 container and is driven with explicit MCP HTTP API v2 events (initialize, tools/list, tools/call and two JSON-RPC refusals). Handler-only example: it ships no CDK definition, so no route table is synthesized. | — |
| `examples/mcp/tools-resources-prompts/main.go` | L1 | Go MCP server exposing tools, resources and prompts: the real binary runs in a warm provided.al2023 container and is driven with explicit MCP HTTP API v2 events (tools, resources/read, prompts/get and a refusal). Handler-only example: it ships no CDK definition. | — |
| `examples/migration/rate-limited-http/main.go` | L1 | Lift-to-AppTheory migration server as a real net/http process on DynamoDB Local: real pkg/limited middleware, the rate-limits table provisioned from the real model, 60 allowed requests and the 429 refusal. | — |
| `examples/cdk/hello-world/handlers/go/main.go` | L1 | hello-world Go handler: the app's synthesized CDK stack, the provided.al2023 arm64 container through the runner's Lambda Runtime API, and four HTTP assertions over the derived HTTP API v2 transport (request id, root, 405, 404). | — |
| `examples/cdk/hello-world/handlers/py/handler.py` | L1 | hello-world Python handler: the app's synthesized CDK stack, the python:3.14 container through the runner's Lambda Runtime API, and four HTTP assertions over the derived HTTP API v2 transport. | — |
| `examples/cdk/hello-world/handlers/ts/handler.mjs`, `examples/cdk/hello-world/handlers/ts/app.mjs` | L1 | hello-world TypeScript handler: the app's synthesized CDK stack, the nodejs:24 container through the runner's Lambda Runtime API, and four HTTP assertions over the derived HTTP API v2 transport. | — |
| `examples/cdk/restv1-router/scripts/stage-prefix.sh` | L1 | Stage-prefixed REST URL: the API is served at /stage-probe at the root and /prod/stage-probe under the named stage; the v1 event carries path/resource without the stage and requestContext.path with it, and requestContext.stage=prod. plan prints both forms. | — |
| `examples/cdk/hello-world/handlers/stage-echo/handler.mjs` | L1 | Stage-prefixed HTTP API URL: an HTTP API with a named (dev) stage served /echo at the root and /dev/echo under the stage; the payload-format-2.0 event carried rawPath=/dev/echo, requestContext.http.path=/dev/echo and requestContext.stage=dev. | — |
| `examples/cdk/restv1-router/scripts/intrinsic-limits.sh` | L1 | CloudFormation-expression MemorySize/Timeout: the L1 CfnFunction escape hatch declares a Ref to a parameter Default (256 MB), an Fn::If over a condition evaluable from that default (10 s), and an Fn::FindInMap pair (512 MB / 30 s); plan resolves them with no unresolved flags, the inventory handler answers, and docker inspect proves the resolved 256 MB reached the real container. | — |
| `examples/cdk/lambda-role/handlers/index.ts` | L1 | lambda-role baseline handler: the compiled asset serves the basic, tracing and dynamic functions and returns the expected 200 payload from each. | — |
| `examples/cdk/lambda-packaging/handlers/node/app.js`, `examples/cdk/lambda-packaging/handlers/python/app.py`, `examples/cdk/lambda-packaging/images/go/main.go`, `examples/cdk/lambda-packaging/images/node/app.js`, `examples/cdk/lambda-packaging/images/python/app.py`, `examples/cdk/lambda-packaging/layers/node/bin/layer-tool`, `examples/cdk/lambda-packaging/layers/python/bin/layer-tool`, `examples/cdk/lambda-packaging/layers/python/python/layer_tool.py` | L1 | The Node zip function declares the CDK layer; the handler imports layer-greeting from /opt/nodejs/node_modules, executes /opt/bin/layer-tool from PATH and reports /opt/bin and /opt/lib in the runtime paths. | — |
| `examples/cdk/lesser-parity/handlers/api.mjs` | L1 | Lesser-parity catch-all REST handler: GET and POST assertions with resolved TABLE_NAME/QUEUE_URL values. | — |
| `examples/cdk/lesser-parity/handlers/graphql.mjs` | L1 | Lesser-parity GraphQL handler: a dedicated POST route, the resolved table name, and GET falling through to the catch-all. | — |
| `examples/cdk/microvm-controller/workloads/go/main.go` | L1 | MicroVM Go workload: the built server runs as a host process and answers GET and POST with its HTTP contract. | — |
| `examples/cdk/microvm-controller/workloads/py/server.py` | L1 | MicroVM Python workload: the stdlib server runs as a host process and answers GET and POST with its HTTP contract. | — |
| `examples/cdk/microvm-controller/workloads/ts/server.js`, `examples/cdk/microvm-controller/workloads/ts/server.ts` | L1 | MicroVM TypeScript workload (the built server.js shipped in the image): it runs as a host process and answers GET and POST with its HTTP contract. | — |
| `examples/cdk/restv1-router/handlers/api.mjs` | L1 | REST v1 router catch-all handler: GET and POST assertions with the matched proxy path parameter. | — |
| `examples/cdk/restv1-router/handlers/graphql.mjs` | L1 | REST v1 router GraphQL handler: POST query handling and GET falling through to the catch-all route. | — |
| `examples/cdk/restv1-router/handlers/inventory.mjs` | L1 | REST v1 router inventory handler: GET/PUT/DELETE with path parameters, 404 refusals, the declared CORS preflight, and the handler's own `node --test` journey (path-derived identity, 400 for a conflicting body id, 400 for malformed and non-object JSON, a refused write changing nothing). | — |
| `examples/cdk/restv1-router/handlers/inventory.test.mjs` | L1 | The inventory handler's `node --test` journey, executed inside the `restv1-inventory` row: the stored identity is the path's, a body naming another record is refused with 400, malformed and non-object JSON are a deliberate 400 rather than a thrown 502, a refused write changes nothing, and a missing path identity is a client error. | — |
| `examples/cdk/multilang/handlers/ws-authorizer.mjs` | L1 | WebSocket `$connect` REQUEST authorizer, covered by the multilang Go run (`examples/cdk/multilang/handlers/go/main.go`): the runner invokes it during the handshake and matches its returned policy against the `$connect` method ARN; a wrong token is refused with 401 and the correct one connects. | — |

### L2 rows

| Row | Class | How it is verified | Named limit or gap |
| --- | --- | --- | --- |
| `examples/mcp/resumable-sse/main.go` | L2 | Go MCP resumable SSE server: a warm provided.al2023 container keeps the session, the tool-call stream is forwarded incrementally (the row observes the first chunk before the 0.5s-per-step countdown finishes), and Last-Event-ID replay returns the progress events and final result. Handler-only example: it ships no CDK definition, so no route table is synthesized. | The warm handler is driven over the local invoke transport, not a deployed API Gateway; the runner forwards each chunk at the handler's pace and does not reproduce Lambda's 6 MB uncapped burst and 2 MBps streaming cap (docs/125 streaming deviation). |
| `examples/cdk/multilang/scripts/watch-go.sh` | L2 | Dev-loop watch (Go): a real edit to handlers/go/main.go triggers the runner's own cdk synth; the new response arrives on the unchanged GoApi listener, the Go function's execution environment is replaced, and the TypeScript and Python functions keep their Runtime API listeners and still answer on their own API listeners (they were not restarted); the source is restored and rebuilt before shutdown. | The runner re-synthesizes with cdk synth and polls the app directory with a 500 ms debounce; a change it cannot apply live (a new API listener, a new WebSocket API, a changed CloudFront topology, a new backend) is reported by name and requires a restart. |
| `examples/cdk/multilang/scripts/watch-ts.sh` | L2 | Dev-loop watch (TypeScript): a real edit to handlers/ts/handler.mjs triggers the runner's own cdk synth; the new response arrives on the unchanged TsApi listener, the TypeScript function's execution environment is replaced, and the Go and Python functions keep their Runtime API listeners and still answer on their own API listeners (they were not restarted); the source is restored and rebuilt before shutdown. | The runner re-synthesizes with cdk synth and polls the app directory with a 500 ms debounce; a change it cannot apply live (a new API listener, a new WebSocket API, a changed CloudFront topology, a new backend) is reported by name and requires a restart. |
| `examples/cdk/multilang/scripts/watch-py.sh` | L2 | Dev-loop watch (Python): a real edit to handlers/py/handler.py triggers the runner's own cdk synth; the new response arrives on the unchanged PyApi listener, the Python function's execution environment is replaced, and the Go and TypeScript functions keep their Runtime API listeners and still answer on their own API listeners (they were not restarted); the source is restored and rebuilt before shutdown. | The runner re-synthesizes with cdk synth and polls the app directory with a 500 ms debounce; a change it cannot apply live (a new API listener, a new WebSocket API, a changed CloudFront topology, a new backend) is reported by name and requires a restart. |
| `examples/cdk/multilang/scripts/watch-two-edit.sh` | L2 | Dev-loop watch (two successive edits): a real edit to handlers/go replaces the Go function and its new response arrives on the unchanged GoApi listener; a second real edit to handlers/ts replaces the TypeScript function while the already-restarted Go function keeps its Runtime API and still answers its new response, and the Python function answers throughout; both sources are restored and rebuilt before shutdown. | The runner re-synthesizes with cdk synth and polls the app directory with a 500 ms debounce; a change it cannot apply live (a new API listener, a new WebSocket API, a changed CloudFront topology, a new backend) is reported by name and requires a restart. |
| `examples/cdk/lesser-parity/scripts/data-dir.sh` | L2 | DynamoDB --data-dir: a real item was written through the API handler's DynamoDB SDK in one session; a second session with the same --data-dir read it back through the same handler from shared-local-instance.db; a third session without --data-dir answered 404 (the default stays ephemeral). | DynamoDB Local persists through -dbPath; moto runtime state is memory-only (the docs/125 true limit). A table key-schema change cannot be applied by UpdateTable and fails closed by name. |
| `examples/cdk/lambda-role/scripts/data-dir-s3.sh` | L2 | S3 --data-dir: the custom handler wrote an object through the real S3 SDK in one invoke; a second invoke with the same --data-dir read the object back through the handler, and the s3proxy base directory holds the object file. | s3proxy's filesystem provider persists objects; bucket policies and server-side event hooks are not served by the store. |
| `examples/cdk/sqs-queue/scripts/data-dir-sqs.sh` | L2 | SQS --data-dir: run 1 sent a real message to the unconsumed `persistence-events` queue (DLQ, redrive `maxReceiveCount` 4, visibility 90 s) and stopped; run 2 on the same --data-dir reached ready, found the message visible, received its body, and read the same visibility and redrive policy; run 3 declared the queue with visibility 120 s and added `persistence-events-extra`, reached ready, observed the applied visibility and the new queue, and the queue still held the run-1 message (the second session's receive left it in flight on the pinned image). The messages-storage H2 database held the queues, attributes and message. | ElasticMQ 1.7.1 persists queues and messages through messages-storage (verified on the pinned image); a FIFO/deduplication change and a removed redrive policy fail closed on an existing queue, because ElasticMQ cannot apply either; IAM, KMS encryption and AWS-managed scaling are not emulated. |
| `examples/cdk/restv1-router/scripts/seed-local.sh` | L2 | Seed hook: the committed seed script ran after provisioning and before `local-run: ready`, used APPTHEORY_LOCAL_APIS to PUT and GET through the real inventory handler, and the seeded item was visible; a failing seed failed the run with the script's output. | The seed command runs on the host with the run's dummy credentials and host endpoint URLs against DynamoDB Local (emulated); it drives the app's own handler (HTTP here), never the backend directly. |
| `examples/cdk/import-pipeline/scripts/codebuild-local.sh` | L2 | CodeBuild through AWS's local agent: StartBuild on the synthesized BatchStep project ran its inline buildspec with the pinned agent and build image; BatchGetBuilds reported BUILD/COMPLETED SUCCEEDED and the command log; ListBuildsForProject returned the id; the state-change rule delivered the SUCCEEDED event to the import-build-events SQS target. No mock. | The local agent runs the build in a Docker container on its own compose network; there is no VPC, cache, artifact upload or report group, and the project's aws/codebuild/standard:7.0 image is mapped to the profile's digest-pinned aarch64 Lambda-standard image. The agent and image are the published AWS images, not a mock. |
| `examples/cdk/kinesis-cloudwatch-logs/handlers/go/main.go`, `examples/cdk/kinesis-cloudwatch-logs/handlers/logtap/main.go` | L2 | Kinesis/CloudWatch Logs handler: the CDK stream is provisioned on moto; PutLogEvents through the real Logs SDK is forwarded by the subscription filter through its Logs destination to the stream and delivered to the consumer; the consumer's captured stdout is delivered to a Lambda-destination filter as awslogs.data; a direct PutRecords batch delivers its valid record and discards the malformed one after its retries. | moto emulates Kinesis and CloudWatch Logs: sequence numbers are opaque and a stream never splits or merges. The subscription filter, the Kinesis mapping, partial failure and the function-log capture are real; IAM policy evaluation is a docs/125 true limit. |
| `examples/cdk/kinesis-cloudwatch-logs/handlers/signing/main.go` | L2 | Kinesis signing handler: the CDK RSA_2048 SIGN_VERIFY key and alias are provisioned through the runner's KMS front; the handler signs and verifies with the alias (usable as KeyId) and the key ARN, reads the public key, and signs a precomputed SHA-256 digest with MessageType=DIGEST that it verifies outside KMS with the GetPublicKey public key (the double hash does not verify). | KMS is emulated by the runner's KMS front over the pinned moto (no HSM, key policies or grants); Sign, Verify and GetPublicKey are real, including DIGEST. |
| `examples/cdk/kinesis-cloudwatch-logs/scripts/data-dir-kms.sh` | L2 | KMS --data-dir: run 1 encrypted under the CDK symmetric key, generated a 32-byte data key and signed a precomputed digest with the CDK RSA_2048 key; run 2 with the same --data-dir saw the same KeyId/ARN for both keys, decrypted both ciphertexts by the run-1 key id, read the same public key, and verified the run-1 signature through KMS by the run-1 key id and ARN and outside KMS. | KMS key material and the key identity (`KeyId`/`Arn`) are persisted by the runner's KMS front (moto is memory-only, so the front re-creates the key and reports the persisted identity); the remaining metadata, notably `CreationDate`, is the current run's. No HSM, key policies or grants. |
| `examples/cdk/lambda-role/handlers/custom.ts` | L2 | lambda-role custom handler: the compiled asset runs in nodejs:24 and reads String/SecureString/StringList SSM parameters through Ref and GetAtt, both Secrets Manager secrets through GetSecretValue, and the provisioned Cognito pool/client; the runner's local issuer serves the pool JWKS and discovery document; the S3 object round-trip stays real on s3proxy. | IAM policy evaluation is a docs/125 true limit; S3 is emulated by s3proxy (no bucket policies and no server-side notification hook; the runner delivers bucket notification configurations from observed object state). SSM parameters, Secrets Manager secrets and the Cognito user pool are real on moto. |
| `examples/cdk/lambda-role/scripts/s3-sse.sh` | L2 | SSE-S3 through the real SDK: the compiled Node handler put an object with x-amz-server-side-encryption: AES256 under a key containing `=` and a space and the PutObject response reported AES256; the front re-signed the put over the forwarded path, and HeadObject and GetObject through the same handler returned the SSE-S3 header and the stored body; one DeleteObjects request at AWS's maximum shape (999 keys of exactly 1024 bytes plus the short recorded key, about 1.05 MiB, above the front's record buffer) was forwarded to s3proxy and deleted the object. | s3proxy's filesystem store refuses server-side encryption by design; the runner's S3 front records SSE-S3 for a verified header-signed put and forwards every other SSE put unchanged so the store keeps its answer. The re-signed canonical URI is the URI-encoded path encoded once, so keys with `=`, spaces, `+`, `%`, unicode and `/` survive. SSE-KMS and SSE-C remain refused (the runner cannot honour a key binding or customer key). A DeleteObjects body above the front's 1 MiB buffer is forwarded unchanged and its SSE-S3 records are left for a later plain `PutObject`, plain `CopyObject`, successful `CompleteMultipartUpload`, `DeleteObject` or plain `DeleteBucket` to clear; an abort of a multipart upload and a metadata subresource read change nothing. Bucket policies and server-side notification hooks are not served by the store. |
| `examples/cdk/lambda-role/handlers/authorizer.ts`, `examples/cdk/lambda-role/handlers/policy-authorizer.ts` | L2 | HTTP API JWT, REST Cognito and Lambda policy authorizers: a real user was created in the moto pool and real id/access tokens were minted through the Cognito API; the JWT-protected route received requestContext.authorizer.jwt.claims and the Cognito-protected route received requestContext.authorizer.claims; a REST TOKEN authorizer, a REST REQUEST authorizer over a header and a query source, and an HTTP API IAM-policy authorizer ran the real policy function and carried its stringified context to the integration, Allow invoked the method, Deny was 403, the documented Unauthorized error was 401, an invalid policy was 500 and a missing identity source was 401 without invoking; a cached TOKEN and HTTP API decision did not invoke the function again until the run clock passed AuthorizerResultTtlInSeconds. | moto signs the user pool's tokens and serves the pool JWKS; the runner serves the local OIDC issuer the template's issuer resolves to. Token validation, audience and issuer matching, expiry on the run clock, scopes and the documented claims are real. IAM policy evaluation is a docs/125 true limit. |
| `examples/cdk/lambda-role/handlers/encrypted.ts` | L2 | lambda-role encrypted handler: the compiled asset runs in nodejs:24 and round-trips plaintext through the emulated KMS with match=true. | KMS is emulated by moto (no HSM, key policies or grants); the encrypt/decrypt round-trip is real. |
| `examples/cdk/lesser-parity/handlers/sse.mjs` | L2 | Lesser-parity SSE handler: the streaming REST integration writes the three events incrementally (the row observes the first event 0.7s apart from the rest) and the declared CORS preflight is served from the same REST API. | The local REST API integration forwards each chunk at the handler's pace; Lambda's 6 MB uncapped burst and 2 MBps streaming cap are not reproduced. |
| `examples/cdk/lesser-parity/handlers/worker.mjs` | L2 | Lesser-parity queue worker: two real ElasticMQ messages were delivered as the CDK mapping's batch; the handler returned the invalid record as its only partial failure, so exactly that message remained in the queue. | ElasticMQ emulates SQS; IAM, KMS encryption and AWS-managed scaling are not emulated. |
| `examples/cdk/media-cdn/bin/app.ts` | L2 | Media CDN: the public distribution serves a probe object from the local S3 emulator with its metadata and a custom 403 error page; the private trusted-key-group distribution requires a signature: unsigned 403, a canned-policy SHA-256 URL, a custom-policy signed cookie, a query added after signing 403, an unknown Key-Pair-Id 403, OPTIONS exempt, and the expired URL 403 after clock.advance. | CloudFront edge network and edge TLS (docs/125 true limits); the private distribution's signed URLs and cookies are verified against the key group's real public keys, and the local S3 origin uses the OAC access model without bucket policies. |
| `examples/cdk/restv1-router/handlers/sse.mjs` | L2 | REST v1 router SSE handler: the real streamifyResponse handler writes the 10 events and [DONE] incrementally; the row observes the first event before the stream ends. | The local REST API integration forwards each chunk at the handler's pace; Lambda's 6 MB uncapped burst and 2 MBps streaming cap are not reproduced. |
| `examples/cdk/sqs-queue/handlers/dlq-handler.mjs` | L2 | SQS DLQ handler: the EventsConsumer mapping failed the real message five times on the test clock; ElasticMQ redrove it to events-queue-dlq after maxReceiveCount=5 and the DlqConsumer mapping delivered and deleted it. | ElasticMQ emulates SQS; IAM, KMS encryption and AWS-managed scaling are not emulated. |
| `examples/cdk/sqs-queue/handlers/producer.mjs` | L2 | SQS producer handler: the real producer sends through the AWS SQS SDK to ElasticMQ; the ContractConsumer mapping delivered the message to worker.handler and deleted it, with no manual receive or invoke. | ElasticMQ emulates SQS; IAM, KMS encryption and AWS-managed scaling are not emulated. |
| `examples/cdk/sqs-queue/handlers/sns-publisher.mjs`, `examples/cdk/sqs-queue/handlers/sns-consumer.mjs` | L2 | SQS queue SNS publisher: the standard and FIFO topics are provisioned on moto from the CDK definition; the handler publishes through the real SDK; the inline Lambda subscription receives the documented SNS record (message id, subject, timestamp, UnsubscribeUrl, String attributes); the FIFO topic delivers three ordered messages and collapses two identical content-based publishes to one; the FIFO queue carries MessageGroupId and the explicit or content SHA-256 MessageDeduplicationId. | moto emulates SNS (no managed delivery infrastructure); IAM policy evaluation is a docs/125 true limit. The topics, the publish call and the runner's fan-out are real. |
| `examples/cdk/sqs-queue/handlers/sns-scenario-publisher.mjs` | L2 | SNS fan-out targets: an attribute-scope policy (AND across keys, OR within a key) and a body-scope policy (nested keys) each admit one message and filter two; an SQS raw subscription receives the body and native attributes while the envelope subscription receives the documented JSON notification; a loopback HTTP subscription receives the documented body and x-amz-sns-* headers. | moto emulates SNS (no managed delivery infrastructure) and ElasticMQ emulates SQS; IAM policy evaluation is a docs/125 true limit. The publishes, the runner's filter evaluation and every target delivery are real. |
| `examples/cdk/sqs-queue/handlers/s3-consumer.mjs` | L2 | S3 event notifications: the CDK bucket's Lambda, SQS and SNS configurations delivered the documented s3:TestEvent on configuration; the two ObjectCreated configurations share the incoming/ prefix with non-overlapping suffixes, and a real SDK PUT of incoming/a.json delivered ObjectCreated:Put to the Lambda function only (which wrote a real SQS receipt) while the SNS .csv suffix and the queue's event type filtered it; a real SDK PUT of incoming/b.csv delivered ObjectCreated:Put to the SNS topic only; ignored/a.txt was filtered by every prefix/suffix rule; a real SDK DELETE delivered ObjectRemoved:Delete to the queue; describe reported exact per-destination delivered/filtered counts (lambda 1/3, queue 2/3, topic 2/3). | s3proxy emulates S3 object storage and has no server-side event hook: the runner observes every object change with ListObjectsV2 and therefore reports an observed create as ObjectCreated:Put and an observed delete as ObjectRemoved:Delete; CloudFront caching and the edge network are not involved. |
| `examples/cdk/sqs-queue/handlers/rule-publisher.mjs`, `examples/cdk/sqs-queue/handlers/rule-failing-target.mjs`, `examples/cdk/sqs-queue/handlers/rule-target.mjs` | L2 | EventBridge rule targets: the publisher calls PutEvents through the real SDK for four rules on the default and a custom bus; an SQS target receives its InputPath body, an SNS target receives the input-transformer message, a Lambda target receives the static Input object, and a failing Lambda target exhausts two retries into the real DLQ with the documented error attributes. | ElasticMQ emulates SQS and moto emulates SNS; the runner serves the EventBridge bus. IAM policy evaluation is a docs/125 true limit. The PutEvents calls, pattern matching, input shaping, target delivery, retries and DLQ are real. |
| `examples/cdk/sqs-queue/handlers/worker.mjs` | L2 | SQS worker handler: the EventsConsumer mapping batched two real ElasticMQ messages on the 10s window and left only the reported failure; FilteredConsumer deleted a non-matching message without invocation; FifoConsumer kept a failed group's records in order; ConcurrencyConsumer's live peak stayed at MaximumConcurrency=2. | ElasticMQ emulates SQS; IAM, KMS encryption and AWS-managed scaling are not emulated. |
| `examples/cdk/ssr-only-provided-assets-site/bin/app.ts` | L2 | SSR_ONLY provided assets: the real handler runs behind an AWS_IAM Function URL origin with local OAC signing and echoes the viewer request id; the provided bucket serves app.js, site.css and probe.txt; a missing object is 403 under OAC and OPTIONS is refused. | CloudFront edge network (docs/125 true limit: real network properties); the AWS_IAM Function URL is reached through local SigV4 OAC signing, but IAM policy evaluation is not emulated. |
| `examples/cdk/ssr-site/bin/apptheory-ssr-site.ts` | L2 | SSR site: the origin group fails over from the S3 HTML primary (403 under OAC) to the real SSR handler; the SSR stream reaches the viewer through the gateway and directly on the Function URL as the handler writes it, the viewer-response function echoes the request id, and the assets and hydrate deployments, full and ranged HEAD, conditional If-None-Match GETs, OPTIONS and the missing-object 403 are asserted. Caching is real: the static-assets behavior answered a miss then a hit with x-cache and age, the CACHING_DISABLED SSR behavior never cached, an invalidation through the local API and through the aws CLI removed the object, and clock.advance past the TTL was a miss again. | CloudFront edge network (docs/125 true limit: real network properties); the gateway forwards a streamed response at the origin's pace and caches it in full after it completes (Lambda's 6 MB uncapped burst and 2 MBps streaming cap are not reproduced). |
| `examples/cdk/ssr-site/scripts/generate-assets-manifest.mjs` | L2 | SSR site asset manifest generator: runs against the real assets directory, asserts hello.txt's sha256 and byte count, then matches the served asset through the gateway to the manifest. | CloudFront edge network (docs/125 true limit: real network properties); the manifest is matched against the gateway response, not a deployed bucket. |
| `examples/cdk/edge-gateway/bin/app.ts`, `examples/cdk/edge-gateway/handlers/kvs.js`, `examples/cdk/edge-gateway/handlers/origin-request.js`, `examples/cdk/edge-gateway/handlers/origin-response.js`, `examples/cdk/edge-gateway/handlers/viewer-request.js`, `examples/cdk/edge-gateway/handlers/viewer-response.js` | L2 | Edge gateway: four Lambda@Edge associations run through the real Node containers (viewer-request uri rewrite, origin-request generated response cached without a second invocation, origin-response body replacement, viewer-response header), IncludeBody exposes the base64 body, an origin rewrite reaches the other declared origin, a runtime 2.0 CloudFront Function reads get/exists/meta from its key value store, geo restriction serves US, refuses JP and serves an undetermined location, and the origin decrypts the field-level encryption ciphertext with the real AWS Encryption SDK. | CloudFront edge network and edge TLS (docs/125 true limits: real network properties); viewer events run against the viewer's plain-HTTP connection, so ViewerProtocolPolicy is reported rather than enforced. The field-level encryption row needs the AWS Encryption SDK on the harness interpreter. |
| `examples/cdk/local-tls/bin/app.ts` | L2 | Local TLS opt-in surfaces: with `--tls`, the HTTP API, REST API, Function URL, WebSocket API and CloudFront distribution all answer over verified https/wss at app.localhost; the listener negotiates HTTP/2, refuses an unserved SNI name, and every reported URL starts `https://` or `wss://`. | The certificate chains to a runner-generated local CA, not a public one, and the listener has no edge certificate or managed security policy (docs/125 real network properties: edge TLS certificates). |
| `examples/cdk/local-tls/handlers/go/main.go` | L2 | Go caller: a provided.al2023 container reads SSL_CERT_FILE, fetches the app's OIDC discovery document and JWKS over verified https from the runner's own listener, and returns the issuer and key count. | The Go container verifies the runner's local CA, not a public certificate. |
| `examples/cdk/local-tls/scripts/callback-node.sh` | L2 | Node caller: a nodejs24.x container reads NODE_EXTRA_CA_CERTS, fetches the app's OIDC discovery document and JWKS over verified https from the runner's own listener, and returns the issuer and key count. | The Node container verifies the runner's local CA, not a public certificate. |
| `examples/cdk/local-tls/handlers/python/caller.py` | L2 | Python caller: a python3.14 container reads SSL_CERT_FILE through ssl.create_default_context, fetches the app's OIDC discovery document and JWKS over verified https from the runner's own listener, and returns the issuer and key count. | The Python container verifies the runner's local CA, not a public certificate. |
| `examples/cdk/local-tls/scripts/oidc.sh` | L2 | OIDC-shaped row: the issuer's discovery document names the exact https URL it is served at, a host client fetches discovery then JWKS over verified TLS, and a Go container fetches both from its own container and reports the same issuer. | The issuer is a local Lambda behind the runner's listener; it is not a public OIDC provider and its certificate is not publicly trusted. |
| `examples/cdk/local-tls/scripts/browser-webauthn.sh` | L2 | Browser row: headless Chromium loads the opted-in CloudFront page over https with the run leaf's SPKI allowlisted (a secure context), registers a WebAuthn credential with RP ID app.localhost through the CDP virtual authenticator, asserts it, and the authenticator holds exactly one credential. | Chromium is launched with the run leaf's SPKI allowlisted instead of installing the CA in a system trust store; the credential lives in a CDP virtual authenticator rather than a hardware or platform authenticator. |
| `examples/cdk/local-tls/scripts/aux-cert.sh` | L2 | Auxiliary-service certificate: `tls leaf` issues a certificate from the run CA for idp.localhost, and a host client and a Python container fetch the service's discovery and JWKS over verified TLS. | The auxiliary identity provider is a local test service signed by the runner CA, not a third-party identity provider (docs/125 decision D3). |
| `examples/cdk/local-tls/scripts/awssdk-go.sh` | L2 | AWS SDK in a Go container: a caller-supplied `*http.Client` loads the aws-sdk-go-v2 config (the shape TableTheory/DynamORM uses), lists DynamoDB Local tables, gets 410 GONE from the runner's TLS @connections endpoint, and the same invocation fetches the app's discovery document and JWKS over verified https. | The Go container verifies the runner's local CA, not a public certificate, and the @connections endpoint is the runner's own listener. |
| `examples/cdk/local-tls/scripts/awssdk-node.sh` | L2 | AWS SDK in a Node container: the JavaScript SDK v3 the nodejs24.x image ships lists DynamoDB Local tables and gets 410 GONE from the runner's TLS @connections endpoint, and the same invocation fetches the app's discovery document and JWKS over verified https with NODE_EXTRA_CA_CERTS as its only added trust anchor. | The Node container verifies the runner's local CA, not a public certificate. |
| `examples/cdk/local-tls/scripts/awssdk-py.sh` | L2 | AWS SDK in a Python container: boto3 lists DynamoDB Local tables and gets 410 GONE from the runner's TLS @connections endpoint, and the same invocation fetches the app's discovery document and JWKS over verified https with AWS_CA_BUNDLE and SSL_CERT_FILE. | The Python container verifies the runner's local CA, not a public certificate. |
| `examples/cdk/local-tls/scripts/cloudfront-origin.sh` | L2 | CloudFront in front of the run's own API over TLS: the distribution declares an https-only custom origin `auth-api.localhost` mapped to the API listener, verifies the run CA against that declared origin domain, forwards the origin Host header, and returns the API's GET `/.well-known/oauth-authorization-server` and a form POST `/auth/token` body unchanged. | The origin certificate chains to the runner's CA and names the app's declared local origin domain, not a public origin certificate; the local edge is not the CloudFront network. |
| `examples/cdk/local-tls/scripts/cloudfront-redirect.sh` | L2 | CloudFront returns an origin redirect to the viewer: a form POST the auth-api answers with `303 See Other` reaches the viewer with the exact `Location` at the auxiliary `idp.localhost` certificate and both `Set-Cookie` values, the hop never follows it, and headless Chromium then follows it to the IdP over TLS verified against the run CA. | The identity provider is a local test service signed by the runner CA, not a third-party provider, and the local edge is not the CloudFront network. |
| `examples/cdk/local-tls/scripts/cloudfront-http-only-error.sh` | L2 | A plain http origin mapping to the run's TLS-only API listener is refused before the distribution starts, naming `OriginProtocolPolicy HTTPS_ONLY` and the https mapping to use instead of surfacing the TLS listener's bare 400. | The check is a local runner rule for a mapping the runner owns; a deployed distribution never maps an origin to the run. |
| `examples/cdk/web-function/app/server.test.mjs` | L2 | The Web Function example's own `node --test` crash journey, executed inside the `web-function` row: a raw `//` target is a deliberate 4xx instead of an uncaught `ERR_INVALID_URL`, `//health`, `///` and `/a//b` answer 4xx, and the same process still serves its page, health route and 404 afterwards. | The journey drives a host process on a loopback port, not the Lambda Web Function service, so the service's edge, startup bound and request-id correlation header are not reproduced. |
| `examples/cdk/web-function/app/server.mjs` | L2 | AppTheory Web Function application: the real Node HTTP server starts exactly as a Web Function environment starts it, reading the address it must listen on from `AWS_LAMBDA_HTTP_ENDPOINT`, and serves the page with `text/html` and a `no-store` cache header, answers `/health` 200 and an unknown route 404, streams a response chunk by chunk with no `content-length` (the row observes the last of three events about 0.37s after the first), and answers two concurrent streams in one environment where each stream carries only its own tag and its own 1..4 tick sequence. Overlap is asserted on delivery: every chunk records its arrival instant on one clock shared by both streams, and the row fails unless each response delivered chunks while the other was still open, so a server that answers the second request only after the first stream ends does not pass. `scripts/local/test_examples_local.py` pins both ends of that assertion on loopback control servers (interleaved passes; serial and module-level-tag deliveries fail). | The application runs as a host process on the lane's port with `AWS_LAMBDA_HTTP_ENDPOINT` set, not under the Lambda Web Function service: endpoint TLS termination on 443, the `lambda-web-request-id` correlation header, the 10-second startup bound, the fixed 2 GB environment memory, and the service's enforcement of `maxConcurrencyPerEnvironment` are not reproduced. Isolation is exercised by two concurrent streams inside one process, which is the unit the runtime contract is written against, not by the service's full fan-out. |
| `examples/cdk/web-function-python/app/main.py`, `examples/cdk/web-function-python/app/main_wsgi.py`, `examples/cdk/web-function-python/scripts/serve-wsgi.py` | L2 | AppTheory Python Web Function entries: the example's `apptheory.ASGIApp` is served by the real uvicorn ASGI server (one event loop, concurrent requests) through the deployment package's own `main:app` entry point, and the example's `apptheory.WSGIApp` is called by the standard library's threaded WSGI server through `wsgi:main_wsgi:application`, the callable `scripts/serve-wsgi.py` binds. Both answer the page as `text/html`, `/health` 200 and an unknown route 404, both stream a server-sent event response chunk by chunk with no `content-length` (the row observes the last of three events about 0.38s after the first), and both answer two overlapping requests where each carries only its own tag and its own 1..4 tick sequence. Overlap is asserted on delivery, on one clock shared by both streams, so a server that answers the second request only after the first stream ends does not pass; `scripts/local/test_examples_local.py` pins both ends of that assertion for these rows on loopback control servers (interleaved passes; serial and module-level-tag deliveries fail). | The application runs under a host server — uvicorn for ASGI, the standard library's WSGI server for WSGI — not under the Lambda Web Function service: endpoint TLS termination on 443, the service's `lambda-web-request-id` correlation header (so each response carries the runtime's own request id), the 10-second startup bound, the fixed 2 GB environment memory and the service's enforcement of `maxConcurrencyPerEnvironment` are not reproduced. Isolation is exercised by two overlapping streams inside one process, which is the unit the runtime contract is written against, not the service's full fan-out. |
| `scripts/local/runtime_api_conformance.py` | L2 | Runtime API conformance: one handler set per language on the real digest-pinned runtime images, run once under the embedded Runtime Interface Emulator and once under the runner's Lambda Runtime API, comparing status, headers, body bytes, handler errors, timeouts and initialization failures. | The comparison runs this host's architecture; the Lambda service's Init-phase billing and its 10-second Init limit are not emulated. |

The CodeBuild row pulls the agent and the curated build image. The aarch64 pair
needs about 8 GB of colima disk, and the opt-in full-toolchain image adds about
10.9 GB on disk. Colima's disk is not a fixed limit, so grow it before a pull
when it is short ([colima](https://github.com/abiosoft/colima)); a pull that
fails for capacity fails the row with the registry error rather than mocking the
build.

### L3 rows

| Row | Class | How it is verified | Named limit or gap |
| --- | --- | --- | --- |
| `examples/cdk/import-pipeline/handlers/ingest/main.go` | L3 | Import pipeline ingest handler: a real object is written to s3proxy, the runner's S3 notification watcher publishes the documented aws.s3 Object Created event to the local bus, and IngestRule invokes the handler with no harness PutEvents; the handler writes the job meta and three work messages that the WorkConsumer mapping delivers to the worker and deletes. | IAM policy evaluation in general (docs/125 true limit: identity and resource policies, SCPs, permission boundaries and STS trust policies depend on account-level state and AWS publishes no reference evaluator); the bucket's EventBridge notification is delivered by the runner from a real object PUT, the WorkConsumer SQS mapping delivers automatically on ElasticMQ, and the CodeBuild step is proven by the codebuild-import row. |
| `examples/cdk/import-pipeline/handlers/worker/main.go` | L3 | Import pipeline worker handler: the full ingest → worker flow runs on the CDK jobs table after the runner delivered the bucket's EventBridge notification; the WorkConsumer mapping delivers the three real work messages automatically and they produce SUCCEEDED/FAILED records and a sanitized error envelope. | IAM policy evaluation in general (docs/125 true limit: identity and resource policies, SCPs, permission boundaries and STS trust policies depend on account-level state and AWS publishes no reference evaluator); the bucket's EventBridge notification is delivered by the runner from a real object PUT, the WorkConsumer SQS mapping delivers automatically on ElasticMQ, and the CodeBuild step is proven by the codebuild-import row. |
| `examples/cdk/microvm-controller/controller/main.go` | L3 | MicroVM controller: the CDK authorizer refuses missing/wrong/tenant-less credentials; list/run reach the managed provider boundary; get/suspend/resume/terminate/auth-token/shell-auth-token/invoke read the TableTheory registry on DynamoDB Local and refuse a missing session. | The MicroVM managed provider (docs/125 true limit: AWS-only services with no emulator); the real CDK authorizer and controller routes run locally and every provider-backed operation stops at that boundary. |
| `examples/microvm-conformance/run_local.py` | L3 | MicroVM conformance harness: the real dry-run and token-leak scanner pass; live mode runs against the local microvm-controller, passes its auth refusals, and stops at the managed provider boundary. | The MicroVM managed provider (docs/125 true limit: AWS-only services with no emulator); dry-run and leak-scan pass, and the live conformance run stops at the provider boundary. No EqualToAI/Host live proof is claimed. |
| `examples/cdk/multilang/handlers/go/main.go` | L3 | Multilang Go handler: its own HTTP API v2 listener serves root, hello, 405 and 404; the Go REST API serves hello and the three SSE events written incrementally; three WebSocket APIs serve real frames through the $connect authorizer, the custom chat route, $default and the @connections management API; the CDK SQS mapping delivered a real message to the Go handler and deleted it; a real SDK-written table item reached the handler through the DynamoDB Streams mapping with the CDK stream ARN, the test clock expired a TTL item into the documented REMOVE record, and a poison record was bisected and discarded to the on-failure queue; both EventBridge rules are invoked. The `$connect` authorizer handler, `examples/cdk/multilang/handlers/ws-authorizer.mjs`, is covered by this run and has its own L1 row. | IAM policy evaluation in general (docs/125 true limit: identity and resource policies, SCPs, permission boundaries and STS trust policies depend on account-level state and AWS publishes no reference evaluator). Backends are emulated (DynamoDB Local, ElasticMQ, moto); SQS delivery, DynamoDB Streams, EventBridge rules, WebSocket frames and incremental response streaming are real. The REST v1 surface is defined only for the Go handler in this stack. |
| `examples/cdk/multilang/handlers/py/handler.py` | L3 | Multilang Python handler: its own HTTP API v2 listener serves root, hello, 405 and 404; the CDK SQS mapping delivered a real message to the Python handler and deleted it; a real SDK-written table item reached the handler through the DynamoDB Streams mapping with the CDK stream ARN, and the test clock expired a TTL item into the documented REMOVE record; the rate schedule fired and a real SDK PutEvents reached the pattern rule; the Go-only REST surface is also asserted. | IAM policy evaluation in general (docs/125 true limit: identity and resource policies, SCPs, permission boundaries and STS trust policies depend on account-level state and AWS publishes no reference evaluator). Backends are emulated (DynamoDB Local, ElasticMQ, moto); SQS delivery, DynamoDB Streams, EventBridge rules, WebSocket frames and incremental response streaming are real. The REST v1 surface is defined only for the Go handler in this stack. |
| `examples/cdk/multilang/handlers/ts/handler.mjs` | L3 | Multilang TypeScript handler: its own HTTP API v2 listener serves root, hello, 405 and 404; the CDK SQS mapping delivered a real message to the TypeScript handler and deleted it; a real SDK-written table item reached the handler through the DynamoDB Streams mapping with the CDK stream ARN, and the test clock expired a TTL item into the documented REMOVE record; the rate schedule fired and a real SDK PutEvents reached the pattern rule; the Go-only REST surface is also asserted. | IAM policy evaluation in general (docs/125 true limit: identity and resource policies, SCPs, permission boundaries and STS trust policies depend on account-level state and AWS publishes no reference evaluator). Backends are emulated (DynamoDB Local, ElasticMQ, moto); SQS delivery, DynamoDB Streams, EventBridge rules, WebSocket frames and incremental response streaming are real. The REST v1 surface is defined only for the Go handler in this stack. |
| `examples/cdk/path-routed-frontend/bin/app.ts` | L3 | Path-routed frontend: the generated SPA function rewrites /l and /auth to index.html, files are served unchanged, the external API origin is refused by name, POST is refused by AllowedMethods and a missing object is 403 under OAC. The example ships no SPA build output, so probe objects are written through the runner to the provisioned buckets. The external API origin is mapped with --origin to a loopback listener the row starts; the gateway sent the documented origin-request shape (origin path /prod, origin Host, method) and the CACHING_DISABLED behavior reported x-cache miss. | The CloudFront edge network (docs/125 true limit: real network properties — the edge network, anycast and the edge TLS certificates). |
| `examples/cdk/s3-vectors-semantic-search/handler/main.go` | L3 | S3 Vectors semantic search handler: health reports the CDK vector index; missing/wrong auth, missing query and invalid top_k are refused; authorized seed/search reach the Bedrock boundary with vectorstore.embedding_failed. | S3 Vectors and Bedrock (docs/125 true limit: AWS-only services with no emulator); the HTTP and auth surface runs locally, refusals are asserted, and authorized provider calls stop at the closed Bedrock endpoint. |
| `examples/cdk/ssr-site/scripts/upload-assets.sh` | L3 | SSR site asset uploader: the real AWS CLI syncs the assets and copies the generated manifest to the local s3proxy endpoint with dummy credentials; the gateway serves both with the script's cache-control and the uploaded manifest. The site's bucket declares no event notification; the notification destinations are proven by the sqs-queue row. s3proxy serves the objects without bucket policies or IAM. | The edge network and IAM policy evaluation in general (docs/125 true limits: real network properties; IAM policy evaluation in general). |

| `examples/cdk/local-iam-peer/bin/app.ts` | L2 | The second app of the shared-plane row: it defines the role the other run assumes and the REST API that run's session calls. | — |
| `examples/cdk/local-iam/bin/app.ts` | L2 | The local IAM app: a REST API with AWS_IAM methods and a resource policy, an HTTP API AWS_IAM route, an AWS_IAM Function URL, and the caller, other and vending roles the rows resolve. | IAM policy evaluation is narrow (docs/127 W3-D1): only the enumerated statement shapes are evaluated, and the STS trust policy alone decides AssumeRole locally. |
| `examples/cdk/local-iam/handlers/go/main.go` | L2 | Go caller: a provided.al2023 container signs an execute-api request with the AWS SDK for Go v2's SigV4 signer, using the credentials the runner issued to it, and the gateway resolves its role ARN from the signature. | IAM policy evaluation is narrow (docs/127 W3-D1): only the enumerated shapes are evaluated, and the STS trust policy alone decides AssumeRole locally. |
| `examples/cdk/local-iam/handlers/node/caller.js` | L2 | Node caller: a nodejs24.x container signs an execute-api request with the AWS SDK for JavaScript v3's SignatureV4 (the SDK the image ships under /var/runtime/node_modules), using the credentials the runner issued to it. | IAM policy evaluation is narrow (docs/127 W3-D1): only the enumerated shapes are evaluated, and the STS trust policy alone decides AssumeRole locally. |
| `examples/cdk/local-iam/handlers/python/caller.py` | L2 | Python caller: a python3.14 container signs an execute-api request with botocore's SigV4Auth, using the credentials the runner issued to it. | IAM policy evaluation is narrow (docs/127 W3-D1): only the enumerated shapes are evaluated, and the STS trust policy alone decides AssumeRole locally. |
| `examples/cdk/local-iam/scripts/function-url.sh` | L2 | AWS_IAM Function URL: a signed call is served with the resolved principal in requestContext.authorizer.iam, and an unsigned call is refused with a named reason. | The Function URL is served on a loopback URL by the local runner, not by the Lambda service; the trust store is the run CA when TLS is opted in. |
| `examples/cdk/local-iam/scripts/grants.sh` | L2 | Narrow IAM grants: a resource-policy allow, an identity-policy-only allow, an account-root principal, an aws:PrincipalArn-conditioned statement, a trailing path wildcard and an HTTP API AWS_IAM route each grant a real SigV4-signed call, and the handler sees the resolved role ARN, account and access key in its event identity. | IAM policy evaluation is a docs/125 true limit in general; the local runner evaluates only the enumerated statement shapes docs/127 W3-D1 defines and fails closed on anything else. |
| `examples/cdk/local-iam/scripts/refusals.sh` | L2 | Narrow IAM refusals: an unsigned request, a tampered signature, a wrong principal, an out-of-subset condition and an explicit Deny are each refused with a named reason. | Only the enumerated statement shapes are evaluated (docs/125 true limit: IAM policy evaluation in general); an out-of-subset statement is refused by name instead of guessed. |
| `examples/cdk/local-iam/scripts/shared-plane.sh` | L2 | Shared IAM plane: run A's function assumes a role run B's stack defined, through run A's STS endpoint; run B verifies the session's signature from the shared credential registry and grants the call against its own resource policy and the role's identity policy. | The two runs share one directory on this host; they are not two deployments, and the session that signs the second call is minted by the first run's STS endpoint rather than by a container-to-container hop (that hop is the co-residence work). |
| `examples/cdk/local-resources/bin/app.ts` | L2 | The resource-type app: a bucket with autoDeleteObjects, a Custom::Trigger, a provider-framework custom resource, a Custom::AWS SDK call, an SES receipt rule with S3 and Lambda actions, an SES identity, and the deploy-time-only and MicroVM types. | The reported types have no local runtime behavior (docs/125 true limit: deploy-time-only resources), and a MicroVM image is an AWS-only service with no emulator. |
| `examples/cdk/local-resources/handlers/go/main.go` | L2 | The receipt rule's Lambda action: the provided.al2023 handler renders the received-message record SES documents and reads the raw body the rule's S3 action wrote. | The message arrives through the local SMTP ingress (or the documented session operation); the S3 action's store is s3proxy. |
| `examples/cdk/local-resources/handlers/node/versioning.js` | L2 | The versioning probe handler: put, copy, complete multipart upload, get and head by version id, ListObjectVersions, and the injected endpoint environment, all through the AWS SDK the nodejs24 image ships. | The pinned s3proxy has no versioning; the runner's S3 front stores the history, so suspended versioning and a copy from a specific version are docs/125 true limits. |
| `examples/cdk/local-resources/scripts/s3-versioning.sh` | L2 | S3 object versioning: a bucket whose template sets VersioningConfiguration=Enabled returns a distinct x-amz-version-id from each PutObject, CopyObject and CompleteMultipartUpload through the runner's S3 front, every version reads back by id through the AWS SDK, and ListObjectVersions reports them with one latest per key. The run's `--target` names only the version store, so the provider framework's untargeted user function also proves the deploy-time closure. | The pinned s3proxy implements no versioning (its filesystem backend has none: https://github.com/gaul/s3proxy/issues/74); the runner's S3 front stores the history, so a suspended-versioning bucket and a copy from a specific version are docs/125 true limits. |
| `examples/cdk/local-resources/scripts/backends-scoping.sh` | L2 | Shared-network endpoint scoping: two co-resident runs on one --shared-network each start their own moto and s3proxy, the injected endpoint names carry each run's scoped alias, both preflights resolve those aliases, and each run's function reads only its own store. | The two runs are processes on one host sharing a bridge; the aliases are scoped by --name-prefix, which co-resident runs must set distinctly. |
| `examples/cdk/local-resources/scripts/custom-resources.sh` | L2 | Served custom resources: the Custom::Trigger provider invokes its target through the local Lambda endpoint at start, the provider framework invokes its user function and returns its Data and physical id, the Custom::AWS handler creates an SES rule set on moto, the activation custom resource runs after the ensure its `DependsOn` names although its logical id sorts first, and the bucket auto-delete handler deletes a real object on its delete leg. | The provider handlers run in their real containers; the AWS SDK calls inside them reach the pinned moto, whose state is memory-only (docs/125 true limit). The two bridge resources prove the ordering rule and the framework's user function proves the deploy-time closure; both are template shapes, not emulated CloudFormation. |
| `examples/cdk/local-resources/scripts/inventory.sh` | L2 | Resource-type inventory: a real synth declares a Custom::Trigger, a provider-framework custom resource, a Custom::AWS SDK call, a bucket auto-delete handler, an SES receipt rule, and the deploy-time-only and MicroVM types; plan reports each as served, deploy-time-only with its docs/125 reason, or refused by name. | The reported types have no local runtime behavior (docs/125 true limit: deploy-time-only resources), and a MicroVM image is an AWS-only service with no emulator. |
| `examples/cdk/local-resources/scripts/ses-receipt.sh` | L2 | SES receipt rule: ses.receive injects one message at a recipient the derived rule accepts; the rule's S3 action writes the raw body under its prefix, and its Lambda action receives the documented received-message record (message id, headers, action, receipt timestamp, no body), which the handler reads back from the bucket. | The message is injected through the documented session operation, which stays available beside the real SMTP ingress. The S3 action's store is s3proxy. |
| `examples/cdk/local-iam/scripts/port-pinning.sh` | L2 | Declared ports: the HTTP API (index 0) is pinned to base+1 and the REST API (index 1) to base, both pinned listeners answer real signed calls at their declared ports, and the unpinned Function URL keeps base+2. | A pin reserves a slot inside the run's `--port-base` range; a port outside that range is refused rather than bound. |
| `examples/cdk/local-iam/scripts/port-unpinned.sh` | L2 | Unpinned allocation: without `--port`, the same app keeps today's counter order exactly (httpv2 base, restv1 base+1, fnurl base+2). | The counter is per run; co-resident runs use distinct `--port-base` values. |
| `examples/cdk/local-iam/scripts/port-refusals.sh` | L2 | Named port refusals: a collision, a port outside the run's range, an unknown logical id and a pin without `--port-base` each exit non-zero with a message naming the cause before anything starts. | Validated at plan time from the derived surface; a port another process holds is reported by the bind, not by the allocator. |
| `examples/cdk/local-iam/scripts/co-residence-ca.sh` | L2 | Shared CA and per-run host names: two runs (auth.localhost and mcp.localhost) reuse one CA at `<shared-dir>/ca`, each leaf carries its own host and verifies against that CA, and both hosts answer over verified HTTPS. | The CA is a runner-generated local root; the trust is installed per client (the mounted bundle or the harness context), not in a system store. |
| `examples/cdk/local-iam/scripts/co-residence-iam.sh` | L2 | Cross-run co-residence: two apps run in two sessions on one shared Docker network and one shared CA with pinned ports; run A's function signs with run A's credential and calls run B's AWS_IAM route at https://mcp.localhost:<pinned>, and run B verifies it and resolves run A's role. | IAM policy evaluation is narrow (docs/127 W3-D1); the two runs are processes on one host sharing a directory and a bridge, not two deployments. |
| `examples/cdk/local-resources/scripts/mail-send-read.sh` | L2 | Local mail surface: STARTTLS to the SMTP ingress verifies the aux leaf, an outbound message is accepted, and the sink's HTTPS read API returns it with its recipient and body. | The sink is a digest-pinned local test server, not Migadu or SES; the SMTP ingress is the runner's listener because it must reach both the sink and the receipt rules. |
| `examples/cdk/local-resources/scripts/mail-receipt.sh` | L2 | Real SMTP ingress to the derived SES receipt rule: a message to ingress@local-resources.test runs the rule's S3 then Lambda actions with SES's received-message record (no body), and the sink's read API returns the same message. | The receipt record is built locally from the received SMTP message and verified against the SES event docs; the SMTP transport is local, not SES's. |
| `examples/cdk/local-mcp-auth-facade/handlers/go/main.go` | L2 | The facade app the refresh rows run: the runtime-bearer MCP tool surface, the facade's front channel, the example-only state/legacy/revocation routes, and the in-process upstream. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/seam-refusals.py` | L2 | The example-only `/_state*` test seam is gated, over real HTTP: four anonymous calls (state read, legacy seed that would mint a handle bound to live upstream material, family revocation, upstream-grant revocation) and one wrong-credential call are refused with 401 and disclose no state document or credential, the admin read returns the document, and the same client then completes the authorization-code + PKCE exchange and one refresh. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. The row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/rotation-chain.py` | L2 | Rotation chain: four generations of one family over real HTTP, one upstream rotation per refresh, the last access token initializing the MCP transport. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/stale-predecessor.py` | L2 | The lab pattern: a predecessor presented past its grace window is served fresh credentials by rotating the family's live head; the family stays live and one upstream rotation happens. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/concurrent-refresh.py` | L2 | Two processes refresh one handle at the same time: both are served, exactly one upstream rotation happens, and the family keeps one successor. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/restart-mid-chain.py` | L2 | A client restarts holding the predecessor: the stored successor body is replayed without a second upstream call and the session continues from it. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/retry-storm.py` | L2 | Twelve identical presentations of a dead predecessor: all served, the re-armed window costs one upstream rotation, the family stays live. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/genuine-replay.py` | L2 | A replayed authorization code revokes its family, and the family's handle then answers 400 invalid_grant with no credentials — the token endpoint's re-authorize signal. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/legacy-continuity.py` | L2 | A family-less pre-policy record is adopted in code onto a generation-1 family root, which the next refresh rotates to generation 2. | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |
| `examples/cdk/local-mcp-auth-facade/scripts/replay_lib.py` | L2 | Shared replay client and assertions for the seven sequences (discovery, DCR, PKCE authorize chain, code exchange, refresh, state document). | The upstream authorization server is the example's own in-process OAuth 2.1 implementation (no local OIDC provider path ships with the runner); an application harness that pins this release proves the full authorization-server path, not this row. Each row runs one container on this host, not a deployment. |

### I rows

| Row | Class | How it is verified | Fail-closed reason |
| --- | --- | --- | --- |
| `examples/cdk/hello-world/bin/apptheory-hello-world.ts`, `examples/cdk/codebuild-job-runner/bin/app.ts`, `examples/cdk/import-pipeline/bin/app.ts`, `examples/cdk/kinesis-cloudwatch-logs/bin/app.ts`, `examples/cdk/lambda-packaging/bin/app.ts`, `examples/cdk/lambda-role/bin/app.ts`, `examples/cdk/lesser-parity/bin/app.ts`, `examples/cdk/local-mcp-auth-facade/bin/local-mcp-auth-facade.ts`, `examples/cdk/microvm-controller/bin/app.ts`, `examples/cdk/multilang/bin/apptheory-multilang.ts`, `examples/cdk/protected-public-api-http/bin/protected-public-api-http.ts`, `examples/cdk/protected-public-api-rest/bin/protected-public-api-rest.ts`, `examples/cdk/restv1-router/bin/app.ts`, `examples/cdk/s3-vectors-semantic-search/bin/app.ts`, `examples/cdk/sqs-queue/bin/app.ts`, `examples/cdk/web-function/bin/app.ts`, `examples/cdk/web-function-python/bin/app.ts`, `examples/cdk/_shared/python-package-asset.mjs` | I | CDK app anchor for the synth row: every CDK example in the tree is synthesized and compared with its pinned template hash (plus focused construct assertions for the six once-uncovered examples, and an official Lambda runtime image invocation of the staged TypeScript and Python assets). The row also carries the one staging script every Python example's package is built by, which the harness self-tests drive directly. | Infrastructure-only: the CDK app entrypoint is synthesized and hash-checked by this row; it has no runtime process to serve, so it is never invoked. |

## Runtime API conformance

The `runtime-api-conformance` row (L2, `scripts/local/runtime_api_conformance.py`)
builds one handler set per language on the real, digest-pinned runtime images and
runs each case twice through the runner's own `invoke` path: once under the
image's Runtime Interface Emulator (`--rie`) and once under the runner's Lambda
Runtime API. It compares status, headers, body bytes, handler error type and
message, the timeout outcome and the initialization-failure outcome, and it
prints every remaining difference. Python is buffered only, because "Lambda
supports response streaming on Node.js managed runtimes. For other languages,
including Python, you can use a custom runtime with a custom Runtime API
integration"
([response streaming](https://docs.aws.amazon.com/lambda/latest/dg/configuration-response-streaming.html)).
The suite is described in
[the runner guide](/examples/local-runner/#conformance-suite).

## The container daemon

The harness does not run on whichever Docker context the last session left
active on the host, and it does not fix that by changing the host's setting. It
selects exactly one daemon for the commands it starts, once per invocation, and
the selection is the runner's own: `scripts/local/docker_daemon.py` asks
`apptheory-local docker-profile`, so the harness and the runner cannot disagree
about which daemon the run uses.

The model is stated in full in
[the runner documentation](local-runner.md#the-container-daemon): discover the
registered `docker` contexts, an ambient `DOCKER_HOST` and the running `colima`
profiles; ask each daemon for its architecture instead of trusting a name;
select the one daemon of the architecture the proof needs (this host's native
architecture) and refuse -- with the table of what it saw -- when none or several
do; apply the selection per command; and say what was used.

What the harness does with it:

- it builds the local runner first (the runner is what answers), then runs
  `docker-profile` once and pins the endpoint in `DOCKER_HOST` for this process
  and for every lane's child environment, clearing `DOCKER_CONTEXT`,
  `DOCKER_TLS_VERIFY` and `DOCKER_CERT_PATH`;
- it prints the selection in the preflight block, so a run's transcript names the
  endpoint, the architecture that endpoint reported and how it was chosen;
- `verify-lambda-assets.py` and `runtime_api_conformance.py` make the same
  selection for their own children, so a container they start is on the same
  daemon as the row that asked for it;
- teardown (`make examples-local-down`) selects before it stops anything, so it
  addresses the containers this checkout started on the daemon that owns them;
- nothing mutates the host: no `docker context use`, no `colima start`, no
  `colima stop`, and no write outside the harness's own cache and run scratch.

A row that needs another architecture is not supported by pointing the harness
at another daemon: the rows run arm64 artifacts, the selection is the native
daemon, and an explicit selection that does not serve it is refused rather than
run under emulation.

## Preflight

The run stops before any example if:

- no container daemon of the architecture the rows need can be selected (see
  [The container daemon](#the-container-daemon)), and the refusal prints every
  daemon it looked at;
- DynamoDB Local is not listening and cannot be started from the profile (or,
  with `--external`, does not answer the leased port);
- a DynamoDB client built from the harness environment resolves to an empty
  endpoint (unresolved) or to any endpoint other than the profile's;
- the resolved credentials are not the static dummy keys;
- the example HTTP or auxiliary port is already in use;
- `ListTables` against the profile fails.

The preflight owns two separate budgets. Resolving the profile — region,
endpoint and credentials — is bounded by a short resolve guard, because it only
reads local configuration and must fail fast. Readiness is bounded by the
harness's own `-wait` budget instead, and that budget belongs to the
`ListTables` retry loop alone: it is derived from the command's context, so a
cancelled run still ends the wait, but the resolve guard cannot truncate it. A
recreated container accepts the port well before it answers `ListTables`, so
bounding the wait by the resolve guard would turn a healthy profile into a
resolution failure.

The profile's in-memory database is recreated when the harness owns the
container, so every run starts from an empty backend.

The runner rows do not share that container. `apptheory-local --backend dynamodb`
starts its own in-memory DynamoDB Local, from the same digest-pinned image, on
the run's private network. `--backend moto`, `--backend s3proxy` and
`--backend sqs` add the digest-pinned KMS/STS, S3 and ElasticMQ emulators and
provision the assembly's keys, buckets, tables and queues. The runner's
in-container preflight proves every endpoint answers and that no real AWS
hostname resolves. This keeps each runner row isolated from the host-side
examples.

`upload-assets.sh` is a real AWS CLI script and requires an AWS CLI on `PATH`.
The harness runs the host `aws`; it never installs or substitutes one. If `aws`
is missing or cannot start (for example a Homebrew `awscli` whose native library
no longer loads), the row **fails** with a named requirement error instead of
being skipped or reported as passing. The script, its flags and its AWS path are
unchanged.

## Built Lambda assets run in the official runtime

`scripts/verify-cdk-synth.sh` proves the templates are deterministic; it cannot
prove the deployed code starts. LOCAL-A0 found that the hello-world and
multilang TypeScript assets shipped only `ts/dist`, so the handlers failed at
init in a clean Lambda runtime with `ERR_MODULE_NOT_FOUND` for
`@theory-cloud/tabletheory-ts`.

The asset staging now vendors the TypeScript runtime's production dependency
closure (`npm ls --omit=dev --all --parseable`) next to the vendored `dist`, and
the `staged-asset.test.mjs` regression test stages the same tree without a
symlink. `scripts/local/verify-lambda-assets.py` then synthesizes the
hello-world TypeScript/Python stacks and both multilang assets (TypeScript and
Python), finds the asset directories, and invokes each one through the Runtime
Interface Emulator in `public.ecr.aws/lambda/nodejs:24` and
`public.ecr.aws/lambda/python:3.14`. The harness runs this proof as part of the
CDK row.

The script is runnable standalone on a fresh checkout:
`python3 scripts/local/verify-lambda-assets.py`. It requires a running Docker
daemon and installs the `cdk/` and `ts/` dependency trees with `npm ci` when
they are missing, the same prerequisite `scripts/verify-cdk-synth.sh`
provisions, so it does not fail with a bare module-resolution error. Use
`--keep` to inspect the synthesized assets.

The Python assets do not have the init failure: `apptheory` guards
`tabletheory_py` behind the jobs import, so the hello-world and multilang Python
handlers load and answer in the official Python image. The Python assets still
do not vendor `tabletheory_py`, so jobs and rate-limit paths are not available
in them; that is a named gap, not a passing check.

## CI

`.github/workflows/examples-local.yml` runs `make examples-local` with only a
DynamoDB Local service container on `8130` and no AWS secrets. The harness
supplies dummy credentials and `--external` keeps it from starting a second
container. The job does not need an AWS account, role or region. It also runs
`make verify-cdk-synth-location-independent`, which re-synthesizes the examples
from a copy under `$HOME` and requires every pinned hash to match again.

The job runs on `ubuntu-24.04-arm`: the hello-world Go function deploys an arm64
`provided.al2023` bootstrap, and the local runner runs the official image for
the function's declared architecture. On an amd64 host the same function fails
closed with a clear architecture error rather than silently emulating it. The
MCP handler rows build the real Go binaries for linux/arm64 and run them in the
same official runtime image; the moto, s3proxy and ElasticMQ rows start their
profile containers on the CI host's Docker daemon, and the MicroVM workload rows
run as host processes.

## Real MCP clients (local target, never CI)

The refresh policy exists for real clients, so the repository maintains a local
target that drives them:

```bash
make local-clients                      # codex, claude_code, kimi_code, vibe
make local-clients LOCAL_CLIENTS_ARGS="--clients codex,claude_code"
```

`scripts/local/local_clients.py` starts the MCP auth-facade example with a
30-second access-token lifetime, then gives each client its own home under
`$HOME/.cache/apptheory-local-clients/<run>/`, configures only the example's MCP
entry, and runs two tool prompts separated by a restart. It asserts, from the
app's own state document, that both tool calls succeeded, that refreshes were
served, that no refusal was rendered, and that the upstream never detected
refresh-token reuse. It then revokes the upstream grant and asserts the terminal
path: exactly one refresh, the `invalid_grant` answer, no retry loop and no tool
call. `--verify-401` adds the live-token comparison on a second app instance
with a long access-token lifetime, where the revoked family is presented by an
unexpired credential and the resource server's answer is recorded.

Vibe needs two extra pieces. Its login surface is the TUI's `/mcp login` (the
headless `vibe -p` mode refuses to start MCP OAuth), so the suite drives the TUI
in a PTY, lets the Rust TUI record the browser open in `VIBE_E2E_ACTION_LOG`
instead of launching a browser, and plays the browser against the local server
until Vibe's loopback callback reports success; every prompt is then a separate
`vibe -p` process, so the second call is both a refresh and a restart. And MCP
SDK 2.3.0 refreshes at `<origin>/token` whenever the process has no cached
authorization-server metadata (every restart), so the example mounts a small
`POST /token` compatibility route that resolves the presented handle's route and
re-dispatches to the facade's own token handler; see the example README.

Isolation rules:

- every home is created 0700 and deleted when the run ends (`--keep` retains it);
- the operator's real client homes are never modified and never read for MCP
  state: no MCP entry and no MCP OAuth store is copied;
- exactly one model-provider credential per client is carried into that client's
  isolated home (0600, deleted with the scratch). For Claude Code only the
  keychain item's `claudeAiOauth` subtree is carried — its `mcpOAuth` store is
  deliberately dropped; for Codex it is `auth.json`, which holds model auth only;
  for Kimi Code it is the provider/model settings parsed out of `config.toml`
  plus its credential file, never an `mcp_servers` entry;
- the credential is never printed;
- Vibe's MCP OAuth store is the one exception to home isolation: Vibe 3.0.4
  writes it with `/usr/bin/security` straight to the macOS Keychain
  (`vibe/utils/keyring.py`), bypassing the Python keyring library and any
  `PYTHON_KEYRING_BACKEND`. Under operator authorization the suite uses a
  dedicated server alias, `apptheory-local-clients`, checks that no
  `mcp-oauth:apptheory-local-clients:*` item exists before the run, deletes every
  prefixed item in a `finally` path that also runs on failure, timeout and
  Ctrl-C, and proves none remains. It never reads, modifies or deletes another
  keychain item, and never reads a secret value.

This target is not a CI job and not a harness row: CI must not depend on a
client binary. A profile that cannot be exercised for an environmental reason
(no model credential configured, no headless login surface) is reported
`BLOCKED` with the exact reason and is not counted as proof; a profile that acts
wrongly is a failure. A `BLOCKED` profile means the authoritative proof must come
from a real client against the real authorization server, which exercises the same
facade outside this host.

## Running more than one harness at once

Two harness runs on one host used to collide: they shared ports, a cookie jar, a
state directory and a CA, and nothing stopped a third from exhausting memory. A
**lane** is the unit of isolation and admission now. Everything two lanes could
otherwise share belongs to the lane, and a lane is admitted only if the container
engine can hold it beside the lanes already running.

The runner implements the mechanism and names no application. A harness decides
which roles it needs, what its stack reserves and how it is started.

```bash
# 1. Allocate the lane's own namespaces and print its record.
apptheory-local lane up --lane-id <id> --role <role> [--role <role>...]

# 2. Reserve the stack's claim on the engine and read the decision.
apptheory-local lane admit --lane-id <id> [--reserve-bytes <n>]

# 3. Bring the stack up inside the lane, one run per role, at the lane's own host
#    name. The name is the lane's, not the harness's: <role>.<lane>.localhost, for a
#    role the lane declared at step 1.
apptheory-local run --app <cdk-app-dir> --lane <id> --tls \
    --tls-host <role>.<lane>.localhost ...

# 4. Publish what serves each role, with the commit and tree of what serves it.
apptheory-local lane role publish --lane-id <id> --role <role> --port <n> \
    --commit <sha> --tree <sha>

# 5. When this harness stops its own run, withdraw its address. It is a later
#    process than the one that published, and it removes that one record only.
apptheory-local lane role withdraw --lane-id <id> --role <role> \
    --commit <sha> --tree <sha>

# 6. Resolve a role address, in its own lane only.
apptheory-local lane role resolve --lane-id <id> --role <role>

# 7. Before each command the lane runs, compare the daemon's identity.
apptheory-local lane check --lane-id <id>

# 8. Take the lane down: exactly what it started, and nothing else.
apptheory-local lane down --lane-id <id>
```

This is the sequence the examples harness runs for every row — `lane up`, `lane
admit --reserve-bytes <the row's declared reserve>`, the row with `--lane`, `lane
down` — so a reservation lasts exactly its row and an idle lane holds none (see
[Worker concurrency](#worker-concurrency)).

A run that died before it could tear itself down is removed by **the run's own
identity, never by the application's**: `apptheory-local down --app <cdk-app-dir>
--lane <id>` removes that lane's copy of the application — the containers,
networks and images carrying that run's `apptheory.local.run` label and the
lane's `apptheory.local.lane` marker — and reports the other runs it left alone.
`down` without a lane selection removes one run only when the engine holds
exactly one run of the application and that run is in no lane; with more than one
run it refuses by name, listing the runs and lanes it sees, and removes nothing,
because a lane owns every namespace two lanes could otherwise share (L1) and
teardown is one of them. The app-wide sweep is explicit: `down --all-runs` prints
every run of the application, lane by lane, with the plan's digest, and removes
nothing until `--direction <record>#<plan digest>` names a record carrying that
digest.

What the lane gives each run:

- one contiguous **port block**, so two lanes never bind the same listener;
- **host names** of the form `<role>.<lane>.localhost`, so a browser session in
  one lane cannot read a cookie set in another;
- its own **name prefix** and its own **state directory** — the shared directory a
  run is given, holding the CA and the IAM plane — so two lanes trust two CAs and
  two cookie jars;
- an **ownership marker**, so teardown removes exactly what the lane started.

`run --lane <id>` takes the lane's prefix, state directory, host names, host
mappings and marker, and refuses to start when the lane holds no live reservation
or when the daemon's identity differs from the lane's.

A run joined to a lane is **served at the lane's own host name**. `--tls-host`
accepts `<role>.<lane>.localhost` for a role the lane declared, `--tls-aux`
accepts another of them, and `--origin` and a declared origin domain name may
name one — so an application whose issuer, portal, API base, redirect URIs and
WebAuthn RP ID are `https` runs in a lane and is reached at the lane's name over
the lane's CA. The **public leaf names the `--tls-host` and the declared origin
domains only**: a name given to `--tls-aux` is not in it, and connecting to an
auxiliary name expecting the listener's certificate to verify fails. An auxiliary
service's certificate comes from that same CA with `tls leaf --lane-id <id>
--name <role>.<lane>.localhost`, and the container that must reach it loads that
leaf. This is measured, not assumed: a harness that published a role address at
an auxiliary name found its clients refusing the listener's certificate while the
same address answered under the auxiliary service's own leaf. So publish a role's
address at the `--tls-host` or a declared origin domain, never at an auxiliary
name.
A name of another lane, or a role the lane never declared, is refused naming both;
a multi-label `*.localhost` name outside a lane is refused exactly as before.
`plan` joins the lane too, so step 3 can be previewed with the same arguments and
reaches the same verdict.

A joining harness stops its own runs and then **withdraws its own address**: `lane
role withdraw` removes that one record, and only when it carries the commit and
tree the harness published, because the address names what serves it. It touches
nothing else — not the lane, its reservation, its port-block claim, or another
role's address — so a harness that joins a lane somebody else allocated does not
take the lane down. One role per port: a port in the lane's block serves one role
at a time, so a product whose front door and API share a listener gives one of
them another port in the block.

Nothing in any lane record is application-specific. The harness states its roles
and its reserve; the runner names no consumer.

### What a harness declares

- **Roles.** The roles its stack serves. Each becomes a host name and can carry a
  published address. A role is published in the lane that declared it and resolved
  only in that lane.
- **Its reserve.** What its stack needs, in bytes, from **one measurement it
  records in its own repository**. A declared reserve of zero is not a
  declaration and is refused. A harness that declares nothing gets the runner's
  default reserve: 512 MiB, the one memory figure AppTheory holds, measured on this
  repository's own examples harness and describing no application.
- **Its start and stop commands.** The runner runs only what the harness tells it.

### Admission, in one paragraph

A lane is admitted only if `usage + reserved by live other lanes + own reserve` is
at most `floor(0.75 x the engine's memory limit)`. The lane reserves first and then
re-reads every live record, giving up its own record when the total would pass the
fraction, so a race can only under-admit. The engine is identified by the `Id` the
daemon reports for itself, so two spellings of one daemon share one book. A dead
owner's record is ignored and left in place; a record that cannot be read counts as
the default reserve, is reported, and is never deleted — the runner prints one
manual remedy for one named record, and a person runs it after looking. Every
decision is printed with every number.

### Outside a lane

A `run` that is not part of an admitted lane reserves the runner's default before
it starts, because admission holds for every process that goes through the runner.
`plan`, `invoke` and `session` join the lane the run does. `down` takes the lane
selection to name the run it removes (see [Joining a lane](#joining-a-lane)), and
needs no live reservation to do it: a killed harness leaves a dead one, and the
objects its run left are exactly what `down` is for. `tls` and `docker-profile`
take no lane.

### Running a dependency at its derived revision

A harness that brings up a dependency should not carry a hand-maintained commit or
archive digest. Ask the runner for the revision when you collect:

```bash
apptheory-local input resolve --repository <owner>/<name> --into <fresh-dir> --json
```

It refuses a checkout whose effective `origin` is not one of the repository's two
canonical addresses, observes the head through the GitHub API alone, fetches
exactly that commit and materializes it into your fresh directory, reporting the
commit, the tree, the address used and the channel. If the API cannot answer, the
input is refused: there is no second channel, and no flag or environment variable
supplies a head.

Where an operating system does not resolve `*.localhost`, refuse to start a client
you cannot map, and say so. Never edit the host's hosts file.
