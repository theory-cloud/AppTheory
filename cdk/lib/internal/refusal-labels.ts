/**
 * Refusal label bounding, mirrored from the runtime so an alarm queries the
 * series the runtime actually emits.
 *
 * A refusal outcome is recorded through `RecordRefusal` (Go), `recordRefusal`
 * (TypeScript), or `record_refusal` (Python), and every runtime bounds the label
 * before it reaches the metric: surrounding whitespace is trimmed, the value is
 * lowercased, an empty value becomes `unspecified`, and a value that carries a
 * character outside `[a-z0-9_.:-]` or runs longer than 64 characters becomes
 * `invalid`. The bound is a runtime promise, and the docs state it as one
 * (`Stale_Seq` and `stale_seq` are one series).
 *
 * An alarm that filters on the literal the application declared instead of the
 * value the runtime emits is therefore filtering a series that does not exist:
 * Metrics Insights returns no data and the alarm never fires. This module is the
 * construct's copy of that rule, so the filter and the emission converge.
 *
 * The runtime implementation is the source of truth
 * (`ts/src/internal/refusal-metric.ts`, `runtime/observability.go`,
 * `py/src/apptheory/_refusal.py`). `cdk/test/refusal-label-bounds.test.cjs`
 * holds this copy to the runtime's own function over the same inputs and to the
 * emitted dimension values pinned by the shared contract fixtures, so the two
 * cannot drift apart silently.
 */

/** Bounded label used when a refusal outcome omits a label. */
export const REFUSAL_LABEL_UNSPECIFIED = "unspecified";

/** Bounded label used when a label cannot be a low-cardinality dimension. */
export const REFUSAL_LABEL_INVALID = "invalid";

/** Maximum length of a refusal label, matching the runtime's bound. */
export const REFUSAL_LABEL_MAX_LENGTH = 64;

/**
 * Normalizes one configured refusal label exactly as the runtime normalizes
 * `operation` and `reason`.
 *
 * The alphabet check runs before the length check, so a value outside the ASCII
 * alphabet is `invalid` regardless of whether the runtime measures length in
 * bytes, UTF-16 code units, or code points.
 */
export function boundedRefusalLabel(value: unknown): string {
  const label = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!label) return REFUSAL_LABEL_UNSPECIFIED;
  if (!/^[a-z0-9_.:-]+$/.test(label)) return REFUSAL_LABEL_INVALID;
  if (label.length > REFUSAL_LABEL_MAX_LENGTH) return REFUSAL_LABEL_INVALID;
  return label;
}

/**
 * Bounds a configured label set: every value is bounded, then de-duplicated in
 * order.
 *
 * A blank configured value bounds to `unspecified`, which is a real emitted
 * series, rather than being dropped. Dropping it would remove the filter and
 * widen the alarm to every value of that dimension — the opposite of what the
 * application asked for. Values that bound to the same label collapse into one
 * filter, because they are one series at the runtime.
 */
export function boundedRefusalLabels(input: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input ?? []) {
    const value = boundedRefusalLabel(raw);
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}
