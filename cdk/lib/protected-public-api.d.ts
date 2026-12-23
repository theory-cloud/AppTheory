import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";
import { AppTheoryProtectedApiBaselineRule, AppTheoryProtectedApiLegitimateJourneyBudget, AppTheoryProtectedApiRuleAddition } from "./protected-public-api-rules";
/**
 * Which API Gateway API the protected public API fronts.
 */
export declare enum AppTheoryProtectedApiKind {
    /**
     * An API Gateway v2 HTTP API.
     */
    HTTP_API = "HTTP_API",
    /**
     * An API Gateway v1 REST API.
     */
    REST_API = "REST_API"
}
export interface AppTheoryProtectedPublicApiProps {
    /**
     * Which API this construct protects. Required: the two kinds take different
     * AWS shapes, so an unstated kind cannot be inferred safely.
     */
    readonly apiKind: AppTheoryProtectedApiKind;
    /**
     * The HTTP API (API Gateway v2) to protect. Required when `apiKind` is
     * `HTTP_API`.
     *
     * The construct sets `DisableExecuteApiEndpoint: true` on the API's
     * `AWS::ApiGatewayV2::Api` as a property override — the API is already
     * constructed when the construct runs — and proves the emitted template
     * carries it at synthesis, so the API's `execute-api` default endpoint is off
     * and the API answers only its custom domain. `AppTheoryMcpServer`'s
     * attach-mode `originReachability: DISABLED` proof reads the same emitted
     * property, so a consumer composes the two with nothing of its own.
     */
    readonly httpApi?: apigwv2.IHttpApi;
    /**
     * The HTTP API stage the custom-domain mapping targets.
     * @default the HTTP API's default stage
     */
    readonly httpStage?: apigwv2.IStage;
    /**
     * The REST API (API Gateway v1) to protect. Required when `apiKind` is
     * `REST_API`.
     *
     * The construct sets `DisableExecuteApiEndpoint: true` on the API's
     * `AWS::ApiGateway::RestApi` as a property override and proves the emitted
     * template carries it at synthesis.
     */
    readonly restApi?: apigw.RestApi;
    /**
     * The REST API stage the base-path mapping targets.
     * @default the REST API's deployment stage
     */
    readonly restStage?: apigw.Stage;
    /**
     * The API Gateway custom domain name — and the CloudFront origin host.
     *
     * This is the name the API answers on and the name CloudFront calls. It must
     * be a domain the consumer controls; a raw `execute-api` host is refused at
     * synthesis.
     */
    readonly originDomainName: string;
    /**
     * The hosted zone that holds the origin domain's record onto API Gateway.
     */
    readonly originHostedZone: route53.IHostedZone;
    /**
     * The public domain names viewers use — the distribution's aliases.
     */
    readonly publicDomainNames: string[];
    /**
     * The hosted zone that holds the public aliases.
     * @default props.originHostedZone
     */
    readonly publicHostedZone?: route53.IHostedZone;
    /**
     * The regional certificate the API custom domain presents, covering
     * `originDomainName`.
     *
     * @default the construct creates one and validates it by DNS in
     * `props.originHostedZone`
     */
    readonly originCertificate?: acm.ICertificate;
    /**
     * The `us-east-1` certificate the distribution presents to viewers, covering
     * `props.publicDomainNames`.
     *
     * A CloudFront viewer certificate lives in `us-east-1`, and this construct
     * synthesizes for `us-east-1` only: a stack in any other region is refused at
     * synthesis whether or not this prop is supplied, because the CLOUDFRONT-scope
     * web ACL the distribution takes lives in `us-east-1` too. Supplying a
     * certificate chooses the certificate; it does not make another region viable.
     *
     * @default the construct creates one and validates it by DNS in
     * `props.publicHostedZone`, in the stack's own `us-east-1` region
     */
    readonly viewerCertificate?: acm.ICertificate;
    /**
     * Whether the construct associates a REGIONAL-scope web ACL with the API
     * Gateway stage.
     *
     * For `REST_API` the answer is the shape: the construct creates the
     * REGIONAL-scope ACL from the shipped baseline and associates it with the
     * REST stage, and `false` is refused.
     *
     * For `HTTP_API` any truthy value is refused at synthesis: an API Gateway v2
     * HTTP API stage is not a supported regional WAFv2 association target, so no
     * code path of this construct can produce that association. Leaving it unset
     * authors no regional ACL at all; the distribution's CLOUDFRONT-scope ACL is
     * authored either way.
     *
     * @default - `REST_API` always authors the REGIONAL-scope ACL and its stage
     * association, so `false` is refused; `HTTP_API` authors no regional ACL when
     * the prop is unset, and any truthy value is refused
     */
    readonly regionalWaf?: boolean;
    /**
     * An existing CLOUDFRONT-scope web ACL ARN to attach to the distribution.
     *
     * The ARN must be a WAFv2 web ACL ARN of the CLOUDFRONT scope —
     * `arn:<partition>:wafv2:us-east-1:<account>:global/webacl/<name>/<id>` — and
     * every other value is refused at synthesis, a REGIONAL-scope ARN included: a
     * CloudFront distribution takes a CLOUDFRONT-scope ACL. A consumer that
     * supplies an ARN takes responsibility for its rule set, which is why
     * supplying one is the consumer's explicit choice and not a default.
     *
     * @default the construct creates the CLOUDFRONT-scope ACL from the shipped
     * baseline
     */
    readonly edgeWebAclArn?: string;
    /**
     * Application-specific rules added on top of the shipped baseline.
     *
     * Additions are strictly additive: the baseline cannot be renamed,
     * re-prioritised, replaced or removed, and an addition cannot tighten the
     * baseline's per-IP cap below the legitimate-journey budget.
     */
    readonly ruleAdditions?: AppTheoryProtectedApiRuleAddition[];
    /**
     * Prefix for the web ACL names and the metric names this construct authors.
     * @default "apptheory-protected-public-api"
     */
    readonly namePrefix?: string;
    /**
     * Comment for the CloudFront distribution.
     * @default "AppTheory protected public API <first public domain>"
     */
    readonly comment?: string;
}
/**
 * A protected public API: API Gateway behind CloudFront, with the entry point
 * the platform requires and the web ACLs AWS actually accepts.
 *
 * The construct encodes the three AWS rules the 2026-12-17 M2 lab deploy found
 * the applications re-deriving. Each is a control the construct ships, so a
 * forbidden shape is refused at synthesis by name instead of at deploy time:
 *
 * 1. AWS WAFv2 cannot associate a regional web ACL with an API Gateway HTTP API
 *    stage. The regional targets are ALB, REST API (`/restapis/…`), AppSync,
 *    Cognito user pools, App Runner, Verified Access and Amplify. A `REST_API`
 *    gets a REGIONAL-scope ACL and its stage association; a `HTTP_API` gets
 *    neither, and no code path here can produce one.
 * 2. A public API with its default endpoint disabled answers only its API
 *    Gateway custom domain name, so the CloudFront origin is that custom domain
 *    — never a raw `execute-api` host, which answers 404 on every route.
 * 3. A CloudFront distribution takes a CLOUDFRONT-scope ACL; a REST API stage
 *    takes a REGIONAL-scope one. A regional ARN is refused on the distribution.
 *
 * Inputs: the API (HTTP or REST) and its stage, the public domain(s) behind
 * CloudFront, the origin domain and its hosted zone, the certificate (or the
 * inputs to make one), and the rule additions.
 *
 * Outputs: the distribution, the API custom domain, and the web ACL(s).
 */
export declare class AppTheoryProtectedPublicApi extends Construct {
    /**
     * The CloudFront distribution viewers reach.
     */
    readonly distribution: cloudfront.Distribution;
    /**
     * The API custom domain, a construct of the API's own kind: an
     * `AppTheoryApiDomain` for an HTTP API, or the REST API's `IPublicApiDomain`.
     */
    readonly httpApiDomain?: apigwv2.DomainName;
    /**
     * The REST API's custom domain (and base-path mapping target), for a
     * `REST_API`.
     */
    readonly restApiDomain?: apigw.DomainName;
    /**
     * The CloudFront origin host: the API custom domain name.
     */
    readonly originDomainName: string;
    /**
     * The CLOUDFRONT-scope web ACL attached to the distribution. Absent when the
     * consumer supplied `edgeWebAclArn`.
     */
    readonly edgeWebAcl?: wafv2.CfnWebACL;
    /**
     * The ARN of the CLOUDFRONT-scope web ACL the distribution carries. A consumer
     * supplied `props.edgeWebAclArn` is emitted trimmed of surrounding whitespace.
     */
    readonly edgeWebAclArn: string;
    /**
     * The REGIONAL-scope web ACL for a `REST_API` stage. Absent for a `HTTP_API`,
     * which has no such association.
     */
    readonly regionalWebAcl?: wafv2.CfnWebACL;
    /**
     * The REST API stage's web ACL association. Absent for a `HTTP_API`.
     */
    readonly regionalWafAssociation?: wafv2.CfnWebACLAssociation;
    /**
     * The M2 rule baseline every protected public API ships, in evaluation order,
     * with the record each rule comes from.
     *
     * Read-only: it is the specification a consumer inherits, not a knob. A
     * consumer that needs different rules grows the baseline through the contract;
     * additions append after it through `props.ruleAdditions`.
     */
    static baselineRules(): AppTheoryProtectedApiBaselineRule[];
    /**
     * The legitimate-journey budget the shipped baseline is sized to: the per-IP
     * cap, its window, and the stage throttling figures the M2 record pairs with
     * it.
     */
    static journeyBudget(): AppTheoryProtectedApiLegitimateJourneyBudget;
    constructor(scope: Construct, id: string, props: AppTheoryProtectedPublicApiProps);
}
/**
 * The legitimate-journey budget the shipped baseline is sized to, re-exported
 * so a consumer can read the cap it inherits.
 */
export declare const APP_THEORY_PROTECTED_API_BUDGET: AppTheoryProtectedApiLegitimateJourneyBudget;
