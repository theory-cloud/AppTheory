import { Stack } from "aws-cdk-lib";
import type { Construct } from "constructs";

/**
 * The ARN of the account's default EventBridge bus in this stack's account and
 * Region.
 *
 * `events.Rule` places a rule with no explicit bus on the default bus, and the
 * default bus has no construct to ask for its ARN, so it is composed here from
 * the stack's own account and Region. A grant on it is as narrow as the
 * resource gets: one bus, in one account, in one Region.
 */
export function defaultEventBusArn(scope: Construct): string {
  return Stack.of(scope).formatArn({
    service: "events",
    resource: "event-bus",
    resourceName: "default",
  });
}
