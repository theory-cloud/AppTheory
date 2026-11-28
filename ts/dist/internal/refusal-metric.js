/**
 * Refusal-outcome metric vocabulary shared by the runtime, the first-party EMF
 * sink, and the CDK `AppTheoryRefusalAlarm` construct.
 *
 * A refusal outcome is a structured "which operation refused, and why" record
 * for the failure mode where an operation is refused before doing any work: a
 * producer refused for writing outside its type prefix or into an unknown
 * namespace, a consumer refused for a stale sequence. The refusal is correct
 * behavior — it is not an error and does not belong in the error envelope — but
 * a spike in it is an incident, so it is recorded as one bounded metric.
 */
/** Metric name recorded for one structured refusal outcome. */
export const REFUSAL_METRIC_NAME = "apptheory.refusal";
/** Bounded label used when a refusal outcome omits a label. */
export const REFUSAL_LABEL_UNSPECIFIED = "unspecified";
/** Bounded label used when a label cannot be a low-cardinality dimension. */
export const REFUSAL_LABEL_INVALID = "invalid";
/**
 * Maximum length of a refusal label. Reason codes and operation names are
 * declared constants in an application, so the bound is several times longer
 * than any legitimate value.
 */
export const REFUSAL_LABEL_MAX_LENGTH = 64;
/**
 * Normalizes one refusal label into a bounded dimension value.
 *
 * The alphabet check runs before the length check so the outcome is identical in
 * every runtime: a label outside the ASCII alphabet is `invalid` regardless of
 * whether the runtime measures length in bytes, UTF-16 code units, or code
 * points, and every ASCII label measures the same everywhere.
 */
export function boundedRefusalLabel(value) {
    const label = String(value ?? "")
        .trim()
        .toLowerCase();
    if (!label)
        return REFUSAL_LABEL_UNSPECIFIED;
    if (!/^[a-z0-9_.:-]+$/.test(label))
        return REFUSAL_LABEL_INVALID;
    if (label.length > REFUSAL_LABEL_MAX_LENGTH)
        return REFUSAL_LABEL_INVALID;
    return label;
}
/** Returns true when the metric name is the refusal metric. */
export function isRefusalMetricName(name) {
    return String(name ?? "").trim() === REFUSAL_METRIC_NAME;
}
//# sourceMappingURL=refusal-metric.js.map