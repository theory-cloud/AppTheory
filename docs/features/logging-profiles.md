---
title: Logging Profiles
---

# Logging profiles

AppTheory logging profiles are the single contract path for profile-backed structured JSON logs across Go,
TypeScript, and Python. A profile is not an alternate logger framework and it is not alert delivery. It is a portable
`apptheory.logging/v1` configuration that tells the AppTheory logger and observability hooks how to validate, enrich,
sanitize, and encode log records so downstream systems can consume them consistently.

Use logging profiles when a service needs stable CloudWatch JSON output, deterministic alert fingerprints, or
cross-language parity for request, job, and error log fields. Do not add per-service middleware bypasses or raw SDK log
emitters for those concerns; grow the profile contract and fixtures instead.

Profiles sit on top of the shipped [P2 observability hook surface](./observability.md). They encode and validate log
records; they do not replace the P2 hook path, run a full OpenTelemetry SDK, create dashboards, or deliver alerts.

This page is about record encoding. The infrastructure profile that decides which log groups exist and which sources
cloud-keeper may read is a different switch on the naming context; see
[Standard logging and Keeper visibility](./logging-and-visibility.md).

## Built-in profiles

The built-in catalog is fixture-backed and sorted canonically:

- `paytheory-alert-v1` — JSON profile for operational alerting and investigation fields used by Pay Theory services.
- `cloudwatch-json` — minimal JSON profile with `timestamp`, `level`, and `message` required.
- `legacy` — JSON profile that keeps legacy `timestamp` / `level` / `message` field names.
- `local-dev` — JSON profile with uppercase local levels for developer output.

The catalog is exposed in each runtime:

- Go: `observability.BuiltInLoggingProfileNames()` and `observability.LoggingProfileCatalog()`
- TypeScript: `builtInLoggingProfileNames()` and `loggingProfileCatalog()`
- Python: `built_in_logging_profile_names()` and `logging_profile_catalog()`

Unknown profiles, unsupported encodings, unsupported output fields, and unknown JSON configuration options fail closed
with validation errors. AppTheory does not silently fall back to a different profile.

## Schema fields

Logging profile configs use `schema_version: "apptheory.logging/v1"` and these top-level fields:

| Field | Purpose |
|---|---|
| `profile` | Built-in profile name. |
| `encoding` | Output format and canonical timestamp / level / message field names. Only JSON is supported. |
| `levels` | Optional mapping from AppTheory levels (`debug`, `info`, `warn`, `error`) to emitted values. |
| `required_fields` | Fields that must be present after encoding and enrichment; missing fields make emission fail closed. |
| `recommended_fields` | Portable fields downstream tooling should expect when the caller can provide them. |
| `field_map` | Mapping from canonical AppTheory fields to profile-specific output fields. |
| `enrichment.static` | Literal values or `${ENV_NAME}` substitutions owned by the service configuration. |
| `enrichment.context` | Runtime context sources such as `request.request_id`, `request.tenant_id`, `request.route`, and `job.name`. |
| `error_capture` | Error type/code capture plus optional stack trace and `sha256:` stack hash fields. |
| `sanitization` | Contract metadata that records the profile's sanitized logging expectation. |
| `alerting_hints` | Fingerprint and Keeper lookup field hints for downstream systems. AppTheory does not send alerts. |

Supported context sources are intentionally finite: request ID, tenant ID, user ID, trace ID, span ID, correlation ID,
route, method, path, status, and job name. If a service needs another portable context source, add it to the contract
and fixtures before relying on it.

## Field types fail closed

The JSON decoder validates the declared type of every known field in all three runtimes (Go, TypeScript, and Python),
not only the option names. Scalar fields (`schema_version`, `profile`, `encoding.*`, `error_capture.stack_trace_field`
/ `stack_hash_field` / `stack_hash_algorithm`, `sanitization.notes`) must be JSON strings; `error_capture.include_*`
and `sanitization.existing_sanitized_logging` must be JSON booleans; `required_fields`, `recommended_fields`,
`alerting_hints.fingerprint_fields` / `keeper_lookup_fields`, and the `levels`, `field_map`, `enrichment.static`, and
`enrichment.context` maps must hold strings.

A composite or wrong-type value in one of those slots (for example `levels: {"info": ["INFO"]}`,
`error_capture: {"include_stack_trace": "false"}`, or `enrichment: {"static": {"service": ["api"]}}`) fails closed with
a per-field validation error rather than being silently string- or boolean-coerced. Profiles that previously passed
only because a malformed value was coerced now fail closed; well-formed profiles are unaffected.

## Ownership boundary

AppTheory owns:

- the `apptheory.logging/v1` schema and validation rules;
- built-in profile defaults;
- JSON encoding, level mapping, field mapping, and required-field checks;
- request/job/error context projection from observability hooks;
- sanitization of log messages and structured fields;
- cross-language contract fixtures.

The application owns:

- choosing one profile/config for the service;
- setting static environment values such as `SERVICE_NAME`, `STAGE`, `PARTNER`, `AWS_REGION`, and account metadata;
- adding service-safe fields with `WithField` / `withField` / `with_field`;
- deciding whether stack traces are appropriate for its data boundary;
- routing CloudWatch logs to alarms, Slack, incident tooling, or Keeper outside AppTheory.

This boundary is important: `paytheory-alert-v1` emits JSON fields and alerting hints, but AppTheory does not contain
Slack routing, alert destinations, or incident escalation policy.

## Go: select `paytheory-alert-v1`

Select the profile once during application construction and pass the generated hooks to the normal P2 observability
slot:

```go
package main

import (
	"log"

	"github.com/theory-cloud/apptheory/v7/pkg/observability"
	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
)

func buildApp() *apptheory.App {
	profile, err := observability.DefaultLoggingProfile(observability.LoggingProfilePayTheoryAlertV1)
	if err != nil {
		log.Fatalf("logging profile: %v", err)
	}

	hooks, logger, err := observability.HooksFromProfileLogger(
		profile,
		observability.WithProfileEnvironment(map[string]string{
			"SERVICE_NAME":             "payments-api",
			"STAGE":                    "prod",
			"PARTNER":                  "pay-theory",
			"AWS_LAMBDA_FUNCTION_NAME": "payments-api-handler",
			"AWS_REGION":               "us-east-1",
			"SOURCE_ACCOUNT_ID":        "123456789012",
			"ACCOUNT_FAMILY":           "prod",
		}),
	)
	if err != nil {
		log.Fatalf("profile logger: %v", err)
	}

	logger.WithField("safe_component", "startup").Info("logger configured")
	return apptheory.New(apptheory.WithObservability(hooks))
}
```

The emitted record contains profile-owned fields such as `ts`, `level`, `message`, `service`, `stage`, `partner`,
`function`, and `aws_region`. Request fields such as `request_id`, `trace_id`, `correlation_id`, `route`, status,
duration, and `job_name` are populated when the runtime has that context. `trace_id` comes from AppTheory's inbound
trace extraction (`traceparent` first, then `X-Amzn-Trace-Id`); AppTheory does not start spans or export traces for the
profile logger. If any required `paytheory-alert-v1` field remains empty after static and context enrichment, the
profile logger records an error instead of emitting a partial profile record.

## TypeScript and Python parity

The same profile contract is available in the TypeScript and Python runtimes:

```ts
import {
  LOGGING_PROFILE_PAYTHEORY_ALERT_V1,
  createApp,
  defaultLoggingProfile,
  hooksFromProfileLogger,
} from "@theory-cloud/apptheory";

const profile = defaultLoggingProfile(LOGGING_PROFILE_PAYTHEORY_ALERT_V1);
const { hooks, logger } = hooksFromProfileLogger(profile, {
  environment: {
    SERVICE_NAME: "payments-api",
    STAGE: "prod",
    PARTNER: "pay-theory",
    AWS_LAMBDA_FUNCTION_NAME: "payments-api-handler",
    AWS_REGION: "us-east-1",
    SOURCE_ACCOUNT_ID: "123456789012",
    ACCOUNT_FAMILY: "prod",
  },
});

logger.withField("safe_component", "startup").info("logger configured");
const app = createApp({ observability: hooks });
```

```py
from apptheory import (
    LOGGING_PROFILE_PAYTHEORY_ALERT_V1,
    create_app,
    default_logging_profile,
    hooks_from_profile_logger,
)

profile = default_logging_profile(LOGGING_PROFILE_PAYTHEORY_ALERT_V1)
hooks, logger = hooks_from_profile_logger(
    profile,
    environment={
        "SERVICE_NAME": "payments-api",
        "STAGE": "prod",
        "PARTNER": "pay-theory",
        "AWS_LAMBDA_FUNCTION_NAME": "payments-api-handler",
        "AWS_REGION": "us-east-1",
        "SOURCE_ACCOUNT_ID": "123456789012",
        "ACCOUNT_FAMILY": "prod",
    },
)

logger.with_field("safe_component", "startup").info("logger configured")
app = create_app(observability=hooks)
```

Keep runtime-specific examples mechanically equivalent. If one runtime needs a new profile field, context source, or
encoding behavior, add the fixture first and implement all three runtimes to match.

## Sanitized logging expectations

Logging profiles build on AppTheory's sanitization surface. Messages are normalized with log-string sanitization, and
structured fields are passed through the runtime sanitizer before they are written. Profile-owned fields win over caller
fields, so a caller cannot override `level`, `message`, `request_id`, or other fields already set by encoding and
enrichment.

Guidelines:

1. Prefer structured safe fields over raw payload dumps.
2. Prefix service-only diagnostic fields with `safe_` when they are not part of the portable field list.
3. Sanitize JSON or XML payloads before logging them; see [Sanitization](./sanitization.md).
4. Treat stack traces as operational diagnostics. Do not put request bodies, tokens, PANs, or other sensitive values in
   error messages or stack frames.
5. Do not bypass the profile logger with direct `fmt.Println`, `console.log`, or `print` calls for production events.

## Logger statistics: retention is not failure

The Go `ProfileLogger` keeps two counters that are easy to confuse, and they mean
different things on purpose:

| `LoggerStats` field | What it counts |
| --- | --- |
| `EntriesLogged` | Entries that were encoded and written successfully. |
| `EntriesDropped` | Derived as `max(0, EntriesLogged - retained history entries)` — how many successful writes are no longer in the bounded 1,024-entry ring, **not** a direct eviction counter. Under failed-write interleaving a marshal or writer failure also appends to the ring before the write fails without raising `EntriesLogged` (an encode failure returns before the ring and evicts nothing), so it can evict history while `EntriesDropped` stays unchanged (clamped at 0). The writer still received every successful line. |
| `ErrorCount` | Failed writes — an encode/marshal error or a writer error — once per failed attempt. Monotonic and shared by the root logger and every scoped child. |
| `LastError` | The text of the most recent failure. It cannot distinguish repeated identical failures; `ErrorCount` can. |

When writes all succeed, a healthy service whose history is full reports a growing
`EntriesDropped` on every successful write — and under write failures `EntriesDropped`
can under-report ring evictions: **alert on `ErrorCount`, never on `EntriesDropped`.** Two identical writer
failures raise `ErrorCount` by two and keep one `LastError`; a later success leaves
`ErrorCount` where it is.

When a caller needs to attribute a failure to its own write — shared stats read before and
after a call cannot do that under concurrency — call `LogWithError`:

```go
if err := logger.LogWithError("error", "request failed", map[string]any{"safe_component": "api"}); err != nil {
	// This caller's own encode, marshal, or writer step failed. ErrorCount was already
	// incremented for it; the error is this call's, not a bystander goroutine's.
}
```

`LogWithError` returns `nil` for a caller whose own write succeeded — and for a closed or
nil logger, which attempts nothing — while `Debug`, `Info`, `Warn`, and `Error` keep their
one-way `StructuredLogger` shape. The shared `ErrorCount` and `LastError` are updated for
every failure either way.

`LogWithError` is deliberately a method on concrete `*ProfileLogger`, not on the
`StructuredLogger` interface, so adding it never breaks external interface
implementers. `WithTenantID` and the other scoped builders return `StructuredLogger`,
and their result holds a `*ProfileLogger`. A caller holding a `StructuredLogger`
reaches `LogWithError` with a type assertion:

```go
if pl, ok := logger.WithTenantID("tenant-a").(*ProfileLogger); ok {
	if err := pl.LogWithError("info", "scoped write"); err != nil {
		// This scoped call's own write failed.
	}
}
```
## Migration guidance

When migrating a service to logging profiles:

1. Choose the built-in profile instead of copying a service-local JSON encoder.
2. Set required static enrichment from deployment configuration. For `paytheory-alert-v1`, provide service, stage,
   partner, function, region, source account ID, and account family values.
3. Move per-request data into AppTheory request context or structured logger fields instead of building log maps by hand.
4. Keep alert destinations outside AppTheory. Wire CloudWatch subscriptions, alarms, Slack notifications, or Keeper
   lookups in the operations layer that consumes the JSON logs.
5. Run `make test` and, before merging a milestone PR, `make rubric`. If the emitted shape is contract-visible, update
   the logging profile fixtures and prove parity across Go, TypeScript, and Python.

For Lift migrations, replace ad hoc logger construction with `DefaultLoggingProfile(...)` /
`defaultLoggingProfile(...)` / `default_logging_profile(...)` and the profile observability hooks. Preserve any existing
sanitization policy until the service has verified that the profile output contains the operational fields it needs.
