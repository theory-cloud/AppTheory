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
        // The documented Metrics Insights grammar has no `IN`, no `OR`, and no
        // parentheses, so "this dimension is one of these values" is one query per
        // value, summed. CloudWatch caps an alarm's metric-math graph at ten
        // metrics, so a configured set that would need more refuses here rather
        // than failing at deploy time.
        const expressions = (0, metric_insights_1.metricInsightsQueries)(namespace, REFUSAL_SCHEMA_DIMENSIONS, REFUSAL_METRIC_NAME, "SUM", filters);
        if (expressions.length > metric_insights_1.METRIC_MATH_ALARM_METRIC_LIMIT) {
            throw new Error(`AppTheoryRefusalAlarm: operations and reasons expand to ${expressions.length} Metrics Insights queries, ` +
                `but an alarm's metric math graph can reference at most ${metric_insights_1.METRIC_MATH_ALARM_METRIC_LIMIT} metrics; ` +
                "narrow the operation or reason set");
        }
        const queryMetrics = expressions.map((expression, index) => new cloudwatch.MathExpression({
            expression,
            label: expressions.length === 1
                ? REFUSAL_METRIC_NAME
                : `${REFUSAL_METRIC_NAME}${index + 1}`,
            period,
        }));
        if (queryMetrics.length === 1) {
            this.refusals = queryMetrics[0];
        }
        else {
            const usingMetrics = {};
            const summands = queryMetrics.map((metric, index) => {
                const id = `refusal${index + 1}`;
                usingMetrics[id] = metric;
                return id;
            });
            this.refusals = new cloudwatch.MathExpression({
                expression: summands.join(" + "),
                usingMetrics,
                label: REFUSAL_METRIC_NAME,
                period,
            });
        }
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVmdXNhbC1hbGFybS5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbInJlZnVzYWwtYWxhcm0udHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUF1QztBQUN2Qyx1RUFBeUQ7QUFDekQsc0ZBQXdFO0FBRXhFLDJDQUF1QztBQUV2QyxnRUFJb0M7QUFFcEM7Ozs7OztHQU1HO0FBQ0gsTUFBTSx5QkFBeUIsR0FBRyxDQUFDLFNBQVMsRUFBRSxXQUFXLEVBQUUsUUFBUSxDQUFVLENBQUM7QUFFOUUsZ0VBQWdFO0FBQ2hFLE1BQU0sbUJBQW1CLEdBQUcsY0FBYyxDQUFDO0FBd0YzQzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0dBd0JHO0FBQ0gsTUFBYSxxQkFBc0IsU0FBUSxzQkFBUzs7SUFDbEQsc0NBQXNDO0lBQ3RCLFFBQVEsQ0FBcUI7SUFFN0MseUJBQXlCO0lBQ1QsS0FBSyxDQUFtQjtJQUV4QyxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLFFBQW9DLEVBQUU7UUFDOUUsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixNQUFNLFNBQVMsR0FBRyxJQUFBLDRCQUFVLEVBQUMsS0FBSyxDQUFDLGVBQWUsRUFBRSxXQUFXLENBQUMsQ0FBQztRQUNqRSxNQUFNLE9BQU8sR0FBRyxJQUFBLDRCQUFVLEVBQUMsS0FBSyxDQUFDLFdBQVcsRUFBRSxXQUFXLENBQUMsQ0FBQztRQUMzRCxNQUFNLE1BQU0sR0FBRyxLQUFLLENBQUMsTUFBTSxJQUFJLHNCQUFRLENBQUMsT0FBTyxDQUFDLENBQUMsQ0FBQyxDQUFDO1FBRW5ELE1BQU0sT0FBTyxHQUErQyxFQUFFLE9BQU8sRUFBRSxDQUFDO1FBQ3hFLE1BQU0sVUFBVSxHQUFHLFFBQVEsQ0FBQyxLQUFLLENBQUMsVUFBVSxDQUFDLENBQUM7UUFDOUMsSUFBSSxVQUFVLENBQUMsTUFBTSxHQUFHLENBQUMsRUFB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QUFDO1NBQ3BFLENBQUMsQ0FBQztRQUVILElBQUksS0FBSyxDQUFDLFVBQVUsRUFBRSxDQUFDO1lBQ3JCLElBQUksQ0FBQyxLQUFLLENBQUMsY0FBYyxDQUFDLElBQUksaUJBQWlCLENBQUMsU0FBUyxDQUFDLEtBQUssQ0FBQyxVQUFVLENBQUMsQ0FBQyxDQUFDO1FBQy9FLENBQUM7SUFDSCxDQUFDOztBQXpGSCxzREEwRkM7QUFFRDs7Ozs7R0FLRztBQUNILFNBQVMsUUFBUSxDQUFDLEtBQTJCO0lBQzNDLE1BQU0sSUFBSSxHQUFHLElBQUksR0FBRyxFQUFVLENBQUM7SUFDL0IsTUFBTSxHQUFHLEdBQWEsRUFBRSxDQUFDO0lBQ3pCLEtBQUssTUFBTSxHQUFHLElBQUksS0FBSyxJQUFJLEVBQUUsRUFBRSxDQUFDO1FBQzlCLE1BQU0sS0FBSyxHQUFHLE1BQU0sQ0FBQyxHQUFHLElBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDdkMsSUFBSSxDQUFDLEtBQUssSUFBSSxJQUFJLENBQUMsR0FBRyxDQUFDLEtBQUssQ0FBQztZQUFFLFNBQVM7UUFDeEMsSUFBSSxDQUFDLEdBQUcsQ0FBQyxLQUFLLENBQUMsQ0FBQztRQUNoQixHQUFHLENBQUMsSUFBSSxDQUFDLEtBQUssQ0FBQyxDQUFDO0lBQ2xCLENBQUM7SUFDRCxPQUFPLEdBQUcsQ0FBQztBQUNiLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBEdXJhdGlvbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgY2xvdWR3YXRjaCBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWNsb3Vkd2F0Y2hcIjtcbmltcG9ydCAqIGFzIGNsb3Vkd2F0Y2hBY3Rpb25zIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2xvdWR3YXRjaC1hY3Rpb25zXCI7XG5pbXBvcnQgdHlwZSAqIGFzIHNucyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXNuc1wiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHtcbiAgTUVUUklDX01BVEhfQUxBUk1fTUVUUklDX0xJTUlULFxuICBtZXRyaWNJbnNpZ2h0c1F1ZXJpZXMsXG4gIG5vcm1hbGl6ZWQsXG59IGZyb20gXCIuL2ludGVybmFsL21ldHJpYy1pbnNpZ2h0c1wiO1xuXG4vKipcbiAqIFRoZSBFTUYgZGltZW5zaW9uIHR1cGxlIHRoZSBydW50aW1lIGVtaXRzIGZvciBhIHJlZnVzYWwgb3V0Y29tZS5cbiAqXG4gKiBUaGlzIGlzIHRoZSBib3VuZGFyeSB0aGF0IGtlZXBzIHJlZnVzYWwgbWV0cmljcyBsb3cgY2FyZGluYWxpdHk6IGEgcmVmdXNhbFxuICogcmVjb3JkIGNhcnJpZXMgdGhlIHJlZnVzaW5nIG9wZXJhdGlvbiBhbmQgdGhlIHJlYXNvbiBjb2RlIGFuZCBub3RoaW5nIGVsc2UsIHNvXG4gKiBubyB0ZW5hbnQsIHJlcXVlc3QsIHJlY29yZCwgb3IgcmVzb3VyY2UgaWRlbnRpZmllciBpcyBhdmFpbGFibGUgdG8gYWxhcm0gb24uXG4gKi9cbmNvbnN0IFJFRlVTQUxfU0NIRU1BX0RJTUVOU0lPTlMgPSBbXCJzZXJ2aWNlXCIsIFwib3BlcmF0aW9uXCIsIFwicmVhc29uXCJdIGFzIGNvbnN0O1xuXG4vKiogVGhlIEVNRiBtZXRyaWMgdGhlIHJ1bnRpbWUgZW1pdHMgZm9yIG9uZSByZWZ1c2FsIG91dGNvbWUuICovXG5jb25zdCBSRUZVU0FMX01FVFJJQ19OQU1FID0gXCJSZWZ1c2FsQ291bnRcIjtcblxuLyoqXG4gKiBQcm9wZXJ0aWVzIGZvciBhbiBhbGFybSBvdmVyIEFwcFRoZW9yeSByZWZ1c2FsIG91dGNvbWVzLlxuICpcbiAqIEV2ZXJ5IHZhbHVlIHRoYXQgc2hhcGVzIHRoZSBhbGFybSDigJQgdGhlIHRocmVzaG9sZCwgdGhlIHBlcmlvZCwgYW5kIHRoZSByZWFzb25cbiAqIHNldCDigJQgaXMgYSBjb25zdHJ1Y3QgcHJvcGVydHksIHNvIGl0IGlzIGNvbmZpZ3VyZWQgaW4gY29kZSBvciBpbiBzdGFnZVxuICogY29uZmlndXJhdGlvbiBhbmQgcmV2aWV3ZWQgbGlrZSBhbnkgb3RoZXIgaW5mcmFzdHJ1Y3R1cmUgY2hhbmdlLiBObyBwYXJ0IG9mXG4gKiB0aGlzIGNvbnN0cnVjdCByZWFkcyBhbiBlbnZpcm9ubWVudCB2YXJpYWJsZTogYW4gb3BlcmF0b3IgY2Fubm90IHdpZGVuLFxuICogc2lsZW5jZSwgb3IgcmV0dW5lIHRoZSBhbGFybSBhdCBkZXBsb3kgdGltZSB3aXRob3V0IHRoZSBjaGFuZ2UgbGFuZGluZyBpbiB0aGVcbiAqIHNhbWUgcmV2aWV3IGFzIHRoZSBhcHBsaWNhdGlvbi5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlSZWZ1c2FsQWxhcm1Qcm9wcyB7XG4gIC8qKlxuICAgKiBDbG91ZFdhdGNoIG1ldHJpYyBuYW1lc3BhY2UgZW1pdHRlZCBieSBBcHBUaGVvcnkgRU1GIHNpbmtzLlxuICAgKiBAZGVmYXVsdCBcIkFwcFRoZW9yeVwiXG4gICAqL1xuICByZWFkb25seSBtZXRyaWNOYW1lc3BhY2U/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFNlcnZpY2UgZGltZW5zaW9uIGVtaXR0ZWQgYnkgdGhlIHJ1bnRpbWUuXG4gICAqIEBkZWZhdWx0IFwiYXBwdGhlb3J5XCJcbiAgICovXG4gIHJlYWRvbmx5IHNlcnZpY2VOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBPcGVyYXRpb24gbmFtZXMgdG8gYWxhcm0gb24uXG4gICAqXG4gICAqIExlYXZlIHVuc2V0IHRvIGFsYXJtIG9uIGV2ZXJ5IHJlZnVzaW5nIG9wZXJhdGlvbiwgd2hpY2ggaXMgdGhlIGRlZmF1bHRcbiAgICogYmVjYXVzZSBhIHJlZnVzYWwgaXMgbm90IGV4cGVjdGVkIGF0IGFsbC4gU2V0IGl0IHdoZW4gYW4gYXBwbGljYXRpb24gaGFzIGFuXG4gICAqIG9wZXJhdGlvbiB0aGF0IHJlZnVzZXMgYXMgcGFydCBvZiBub3JtYWwgb3BlcmF0aW9uIGFuZCBzaG91bGQgbm90IHBhZ2UuXG4gICAqIEBkZWZhdWx0IC0gZXZlcnkgb3BlcmF0aW9uXG4gICAqL1xuICByZWFkb25seSBvcGVyYXRpb25zPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFJlYXNvbiBjb2RlcyB0byBhbGFybSBvbi5cbiAgICpcbiAgICogVGhpcyBpcyB0aGUgY29udmVyZ2VkIGRlY2xhcmF0aW9uIG9mIHdoYXQgdGhlIGFwcGxpY2F0aW9uIGNvbnNpZGVycyBhXG4gICAqIHJlZnVzYWw6IHRoZSBydW50aW1lIGJvdW5kcyBhIGxhYmVsJ3Mgc2hhcGUgYnV0IGNhbm5vdCBrbm93IHdoZXRoZXIgYW5cbiAgICogYXBwbGljYXRpb24ncyB2YWx1ZSBpcyBzZW1hbnRpY2FsbHkgbG93IGNhcmRpbmFsaXR5LCBzbyB0aGUgYWxhcm0gbmFtZXMgdGhlXG4gICAqIHJlYXNvbiBzZXQgZXhwbGljaXRseS4gQSByZWFzb24gb3V0c2lkZSB0aGUgc2V0IGlzIHN0aWxsIHJlY29yZGVkLCBhbmQgc3RpbGxcbiAgICogdmlzaWJsZSBvbiB0aGUgRU1GIHJlY29yZCwgYnV0IGRvZXMgbm90IGJyZWFjaCB0aGlzIGFsYXJtLlxuICAgKiBAZGVmYXVsdCAtIGV2ZXJ5IHJlYXNvblxuICAgKi9cbiAgcmVhZG9ubHkgcmVhc29ucz86IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBOdW1iZXIgb2YgcmVmdXNhbHMgb3ZlciB0aGUgcGVyaW9kIHRoYXQgYnJlYWNoIHRoZSBhbGFybS5cbiAgICogQGRlZmF1bHQgMVxuICAgKi9cbiAgcmVhZG9ubHkgdGhyZXNob2xkPzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBBbGFybSBwZXJpb2QuXG4gICAqIEBkZWZhdWx0IER1cmF0aW9uLm1pbnV0ZXMoNSlcbiAgICovXG4gIHJlYWRvbmx5IHBlcmlvZD86IER1cmF0aW9uO1xuXG4gIC8qKlxuICAgKiBBbGFybSBldmFsdWF0aW9uIHBlcmlvZHMuXG4gICAqIEBkZWZhdWx0IDFcbiAgICovXG4gIHJlYWRvbmx5IGV2YWx1YXRpb25QZXJpb2RzPzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBBbGFybSBuYW1lLlxuICAgKiBAZGVmYXVsdCAtIGdlbmVyYXRlZCBieSBDbG91ZEZvcm1hdGlvblxuICAgKi9cbiAgcmVhZG9ubHkgYWxhcm1OYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBbGFybSBkZXNjcmlwdGlvbi5cbiAgICogQGRlZmF1bHQgLSBhIGRlc2NyaXB0aW9uIGRlcml2ZWQgZnJvbSB0aGUgY29uZmlndXJlZCByZWFzb24gc2V0XG4gICAqL1xuICByZWFkb25seSBhbGFybURlc2NyaXB0aW9uPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBTTlMgdG9waWMgdGhhdCByZWNlaXZlcyB0aGUgYWxhcm0gYWN0aW9uLlxuICAgKlxuICAgKiBJbmNpZGVudCByb3V0aW5nIGlzIGRlcGxveW1lbnQgcG9saWN5LCBzbyB0aGUgdG9waWMgaXMgc3VwcGxpZWQgYnkgdGhlXG4gICAqIGFwcGxpY2F0aW9uIHJhdGhlciB0aGFuIGNyZWF0ZWQgaGVyZS4gTGVhdmUgaXQgdW5zZXQgdG8gcHVibGlzaCB0aGUgYWxhcm1cbiAgICogd2l0aG91dCBhbiBhY3Rpb24gYW5kIHdpcmUgcm91dGluZyBlbHNld2hlcmUuXG4gICAqIEBkZWZhdWx0IC0gbm8gYWxhcm0gYWN0aW9uXG4gICAqL1xuICByZWFkb25seSBhbGFybVRvcGljPzogc25zLklUb3BpYztcbn1cblxuLyoqXG4gKiBBbGFybXMgd2hlbiBBcHBUaGVvcnkgcmVmdXNhbCBvdXRjb21lcyBzcGlrZS5cbiAqXG4gKiBBbiBvcGVyYXRpb24gY2FuIGJlIHJlZnVzZWQgYmVmb3JlIGl0IGRvZXMgYW55IHdvcmsg4oCUIGEgcHJvZHVjZXIgcmVmdXNlZCBmb3JcbiAqIHdyaXRpbmcgb3V0c2lkZSBpdHMgdHlwZSBwcmVmaXggb3IgaW50byBhbiB1bmtub3duIG5hbWVzcGFjZSwgYSBjb25zdW1lclxuICogcmVmdXNlZCBmb3IgYSBzdGFsZSBzZXF1ZW5jZS4gVGhlIHJlZnVzYWwgaXMgY29ycmVjdCBiZWhhdmlvciwgc28gaXQgZG9lcyBub3RcbiAqIGFwcGVhciBpbiB0aGUgZXJyb3IgZW52ZWxvcGUgYW5kIHRoZSByZXF1ZXN0IG1ldHJpY3MgZG8gbm90IG1vdmU7IHRoZSBvbmx5XG4gKiBzaWduYWwgaXMgdGhlIGBhcHB0aGVvcnkucmVmdXNhbGAgbWV0cmljIHRoZSBydW50aW1lIHJlY29yZHMgdGhyb3VnaFxuICogYEFwcC5SZWNvcmRSZWZ1c2FsYCAoR28pLCBgQXBwLnJlY29yZFJlZnVzYWxgIChUeXBlU2NyaXB0KSwgb3JcbiAqIGBBcHAucmVjb3JkX3JlZnVzYWxgIChQeXRob24pIGFuZCB0aGUgRU1GIHNpbmsgZW1pdHMuXG4gKlxuICogQ29uc3RydWN0aW5nIHRoaXMgY29uc3RydWN0IGlzIHdoYXQgY3JlYXRlcyB0aGUgYWxhcm0uIEFuIGFwcGxpY2F0aW9uIHRoYXRcbiAqIGRvZXMgbm90IGNvbnN0cnVjdCBpdCBoYXMgbm8gcmVmdXNhbCBhbGFybSwgd2hpY2gga2VlcHMgXCJyZWZ1c2FscyBhcmUgbm90XG4gKiBleHBlY3RlZFwiIGFuIGV4cGxpY2l0IGRlcGxveW1lbnQgZGVjaXNpb24gcmF0aGVyIHRoYW4gYSBkZWZhdWx0IHRoZSBmcmFtZXdvcmtcbiAqIHNpbGVudGx5IGFwcGxpZXMuXG4gKlxuICogQGV4YW1wbGVcbiAqIG5ldyBBcHBUaGVvcnlSZWZ1c2FsQWxhcm0oc3RhY2ssIFwiUmVmdXNhbEFsYXJtXCIsIHtcbiAqICAgc2VydmljZU5hbWU6IFwidGhlb3J5bWNwLWV2ZW50c1wiLFxuICogICByZWFzb25zOiBbXCJ0eXBlX291dHNpZGVfcHJlZml4XCIsIFwibmFtZXNwYWNlX3Vua25vd25cIiwgXCJzdGFsZV9zZXFcIl0sXG4gKiAgIHRocmVzaG9sZDogMSxcbiAqICAgcGVyaW9kOiBEdXJhdGlvbi5taW51dGVzKDUpLFxuICogICBhbGFybVRvcGljOiBpbmNpZGVudFRvcGljLFxuICogfSk7XG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlSZWZ1c2FsQWxhcm0gZXh0ZW5kcyBDb25zdHJ1Y3Qge1xuICAvKiogVGhlIG1ldHJpYyB0aGUgYWxhcm0gZXZhbHVhdGVzLiAqL1xuICBwdWJsaWMgcmVhZG9ubHkgcmVmdXNhbHM6IGNsb3Vkd2F0Y2guSU1ldHJpYztcblxuICAvKiogVGhlIHJlZnVzYWwgYWxhcm0uICovXG4gIHB1YmxpYyByZWFkb25seSBhbGFybTogY2xvdWR3YXRjaC5BbGFybTtcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5UmVmdXNhbEFsYXJtUHJvcHMgPSB7fSkge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBjb25zdCBuYW1lc3BhY2UgPSBub3JtYWxpemVkKHByb3BzLm1ldHJpY05hbWVzcGFjZSwgXCJBcHBUaGVvcnlcIik7XG4gICAgY29uc3Qgc2VydmljZSA9IG5vcm1hbGl6ZWQocHJvcHMuc2VydmljZU5hbWUsIFwiYXBwdGhlb3J5XCIpO1xuICAgIGNvbnN0IHBlcmlvZCA9IHByb3BzLnBlcmlvZCA/PyBEdXJhdGlvbi5taW51dGVzKDUpO1xuXG4gICAgY29uc3QgZmlsdGVyczogUmVjb3JkPHN0cmluZywgc3RyaW5nIHwgcmVhZG9ubHkgc3RyaW5nW10+ID0geyBzZXJ2aWNlIH07XG4gICAgY29uc3Qgb3BlcmF0aW9ucyA9IGNsZWFuU2V0KHByb3BzLm9wZXJhdGlvbnMpO1xuICAgIGlmIChvcGVyYXRpb25zLmxlbmd0aCA+IDApIHtcbiAgICAgIGZpbHRlcnMub3BlcmF0aW9uID0gb3BlcmF0aW9ucztcbiAgICB9XG4gICAgY29uc3QgcmVhc29ucyA9IGNsZWFuU2V0KHByb3BzLnJlYXNvbnMpO1xuICAgIGlmIChyZWFzb25zLmxlbmd0aCA+IDApIHtcbiAgICAgIGZpbHRlcnMucmVhc29uID0gcmVhc29ucztcbiAgICB9XG5cbiAgICAvLyBUaGUgZG9jdW1lbnRlZCBNZXRyaWNzIEluc2lnaHRzIGdyYW1tYXIgaGFzIG5vIGBJTmAsIG5vIGBPUmAsIGFuZCBub1xuICAgIC8vIHBhcmVudGhlc2VzLCBzbyBcInRoaXMgZGltZW5zaW9uIGlzIG9uZSBvZiB0aGVzZSB2YWx1ZXNcIiBpcyBvbmUgcXVlcnkgcGVyXG4gICAgLy8gdmFsdWUsIHN1bW1lZC4gQ2xvdWRXYXRjaCBjYXBzIGFuIGFsYXJtJ3MgbWV0cmljLW1hdGggZ3JhcGggYXQgdGVuXG4gICAgLy8gbWV0cmljcywgc28gYSBjb25maWd1cmVkIHNldCB0aGF0IHdvdWxkIG5lZWQgbW9yZSByZWZ1c2VzIGhlcmUgcmF0aGVyXG4gICAgLy8gdGhhbiBmYWlsaW5nIGF0IGRlcGxveSB0aW1lLlxuICAgIGNvbnN0IGV4cHJlc3Npb25zID0gbWV0cmljSW5zaWdodHNRdWVyaWVzKFxuICAgICAgbmFtZXNwYWNlLFxuICAgICAgUkVGVVNBTF9TQ0hFTUFfRElNRU5TSU9OUyxcbiAgICAgIFJFRlVTQUxfTUVUUklDX05BTUUsXG4gICAgICBcIlNVTVwiLFxuICAgICAgZmlsdGVycyxcbiAgICApO1xuICAgIGlmIChleHByZXNzaW9ucy5sZW5ndGggPiBNRVRSSUNfTUFUSF9BTEFSTV9NRVRSSUNfTElNSVQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVJlZnVzYWxBbGFybTogb3BlcmF0aW9ucyBhbmQgcmVhc29ucyBleHBhbmQgdG8gJHtleHByZXNzaW9ucy5sZW5ndGh9IE1ldHJpY3MgSW5zaWdodHMgcXVlcmllcywgYCArXG4gICAgICAgICAgYGJ1dCBhbiBhbGFybSdzIG1ldHJpYyBtYXRoIGdyYXBoIGNhbiByZWZlcmVuY2UgYXQgbW9zdCAke01FVFJJQ19NQVRIX0FMQVJNX01FVFJJQ19MSU1JVH0gbWV0cmljczsgYCArXG4gICAgICAgICAgXCJuYXJyb3cgdGhlIG9wZXJhdGlvbiBvciByZWFzb24gc2V0XCIsXG4gICAgICApO1xuICAgIH1cblxuICAgIGNvbnN0IHF1ZXJ5TWV0cmljcyA9IGV4cHJlc3Npb25zLm1hcChcbiAgICAgIChleHByZXNzaW9uLCBpbmRleCkgPT5cbiAgICAgICAgbmV3IGNsb3Vkd2F0Y2guTWF0aEV4cHJlc3Npb24oe1xuICAgICAgICAgIGV4cHJlc3Npb24sXG4gICAgICAgICAgbGFiZWw6XG4gICAgICAgICAgICBleHByZXNzaW9ucy5sZW5ndGggPT09IDFcbiAgICAgICAgICAgICAgPyBSRUZVU0FMX01FVFJJQ19OQU1FXG4gICAgICAgICAgICAgIDogYCR7UkVGVVNBTF9NRVRSSUNfTkFNRX0ke2luZGV4ICsgMX1gLFxuICAgICAgICAgIHBlcmlvZCxcbiAgICAgICAgfSksXG4gICAgKTtcbiAgICBpZiAocXVlcnlNZXRyaWNzLmxlbmd0aCA9PT0gMSkge1xuICAgICAgdGhpcy5yZWZ1c2FscyA9IHF1ZXJ5TWV0cmljc1swXTtcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3QgdXNpbmdNZXRyaWNzOiBSZWNvcmQ8c3RyaW5nLCBjbG91ZHdhdGNoLklNZXRyaWM+ID0ge307XG4gICAgICBjb25zdCBzdW1tYW5kcyA9IHF1ZXJ5TWV0cmljcy5tYXAoKG1ldHJpYywgaW5kZXgpID0+IHtcbiAgICAgICAgY29uc3QgaWQgPSBgcmVmdXNhbCR7aW5kZXggKyAxfWA7XG4gICAgICAgIHVzaW5nTWV0cmljc1tpZF0gPSBtZXRyaWM7XG4gICAgICAgIHJldHVybiBpZDtcbiAgICAgIH0pO1xuICAgICAgdGhpcy5yZWZ1c2FscyA9IG5ldyBjbG91ZHdhdGNoLk1hdGhFeHByZXNzaW9uKHtcbiAgICAgICAgZXhwcmVzc2lvbjogc3VtbWFuZHMuam9pbihcIiArIFwiKSxcbiAgICAgICAgdXNpbmdNZXRyaWNzLFxuICAgICAgICBsYWJlbDogUkVGVVNBTF9NRVRSSUNfTkFNRSxcbiAgICAgICAgcGVyaW9kLFxuICAgICAgfSk7XG4gICAgfVxuXG4gICAgdGhpcy5hbGFybSA9IG5ldyBjbG91ZHdhdGNoLkFsYXJtKHRoaXMsIFwiQWxhcm1cIiwge1xuICAgICAgbWV0cmljOiB0aGlzLnJlZnVzYWxzLFxuICAgICAgdGhyZXNob2xkOiBwcm9wcy50aHJlc2hvbGQgPz8gMSxcbiAgICAgIGV2YWx1YXRpb25QZXJpb2RzOiBwcm9wcy5ldmFsdWF0aW9uUGVyaW9kcyA/PyAxLFxuICAgICAgY29tcGFyaXNvbk9wZXJhdG9yOlxuICAgICAgICBjbG91ZHdhdGNoLkNvbXBhcmlzb25PcGVyYXRvci5HUkVBVEVSX1RIQU5fT1JfRVFVQUxfVE9fVEhSRVNIT0xELFxuICAgICAgdHJlYXRNaXNzaW5nRGF0YTogY2xvdWR3YXRjaC5UcmVhdE1pc3NpbmdEYXRhLk5PVF9CUkVBQ0hJTkcsXG4gICAgICBhbGFybU5hbWU6IHByb3BzLmFsYXJtTmFtZSxcbiAgICAgIGFsYXJtRGVzY3JpcHRpb246XG4gICAgICAgIHByb3BzLmFsYXJtRGVzY3JpcHRpb24gPz9cbiAgICAgICAgYEFwcFRoZW9yeSByZWZ1c2FsIG91dGNvbWVzIGZvciAke3NlcnZpY2V9IHJlYWNoZWQgdGhlIGNvbmZpZ3VyZWQgdGhyZXNob2xkYCArXG4gICAgICAgICAgKHJlYXNvbnMubGVuZ3RoID4gMCA/IGAgKHJlYXNvbnM6ICR7cmVhc29ucy5qb2luKFwiLCBcIil9KWAgOiBcIlwiKSxcbiAgICB9KTtcblxuICAgIGlmIChwcm9wcy5hbGFybVRvcGljKSB7XG4gICAgICB0aGlzLmFsYXJtLmFkZEFsYXJtQWN0aW9uKG5ldyBjbG91ZHdhdGNoQWN0aW9ucy5TbnNBY3Rpb24ocHJvcHMuYWxhcm1Ub3BpYykpO1xuICAgIH1cbiAgfVxufVxuXG4vKipcbiAqIE5vcm1hbGl6ZXMgYSBjb25maWd1cmVkIGxhYmVsIHNldDogdHJpbW1lZCwgZGUtZHVwbGljYXRlZCwgb3JkZXIgcHJlc2VydmVkLlxuICpcbiAqIEEgYmxhbmsgZW50cnkgaXMgZHJvcHBlZCByYXRoZXIgdGhhbiBlbWl0dGVkIGFzIGFuIGVtcHR5IHF1ZXJ5IGxpdGVyYWwsIGFuZCBhXG4gKiBkdXBsaWNhdGUgaXMgZHJvcHBlZCByYXRoZXIgdGhhbiByZXBlYXRlZCBpbiB0aGUgcXVlcnkuXG4gKi9cbmZ1bmN0aW9uIGNsZWFuU2V0KGlucHV0OiBzdHJpbmdbXSB8IHVuZGVmaW5lZCk6IHN0cmluZ1tdIHtcbiAgY29uc3Qgc2VlbiA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuICBjb25zdCBvdXQ6IHN0cmluZ1tdID0gW107XG4gIGZvciAoY29uc3QgcmF3IG9mIGlucHV0ID8/IFtdKSB7XG4gICAgY29uc3QgdmFsdWUgPSBTdHJpbmcocmF3ID8/IFwiXCIpLnRyaW0oKTtcbiAgICBpZiAoIXZhbHVlIHx8IHNlZW4uaGFzKHZhbHVlKSkgY29udGludWU7XG4gICAgc2Vlbi5hZGQodmFsdWUpO1xuICAgIG91dC5wdXNoKHZhbHVlKTtcbiAgfVxuICByZXR1cm4gb3V0O1xufVxuIl19