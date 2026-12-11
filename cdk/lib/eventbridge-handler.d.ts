import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";
export interface AppTheoryEventBridgeHandlerProps {
    readonly handler: lambda.IFunction;
    readonly schedule: events.Schedule;
    readonly ruleName?: string;
    readonly enabled?: boolean;
    readonly description?: string;
    /**
     * Optional configuration for the Lambda target (DLQ, input, retries, max event age, etc).
     * Passed through to `aws-events-targets.LambdaFunction`.
     */
    readonly targetProps?: targets.LambdaFunctionProps;
    /**
     * Whether to grant the target `events:PutEvents` on the bus the rule runs on.
     *
     * A schedule-driven handler publishes back to that bus; without the grant the
     * publish fails at run time with AccessDenied while synthesis says nothing.
     * The grant is exactly `events:PutEvents` on exactly the default bus ARN — the
     * bus this construct's rule is attached to — never a wildcard and never
     * `events:*`.
     *
     * Set false for a handler this construct cannot modify (an imported function
     * with no local role) or for one that genuinely never publishes.
     *
     * @default true
     */
    readonly grantPutEvents?: boolean;
}
export declare class AppTheoryEventBridgeHandler extends Construct {
    readonly rule: events.Rule;
    constructor(scope: Construct, id: string, props: AppTheoryEventBridgeHandlerProps);
}
