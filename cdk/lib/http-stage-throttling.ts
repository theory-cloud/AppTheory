import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";

/**
 * A stage-level throttle, named the way the HTTP API stage props name it.
 */
export interface AppTheoryStageThrottle {
  readonly rateLimit?: number;
  readonly burstLimit?: number;
}

/**
 * Apply a stage-level throttle to the stage the construct already has, in place.
 *
 * Handing a throttle to `HttpStage`'s `throttle` prop forced the construct down
 * its explicit-stage branch, so the stage the stack deployed without a throttle
 * (`DefaultStage`, one logical id) was replaced by a second stage resource
 * (`Stage`, another logical id) the first time a throttle was set. Both are
 * named `$default`, and CloudFormation's update had to delete the first one -
 * which API Gateway refuses, because the `$default` stage is the API's default
 * stage (Factory docs/173 item 30, THE-3930).
 *
 * Writing `DefaultRouteSettings` on the existing stage's L1 instead keeps one
 * stage resource for the life of the stack: enabling, changing or removing the
 * throttle is a property update on the same logical id, so no resource is
 * replaced. The property is exactly the one `HttpStage` writes for its own
 * `throttle` prop, so a stack that already carries a throttle synthesizes the
 * same `DefaultRouteSettings` it did before.
 *
 * The construct owns `DefaultRouteSettings` on its stage; a throttle that is not
 * a positive finite number is refused by name rather than synthesized into a
 * stage API Gateway rejects.
 */
export function applyStageThrottle(
  stage: apigwv2.IStage,
  construct: string,
  throttle: AppTheoryStageThrottle,
): void {
  const { rateLimit, burstLimit } = throttle;
  if (rateLimit === undefined && burstLimit === undefined) {
    return;
  }
  if (rateLimit !== undefined && (!Number.isFinite(rateLimit) || rateLimit <= 0)) {
    throw new Error(
      `${construct}: stage.throttlingRateLimit must be a positive finite number (got ${JSON.stringify(rateLimit)})`,
    );
  }
  if (burstLimit !== undefined && (!Number.isFinite(burstLimit) || burstLimit <= 0)) {
    throw new Error(
      `${construct}: stage.throttlingBurstLimit must be a positive finite number (got ${JSON.stringify(burstLimit)})`,
    );
  }

  const cfnStage = stage.node.defaultChild as apigwv2.CfnStage;
  const settings: { throttlingRateLimit?: number; throttlingBurstLimit?: number } = {};
  if (rateLimit !== undefined) {
    settings.throttlingRateLimit = rateLimit;
  }
  if (burstLimit !== undefined) {
    settings.throttlingBurstLimit = burstLimit;
  }
  cfnStage.defaultRouteSettings = settings;
}
