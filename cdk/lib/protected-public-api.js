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
exports.APP_THEORY_PROTECTED_API_BUDGET = exports.AppTheoryProtectedPublicApi = exports.AppTheoryProtectedApiKind = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const apigw = __importStar(require("aws-cdk-lib/aws-apigateway"));
const cloudfront = __importStar(require("aws-cdk-lib/aws-cloudfront"));
const origins = __importStar(require("aws-cdk-lib/aws-cloudfront-origins"));
const route53 = __importStar(require("aws-cdk-lib/aws-route53"));
const route53targets = __importStar(require("aws-cdk-lib/aws-route53-targets"));
const wafv2 = __importStar(require("aws-cdk-lib/aws-wafv2"));
const constructs_1 = require("constructs");
const api_domain_1 = require("./api-domain");
const certificate_1 = require("./certificate");
const api_default_endpoint_posture_1 = require("./private/api-default-endpoint-posture");
const protected_api_decision_log_1 = require("./private/protected-api-decision-log");
const rest_api_waf_1 = require("./private/rest-api-waf");
const secure_defaults_1 = require("./private/secure-defaults");
const protected_public_api_rules_1 = require("./protected-public-api-rules");
/**
 * Which API Gateway API the protected public API fronts.
 */
var AppTheoryProtectedApiKind;
(function (AppTheoryProtectedApiKind) {
    /**
     * An API Gateway v2 HTTP API.
     */
    AppTheoryProtectedApiKind["HTTP_API"] = "HTTP_API";
    /**
     * An API Gateway v1 REST API.
     */
    AppTheoryProtectedApiKind["REST_API"] = "REST_API";
})(AppTheoryProtectedApiKind || (exports.AppTheoryProtectedApiKind = AppTheoryProtectedApiKind = {}));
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
class AppTheoryProtectedPublicApi extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryProtectedPublicApi", version: "7.11.0" };
    /**
     * The CloudFront distribution viewers reach.
     */
    distribution;
    /**
     * The API custom domain, a construct of the API's own kind: an
     * `AppTheoryApiDomain` for an HTTP API, or the REST API's `IPublicApiDomain`.
     */
    httpApiDomain;
    /**
     * The REST API's custom domain (and base-path mapping target), for a
     * `REST_API`.
     */
    restApiDomain;
    /**
     * The CloudFront origin host: the API custom domain name.
     */
    originDomainName;
    /**
     * The CLOUDFRONT-scope web ACL attached to the distribution. Absent when the
     * consumer supplied `edgeWebAclArn`.
     */
    edgeWebAcl;
    /**
     * The ARN of the CLOUDFRONT-scope web ACL the distribution carries.
     */
    edgeWebAclArn;
    /**
     * The REGIONAL-scope web ACL for a `REST_API` stage. Absent for a `HTTP_API`,
     * which has no such association.
     */
    regionalWebAcl;
    /**
     * The REST API stage's web ACL association. Absent for a `HTTP_API`.
     */
    regionalWafAssociation;
    /**
     * The M2 rule baseline every protected public API ships, in evaluation order,
     * with the record each rule comes from.
     *
     * Read-only: it is the specification a consumer inherits, not a knob. A
     * consumer that needs different rules grows the baseline through the contract;
     * additions append after it through `props.ruleAdditions`.
     */
    static baselineRules() {
        // Fresh copies, never the frozen table: the jsii kernel tags the values it
        // marshals, and a consumer in Go or Python must not be able to edit the
        // specification it inherits.
        return protected_public_api_rules_1.APP_THEORY_PROTECTED_API_RULE_BASELINE.map((rule) => ({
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
    static journeyBudget() {
        const budget = protected_public_api_rules_1.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET;
        return {
            windowSeconds: budget.windowSeconds,
            requestsPerWindowPerIp: budget.requestsPerWindowPerIp,
            stageThrottlingRatePerSecond: budget.stageThrottlingRatePerSecond,
            stageThrottlingBurst: budget.stageThrottlingBurst,
            sourceRecord: budget.sourceRecord,
        };
    }
    constructor(scope, id, props) {
        super(scope, id);
        const kind = props.apiKind;
        if (kind !== AppTheoryProtectedApiKind.HTTP_API && kind !== AppTheoryProtectedApiKind.REST_API) {
            throw new Error(`AppTheoryProtectedPublicApi requires props.apiKind to be HTTP_API or REST_API (got ${String(kind)}): the two API kinds take different AWS shapes`);
        }
        const originDomainName = requireConsumerDomain(props.originDomainName, "props.originDomainName", "the CloudFront origin");
        const publicDomainNames = requirePublicDomainNames(props.publicDomainNames, originDomainName);
        const originHostedZone = props.originHostedZone;
        if (!originHostedZone) {
            throw new Error("AppTheoryProtectedPublicApi requires props.originHostedZone: the origin domain's record onto API Gateway cannot be authored without the zone it lives in");
        }
        const publicHostedZone = props.publicHostedZone ?? originHostedZone;
        // Rule 1, as a control: an API Gateway v2 HTTP API stage has no regional
        // WAFv2 association target, and a REST API stage's association is the shape.
        if (kind === AppTheoryProtectedApiKind.HTTP_API && props.regionalWaf) {
            throw new Error(`AppTheoryProtectedPublicApi refuses props.regionalWaf on apiKind HTTP_API (${originDomainName}): AWS WAFv2 has no regional association target for an API Gateway v2 HTTP API stage — its regional targets are ALB, REST API (/restapis/…), AppSync, Cognito user pools, App Runner, Verified Access and Amplify. Declare the API as REST_API to get the REGIONAL-scope ACL and its stage association, or leave regionalWaf unset for the CLOUDFRONT-scope ACL on the distribution (rule 1)`);
        }
        if (kind === AppTheoryProtectedApiKind.REST_API && props.regionalWaf === false) {
            throw new Error(`AppTheoryProtectedPublicApi refuses props.regionalWaf = false on apiKind REST_API (${originDomainName}): the REGIONAL-scope ACL and its stage association are part of the protected REST shape, so there is no way to omit them. Add rules through props.ruleAdditions; grow the baseline instead of dropping it`);
        }
        // Rule 3, as a control: a CloudFront distribution takes a CLOUDFRONT-scope ACL.
        if (props.edgeWebAclArn !== undefined) {
            refuseRegionalEdgeWebAclArn(props.edgeWebAclArn, originDomainName);
        }
        const namePrefix = String(props.namePrefix ?? "apptheory-protected-public-api").trim() || "apptheory-protected-public-api";
        const metricPrefix = (0, protected_public_api_rules_1.sanitizeWafMetricName)(namePrefix);
        const originCertificate = props.originCertificate
            ?? new certificate_1.AppTheoryCertificate(this, "OriginCertificate", {
                domainName: originDomainName,
                hostedZone: originHostedZone,
            }).certificate;
        const viewerCertificate = props.viewerCertificate
            ?? createViewerCertificate(this, publicDomainNames, publicHostedZone);
        if (kind === AppTheoryProtectedApiKind.HTTP_API) {
            this.originDomainName = originDomainName;
            const httpApi = props.httpApi;
            if (!httpApi) {
                throw new Error(`AppTheoryProtectedPublicApi requires props.httpApi for apiKind HTTP_API (${originDomainName})`);
            }
            if (props.restApi || props.restStage) {
                throw new Error(`AppTheoryProtectedPublicApi refuses props.restApi/props.restStage on apiKind HTTP_API (${originDomainName}): one protected public API per construct`);
            }
            const cfnApi = requireDefaultChild(httpApi, "AWS::ApiGatewayV2::Api", "props.httpApi");
            establishDefaultEndpointPosture(this, cfnApi, originDomainName);
            const stage = props.httpStage ?? httpApi.defaultStage;
            if (!stage) {
                throw new Error(`AppTheoryProtectedPublicApi requires props.httpStage (${originDomainName}): the HTTP API declares no default stage for the custom-domain mapping`);
            }
            const domain = new api_domain_1.AppTheoryApiDomain(this, "ApiDomain", {
                domainName: originDomainName,
                certificate: originCertificate,
                httpApi,
                stage,
                hostedZone: originHostedZone,
                securityPolicy: secure_defaults_1.RECOMMENDED_HTTP_API_SECURITY_POLICY,
            });
            this.httpApiDomain = domain.domainName;
        }
        else {
            this.originDomainName = originDomainName;
            const restApi = props.restApi;
            if (!restApi) {
                throw new Error(`AppTheoryProtectedPublicApi requires props.restApi for apiKind REST_API (${originDomainName})`);
            }
            if (props.httpApi || props.httpStage) {
                throw new Error(`AppTheoryProtectedPublicApi refuses props.httpApi/props.httpStage on apiKind REST_API (${originDomainName}): one protected public API per construct`);
            }
            const cfnApi = requireDefaultChild(restApi, "AWS::ApiGateway::RestApi", "props.restApi");
            establishDefaultEndpointPosture(this, cfnApi, originDomainName);
            const stage = props.restStage ?? restApi.deploymentStage;
            if (!stage) {
                throw new Error(`AppTheoryProtectedPublicApi requires props.restStage (${originDomainName}): the REST API declares no deployment stage for the base-path mapping`);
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
        const edgeWebAcl = props.edgeWebAclArn
            ? undefined
            : new wafv2.CfnWebACL(this, "EdgeWebAcl", {
                name: `${namePrefix}-edge`,
                scope: "CLOUDFRONT",
                defaultAction: { allow: {} },
                rules: (0, protected_public_api_rules_1.protectedApiWebAclRules)(props.ruleAdditions, `${metricPrefix}edge`),
                visibilityConfig: visibility(metricPrefix),
            });
        this.edgeWebAcl = edgeWebAcl;
        this.edgeWebAclArn = props.edgeWebAclArn ?? edgeWebAcl.attrArn;
        if (edgeWebAcl) {
            // An ACL that refuses a request without a decision log is enforcing and
            // unreadable. The log is authored with the ACL.
            (0, protected_api_decision_log_1.attachProtectedApiDecisionLog)(this, "EdgeWebAcl", {
                webAcl: edgeWebAcl,
                logGroupNameSuffix: `${namePrefix}-edge`,
                policyNameSuffix: `${namePrefix}-edge`,
            });
        }
        requireCloudFrontScopeRegion(this, "the edge web ACL");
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
            minimumProtocolVersion: secure_defaults_1.RECOMMENDED_CLOUD_FRONT_SECURITY_POLICY,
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
                rules: (0, protected_public_api_rules_1.protectedApiWebAclRules)(props.ruleAdditions, `${metricPrefix}regional`),
                visibilityConfig: visibility(`${metricPrefix}regional`),
            });
            this.regionalWebAcl = regionalWebAcl;
            (0, protected_api_decision_log_1.attachProtectedApiDecisionLog)(this, "RegionalWebAcl", {
                webAcl: regionalWebAcl,
                logGroupNameSuffix: `${namePrefix}-regional`,
                policyNameSuffix: `${namePrefix}-regional`,
            });
            this.regionalWafAssociation = new wafv2.CfnWebACLAssociation(this, "RegionalWebAclAssociation", {
                resourceArn: (0, rest_api_waf_1.restApiStageArn)(props.restApi, (props.restStage ?? props.restApi.deploymentStage)),
                webAclArn: regionalWebAcl.attrArn,
            });
        }
    }
}
exports.AppTheoryProtectedPublicApi = AppTheoryProtectedPublicApi;
/**
 * The legitimate-journey budget the shipped baseline is sized to, re-exported
 * so a consumer can read the cap it inherits.
 */
exports.APP_THEORY_PROTECTED_API_BUDGET = protected_public_api_rules_1.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET;
function visibility(metricName) {
    return {
        cloudWatchMetricsEnabled: true,
        metricName: (0, protected_public_api_rules_1.sanitizeWafMetricName)(metricName),
        sampledRequestsEnabled: true,
    };
}
function requireConsumerDomain(input, prop, role) {
    const domain = String(input ?? "").trim().replace(/\.$/, "");
    if (!domain) {
        throw new Error(`AppTheoryProtectedPublicApi requires ${prop}: ${role} has no name`);
    }
    if (/\.execute-api\./i.test(domain)) {
        throw new Error(`AppTheoryProtectedPublicApi refuses ${prop} = '${domain}': a raw execute-api host cannot be ${role} for an API whose default endpoint is disabled — such a host answers 404 on every route, and the origin is the API Gateway custom domain instead (rule 2)`);
    }
    if (/(^|\.)amazonaws\.com$/i.test(domain)) {
        throw new Error(`AppTheoryProtectedPublicApi refuses ${prop} = '${domain}': ${role} must be a domain the consumer controls, not an AWS-owned hostname`);
    }
    return domain;
}
function requirePublicDomainNames(input, originDomainName) {
    const names = (input ?? []).map((value) => requireConsumerDomain(value, "props.publicDomainNames", "a public viewer domain"));
    if (names.length === 0) {
        throw new Error("AppTheoryProtectedPublicApi requires props.publicDomainNames: a distribution with no alias answers only its cloudfront.net name, which the edge web ACL does not front the API for");
    }
    const seen = new Set();
    for (const name of names) {
        if (name === originDomainName) {
            throw new Error(`AppTheoryProtectedPublicApi refuses publicDomainNames = '${name}': it is also props.originDomainName, and the public alias and the origin would be the same name`);
        }
        if (seen.has(name)) {
            throw new Error(`AppTheoryProtectedPublicApi refuses the duplicate public domain '${name}'`);
        }
        seen.add(name);
    }
    return names;
}
function refuseRegionalEdgeWebAclArn(arn, originDomainName) {
    const value = String(arn ?? "").trim();
    if (!value) {
        throw new Error(`AppTheoryProtectedPublicApi refuses an empty props.edgeWebAclArn (${originDomainName}): omit the prop to have the construct create the CLOUDFRONT-scope ACL`);
    }
    if (/:regional\/webacl\//i.test(value) || /\/regional\//.test(value)) {
        throw new Error(`AppTheoryProtectedPublicApi refuses props.edgeWebAclArn = '${value}' (${originDomainName}): it is a REGIONAL-scope web ACL, and a CloudFront distribution takes a CLOUDFRONT-scope one (rule 3)`);
    }
    if (!/:global\/webacl\//i.test(value)) {
        throw new Error(`AppTheoryProtectedPublicApi refuses props.edgeWebAclArn = '${value}' (${originDomainName}): a CloudFront distribution's web ACL ARN carries the CLOUDFRONT-scope '/global/webacl/' segment (rule 3)`);
    }
}
function createViewerCertificate(scope, publicDomainNames, zone) {
    const region = aws_cdk_lib_1.Stack.of(scope).region;
    if (!aws_cdk_lib_1.Token.isUnresolved(region) && String(region) !== "us-east-1") {
        throw new Error(`AppTheoryProtectedPublicApi requires props.viewerCertificate: this stack synthesizes for ${String(region)}, and a CloudFront viewer certificate lives in us-east-1`);
    }
    return new certificate_1.AppTheoryCertificate(scope, "ViewerCertificate", {
        domainName: publicDomainNames[0],
        subjectAlternativeNames: publicDomainNames.length > 1 ? publicDomainNames.slice(1) : undefined,
        hostedZone: zone,
    }).certificate;
}
function requireCloudFrontScopeRegion(scope, label) {
    const region = aws_cdk_lib_1.Stack.of(scope).region;
    if (aws_cdk_lib_1.Token.isUnresolved(region))
        return;
    if (String(region) !== "us-east-1") {
        throw new Error(`AppTheoryProtectedPublicApi requires ${label} to be authored in us-east-1: a CLOUDFRONT-scope web ACL lives in us-east-1, and this stack synthesizes for ${String(region)}`);
    }
}
function requireDefaultChild(api, resourceType, prop) {
    const child = api?.node?.defaultChild;
    if (!child || child.cfnResourceType !== resourceType) {
        throw new Error(`AppTheoryProtectedPublicApi requires ${prop} to resolve to an ${resourceType}: the default endpoint can only be disabled on that resource, so the construct refuses to synthesize a stage whose direct origin would quietly stay open`);
    }
    return child;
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
function establishDefaultEndpointPosture(scope, cfnApi, originDomainName) {
    cfnApi.addPropertyOverride(api_default_endpoint_posture_1.API_DEFAULT_ENDPOINT_PROPERTY, true);
    const stack = aws_cdk_lib_1.Stack.of(scope);
    stack.node.addValidation({
        validate: () => {
            const posture = (0, api_default_endpoint_posture_1.apiDefaultEndpointPosture)(scope, cfnApi);
            if (posture.disabled)
                return [];
            return [
                `AppTheoryProtectedPublicApi requires ${cfnApi.node.path} to keep ${api_default_endpoint_posture_1.API_DEFAULT_ENDPOINT_PROPERTY}=true (${originDomainName}): ${(0, api_default_endpoint_posture_1.describeApiDefaultEndpointPosture)(posture)}, so the default execute-api endpoint would answer beside the custom domain`,
            ];
        },
    });
}
function relativeRecordName(domainName, zone) {
    const fqdn = String(domainName ?? "").trim().replace(/\.$/, "");
    const zoneName = String(zone.zoneName ?? "").trim().replace(/\.$/, "");
    if (!zoneName)
        return fqdn;
    if (fqdn === zoneName)
        return "";
    const suffix = `.${zoneName}`;
    if (fqdn.endsWith(suffix))
        return fqdn.slice(0, -suffix.length);
    return fqdn;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJvdGVjdGVkLXB1YmxpYy1hcGkuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJwcm90ZWN0ZWQtcHVibGljLWFwaS50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEsNkNBQTJDO0FBRzNDLGtFQUFvRDtBQUVwRCx1RUFBeUQ7QUFDekQsNEVBQThEO0FBQzlELGlFQUFtRDtBQUNuRCxnRkFBa0U7QUFDbEUsNkRBQStDO0FBQy9DLDJDQUF1QztBQUV2Qyw2Q0FBa0Q7QUFDbEQsK0NBQXFEO0FBQ3JELHlGQUlnRDtBQUNoRCxxRkFBcUY7QUFDckYseURBQXlEO0FBQ3pELCtEQUEwSDtBQUMxSCw2RUFRc0M7QUFFdEM7O0dBRUc7QUFDSCxJQUFZLHlCQVNYO0FBVEQsV0FBWSx5QkFBeUI7SUFDbkM7O09BRUc7SUFDSCxrREFBcUIsQ0FBQTtJQUNyQjs7T0FFRztJQUNILGtEQUFxQixDQUFBO0FBQ3ZCLENBQUMsRUFUVyx5QkFBeUIseUNBQXpCLHlCQUF5QixRQVNwQztBQTRJRDs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0dBd0JHO0FBQ0gsTUFBYSwyQkFBNEIsU0FBUSxzQkFBUzs7SUFDeEQ7O09BRUc7SUFDYSxZQUFZLENBQTBCO0lBQ3REOzs7T0FHRztJQUNhLGFBQWEsQ0FBc0I7SUFDbkQ7OztPQUdHO0lBQ2EsYUFBYSxDQUFvQjtJQUNqRDs7T0FFRztJQUNhLGdCQUFnQixDQUFTO0lBQ3pDOzs7T0FHRztJQUNhLFVBQVUsQ0FBbUI7SUFDN0M7O09BRUc7SUFDYSxhQUFhLENBQVM7SUFDdEM7OztPQUdHO0lBQ2EsY0FBYyxDQUFtQjtJQUNqRDs7T0FFRztJQUNhLHNCQUFzQixDQUE4QjtJQUVwRTs7Ozs7OztPQU9HO0lBQ0ksTUFBTSxDQUFDLGFBQWE7UUFDekIsMkVBQTJFO1FBQzNFLHdFQUF3RTtRQUN4RSw2QkFBNkI7UUFDN0IsT0FBTyxtRUFBc0MsQ0FBQyxHQUFHLENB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QUFRLEVBQUUsQ0FBQztJQUM5QixJQUFJLElBQUksQ0FBQyxRQUFRLENBQUMsTUFBTSxDQUFDO1FBQUUsT0FBTyxJQUFJLENBQUMsS0FBSyxDQUFDLENBQUMsRUFBRSxDQUFDLE1BQU0sQ0FBQyxNQUFNLENBQUMsQ0FBQztJQUNoRSxPQUFPLElBQUksQ0FBQztBQUNkLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBTdGFjaywgVG9rZW4gfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCB0eXBlIHsgQ2ZuUmVzb3VyY2UgfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGFjbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWNlcnRpZmljYXRlbWFuYWdlclwiO1xuaW1wb3J0ICogYXMgYXBpZ3cgZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5XCI7XG5pbXBvcnQgKiBhcyBhcGlnd3YyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtYXBpZ2F0ZXdheXYyXCI7XG5pbXBvcnQgKiBhcyBjbG91ZGZyb250IGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2xvdWRmcm9udFwiO1xuaW1wb3J0ICogYXMgb3JpZ2lucyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWNsb3VkZnJvbnQtb3JpZ2luc1wiO1xuaW1wb3J0ICogYXMgcm91dGU1MyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXJvdXRlNTNcIjtcbmltcG9ydCAqIGFzIHJvdXRlNTN0YXJnZXRzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtcm91dGU1My10YXJnZXRzXCI7XG5pbXBvcnQgKiBhcyB3YWZ2MiBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXdhZnYyXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG5pbXBvcnQgeyBBcHBUaGVvcnlBcGlEb21haW4gfSBmcm9tIFwiLi9hcGktZG9tYWluXCI7XG5pbXBvcnQgeyBBcHBUaGVvcnlDZXJ0aWZpY2F0ZSB9IGZyb20gXCIuL2NlcnRpZmljYXRlXCI7XG5pbXBvcnQge1xuICBBUElfREVGQVVMVF9FTkRQT0lOVF9QUk9QRVJUWSxcbiAgYXBpRGVmYXVsdEVuZHBvaW50UG9zdHVyZSxcbiAgZGVzY3JpYmVBcGlEZWZhdWx0RW5kcG9pbnRQb3N0dXJlLFxufSBmcm9tIFwiLi9wcml2YXRlL2FwaS1kZWZhdWx0LWVuZHBvaW50LXBvc3R1cmVcIjtcbmltcG9ydCB7IGF0dGFjaFByb3RlY3RlZEFwaURlY2lzaW9uTG9nIH0gZnJvbSBcIi4vcHJpdmF0ZS9wcm90ZWN0ZWQtYXBpLWRlY2lzaW9uLWxvZ1wiO1xuaW1wb3J0IHsgcmVzdEFwaVN0YWdlQXJuIH0gZnJvbSBcIi4vcHJpdmF0ZS9yZXN0LWFwaS13YWZcIjtcbmltcG9ydCB7IFJFQ09NTUVOREVEX0NMT1VEX0ZST05UX1NFQ1VSSVRZX1BPTElDWSwgUkVDT01NRU5ERURfSFRUUF9BUElfU0VDVVJJVFlfUE9MSUNZIH0gZnJvbSBcIi4vcHJpdmF0ZS9zZWN1cmUtZGVmYXVsdHNcIjtcbmltcG9ydCB7XG4gIEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9KT1VSTkVZX0JVREdFVCxcbiAgQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX1JVTEVfQkFTRUxJTkUsXG4gIEFwcFRoZW9yeVByb3RlY3RlZEFwaUJhc2VsaW5lUnVsZSxcbiAgQXBwVGhlb3J5UHJvdGVjdGVkQXBpTGVnaXRpbWF0ZUpvdXJuZXlCdWRnZXQsXG4gIEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbixcbiAgcHJvdGVjdGVkQXBpV2ViQWNsUnVsZXMsXG4gIHNhbml0aXplV2FmTWV0cmljTmFtZSxcbn0gZnJvbSBcIi4vcHJvdGVjdGVkLXB1YmxpYy1hcGktcnVsZXNcIjtcblxuLyoqXG4gKiBXaGljaCBBUEkgR2F0ZXdheSBBUEkgdGhlIHByb3RlY3RlZCBwdWJsaWMgQVBJIGZyb250cy5cbiAqL1xuZXhwb3J0IGVudW0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZCB7XG4gIC8qKlxuICAgKiBBbiBBUEkgR2F0ZXdheSB2MiBIVFRQIEFQSS5cbiAgICovXG4gIEhUVFBfQVBJID0gXCJIVFRQX0FQSVwiLFxuICAvKipcbiAgICogQW4gQVBJIEdhdGV3YXkgdjEgUkVTVCBBUEkuXG4gICAqL1xuICBSRVNUX0FQSSA9IFwiUkVTVF9BUElcIixcbn1cblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGlQcm9wcyB7XG4gIC8qKlxuICAgKiBXaGljaCBBUEkgdGhpcyBjb25zdHJ1Y3QgcHJvdGVjdHMuIFJlcXVpcmVkOiB0aGUgdHdvIGtpbmRzIHRha2UgZGlmZmVyZW50XG4gICAqIEFXUyBzaGFwZXMsIHNvIGFuIHVuc3RhdGVkIGtpbmQgY2Fubm90IGJlIGluZmVycmVkIHNhZmVseS5cbiAgICovXG4gIHJlYWRvbmx5IGFwaUtpbmQ6IEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQ7XG5cbiAgLyoqXG4gICAqIFRoZSBIVFRQIEFQSSAoQVBJIEdhdGV3YXkgdjIpIHRvIHByb3RlY3QuIFJlcXVpcmVkIHdoZW4gYGFwaUtpbmRgIGlzXG4gICAqIGBIVFRQX0FQSWAuXG4gICAqXG4gICAqIFRoZSBjb25zdHJ1Y3Qgc2V0cyBgRGlzYWJsZUV4ZWN1dGVBcGlFbmRwb2ludDogdHJ1ZWAgb24gdGhlIEFQSSdzXG4gICAqIGBBV1M6OkFwaUdhdGV3YXlWMjo6QXBpYCBhcyBhIHByb3BlcnR5IG92ZXJyaWRlIOKAlCB0aGUgQVBJIGlzIGFscmVhZHlcbiAgICogY29uc3RydWN0ZWQgd2hlbiB0aGUgY29uc3RydWN0IHJ1bnMg4oCUIGFuZCBwcm92ZXMgdGhlIGVtaXR0ZWQgdGVtcGxhdGVcbiAgICogY2FycmllcyBpdCBhdCBzeW50aGVzaXMsIHNvIHRoZSBBUEkncyBgZXhlY3V0ZS1hcGlgIGRlZmF1bHQgZW5kcG9pbnQgaXMgb2ZmXG4gICAqIGFuZCB0aGUgQVBJIGFuc3dlcnMgb25seSBpdHMgY3VzdG9tIGRvbWFpbi4gYEFwcFRoZW9yeU1jcFNlcnZlcmAnc1xuICAgKiBhdHRhY2gtbW9kZSBgb3JpZ2luUmVhY2hhYmlsaXR5OiBESVNBQkxFRGAgcHJvb2YgcmVhZHMgdGhlIHNhbWUgZW1pdHRlZFxuICAgKiBwcm9wZXJ0eSwgc28gYSBjb25zdW1lciBjb21wb3NlcyB0aGUgdHdvIHdpdGggbm90aGluZyBvZiBpdHMgb3duLlxuICAgKi9cbiAgcmVhZG9ubHkgaHR0cEFwaT86IGFwaWd3djIuSUh0dHBBcGk7XG5cbiAgLyoqXG4gICAqIFRoZSBIVFRQIEFQSSBzdGFnZSB0aGUgY3VzdG9tLWRvbWFpbiBtYXBwaW5nIHRhcmdldHMuXG4gICAqIEBkZWZhdWx0IHRoZSBIVFRQIEFQSSdzIGRlZmF1bHQgc3RhZ2VcbiAgICovXG4gIHJlYWRvbmx5IGh0dHBTdGFnZT86IGFwaWd3djIuSVN0YWdlO1xuXG4gIC8qKlxuICAgKiBUaGUgUkVTVCBBUEkgKEFQSSBHYXRld2F5IHYxKSB0byBwcm90ZWN0LiBSZXF1aXJlZCB3aGVuIGBhcGlLaW5kYCBpc1xuICAgKiBgUkVTVF9BUElgLlxuICAgKlxuICAgKiBUaGUgY29uc3RydWN0IHNldHMgYERpc2FibGVFeGVjdXRlQXBpRW5kcG9pbnQ6IHRydWVgIG9uIHRoZSBBUEknc1xuICAgKiBgQVdTOjpBcGlHYXRld2F5OjpSZXN0QXBpYCBhcyBhIHByb3BlcnR5IG92ZXJyaWRlIGFuZCBwcm92ZXMgdGhlIGVtaXR0ZWRcbiAgICogdGVtcGxhdGUgY2FycmllcyBpdCBhdCBzeW50aGVzaXMuXG4gICAqL1xuICByZWFkb25seSByZXN0QXBpPzogYXBpZ3cuUmVzdEFwaTtcblxuICAvKipcbiAgICogVGhlIFJFU1QgQVBJIHN0YWdlIHRoZSBiYXNlLXBhdGggbWFwcGluZyB0YXJnZXRzLlxuICAgKiBAZGVmYXVsdCB0aGUgUkVTVCBBUEkncyBkZXBsb3ltZW50IHN0YWdlXG4gICAqL1xuICByZWFkb25seSByZXN0U3RhZ2U/OiBhcGlndy5TdGFnZTtcblxuICAvKipcbiAgICogVGhlIEFQSSBHYXRld2F5IGN1c3RvbSBkb21haW4gbmFtZSDigJQgYW5kIHRoZSBDbG91ZEZyb250IG9yaWdpbiBob3N0LlxuICAgKlxuICAgKiBUaGlzIGlzIHRoZSBuYW1lIHRoZSBBUEkgYW5zd2VycyBvbiBhbmQgdGhlIG5hbWUgQ2xvdWRGcm9udCBjYWxscy4gSXQgbXVzdFxuICAgKiBiZSBhIGRvbWFpbiB0aGUgY29uc3VtZXIgY29udHJvbHM7IGEgcmF3IGBleGVjdXRlLWFwaWAgaG9zdCBpcyByZWZ1c2VkIGF0XG4gICAqIHN5bnRoZXNpcy5cbiAgICovXG4gIHJlYWRvbmx5IG9yaWdpbkRvbWFpbk5hbWU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIGhvc3RlZCB6b25lIHRoYXQgaG9sZHMgdGhlIG9yaWdpbiBkb21haW4ncyByZWNvcmQgb250byBBUEkgR2F0ZXdheS5cbiAgICovXG4gIHJlYWRvbmx5IG9yaWdpbkhvc3RlZFpvbmU6IHJvdXRlNTMuSUhvc3RlZFpvbmU7XG5cbiAgLyoqXG4gICAqIFRoZSBwdWJsaWMgZG9tYWluIG5hbWVzIHZpZXdlcnMgdXNlIOKAlCB0aGUgZGlzdHJpYnV0aW9uJ3MgYWxpYXNlcy5cbiAgICovXG4gIHJlYWRvbmx5IHB1YmxpY0RvbWFpbk5hbWVzOiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogVGhlIGhvc3RlZCB6b25lIHRoYXQgaG9sZHMgdGhlIHB1YmxpYyBhbGlhc2VzLlxuICAgKiBAZGVmYXVsdCBwcm9wcy5vcmlnaW5Ib3N0ZWRab25lXG4gICAqL1xuICByZWFkb25seSBwdWJsaWNIb3N0ZWRab25lPzogcm91dGU1My5JSG9zdGVkWm9uZTtcblxuICAvKipcbiAgICogVGhlIHJlZ2lvbmFsIGNlcnRpZmljYXRlIHRoZSBBUEkgY3VzdG9tIGRvbWFpbiBwcmVzZW50cywgY292ZXJpbmdcbiAgICogYG9yaWdpbkRvbWFpbk5hbWVgLlxuICAgKlxuICAgKiBAZGVmYXVsdCB0aGUgY29uc3RydWN0IGNyZWF0ZXMgb25lIGFuZCB2YWxpZGF0ZXMgaXQgYnkgRE5TIGluXG4gICAqIGBwcm9wcy5vcmlnaW5Ib3N0ZWRab25lYFxuICAgKi9cbiAgcmVhZG9ubHkgb3JpZ2luQ2VydGlmaWNhdGU/OiBhY20uSUNlcnRpZmljYXRlO1xuXG4gIC8qKlxuICAgKiBUaGUgYHVzLWVhc3QtMWAgY2VydGlmaWNhdGUgdGhlIGRpc3RyaWJ1dGlvbiBwcmVzZW50cyB0byB2aWV3ZXJzLCBjb3ZlcmluZ1xuICAgKiBgcHJvcHMucHVibGljRG9tYWluTmFtZXNgLlxuICAgKlxuICAgKiBAZGVmYXVsdCB0aGUgY29uc3RydWN0IGNyZWF0ZXMgb25lIHdoZW4gdGhlIHN0YWNrIHN5bnRoZXNpemVzIGZvclxuICAgKiBgdXMtZWFzdC0xYDsgYSBzdGFjayBpbiBhbnkgb3RoZXIgcmVnaW9uIG11c3Qgc3VwcGx5IGl0LCBiZWNhdXNlIGFcbiAgICogQ2xvdWRGcm9udCB2aWV3ZXIgY2VydGlmaWNhdGUgbGl2ZXMgaW4gYHVzLWVhc3QtMWBcbiAgICovXG4gIHJlYWRvbmx5IHZpZXdlckNlcnRpZmljYXRlPzogYWNtLklDZXJ0aWZpY2F0ZTtcblxuICAvKipcbiAgICogV2hldGhlciB0aGUgY29uc3RydWN0IGFzc29jaWF0ZXMgYSBSRUdJT05BTC1zY29wZSB3ZWIgQUNMIHdpdGggdGhlIEFQSVxuICAgKiBHYXRld2F5IHN0YWdlLlxuICAgKlxuICAgKiBGb3IgYFJFU1RfQVBJYCB0aGUgYW5zd2VyIGlzIHRoZSBzaGFwZTogdGhlIGNvbnN0cnVjdCBjcmVhdGVzIHRoZVxuICAgKiBSRUdJT05BTC1zY29wZSBBQ0wgZnJvbSB0aGUgc2hpcHBlZCBiYXNlbGluZSBhbmQgYXNzb2NpYXRlcyBpdCB3aXRoIHRoZVxuICAgKiBSRVNUIHN0YWdlLCBhbmQgYGZhbHNlYCBpcyByZWZ1c2VkLlxuICAgKlxuICAgKiBGb3IgYEhUVFBfQVBJYCBhbnkgdHJ1dGh5IHZhbHVlIGlzIHJlZnVzZWQgYXQgc3ludGhlc2lzOiBhbiBBUEkgR2F0ZXdheSB2MlxuICAgKiBIVFRQIEFQSSBzdGFnZSBpcyBub3QgYSBzdXBwb3J0ZWQgcmVnaW9uYWwgV0FGdjIgYXNzb2NpYXRpb24gdGFyZ2V0LCBzbyBub1xuICAgKiBjb2RlIHBhdGggb2YgdGhpcyBjb25zdHJ1Y3QgY2FuIHByb2R1Y2UgdGhhdCBhc3NvY2lhdGlvbi5cbiAgICpcbiAgICogQGRlZmF1bHQgdHJ1ZVxuICAgKi9cbiAgcmVhZG9ubHkgcmVnaW9uYWxXYWY/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBBbiBleGlzdGluZyBDTE9VREZST05ULXNjb3BlIHdlYiBBQ0wgQVJOIHRvIGF0dGFjaCB0byB0aGUgZGlzdHJpYnV0aW9uLlxuICAgKlxuICAgKiBBIFJFR0lPTkFMLXNjb3BlIEFSTiBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpczogYSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvblxuICAgKiB0YWtlcyBhIENMT1VERlJPTlQtc2NvcGUgQUNMLiBBIGNvbnN1bWVyIHRoYXQgc3VwcGxpZXMgYW4gQVJOIHRha2VzXG4gICAqIHJlc3BvbnNpYmlsaXR5IGZvciBpdHMgcnVsZSBzZXQsIHdoaWNoIGlzIHdoeSBzdXBwbHlpbmcgb25lIGlzIHRoZVxuICAgKiBjb25zdW1lcidzIGV4cGxpY2l0IGNob2ljZSBhbmQgbm90IGEgZGVmYXVsdC5cbiAgICpcbiAgICogQGRlZmF1bHQgdGhlIGNvbnN0cnVjdCBjcmVhdGVzIHRoZSBDTE9VREZST05ULXNjb3BlIEFDTCBmcm9tIHRoZSBzaGlwcGVkXG4gICAqIGJhc2VsaW5lXG4gICAqL1xuICByZWFkb25seSBlZGdlV2ViQWNsQXJuPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBcHBsaWNhdGlvbi1zcGVjaWZpYyBydWxlcyBhZGRlZCBvbiB0b3Agb2YgdGhlIHNoaXBwZWQgYmFzZWxpbmUuXG4gICAqXG4gICAqIEFkZGl0aW9ucyBhcmUgc3RyaWN0bHkgYWRkaXRpdmU6IHRoZSBiYXNlbGluZSBjYW5ub3QgYmUgcmVuYW1lZCxcbiAgICogcmUtcHJpb3JpdGlzZWQsIHJlcGxhY2VkIG9yIHJlbW92ZWQsIGFuZCBhbiBhZGRpdGlvbiBjYW5ub3QgdGlnaHRlbiB0aGVcbiAgICogYmFzZWxpbmUncyBwZXItSVAgY2FwIGJlbG93IHRoZSBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0LlxuICAgKi9cbiAgcmVhZG9ubHkgcnVsZUFkZGl0aW9ucz86IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbltdO1xuXG4gIC8qKlxuICAgKiBQcmVmaXggZm9yIHRoZSB3ZWIgQUNMIG5hbWVzIGFuZCB0aGUgbWV0cmljIG5hbWVzIHRoaXMgY29uc3RydWN0IGF1dGhvcnMuXG4gICAqIEBkZWZhdWx0IFwiYXBwdGhlb3J5LXByb3RlY3RlZC1wdWJsaWMtYXBpXCJcbiAgICovXG4gIHJlYWRvbmx5IG5hbWVQcmVmaXg/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIENvbW1lbnQgZm9yIHRoZSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbi5cbiAgICogQGRlZmF1bHQgXCJBcHBUaGVvcnkgcHJvdGVjdGVkIHB1YmxpYyBBUEkgPGZpcnN0IHB1YmxpYyBkb21haW4+XCJcbiAgICovXG4gIHJlYWRvbmx5IGNvbW1lbnQ/OiBzdHJpbmc7XG59XG5cbi8qKlxuICogQSBwcm90ZWN0ZWQgcHVibGljIEFQSTogQVBJIEdhdGV3YXkgYmVoaW5kIENsb3VkRnJvbnQsIHdpdGggdGhlIGVudHJ5IHBvaW50XG4gKiB0aGUgcGxhdGZvcm0gcmVxdWlyZXMgYW5kIHRoZSB3ZWIgQUNMcyBBV1MgYWN0dWFsbHkgYWNjZXB0cy5cbiAqXG4gKiBUaGUgY29uc3RydWN0IGVuY29kZXMgdGhlIHRocmVlIEFXUyBydWxlcyB0aGUgMjAyNi0xMi0xNyBNMiBsYWIgZGVwbG95IGZvdW5kXG4gKiB0aGUgYXBwbGljYXRpb25zIHJlLWRlcml2aW5nLiBFYWNoIGlzIGEgY29udHJvbCB0aGUgY29uc3RydWN0IHNoaXBzLCBzbyBhXG4gKiBmb3JiaWRkZW4gc2hhcGUgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMgYnkgbmFtZSBpbnN0ZWFkIG9mIGF0IGRlcGxveSB0aW1lOlxuICpcbiAqIDEuIEFXUyBXQUZ2MiBjYW5ub3QgYXNzb2NpYXRlIGEgcmVnaW9uYWwgd2ViIEFDTCB3aXRoIGFuIEFQSSBHYXRld2F5IEhUVFAgQVBJXG4gKiAgICBzdGFnZS4gVGhlIHJlZ2lvbmFsIHRhcmdldHMgYXJlIEFMQiwgUkVTVCBBUEkgKGAvcmVzdGFwaXMv4oCmYCksIEFwcFN5bmMsXG4gKiAgICBDb2duaXRvIHVzZXIgcG9vbHMsIEFwcCBSdW5uZXIsIFZlcmlmaWVkIEFjY2VzcyBhbmQgQW1wbGlmeS4gQSBgUkVTVF9BUElgXG4gKiAgICBnZXRzIGEgUkVHSU9OQUwtc2NvcGUgQUNMIGFuZCBpdHMgc3RhZ2UgYXNzb2NpYXRpb247IGEgYEhUVFBfQVBJYCBnZXRzXG4gKiAgICBuZWl0aGVyLCBhbmQgbm8gY29kZSBwYXRoIGhlcmUgY2FuIHByb2R1Y2Ugb25lLlxuICogMi4gQSBwdWJsaWMgQVBJIHdpdGggaXRzIGRlZmF1bHQgZW5kcG9pbnQgZGlzYWJsZWQgYW5zd2VycyBvbmx5IGl0cyBBUElcbiAqICAgIEdhdGV3YXkgY3VzdG9tIGRvbWFpbiBuYW1lLCBzbyB0aGUgQ2xvdWRGcm9udCBvcmlnaW4gaXMgdGhhdCBjdXN0b20gZG9tYWluXG4gKiAgICDigJQgbmV2ZXIgYSByYXcgYGV4ZWN1dGUtYXBpYCBob3N0LCB3aGljaCBhbnN3ZXJzIDQwNCBvbiBldmVyeSByb3V0ZS5cbiAqIDMuIEEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdGFrZXMgYSBDTE9VREZST05ULXNjb3BlIEFDTDsgYSBSRVNUIEFQSSBzdGFnZVxuICogICAgdGFrZXMgYSBSRUdJT05BTC1zY29wZSBvbmUuIEEgcmVnaW9uYWwgQVJOIGlzIHJlZnVzZWQgb24gdGhlIGRpc3RyaWJ1dGlvbi5cbiAqXG4gKiBJbnB1dHM6IHRoZSBBUEkgKEhUVFAgb3IgUkVTVCkgYW5kIGl0cyBzdGFnZSwgdGhlIHB1YmxpYyBkb21haW4ocykgYmVoaW5kXG4gKiBDbG91ZEZyb250LCB0aGUgb3JpZ2luIGRvbWFpbiBhbmQgaXRzIGhvc3RlZCB6b25lLCB0aGUgY2VydGlmaWNhdGUgKG9yIHRoZVxuICogaW5wdXRzIHRvIG1ha2Ugb25lKSwgYW5kIHRoZSBydWxlIGFkZGl0aW9ucy5cbiAqXG4gKiBPdXRwdXRzOiB0aGUgZGlzdHJpYnV0aW9uLCB0aGUgQVBJIGN1c3RvbSBkb21haW4sIGFuZCB0aGUgd2ViIEFDTChzKS5cbiAqL1xuZXhwb3J0IGNsYXNzIEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSBleHRlbmRzIENvbnN0cnVjdCB7XG4gIC8qKlxuICAgKiBUaGUgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdmlld2VycyByZWFjaC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBkaXN0cmlidXRpb246IGNsb3VkZnJvbnQuRGlzdHJpYnV0aW9uO1xuICAvKipcbiAgICogVGhlIEFQSSBjdXN0b20gZG9tYWluLCBhIGNvbnN0cnVjdCBvZiB0aGUgQVBJJ3Mgb3duIGtpbmQ6IGFuXG4gICAqIGBBcHBUaGVvcnlBcGlEb21haW5gIGZvciBhbiBIVFRQIEFQSSwgb3IgdGhlIFJFU1QgQVBJJ3MgYElQdWJsaWNBcGlEb21haW5gLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGh0dHBBcGlEb21haW4/OiBhcGlnd3YyLkRvbWFpbk5hbWU7XG4gIC8qKlxuICAgKiBUaGUgUkVTVCBBUEkncyBjdXN0b20gZG9tYWluIChhbmQgYmFzZS1wYXRoIG1hcHBpbmcgdGFyZ2V0KSwgZm9yIGFcbiAgICogYFJFU1RfQVBJYC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSByZXN0QXBpRG9tYWluPzogYXBpZ3cuRG9tYWluTmFtZTtcbiAgLyoqXG4gICAqIFRoZSBDbG91ZEZyb250IG9yaWdpbiBob3N0OiB0aGUgQVBJIGN1c3RvbSBkb21haW4gbmFtZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmc7XG4gIC8qKlxuICAgKiBUaGUgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIGF0dGFjaGVkIHRvIHRoZSBkaXN0cmlidXRpb24uIEFic2VudCB3aGVuIHRoZVxuICAgKiBjb25zdW1lciBzdXBwbGllZCBgZWRnZVdlYkFjbEFybmAuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgZWRnZVdlYkFjbD86IHdhZnYyLkNmbldlYkFDTDtcbiAgLyoqXG4gICAqIFRoZSBBUk4gb2YgdGhlIENMT1VERlJPTlQtc2NvcGUgd2ViIEFDTCB0aGUgZGlzdHJpYnV0aW9uIGNhcnJpZXMuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgZWRnZVdlYkFjbEFybjogc3RyaW5nO1xuICAvKipcbiAgICogVGhlIFJFR0lPTkFMLXNjb3BlIHdlYiBBQ0wgZm9yIGEgYFJFU1RfQVBJYCBzdGFnZS4gQWJzZW50IGZvciBhIGBIVFRQX0FQSWAsXG4gICAqIHdoaWNoIGhhcyBubyBzdWNoIGFzc29jaWF0aW9uLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHJlZ2lvbmFsV2ViQWNsPzogd2FmdjIuQ2ZuV2ViQUNMO1xuICAvKipcbiAgICogVGhlIFJFU1QgQVBJIHN0YWdlJ3Mgd2ViIEFDTCBhc3NvY2lhdGlvbi4gQWJzZW50IGZvciBhIGBIVFRQX0FQSWAuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgcmVnaW9uYWxXYWZBc3NvY2lhdGlvbj86IHdhZnYyLkNmbldlYkFDTEFzc29jaWF0aW9uO1xuXG4gIC8qKlxuICAgKiBUaGUgTTIgcnVsZSBiYXNlbGluZSBldmVyeSBwcm90ZWN0ZWQgcHVibGljIEFQSSBzaGlwcywgaW4gZXZhbHVhdGlvbiBvcmRlcixcbiAgICogd2l0aCB0aGUgcmVjb3JkIGVhY2ggcnVsZSBjb21lcyBmcm9tLlxuICAgKlxuICAgKiBSZWFkLW9ubHk6IGl0IGlzIHRoZSBzcGVjaWZpY2F0aW9uIGEgY29uc3VtZXIgaW5oZXJpdHMsIG5vdCBhIGtub2IuIEFcbiAgICogY29uc3VtZXIgdGhhdCBuZWVkcyBkaWZmZXJlbnQgcnVsZXMgZ3Jvd3MgdGhlIGJhc2VsaW5lIHRocm91Z2ggdGhlIGNvbnRyYWN0O1xuICAgKiBhZGRpdGlvbnMgYXBwZW5kIGFmdGVyIGl0IHRocm91Z2ggYHByb3BzLnJ1bGVBZGRpdGlvbnNgLlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBiYXNlbGluZVJ1bGVzKCk6IEFwcFRoZW9yeVByb3RlY3RlZEFwaUJhc2VsaW5lUnVsZVtdIHtcbiAgICAvLyBGcmVzaCBjb3BpZXMsIG5ldmVyIHRoZSBmcm96ZW4gdGFibGU6IHRoZSBqc2lpIGtlcm5lbCB0YWdzIHRoZSB2YWx1ZXMgaXRcbiAgICAvLyBtYXJzaGFscywgYW5kIGEgY29uc3VtZXIgaW4gR28gb3IgUHl0aG9uIG11c3Qgbm90IGJlIGFibGUgdG8gZWRpdCB0aGVcbiAgICAvLyBzcGVjaWZpY2F0aW9uIGl0IGluaGVyaXRzLlxuICAgIHJldHVybiBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfUlVMRV9CQVNFTElORS5tYXAoKHJ1bGUpID0+ICh7XG4gICAgICBuYW1lOiBydWxlLm5hbWUsXG4gICAgICBwcmlvcml0eTogcnVsZS5wcmlvcml0eSxcbiAgICAgIG1hbmFnZWRSdWxlR3JvdXBOYW1lOiBydWxlLm1hbmFnZWRSdWxlR3JvdXBOYW1lLFxuICAgICAgcmF0ZUxpbWl0UGVySXA6IHJ1bGUucmF0ZUxpbWl0UGVySXAsXG4gICAgICBjb3VudGVkUnVsZXM6IHJ1bGUuY291bnRlZFJ1bGVzID8gWy4uLnJ1bGUuY291bnRlZFJ1bGVzXSA6IHVuZGVmaW5lZCxcbiAgICAgIHNvdXJjZVJlY29yZDogcnVsZS5zb3VyY2VSZWNvcmQsXG4gICAgfSkpO1xuICB9XG5cbiAgLyoqXG4gICAqIFRoZSBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0IHRoZSBzaGlwcGVkIGJhc2VsaW5lIGlzIHNpemVkIHRvOiB0aGUgcGVyLUlQXG4gICAqIGNhcCwgaXRzIHdpbmRvdywgYW5kIHRoZSBzdGFnZSB0aHJvdHRsaW5nIGZpZ3VyZXMgdGhlIE0yIHJlY29yZCBwYWlycyB3aXRoXG4gICAqIGl0LlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBqb3VybmV5QnVkZ2V0KCk6IEFwcFRoZW9yeVByb3RlY3RlZEFwaUxlZ2l0aW1hdGVKb3VybmV5QnVkZ2V0IHtcbiAgICBjb25zdCBidWRnZXQgPSBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQ7XG4gICAgcmV0dXJuIHtcbiAgICAgIHdpbmRvd1NlY29uZHM6IGJ1ZGdldC53aW5kb3dTZWNvbmRzLFxuICAgICAgcmVxdWVzdHNQZXJXaW5kb3dQZXJJcDogYnVkZ2V0LnJlcXVlc3RzUGVyV2luZG93UGVySXAsXG4gICAgICBzdGFnZVRocm90dGxpbmdSYXRlUGVyU2Vjb25kOiBidWRnZXQuc3RhZ2VUaHJvdHRsaW5nUmF0ZVBlclNlY29uZCxcbiAgICAgIHN0YWdlVGhyb3R0bGluZ0J1cnN0OiBidWRnZXQuc3RhZ2VUaHJvdHRsaW5nQnVyc3QsXG4gICAgICBzb3VyY2VSZWNvcmQ6IGJ1ZGdldC5zb3VyY2VSZWNvcmQsXG4gICAgfTtcbiAgfVxuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGlQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBjb25zdCBraW5kID0gcHJvcHMuYXBpS2luZDtcbiAgICBpZiAoa2luZCAhPT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5IVFRQX0FQSSAmJiBraW5kICE9PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kLlJFU1RfQVBJKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMuYXBpS2luZCB0byBiZSBIVFRQX0FQSSBvciBSRVNUX0FQSSAoZ290ICR7U3RyaW5nKGtpbmQpfSk6IHRoZSB0d28gQVBJIGtpbmRzIHRha2UgZGlmZmVyZW50IEFXUyBzaGFwZXNgLFxuICAgICAgKTtcbiAgICB9XG5cbiAgICBjb25zdCBvcmlnaW5Eb21haW5OYW1lID0gcmVxdWlyZUNvbnN1bWVyRG9tYWluKHByb3BzLm9yaWdpbkRvbWFpbk5hbWUsIFwicHJvcHMub3JpZ2luRG9tYWluTmFtZVwiLCBcInRoZSBDbG91ZEZyb250IG9yaWdpblwiKTtcbiAgICBjb25zdCBwdWJsaWNEb21haW5OYW1lcyA9IHJlcXVpcmVQdWJsaWNEb21haW5OYW1lcyhwcm9wcy5wdWJsaWNEb21haW5OYW1lcywgb3JpZ2luRG9tYWluTmFtZSk7XG4gICAgY29uc3Qgb3JpZ2luSG9zdGVkWm9uZSA9IHByb3BzLm9yaWdpbkhvc3RlZFpvbmU7XG4gICAgaWYgKCFvcmlnaW5Ib3N0ZWRab25lKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIFwiQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLm9yaWdpbkhvc3RlZFpvbmU6IHRoZSBvcmlnaW4gZG9tYWluJ3MgcmVjb3JkIG9udG8gQVBJIEdhdGV3YXkgY2Fubm90IGJlIGF1dGhvcmVkIHdpdGhvdXQgdGhlIHpvbmUgaXQgbGl2ZXMgaW5cIixcbiAgICAgICk7XG4gICAgfVxuICAgIGNvbnN0IHB1YmxpY0hvc3RlZFpvbmUgPSBwcm9wcy5wdWJsaWNIb3N0ZWRab25lID8/IG9yaWdpbkhvc3RlZFpvbmU7XG5cbiAgICAvLyBSdWxlIDEsIGFzIGEgY29udHJvbDogYW4gQVBJIEdhdGV3YXkgdjIgSFRUUCBBUEkgc3RhZ2UgaGFzIG5vIHJlZ2lvbmFsXG4gICAgLy8gV0FGdjIgYXNzb2NpYXRpb24gdGFyZ2V0LCBhbmQgYSBSRVNUIEFQSSBzdGFnZSdzIGFzc29jaWF0aW9uIGlzIHRoZSBzaGFwZS5cbiAgICBpZiAoa2luZCA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5IVFRQX0FQSSAmJiBwcm9wcy5yZWdpb25hbFdhZikge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMucmVnaW9uYWxXYWYgb24gYXBpS2luZCBIVFRQX0FQSSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IEFXUyBXQUZ2MiBoYXMgbm8gcmVnaW9uYWwgYXNzb2NpYXRpb24gdGFyZ2V0IGZvciBhbiBBUEkgR2F0ZXdheSB2MiBIVFRQIEFQSSBzdGFnZSDigJQgaXRzIHJlZ2lvbmFsIHRhcmdldHMgYXJlIEFMQiwgUkVTVCBBUEkgKC9yZXN0YXBpcy/igKYpLCBBcHBTeW5jLCBDb2duaXRvIHVzZXIgcG9vbHMsIEFwcCBSdW5uZXIsIFZlcmlmaWVkIEFjY2VzcyBhbmQgQW1wbGlmeS4gRGVjbGFyZSB0aGUgQVBJIGFzIFJFU1RfQVBJIHRvIGdldCB0aGUgUkVHSU9OQUwtc2NvcGUgQUNMIGFuZCBpdHMgc3RhZ2UgYXNzb2NpYXRpb24sIG9yIGxlYXZlIHJlZ2lvbmFsV2FmIHVuc2V0IGZvciB0aGUgQ0xPVURGUk9OVC1zY29wZSBBQ0wgb24gdGhlIGRpc3RyaWJ1dGlvbiAocnVsZSAxKWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAoa2luZCA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5SRVNUX0FQSSAmJiBwcm9wcy5yZWdpb25hbFdhZiA9PT0gZmFsc2UpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLnJlZ2lvbmFsV2FmID0gZmFsc2Ugb24gYXBpS2luZCBSRVNUX0FQSSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IHRoZSBSRUdJT05BTC1zY29wZSBBQ0wgYW5kIGl0cyBzdGFnZSBhc3NvY2lhdGlvbiBhcmUgcGFydCBvZiB0aGUgcHJvdGVjdGVkIFJFU1Qgc2hhcGUsIHNvIHRoZXJlIGlzIG5vIHdheSB0byBvbWl0IHRoZW0uIEFkZCBydWxlcyB0aHJvdWdoIHByb3BzLnJ1bGVBZGRpdGlvbnM7IGdyb3cgdGhlIGJhc2VsaW5lIGluc3RlYWQgb2YgZHJvcHBpbmcgaXRgLFxuICAgICAgKTtcbiAgICB9XG5cbiAgICAvLyBSdWxlIDMsIGFzIGEgY29udHJvbDogYSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbiB0YWtlcyBhIENMT1VERlJPTlQtc2NvcGUgQUNMLlxuICAgIGlmIChwcm9wcy5lZGdlV2ViQWNsQXJuICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIHJlZnVzZVJlZ2lvbmFsRWRnZVdlYkFjbEFybihwcm9wcy5lZGdlV2ViQWNsQXJuLCBvcmlnaW5Eb21haW5OYW1lKTtcbiAgICB9XG5cbiAgICBjb25zdCBuYW1lUHJlZml4ID0gU3RyaW5nKHByb3BzLm5hbWVQcmVmaXggPz8gXCJhcHB0aGVvcnktcHJvdGVjdGVkLXB1YmxpYy1hcGlcIikudHJpbSgpIHx8IFwiYXBwdGhlb3J5LXByb3RlY3RlZC1wdWJsaWMtYXBpXCI7XG4gICAgY29uc3QgbWV0cmljUHJlZml4ID0gc2FuaXRpemVXYWZNZXRyaWNOYW1lKG5hbWVQcmVmaXgpO1xuXG4gICAgY29uc3Qgb3JpZ2luQ2VydGlmaWNhdGUgPSBwcm9wcy5vcmlnaW5DZXJ0aWZpY2F0ZVxuICAgICAgPz8gbmV3IEFwcFRoZW9yeUNlcnRpZmljYXRlKHRoaXMsIFwiT3JpZ2luQ2VydGlmaWNhdGVcIiwge1xuICAgICAgICBkb21haW5OYW1lOiBvcmlnaW5Eb21haW5OYW1lLFxuICAgICAgICBob3N0ZWRab25lOiBvcmlnaW5Ib3N0ZWRab25lLFxuICAgICAgfSkuY2VydGlmaWNhdGU7XG4gICAgY29uc3Qgdmlld2VyQ2VydGlmaWNhdGUgPSBwcm9wcy52aWV3ZXJDZXJ0aWZpY2F0ZVxuICAgICAgPz8gY3JlYXRlVmlld2VyQ2VydGlmaWNhdGUodGhpcywgcHVibGljRG9tYWluTmFtZXMsIHB1YmxpY0hvc3RlZFpvbmUpO1xuXG4gICAgaWYgKGtpbmQgPT09IEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQuSFRUUF9BUEkpIHtcbiAgICAgIHRoaXMub3JpZ2luRG9tYWluTmFtZSA9IG9yaWdpbkRvbWFpbk5hbWU7XG4gICAgICBjb25zdCBodHRwQXBpID0gcHJvcHMuaHR0cEFwaTtcbiAgICAgIGlmICghaHR0cEFwaSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5odHRwQXBpIGZvciBhcGlLaW5kIEhUVFBfQVBJICgke29yaWdpbkRvbWFpbk5hbWV9KWAsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBpZiAocHJvcHMucmVzdEFwaSB8fCBwcm9wcy5yZXN0U3RhZ2UpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5yZXN0QXBpL3Byb3BzLnJlc3RTdGFnZSBvbiBhcGlLaW5kIEhUVFBfQVBJICgke29yaWdpbkRvbWFpbk5hbWV9KTogb25lIHByb3RlY3RlZCBwdWJsaWMgQVBJIHBlciBjb25zdHJ1Y3RgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgY29uc3QgY2ZuQXBpID0gcmVxdWlyZURlZmF1bHRDaGlsZChodHRwQXBpLCBcIkFXUzo6QXBpR2F0ZXdheVYyOjpBcGlcIiwgXCJwcm9wcy5odHRwQXBpXCIpO1xuICAgICAgZXN0YWJsaXNoRGVmYXVsdEVuZHBvaW50UG9zdHVyZSh0aGlzLCBjZm5BcGksIG9yaWdpbkRvbWFpbk5hbWUpO1xuICAgICAgY29uc3Qgc3RhZ2UgPSBwcm9wcy5odHRwU3RhZ2UgPz8gaHR0cEFwaS5kZWZhdWx0U3RhZ2U7XG4gICAgICBpZiAoIXN0YWdlKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLmh0dHBTdGFnZSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IHRoZSBIVFRQIEFQSSBkZWNsYXJlcyBubyBkZWZhdWx0IHN0YWdlIGZvciB0aGUgY3VzdG9tLWRvbWFpbiBtYXBwaW5nYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IGRvbWFpbiA9IG5ldyBBcHBUaGVvcnlBcGlEb21haW4odGhpcywgXCJBcGlEb21haW5cIiwge1xuICAgICAgICBkb21haW5OYW1lOiBvcmlnaW5Eb21haW5OYW1lLFxuICAgICAgICBjZXJ0aWZpY2F0ZTogb3JpZ2luQ2VydGlmaWNhdGUsXG4gICAgICAgIGh0dHBBcGksXG4gICAgICAgIHN0YWdlLFxuICAgICAgICBob3N0ZWRab25lOiBvcmlnaW5Ib3N0ZWRab25lLFxuICAgICAgICBzZWN1cml0eVBvbGljeTogUkVDT01NRU5ERURfSFRUUF9BUElfU0VDVVJJVFlfUE9MSUNZLFxuICAgICAgfSk7XG4gICAgICB0aGlzLmh0dHBBcGlEb21haW4gPSBkb21haW4uZG9tYWluTmFtZTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5vcmlnaW5Eb21haW5OYW1lID0gb3JpZ2luRG9tYWluTmFtZTtcbiAgICAgIGNvbnN0IHJlc3RBcGkgPSBwcm9wcy5yZXN0QXBpO1xuICAgICAgaWYgKCFyZXN0QXBpKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLnJlc3RBcGkgZm9yIGFwaUtpbmQgUkVTVF9BUEkgKCR7b3JpZ2luRG9tYWluTmFtZX0pYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGlmIChwcm9wcy5odHRwQXBpIHx8IHByb3BzLmh0dHBTdGFnZSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLmh0dHBBcGkvcHJvcHMuaHR0cFN0YWdlIG9uIGFwaUtpbmQgUkVTVF9BUEkgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBvbmUgcHJvdGVjdGVkIHB1YmxpYyBBUEkgcGVyIGNvbnN0cnVjdGAsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBjb25zdCBjZm5BcGkgPSByZXF1aXJlRGVmYXVsdENoaWxkKHJlc3RBcGksIFwiQVdTOjpBcGlHYXRld2F5OjpSZXN0QXBpXCIsIFwicHJvcHMucmVzdEFwaVwiKTtcbiAgICAgIGVzdGFibGlzaERlZmF1bHRFbmRwb2ludFBvc3R1cmUodGhpcywgY2ZuQXBpLCBvcmlnaW5Eb21haW5OYW1lKTtcbiAgICAgIGNvbnN0IHN0YWdlID0gcHJvcHMucmVzdFN0YWdlID8/IHJlc3RBcGkuZGVwbG95bWVudFN0YWdlO1xuICAgICAgaWYgKCFzdGFnZSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5yZXN0U3RhZ2UgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiB0aGUgUkVTVCBBUEkgZGVjbGFyZXMgbm8gZGVwbG95bWVudCBzdGFnZSBmb3IgdGhlIGJhc2UtcGF0aCBtYXBwaW5nYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IGRvbWFpbiA9IG5ldyBhcGlndy5Eb21haW5OYW1lKHRoaXMsIFwiUmVzdEFwaURvbWFpblwiLCB7XG4gICAgICAgIGRvbWFpbk5hbWU6IG9yaWdpbkRvbWFpbk5hbWUsXG4gICAgICAgIGNlcnRpZmljYXRlOiBvcmlnaW5DZXJ0aWZpY2F0ZSxcbiAgICAgICAgZW5kcG9pbnRUeXBlOiBhcGlndy5FbmRwb2ludFR5cGUuUkVHSU9OQUwsXG4gICAgICAgIHNlY3VyaXR5UG9saWN5OiBhcGlndy5TZWN1cml0eVBvbGljeS5UTFNfMV8yLFxuICAgICAgfSk7XG4gICAgICBuZXcgYXBpZ3cuQmFzZVBhdGhNYXBwaW5nKHRoaXMsIFwiUmVzdEJhc2VQYXRoTWFwcGluZ1wiLCB7XG4gICAgICAgIGRvbWFpbk5hbWU6IGRvbWFpbixcbiAgICAgICAgcmVzdEFwaSxcbiAgICAgICAgc3RhZ2UsXG4gICAgICB9KTtcbiAgICAgIG5ldyByb3V0ZTUzLkFSZWNvcmQodGhpcywgXCJPcmlnaW5SZWNvcmRcIiwge1xuICAgICAgICB6b25lOiBvcmlnaW5Ib3N0ZWRab25lLFxuICAgICAgICByZWNvcmROYW1lOiByZWxhdGl2ZVJlY29yZE5hbWUob3JpZ2luRG9tYWluTmFtZSwgb3JpZ2luSG9zdGVkWm9uZSksXG4gICAgICAgIHRhcmdldDogcm91dGU1My5SZWNvcmRUYXJnZXQuZnJvbUFsaWFzKG5ldyByb3V0ZTUzdGFyZ2V0cy5BcGlHYXRld2F5RG9tYWluKGRvbWFpbikpLFxuICAgICAgfSk7XG4gICAgICB0aGlzLnJlc3RBcGlEb21haW4gPSBkb21haW47XG4gICAgfVxuXG4gICAgLy8gUnVsZSAyLCBhcyBhIGNvbnRyb2w6IHRoZSBDbG91ZEZyb250IG9yaWdpbiBpcyB0aGUgQVBJIGN1c3RvbSBkb21haW4uXG4gICAgLy8gVGhlIG9yaWdpbiBob3N0IGlzIGV4YWN0bHkgdGhlIG5hbWUgdGhlIGN1c3RvbSBkb21haW4gYWJvdmUgd2FzIGNyZWF0ZWRcbiAgICAvLyBmb3IsIGFuZCBgcmVxdWlyZUNvbnN1bWVyRG9tYWluYCBoYXMgYWxyZWFkeSByZWZ1c2VkIGEgcmF3IGV4ZWN1dGUtYXBpXG4gICAgLy8gaG9zdCDigJQgc28gbm8gcGF0aCB0aHJvdWdoIHRoaXMgY29uc3RydWN0IGNhbiBwb2ludCBDbG91ZEZyb250IGF0IG9uZS5cbiAgICBjb25zdCBvcmlnaW4gPSBuZXcgb3JpZ2lucy5IdHRwT3JpZ2luKHRoaXMub3JpZ2luRG9tYWluTmFtZSwge1xuICAgICAgcHJvdG9jb2xQb2xpY3k6IGNsb3VkZnJvbnQuT3JpZ2luUHJvdG9jb2xQb2xpY3kuSFRUUFNfT05MWSxcbiAgICB9KTtcblxuICAgIC8vIFJ1bGUgMzogdGhlIEFDTCB0aGUgZGlzdHJpYnV0aW9uIGNhcnJpZXMgaXMgQ0xPVURGUk9OVC1zY29wZS5cbiAgICBjb25zdCBlZGdlV2ViQWNsID0gcHJvcHMuZWRnZVdlYkFjbEFyblxuICAgICAgPyB1bmRlZmluZWRcbiAgICAgIDogbmV3IHdhZnYyLkNmbldlYkFDTCh0aGlzLCBcIkVkZ2VXZWJBY2xcIiwge1xuICAgICAgICAgIG5hbWU6IGAke25hbWVQcmVmaXh9LWVkZ2VgLFxuICAgICAgICAgIHNjb3BlOiBcIkNMT1VERlJPTlRcIixcbiAgICAgICAgICBkZWZhdWx0QWN0aW9uOiB7IGFsbG93OiB7fSB9LFxuICAgICAgICAgIHJ1bGVzOiBwcm90ZWN0ZWRBcGlXZWJBY2xSdWxlcyhwcm9wcy5ydWxlQWRkaXRpb25zLCBgJHttZXRyaWNQcmVmaXh9ZWRnZWApLFxuICAgICAgICAgIHZpc2liaWxpdHlDb25maWc6IHZpc2liaWxpdHkobWV0cmljUHJlZml4KSxcbiAgICAgICAgfSk7XG4gICAgdGhpcy5lZGdlV2ViQWNsID0gZWRnZVdlYkFjbDtcbiAgICB0aGlzLmVkZ2VXZWJBY2xBcm4gPSBwcm9wcy5lZGdlV2ViQWNsQXJuID8/IChlZGdlV2ViQWNsIGFzIHdhZnYyLkNmbldlYkFDTCkuYXR0ckFybjtcbiAgICBpZiAoZWRnZVdlYkFjbCkge1xuICAgICAgLy8gQW4gQUNMIHRoYXQgcmVmdXNlcyBhIHJlcXVlc3Qgd2l0aG91dCBhIGRlY2lzaW9uIGxvZyBpcyBlbmZvcmNpbmcgYW5kXG4gICAgICAvLyB1bnJlYWRhYmxlLiBUaGUgbG9nIGlzIGF1dGhvcmVkIHdpdGggdGhlIEFDTC5cbiAgICAgIGF0dGFjaFByb3RlY3RlZEFwaURlY2lzaW9uTG9nKHRoaXMsIFwiRWRnZVdlYkFjbFwiLCB7XG4gICAgICAgIHdlYkFjbDogZWRnZVdlYkFjbCxcbiAgICAgICAgbG9nR3JvdXBOYW1lU3VmZml4OiBgJHtuYW1lUHJlZml4fS1lZGdlYCxcbiAgICAgICAgcG9saWN5TmFtZVN1ZmZpeDogYCR7bmFtZVByZWZpeH0tZWRnZWAsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICByZXF1aXJlQ2xvdWRGcm9udFNjb3BlUmVnaW9uKHRoaXMsIFwidGhlIGVkZ2Ugd2ViIEFDTFwiKTtcblxuICAgIGNvbnN0IGRpc3RyaWJ1dGlvbiA9IG5ldyBjbG91ZGZyb250LkRpc3RyaWJ1dGlvbih0aGlzLCBcIkRpc3RyaWJ1dGlvblwiLCB7XG4gICAgICBjb21tZW50OiBwcm9wcy5jb21tZW50ID8/IGBBcHBUaGVvcnkgcHJvdGVjdGVkIHB1YmxpYyBBUEkgJHtwdWJsaWNEb21haW5OYW1lc1swXX1gLFxuICAgICAgZGVmYXVsdEJlaGF2aW9yOiB7XG4gICAgICAgIG9yaWdpbixcbiAgICAgICAgdmlld2VyUHJvdG9jb2xQb2xpY3k6IGNsb3VkZnJvbnQuVmlld2VyUHJvdG9jb2xQb2xpY3kuUkVESVJFQ1RfVE9fSFRUUFMsXG4gICAgICAgIGNhY2hlUG9saWN5OiBjbG91ZGZyb250LkNhY2hlUG9saWN5LkNBQ0hJTkdfRElTQUJMRUQsXG4gICAgICAgIG9yaWdpblJlcXVlc3RQb2xpY3k6IGNsb3VkZnJvbnQuT3JpZ2luUmVxdWVzdFBvbGljeS5BTExfVklFV0VSX0VYQ0VQVF9IT1NUX0hFQURFUixcbiAgICAgICAgYWxsb3dlZE1ldGhvZHM6IGNsb3VkZnJvbnQuQWxsb3dlZE1ldGhvZHMuQUxMT1dfQUxMLFxuICAgICAgfSxcbiAgICAgIGRvbWFpbk5hbWVzOiBwdWJsaWNEb21haW5OYW1lcyxcbiAgICAgIGNlcnRpZmljYXRlOiB2aWV3ZXJDZXJ0aWZpY2F0ZSxcbiAgICAgIG1pbmltdW1Qcm90b2NvbFZlcnNpb246IFJFQ09NTUVOREVEX0NMT1VEX0ZST05UX1NFQ1VSSVRZX1BPTElDWSxcbiAgICAgIHdlYkFjbElkOiB0aGlzLmVkZ2VXZWJBY2xBcm4sXG4gICAgfSk7XG4gICAgdGhpcy5kaXN0cmlidXRpb24gPSBkaXN0cmlidXRpb247XG5cbiAgICBmb3IgKGNvbnN0IFtpbmRleCwgbmFtZV0gb2YgcHVibGljRG9tYWluTmFtZXMuZW50cmllcygpKSB7XG4gICAgICBjb25zdCByZWNvcmROYW1lID0gcmVsYXRpdmVSZWNvcmROYW1lKG5hbWUsIHB1YmxpY0hvc3RlZFpvbmUpO1xuICAgICAgY29uc3QgdGFyZ2V0ID0gcm91dGU1My5SZWNvcmRUYXJnZXQuZnJvbUFsaWFzKG5ldyByb3V0ZTUzdGFyZ2V0cy5DbG91ZEZyb250VGFyZ2V0KGRpc3RyaWJ1dGlvbikpO1xuICAgICAgbmV3IHJvdXRlNTMuQVJlY29yZCh0aGlzLCBgUHVibGljQWxpYXNSZWNvcmQke2luZGV4fWAsIHsgem9uZTogcHVibGljSG9zdGVkWm9uZSwgcmVjb3JkTmFtZSwgdGFyZ2V0IH0pO1xuICAgICAgbmV3IHJvdXRlNTMuQWFhYVJlY29yZCh0aGlzLCBgUHVibGljQWxpYXNSZWNvcmRJcHY2JHtpbmRleH1gLCB7IHpvbmU6IHB1YmxpY0hvc3RlZFpvbmUsIHJlY29yZE5hbWUsIHRhcmdldCB9KTtcbiAgICB9XG5cbiAgICBpZiAoa2luZCA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5SRVNUX0FQSSkge1xuICAgICAgLy8gUnVsZSAzOiB0aGUgUkVTVCBzdGFnZSB0YWtlcyBhIFJFR0lPTkFMLXNjb3BlIEFDTCBhbmQgaXRzIGFzc29jaWF0aW9uLFxuICAgICAgLy8gYnVpbHQgZnJvbSB0aGUgc2FtZSBzaGlwcGVkIGJhc2VsaW5lLlxuICAgICAgY29uc3QgcmVnaW9uYWxXZWJBY2wgPSBuZXcgd2FmdjIuQ2ZuV2ViQUNMKHRoaXMsIFwiUmVnaW9uYWxXZWJBY2xcIiwge1xuICAgICAgICBuYW1lOiBgJHtuYW1lUHJlZml4fS1yZWdpb25hbGAsXG4gICAgICAgIHNjb3BlOiBcIlJFR0lPTkFMXCIsXG4gICAgICAgIGRlZmF1bHRBY3Rpb246IHsgYWxsb3c6IHt9IH0sXG4gICAgICAgIHJ1bGVzOiBwcm90ZWN0ZWRBcGlXZWJBY2xSdWxlcyhwcm9wcy5ydWxlQWRkaXRpb25zLCBgJHttZXRyaWNQcmVmaXh9cmVnaW9uYWxgKSxcbiAgICAgICAgdmlzaWJpbGl0eUNvbmZpZzogdmlzaWJpbGl0eShgJHttZXRyaWNQcmVmaXh9cmVnaW9uYWxgKSxcbiAgICAgIH0pO1xuICAgICAgdGhpcy5yZWdpb25hbFdlYkFjbCA9IHJlZ2lvbmFsV2ViQWNsO1xuICAgICAgYXR0YWNoUHJvdGVjdGVkQXBpRGVjaXNpb25Mb2codGhpcywgXCJSZWdpb25hbFdlYkFjbFwiLCB7XG4gICAgICAgIHdlYkFjbDogcmVnaW9uYWxXZWJBY2wsXG4gICAgICAgIGxvZ0dyb3VwTmFtZVN1ZmZpeDogYCR7bmFtZVByZWZpeH0tcmVnaW9uYWxgLFxuICAgICAgICBwb2xpY3lOYW1lU3VmZml4OiBgJHtuYW1lUHJlZml4fS1yZWdpb25hbGAsXG4gICAgICB9KTtcbiAgICAgIHRoaXMucmVnaW9uYWxXYWZBc3NvY2lhdGlvbiA9IG5ldyB3YWZ2Mi5DZm5XZWJBQ0xBc3NvY2lhdGlvbih0aGlzLCBcIlJlZ2lvbmFsV2ViQWNsQXNzb2NpYXRpb25cIiwge1xuICAgICAgICByZXNvdXJjZUFybjogcmVzdEFwaVN0YWdlQXJuKHByb3BzLnJlc3RBcGkgYXMgYXBpZ3cuUmVzdEFwaSwgKHByb3BzLnJlc3RTdGFnZSA/PyAocHJvcHMucmVzdEFwaSBhcyBhcGlndy5SZXN0QXBpKS5kZXBsb3ltZW50U3RhZ2UpIGFzIGFwaWd3LlN0YWdlKSxcbiAgICAgICAgd2ViQWNsQXJuOiByZWdpb25hbFdlYkFjbC5hdHRyQXJuLFxuICAgICAgfSk7XG4gICAgfVxuICB9XG59XG5cbi8qKlxuICogVGhlIGxlZ2l0aW1hdGUtam91cm5leSBidWRnZXQgdGhlIHNoaXBwZWQgYmFzZWxpbmUgaXMgc2l6ZWQgdG8sIHJlLWV4cG9ydGVkXG4gKiBzbyBhIGNvbnN1bWVyIGNhbiByZWFkIHRoZSBjYXAgaXQgaW5oZXJpdHMuXG4gKi9cbmV4cG9ydCBjb25zdCBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfQlVER0VUID0gQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VUO1xuXG5mdW5jdGlvbiB2aXNpYmlsaXR5KG1ldHJpY05hbWU6IHN0cmluZyk6IHdhZnYyLkNmbldlYkFDTC5WaXNpYmlsaXR5Q29uZmlnUHJvcGVydHkge1xuICByZXR1cm4ge1xuICAgIGNsb3VkV2F0Y2hNZXRyaWNzRW5hYmxlZDogdHJ1ZSxcbiAgICBtZXRyaWNOYW1lOiBzYW5pdGl6ZVdhZk1ldHJpY05hbWUobWV0cmljTmFtZSksXG4gICAgc2FtcGxlZFJlcXVlc3RzRW5hYmxlZDogdHJ1ZSxcbiAgfTtcbn1cblxuZnVuY3Rpb24gcmVxdWlyZUNvbnN1bWVyRG9tYWluKGlucHV0OiBzdHJpbmcsIHByb3A6IHN0cmluZywgcm9sZTogc3RyaW5nKTogc3RyaW5nIHtcbiAgY29uc3QgZG9tYWluID0gU3RyaW5nKGlucHV0ID8/IFwiXCIpLnRyaW0oKS5yZXBsYWNlKC9cXC4kLywgXCJcIik7XG4gIGlmICghZG9tYWluKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgJHtwcm9wfTogJHtyb2xlfSBoYXMgbm8gbmFtZWApO1xuICB9XG4gIGlmICgvXFwuZXhlY3V0ZS1hcGlcXC4vaS50ZXN0KGRvbWFpbikpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgJHtwcm9wfSA9ICcke2RvbWFpbn0nOiBhIHJhdyBleGVjdXRlLWFwaSBob3N0IGNhbm5vdCBiZSAke3JvbGV9IGZvciBhbiBBUEkgd2hvc2UgZGVmYXVsdCBlbmRwb2ludCBpcyBkaXNhYmxlZCDigJQgc3VjaCBhIGhvc3QgYW5zd2VycyA0MDQgb24gZXZlcnkgcm91dGUsIGFuZCB0aGUgb3JpZ2luIGlzIHRoZSBBUEkgR2F0ZXdheSBjdXN0b20gZG9tYWluIGluc3RlYWQgKHJ1bGUgMilgLFxuICAgICk7XG4gIH1cbiAgaWYgKC8oXnxcXC4pYW1hem9uYXdzXFwuY29tJC9pLnRlc3QoZG9tYWluKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyAke3Byb3B9ID0gJyR7ZG9tYWlufSc6ICR7cm9sZX0gbXVzdCBiZSBhIGRvbWFpbiB0aGUgY29uc3VtZXIgY29udHJvbHMsIG5vdCBhbiBBV1Mtb3duZWQgaG9zdG5hbWVgLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIGRvbWFpbjtcbn1cblxuZnVuY3Rpb24gcmVxdWlyZVB1YmxpY0RvbWFpbk5hbWVzKGlucHV0OiBzdHJpbmdbXSwgb3JpZ2luRG9tYWluTmFtZTogc3RyaW5nKTogc3RyaW5nW10ge1xuICBjb25zdCBuYW1lcyA9IChpbnB1dCA/PyBbXSkubWFwKCh2YWx1ZSkgPT4gcmVxdWlyZUNvbnN1bWVyRG9tYWluKHZhbHVlLCBcInByb3BzLnB1YmxpY0RvbWFpbk5hbWVzXCIsIFwiYSBwdWJsaWMgdmlld2VyIGRvbWFpblwiKSk7XG4gIGlmIChuYW1lcy5sZW5ndGggPT09IDApIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBcIkFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5wdWJsaWNEb21haW5OYW1lczogYSBkaXN0cmlidXRpb24gd2l0aCBubyBhbGlhcyBhbnN3ZXJzIG9ubHkgaXRzIGNsb3VkZnJvbnQubmV0IG5hbWUsIHdoaWNoIHRoZSBlZGdlIHdlYiBBQ0wgZG9lcyBub3QgZnJvbnQgdGhlIEFQSSBmb3JcIixcbiAgICApO1xuICB9XG4gIGNvbnN0IHNlZW4gPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgZm9yIChjb25zdCBuYW1lIG9mIG5hbWVzKSB7XG4gICAgaWYgKG5hbWUgPT09IG9yaWdpbkRvbWFpbk5hbWUpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHB1YmxpY0RvbWFpbk5hbWVzID0gJyR7bmFtZX0nOiBpdCBpcyBhbHNvIHByb3BzLm9yaWdpbkRvbWFpbk5hbWUsIGFuZCB0aGUgcHVibGljIGFsaWFzIGFuZCB0aGUgb3JpZ2luIHdvdWxkIGJlIHRoZSBzYW1lIG5hbWVgLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKHNlZW4uaGFzKG5hbWUpKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHRoZSBkdXBsaWNhdGUgcHVibGljIGRvbWFpbiAnJHtuYW1lfSdgKTtcbiAgICB9XG4gICAgc2Vlbi5hZGQobmFtZSk7XG4gIH1cbiAgcmV0dXJuIG5hbWVzO1xufVxuXG5mdW5jdGlvbiByZWZ1c2VSZWdpb25hbEVkZ2VXZWJBY2xBcm4oYXJuOiBzdHJpbmcsIG9yaWdpbkRvbWFpbk5hbWU6IHN0cmluZyk6IHZvaWQge1xuICBjb25zdCB2YWx1ZSA9IFN0cmluZyhhcm4gPz8gXCJcIikudHJpbSgpO1xuICBpZiAoIXZhbHVlKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIGFuIGVtcHR5IHByb3BzLmVkZ2VXZWJBY2xBcm4gKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBvbWl0IHRoZSBwcm9wIHRvIGhhdmUgdGhlIGNvbnN0cnVjdCBjcmVhdGUgdGhlIENMT1VERlJPTlQtc2NvcGUgQUNMYCxcbiAgICApO1xuICB9XG4gIGlmICgvOnJlZ2lvbmFsXFwvd2ViYWNsXFwvL2kudGVzdCh2YWx1ZSkgfHwgL1xcL3JlZ2lvbmFsXFwvLy50ZXN0KHZhbHVlKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5lZGdlV2ViQWNsQXJuID0gJyR7dmFsdWV9JyAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IGl0IGlzIGEgUkVHSU9OQUwtc2NvcGUgd2ViIEFDTCwgYW5kIGEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdGFrZXMgYSBDTE9VREZST05ULXNjb3BlIG9uZSAocnVsZSAzKWAsXG4gICAgKTtcbiAgfVxuICBpZiAoIS86Z2xvYmFsXFwvd2ViYWNsXFwvL2kudGVzdCh2YWx1ZSkpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMuZWRnZVdlYkFjbEFybiA9ICcke3ZhbHVlfScgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBhIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9uJ3Mgd2ViIEFDTCBBUk4gY2FycmllcyB0aGUgQ0xPVURGUk9OVC1zY29wZSAnL2dsb2JhbC93ZWJhY2wvJyBzZWdtZW50IChydWxlIDMpYCxcbiAgICApO1xuICB9XG59XG5cbmZ1bmN0aW9uIGNyZWF0ZVZpZXdlckNlcnRpZmljYXRlKFxuICBzY29wZTogQ29uc3RydWN0LFxuICBwdWJsaWNEb21haW5OYW1lczogc3RyaW5nW10sXG4gIHpvbmU6IHJvdXRlNTMuSUhvc3RlZFpvbmUsXG4pOiBhY20uSUNlcnRpZmljYXRlIHtcbiAgY29uc3QgcmVnaW9uID0gU3RhY2sub2Yoc2NvcGUpLnJlZ2lvbjtcbiAgaWYgKCFUb2tlbi5pc1VucmVzb2x2ZWQocmVnaW9uKSAmJiBTdHJpbmcocmVnaW9uKSAhPT0gXCJ1cy1lYXN0LTFcIikge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMudmlld2VyQ2VydGlmaWNhdGU6IHRoaXMgc3RhY2sgc3ludGhlc2l6ZXMgZm9yICR7U3RyaW5nKHJlZ2lvbil9LCBhbmQgYSBDbG91ZEZyb250IHZpZXdlciBjZXJ0aWZpY2F0ZSBsaXZlcyBpbiB1cy1lYXN0LTFgLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIG5ldyBBcHBUaGVvcnlDZXJ0aWZpY2F0ZShzY29wZSwgXCJWaWV3ZXJDZXJ0aWZpY2F0ZVwiLCB7XG4gICAgZG9tYWluTmFtZTogcHVibGljRG9tYWluTmFtZXNbMF0sXG4gICAgc3ViamVjdEFsdGVybmF0aXZlTmFtZXM6IHB1YmxpY0RvbWFpbk5hbWVzLmxlbmd0aCA+IDEgPyBwdWJsaWNEb21haW5OYW1lcy5zbGljZSgxKSA6IHVuZGVmaW5lZCxcbiAgICBob3N0ZWRab25lOiB6b25lLFxuICB9KS5jZXJ0aWZpY2F0ZTtcbn1cblxuZnVuY3Rpb24gcmVxdWlyZUNsb3VkRnJvbnRTY29wZVJlZ2lvbihzY29wZTogQ29uc3RydWN0LCBsYWJlbDogc3RyaW5nKTogdm9pZCB7XG4gIGNvbnN0IHJlZ2lvbiA9IFN0YWNrLm9mKHNjb3BlKS5yZWdpb247XG4gIGlmIChUb2tlbi5pc1VucmVzb2x2ZWQocmVnaW9uKSkgcmV0dXJuO1xuICBpZiAoU3RyaW5nKHJlZ2lvbikgIT09IFwidXMtZWFzdC0xXCIpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzICR7bGFiZWx9IHRvIGJlIGF1dGhvcmVkIGluIHVzLWVhc3QtMTogYSBDTE9VREZST05ULXNjb3BlIHdlYiBBQ0wgbGl2ZXMgaW4gdXMtZWFzdC0xLCBhbmQgdGhpcyBzdGFjayBzeW50aGVzaXplcyBmb3IgJHtTdHJpbmcocmVnaW9uKX1gLFxuICAgICk7XG4gIH1cbn1cblxuZnVuY3Rpb24gcmVxdWlyZURlZmF1bHRDaGlsZChhcGk6IHVua25vd24sIHJlc291cmNlVHlwZTogc3RyaW5nLCBwcm9wOiBzdHJpbmcpOiBDZm5SZXNvdXJjZSB7XG4gIGNvbnN0IGNoaWxkID0gKGFwaSBhcyB7IG5vZGU/OiB7IGRlZmF1bHRDaGlsZD86IHsgY2ZuUmVzb3VyY2VUeXBlPzogc3RyaW5nIH0gfSB9KT8ubm9kZT8uZGVmYXVsdENoaWxkO1xuICBpZiAoIWNoaWxkIHx8IGNoaWxkLmNmblJlc291cmNlVHlwZSAhPT0gcmVzb3VyY2VUeXBlKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyAke3Byb3B9IHRvIHJlc29sdmUgdG8gYW4gJHtyZXNvdXJjZVR5cGV9OiB0aGUgZGVmYXVsdCBlbmRwb2ludCBjYW4gb25seSBiZSBkaXNhYmxlZCBvbiB0aGF0IHJlc291cmNlLCBzbyB0aGUgY29uc3RydWN0IHJlZnVzZXMgdG8gc3ludGhlc2l6ZSBhIHN0YWdlIHdob3NlIGRpcmVjdCBvcmlnaW4gd291bGQgcXVpZXRseSBzdGF5IG9wZW5gLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIGNoaWxkIGFzIENmblJlc291cmNlO1xufVxuXG4vKipcbiAqIEVzdGFibGlzaCBgRGlzYWJsZUV4ZWN1dGVBcGlFbmRwb2ludDogdHJ1ZWAgb24gdGhlIEFQSSdzIG93biBDbG91ZEZvcm1hdGlvblxuICogcmVzb3VyY2UsIGFuZCBwcm92ZSBhdCBzeW50aGVzaXMgdGhhdCB0aGUgZW1pdHRlZCB0ZW1wbGF0ZSBzdGlsbCBjYXJyaWVzIGl0LlxuICpcbiAqIFRoZSB3cml0ZSBpcyBgYWRkUHJvcGVydHlPdmVycmlkZWA6IHRoZSBBUEkgYmVsb25ncyB0byB0aGUgY29uc3VtZXIsIHNvIGl0XG4gKiB3YXMgY29uc3RydWN0ZWQg4oCUIGFuZCBpdHMgTDEgYnVpbHQg4oCUIGJlZm9yZSB0aGlzIGNvbnN0cnVjdCByYW4sIHdoaWNoIG1ha2VzXG4gKiB0aGUgb3ZlcnJpZGUgdGhlIG9uZSB3cml0ZSB0aGF0IHJlYWNoZXMgdGhlIHRlbXBsYXRlIHJlZ2FyZGxlc3Mgb2Ygd2hlbiB0aGVcbiAqIEwxIGNhcHR1cmVkIGl0cyBwcm9wZXJ0aWVzLiBgQXBwVGhlb3J5TWNwU2VydmVyYCdzIGF0dGFjaC1tb2RlIHByb29mIGFuZCB0aGlzXG4gKiBjb25zdHJ1Y3QgYm90aCByZWFkIHRoZSBwb3N0dXJlIGJhY2sgdGhyb3VnaCBgYXBpRGVmYXVsdEVuZHBvaW50UG9zdHVyZWAsIHNvXG4gKiB0aGUgcHJvb2YgcmVjb2duaXNlcyB0aGlzIHdyaXRlIGFzIHRoZSBwb3N0dXJlIGl0IGlzLlxuICpcbiAqIFRoZSBwcm9vZiBpcyBoZXJlIGFzIHdlbGwgYXMgaW4gdGhlIGNvbnN1bWVyJ3Mgb3duIGNvbnN0cnVjdCBiZWNhdXNlIHRoZVxuICogY29uc3RydWN0J3MgcHJvbWlzZSBpcyBhIHByb3BlcnR5IG9mIHRoZSBlbWl0dGVkIHRlbXBsYXRlOiBhIGxhdGVyXG4gKiBgYWRkUHJvcGVydHlEZWxldGlvbk92ZXJyaWRlYC9gYWRkUHJvcGVydHlPdmVycmlkZWAgdGhhdCByZW9wZW5zIHRoZSBkZWZhdWx0XG4gKiBlbmRwb2ludCBmYWlscyBzeW50aGVzaXMgYnkgbmFtZSBpbnN0ZWFkIG9mIGxlYXZpbmcgYSBcInByb3RlY3RlZFwiIEFQSSB3aG9zZVxuICogZGlyZWN0IG9yaWdpbiBhbnN3ZXJzLlxuICovXG5mdW5jdGlvbiBlc3RhYmxpc2hEZWZhdWx0RW5kcG9pbnRQb3N0dXJlKFxuICBzY29wZTogQ29uc3RydWN0LFxuICBjZm5BcGk6IENmblJlc291cmNlLFxuICBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmcsXG4pOiB2b2lkIHtcbiAgY2ZuQXBpLmFkZFByb3BlcnR5T3ZlcnJpZGUoQVBJX0RFRkFVTFRfRU5EUE9JTlRfUFJPUEVSVFksIHRydWUpO1xuICBjb25zdCBzdGFjayA9IFN0YWNrLm9mKHNjb3BlKTtcbiAgc3RhY2subm9kZS5hZGRWYWxpZGF0aW9uKHtcbiAgICB2YWxpZGF0ZTogKCkgPT4ge1xuICAgICAgY29uc3QgcG9zdHVyZSA9IGFwaURlZmF1bHRFbmRwb2ludFBvc3R1cmUoc2NvcGUsIGNmbkFwaSk7XG4gICAgICBpZiAocG9zdHVyZS5kaXNhYmxlZCkgcmV0dXJuIFtdO1xuICAgICAgcmV0dXJuIFtcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyAke2NmbkFwaS5ub2RlLnBhdGh9IHRvIGtlZXAgJHtBUElfREVGQVVMVF9FTkRQT0lOVF9QUk9QRVJUWX09dHJ1ZSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6ICR7ZGVzY3JpYmVBcGlEZWZhdWx0RW5kcG9pbnRQb3N0dXJlKHBvc3R1cmUpfSwgc28gdGhlIGRlZmF1bHQgZXhlY3V0ZS1hcGkgZW5kcG9pbnQgd291bGQgYW5zd2VyIGJlc2lkZSB0aGUgY3VzdG9tIGRvbWFpbmAsXG4gICAgICBdO1xuICAgIH0sXG4gIH0pO1xufVxuXG5mdW5jdGlvbiByZWxhdGl2ZVJlY29yZE5hbWUoZG9tYWluTmFtZTogc3RyaW5nLCB6b25lOiByb3V0ZTUzLklIb3N0ZWRab25lKTogc3RyaW5nIHtcbiAgY29uc3QgZnFkbiA9IFN0cmluZyhkb21haW5OYW1lID8/IFwiXCIpLnRyaW0oKS5yZXBsYWNlKC9cXC4kLywgXCJcIik7XG4gIGNvbnN0IHpvbmVOYW1lID0gU3RyaW5nKHpvbmUuem9uZU5hbWUgPz8gXCJcIikudHJpbSgpLnJlcGxhY2UoL1xcLiQvLCBcIlwiKTtcbiAgaWYgKCF6b25lTmFtZSkgcmV0dXJuIGZxZG47XG4gIGlmIChmcWRuID09PSB6b25lTmFtZSkgcmV0dXJuIFwiXCI7XG4gIGNvbnN0IHN1ZmZpeCA9IGAuJHt6b25lTmFtZX1gO1xuICBpZiAoZnFkbi5lbmRzV2l0aChzdWZmaXgpKSByZXR1cm4gZnFkbi5zbGljZSgwLCAtc3VmZml4Lmxlbmd0aCk7XG4gIHJldHVybiBmcWRuO1xufVxuIl19