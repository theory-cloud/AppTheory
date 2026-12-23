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
exports.AppTheoryDynamoDBStreamMapping = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const lambda = __importStar(require("aws-cdk-lib/aws-lambda"));
const lambdaEventSources = __importStar(require("aws-cdk-lib/aws-lambda-event-sources"));
const constructs_1 = require("constructs");
const stream_mapping_on_failure_1 = require("./private/stream-mapping-on-failure");
class AppTheoryDynamoDBStreamMapping extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryDynamoDBStreamMapping", version: "7.12.0-rc.1" };
    constructor(scope, id, props) {
        super(scope, id);
        (0, stream_mapping_on_failure_1.assertEventSourceDlq)("AppTheoryDynamoDBStreamMapping", props.onFailure);
        props.consumer.addEventSource(new lambdaEventSources.DynamoEventSource(props.table, {
            startingPosition: props.startingPosition ?? lambda.StartingPosition.LATEST,
            batchSize: props.batchSize,
            bisectBatchOnError: props.bisectBatchOnError,
            parallelizationFactor: props.parallelizationFactor,
            retryAttempts: props.retryAttempts,
            maxBatchingWindow: props.maxBatchingWindow,
            maxRecordAge: props.maxRecordAge,
            reportBatchItemFailures: props.reportBatchItemFailures ?? true,
            onFailure: props.onFailure,
        }));
    }
}
exports.AppTheoryDynamoDBStreamMapping = AppTheoryDynamoDBStreamMapping;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZHluYW1vZGItc3RyZWFtLW1hcHBpbmcuanMiLCJzb3VyY2VzIjpbImR5bmFtb2RiLXN0cmVhbS1tYXBwaW5nLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFFQSxNQUFZLE1BQU0sbURBQStCO0FBQ2pELE1BQVksa0JBQWtCLGlFQUE2QztBQUMzRSwyQ0FBdUM7QUFFdkMsbUZBQTJFO0FBbUMzRSxvQ0FBNEMsU0FBUSxzQkFBUzs7SUFDM0QsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUEwQztRQUNsRixLQUFLLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBRWpCLElBQUEsZ0RBQW9CLEVBQUMsZ0NBQWdDLEVBQUUsS0FBSyxDQUFDLFNBQVMsQ0FBQyxDQUFDO1FBRXhFLEtBQUssQ0FBQyxRQUFRLENBQUMsY0FBYyxDQUMzQixJQUFJLGtCQUFrQixDQUFDLGlCQUFpQixDQUFDLEtBQUssQ0FBQyxLQUFLLEVBQUU7WUFDcEQsZ0JBQWdCLEVBQUUsS0FBSyxDQUFDLGdCQUFnQixJQUFJLE1BQU0sQ0FBQyxnQkFBZ0IsQ0FBQyxNQUFNO1lBQzFFLFNBQVMsRUFBRSxLQUFLLENBQUMsU0FBUztZQUMxQixrQkFBa0IsRUFBRSxLQUFLLENBQUMsa0JBQWtCO1lBQzVDLHFCQUFxQixFQUFFLEtBQUssQ0FBQyxxQkFBcUI7WUFDbEQsYUFBYSxFQUFFLEtBQUssQ0FBQyxhQUFhO1lBQ2xDLGlCQUFpQixFQUFFLEtBQUssQ0FBQyxpQkFBaUI7WUFDMUMsWUFBWSxFQUFFLEtBQUssQ0FBQyxZQUFZO1lBQ2hDLHVCQUF1QixFQUFFLEtBQUssQ0FBQyx1QkFBdUIsSUFBSSxJQUFJO1lBQzlELFNBQVMsRUFBRSxLQUFLLENBQUMsU0FBUztTQUMzQixDQUFDLENBQ0gsQ0FBQztJQUNKLENBQUM7Q0FDRiIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB0eXBlIHsgRHVyYXRpb24gfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCB0eXBlICogYXMgZHluYW1vZGIgZnJvbSBcImF3cy1jZGstbGliL2F3cy1keW5hbW9kYlwiO1xuaW1wb3J0ICogYXMgbGFtYmRhIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbGFtYmRhXCI7XG5pbXBvcnQgKiBhcyBsYW1iZGFFdmVudFNvdXJjZXMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sYW1iZGEtZXZlbnQtc291cmNlc1wiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHsgYXNzZXJ0RXZlbnRTb3VyY2VEbHEgfSBmcm9tIFwiLi9wcml2YXRlL3N0cmVhbS1tYXBwaW5nLW9uLWZhaWx1cmVcIjtcblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlEeW5hbW9EQlN0cmVhbU1hcHBpbmdQcm9wcyB7XG4gIHJlYWRvbmx5IGNvbnN1bWVyOiBsYW1iZGEuRnVuY3Rpb247XG4gIHJlYWRvbmx5IHRhYmxlOiBkeW5hbW9kYi5JVGFibGU7XG4gIHJlYWRvbmx5IHN0YXJ0aW5nUG9zaXRpb24/OiBsYW1iZGEuU3RhcnRpbmdQb3NpdGlvbjtcbiAgcmVhZG9ubHkgYmF0Y2hTaXplPzogbnVtYmVyO1xuICByZWFkb25seSBiaXNlY3RCYXRjaE9uRXJyb3I/OiBib29sZWFuO1xuICByZWFkb25seSBwYXJhbGxlbGl6YXRpb25GYWN0b3I/OiBudW1iZXI7XG4gIHJlYWRvbmx5IHJldHJ5QXR0ZW1wdHM/OiBudW1iZXI7XG4gIHJlYWRvbmx5IG1heEJhdGNoaW5nV2luZG93PzogRHVyYXRpb247XG4gIHJlYWRvbmx5IG1heFJlY29yZEFnZT86IER1cmF0aW9uO1xuICByZWFkb25seSByZXBvcnRCYXRjaEl0ZW1GYWlsdXJlcz86IGJvb2xlYW47XG5cbiAgLyoqXG4gICAqIERlc3RpbmF0aW9uIGZvciB0aGUgcmVjb3JkcyBMYW1iZGEgZGlzY2FyZHMgYWZ0ZXIgcmV0cmllcyBhcmUgZXhoYXVzdGVkIG9yIGBtYXhSZWNvcmRBZ2VgIGVsYXBzZXMuXG4gICAqXG4gICAqIFBhc3MgYW4gZXZlbnQgc291cmNlIERMUSwgc3VjaCBhcyBgbmV3IGxhbWJkYUV2ZW50U291cmNlcy5TcXNEbHEocXVldWUpYCBvclxuICAgKiBgbmV3IGxhbWJkYUV2ZW50U291cmNlcy5TbnNEbHEodG9waWMpYC4gQmluZGluZyB0aGF0IERMUSBncmFudHMgdGhlIGNvbnN1bWVyIHJvbGUgZXhhY3RseSB0aGVcbiAgICogcGVybWlzc2lvbiB0aGUgZGVzdGluYXRpb24gbmVlZHMgKGBzcXM6U2VuZE1lc3NhZ2VgIG9yIGBzbnM6UHVibGlzaGApOyBhbiBBbWF6b24gUzMgYnVja2V0XG4gICAqIChgbmV3IGxhbWJkYUV2ZW50U291cmNlcy5TM09uRmFpbHVyZURlc3RpbmF0aW9uKGJ1Y2tldClgKSBpcyBhbHNvIHN1cHBvcnRlZC5cbiAgICpcbiAgICogVGhlIGRlc3RpbmF0aW9uIHJlY2VpdmVzIG1ldGFkYXRhIGFib3V0IHRoZSBkaXNjYXJkZWQgYmF0Y2gsIG5vdCB0aGUgcmVjb3JkcyB0aGVtc2VsdmVzOiB0aGVcbiAgICogc2hhcmQgSUQgYW5kIHNlcXVlbmNlIG51bWJlcnMgaWRlbnRpZnkgcmVjb3JkcyB0byByZS1yZWFkIGZyb20gdGhlIHN0cmVhbSB3aGlsZSB0aGV5IGFyZSBzdGlsbFxuICAgKiBpbnNpZGUgdGhlIHN0cmVhbSByZXRlbnRpb24gd2luZG93LiBJdCBvbmx5IHJlY2VpdmVzIGFueXRoaW5nIG9uY2UgcmV0cmllcyBhcmUgZXhoYXVzdGVkIG9yXG4gICAqIGBtYXhSZWNvcmRBZ2VgIGlzIGV4Y2VlZGVkLCBzbyBhIG1hcHBpbmcgdGhhdCBsZWF2ZXMgYm90aCB1bmJvdW5kZWQgKHRoZSBBV1MgTGFtYmRhIGRlZmF1bHQgaXNcbiAgICogYC0xYCwgcmV0cnkgdW50aWwgdGhlIHJlY29yZCBleHBpcmVzKSBoYXMgbm90aGluZyB0byBzZW5kLiBQYWlyIHRoaXMgcHJvcCB3aXRoIGEgYm91bmRlZFxuICAgKiBgcmV0cnlBdHRlbXB0c2AgYW5kIGBiaXNlY3RCYXRjaE9uRXJyb3I6IHRydWVgIHNvIGEgcG9pc29uIHJlY29yZCBpcyByZXRhaW5lZCBmb3IgcmVwYWlyIGluc3RlYWRcbiAgICogb2YgYmxvY2tpbmcgaXRzIHNoYXJkLlxuICAgKlxuICAgKiBAZGVmYXVsdCAtIGRpc2NhcmRlZCByZWNvcmRzIGFyZSBkcm9wcGVkXG4gICAqL1xuICByZWFkb25seSBvbkZhaWx1cmU/OiBsYW1iZGEuSUV2ZW50U291cmNlRGxxO1xufVxuXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5RHluYW1vREJTdHJlYW1NYXBwaW5nIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUR5bmFtb0RCU3RyZWFtTWFwcGluZ1Byb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIGFzc2VydEV2ZW50U291cmNlRGxxKFwiQXBwVGhlb3J5RHluYW1vREJTdHJlYW1NYXBwaW5nXCIsIHByb3BzLm9uRmFpbHVyZSk7XG5cbiAgICBwcm9wcy5jb25zdW1lci5hZGRFdmVudFNvdXJjZShcbiAgICAgIG5ldyBsYW1iZGFFdmVudFNvdXJjZXMuRHluYW1vRXZlbnRTb3VyY2UocHJvcHMudGFibGUsIHtcbiAgICAgICAgc3RhcnRpbmdQb3NpdGlvbjogcHJvcHMuc3RhcnRpbmdQb3NpdGlvbiA/PyBsYW1iZGEuU3RhcnRpbmdQb3NpdGlvbi5MQVRFU1QsXG4gICAgICAgIGJhdGNoU2l6ZTogcHJvcHMuYmF0Y2hTaXplLFxuICAgICAgICBiaXNlY3RCYXRjaE9uRXJyb3I6IHByb3BzLmJpc2VjdEJhdGNoT25FcnJvcixcbiAgICAgICAgcGFyYWxsZWxpemF0aW9uRmFjdG9yOiBwcm9wcy5wYXJhbGxlbGl6YXRpb25GYWN0b3IsXG4gICAgICAgIHJldHJ5QXR0ZW1wdHM6IHByb3BzLnJldHJ5QXR0ZW1wdHMsXG4gICAgICAgIG1heEJhdGNoaW5nV2luZG93OiBwcm9wcy5tYXhCYXRjaGluZ1dpbmRvdyxcbiAgICAgICAgbWF4UmVjb3JkQWdlOiBwcm9wcy5tYXhSZWNvcmRBZ2UsXG4gICAgICAgIHJlcG9ydEJhdGNoSXRlbUZhaWx1cmVzOiBwcm9wcy5yZXBvcnRCYXRjaEl0ZW1GYWlsdXJlcyA/PyB0cnVlLFxuICAgICAgICBvbkZhaWx1cmU6IHByb3BzLm9uRmFpbHVyZSxcbiAgICAgIH0pLFxuICAgICk7XG4gIH1cbn1cbiJdfQ==