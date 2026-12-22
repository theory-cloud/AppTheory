import {
  AppTheoryHttpApi,
  AppTheoryProtectedApiKind,
  AppTheoryProtectedApiRuleAction,
  AppTheoryProtectedPublicApi,
} from "@theory-cloud/apptheory-cdk";
import { CfnOutput, Stack } from "aws-cdk-lib";
import type { StackProps } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as route53 from "aws-cdk-lib/aws-route53";
import type { Construct } from "constructs";

const PUBLIC_ZONE_NAME = "example.com";
const ORIGIN_DOMAIN_NAME = `api-origin.${PUBLIC_ZONE_NAME}`;
const PUBLIC_DOMAIN_NAME = `api.${PUBLIC_ZONE_NAME}`;

/**
 * A protected public HTTP API: an API Gateway v2 HTTP API behind CloudFront.
 *
 * The stack states only the inputs the construct asks for. Everything the three
 * AWS rules require — the default endpoint off, the API custom domain as the
 * CloudFront origin, the CLOUDFRONT-scope web ACL, and no regional association
 * (which an HTTP API stage cannot have) — is the construct's output, not the
 * stack's.
 */
export class AppTheoryProtectedPublicApiHttpExample extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const publicZone = new route53.PublicHostedZone(this, "PublicZone", {
      zoneName: PUBLIC_ZONE_NAME,
    });

    const handler = new lambda.Function(this, "Handler", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "index.handler",
      code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 204 });"),
    });

    const api = new AppTheoryHttpApi(this, "Api", { handler });

    const protectedApi = new AppTheoryProtectedPublicApi(this, "ProtectedApi", {
      apiKind: AppTheoryProtectedApiKind.HTTP_API,
      httpApi: api.api,
      httpStage: api.stage,
      originDomainName: ORIGIN_DOMAIN_NAME,
      originHostedZone: publicZone,
      publicDomainNames: [PUBLIC_DOMAIN_NAME],
      namePrefix: "example-protected-http-api",
      // An application-specific rule on top of the shipped baseline. The
      // baseline is not edited, renamed or re-prioritised to make room.
      ruleAdditions: [
        {
          name: "ExampleAnonymousIpList",
          priority: 5,
          managedRuleGroupName: "AWSManagedRulesAnonymousIpList",
          action: AppTheoryProtectedApiRuleAction.BLOCK,
        },
      ],
    });

    new CfnOutput(this, "DistributionDomainName", {
      value: protectedApi.distribution.distributionDomainName,
    });
    new CfnOutput(this, "DistributionId", { value: protectedApi.distribution.distributionId });
    new CfnOutput(this, "ApiOriginDomainName", { value: protectedApi.originDomainName });
    new CfnOutput(this, "EdgeWebAclArn", { value: protectedApi.edgeWebAclArn });
  }
}
