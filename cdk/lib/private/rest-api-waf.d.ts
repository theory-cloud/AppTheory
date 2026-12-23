import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";
import type { AppTheoryRegionalWafOptions } from "../regional-waf";
export interface AppTheoryRestApiWafResources {
    readonly webAcl?: wafv2.CfnWebACL;
    readonly wafAssociation: wafv2.CfnWebACLAssociation;
}
export declare function configureRestApiRegionalWaf(scope: Construct, api: apigw.RestApi, stage: apigw.IStage, input: boolean | AppTheoryRegionalWafOptions, defaultMetricName: string): AppTheoryRestApiWafResources;
/**
 * The ARN a REGIONAL-scope WAFv2 association targets for a REST API stage:
 * `arn:${partition}:apigateway:${region}::/restapis/${apiId}/stages/${stageName}`.
 *
 * Exported so the protected public API construct associates its REGIONAL-scope
 * ACL through the one ARN shape this repository already authors. There is no
 * equivalent for an API Gateway v2 HTTP API stage: AWS WAFv2 does not accept
 * that association at all.
 */
export declare function restApiStageArn(api: apigw.RestApi, stage: apigw.IStage): string;
