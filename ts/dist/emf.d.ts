import type { MetricRecord, ObservabilityHooks } from "./app.js";
export interface EMFMetricSinkOptions {
    namespace?: string;
    service?: string;
    write?: (line: string) => void;
    clock?: () => Date;
}
export declare class EMFMetricSink {
    private readonly namespace;
    private readonly service;
    private readonly writeLine;
    private readonly clock;
    constructor(options?: EMFMetricSinkOptions);
    /**
     * Records one AppTheory metric as one EMF JSON log line.
     *
     * The sink encodes the two metric families the runtime emits: the per-request
     * `apptheory.request` record and the per-refusal `apptheory.refusal` record.
     * Any other name is not an AppTheory metric and is dropped, so a caller
     * cannot mint an AppTheory dimension tuple the framework does not own.
     */
    recordMetric(record: MetricRecord): void;
    /**
     * Returns the exact JSON log line for one structured refusal outcome.
     *
     * The dimension tuple is bounded to the service, the refusing operation, and
     * the reason code, and nothing else: no tenant, request, record, or resource
     * identifier can reach it, so a busy tenant or a per-id label cannot mint an
     * unbounded number of CloudWatch series. The sink re-derives both labels
     * through the runtime's bounding rule rather than trusting the tags it is
     * handed, so the guarantee holds even for a caller that reaches the sink
     * directly.
     */
    encodeRefusalMetric(record: MetricRecord): string;
    encodeMetric(record: MetricRecord): string;
}
export declare function createEMFMetricSink(options?: EMFMetricSinkOptions): EMFMetricSink;
export declare function hooksFromEMFMetricSink(sink: EMFMetricSink | null | undefined): ObservabilityHooks;
//# sourceMappingURL=emf.d.ts.map