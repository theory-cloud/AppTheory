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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVmdXNhbC1sYWJlbHMuanMiLCJzb3VyY2VzIjpbInJlZnVzYWwtbGFiZWxzLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7QUFBQTs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0F1Qkc7Ozs7O0FBRUgsK0RBQStEO0FBQ2xELFFBQUEseUJBQXlCLEdBQUcsYUFBYSxDQUFDO0FBRXZELDZFQUE2RTtBQUNoRSxRQUFBLHFCQUFxQixHQUFHLFNBQVMsQ0FBQztBQUUvQyx1RUFBdUU7QUFDMUQsUUFBQSx3QkFBd0IsR0FBRyxFQUFFLENBQUM7QUFFM0M7Ozs7Ozs7R0FPRztBQUNILDZCQUFvQyxLQUFjO0lBQ2hELE1BQU0sS0FBSyxHQUFHLE1BQU0sQ0FBQyxLQUFLLElBQUksRUFBRSxDQUFDO1NBQzlCLElBQUksRUFBRTtTQUNOLFdBQVcsRUFBRSxDQUFDO0lBQ2pCLElBQUksQ0FBQyxLQUFLO1FBQUUsT0FBTyxRQUFBLHlCQUF5QixDQUFDO0lBQzdDLElBQUksQ0FBQyxpQkFBaUIsQ0FBQyxJQUFJLENBQUMsS0FBSyxDQUFDO1FBQUUsT0FBTyxRQUFBLHFCQUFxQixDQUFDO0lBQ2pFLElBQUksS0FBSyxDQUFDLE1BQU0sR0FBRyxRQUFBLHdCQUF3QjtRQUFFLE9BQU8sUUFBQSxxQkFBcUIsQ0FBQztJQUMxRSxPQUFPLEtBQUssQ0FBQztBQUNmLENBQUM7QUFFRDs7Ozs7Ozs7O0dBU0c7QUFDSCw4QkFBcUMsS0FBb0M7SUFDdkUsTUFBTSxJQUFJLEdBQUcsSUFBSSxHQUFHLEVBQVUsQ0FBQztJQUMvQixNQUFNLEdBQUcsR0FBYSxFQUFFLENBQUM7SUFDekIsS0FBSyxNQUFNLEdBQUcsSUFBSSxLQUFLLElBQUksRUFBRSxFQUFFLENBQUM7UUFDOUIsTUFBTSxLQUFLLEdBQUcsbUJBQW1CLENBQUMsR0FBRyxDQUFDLENBQUM7UUFDdkMsSUFBSSxJQUFJLENBQUMsR0FBRyxDQUFDLEtBQUssQ0FBQztZQUFFLFNBQVM7UUFDOUIsSUFBSSxDQUFDLEdBQUcsQ0FBQyxLQUFLLENBQUMsQ0FBQztRQUNoQixHQUFHLENBQUMsSUFBSSxDQUFDLEtBQUssQ0FBQyxDQUFDO0lBQ2xCLENBQUM7SUFDRCxPQUFPLEdBQUcsQ0FBQztBQUNiLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyIvKipcbiAqIFJlZnVzYWwgbGFiZWwgYm91bmRpbmcsIG1pcnJvcmVkIGZyb20gdGhlIHJ1bnRpbWUgc28gYW4gYWxhcm0gcXVlcmllcyB0aGVcbiAqIHNlcmllcyB0aGUgcnVudGltZSBhY3R1YWxseSBlbWl0cy5cbiAqXG4gKiBBIHJlZnVzYWwgb3V0Y29tZSBpcyByZWNvcmRlZCB0aHJvdWdoIGBSZWNvcmRSZWZ1c2FsYCAoR28pLCBgcmVjb3JkUmVmdXNhbGBcbiAqIChUeXBlU2NyaXB0KSwgb3IgYHJlY29yZF9yZWZ1c2FsYCAoUHl0aG9uKSwgYW5kIGV2ZXJ5IHJ1bnRpbWUgYm91bmRzIHRoZSBsYWJlbFxuICogYmVmb3JlIGl0IHJlYWNoZXMgdGhlIG1ldHJpYzogc3Vycm91bmRpbmcgd2hpdGVzcGFjZSBpcyB0cmltbWVkLCB0aGUgdmFsdWUgaXNcbiAqIGxvd2VyY2FzZWQsIGFuIGVtcHR5IHZhbHVlIGJlY29tZXMgYHVuc3BlY2lmaWVkYCwgYW5kIGEgdmFsdWUgdGhhdCBjYXJyaWVzIGFcbiAqIGNoYXJhY3RlciBvdXRzaWRlIGBbYS16MC05Xy46LV1gIG9yIHJ1bnMgbG9uZ2VyIHRoYW4gNjQgY2hhcmFjdGVycyBiZWNvbWVzXG4gKiBgaW52YWxpZGAuIFRoZSBib3VuZCBpcyBhIHJ1bnRpbWUgcHJvbWlzZSwgYW5kIHRoZSBkb2NzIHN0YXRlIGl0IGFzIG9uZVxuICogKGBTdGFsZV9TZXFgIGFuZCBgc3RhbGVfc2VxYCBhcmUgb25lIHNlcmllcykuXG4gKlxuICogQW4gYWxhcm0gdGhhdCBmaWx0ZXJzIG9uIHRoZSBsaXRlcmFsIHRoZSBhcHBsaWNhdGlvbiBkZWNsYXJlZCBpbnN0ZWFkIG9mIHRoZVxuICogdmFsdWUgdGhlIHJ1bnRpbWUgZW1pdHMgaXMgdGhlcmVmb3JlIGZpbHRlcmluZyBhIHNlcmllcyB0aGF0IGRvZXMgbm90IGV4aXN0OlxuICogTWV0cmljcyBJbnNpZ2h0cyByZXR1cm5zIG5vIGRhdGEgYW5kIHRoZSBhbGFybSBuZXZlciBmaXJlcy4gVGhpcyBtb2R1bGUgaXMgdGhlXG4gKiBjb25zdHJ1Y3QncyBjb3B5IG9mIHRoYXQgcnVsZSwgc28gdGhlIGZpbHRlciBhbmQgdGhlIGVtaXNzaW9uIGNvbnZlcmdlLlxuICpcbiAqIFRoZSBydW50aW1lIGltcGxlbWVudGF0aW9uIGlzIHRoZSBzb3VyY2Ugb2YgdHJ1dGhcbiAqIChgdHMvc3JjL2ludGVybmFsL3JlZnVzYWwtbWV0cmljLnRzYCwgYHJ1bnRpbWUvb2JzZXJ2YWJpbGl0eS5nb2AsXG4gKiBgcHkvc3JjL2FwcHRoZW9yeS9fcmVmdXNhbC5weWApLiBgY2RrL3Rlc3QvcmVmdXNhbC1sYWJlbC1ib3VuZHMudGVzdC5janNgXG4gKiBob2xkcyB0aGlzIGNvcHkgdG8gdGhlIHJ1bnRpbWUncyBvd24gZnVuY3Rpb24gb3ZlciB0aGUgc2FtZSBpbnB1dHMgYW5kIHRvIHRoZVxuICogZW1pdHRlZCBkaW1lbnNpb24gdmFsdWVzIHBpbm5lZCBieSB0aGUgc2hhcmVkIGNvbnRyYWN0IGZpeHR1cmVzLCBzbyB0aGUgdHdvXG4gKiBjYW5ub3QgZHJpZnQgYXBhcnQgc2lsZW50bHkuXG4gKi9cblxuLyoqIEJvdW5kZWQgbGFiZWwgdXNlZCB3aGVuIGEgcmVmdXNhbCBvdXRjb21lIG9taXRzIGEgbGFiZWwuICovXG5leHBvcnQgY29uc3QgUkVGVVNBTF9MQUJFTF9VTlNQRUNJRklFRCA9IFwidW5zcGVjaWZpZWRcIjtcblxuLyoqIEJvdW5kZWQgbGFiZWwgdXNlZCB3aGVuIGEgbGFiZWwgY2Fubm90IGJlIGEgbG93LWNhcmRpbmFsaXR5IGRpbWVuc2lvbi4gKi9cbmV4cG9ydCBjb25zdCBSRUZVU0FMX0xBQkVMX0lOVkFMSUQgPSBcImludmFsaWRcIjtcblxuLyoqIE1heGltdW0gbGVuZ3RoIG9mIGEgcmVmdXNhbCBsYWJlbCwgbWF0Y2hpbmcgdGhlIHJ1bnRpbWUncyBib3VuZC4gKi9cbmV4cG9ydCBjb25zdCBSRUZVU0FMX0xBQkVMX01BWF9MRU5HVEggPSA2NDtcblxuLyoqXG4gKiBOb3JtYWxpemVzIG9uZSBjb25maWd1cmVkIHJlZnVzYWwgbGFiZWwgZXhhY3RseSBhcyB0aGUgcnVudGltZSBub3JtYWxpemVzXG4gKiBgb3BlcmF0aW9uYCBhbmQgYHJlYXNvbmAuXG4gKlxuICogVGhlIGFscGhhYmV0IGNoZWNrIHJ1bnMgYmVmb3JlIHRoZSBsZW5ndGggY2hlY2ssIHNvIGEgdmFsdWUgb3V0c2lkZSB0aGUgQVNDSUlcbiAqIGFscGhhYmV0IGlzIGBpbnZhbGlkYCByZWdhcmRsZXNzIG9mIHdoZXRoZXIgdGhlIHJ1bnRpbWUgbWVhc3VyZXMgbGVuZ3RoIGluXG4gKiBieXRlcywgVVRGLTE2IGNvZGUgdW5pdHMsIG9yIGNvZGUgcG9pbnRzLlxuICovXG5leHBvcnQgZnVuY3Rpb24gYm91bmRlZFJlZnVzYWxMYWJlbCh2YWx1ZTogdW5rbm93bik6IHN0cmluZyB7XG4gIGNvbnN0IGxhYmVsID0gU3RyaW5nKHZhbHVlID8/IFwiXCIpXG4gICAgLnRyaW0oKVxuICAgIC50b0xvd2VyQ2FzZSgpO1xuICBpZiAoIWxhYmVsKSByZXR1cm4gUkVGVVNBTF9MQUJFTF9VTlNQRUNJRklFRDtcbiAgaWYgKCEvXlthLXowLTlfLjotXSskLy50ZXN0KGxhYmVsKSkgcmV0dXJuIFJFRlVTQUxfTEFCRUxfSU5WQUxJRDtcbiAgaWYgKGxhYmVsLmxlbmd0aCA+IFJFRlVTQUxfTEFCRUxfTUFYX0xFTkdUSCkgcmV0dXJuIFJFRlVTQUxfTEFCRUxfSU5WQUxJRDtcbiAgcmV0dXJuIGxhYmVsO1xufVxuXG4vKipcbiAqIEJvdW5kcyBhIGNvbmZpZ3VyZWQgbGFiZWwgc2V0OiBldmVyeSB2YWx1ZSBpcyBib3VuZGVkLCB0aGVuIGRlLWR1cGxpY2F0ZWQgaW5cbiAqIG9yZGVyLlxuICpcbiAqIEEgYmxhbmsgY29uZmlndXJlZCB2YWx1ZSBib3VuZHMgdG8gYHVuc3BlY2lmaWVkYCwgd2hpY2ggaXMgYSByZWFsIGVtaXR0ZWRcbiAqIHNlcmllcywgcmF0aGVyIHRoYW4gYmVpbmcgZHJvcHBlZC4gRHJvcHBpbmcgaXQgd291bGQgcmVtb3ZlIHRoZSBmaWx0ZXIgYW5kXG4gKiB3aWRlbiB0aGUgYWxhcm0gdG8gZXZlcnkgdmFsdWUgb2YgdGhhdCBkaW1lbnNpb24g4oCUIHRoZSBvcHBvc2l0ZSBvZiB3aGF0IHRoZVxuICogYXBwbGljYXRpb24gYXNrZWQgZm9yLiBWYWx1ZXMgdGhhdCBib3VuZCB0byB0aGUgc2FtZSBsYWJlbCBjb2xsYXBzZSBpbnRvIG9uZVxuICogZmlsdGVyLCBiZWNhdXNlIHRoZXkgYXJlIG9uZSBzZXJpZXMgYXQgdGhlIHJ1bnRpbWUuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBib3VuZGVkUmVmdXNhbExhYmVscyhpbnB1dDogcmVhZG9ubHkgc3RyaW5nW10gfCB1bmRlZmluZWQpOiBzdHJpbmdbXSB7XG4gIGNvbnN0IHNlZW4gPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgY29uc3Qgb3V0OiBzdHJpbmdbXSA9IFtdO1xuICBmb3IgKGNvbnN0IHJhdyBvZiBpbnB1dCA/PyBbXSkge1xuICAgIGNvbnN0IHZhbHVlID0gYm91bmRlZFJlZnVzYWxMYWJlbChyYXcpO1xuICAgIGlmIChzZWVuLmhhcyh2YWx1ZSkpIGNvbnRpbnVlO1xuICAgIHNlZW4uYWRkKHZhbHVlKTtcbiAgICBvdXQucHVzaCh2YWx1ZSk7XG4gIH1cbiAgcmV0dXJuIG91dDtcbn1cbiJdfQ==