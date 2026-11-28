"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppTheoryRefusalAlarm = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const cloudwatch = __importStar(require("aws-cdk-lib/aws-cloudwatch"));
const cloudwatchActions = __importStar(require("aws-cdk-lib/aws-cloudwatch-actions"));
const constructs_1 = require("constructs");
const metric_insights_1 = require("./internal/metric-insights");
/**
 * The EMF dimension tuple the runtime emits for a refusal outcome.
 *
 * This is the boundary that keeps refusal metrics low cardinality: a refusal
 * record carries the refusing operation and the reason code and nothing else, so
 * no tenant, request, record, or resource identifier is available to alarm on.
 */
const REFUSAL_SCHEMA_DIMENSIONS = ["service", "operation", "reason"];
/** The EMF metric the runtime emits for one refusal outcome. */
const REFUSAL_METRIC_NAME = "RefusalCount";
/**
 * Alarms when AppTheory refusal outcomes spike.
 *
 * An operation can be refused before it does any work — a producer refused for
 * writing outside its type prefix or into an unknown namespace, a consumer
 * refused for a stale sequence. The refusal is correct behavior, so it does not
 * appear in the error envelope and the request metrics do not move; the only
 * signal is the `apptheory.refusal` metric the runtime records through
 * `App.RecordRefusal` (Go), `App.recordRefusal` (TypeScript), or
 * `App.record_refusal` (Python) and the EMF sink emits.
 *
 * Constructing this construct is what creates the alarm. An application that
 * does not construct it has no refusal alarm, which keeps "refusals are not
 * expected" an explicit deployment decision rather than a default the framework
 * silently applies.
 *
 * @example
 * new AppTheoryRefusalAlarm(stack, "RefusalAlarm", {
 *   serviceName: "theorymcp-events",
 *   reasons: ["type_outside_prefix", "namespace_unknown", "stale_seq"],
 *   threshold: 1,
 *   period: Duration.minutes(5),
 *   alarmTopic: incidentTopic,
 * });
 */
class AppTheoryRefusalAlarm extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryRefusalAlarm", version: "7.5.0" };
    /** The metric the alarm evaluates. */
    refusals;
    /** The refusal alarm. */
    alarm;
    constructor(scope, id, props = {}) {
        super(scope, id);
        const namespace = (0, metric_insights_1.normalized)(props.metricNamespace, "AppTheory");
        const service = (0, metric_insights_1.normalized)(props.serviceName, "apptheory");
        const period = props.period ?? aws_cdk_lib_1.Duration.minutes(5);
        const filters = { service };
        const operations = cleanSet(props.operations);
        if (operations.length > 0) {
            filters.operation = operations;
        }
        const reasons = cleanSet(props.reasons);
        if (reasons.length > 0) {
            filters.reason = reasons;
        }
        this.refusals = new cloudwatch.MathExpression({
            expression: (0, metric_insights_1.metricInsightsQuery)(namespace, REFUSAL_SCHEMA_DIMENSIONS, REFUSAL_METRIC_NAME, "SUM", filters),
            label: REFUSAL_METRIC_NAME,
            period,
        });
        this.alarm = new cloudwatch.Alarm(this, "Alarm", {
            metric: this.refusals,
            threshold: props.threshold ?? 1,
            evaluationPeriods: props.evaluationPeriods ?? 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            alarmName: props.alarmName,
            alarmDescription: props.alarmDescription ??
                `AppTheory refusal outcomes for ${service} reached the configured threshold` +
                    (reasons.length > 0 ? ` (reasons: ${reasons.join(", ")})` : ""),
        });
        if (props.alarmTopic) {
            this.alarm.addAlarmAction(new cloudwatchActions.SnsAction(props.alarmTopic));
        }
    }
}
exports.AppTheoryRefusalAlarm = AppTheoryRefusalAlarm;
/**
 * Normalizes a configured label set: trimmed, de-duplicated, order preserved.
 *
 * A blank entry is dropped rather than emitted as an empty query literal, and a
 * duplicate is dropped rather than repeated in the query.
 */
function cleanSet(input) {
    const seen = new Set();
    const out = [];
    for (const raw of input ?? []) {
        const value = String(raw ?? "").trim();
        if (!value || seen.has(value))
            continue;
        seen.add(value);
        out.push(value);
    }
    return out;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVmdXNhbC1hbGFybS5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbInJlZnVzYWwtYWxhcm0udHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUF1QztBQUN2Qyx1RUFBeUQ7QUFDekQsc0ZBQXdFO0FBRXhFLDJDQUF1QztBQUV2QyxnRUFHb0M7QUFFcEM7Ozs7OztHQU1HO0FBQ0gsTUFBTSx5QkFBeUIsR0FBRyxDQUFDLFNBQVMsRUFBRSxXQUFXLEVBQUUsUUFBUSxDQUFVLENBQUM7QUFFOUUsZ0VBQWdFO0FBQ2hFLE1BQU0sbUJBQW1CLEdBQUcsY0FBYyxDQUFDO0FBd0YzQzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0dBd0JHO0FBQ0gsTUFBYSxxQkFBc0IsU0FBUSxzQkFBUzs7SUFDbEQsc0NBQXNDO0lBQ3RCLFFBQVEsQ0FBcUI7SUFFN0MseUJBQXlCO0lBQ1QsS0FBSyxDQUFtQjtJQUV4QyxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLFFBQW9DLEVBQUU7UUFDOUUsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixNQUFNLFNBQVMsR0FBRyxJQUFBLDRCQUFVLEVBQUMsS0FBSyxDQUFDLGVBQWUsRUFBRSxXQUFXLENBQUMsQ0FBQztRQUNqRSxNQUFNLE9BQU8sR0FBRyxJQUFBLDRCQUFVLEVBQUMsS0FBSyxDQUFDLFdBQVcsRUFBRSxXQUFXLENBQUMsQ0FBQztRQUMzRCxNQUFNLE1BQU0sR0FBRyxLQUFLLENBQUMsTUFBTSxJQUFJLHNCQUFRLENBQUMsT0FBTyxDQUFDLENBQUMsQ0FBQyxDQUFDO1FBRW5ELE1BQU0sT0FBTyxHQUErQyxFQUFFLE9BQU8sRUFBRSxDQUFDO1FBQ3hFLE1BQU0sVUFBVSxHQUFHLFFBQVEsQ0FBQyxLQUFLLENBQUMsVUFBVSxDQUFDLENBQUM7UUFDOUMsSUFBSSxVQUFVLENBQUMsTUFBTSxHQUFHLENBQUMsRUFBRSxDQUFDO1lBQzFCLE9BQU8sQ0FBQyxTQUFTLEdBQUcsVUFBVSxDQUFDO1FBQ2pDLENBQUM7UUFDRCxNQUFNLE9BQU8sR0FBRyxRQUFRLENBQUMsS0FBSyxDQUFDLE9BQU8sQ0FBQyxDQUFDO1FBQ3hDLElBQUksT0FBTyxDQUFDLE1BQU0sR0FBRyxDQUFDLEVBQUUsQ0FBQztZQUN2QixPQUFPLENBQUMsTUFBTSxHQUFHLE9BQU8sQ0FBQztRQUMzQixDQUFDO1FBRUQsSUFBSSxDQUFDLFFBQVEsR0FBRyxJQUFJLFVBQVUsQ0FBQyxjQUFjLENBQUM7WUFDNUMsVUFBVSxFQUFFLElBQUEscUNBQW1CLEVBQzdCLFNBQVMsRUFDVCx5QkFBeUIsRUFDekIsbUJBQW1CLEVBQ25CLEtBQUssRUFDTCxPQUFPLENBQ1I7WUFDRCxLQUFLLEVBQUUsbUJBQW1CO1lBQzFCLE1BQU07U0FDUCxDQUFDLENBQUM7UUFFSCxJQUFJLENBQUMsS0FBSyxHQUFHLElBQUksVUFBVSxDQUFDLEtBQUssQ0FBQyxJQUFJLEVBQUUsT0FBTyxFQUFFO1lBQy9DLE1BQU0sRUFBRSxJQUFJLENBQUMsUUFBUTtZQUNyQixTQUFTLEVBQUUsS0FBSyxDQUFDLFNBQVMsSUFBSSxDQUFDO1lBQy9CLGlCQUFpQixFQUFFLEtBQUssQ0FBQyxpQkFBaUIsSUFBSSxDQUFDO1lBQy9DLGtCQUFrQixFQUNoQixVQUFVLENBQUMsa0JBQWtCLENBQUMsa0NBQWtDO1lBQ2xFLGdCQUFnQixFQUFFLFVBQVUsQ0FBQyxnQkFBZ0IsQ0FBQyxhQUFhO1lBQzNELFNBQVMsRUFBRSxLQUFLLENBQUMsU0FBUztZQUMxQixnQkFBZ0IsRUFDZCxLQUFLLENBQUMsZ0JBQWdCO2dCQUN0QixrQ0FBa0MsT0FBTyxtQ0FBbUM7b0JBQzFFLENBQUMsT0FBTyxDQUFDLE1BQU0sR0FBRyxDQUFDLENBQUMsQ0FBQyxDQUFDLGNBQWMsT0FBTyxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUM7U0FDcEUsQ0FBQyxDQUFDO1FBRUgsSUFBSSxLQUFLLENBQUMsVUFBVSxFQUFFLENBQUM7WUFDckIsSUFBSSxDQUFDLEtBQUssQ0FBQyxjQUFjLENBQUMsSUFBSSxpQkFBaUIsQ0FBQyxTQUFTLENBQUMsS0FBSyxDQUFDLFVBQVUsQ0FBQyxDQUFDLENBQUM7UUFDL0UsQ0FBQztJQUNILENBQUM7O0FBckRILHNEQXNEQztBQUVEOzs7OztHQUtHO0FBQ0gsU0FBUyxRQUFRLENBQUMsS0FBMkI7SUFDM0MsTUFBTSxJQUFJLEdBQUcsSUFBSSxHQUFHLEVBQVUsQ0FBQztJQUMvQixNQUFNLEdBQUcsR0FBYSxFQUFFLENBQUM7SUFDekIsS0FBSyxNQUFNLEdBQUcsSUFBSSxLQUFLLElBQUksRUFBRSxFQUFFLENBQUM7UUFDOUIsTUFBTSxLQUFLLEdBQUcsTUFBTSxDQUFDLEdBQUcsSUFBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUN2QyxJQUFJLENBQUMsS0FBSyxJQUFJLElBQUksQ0FBQyxHQUFHLENBQUMsS0FBSyxDQUFDO1lBQUUsU0FBUztRQUN4QyxJQUFJLENBQUMsR0FBRyxDQUFDLEtBQUssQ0FBQyxDQUFDO1FBQ2hCLEdBQUcsQ0FBQyxJQUFJLENBQUMsS0FBSyxDQUFDLENBQUM7SUFDbEIsQ0FBQztJQUNELE9BQU8sR0FBRyxDQUFDO0FBQ2IsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IER1cmF0aW9uIH0gZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgKiBhcyBjbG91ZHdhdGNoIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2xvdWR3YXRjaFwiO1xuaW1wb3J0ICogYXMgY2xvdWR3YXRjaEFjdGlvbnMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1jbG91ZHdhdGNoLWFjdGlvbnNcIjtcbmltcG9ydCB0eXBlICogYXMgc25zIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtc25zXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG5pbXBvcnQge1xuICBtZXRyaWNJbnNpZ2h0c1F1ZXJ5LFxuICBub3JtYWxpemVkLFxufSBmcm9tIFwiLi9pbnRlcm5hbC9tZXRyaWMtaW5zaWdodHNcIjtcblxuLyoqXG4gKiBUaGUgRU1GIGRpbWVuc2lvbiB0dXBsZSB0aGUgcnVudGltZSBlbWl0cyBmb3IgYSByZWZ1c2FsIG91dGNvbWUuXG4gKlxuICogVGhpcyBpcyB0aGUgYm91bmRhcnkgdGhhdCBrZWVwcyByZWZ1c2FsIG1ldHJpY3MgbG93IGNhcmRpbmFsaXR5OiBhIHJlZnVzYWxcbiAqIHJlY29yZCBjYXJyaWVzIHRoZSByZWZ1c2luZyBvcGVyYXRpb24gYW5kIHRoZSByZWFzb24gY29kZSBhbmQgbm90aGluZyBlbHNlLCBzb1xuICogbm8gdGVuYW50LCByZXF1ZXN0LCByZWNvcmQsIG9yIHJlc291cmNlIGlkZW50aWZpZXIgaXMgYXZhaWxhYmxlIHRvIGFsYXJtIG9uLlxuICovXG5jb25zdCBSRUZVU0FMX1NDSEVNQV9ESU1FTlNJT05TID0gW1wic2VydmljZVwiLCBcIm9wZXJhdGlvblwiLCBcInJlYXNvblwiXSBhcyBjb25zdDtcblxuLyoqIFRoZSBFTUYgbWV0cmljIHRoZSBydW50aW1lIGVtaXRzIGZvciBvbmUgcmVmdXNhbCBvdXRjb21lLiAqL1xuY29uc3QgUkVGVVNBTF9NRVRSSUNfTkFNRSA9IFwiUmVmdXNhbENvdW50XCI7XG5cbi8qKlxuICogUHJvcGVydGllcyBmb3IgYW4gYWxhcm0gb3ZlciBBcHBUaGVvcnkgcmVmdXNhbCBvdXRjb21lcy5cbiAqXG4gKiBFdmVyeSB2YWx1ZSB0aGF0IHNoYXBlcyB0aGUgYWxhcm0g4oCUIHRoZSB0aHJlc2hvbGQsIHRoZSBwZXJpb2QsIGFuZCB0aGUgcmVhc29uXG4gKiBzZXQg4oCUIGlzIGEgY29uc3RydWN0IHByb3BlcnR5LCBzbyBpdCBpcyBjb25maWd1cmVkIGluIGNvZGUgb3IgaW4gc3RhZ2VcbiAqIGNvbmZpZ3VyYXRpb24gYW5kIHJldmlld2VkIGxpa2UgYW55IG90aGVyIGluZnJhc3RydWN0dXJlIGNoYW5nZS4gTm8gcGFydCBvZlxuICogdGhpcyBjb25zdHJ1Y3QgcmVhZHMgYW4gZW52aXJvbm1lbnQgdmFyaWFibGU6IGFuIG9wZXJhdG9yIGNhbm5vdCB3aWRlbixcbiAqIHNpbGVuY2UsIG9yIHJldHVuZSB0aGUgYWxhcm0gYXQgZGVwbG95IHRpbWUgd2l0aG91dCB0aGUgY2hhbmdlIGxhbmRpbmcgaW4gdGhlXG4gKiBzYW1lIHJldmlldyBhcyB0aGUgYXBwbGljYXRpb24uXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UmVmdXNhbEFsYXJtUHJvcHMge1xuICAvKipcbiAgICogQ2xvdWRXYXRjaCBtZXRyaWMgbmFtZXNwYWNlIGVtaXR0ZWQgYnkgQXBwVGhlb3J5IEVNRiBzaW5rcy5cbiAgICogQGRlZmF1bHQgXCJBcHBUaGVvcnlcIlxuICAgKi9cbiAgcmVhZG9ubHkgbWV0cmljTmFtZXNwYWNlPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBTZXJ2aWNlIGRpbWVuc2lvbiBlbWl0dGVkIGJ5IHRoZSBydW50aW1lLlxuICAgKiBAZGVmYXVsdCBcImFwcHRoZW9yeVwiXG4gICAqL1xuICByZWFkb25seSBzZXJ2aWNlTmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogT3BlcmF0aW9uIG5hbWVzIHRvIGFsYXJtIG9uLlxuICAgKlxuICAgKiBMZWF2ZSB1bnNldCB0byBhbGFybSBvbiBldmVyeSByZWZ1c2luZyBvcGVyYXRpb24sIHdoaWNoIGlzIHRoZSBkZWZhdWx0XG4gICAqIGJlY2F1c2UgYSByZWZ1c2FsIGlzIG5vdCBleHBlY3RlZCBhdCBhbGwuIFNldCBpdCB3aGVuIGFuIGFwcGxpY2F0aW9uIGhhcyBhblxuICAgKiBvcGVyYXRpb24gdGhhdCByZWZ1c2VzIGFzIHBhcnQgb2Ygbm9ybWFsIG9wZXJhdGlvbiBhbmQgc2hvdWxkIG5vdCBwYWdlLlxuICAgKiBAZGVmYXVsdCAtIGV2ZXJ5IG9wZXJhdGlvblxuICAgKi9cbiAgcmVhZG9ubHkgb3BlcmF0aW9ucz86IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBSZWFzb24gY29kZXMgdG8gYWxhcm0gb24uXG4gICAqXG4gICAqIFRoaXMgaXMgdGhlIGNvbnZlcmdlZCBkZWNsYXJhdGlvbiBvZiB3aGF0IHRoZSBhcHBsaWNhdGlvbiBjb25zaWRlcnMgYVxuICAgKiByZWZ1c2FsOiB0aGUgcnVudGltZSBib3VuZHMgYSBsYWJlbCdzIHNoYXBlIGJ1dCBjYW5ub3Qga25vdyB3aGV0aGVyIGFuXG4gICAqIGFwcGxpY2F0aW9uJ3MgdmFsdWUgaXMgc2VtYW50aWNhbGx5IGxvdyBjYXJkaW5hbGl0eSwgc28gdGhlIGFsYXJtIG5hbWVzIHRoZVxuICAgKiByZWFzb24gc2V0IGV4cGxpY2l0bHkuIEEgcmVhc29uIG91dHNpZGUgdGhlIHNldCBpcyBzdGlsbCByZWNvcmRlZCwgYW5kIHN0aWxsXG4gICAqIHZpc2libGUgb24gdGhlIEVNRiByZWNvcmQsIGJ1dCBkb2VzIG5vdCBicmVhY2ggdGhpcyBhbGFybS5cbiAgICogQGRlZmF1bHQgLSBldmVyeSByZWFzb25cbiAgICovXG4gIHJlYWRvbmx5IHJlYXNvbnM/OiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogTnVtYmVyIG9mIHJlZnVzYWxzIG92ZXIgdGhlIHBlcmlvZCB0aGF0IGJyZWFjaCB0aGUgYWxhcm0uXG4gICAqIEBkZWZhdWx0IDFcbiAgICovXG4gIHJlYWRvbmx5IHRocmVzaG9sZD86IG51bWJlcjtcblxuICAvKipcbiAgICogQWxhcm0gcGVyaW9kLlxuICAgKiBAZGVmYXVsdCBEdXJhdGlvbi5taW51dGVzKDUpXG4gICAqL1xuICByZWFkb25seSBwZXJpb2Q/OiBEdXJhdGlvbjtcblxuICAvKipcbiAgICogQWxhcm0gZXZhbHVhdGlvbiBwZXJpb2RzLlxuICAgKiBAZGVmYXVsdCAxXG4gICAqL1xuICByZWFkb25seSBldmFsdWF0aW9uUGVyaW9kcz86IG51bWJlcjtcblxuICAvKipcbiAgICogQWxhcm0gbmFtZS5cbiAgICogQGRlZmF1bHQgLSBnZW5lcmF0ZWQgYnkgQ2xvdWRGb3JtYXRpb25cbiAgICovXG4gIHJlYWRvbmx5IGFsYXJtTmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogQWxhcm0gZGVzY3JpcHRpb24uXG4gICAqIEBkZWZhdWx0IC0gYSBkZXNjcmlwdGlvbiBkZXJpdmVkIGZyb20gdGhlIGNvbmZpZ3VyZWQgcmVhc29uIHNldFxuICAgKi9cbiAgcmVhZG9ubHkgYWxhcm1EZXNjcmlwdGlvbj86IHN0cmluZztcblxuICAvKipcbiAgICogT3B0aW9uYWwgU05TIHRvcGljIHRoYXQgcmVjZWl2ZXMgdGhlIGFsYXJtIGFjdGlvbi5cbiAgICpcbiAgICogSW5jaWRlbnQgcm91dGluZyBpcyBkZXBsb3ltZW50IHBvbGljeSwgc28gdGhlIHRvcGljIGlzIHN1cHBsaWVkIGJ5IHRoZVxuICAgKiBhcHBsaWNhdGlvbiByYXRoZXIgdGhhbiBjcmVhdGVkIGhlcmUuIExlYXZlIGl0IHVuc2V0IHRvIHB1Ymxpc2ggdGhlIGFsYXJtXG4gICAqIHdpdGhvdXQgYW4gYWN0aW9uIGFuZCB3aXJlIHJvdXRpbmcgZWxzZXdoZXJlLlxuICAgKiBAZGVmYXVsdCAtIG5vIGFsYXJtIGFjdGlvblxuICAgKi9cbiAgcmVhZG9ubHkgYWxhcm1Ub3BpYz86IHNucy5JVG9waWM7XG59XG5cbi8qKlxuICogQWxhcm1zIHdoZW4gQXBwVGhlb3J5IHJlZnVzYWwgb3V0Y29tZXMgc3Bpa2UuXG4gKlxuICogQW4gb3BlcmF0aW9uIGNhbiBiZSByZWZ1c2VkIGJlZm9yZSBpdCBkb2VzIGFueSB3b3JrIOKAlCBhIHByb2R1Y2VyIHJlZnVzZWQgZm9yXG4gKiB3cml0aW5nIG91dHNpZGUgaXRzIHR5cGUgcHJlZml4IG9yIGludG8gYW4gdW5rbm93biBuYW1lc3BhY2UsIGEgY29uc3VtZXJcbiAqIHJlZnVzZWQgZm9yIGEgc3RhbGUgc2VxdWVuY2UuIFRoZSByZWZ1c2FsIGlzIGNvcnJlY3QgYmVoYXZpb3IsIHNvIGl0IGRvZXMgbm90XG4gKiBhcHBlYXIgaW4gdGhlIGVycm9yIGVudmVsb3BlIGFuZCB0aGUgcmVxdWVzdCBtZXRyaWNzIGRvIG5vdCBtb3ZlOyB0aGUgb25seVxuICogc2lnbmFsIGlzIHRoZSBgYXBwdGhlb3J5LnJlZnVzYWxgIG1ldHJpYyB0aGUgcnVudGltZSByZWNvcmRzIHRocm91Z2hcbiAqIGBBcHAuUmVjb3JkUmVmdXNhbGAgKEdvKSwgYEFwcC5yZWNvcmRSZWZ1c2FsYCAoVHlwZVNjcmlwdCksIG9yXG4gKiBgQXBwLnJlY29yZF9yZWZ1c2FsYCAoUHl0aG9uKSBhbmQgdGhlIEVNRiBzaW5rIGVtaXRzLlxuICpcbiAqIENvbnN0cnVjdGluZyB0aGlzIGNvbnN0cnVjdCBpcyB3aGF0IGNyZWF0ZXMgdGhlIGFsYXJtLiBBbiBhcHBsaWNhdGlvbiB0aGF0XG4gKiBkb2VzIG5vdCBjb25zdHJ1Y3QgaXQgaGFzIG5vIHJlZnVzYWwgYWxhcm0sIHdoaWNoIGtlZXBzIFwicmVmdXNhbHMgYXJlIG5vdFxuICogZXhwZWN0ZWRcIiBhbiBleHBsaWNpdCBkZXBsb3ltZW50IGRlY2lzaW9uIHJhdGhlciB0aGFuIGEgZGVmYXVsdCB0aGUgZnJhbWV3b3JrXG4gKiBzaWxlbnRseSBhcHBsaWVzLlxuICpcbiAqIEBleGFtcGxlXG4gKiBuZXcgQXBwVGhlb3J5UmVmdXNhbEFsYXJtKHN0YWNrLCBcIlJlZnVzYWxBbGFybVwiLCB7XG4gKiAgIHNlcnZpY2VOYW1lOiBcInRoZW9yeW1jcC1ldmVudHNcIixcbiAqICAgcmVhc29uczogW1widHlwZV9vdXRzaWRlX3ByZWZpeFwiLCBcIm5hbWVzcGFjZV91bmtub3duXCIsIFwic3RhbGVfc2VxXCJdLFxuICogICB0aHJlc2hvbGQ6IDEsXG4gKiAgIHBlcmlvZDogRHVyYXRpb24ubWludXRlcyg1KSxcbiAqICAgYWxhcm1Ub3BpYzogaW5jaWRlbnRUb3BpYyxcbiAqIH0pO1xuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5UmVmdXNhbEFsYXJtIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqIFRoZSBtZXRyaWMgdGhlIGFsYXJtIGV2YWx1YXRlcy4gKi9cbiAgcHVibGljIHJlYWRvbmx5IHJlZnVzYWxzOiBjbG91ZHdhdGNoLklNZXRyaWM7XG5cbiAgLyoqIFRoZSByZWZ1c2FsIGFsYXJtLiAqL1xuICBwdWJsaWMgcmVhZG9ubHkgYWxhcm06IGNsb3Vkd2F0Y2guQWxhcm07XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeVJlZnVzYWxBbGFybVByb3BzID0ge30pIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgY29uc3QgbmFtZXNwYWNlID0gbm9ybWFsaXplZChwcm9wcy5tZXRyaWNOYW1lc3BhY2UsIFwiQXBwVGhlb3J5XCIpO1xuICAgIGNvbnN0IHNlcnZpY2UgPSBub3JtYWxpemVkKHByb3BzLnNlcnZpY2VOYW1lLCBcImFwcHRoZW9yeVwiKTtcbiAgICBjb25zdCBwZXJpb2QgPSBwcm9wcy5wZXJpb2QgPz8gRHVyYXRpb24ubWludXRlcyg1KTtcblxuICAgIGNvbnN0IGZpbHRlcnM6IFJlY29yZDxzdHJpbmcsIHN0cmluZyB8IHJlYWRvbmx5IHN0cmluZ1tdPiA9IHsgc2VydmljZSB9O1xuICAgIGNvbnN0IG9wZXJhdGlvbnMgPSBjbGVhblNldChwcm9wcy5vcGVyYXRpb25zKTtcbiAgICBpZiAob3BlcmF0aW9ucy5sZW5ndGggPiAwKSB7XG4gICAgICBmaWx0ZXJzLm9wZXJhdGlvbiA9IG9wZXJhdGlvbnM7XG4gICAgfVxuICAgIGNvbnN0IHJlYXNvbnMgPSBjbGVhblNldChwcm9wcy5yZWFzb25zKTtcbiAgICBpZiAocmVhc29ucy5sZW5ndGggPiAwKSB7XG4gICAgICBmaWx0ZXJzLnJlYXNvbiA9IHJlYXNvbnM7XG4gICAgfVxuXG4gICAgdGhpcy5yZWZ1c2FscyA9IG5ldyBjbG91ZHdhdGNoLk1hdGhFeHByZXNzaW9uKHtcbiAgICAgIGV4cHJlc3Npb246IG1ldHJpY0luc2lnaHRzUXVlcnkoXG4gICAgICAgIG5hbWVzcGFjZSxcbiAgICAgICAgUkVGVVNBTF9TQ0hFTUFfRElNRU5TSU9OUyxcbiAgICAgICAgUkVGVVNBTF9NRVRSSUNfTkFNRSxcbiAgICAgICAgXCJTVU1cIixcbiAgICAgICAgZmlsdGVycyxcbiAgICAgICksXG4gICAgICBsYWJlbDogUkVGVVNBTF9NRVRSSUNfTkFNRSxcbiAgICAgIHBlcmlvZCxcbiAgICB9KTtcblxuICAgIHRoaXMuYWxhcm0gPSBuZXcgY2xvdWR3YXRjaC5BbGFybSh0aGlzLCBcIkFsYXJtXCIsIHtcbiAgICAgIG1ldHJpYzogdGhpcy5yZWZ1c2FscyxcbiAgICAgIHRocmVzaG9sZDogcHJvcHMudGhyZXNob2xkID8/IDEsXG4gICAgICBldmFsdWF0aW9uUGVyaW9kczogcHJvcHMuZXZhbHVhdGlvblBlcmlvZHMgPz8gMSxcbiAgICAgIGNvbXBhcmlzb25PcGVyYXRvcjpcbiAgICAgICAgY2xvdWR3YXRjaC5Db21wYXJpc29uT3BlcmF0b3IuR1JFQVRFUl9USEFOX09SX0VRVUFMX1RPX1RIUkVTSE9MRCxcbiAgICAgIHRyZWF0TWlzc2luZ0RhdGE6IGNsb3Vkd2F0Y2guVHJlYXRNaXNzaW5nRGF0YS5OT1RfQlJFQUNISU5HLFxuICAgICAgYWxhcm1OYW1lOiBwcm9wcy5hbGFybU5hbWUsXG4gICAgICBhbGFybURlc2NyaXB0aW9uOlxuICAgICAgICBwcm9wcy5hbGFybURlc2NyaXB0aW9uID8/XG4gICAgICAgIGBBcHBUaGVvcnkgcmVmdXNhbCBvdXRjb21lcyBmb3IgJHtzZXJ2aWNlfSByZWFjaGVkIHRoZSBjb25maWd1cmVkIHRocmVzaG9sZGAgK1xuICAgICAgICAgIChyZWFzb25zLmxlbmd0aCA+IDAgPyBgIChyZWFzb25zOiAke3JlYXNvbnMuam9pbihcIiwgXCIpfSlgIDogXCJcIiksXG4gICAgfSk7XG5cbiAgICBpZiAocHJvcHMuYWxhcm1Ub3BpYykge1xuICAgICAgdGhpcy5hbGFybS5hZGRBbGFybUFjdGlvbihuZXcgY2xvdWR3YXRjaEFjdGlvbnMuU25zQWN0aW9uKHByb3BzLmFsYXJtVG9waWMpKTtcbiAgICB9XG4gIH1cbn1cblxuLyoqXG4gKiBOb3JtYWxpemVzIGEgY29uZmlndXJlZCBsYWJlbCBzZXQ6IHRyaW1tZWQsIGRlLWR1cGxpY2F0ZWQsIG9yZGVyIHByZXNlcnZlZC5cbiAqXG4gKiBBIGJsYW5rIGVudHJ5IGlzIGRyb3BwZWQgcmF0aGVyIHRoYW4gZW1pdHRlZCBhcyBhbiBlbXB0eSBxdWVyeSBsaXRlcmFsLCBhbmQgYVxuICogZHVwbGljYXRlIGlzIGRyb3BwZWQgcmF0aGVyIHRoYW4gcmVwZWF0ZWQgaW4gdGhlIHF1ZXJ5LlxuICovXG5mdW5jdGlvbiBjbGVhblNldChpbnB1dDogc3RyaW5nW10gfCB1bmRlZmluZWQpOiBzdHJpbmdbXSB7XG4gIGNvbnN0IHNlZW4gPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgY29uc3Qgb3V0OiBzdHJpbmdbXSA9IFtdO1xuICBmb3IgKGNvbnN0IHJhdyBvZiBpbnB1dCA/PyBbXSkge1xuICAgIGNvbnN0IHZhbHVlID0gU3RyaW5nKHJhdyA/PyBcIlwiKS50cmltKCk7XG4gICAgaWYgKCF2YWx1ZSB8fCBzZWVuLmhhcyh2YWx1ZSkpIGNvbnRpbnVlO1xuICAgIHNlZW4uYWRkKHZhbHVlKTtcbiAgICBvdXQucHVzaCh2YWx1ZSk7XG4gIH1cbiAgcmV0dXJuIG91dDtcbn1cbiJdfQ==