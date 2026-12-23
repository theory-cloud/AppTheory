import { Stack, Token } from "aws-cdk-lib";
import type { CfnResource } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as route53targets from "aws-cdk-lib/aws-route53-targets";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";

import { AppTheoryApiDomain } from "./api-domain";
import { AppTheoryCertificate } from "./certificate";
import {
  API_DEFAULT_ENDPOINT_PROPERTY,
  apiDefaultEndpointPosture,
  describeApiDefaultEndpointPosture,
} from "./private/api-default-endpoint-posture";
import { attachProtectedApiDecisionLog } from "./private/protected-api-decision-log";
import { restApiStageArn } from "./private/rest-api-waf";
import { RECOMMENDED_CLOUD_FRONT_SECURITY_POLICY, RECOMMENDED_HTTP_API_SECURITY_POLICY } from "./private/secure-defaults";
import {
  APP_THEORY_PROTECTED_API_JOURNEY_BUDGET,
  APP_THEORY_PROTECTED_API_RULE_BASELINE,
  AppTheoryProtectedApiBaselineRule,
  AppTheoryProtectedApiLegitimateJourneyBudget,
  AppTheoryProtectedApiRuleAddition,
  protectedApiWebAclRules,
  sanitizeWafMetricName,
} from "./protected-public-api-rules";

/**
 * Which API Gateway API the protected public API fronts.
 */
export enum AppTheoryProtectedApiKind {
  /**
   * An API Gateway v2 HTTP API.
   */
  HTTP_API = "HTTP_API",
  /**
   * An API Gateway v1 REST API.
   */
  REST_API = "REST_API",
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
export class AppTheoryProtectedPublicApi extends Construct {
  /**
   * The CloudFront distribution viewers reach.
   */
  public readonly distribution: cloudfront.Distribution;
  /**
   * The API custom domain, a construct of the API's own kind: an
   * `AppTheoryApiDomain` for an HTTP API, or the REST API's `IPublicApiDomain`.
   */
  public readonly httpApiDomain?: apigwv2.DomainName;
  /**
   * The REST API's custom domain (and base-path mapping target), for a
   * `REST_API`.
   */
  public readonly restApiDomain?: apigw.DomainName;
  /**
   * The CloudFront origin host: the API custom domain name.
   */
  public readonly originDomainName: string;
  /**
   * The CLOUDFRONT-scope web ACL attached to the distribution. Absent when the
   * consumer supplied `edgeWebAclArn`.
   */
  public readonly edgeWebAcl?: wafv2.CfnWebACL;
  /**
   * The ARN of the CLOUDFRONT-scope web ACL the distribution carries. A consumer
   * supplied `props.edgeWebAclArn` is emitted trimmed of surrounding whitespace.
   */
  public readonly edgeWebAclArn: string;
  /**
   * The REGIONAL-scope web ACL for a `REST_API` stage. Absent for a `HTTP_API`,
   * which has no such association.
   */
  public readonly regionalWebAcl?: wafv2.CfnWebACL;
  /**
   * The REST API stage's web ACL association. Absent for a `HTTP_API`.
   */
  public readonly regionalWafAssociation?: wafv2.CfnWebACLAssociation;

  /**
   * The M2 rule baseline every protected public API ships, in evaluation order,
   * with the record each rule comes from.
   *
   * Read-only: it is the specification a consumer inherits, not a knob. A
   * consumer that needs different rules grows the baseline through the contract;
   * additions append after it through `props.ruleAdditions`.
   */
  public static baselineRules(): AppTheoryProtectedApiBaselineRule[] {
    // Fresh copies, never the frozen table: the jsii kernel tags the values it
    // marshals, and a consumer in Go or Python must not be able to edit the
    // specification it inherits.
    return APP_THEORY_PROTECTED_API_RULE_BASELINE.map((rule) => ({
      name: rule.name,
      priority: rule.priority,
      managedRuleGroupName: rule.managedRuleGroupName,
      rateLimitPerIp: rule.rateLimitPerIp,
      countedRules: rule.countedRules ? [...rule.countedRules] : undefined,
      sourceRecord: rule.sourceRecord,
    }));
  }

  /**
   * The legitimate-journey budget the shipped baseline is sized to: the per-IP
   * cap, its window, and the stage throttling figures the M2 record pairs with
   * it.
   */
  public static journeyBudget(): AppTheoryProtectedApiLegitimateJourneyBudget {
    const budget = APP_THEORY_PROTECTED_API_JOURNEY_BUDGET;
    return {
      windowSeconds: budget.windowSeconds,
      requestsPerWindowPerIp: budget.requestsPerWindowPerIp,
      stageThrottlingRatePerSecond: budget.stageThrottlingRatePerSecond,
      stageThrottlingBurst: budget.stageThrottlingBurst,
      sourceRecord: budget.sourceRecord,
    };
  }

  constructor(scope: Construct, id: string, props: AppTheoryProtectedPublicApiProps) {
    super(scope, id);

    const kind = props.apiKind;
    if (kind !== AppTheoryProtectedApiKind.HTTP_API && kind !== AppTheoryProtectedApiKind.REST_API) {
      throw new Error(
        `AppTheoryProtectedPublicApi requires props.apiKind to be HTTP_API or REST_API (got ${String(kind)}): the two API kinds take different AWS shapes`,
      );
    }

    const originDomainName = requireConsumerDomain(props.originDomainName, "props.originDomainName", "the CloudFront origin");
    const publicDomainNames = requirePublicDomainNames(props.publicDomainNames, originDomainName);
    const originHostedZone = props.originHostedZone;
    if (!originHostedZone) {
      throw new Error(
        "AppTheoryProtectedPublicApi requires props.originHostedZone: the origin domain's record onto API Gateway cannot be authored without the zone it lives in",
      );
    }
    const publicHostedZone = props.publicHostedZone ?? originHostedZone;

    // Rule 1, as a control: an API Gateway v2 HTTP API stage has no regional
    // WAFv2 association target, and a REST API stage's association is the shape.
    if (kind === AppTheoryProtectedApiKind.HTTP_API && props.regionalWaf) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses props.regionalWaf on apiKind HTTP_API (${originDomainName}): AWS WAFv2 has no regional association target for an API Gateway v2 HTTP API stage — its regional targets are ALB, REST API (/restapis/…), AppSync, Cognito user pools, App Runner, Verified Access and Amplify. Declare the API as REST_API to get the REGIONAL-scope ACL and its stage association, or leave regionalWaf unset for the CLOUDFRONT-scope ACL on the distribution (rule 1)`,
      );
    }
    if (kind === AppTheoryProtectedApiKind.REST_API && props.regionalWaf === false) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses props.regionalWaf = false on apiKind REST_API (${originDomainName}): the REGIONAL-scope ACL and its stage association are part of the protected REST shape, so there is no way to omit them. Add rules through props.ruleAdditions; grow the baseline instead of dropping it`,
      );
    }

    // Rule 3, as a control: a CloudFront distribution takes a CLOUDFRONT-scope ACL.
    if (props.edgeWebAclArn !== undefined) {
      refuseRegionalEdgeWebAclArn(props.edgeWebAclArn, originDomainName);
    }

    // The construct is us-east-1 only, and says so before it authors anything:
    // the refusal is the same whether or not the consumer supplied a viewer
    // certificate or an edge ARN, which is what makes the message true in every
    // configuration.
    requireUsEastOne(this, originDomainName);

    const namePrefix = String(props.namePrefix ?? "apptheory-protected-public-api").trim() || "apptheory-protected-public-api";
    const metricPrefix = sanitizeWafMetricName(namePrefix);

    const originCertificate = props.originCertificate
      ?? new AppTheoryCertificate(this, "OriginCertificate", {
        domainName: originDomainName,
        hostedZone: originHostedZone,
      }).certificate;
    const viewerCertificate = props.viewerCertificate
      ?? createViewerCertificate(this, publicDomainNames, publicHostedZone);

    if (kind === AppTheoryProtectedApiKind.HTTP_API) {
      this.originDomainName = originDomainName;
      const httpApi = props.httpApi;
      if (!httpApi) {
        throw new Error(
          `AppTheoryProtectedPublicApi requires props.httpApi for apiKind HTTP_API (${originDomainName})`,
        );
      }
      if (props.restApi || props.restStage) {
        throw new Error(
          `AppTheoryProtectedPublicApi refuses props.restApi/props.restStage on apiKind HTTP_API (${originDomainName}): one protected public API per construct`,
        );
      }
      const cfnApi = requireDefaultChild(httpApi, "AWS::ApiGatewayV2::Api", "props.httpApi");
      establishDefaultEndpointPosture(this, cfnApi, originDomainName);
      const stage = props.httpStage ?? httpApi.defaultStage;
      if (!stage) {
        throw new Error(
          `AppTheoryProtectedPublicApi requires props.httpStage (${originDomainName}): the HTTP API declares no default stage for the custom-domain mapping`,
        );
      }
      const domain = new AppTheoryApiDomain(this, "ApiDomain", {
        domainName: originDomainName,
        certificate: originCertificate,
        httpApi,
        stage,
        hostedZone: originHostedZone,
        securityPolicy: RECOMMENDED_HTTP_API_SECURITY_POLICY,
      });
      this.httpApiDomain = domain.domainName;
    } else {
      this.originDomainName = originDomainName;
      const restApi = props.restApi;
      if (!restApi) {
        throw new Error(
          `AppTheoryProtectedPublicApi requires props.restApi for apiKind REST_API (${originDomainName})`,
        );
      }
      if (props.httpApi || props.httpStage) {
        throw new Error(
          `AppTheoryProtectedPublicApi refuses props.httpApi/props.httpStage on apiKind REST_API (${originDomainName}): one protected public API per construct`,
        );
      }
      const cfnApi = requireDefaultChild(restApi, "AWS::ApiGateway::RestApi", "props.restApi");
      establishDefaultEndpointPosture(this, cfnApi, originDomainName);
      const stage = props.restStage ?? restApi.deploymentStage;
      if (!stage) {
        throw new Error(
          `AppTheoryProtectedPublicApi requires props.restStage (${originDomainName}): the REST API declares no deployment stage for the base-path mapping`,
        );
      }
      const domain = new apigw.DomainName(this, "RestApiDomain", {
        domainName: originDomainName,
        certificate: originCertificate,
        endpointType: apigw.EndpointType.REGIONAL,
        securityPolicy: apigw.SecurityPolicy.TLS_1_2,
      });
      new apigw.BasePathMapping(this, "RestBasePathMapping", {
        domainName: domain,
        restApi,
        stage,
      });
      new route53.ARecord(this, "OriginRecord", {
        zone: originHostedZone,
        recordName: relativeRecordName(originDomainName, originHostedZone),
        target: route53.RecordTarget.fromAlias(new route53targets.ApiGatewayDomain(domain)),
      });
      this.restApiDomain = domain;
    }

    // Rule 2, as a control: the CloudFront origin is the API custom domain.
    // The origin host is exactly the name the custom domain above was created
    // for, and `requireConsumerDomain` has already refused a raw execute-api
    // host — so no path through this construct can point CloudFront at one.
    const origin = new origins.HttpOrigin(this.originDomainName, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
    });

    // Rule 3: the ACL the distribution carries is CLOUDFRONT-scope.
    const suppliedEdgeWebAclArn =
      props.edgeWebAclArn !== undefined ? String(props.edgeWebAclArn).trim() : undefined;
    const edgeWebAcl = suppliedEdgeWebAclArn !== undefined
      ? undefined
      : new wafv2.CfnWebACL(this, "EdgeWebAcl", {
          name: `${namePrefix}-edge`,
          scope: "CLOUDFRONT",
          defaultAction: { allow: {} },
          rules: protectedApiWebAclRules(props.ruleAdditions, `${metricPrefix}edge`),
          visibilityConfig: visibility(metricPrefix),
        });
    this.edgeWebAcl = edgeWebAcl;
    this.edgeWebAclArn = suppliedEdgeWebAclArn ?? (edgeWebAcl as wafv2.CfnWebACL).attrArn;
    if (edgeWebAcl) {
      // An ACL that refuses a request without a decision log is enforcing and
      // unreadable. The log is authored with the ACL.
      attachProtectedApiDecisionLog(this, "EdgeWebAcl", {
        webAcl: edgeWebAcl,
        logGroupNameSuffix: `${namePrefix}-edge`,
        policyNameSuffix: `${namePrefix}-edge`,
      });
    }

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: props.comment ?? `AppTheory protected public API ${publicDomainNames[0]}`,
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      },
      domainNames: publicDomainNames,
      certificate: viewerCertificate,
      minimumProtocolVersion: RECOMMENDED_CLOUD_FRONT_SECURITY_POLICY,
      webAclId: this.edgeWebAclArn,
    });
    this.distribution = distribution;

    for (const [index, name] of publicDomainNames.entries()) {
      const recordName = relativeRecordName(name, publicHostedZone);
      const target = route53.RecordTarget.fromAlias(new route53targets.CloudFrontTarget(distribution));
      new route53.ARecord(this, `PublicAliasRecord${index}`, { zone: publicHostedZone, recordName, target });
      new route53.AaaaRecord(this, `PublicAliasRecordIpv6${index}`, { zone: publicHostedZone, recordName, target });
    }

    if (kind === AppTheoryProtectedApiKind.REST_API) {
      // Rule 3: the REST stage takes a REGIONAL-scope ACL and its association,
      // built from the same shipped baseline.
      const regionalWebAcl = new wafv2.CfnWebACL(this, "RegionalWebAcl", {
        name: `${namePrefix}-regional`,
        scope: "REGIONAL",
        defaultAction: { allow: {} },
        rules: protectedApiWebAclRules(props.ruleAdditions, `${metricPrefix}regional`),
        visibilityConfig: visibility(`${metricPrefix}regional`),
      });
      this.regionalWebAcl = regionalWebAcl;
      attachProtectedApiDecisionLog(this, "RegionalWebAcl", {
        webAcl: regionalWebAcl,
        logGroupNameSuffix: `${namePrefix}-regional`,
        policyNameSuffix: `${namePrefix}-regional`,
      });
      this.regionalWafAssociation = new wafv2.CfnWebACLAssociation(this, "RegionalWebAclAssociation", {
        resourceArn: restApiStageArn(props.restApi as apigw.RestApi, (props.restStage ?? (props.restApi as apigw.RestApi).deploymentStage) as apigw.Stage),
        webAclArn: regionalWebAcl.attrArn,
      });
    }
  }
}

/**
 * The legitimate-journey budget the shipped baseline is sized to, re-exported
 * so a consumer can read the cap it inherits.
 */
export const APP_THEORY_PROTECTED_API_BUDGET = APP_THEORY_PROTECTED_API_JOURNEY_BUDGET;

function visibility(metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty {
  return {
    cloudWatchMetricsEnabled: true,
    metricName: sanitizeWafMetricName(metricName),
    sampledRequestsEnabled: true,
  };
}

function requireConsumerDomain(input: string, prop: string, role: string): string {
  const domain = String(input ?? "").trim().replace(/\.$/, "");
  if (!domain) {
    throw new Error(`AppTheoryProtectedPublicApi requires ${prop}: ${role} has no name`);
  }
  if (/\.execute-api\./i.test(domain)) {
    throw new Error(
      `AppTheoryProtectedPublicApi refuses ${prop} = '${domain}': a raw execute-api host cannot be ${role} for an API whose default endpoint is disabled — such a host answers 404 on every route, and the origin is the API Gateway custom domain instead (rule 2)`,
    );
  }
  if (/(^|\.)amazonaws\.com$/i.test(domain)) {
    throw new Error(
      `AppTheoryProtectedPublicApi refuses ${prop} = '${domain}': ${role} must be a domain the consumer controls, not an AWS-owned hostname`,
    );
  }
  return domain;
}

function requirePublicDomainNames(input: string[], originDomainName: string): string[] {
  const names = (input ?? []).map((value) => requireConsumerDomain(value, "props.publicDomainNames", "a public viewer domain"));
  if (names.length === 0) {
    throw new Error(
      "AppTheoryProtectedPublicApi requires props.publicDomainNames: a distribution with no alias answers only its cloudfront.net name, which the edge web ACL does not front the API for",
    );
  }
  const seen = new Set<string>();
  for (const name of names) {
    if (name === originDomainName) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses publicDomainNames = '${name}': it is also props.originDomainName, and the public alias and the origin would be the same name`,
      );
    }
    if (seen.has(name)) {
      throw new Error(`AppTheoryProtectedPublicApi refuses the duplicate public domain '${name}'`);
    }
    seen.add(name);
  }
  return names;
}

// The shape of a WAFv2 web ACL ARN, group by group: the partition, the service,
// the region, the account and the resource — whose first segment is the ACL's
// scope. Anchored at both ends and matched as a whole, so a value that merely
// contains a scope word somewhere in its name, path or account cannot pass for an
// ARN of that scope.
const WAFV2_WEB_ACL_ARN =
  /^arn:(aws|aws-cn|aws-us-gov):wafv2:([a-z0-9-]+):(\d{12}):(global|regional)\/webacl\/([A-Za-z0-9_-]+)\/([0-9A-Za-z-]+)$/;

function refuseRegionalEdgeWebAclArn(arn: string, originDomainName: string): void {
  const value = String(arn ?? "").trim();
  if (!value) {
    throw new Error(
      `AppTheoryProtectedPublicApi refuses an empty props.edgeWebAclArn (${originDomainName}): omit the prop to have the construct create the CLOUDFRONT-scope ACL`,
    );
  }
  const parsed = WAFV2_WEB_ACL_ARN.exec(value);
  if (parsed === null) {
    throw new Error(
      `AppTheoryProtectedPublicApi refuses props.edgeWebAclArn = '${value}' (${originDomainName}): it is not a WAFv2 web ACL ARN, and a CloudFront distribution's web ACL is one — arn:<partition>:wafv2:us-east-1:<account>:global/webacl/<name>/<id> (rule 3)`,
    );
  }
  const region = parsed[2];
  const scope = parsed[4];
  if (scope !== "global") {
    throw new Error(
      `AppTheoryProtectedPublicApi refuses props.edgeWebAclArn = '${value}' (${originDomainName}): it is a REGIONAL-scope web ACL, and a CloudFront distribution takes a CLOUDFRONT-scope one (rule 3)`,
    );
  }
  if (region !== "us-east-1") {
    throw new Error(
      `AppTheoryProtectedPublicApi refuses props.edgeWebAclArn = '${value}' (${originDomainName}): a CLOUDFRONT-scope web ACL ARN names the us-east-1 region the ACL lives in, and this ARN names ${region} (rule 3)`,
    );
  }
}

// The region is settled before this runs: requireUsEastOne refuses any stack that
// synthesizes for a region other than us-east-1, so a certificate authored here
// is always one the distribution can present.
function createViewerCertificate(
  scope: Construct,
  publicDomainNames: string[],
  zone: route53.IHostedZone,
): acm.ICertificate {
  return new AppTheoryCertificate(scope, "ViewerCertificate", {
    domainName: publicDomainNames[0],
    subjectAlternativeNames: publicDomainNames.length > 1 ? publicDomainNames.slice(1) : undefined,
    hostedZone: zone,
  }).certificate;
}

// A CloudFront distribution's CLOUDFRONT-scope web ACL and its viewer certificate
// both live in us-east-1, and this construct authors the distribution, so the
// whole construct is us-east-1 only. The refusal is stated once, with the reason
// and the region, and it holds whatever the consumer supplied: an earlier message
// claimed the construct "requires props.viewerCertificate" for a stack the
// construct refuses anyway, and another named the edge ACL as the thing that had
// to be authored in us-east-1 when the consumer had supplied an ARN instead.
function requireUsEastOne(scope: Construct, originDomainName: string): void {
  const region = Stack.of(scope).region;
  if (Token.isUnresolved(region)) return;
  if (String(region) !== "us-east-1") {
    throw new Error(
      `AppTheoryProtectedPublicApi refuses a stack that synthesizes for ${String(region)} (${originDomainName}): the construct is us-east-1 only, because a CloudFront distribution's CLOUDFRONT-scope web ACL and its viewer certificate both live in us-east-1. Supplying props.viewerCertificate or props.edgeWebAclArn does not change that — deploy the stack in us-east-1`,
    );
  }
}

function requireDefaultChild(api: unknown, resourceType: string, prop: string): CfnResource {
  const child = (api as { node?: { defaultChild?: { cfnResourceType?: string } } })?.node?.defaultChild;
  if (!child || child.cfnResourceType !== resourceType) {
    throw new Error(
      `AppTheoryProtectedPublicApi requires ${prop} to resolve to an ${resourceType}: the default endpoint can only be disabled on that resource, so the construct refuses to synthesize a stage whose direct origin would quietly stay open`,
    );
  }
  return child as CfnResource;
}

/**
 * Establish `DisableExecuteApiEndpoint: true` on the API's own CloudFormation
 * resource, and prove at synthesis that the emitted template still carries it.
 *
 * The write is `addPropertyOverride`: the API belongs to the consumer, so it
 * was constructed — and its L1 built — before this construct ran, which makes
 * the override the one write that reaches the template regardless of when the
 * L1 captured its properties. `AppTheoryMcpServer`'s attach-mode proof and this
 * construct both read the posture back through `apiDefaultEndpointPosture`, so
 * the proof recognises this write as the posture it is.
 *
 * The proof is here as well as in the consumer's own construct because the
 * construct's promise is a property of the emitted template: a later
 * `addPropertyDeletionOverride`/`addPropertyOverride` that reopens the default
 * endpoint fails synthesis by name instead of leaving a "protected" API whose
 * direct origin answers.
 */
function establishDefaultEndpointPosture(
  scope: Construct,
  cfnApi: CfnResource,
  originDomainName: string,
): void {
  cfnApi.addPropertyOverride(API_DEFAULT_ENDPOINT_PROPERTY, true);
  const stack = Stack.of(scope);
  stack.node.addValidation({
    validate: () => {
      const posture = apiDefaultEndpointPosture(scope, cfnApi);
      if (posture.disabled) return [];
      return [
        `AppTheoryProtectedPublicApi requires ${cfnApi.node.path} to keep ${API_DEFAULT_ENDPOINT_PROPERTY}=true (${originDomainName}): ${describeApiDefaultEndpointPosture(posture)}, so the default execute-api endpoint would answer beside the custom domain`,
      ];
    },
  });
}

function relativeRecordName(domainName: string, zone: route53.IHostedZone): string {
  const fqdn = String(domainName ?? "").trim().replace(/\.$/, "");
  const zoneName = String(zone.zoneName ?? "").trim().replace(/\.$/, "");
  if (!zoneName) return fqdn;
  if (fqdn === zoneName) return "";
  const suffix = `.${zoneName}`;
  if (fqdn.endsWith(suffix)) return fqdn.slice(0, -suffix.length);
  return fqdn;
}
