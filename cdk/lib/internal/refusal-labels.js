"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.REFUSAL_LABEL_MAX_LENGTH = exports.REFUSAL_LABEL_INVALID = exports.REFUSAL_LABEL_UNSPECIFIED = void 0;
exports.boundedRefusalLabel = boundedRefusalLabel;
exports.boundedRefusalLabels = boundedRefusalLabels;
/** Bounded label used when a refusal outcome omits a label. */
exports.REFUSAL_LABEL_UNSPECIFIED = "unspecified";
/** Bounded label used when a label cannot be a low-cardinality dimension. */
exports.REFUSAL_LABEL_INVALID = "invalid";
/** Maximum length of a refusal label, matching the runtime's bound. */
exports.REFUSAL_LABEL_MAX_LENGTH = 64;
/**
 * Normalizes one configured refusal label exactly as the runtime normalizes
 * `operation` and `reason`.
 *
 * The alphabet check runs before the length check, so a value outside the ASCII
 * alphabet is `invalid` regardless of whether the runtime measures length in
 * bytes, UTF-16 code units, or code points.
 */
function boundedRefusalLabel(value) {
    const label = String(value ?? "")
        .trim()
        .toLowerCase();
    if (!label)
        return exports.REFUSAL_LABEL_UNSPECIFIED;
    if (!/^[a-z0-9_.:-]+$/.test(label))
        return exports.REFUSAL_LABEL_INVALID;
    if (label.length > exports.REFUSAL_LABEL_MAX_LENGTH)
        return exports.REFUSAL_LABEL_INVALID;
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
function boundedRefusalLabels(input) {
    const seen = new Set();
    const out = [];
    for (const raw of input ?? []) {
        const value = boundedRefusalLabel(raw);
        if (seen.has(value))
            continue;
        seen.add(value);
        out.push(value);
    }
    return out;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVmdXNhbC1sYWJlbHMuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJyZWZ1c2FsLWxhYmVscy50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiO0FBQUE7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0dBdUJHOzs7QUFtQkgsa0RBUUM7QUFZRCxvREFVQztBQS9DRCwrREFBK0Q7QUFDbEQsUUFBQSx5QkFBeUIsR0FBRyxhQUFhLENBQUM7QUFFdkQsNkVBQTZFO0FBQ2hFLFFBQUEscUJBQXFCLEdBQUcsU0FBUyxDQUFDO0FBRS9DLHVFQUF1RTtBQUMxRCxRQUFBLHdCQUF3QixHQUFHLEVBQUUsQ0FBQztBQUUzQzs7Ozs7OztHQU9HO0FBQ0gsU0FBZ0IsbUJBQW1CLENBQUMsS0FBYztJQUNoRCxNQUFNLEtBQUssR0FBRyxNQUFNLENBQUMsS0FBSyxJQUFJLEVBQUUsQ0FBQztTQUM5QixJQUFJLEVBQUU7U0FDTixXQUFXLEVBQUUsQ0FBQztJQUNqQixJQUFJLENBQUMsS0FBSztRQUFFLE9BQU8saUNBQXlCLENBQUM7SUFDN0MsSUFBSSxDQUFDLGlCQUFpQixDQUFDLElBQUksQ0FBQyxLQUFLLENBQUM7UUFBRSxPQUFPLDZCQUFxQixDQUFDO0lBQ2pFLElBQUksS0FBSyxDQUFDLE1BQU0sR0FBRyxnQ0FBd0I7UUFBRSxPQUFPLDZCQUFxQixDQUFDO0lBQzFFLE9BQU8sS0FBSyxDQUFDO0FBQ2YsQ0FBQztBQUVEOzs7Ozs7Ozs7R0FTRztBQUNILFNBQWdCLG9CQUFvQixDQUFDLEtBQW9DO0lBQ3ZFLE1BQU0sSUFBSSxHQUFHLElBQUksR0FBRyxFQUFVLENBQUM7SUFDL0IsTUFBTSxHQUFHLEdBQWEsRUFBRSxDQUFDO0lBQ3pCLEtBQUssTUFBTSxHQUFHLElBQUksS0FBSyxJQUFJLEVBQUUsRUFBRSxDQUFDO1FBQzlCLE1BQU0sS0FBSyxHQUFHLG1CQUFtQixDQUFDLEdBQUcsQ0FBQyxDQUFDO1FBQ3ZDLElBQUksSUFBSSxDQUFDLEdBQUcsQ0FBQyxLQUFLLENBQUM7WUFBRSxTQUFTO1FBQzlCLElBQUksQ0FBQyxHQUFHLENBQUMsS0FBSyxDQUFDLENBQUM7UUFDaEIsR0FBRyxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQztJQUNsQixDQUFDO0lBQ0QsT0FBTyxHQUFHLENBQUM7QUFDYixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiLyoqXG4gKiBSZWZ1c2FsIGxhYmVsIGJvdW5kaW5nLCBtaXJyb3JlZCBmcm9tIHRoZSBydW50aW1lIHNvIGFuIGFsYXJtIHF1ZXJpZXMgdGhlXG4gKiBzZXJpZXMgdGhlIHJ1bnRpbWUgYWN0dWFsbHkgZW1pdHMuXG4gKlxuICogQSByZWZ1c2FsIG91dGNvbWUgaXMgcmVjb3JkZWQgdGhyb3VnaCBgUmVjb3JkUmVmdXNhbGAgKEdvKSwgYHJlY29yZFJlZnVzYWxgXG4gKiAoVHlwZVNjcmlwdCksIG9yIGByZWNvcmRfcmVmdXNhbGAgKFB5dGhvbiksIGFuZCBldmVyeSBydW50aW1lIGJvdW5kcyB0aGUgbGFiZWxcbiAqIGJlZm9yZSBpdCByZWFjaGVzIHRoZSBtZXRyaWM6IHN1cnJvdW5kaW5nIHdoaXRlc3BhY2UgaXMgdHJpbW1lZCwgdGhlIHZhbHVlIGlzXG4gKiBsb3dlcmNhc2VkLCBhbiBlbXB0eSB2YWx1ZSBiZWNvbWVzIGB1bnNwZWNpZmllZGAsIGFuZCBhIHZhbHVlIHRoYXQgY2FycmllcyBhXG4gKiBjaGFyYWN0ZXIgb3V0c2lkZSBgW2EtejAtOV8uOi1dYCBvciBydW5zIGxvbmdlciB0aGFuIDY0IGNoYXJhY3RlcnMgYmVjb21lc1xuICogYGludmFsaWRgLiBUaGUgYm91bmQgaXMgYSBydW50aW1lIHByb21pc2UsIGFuZCB0aGUgZG9jcyBzdGF0ZSBpdCBhcyBvbmVcbiAqIChgU3RhbGVfU2VxYCBhbmQgYHN0YWxlX3NlcWAgYXJlIG9uZSBzZXJpZXMpLlxuICpcbiAqIEFuIGFsYXJtIHRoYXQgZmlsdGVycyBvbiB0aGUgbGl0ZXJhbCB0aGUgYXBwbGljYXRpb24gZGVjbGFyZWQgaW5zdGVhZCBvZiB0aGVcbiAqIHZhbHVlIHRoZSBydW50aW1lIGVtaXRzIGlzIHRoZXJlZm9yZSBmaWx0ZXJpbmcgYSBzZXJpZXMgdGhhdCBkb2VzIG5vdCBleGlzdDpcbiAqIE1ldHJpY3MgSW5zaWdodHMgcmV0dXJucyBubyBkYXRhIGFuZCB0aGUgYWxhcm0gbmV2ZXIgZmlyZXMuIFRoaXMgbW9kdWxlIGlzIHRoZVxuICogY29uc3RydWN0J3MgY29weSBvZiB0aGF0IHJ1bGUsIHNvIHRoZSBmaWx0ZXIgYW5kIHRoZSBlbWlzc2lvbiBjb252ZXJnZS5cbiAqXG4gKiBUaGUgcnVudGltZSBpbXBsZW1lbnRhdGlvbiBpcyB0aGUgc291cmNlIG9mIHRydXRoXG4gKiAoYHRzL3NyYy9pbnRlcm5hbC9yZWZ1c2FsLW1ldHJpYy50c2AsIGBydW50aW1lL29ic2VydmFiaWxpdHkuZ29gLFxuICogYHB5L3NyYy9hcHB0aGVvcnkvX3JlZnVzYWwucHlgKS4gYGNkay90ZXN0L3JlZnVzYWwtbGFiZWwtYm91bmRzLnRlc3QuY2pzYFxuICogaG9sZHMgdGhpcyBjb3B5IHRvIHRoZSBydW50aW1lJ3Mgb3duIGZ1bmN0aW9uIG92ZXIgdGhlIHNhbWUgaW5wdXRzIGFuZCB0byB0aGVcbiAqIGVtaXR0ZWQgZGltZW5zaW9uIHZhbHVlcyBwaW5uZWQgYnkgdGhlIHNoYXJlZCBjb250cmFjdCBmaXh0dXJlcywgc28gdGhlIHR3b1xuICogY2Fubm90IGRyaWZ0IGFwYXJ0IHNpbGVudGx5LlxuICovXG5cbi8qKiBCb3VuZGVkIGxhYmVsIHVzZWQgd2hlbiBhIHJlZnVzYWwgb3V0Y29tZSBvbWl0cyBhIGxhYmVsLiAqL1xuZXhwb3J0IGNvbnN0IFJFRlVTQUxfTEFCRUxfVU5TUEVDSUZJRUQgPSBcInVuc3BlY2lmaWVkXCI7XG5cbi8qKiBCb3VuZGVkIGxhYmVsIHVzZWQgd2hlbiBhIGxhYmVsIGNhbm5vdCBiZSBhIGxvdy1jYXJkaW5hbGl0eSBkaW1lbnNpb24uICovXG5leHBvcnQgY29uc3QgUkVGVVNBTF9MQUJFTF9JTlZBTElEID0gXCJpbnZhbGlkXCI7XG5cbi8qKiBNYXhpbXVtIGxlbmd0aCBvZiBhIHJlZnVzYWwgbGFiZWwsIG1hdGNoaW5nIHRoZSBydW50aW1lJ3MgYm91bmQuICovXG5leHBvcnQgY29uc3QgUkVGVVNBTF9MQUJFTF9NQVhfTEVOR1RIID0gNjQ7XG5cbi8qKlxuICogTm9ybWFsaXplcyBvbmUgY29uZmlndXJlZCByZWZ1c2FsIGxhYmVsIGV4YWN0bHkgYXMgdGhlIHJ1bnRpbWUgbm9ybWFsaXplc1xuICogYG9wZXJhdGlvbmAgYW5kIGByZWFzb25gLlxuICpcbiAqIFRoZSBhbHBoYWJldCBjaGVjayBydW5zIGJlZm9yZSB0aGUgbGVuZ3RoIGNoZWNrLCBzbyBhIHZhbHVlIG91dHNpZGUgdGhlIEFTQ0lJXG4gKiBhbHBoYWJldCBpcyBgaW52YWxpZGAgcmVnYXJkbGVzcyBvZiB3aGV0aGVyIHRoZSBydW50aW1lIG1lYXN1cmVzIGxlbmd0aCBpblxuICogYnl0ZXMsIFVURi0xNiBjb2RlIHVuaXRzLCBvciBjb2RlIHBvaW50cy5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGJvdW5kZWRSZWZ1c2FsTGFiZWwodmFsdWU6IHVua25vd24pOiBzdHJpbmcge1xuICBjb25zdCBsYWJlbCA9IFN0cmluZyh2YWx1ZSA/PyBcIlwiKVxuICAgIC50cmltKClcbiAgICAudG9Mb3dlckNhc2UoKTtcbiAgaWYgKCFsYWJlbCkgcmV0dXJuIFJFRlVTQUxfTEFCRUxfVU5TUEVDSUZJRUQ7XG4gIGlmICghL15bYS16MC05Xy46LV0rJC8udGVzdChsYWJlbCkpIHJldHVybiBSRUZVU0FMX0xBQkVMX0lOVkFMSUQ7XG4gIGlmIChsYWJlbC5sZW5ndGggPiBSRUZVU0FMX0xBQkVMX01BWF9MRU5HVEgpIHJldHVybiBSRUZVU0FMX0xBQkVMX0lOVkFMSUQ7XG4gIHJldHVybiBsYWJlbDtcbn1cblxuLyoqXG4gKiBCb3VuZHMgYSBjb25maWd1cmVkIGxhYmVsIHNldDogZXZlcnkgdmFsdWUgaXMgYm91bmRlZCwgdGhlbiBkZS1kdXBsaWNhdGVkIGluXG4gKiBvcmRlci5cbiAqXG4gKiBBIGJsYW5rIGNvbmZpZ3VyZWQgdmFsdWUgYm91bmRzIHRvIGB1bnNwZWNpZmllZGAsIHdoaWNoIGlzIGEgcmVhbCBlbWl0dGVkXG4gKiBzZXJpZXMsIHJhdGhlciB0aGFuIGJlaW5nIGRyb3BwZWQuIERyb3BwaW5nIGl0IHdvdWxkIHJlbW92ZSB0aGUgZmlsdGVyIGFuZFxuICogd2lkZW4gdGhlIGFsYXJtIHRvIGV2ZXJ5IHZhbHVlIG9mIHRoYXQgZGltZW5zaW9uIOKAlCB0aGUgb3Bwb3NpdGUgb2Ygd2hhdCB0aGVcbiAqIGFwcGxpY2F0aW9uIGFza2VkIGZvci4gVmFsdWVzIHRoYXQgYm91bmQgdG8gdGhlIHNhbWUgbGFiZWwgY29sbGFwc2UgaW50byBvbmVcbiAqIGZpbHRlciwgYmVjYXVzZSB0aGV5IGFyZSBvbmUgc2VyaWVzIGF0IHRoZSBydW50aW1lLlxuICovXG5leHBvcnQgZnVuY3Rpb24gYm91bmRlZFJlZnVzYWxMYWJlbHMoaW5wdXQ6IHJlYWRvbmx5IHN0cmluZ1tdIHwgdW5kZWZpbmVkKTogc3RyaW5nW10ge1xuICBjb25zdCBzZWVuID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIGNvbnN0IG91dDogc3RyaW5nW10gPSBbXTtcbiAgZm9yIChjb25zdCByYXcgb2YgaW5wdXQgPz8gW10pIHtcbiAgICBjb25zdCB2YWx1ZSA9IGJvdW5kZWRSZWZ1c2FsTGFiZWwocmF3KTtcbiAgICBpZiAoc2Vlbi5oYXModmFsdWUpKSBjb250aW51ZTtcbiAgICBzZWVuLmFkZCh2YWx1ZSk7XG4gICAgb3V0LnB1c2godmFsdWUpO1xuICB9XG4gIHJldHVybiBvdXQ7XG59XG4iXX0=