import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";

import { defaultEventBusArn } from "./private/default-event-bus";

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

export class AppTheoryEventBridgeHandler extends Construct {
  public readonly rule: events.Rule;

  constructor(scope: Construct, id: string, props: AppTheoryEventBridgeHandlerProps) {
    super(scope, id);

    this.rule = new events.Rule(this, "Rule", {
      ruleName: props.ruleName,
      description: props.description,
      schedule: props.schedule,
      enabled: props.enabled,
    });

    this.rule.addTarget(new targets.LambdaFunction(props.handler, props.targetProps));

    // Residual row 75: the target was wired and nothing else was granted, so the
    // handler had no permission to publish the event its own rule delivers.
    if (props.grantPutEvents ?? true) {
      props.handler.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["events:PutEvents"],
          resources: [defaultEventBusArn(this)],
        }),
      );
    }
  }
}
