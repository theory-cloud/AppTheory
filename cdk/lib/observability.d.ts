import { Duration } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import { Construct } from "constructs";
/**
 * Dimensions for AppTheory EMF request metrics.
 *
 * The runtime emits metrics in namespace `AppTheory` with metric names
 * `RequestCount`, `RequestDuration`, and `RequestErrors`. The emitted dimension
 * tuple is exactly `service`, `method`, `route`, `status_class`, and
 * `error_code`; Metrics Insights `FROM SCHEMA(...)` matches only a metric whose
 * dimension set is exactly the listed set, so these props mirror the emitted
 * tuple and nothing else. A narrower filter slices on the bounded values the
 * runtime actually emits: the matched route template rather than a concrete
 * path, the status class rather than a raw status code, and no tenant dimension
 * at all, because an unverified caller-supplied tenant hint must not become a
 * CloudWatch dimension.
 */
export interface AppTheoryRequestMetricDimensions {
    /**
     * AppTheory service dimension.
     * @default "apptheory"
     */
    readonly service?: string;
    /**
     * HTTP method dimension.
     * @default undefined
     */
    readonly method?: string;
    /**
     * HTTP route template dimension.
     *
     * This is the bounded route label the runtime emits: a registered route
     * template, or `unmatched` for a request that matched no route. There is no
     * prop for the concrete request path, because the runtime never dimensions on
     * one.
     * @default undefined
     */
    readonly route?: string;
    /**
     * HTTP status class dimension (`1xx` through `5xx`, or `unknown`).
     *
     * There is no prop for the raw status code, because the runtime dimensions on
     * the finite class.
     * @default undefined
     */
    readonly statusClass?: string;
    /**
     * Error code dimension.
     * @default undefined
     */
    readonly errorCode?: string;
}
export interface AppTheoryObservabilityProps {
    /**
     * CloudWatch metric namespace emitted by AppTheory EMF sinks.
     * @default "AppTheory"
     */
    readonly metricNamespace?: string;
    /**
     * Service dimension emitted by the runtime.
     * @default "apptheory"
     */
    readonly serviceName?: string;
    /**
     * Optional dimension filters for alarm Metrics Insights queries.
     *
     * The runtime emits only the full AppTheory EMF dimension set, so default
     * alarms use Metrics Insights over that schema instead of service-only
     * CloudWatch metric dimensions.
     *
     * Dashboard search widgets also use the full AppTheory EMF schema.
     * @default { service: serviceName }
     */
    readonly alarmDimensions?: AppTheoryRequestMetricDimensions;
    /**
     * Dashboard name.
     * @default undefined
     */
    readonly dashboardName?: string;
    /**
     * Metric period.
     * @default Duration.minutes(5)
     */
    readonly period?: Duration;
    /**
     * Request error alarm threshold over the period.
     * @default 1
     */
    readonly requestErrorThreshold?: number;
    /**
     * Request duration alarm threshold in milliseconds.
     * @default 1000
     */
    readonly requestDurationThresholdMs?: number;
    /**
     * Alarm evaluation periods.
     * @default 1
     */
    readonly evaluationPeriods?: number;
    /**
     * Whether to create the dashboard.
     * @default true
     */
    readonly createDashboard?: boolean;
}
/**
 * Dashboard and alarms for AppTheory's first-party runtime metrics.
 */
export declare class AppTheoryObservability extends Construct {
    readonly dashboard?: cloudwatch.Dashboard;
    readonly requestCount: cloudwatch.IMetric;
    readonly requestDuration: cloudwatch.IMetric;
    readonly requestErrors: cloudwatch.IMetric;
    readonly requestErrorsAlarm: cloudwatch.Alarm;
    readonly requestDurationAlarm: cloudwatch.Alarm;
    constructor(scope: Construct, id: string, props?: AppTheoryObservabilityProps);
}
