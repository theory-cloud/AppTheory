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
const refusal_labels_1 = require("./internal/refusal-labels");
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
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryRefusalAlarm", version: "7.10.0-rc.1" };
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
        const operations = (0, refusal_labels_1.boundedRefusalLabels)(props.operations);
        if (operations.length > 0) {
            filters.operation = operations;
        }
        const reasons = (0, refusal_labels_1.boundedRefusalLabels)(props.reasons);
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVmdXNhbC1hbGFybS5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbInJlZnVzYWwtYWxhcm0udHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUF1QztBQUN2Qyx1RUFBeUQ7QUFDekQsc0ZBQXdFO0FBRXhFLDJDQUF1QztBQUV2QyxnRUFJb0M7QUFDcEMsOERBQWlFO0FBRWpFOzs7Ozs7R0FNRztBQUNILE1BQU0seUJBQXlCLEdBQUcsQ0FBQyxTQUFTLEVBQUUsV0FBVyxFQUFFLFFBQVEsQ0FBVSxDQUFDO0FBRTlFLGdFQUFnRTtBQUNoRSxNQUFNLG1CQUFtQixHQUFHLGNBQWMsQ0FBQztBQWtHM0M7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztHQXdCRztBQUNILE1BQWEscUJBQXNCLFNBQVEsc0JBQVM7O0lBQ2xELHNDQUFzQztJQUN0QixRQUFRLENBQXFCO0lBRTdDLHlCQUF5QjtJQUNULEtBQUssQ0FBbUI7SUFFeEMsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxRQUFvQyxFQUFFO1FBQzlFLEtBQUssQ0FBQyxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUM7UUFFakIsTUFBTSxTQUFTLEdBQUcsSUFBQSw0QkFBVSxFQUFDLEtBQUssQ0FBQyxlQUFlLEVBQUUsV0FBVyxDQUFDLENBQUM7UUFDakUsTUFBTSxPQUFPLEdBQUcsSUFBQSw0QkFBVSxFQUFDLEtBQUssQ0FBQyxXQUFXLEVBQUUsV0FBVyxDQUFDLENBQUM7UUFDM0QsTUFBTSxNQUFNLEdBQUcsS0FBSyxDQUFDLE1BQU0sSUFBSSxzQkFBUSxDQUFDLE9BQU8sQ0FBQyxDQUFDLENBQUMsQ0FBQztRQUVuRCxNQUFNLE9BQU8sR0FBK0MsRUFBRSxPQUFPLEVBQUUsQ0FBQztRQUN4RSxNQUFNLFVBQVUsR0FBRyxJQUFBLHFDQUFvQixFQUFDLEtBQUssQ0FBQyxVQUFVLENBQUMsQ0FBQztRQUMxRCxJQUFJLFVBQVUsQ0FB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LEdBQUcsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO1NBQ3BFLENBQUMsQ0FBQztRQUVILElBQUksS0FBSyxDQUFDLFVBQVUsRUFBRSxDQUFDO1lBQ3JCLElBQUksQ0FBQyxLQUFLLENBQUMsY0FBYyxDQUFDLElBQUksaUJBQWlCLENBQUMsU0FBUyxDQUFDLEtBQUssQ0FBQyxVQUFVLENBQUMsQ0FBQyxDQUFDO1FBQy9FLENBQUM7SUFDSCxDQUFDOztBQXpGSCxzREEwRkMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBEdXJhdGlvbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgY2xvdWR3YXRjaCBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWNsb3Vkd2F0Y2hcIjtcbmltcG9ydCAqIGFzIGNsb3Vkd2F0Y2hBY3Rpb25zIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2xvdWR3YXRjaC1hY3Rpb25zXCI7XG5pbXBvcnQgdHlwZSAqIGFzIHNucyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXNuc1wiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHtcbiAgTUVUUklDX01BVEhfQUxBUk1fTUVUUklDX0xJTUlULFxuICBtZXRyaWNJbnNpZ2h0c1F1ZXJpZXMsXG4gIG5vcm1hbGl6ZWQsXG59IGZyb20gXCIuL2ludGVybmFsL21ldHJpYy1pbnNpZ2h0c1wiO1xuaW1wb3J0IHsgYm91bmRlZFJlZnVzYWxMYWJlbHMgfSBmcm9tIFwiLi9pbnRlcm5hbC9yZWZ1c2FsLWxhYmVsc1wiO1xuXG4vKipcbiAqIFRoZSBFTUYgZGltZW5zaW9uIHR1cGxlIHRoZSBydW50aW1lIGVtaXRzIGZvciBhIHJlZnVzYWwgb3V0Y29tZS5cbiAqXG4gKiBUaGlzIGlzIHRoZSBib3VuZGFyeSB0aGF0IGtlZXBzIHJlZnVzYWwgbWV0cmljcyBsb3cgY2FyZGluYWxpdHk6IGEgcmVmdXNhbFxuICogcmVjb3JkIGNhcnJpZXMgdGhlIHJlZnVzaW5nIG9wZXJhdGlvbiBhbmQgdGhlIHJlYXNvbiBjb2RlIGFuZCBub3RoaW5nIGVsc2UsIHNvXG4gKiBubyB0ZW5hbnQsIHJlcXVlc3QsIHJlY29yZCwgb3IgcmVzb3VyY2UgaWRlbnRpZmllciBpcyBhdmFpbGFibGUgdG8gYWxhcm0gb24uXG4gKi9cbmNvbnN0IFJFRlVTQUxfU0NIRU1BX0RJTUVOU0lPTlMgPSBbXCJzZXJ2aWNlXCIsIFwib3BlcmF0aW9uXCIsIFwicmVhc29uXCJdIGFzIGNvbnN0O1xuXG4vKiogVGhlIEVNRiBtZXRyaWMgdGhlIHJ1bnRpbWUgZW1pdHMgZm9yIG9uZSByZWZ1c2FsIG91dGNvbWUuICovXG5jb25zdCBSRUZVU0FMX01FVFJJQ19OQU1FID0gXCJSZWZ1c2FsQ291bnRcIjtcblxuLyoqXG4gKiBQcm9wZXJ0aWVzIGZvciBhbiBhbGFybSBvdmVyIEFwcFRoZW9yeSByZWZ1c2FsIG91dGNvbWVzLlxuICpcbiAqIEV2ZXJ5IHZhbHVlIHRoYXQgc2hhcGVzIHRoZSBhbGFybSDigJQgdGhlIHRocmVzaG9sZCwgdGhlIHBlcmlvZCwgYW5kIHRoZSByZWFzb25cbiAqIHNldCDigJQgaXMgYSBjb25zdHJ1Y3QgcHJvcGVydHksIHNvIGl0IGlzIGNvbmZpZ3VyZWQgaW4gY29kZSBvciBpbiBzdGFnZVxuICogY29uZmlndXJhdGlvbiBhbmQgcmV2aWV3ZWQgbGlrZSBhbnkgb3RoZXIgaW5mcmFzdHJ1Y3R1cmUgY2hhbmdlLiBObyBwYXJ0IG9mXG4gKiB0aGlzIGNvbnN0cnVjdCByZWFkcyBhbiBlbnZpcm9ubWVudCB2YXJpYWJsZTogYW4gb3BlcmF0b3IgY2Fubm90IHdpZGVuLFxuICogc2lsZW5jZSwgb3IgcmV0dW5lIHRoZSBhbGFybSBhdCBkZXBsb3kgdGltZSB3aXRob3V0IHRoZSBjaGFuZ2UgbGFuZGluZyBpbiB0aGVcbiAqIHNhbWUgcmV2aWV3IGFzIHRoZSBhcHBsaWNhdGlvbi5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlSZWZ1c2FsQWxhcm1Qcm9wcyB7XG4gIC8qKlxuICAgKiBDbG91ZFdhdGNoIG1ldHJpYyBuYW1lc3BhY2UgZW1pdHRlZCBieSBBcHBUaGVvcnkgRU1GIHNpbmtzLlxuICAgKiBAZGVmYXVsdCBcIkFwcFRoZW9yeVwiXG4gICAqL1xuICByZWFkb25seSBtZXRyaWNOYW1lc3BhY2U/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFNlcnZpY2UgZGltZW5zaW9uIGVtaXR0ZWQgYnkgdGhlIHJ1bnRpbWUuXG4gICAqIEBkZWZhdWx0IFwiYXBwdGhlb3J5XCJcbiAgICovXG4gIHJlYWRvbmx5IHNlcnZpY2VOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBPcGVyYXRpb24gbmFtZXMgdG8gYWxhcm0gb24uXG4gICAqXG4gICAqIFZhbHVlcyBhcmUgYm91bmRlZCBleGFjdGx5IGFzIHRoZSBydW50aW1lIGJvdW5kcyB0aGUgbWV0cmljIGxhYmVsLCBzbyB0aGVcbiAgICogYXBwbGljYXRpb24gY2FuIHBhc3MgdGhlIHNhbWUgY29uc3RhbnQgaXQgcGFzc2VzIHRvIGBSZWNvcmRSZWZ1c2FsYDogYSBtaXhlZFxuICAgKiBjYXNlIG9yIHdoaXRlc3BhY2UtcGFkZGVkIGNvbnN0YW50IG5hbWVzIHRoZSBzZXJpZXMgdGhlIHJ1bnRpbWUgZW1pdHMsIGFuZCBhXG4gICAqIGJsYW5rIHZhbHVlIG5hbWVzIHRoZSBgdW5zcGVjaWZpZWRgIHNlcmllcy4gTGVhdmluZyB0aGUgcHJvcCB1bnNldCBpcyB3aGF0XG4gICAqIG1lYW5zIFwiZXZlcnkgb3BlcmF0aW9uXCIuXG4gICAqXG4gICAqIExlYXZlIHVuc2V0IHRvIGFsYXJtIG9uIGV2ZXJ5IHJlZnVzaW5nIG9wZXJhdGlvbiwgd2hpY2ggaXMgdGhlIGRlZmF1bHRcbiAgICogYmVjYXVzZSBhIHJlZnVzYWwgaXMgbm90IGV4cGVjdGVkIGF0IGFsbC4gU2V0IGl0IHdoZW4gYW4gYXBwbGljYXRpb24gaGFzIGFuXG4gICAqIG9wZXJhdGlvbiB0aGF0IHJlZnVzZXMgYXMgcGFydCBvZiBub3JtYWwgb3BlcmF0aW9uIGFuZCBzaG91bGQgbm90IHBhZ2UuXG4gICAqIEBkZWZhdWx0IC0gZXZlcnkgb3BlcmF0aW9uXG4gICAqL1xuICByZWFkb25seSBvcGVyYXRpb25zPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFJlYXNvbiBjb2RlcyB0byBhbGFybSBvbi5cbiAgICpcbiAgICogVGhpcyBpcyB0aGUgY29udmVyZ2VkIGRlY2xhcmF0aW9uIG9mIHdoYXQgdGhlIGFwcGxpY2F0aW9uIGNvbnNpZGVycyBhXG4gICAqIHJlZnVzYWw6IHRoZSBydW50aW1lIGJvdW5kcyBhIGxhYmVsJ3Mgc2hhcGUgYnV0IGNhbm5vdCBrbm93IHdoZXRoZXIgYW5cbiAgICogYXBwbGljYXRpb24ncyB2YWx1ZSBpcyBzZW1hbnRpY2FsbHkgbG93IGNhcmRpbmFsaXR5LCBzbyB0aGUgYWxhcm0gbmFtZXMgdGhlXG4gICAqIHJlYXNvbiBzZXQgZXhwbGljaXRseS4gQSByZWFzb24gb3V0c2lkZSB0aGUgc2V0IGlzIHN0aWxsIHJlY29yZGVkLCBhbmQgc3RpbGxcbiAgICogdmlzaWJsZSBvbiB0aGUgRU1GIHJlY29yZCwgYnV0IGRvZXMgbm90IGJyZWFjaCB0aGlzIGFsYXJtLlxuICAgKlxuICAgKiBWYWx1ZXMgYXJlIGJvdW5kZWQgZXhhY3RseSBhcyB0aGUgcnVudGltZSBib3VuZHMgdGhlIG1ldHJpYyBsYWJlbCwgc28gYVxuICAgKiBkZWNsYXJlZCBjb25zdGFudCBjYW4gYmUgdXNlZCBoZXJlIHZlcmJhdGltLiBWYWx1ZXMgdGhhdCBib3VuZCB0byB0aGUgc2FtZVxuICAgKiBsYWJlbCBhcmUgb25lIHNlcmllcyBhbmQgYXJlIHF1ZXJpZWQgb25jZS5cbiAgICogQGRlZmF1bHQgLSBldmVyeSByZWFzb25cbiAgICovXG4gIHJlYWRvbmx5IHJlYXNvbnM/OiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogTnVtYmVyIG9mIHJlZnVzYWxzIG92ZXIgdGhlIHBlcmlvZCB0aGF0IGJyZWFjaCB0aGUgYWxhcm0uXG4gICAqIEBkZWZhdWx0IDFcbiAgICovXG4gIHJlYWRvbmx5IHRocmVzaG9sZD86IG51bWJlcjtcblxuICAvKipcbiAgICogQWxhcm0gcGVyaW9kLlxuICAgKiBAZGVmYXVsdCBEdXJhdGlvbi5taW51dGVzKDUpXG4gICAqL1xuICByZWFkb25seSBwZXJpb2Q/OiBEdXJhdGlvbjtcblxuICAvKipcbiAgICogQWxhcm0gZXZhbHVhdGlvbiBwZXJpb2RzLlxuICAgKiBAZGVmYXVsdCAxXG4gICAqL1xuICByZWFkb25seSBldmFsdWF0aW9uUGVyaW9kcz86IG51bWJlcjtcblxuICAvKipcbiAgICogQWxhcm0gbmFtZS5cbiAgICogQGRlZmF1bHQgLSBnZW5lcmF0ZWQgYnkgQ2xvdWRGb3JtYXRpb25cbiAgICovXG4gIHJlYWRvbmx5IGFsYXJtTmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogQWxhcm0gZGVzY3JpcHRpb24uXG4gICAqIEBkZWZhdWx0IC0gYSBkZXNjcmlwdGlvbiBkZXJpdmVkIGZyb20gdGhlIGNvbmZpZ3VyZWQgcmVhc29uIHNldFxuICAgKi9cbiAgcmVhZG9ubHkgYWxhcm1EZXNjcmlwdGlvbj86IHN0cmluZztcblxuICAvKipcbiAgICogT3B0aW9uYWwgU05TIHRvcGljIHRoYXQgcmVjZWl2ZXMgdGhlIGFsYXJtIGFjdGlvbi5cbiAgICpcbiAgICogSW5jaWRlbnQgcm91dGluZyBpcyBkZXBsb3ltZW50IHBvbGljeSwgc28gdGhlIHRvcGljIGlzIHN1cHBsaWVkIGJ5IHRoZVxuICAgKiBhcHBsaWNhdGlvbiByYXRoZXIgdGhhbiBjcmVhdGVkIGhlcmUuIExlYXZlIGl0IHVuc2V0IHRvIHB1Ymxpc2ggdGhlIGFsYXJtXG4gICAqIHdpdGhvdXQgYW4gYWN0aW9uIGFuZCB3aXJlIHJvdXRpbmcgZWxzZXdoZXJlLlxuICAgKiBAZGVmYXVsdCAtIG5vIGFsYXJtIGFjdGlvblxuICAgKi9cbiAgcmVhZG9ubHkgYWxhcm1Ub3BpYz86IHNucy5JVG9waWM7XG59XG5cbi8qKlxuICogQWxhcm1zIHdoZW4gQXBwVGhlb3J5IHJlZnVzYWwgb3V0Y29tZXMgc3Bpa2UuXG4gKlxuICogQW4gb3BlcmF0aW9uIGNhbiBiZSByZWZ1c2VkIGJlZm9yZSBpdCBkb2VzIGFueSB3b3JrIOKAlCBhIHByb2R1Y2VyIHJlZnVzZWQgZm9yXG4gKiB3cml0aW5nIG91dHNpZGUgaXRzIHR5cGUgcHJlZml4IG9yIGludG8gYW4gdW5rbm93biBuYW1lc3BhY2UsIGEgY29uc3VtZXJcbiAqIHJlZnVzZWQgZm9yIGEgc3RhbGUgc2VxdWVuY2UuIFRoZSByZWZ1c2FsIGlzIGNvcnJlY3QgYmVoYXZpb3IsIHNvIGl0IGRvZXMgbm90XG4gKiBhcHBlYXIgaW4gdGhlIGVycm9yIGVudmVsb3BlIGFuZCB0aGUgcmVxdWVzdCBtZXRyaWNzIGRvIG5vdCBtb3ZlOyB0aGUgb25seVxuICogc2lnbmFsIGlzIHRoZSBgYXBwdGhlb3J5LnJlZnVzYWxgIG1ldHJpYyB0aGUgcnVudGltZSByZWNvcmRzIHRocm91Z2hcbiAqIGBBcHAuUmVjb3JkUmVmdXNhbGAgKEdvKSwgYEFwcC5yZWNvcmRSZWZ1c2FsYCAoVHlwZVNjcmlwdCksIG9yXG4gKiBgQXBwLnJlY29yZF9yZWZ1c2FsYCAoUHl0aG9uKSBhbmQgdGhlIEVNRiBzaW5rIGVtaXRzLlxuICpcbiAqIENvbnN0cnVjdGluZyB0aGlzIGNvbnN0cnVjdCBpcyB3aGF0IGNyZWF0ZXMgdGhlIGFsYXJtLiBBbiBhcHBsaWNhdGlvbiB0aGF0XG4gKiBkb2VzIG5vdCBjb25zdHJ1Y3QgaXQgaGFzIG5vIHJlZnVzYWwgYWxhcm0sIHdoaWNoIGtlZXBzIFwicmVmdXNhbHMgYXJlIG5vdFxuICogZXhwZWN0ZWRcIiBhbiBleHBsaWNpdCBkZXBsb3ltZW50IGRlY2lzaW9uIHJhdGhlciB0aGFuIGEgZGVmYXVsdCB0aGUgZnJhbWV3b3JrXG4gKiBzaWxlbnRseSBhcHBsaWVzLlxuICpcbiAqIEBleGFtcGxlXG4gKiBuZXcgQXBwVGhlb3J5UmVmdXNhbEFsYXJtKHN0YWNrLCBcIlJlZnVzYWxBbGFybVwiLCB7XG4gKiAgIHNlcnZpY2VOYW1lOiBcInRoZW9yeW1jcC1ldmVudHNcIixcbiAqICAgcmVhc29uczogW1widHlwZV9vdXRzaWRlX3ByZWZpeFwiLCBcIm5hbWVzcGFjZV91bmtub3duXCIsIFwic3RhbGVfc2VxXCJdLFxuICogICB0aHJlc2hvbGQ6IDEsXG4gKiAgIHBlcmlvZDogRHVyYXRpb24ubWludXRlcyg1KSxcbiAqICAgYWxhcm1Ub3BpYzogaW5jaWRlbnRUb3BpYyxcbiAqIH0pO1xuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5UmVmdXNhbEFsYXJtIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqIFRoZSBtZXRyaWMgdGhlIGFsYXJtIGV2YWx1YXRlcy4gKi9cbiAgcHVibGljIHJlYWRvbmx5IHJlZnVzYWxzOiBjbG91ZHdhdGNoLklNZXRyaWM7XG5cbiAgLyoqIFRoZSByZWZ1c2FsIGFsYXJtLiAqL1xuICBwdWJsaWMgcmVhZG9ubHkgYWxhcm06IGNsb3Vkd2F0Y2guQWxhcm07XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeVJlZnVzYWxBbGFybVByb3BzID0ge30pIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgY29uc3QgbmFtZXNwYWNlID0gbm9ybWFsaXplZChwcm9wcy5tZXRyaWNOYW1lc3BhY2UsIFwiQXBwVGhlb3J5XCIpO1xuICAgIGNvbnN0IHNlcnZpY2UgPSBub3JtYWxpemVkKHByb3BzLnNlcnZpY2VOYW1lLCBcImFwcHRoZW9yeVwiKTtcbiAgICBjb25zdCBwZXJpb2QgPSBwcm9wcy5wZXJpb2QgPz8gRHVyYXRpb24ubWludXRlcyg1KTtcblxuICAgIGNvbnN0IGZpbHRlcnM6IFJlY29yZDxzdHJpbmcsIHN0cmluZyB8IHJlYWRvbmx5IHN0cmluZ1tdPiA9IHsgc2VydmljZSB9O1xuICAgIGNvbnN0IG9wZXJhdGlvbnMgPSBib3VuZGVkUmVmdXNhbExhYmVscyhwcm9wcy5vcGVyYXRpb25zKTtcbiAgICBpZiAob3BlcmF0aW9ucy5sZW5ndGggPiAwKSB7XG4gICAgICBmaWx0ZXJzLm9wZXJhdGlvbiA9IG9wZXJhdGlvbnM7XG4gICAgfVxuICAgIGNvbnN0IHJlYXNvbnMgPSBib3VuZGVkUmVmdXNhbExhYmVscyhwcm9wcy5yZWFzb25zKTtcbiAgICBpZiAocmVhc29ucy5sZW5ndGggPiAwKSB7XG4gICAgICBmaWx0ZXJzLnJlYXNvbiA9IHJlYXNvbnM7XG4gICAgfVxuXG4gICAgLy8gVGhlIGRvY3VtZW50ZWQgTWV0cmljcyBJbnNpZ2h0cyBncmFtbWFyIGhhcyBubyBgSU5gLCBubyBgT1JgLCBhbmQgbm9cbiAgICAvLyBwYXJlbnRoZXNlcywgc28gXCJ0aGlzIGRpbWVuc2lvbiBpcyBvbmUgb2YgdGhlc2UgdmFsdWVzXCIgaXMgb25lIHF1ZXJ5IHBlclxuICAgIC8vIHZhbHVlLCBzdW1tZWQuIENsb3VkV2F0Y2ggY2FwcyBhbiBhbGFybSdzIG1ldHJpYy1tYXRoIGdyYXBoIGF0IHRlblxuICAgIC8vIG1ldHJpY3MsIHNvIGEgY29uZmlndXJlZCBzZXQgdGhhdCB3b3VsZCBuZWVkIG1vcmUgcmVmdXNlcyBoZXJlIHJhdGhlclxuICAgIC8vIHRoYW4gZmFpbGluZyBhdCBkZXBsb3kgdGltZS5cbiAgICBjb25zdCBleHByZXNzaW9ucyA9IG1ldHJpY0luc2lnaHRzUXVlcmllcyhcbiAgICAgIG5hbWVzcGFjZSxcbiAgICAgIFJFRlVTQUxfU0NIRU1BX0RJTUVOU0lPTlMsXG4gICAgICBSRUZVU0FMX01FVFJJQ19OQU1FLFxuICAgICAgXCJTVU1cIixcbiAgICAgIGZpbHRlcnMsXG4gICAgKTtcbiAgICBpZiAoZXhwcmVzc2lvbnMubGVuZ3RoID4gTUVUUklDX01BVEhfQUxBUk1fTUVUUklDX0xJTUlUKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlSZWZ1c2FsQWxhcm06IG9wZXJhdGlvbnMgYW5kIHJlYXNvbnMgZXhwYW5kIHRvICR7ZXhwcmVzc2lvbnMubGVuZ3RofSBNZXRyaWNzIEluc2lnaHRzIHF1ZXJpZXMsIGAgK1xuICAgICAgICAgIGBidXQgYW4gYWxhcm0ncyBtZXRyaWMgbWF0aCBncmFwaCBjYW4gcmVmZXJlbmNlIGF0IG1vc3QgJHtNRVRSSUNfTUFUSF9BTEFSTV9NRVRSSUNfTElNSVR9IG1ldHJpY3M7IGAgK1xuICAgICAgICAgIFwibmFycm93IHRoZSBvcGVyYXRpb24gb3IgcmVhc29uIHNldFwiLFxuICAgICAgKTtcbiAgICB9XG5cbiAgICBjb25zdCBxdWVyeU1ldHJpY3MgPSBleHByZXNzaW9ucy5tYXAoXG4gICAgICAoZXhwcmVzc2lvbiwgaW5kZXgpID0+XG4gICAgICAgIG5ldyBjbG91ZHdhdGNoLk1hdGhFeHByZXNzaW9uKHtcbiAgICAgICAgICBleHByZXNzaW9uLFxuICAgICAgICAgIGxhYmVsOlxuICAgICAgICAgICAgZXhwcmVzc2lvbnMubGVuZ3RoID09PSAxXG4gICAgICAgICAgICAgID8gUkVGVVNBTF9NRVRSSUNfTkFNRVxuICAgICAgICAgICAgICA6IGAke1JFRlVTQUxfTUVUUklDX05BTUV9JHtpbmRleCArIDF9YCxcbiAgICAgICAgICBwZXJpb2QsXG4gICAgICAgIH0pLFxuICAgICk7XG4gICAgaWYgKHF1ZXJ5TWV0cmljcy5sZW5ndGggPT09IDEpIHtcbiAgICAgIHRoaXMucmVmdXNhbHMgPSBxdWVyeU1ldHJpY3NbMF07XG4gICAgfSBlbHNlIHtcbiAgICAgIGNvbnN0IHVzaW5nTWV0cmljczogUmVjb3JkPHN0cmluZywgY2xvdWR3YXRjaC5JTWV0cmljPiA9IHt9O1xuICAgICAgY29uc3Qgc3VtbWFuZHMgPSBxdWVyeU1ldHJpY3MubWFwKChtZXRyaWMsIGluZGV4KSA9PiB7XG4gICAgICAgIGNvbnN0IGlkID0gYHJlZnVzYWwke2luZGV4ICsgMX1gO1xuICAgICAgICB1c2luZ01ldHJpY3NbaWRdID0gbWV0cmljO1xuICAgICAgICByZXR1cm4gaWQ7XG4gICAgICB9KTtcbiAgICAgIHRoaXMucmVmdXNhbHMgPSBuZXcgY2xvdWR3YXRjaC5NYXRoRXhwcmVzc2lvbih7XG4gICAgICAgIGV4cHJlc3Npb246IHN1bW1hbmRzLmpvaW4oXCIgKyBcIiksXG4gICAgICAgIHVzaW5nTWV0cmljcyxcbiAgICAgICAgbGFiZWw6IFJFRlVTQUxfTUVUUklDX05BTUUsXG4gICAgICAgIHBlcmlvZCxcbiAgICAgIH0pO1xuICAgIH1cblxuICAgIHRoaXMuYWxhcm0gPSBuZXcgY2xvdWR3YXRjaC5BbGFybSh0aGlzLCBcIkFsYXJtXCIsIHtcbiAgICAgIG1ldHJpYzogdGhpcy5yZWZ1c2FscyxcbiAgICAgIHRocmVzaG9sZDogcHJvcHMudGhyZXNob2xkID8/IDEsXG4gICAgICBldmFsdWF0aW9uUGVyaW9kczogcHJvcHMuZXZhbHVhdGlvblBlcmlvZHMgPz8gMSxcbiAgICAgIGNvbXBhcmlzb25PcGVyYXRvcjpcbiAgICAgICAgY2xvdWR3YXRjaC5Db21wYXJpc29uT3BlcmF0b3IuR1JFQVRFUl9USEFOX09SX0VRVUFMX1RPX1RIUkVTSE9MRCxcbiAgICAgIHRyZWF0TWlzc2luZ0RhdGE6IGNsb3Vkd2F0Y2guVHJlYXRNaXNzaW5nRGF0YS5OT1RfQlJFQUNISU5HLFxuICAgICAgYWxhcm1OYW1lOiBwcm9wcy5hbGFybU5hbWUsXG4gICAgICBhbGFybURlc2NyaXB0aW9uOlxuICAgICAgICBwcm9wcy5hbGFybURlc2NyaXB0aW9uID8/XG4gICAgICAgIGBBcHBUaGVvcnkgcmVmdXNhbCBvdXRjb21lcyBmb3IgJHtzZXJ2aWNlfSByZWFjaGVkIHRoZSBjb25maWd1cmVkIHRocmVzaG9sZGAgK1xuICAgICAgICAgIChyZWFzb25zLmxlbmd0aCA+IDAgPyBgIChyZWFzb25zOiAke3JlYXNvbnMuam9pbihcIiwgXCIpfSlgIDogXCJcIiksXG4gICAgfSk7XG5cbiAgICBpZiAocHJvcHMuYWxhcm1Ub3BpYykge1xuICAgICAgdGhpcy5hbGFybS5hZGRBbGFybUFjdGlvbihuZXcgY2xvdWR3YXRjaEFjdGlvbnMuU25zQWN0aW9uKHByb3BzLmFsYXJtVG9waWMpKTtcbiAgICB9XG4gIH1cbn1cbiJdfQ==