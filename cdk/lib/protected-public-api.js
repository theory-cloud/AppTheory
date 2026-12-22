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
        // The construct is us-east-1 only, and says so before it authors anything:
        // the refusal is the same whether or not the consumer supplied a viewer
        // certificate or an edge ARN, which is what makes the message true in every
        // configuration.
        requireUsEastOne(this, originDomainName);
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
// The shape of a WAFv2 web ACL ARN, group by group: the partition, the service,
// the region, the account and the resource — whose first segment is the ACL's
// scope. Anchored at both ends and matched as a whole, so a value that merely
// contains a scope word somewhere in its name, path or account cannot pass for an
// ARN of that scope.
const WAFV2_WEB_ACL_ARN = /^arn:(aws|aws-cn|aws-us-gov):wafv2:([a-z0-9-]+):(\d{12}):(global|regional)\/webacl\/([A-Za-z0-9_-]+)\/([0-9A-Za-z-]+)$/;
function refuseRegionalEdgeWebAclArn(arn, originDomainName) {
    const value = String(arn ?? "").trim();
    if (!value) {
        throw new Error(`AppTheoryProtectedPublicApi refuses an empty props.edgeWebAclArn (${originDomainName}): omit the prop to have the construct create the CLOUDFRONT-scope ACL`);
    }
    const parsed = WAFV2_WEB_ACL_ARN.exec(value);
    if (parsed === null) {
        throw new Error(`AppTheoryProtectedPublicApi refuses props.edgeWebAclArn = '${value}' (${originDomainName}): it is not a WAFv2 web ACL ARN, and a CloudFront distribution's web ACL is one — arn:<partition>:wafv2:us-east-1:<account>:global/webacl/<name>/<id> (rule 3)`);
    }
    const region = parsed[2];
    const scope = parsed[4];
    if (scope !== "global") {
        throw new Error(`AppTheoryProtectedPublicApi refuses props.edgeWebAclArn = '${value}' (${originDomainName}): it is a REGIONAL-scope web ACL, and a CloudFront distribution takes a CLOUDFRONT-scope one (rule 3)`);
    }
    if (region !== "us-east-1") {
        throw new Error(`AppTheoryProtectedPublicApi refuses props.edgeWebAclArn = '${value}' (${originDomainName}): a CLOUDFRONT-scope web ACL ARN names the us-east-1 region the ACL lives in, and this ARN names ${region} (rule 3)`);
    }
}
// The region is settled before this runs: requireUsEastOne refuses any stack that
// synthesizes for a region other than us-east-1, so a certificate authored here
// is always one the distribution can present.
function createViewerCertificate(scope, publicDomainNames, zone) {
    return new certificate_1.AppTheoryCertificate(scope, "ViewerCertificate", {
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
function requireUsEastOne(scope, originDomainName) {
    const region = aws_cdk_lib_1.Stack.of(scope).region;
    if (aws_cdk_lib_1.Token.isUnresolved(region))
        return;
    if (String(region) !== "us-east-1") {
        throw new Error(`AppTheoryProtectedPublicApi refuses a stack that synthesizes for ${String(region)} (${originDomainName}): the construct is us-east-1 only, because a CloudFront distribution's CLOUDFRONT-scope web ACL and its viewer certificate both live in us-east-1. Supplying props.viewerCertificate or props.edgeWebAclArn does not change that — deploy the stack in us-east-1`);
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJvdGVjdGVkLXB1YmxpYy1hcGkuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJwcm90ZWN0ZWQtcHVibGljLWFwaS50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEsNkNBQTJDO0FBRzNDLGtFQUFvRDtBQUVwRCx1RUFBeUQ7QUFDekQsNEVBQThEO0FBQzlELGlFQUFtRDtBQUNuRCxnRkFBa0U7QUFDbEUsNkRBQStDO0FBQy9DLDJDQUF1QztBQUV2Qyw2Q0FBa0Q7QUFDbEQsK0NBQXFEO0FBQ3JELHlGQUlnRDtBQUNoRCxxRkFBcUY7QUFDckYseURBQXlEO0FBQ3pELCtEQUEwSDtBQUMxSCw2RUFRc0M7QUFFdEM7O0dBRUc7QUFDSCxJQUFZLHlCQVNYO0FBVEQsV0FBWSx5QkFBeUI7SUFDbkM7O09BRUc7SUFDSCxrREFBcUIsQ0FBQTtJQUNyQjs7T0FFRztJQUNILGtEQUFxQixDQUFBO0FBQ3ZCLENBQUMsRUFUVyx5QkFBeUIseUNBQXpCLHlCQUF5QixRQVNwQztBQXVKRDs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0dBd0JHO0FBQ0gsTUFBYSwyQkFBNEIsU0FBUSxzQkFBUzs7SUFDeEQ7O09BRUc7SUFDYSxZQUFZLENBQTBCO0lBQ3REOzs7T0FHRztJQUNhLGFBQWEsQ0FBc0I7SUFDbkQ7OztPQUdHO0lBQ2EsYUFBYSxDQUFvQjtJQUNqRDs7T0FFRztJQUNhLGdCQUFnQixDQUFTO0lBQ3pDOzs7T0FHRztJQUNhLFVBQVUsQ0FBbUI7SUFDN0M7O09BRUc7SUFDYSxhQUFhLENBQVM7SUFDdEM7OztPQUdHO0lBQ2EsY0FBYyxDQUFtQjtJQUNqRDs7T0FFRztJQUNhLHNCQUFzQixDQUE4QjtJQUVwRTs7Ozs7OztPQU9HO0lBQ0ksTUFBTSxDQUFDLGFBQWE7UUFDekIsMkVBQTJFO1FBQzNFLHdFQUF3RTtRQUN4RSw2QkFBNkI7UUFDN0IsT0FBTyxtRUFBc0MsQ0FBQyxHQUFHLENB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RSxFQUFFLENBQUMsQ0FBQztJQUNoRSxNQUFNLFFBQVEsR0FBRyxNQUFNLENBQUMsSUFBSSxDQUFDLFFBQVEsSUFBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDO0lBQ3ZFLElBQUksQ0FBQyxRQUFRO1FBQUUsT0FBTyxJQUFJLENBQUM7SUFDM0IsSUFBSSxJQUFJLEtBQUssUUFBUTtRQUFFLE9BQU8sRUFBRSxDQUFDO0lBQ2pDLE1BQU0sTUFBTSxHQUFHLElBQUksUUFBUSxFQUFFLENBQUM7SUFDOUIsSUFBSSxJQUFJLENBQUMsUUFBUSxDQUFDLE1BQU0sQ0FBQztRQUFFLE9BQU8sSUFBSSxDQUFDLEtBQUssQ0FBQyxDQUFDLEVBQUUsQ0FBQyxNQUFNLENBQUMsTUFBTSxDQUFDLENBQUM7SUFDaEUsT0FBTyxJQUFJLENBQUM7QUFDZCxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgU3RhY2ssIFRva2VuIH0gZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgdHlwZSB7IENmblJlc291cmNlIH0gZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgKiBhcyBhY20gZnJvbSBcImF3cy1jZGstbGliL2F3cy1jZXJ0aWZpY2F0ZW1hbmFnZXJcIjtcbmltcG9ydCAqIGFzIGFwaWd3IGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtYXBpZ2F0ZXdheVwiO1xuaW1wb3J0ICogYXMgYXBpZ3d2MiBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWFwaWdhdGV3YXl2MlwiO1xuaW1wb3J0ICogYXMgY2xvdWRmcm9udCBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWNsb3VkZnJvbnRcIjtcbmltcG9ydCAqIGFzIG9yaWdpbnMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1jbG91ZGZyb250LW9yaWdpbnNcIjtcbmltcG9ydCAqIGFzIHJvdXRlNTMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1yb3V0ZTUzXCI7XG5pbXBvcnQgKiBhcyByb3V0ZTUzdGFyZ2V0cyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXJvdXRlNTMtdGFyZ2V0c1wiO1xuaW1wb3J0ICogYXMgd2FmdjIgZnJvbSBcImF3cy1jZGstbGliL2F3cy13YWZ2MlwiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHsgQXBwVGhlb3J5QXBpRG9tYWluIH0gZnJvbSBcIi4vYXBpLWRvbWFpblwiO1xuaW1wb3J0IHsgQXBwVGhlb3J5Q2VydGlmaWNhdGUgfSBmcm9tIFwiLi9jZXJ0aWZpY2F0ZVwiO1xuaW1wb3J0IHtcbiAgQVBJX0RFRkFVTFRfRU5EUE9JTlRfUFJPUEVSVFksXG4gIGFwaURlZmF1bHRFbmRwb2ludFBvc3R1cmUsXG4gIGRlc2NyaWJlQXBpRGVmYXVsdEVuZHBvaW50UG9zdHVyZSxcbn0gZnJvbSBcIi4vcHJpdmF0ZS9hcGktZGVmYXVsdC1lbmRwb2ludC1wb3N0dXJlXCI7XG5pbXBvcnQgeyBhdHRhY2hQcm90ZWN0ZWRBcGlEZWNpc2lvbkxvZyB9IGZyb20gXCIuL3ByaXZhdGUvcHJvdGVjdGVkLWFwaS1kZWNpc2lvbi1sb2dcIjtcbmltcG9ydCB7IHJlc3RBcGlTdGFnZUFybiB9IGZyb20gXCIuL3ByaXZhdGUvcmVzdC1hcGktd2FmXCI7XG5pbXBvcnQgeyBSRUNPTU1FTkRFRF9DTE9VRF9GUk9OVF9TRUNVUklUWV9QT0xJQ1ksIFJFQ09NTUVOREVEX0hUVFBfQVBJX1NFQ1VSSVRZX1BPTElDWSB9IGZyb20gXCIuL3ByaXZhdGUvc2VjdXJlLWRlZmF1bHRzXCI7XG5pbXBvcnQge1xuICBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQsXG4gIEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9SVUxFX0JBU0VMSU5FLFxuICBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlCYXNlbGluZVJ1bGUsXG4gIEFwcFRoZW9yeVByb3RlY3RlZEFwaUxlZ2l0aW1hdGVKb3VybmV5QnVkZ2V0LFxuICBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWRkaXRpb24sXG4gIHByb3RlY3RlZEFwaVdlYkFjbFJ1bGVzLFxuICBzYW5pdGl6ZVdhZk1ldHJpY05hbWUsXG59IGZyb20gXCIuL3Byb3RlY3RlZC1wdWJsaWMtYXBpLXJ1bGVzXCI7XG5cbi8qKlxuICogV2hpY2ggQVBJIEdhdGV3YXkgQVBJIHRoZSBwcm90ZWN0ZWQgcHVibGljIEFQSSBmcm9udHMuXG4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQge1xuICAvKipcbiAgICogQW4gQVBJIEdhdGV3YXkgdjIgSFRUUCBBUEkuXG4gICAqL1xuICBIVFRQX0FQSSA9IFwiSFRUUF9BUElcIixcbiAgLyoqXG4gICAqIEFuIEFQSSBHYXRld2F5IHYxIFJFU1QgQVBJLlxuICAgKi9cbiAgUkVTVF9BUEkgPSBcIlJFU1RfQVBJXCIsXG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpUHJvcHMge1xuICAvKipcbiAgICogV2hpY2ggQVBJIHRoaXMgY29uc3RydWN0IHByb3RlY3RzLiBSZXF1aXJlZDogdGhlIHR3byBraW5kcyB0YWtlIGRpZmZlcmVudFxuICAgKiBBV1Mgc2hhcGVzLCBzbyBhbiB1bnN0YXRlZCBraW5kIGNhbm5vdCBiZSBpbmZlcnJlZCBzYWZlbHkuXG4gICAqL1xuICByZWFkb25seSBhcGlLaW5kOiBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kO1xuXG4gIC8qKlxuICAgKiBUaGUgSFRUUCBBUEkgKEFQSSBHYXRld2F5IHYyKSB0byBwcm90ZWN0LiBSZXF1aXJlZCB3aGVuIGBhcGlLaW5kYCBpc1xuICAgKiBgSFRUUF9BUElgLlxuICAgKlxuICAgKiBUaGUgY29uc3RydWN0IHNldHMgYERpc2FibGVFeGVjdXRlQXBpRW5kcG9pbnQ6IHRydWVgIG9uIHRoZSBBUEknc1xuICAgKiBgQVdTOjpBcGlHYXRld2F5VjI6OkFwaWAgYXMgYSBwcm9wZXJ0eSBvdmVycmlkZSDigJQgdGhlIEFQSSBpcyBhbHJlYWR5XG4gICAqIGNvbnN0cnVjdGVkIHdoZW4gdGhlIGNvbnN0cnVjdCBydW5zIOKAlCBhbmQgcHJvdmVzIHRoZSBlbWl0dGVkIHRlbXBsYXRlXG4gICAqIGNhcnJpZXMgaXQgYXQgc3ludGhlc2lzLCBzbyB0aGUgQVBJJ3MgYGV4ZWN1dGUtYXBpYCBkZWZhdWx0IGVuZHBvaW50IGlzIG9mZlxuICAgKiBhbmQgdGhlIEFQSSBhbnN3ZXJzIG9ubHkgaXRzIGN1c3RvbSBkb21haW4uIGBBcHBUaGVvcnlNY3BTZXJ2ZXJgJ3NcbiAgICogYXR0YWNoLW1vZGUgYG9yaWdpblJlYWNoYWJpbGl0eTogRElTQUJMRURgIHByb29mIHJlYWRzIHRoZSBzYW1lIGVtaXR0ZWRcbiAgICogcHJvcGVydHksIHNvIGEgY29uc3VtZXIgY29tcG9zZXMgdGhlIHR3byB3aXRoIG5vdGhpbmcgb2YgaXRzIG93bi5cbiAgICovXG4gIHJlYWRvbmx5IGh0dHBBcGk/OiBhcGlnd3YyLklIdHRwQXBpO1xuXG4gIC8qKlxuICAgKiBUaGUgSFRUUCBBUEkgc3RhZ2UgdGhlIGN1c3RvbS1kb21haW4gbWFwcGluZyB0YXJnZXRzLlxuICAgKiBAZGVmYXVsdCB0aGUgSFRUUCBBUEkncyBkZWZhdWx0IHN0YWdlXG4gICAqL1xuICByZWFkb25seSBodHRwU3RhZ2U/OiBhcGlnd3YyLklTdGFnZTtcblxuICAvKipcbiAgICogVGhlIFJFU1QgQVBJIChBUEkgR2F0ZXdheSB2MSkgdG8gcHJvdGVjdC4gUmVxdWlyZWQgd2hlbiBgYXBpS2luZGAgaXNcbiAgICogYFJFU1RfQVBJYC5cbiAgICpcbiAgICogVGhlIGNvbnN0cnVjdCBzZXRzIGBEaXNhYmxlRXhlY3V0ZUFwaUVuZHBvaW50OiB0cnVlYCBvbiB0aGUgQVBJJ3NcbiAgICogYEFXUzo6QXBpR2F0ZXdheTo6UmVzdEFwaWAgYXMgYSBwcm9wZXJ0eSBvdmVycmlkZSBhbmQgcHJvdmVzIHRoZSBlbWl0dGVkXG4gICAqIHRlbXBsYXRlIGNhcnJpZXMgaXQgYXQgc3ludGhlc2lzLlxuICAgKi9cbiAgcmVhZG9ubHkgcmVzdEFwaT86IGFwaWd3LlJlc3RBcGk7XG5cbiAgLyoqXG4gICAqIFRoZSBSRVNUIEFQSSBzdGFnZSB0aGUgYmFzZS1wYXRoIG1hcHBpbmcgdGFyZ2V0cy5cbiAgICogQGRlZmF1bHQgdGhlIFJFU1QgQVBJJ3MgZGVwbG95bWVudCBzdGFnZVxuICAgKi9cbiAgcmVhZG9ubHkgcmVzdFN0YWdlPzogYXBpZ3cuU3RhZ2U7XG5cbiAgLyoqXG4gICAqIFRoZSBBUEkgR2F0ZXdheSBjdXN0b20gZG9tYWluIG5hbWUg4oCUIGFuZCB0aGUgQ2xvdWRGcm9udCBvcmlnaW4gaG9zdC5cbiAgICpcbiAgICogVGhpcyBpcyB0aGUgbmFtZSB0aGUgQVBJIGFuc3dlcnMgb24gYW5kIHRoZSBuYW1lIENsb3VkRnJvbnQgY2FsbHMuIEl0IG11c3RcbiAgICogYmUgYSBkb21haW4gdGhlIGNvbnN1bWVyIGNvbnRyb2xzOyBhIHJhdyBgZXhlY3V0ZS1hcGlgIGhvc3QgaXMgcmVmdXNlZCBhdFxuICAgKiBzeW50aGVzaXMuXG4gICAqL1xuICByZWFkb25seSBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBob3N0ZWQgem9uZSB0aGF0IGhvbGRzIHRoZSBvcmlnaW4gZG9tYWluJ3MgcmVjb3JkIG9udG8gQVBJIEdhdGV3YXkuXG4gICAqL1xuICByZWFkb25seSBvcmlnaW5Ib3N0ZWRab25lOiByb3V0ZTUzLklIb3N0ZWRab25lO1xuXG4gIC8qKlxuICAgKiBUaGUgcHVibGljIGRvbWFpbiBuYW1lcyB2aWV3ZXJzIHVzZSDigJQgdGhlIGRpc3RyaWJ1dGlvbidzIGFsaWFzZXMuXG4gICAqL1xuICByZWFkb25seSBwdWJsaWNEb21haW5OYW1lczogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFRoZSBob3N0ZWQgem9uZSB0aGF0IGhvbGRzIHRoZSBwdWJsaWMgYWxpYXNlcy5cbiAgICogQGRlZmF1bHQgcHJvcHMub3JpZ2luSG9zdGVkWm9uZVxuICAgKi9cbiAgcmVhZG9ubHkgcHVibGljSG9zdGVkWm9uZT86IHJvdXRlNTMuSUhvc3RlZFpvbmU7XG5cbiAgLyoqXG4gICAqIFRoZSByZWdpb25hbCBjZXJ0aWZpY2F0ZSB0aGUgQVBJIGN1c3RvbSBkb21haW4gcHJlc2VudHMsIGNvdmVyaW5nXG4gICAqIGBvcmlnaW5Eb21haW5OYW1lYC5cbiAgICpcbiAgICogQGRlZmF1bHQgdGhlIGNvbnN0cnVjdCBjcmVhdGVzIG9uZSBhbmQgdmFsaWRhdGVzIGl0IGJ5IEROUyBpblxuICAgKiBgcHJvcHMub3JpZ2luSG9zdGVkWm9uZWBcbiAgICovXG4gIHJlYWRvbmx5IG9yaWdpbkNlcnRpZmljYXRlPzogYWNtLklDZXJ0aWZpY2F0ZTtcblxuICAvKipcbiAgICogVGhlIGB1cy1lYXN0LTFgIGNlcnRpZmljYXRlIHRoZSBkaXN0cmlidXRpb24gcHJlc2VudHMgdG8gdmlld2VycywgY292ZXJpbmdcbiAgICogYHByb3BzLnB1YmxpY0RvbWFpbk5hbWVzYC5cbiAgICpcbiAgICogQSBDbG91ZEZyb250IHZpZXdlciBjZXJ0aWZpY2F0ZSBsaXZlcyBpbiBgdXMtZWFzdC0xYCwgYW5kIHRoaXMgY29uc3RydWN0XG4gICAqIHN5bnRoZXNpemVzIGZvciBgdXMtZWFzdC0xYCBvbmx5OiBhIHN0YWNrIGluIGFueSBvdGhlciByZWdpb24gaXMgcmVmdXNlZCBhdFxuICAgKiBzeW50aGVzaXMgd2hldGhlciBvciBub3QgdGhpcyBwcm9wIGlzIHN1cHBsaWVkLCBiZWNhdXNlIHRoZSBDTE9VREZST05ULXNjb3BlXG4gICAqIHdlYiBBQ0wgdGhlIGRpc3RyaWJ1dGlvbiB0YWtlcyBsaXZlcyBpbiBgdXMtZWFzdC0xYCB0b28uIFN1cHBseWluZyBhXG4gICAqIGNlcnRpZmljYXRlIGNob29zZXMgdGhlIGNlcnRpZmljYXRlOyBpdCBkb2VzIG5vdCBtYWtlIGFub3RoZXIgcmVnaW9uIHZpYWJsZS5cbiAgICpcbiAgICogQGRlZmF1bHQgdGhlIGNvbnN0cnVjdCBjcmVhdGVzIG9uZSBhbmQgdmFsaWRhdGVzIGl0IGJ5IEROUyBpblxuICAgKiBgcHJvcHMucHVibGljSG9zdGVkWm9uZWAsIGluIHRoZSBzdGFjaydzIG93biBgdXMtZWFzdC0xYCByZWdpb25cbiAgICovXG4gIHJlYWRvbmx5IHZpZXdlckNlcnRpZmljYXRlPzogYWNtLklDZXJ0aWZpY2F0ZTtcblxuICAvKipcbiAgICogV2hldGhlciB0aGUgY29uc3RydWN0IGFzc29jaWF0ZXMgYSBSRUdJT05BTC1zY29wZSB3ZWIgQUNMIHdpdGggdGhlIEFQSVxuICAgKiBHYXRld2F5IHN0YWdlLlxuICAgKlxuICAgKiBGb3IgYFJFU1RfQVBJYCB0aGUgYW5zd2VyIGlzIHRoZSBzaGFwZTogdGhlIGNvbnN0cnVjdCBjcmVhdGVzIHRoZVxuICAgKiBSRUdJT05BTC1zY29wZSBBQ0wgZnJvbSB0aGUgc2hpcHBlZCBiYXNlbGluZSBhbmQgYXNzb2NpYXRlcyBpdCB3aXRoIHRoZVxuICAgKiBSRVNUIHN0YWdlLCBhbmQgYGZhbHNlYCBpcyByZWZ1c2VkLlxuICAgKlxuICAgKiBGb3IgYEhUVFBfQVBJYCBhbnkgdHJ1dGh5IHZhbHVlIGlzIHJlZnVzZWQgYXQgc3ludGhlc2lzOiBhbiBBUEkgR2F0ZXdheSB2MlxuICAgKiBIVFRQIEFQSSBzdGFnZSBpcyBub3QgYSBzdXBwb3J0ZWQgcmVnaW9uYWwgV0FGdjIgYXNzb2NpYXRpb24gdGFyZ2V0LCBzbyBub1xuICAgKiBjb2RlIHBhdGggb2YgdGhpcyBjb25zdHJ1Y3QgY2FuIHByb2R1Y2UgdGhhdCBhc3NvY2lhdGlvbi4gTGVhdmluZyBpdCB1bnNldFxuICAgKiBhdXRob3JzIG5vIHJlZ2lvbmFsIEFDTCBhdCBhbGw7IHRoZSBkaXN0cmlidXRpb24ncyBDTE9VREZST05ULXNjb3BlIEFDTCBpc1xuICAgKiBhdXRob3JlZCBlaXRoZXIgd2F5LlxuICAgKlxuICAgKiBAZGVmYXVsdCAtIGBSRVNUX0FQSWAgYWx3YXlzIGF1dGhvcnMgdGhlIFJFR0lPTkFMLXNjb3BlIEFDTCBhbmQgaXRzIHN0YWdlXG4gICAqIGFzc29jaWF0aW9uLCBzbyBgZmFsc2VgIGlzIHJlZnVzZWQ7IGBIVFRQX0FQSWAgYXV0aG9ycyBubyByZWdpb25hbCBBQ0wgd2hlblxuICAgKiB0aGUgcHJvcCBpcyB1bnNldCwgYW5kIGFueSB0cnV0aHkgdmFsdWUgaXMgcmVmdXNlZFxuICAgKi9cbiAgcmVhZG9ubHkgcmVnaW9uYWxXYWY/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBBbiBleGlzdGluZyBDTE9VREZST05ULXNjb3BlIHdlYiBBQ0wgQVJOIHRvIGF0dGFjaCB0byB0aGUgZGlzdHJpYnV0aW9uLlxuICAgKlxuICAgKiBUaGUgQVJOIG11c3QgYmUgYSBXQUZ2MiB3ZWIgQUNMIEFSTiBvZiB0aGUgQ0xPVURGUk9OVCBzY29wZSDigJRcbiAgICogYGFybjo8cGFydGl0aW9uPjp3YWZ2Mjp1cy1lYXN0LTE6PGFjY291bnQ+Omdsb2JhbC93ZWJhY2wvPG5hbWU+LzxpZD5gIOKAlCBhbmRcbiAgICogZXZlcnkgb3RoZXIgdmFsdWUgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMsIGEgUkVHSU9OQUwtc2NvcGUgQVJOIGluY2x1ZGVkOiBhXG4gICAqIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9uIHRha2VzIGEgQ0xPVURGUk9OVC1zY29wZSBBQ0wuIEEgY29uc3VtZXIgdGhhdFxuICAgKiBzdXBwbGllcyBhbiBBUk4gdGFrZXMgcmVzcG9uc2liaWxpdHkgZm9yIGl0cyBydWxlIHNldCwgd2hpY2ggaXMgd2h5XG4gICAqIHN1cHBseWluZyBvbmUgaXMgdGhlIGNvbnN1bWVyJ3MgZXhwbGljaXQgY2hvaWNlIGFuZCBub3QgYSBkZWZhdWx0LlxuICAgKlxuICAgKiBAZGVmYXVsdCB0aGUgY29uc3RydWN0IGNyZWF0ZXMgdGhlIENMT1VERlJPTlQtc2NvcGUgQUNMIGZyb20gdGhlIHNoaXBwZWRcbiAgICogYmFzZWxpbmVcbiAgICovXG4gIHJlYWRvbmx5IGVkZ2VXZWJBY2xBcm4/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIEFwcGxpY2F0aW9uLXNwZWNpZmljIHJ1bGVzIGFkZGVkIG9uIHRvcCBvZiB0aGUgc2hpcHBlZCBiYXNlbGluZS5cbiAgICpcbiAgICogQWRkaXRpb25zIGFyZSBzdHJpY3RseSBhZGRpdGl2ZTogdGhlIGJhc2VsaW5lIGNhbm5vdCBiZSByZW5hbWVkLFxuICAgKiByZS1wcmlvcml0aXNlZCwgcmVwbGFjZWQgb3IgcmVtb3ZlZCwgYW5kIGFuIGFkZGl0aW9uIGNhbm5vdCB0aWdodGVuIHRoZVxuICAgKiBiYXNlbGluZSdzIHBlci1JUCBjYXAgYmVsb3cgdGhlIGxlZ2l0aW1hdGUtam91cm5leSBidWRnZXQuXG4gICAqL1xuICByZWFkb25seSBydWxlQWRkaXRpb25zPzogQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFkZGl0aW9uW107XG5cbiAgLyoqXG4gICAqIFByZWZpeCBmb3IgdGhlIHdlYiBBQ0wgbmFtZXMgYW5kIHRoZSBtZXRyaWMgbmFtZXMgdGhpcyBjb25zdHJ1Y3QgYXV0aG9ycy5cbiAgICogQGRlZmF1bHQgXCJhcHB0aGVvcnktcHJvdGVjdGVkLXB1YmxpYy1hcGlcIlxuICAgKi9cbiAgcmVhZG9ubHkgbmFtZVByZWZpeD86IHN0cmluZztcblxuICAvKipcbiAgICogQ29tbWVudCBmb3IgdGhlIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9uLlxuICAgKiBAZGVmYXVsdCBcIkFwcFRoZW9yeSBwcm90ZWN0ZWQgcHVibGljIEFQSSA8Zmlyc3QgcHVibGljIGRvbWFpbj5cIlxuICAgKi9cbiAgcmVhZG9ubHkgY29tbWVudD86IHN0cmluZztcbn1cblxuLyoqXG4gKiBBIHByb3RlY3RlZCBwdWJsaWMgQVBJOiBBUEkgR2F0ZXdheSBiZWhpbmQgQ2xvdWRGcm9udCwgd2l0aCB0aGUgZW50cnkgcG9pbnRcbiAqIHRoZSBwbGF0Zm9ybSByZXF1aXJlcyBhbmQgdGhlIHdlYiBBQ0xzIEFXUyBhY3R1YWxseSBhY2NlcHRzLlxuICpcbiAqIFRoZSBjb25zdHJ1Y3QgZW5jb2RlcyB0aGUgdGhyZWUgQVdTIHJ1bGVzIHRoZSAyMDI2LTEyLTE3IE0yIGxhYiBkZXBsb3kgZm91bmRcbiAqIHRoZSBhcHBsaWNhdGlvbnMgcmUtZGVyaXZpbmcuIEVhY2ggaXMgYSBjb250cm9sIHRoZSBjb25zdHJ1Y3Qgc2hpcHMsIHNvIGFcbiAqIGZvcmJpZGRlbiBzaGFwZSBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpcyBieSBuYW1lIGluc3RlYWQgb2YgYXQgZGVwbG95IHRpbWU6XG4gKlxuICogMS4gQVdTIFdBRnYyIGNhbm5vdCBhc3NvY2lhdGUgYSByZWdpb25hbCB3ZWIgQUNMIHdpdGggYW4gQVBJIEdhdGV3YXkgSFRUUCBBUElcbiAqICAgIHN0YWdlLiBUaGUgcmVnaW9uYWwgdGFyZ2V0cyBhcmUgQUxCLCBSRVNUIEFQSSAoYC9yZXN0YXBpcy/igKZgKSwgQXBwU3luYyxcbiAqICAgIENvZ25pdG8gdXNlciBwb29scywgQXBwIFJ1bm5lciwgVmVyaWZpZWQgQWNjZXNzIGFuZCBBbXBsaWZ5LiBBIGBSRVNUX0FQSWBcbiAqICAgIGdldHMgYSBSRUdJT05BTC1zY29wZSBBQ0wgYW5kIGl0cyBzdGFnZSBhc3NvY2lhdGlvbjsgYSBgSFRUUF9BUElgIGdldHNcbiAqICAgIG5laXRoZXIsIGFuZCBubyBjb2RlIHBhdGggaGVyZSBjYW4gcHJvZHVjZSBvbmUuXG4gKiAyLiBBIHB1YmxpYyBBUEkgd2l0aCBpdHMgZGVmYXVsdCBlbmRwb2ludCBkaXNhYmxlZCBhbnN3ZXJzIG9ubHkgaXRzIEFQSVxuICogICAgR2F0ZXdheSBjdXN0b20gZG9tYWluIG5hbWUsIHNvIHRoZSBDbG91ZEZyb250IG9yaWdpbiBpcyB0aGF0IGN1c3RvbSBkb21haW5cbiAqICAgIOKAlCBuZXZlciBhIHJhdyBgZXhlY3V0ZS1hcGlgIGhvc3QsIHdoaWNoIGFuc3dlcnMgNDA0IG9uIGV2ZXJ5IHJvdXRlLlxuICogMy4gQSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbiB0YWtlcyBhIENMT1VERlJPTlQtc2NvcGUgQUNMOyBhIFJFU1QgQVBJIHN0YWdlXG4gKiAgICB0YWtlcyBhIFJFR0lPTkFMLXNjb3BlIG9uZS4gQSByZWdpb25hbCBBUk4gaXMgcmVmdXNlZCBvbiB0aGUgZGlzdHJpYnV0aW9uLlxuICpcbiAqIElucHV0czogdGhlIEFQSSAoSFRUUCBvciBSRVNUKSBhbmQgaXRzIHN0YWdlLCB0aGUgcHVibGljIGRvbWFpbihzKSBiZWhpbmRcbiAqIENsb3VkRnJvbnQsIHRoZSBvcmlnaW4gZG9tYWluIGFuZCBpdHMgaG9zdGVkIHpvbmUsIHRoZSBjZXJ0aWZpY2F0ZSAob3IgdGhlXG4gKiBpbnB1dHMgdG8gbWFrZSBvbmUpLCBhbmQgdGhlIHJ1bGUgYWRkaXRpb25zLlxuICpcbiAqIE91dHB1dHM6IHRoZSBkaXN0cmlidXRpb24sIHRoZSBBUEkgY3VzdG9tIGRvbWFpbiwgYW5kIHRoZSB3ZWIgQUNMKHMpLlxuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqXG4gICAqIFRoZSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbiB2aWV3ZXJzIHJlYWNoLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGRpc3RyaWJ1dGlvbjogY2xvdWRmcm9udC5EaXN0cmlidXRpb247XG4gIC8qKlxuICAgKiBUaGUgQVBJIGN1c3RvbSBkb21haW4sIGEgY29uc3RydWN0IG9mIHRoZSBBUEkncyBvd24ga2luZDogYW5cbiAgICogYEFwcFRoZW9yeUFwaURvbWFpbmAgZm9yIGFuIEhUVFAgQVBJLCBvciB0aGUgUkVTVCBBUEkncyBgSVB1YmxpY0FwaURvbWFpbmAuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgaHR0cEFwaURvbWFpbj86IGFwaWd3djIuRG9tYWluTmFtZTtcbiAgLyoqXG4gICAqIFRoZSBSRVNUIEFQSSdzIGN1c3RvbSBkb21haW4gKGFuZCBiYXNlLXBhdGggbWFwcGluZyB0YXJnZXQpLCBmb3IgYVxuICAgKiBgUkVTVF9BUElgLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHJlc3RBcGlEb21haW4/OiBhcGlndy5Eb21haW5OYW1lO1xuICAvKipcbiAgICogVGhlIENsb3VkRnJvbnQgb3JpZ2luIGhvc3Q6IHRoZSBBUEkgY3VzdG9tIGRvbWFpbiBuYW1lLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IG9yaWdpbkRvbWFpbk5hbWU6IHN0cmluZztcbiAgLyoqXG4gICAqIFRoZSBDTE9VREZST05ULXNjb3BlIHdlYiBBQ0wgYXR0YWNoZWQgdG8gdGhlIGRpc3RyaWJ1dGlvbi4gQWJzZW50IHdoZW4gdGhlXG4gICAqIGNvbnN1bWVyIHN1cHBsaWVkIGBlZGdlV2ViQWNsQXJuYC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBlZGdlV2ViQWNsPzogd2FmdjIuQ2ZuV2ViQUNMO1xuICAvKipcbiAgICogVGhlIEFSTiBvZiB0aGUgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIHRoZSBkaXN0cmlidXRpb24gY2Fycmllcy5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBlZGdlV2ViQWNsQXJuOiBzdHJpbmc7XG4gIC8qKlxuICAgKiBUaGUgUkVHSU9OQUwtc2NvcGUgd2ViIEFDTCBmb3IgYSBgUkVTVF9BUElgIHN0YWdlLiBBYnNlbnQgZm9yIGEgYEhUVFBfQVBJYCxcbiAgICogd2hpY2ggaGFzIG5vIHN1Y2ggYXNzb2NpYXRpb24uXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgcmVnaW9uYWxXZWJBY2w/OiB3YWZ2Mi5DZm5XZWJBQ0w7XG4gIC8qKlxuICAgKiBUaGUgUkVTVCBBUEkgc3RhZ2UncyB3ZWIgQUNMIGFzc29jaWF0aW9uLiBBYnNlbnQgZm9yIGEgYEhUVFBfQVBJYC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSByZWdpb25hbFdhZkFzc29jaWF0aW9uPzogd2FmdjIuQ2ZuV2ViQUNMQXNzb2NpYXRpb247XG5cbiAgLyoqXG4gICAqIFRoZSBNMiBydWxlIGJhc2VsaW5lIGV2ZXJ5IHByb3RlY3RlZCBwdWJsaWMgQVBJIHNoaXBzLCBpbiBldmFsdWF0aW9uIG9yZGVyLFxuICAgKiB3aXRoIHRoZSByZWNvcmQgZWFjaCBydWxlIGNvbWVzIGZyb20uXG4gICAqXG4gICAqIFJlYWQtb25seTogaXQgaXMgdGhlIHNwZWNpZmljYXRpb24gYSBjb25zdW1lciBpbmhlcml0cywgbm90IGEga25vYi4gQVxuICAgKiBjb25zdW1lciB0aGF0IG5lZWRzIGRpZmZlcmVudCBydWxlcyBncm93cyB0aGUgYmFzZWxpbmUgdGhyb3VnaCB0aGUgY29udHJhY3Q7XG4gICAqIGFkZGl0aW9ucyBhcHBlbmQgYWZ0ZXIgaXQgdGhyb3VnaCBgcHJvcHMucnVsZUFkZGl0aW9uc2AuXG4gICAqL1xuICBwdWJsaWMgc3RhdGljIGJhc2VsaW5lUnVsZXMoKTogQXBwVGhlb3J5UHJvdGVjdGVkQXBpQmFzZWxpbmVSdWxlW10ge1xuICAgIC8vIEZyZXNoIGNvcGllcywgbmV2ZXIgdGhlIGZyb3plbiB0YWJsZTogdGhlIGpzaWkga2VybmVsIHRhZ3MgdGhlIHZhbHVlcyBpdFxuICAgIC8vIG1hcnNoYWxzLCBhbmQgYSBjb25zdW1lciBpbiBHbyBvciBQeXRob24gbXVzdCBub3QgYmUgYWJsZSB0byBlZGl0IHRoZVxuICAgIC8vIHNwZWNpZmljYXRpb24gaXQgaW5oZXJpdHMuXG4gICAgcmV0dXJuIEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9SVUxFX0JBU0VMSU5FLm1hcCgocnVsZSkgPT4gKHtcbiAgICAgIG5hbWU6IHJ1bGUubmFtZSxcbiAgICAgIHByaW9yaXR5OiBydWxlLnByaW9yaXR5LFxuICAgICAgbWFuYWdlZFJ1bGVHcm91cE5hbWU6IHJ1bGUubWFuYWdlZFJ1bGVHcm91cE5hbWUsXG4gICAgICByYXRlTGltaXRQZXJJcDogcnVsZS5yYXRlTGltaXRQZXJJcCxcbiAgICAgIGNvdW50ZWRSdWxlczogcnVsZS5jb3VudGVkUnVsZXMgPyBbLi4ucnVsZS5jb3VudGVkUnVsZXNdIDogdW5kZWZpbmVkLFxuICAgICAgc291cmNlUmVjb3JkOiBydWxlLnNvdXJjZVJlY29yZCxcbiAgICB9KSk7XG4gIH1cblxuICAvKipcbiAgICogVGhlIGxlZ2l0aW1hdGUtam91cm5leSBidWRnZXQgdGhlIHNoaXBwZWQgYmFzZWxpbmUgaXMgc2l6ZWQgdG86IHRoZSBwZXItSVBcbiAgICogY2FwLCBpdHMgd2luZG93LCBhbmQgdGhlIHN0YWdlIHRocm90dGxpbmcgZmlndXJlcyB0aGUgTTIgcmVjb3JkIHBhaXJzIHdpdGhcbiAgICogaXQuXG4gICAqL1xuICBwdWJsaWMgc3RhdGljIGpvdXJuZXlCdWRnZXQoKTogQXBwVGhlb3J5UHJvdGVjdGVkQXBpTGVnaXRpbWF0ZUpvdXJuZXlCdWRnZXQge1xuICAgIGNvbnN0IGJ1ZGdldCA9IEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9KT1VSTkVZX0JVREdFVDtcbiAgICByZXR1cm4ge1xuICAgICAgd2luZG93U2Vjb25kczogYnVkZ2V0LndpbmRvd1NlY29uZHMsXG4gICAgICByZXF1ZXN0c1BlcldpbmRvd1BlcklwOiBidWRnZXQucmVxdWVzdHNQZXJXaW5kb3dQZXJJcCxcbiAgICAgIHN0YWdlVGhyb3R0bGluZ1JhdGVQZXJTZWNvbmQ6IGJ1ZGdldC5zdGFnZVRocm90dGxpbmdSYXRlUGVyU2Vjb25kLFxuICAgICAgc3RhZ2VUaHJvdHRsaW5nQnVyc3Q6IGJ1ZGdldC5zdGFnZVRocm90dGxpbmdCdXJzdCxcbiAgICAgIHNvdXJjZVJlY29yZDogYnVkZ2V0LnNvdXJjZVJlY29yZCxcbiAgICB9O1xuICB9XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaVByb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIGNvbnN0IGtpbmQgPSBwcm9wcy5hcGlLaW5kO1xuICAgIGlmIChraW5kICE9PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kLkhUVFBfQVBJICYmIGtpbmQgIT09IEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQuUkVTVF9BUEkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5hcGlLaW5kIHRvIGJlIEhUVFBfQVBJIG9yIFJFU1RfQVBJIChnb3QgJHtTdHJpbmcoa2luZCl9KTogdGhlIHR3byBBUEkga2luZHMgdGFrZSBkaWZmZXJlbnQgQVdTIHNoYXBlc2AsXG4gICAgICApO1xuICAgIH1cblxuICAgIGNvbnN0IG9yaWdpbkRvbWFpbk5hbWUgPSByZXF1aXJlQ29uc3VtZXJEb21haW4ocHJvcHMub3JpZ2luRG9tYWluTmFtZSwgXCJwcm9wcy5vcmlnaW5Eb21haW5OYW1lXCIsIFwidGhlIENsb3VkRnJvbnQgb3JpZ2luXCIpO1xuICAgIGNvbnN0IHB1YmxpY0RvbWFpbk5hbWVzID0gcmVxdWlyZVB1YmxpY0RvbWFpbk5hbWVzKHByb3BzLnB1YmxpY0RvbWFpbk5hbWVzLCBvcmlnaW5Eb21haW5OYW1lKTtcbiAgICBjb25zdCBvcmlnaW5Ib3N0ZWRab25lID0gcHJvcHMub3JpZ2luSG9zdGVkWm9uZTtcbiAgICBpZiAoIW9yaWdpbkhvc3RlZFpvbmUpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgXCJBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMub3JpZ2luSG9zdGVkWm9uZTogdGhlIG9yaWdpbiBkb21haW4ncyByZWNvcmQgb250byBBUEkgR2F0ZXdheSBjYW5ub3QgYmUgYXV0aG9yZWQgd2l0aG91dCB0aGUgem9uZSBpdCBsaXZlcyBpblwiLFxuICAgICAgKTtcbiAgICB9XG4gICAgY29uc3QgcHVibGljSG9zdGVkWm9uZSA9IHByb3BzLnB1YmxpY0hvc3RlZFpvbmUgPz8gb3JpZ2luSG9zdGVkWm9uZTtcblxuICAgIC8vIFJ1bGUgMSwgYXMgYSBjb250cm9sOiBhbiBBUEkgR2F0ZXdheSB2MiBIVFRQIEFQSSBzdGFnZSBoYXMgbm8gcmVnaW9uYWxcbiAgICAvLyBXQUZ2MiBhc3NvY2lhdGlvbiB0YXJnZXQsIGFuZCBhIFJFU1QgQVBJIHN0YWdlJ3MgYXNzb2NpYXRpb24gaXMgdGhlIHNoYXBlLlxuICAgIGlmIChraW5kID09PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kLkhUVFBfQVBJICYmIHByb3BzLnJlZ2lvbmFsV2FmKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5yZWdpb25hbFdhZiBvbiBhcGlLaW5kIEhUVFBfQVBJICgke29yaWdpbkRvbWFpbk5hbWV9KTogQVdTIFdBRnYyIGhhcyBubyByZWdpb25hbCBhc3NvY2lhdGlvbiB0YXJnZXQgZm9yIGFuIEFQSSBHYXRld2F5IHYyIEhUVFAgQVBJIHN0YWdlIOKAlCBpdHMgcmVnaW9uYWwgdGFyZ2V0cyBhcmUgQUxCLCBSRVNUIEFQSSAoL3Jlc3RhcGlzL+KApiksIEFwcFN5bmMsIENvZ25pdG8gdXNlciBwb29scywgQXBwIFJ1bm5lciwgVmVyaWZpZWQgQWNjZXNzIGFuZCBBbXBsaWZ5LiBEZWNsYXJlIHRoZSBBUEkgYXMgUkVTVF9BUEkgdG8gZ2V0IHRoZSBSRUdJT05BTC1zY29wZSBBQ0wgYW5kIGl0cyBzdGFnZSBhc3NvY2lhdGlvbiwgb3IgbGVhdmUgcmVnaW9uYWxXYWYgdW5zZXQgZm9yIHRoZSBDTE9VREZST05ULXNjb3BlIEFDTCBvbiB0aGUgZGlzdHJpYnV0aW9uIChydWxlIDEpYCxcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChraW5kID09PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kLlJFU1RfQVBJICYmIHByb3BzLnJlZ2lvbmFsV2FmID09PSBmYWxzZSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMucmVnaW9uYWxXYWYgPSBmYWxzZSBvbiBhcGlLaW5kIFJFU1RfQVBJICgke29yaWdpbkRvbWFpbk5hbWV9KTogdGhlIFJFR0lPTkFMLXNjb3BlIEFDTCBhbmQgaXRzIHN0YWdlIGFzc29jaWF0aW9uIGFyZSBwYXJ0IG9mIHRoZSBwcm90ZWN0ZWQgUkVTVCBzaGFwZSwgc28gdGhlcmUgaXMgbm8gd2F5IHRvIG9taXQgdGhlbS4gQWRkIHJ1bGVzIHRocm91Z2ggcHJvcHMucnVsZUFkZGl0aW9uczsgZ3JvdyB0aGUgYmFzZWxpbmUgaW5zdGVhZCBvZiBkcm9wcGluZyBpdGAsXG4gICAgICApO1xuICAgIH1cblxuICAgIC8vIFJ1bGUgMywgYXMgYSBjb250cm9sOiBhIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9uIHRha2VzIGEgQ0xPVURGUk9OVC1zY29wZSBBQ0wuXG4gICAgaWYgKHByb3BzLmVkZ2VXZWJBY2xBcm4gIT09IHVuZGVmaW5lZCkge1xuICAgICAgcmVmdXNlUmVnaW9uYWxFZGdlV2ViQWNsQXJuKHByb3BzLmVkZ2VXZWJBY2xBcm4sIG9yaWdpbkRvbWFpbk5hbWUpO1xuICAgIH1cblxuICAgIC8vIFRoZSBjb25zdHJ1Y3QgaXMgdXMtZWFzdC0xIG9ubHksIGFuZCBzYXlzIHNvIGJlZm9yZSBpdCBhdXRob3JzIGFueXRoaW5nOlxuICAgIC8vIHRoZSByZWZ1c2FsIGlzIHRoZSBzYW1lIHdoZXRoZXIgb3Igbm90IHRoZSBjb25zdW1lciBzdXBwbGllZCBhIHZpZXdlclxuICAgIC8vIGNlcnRpZmljYXRlIG9yIGFuIGVkZ2UgQVJOLCB3aGljaCBpcyB3aGF0IG1ha2VzIHRoZSBtZXNzYWdlIHRydWUgaW4gZXZlcnlcbiAgICAvLyBjb25maWd1cmF0aW9uLlxuICAgIHJlcXVpcmVVc0Vhc3RPbmUodGhpcywgb3JpZ2luRG9tYWluTmFtZSk7XG5cbiAgICBjb25zdCBuYW1lUHJlZml4ID0gU3RyaW5nKHByb3BzLm5hbWVQcmVmaXggPz8gXCJhcHB0aGVvcnktcHJvdGVjdGVkLXB1YmxpYy1hcGlcIikudHJpbSgpIHx8IFwiYXBwdGhlb3J5LXByb3RlY3RlZC1wdWJsaWMtYXBpXCI7XG4gICAgY29uc3QgbWV0cmljUHJlZml4ID0gc2FuaXRpemVXYWZNZXRyaWNOYW1lKG5hbWVQcmVmaXgpO1xuXG4gICAgY29uc3Qgb3JpZ2luQ2VydGlmaWNhdGUgPSBwcm9wcy5vcmlnaW5DZXJ0aWZpY2F0ZVxuICAgICAgPz8gbmV3IEFwcFRoZW9yeUNlcnRpZmljYXRlKHRoaXMsIFwiT3JpZ2luQ2VydGlmaWNhdGVcIiwge1xuICAgICAgICBkb21haW5OYW1lOiBvcmlnaW5Eb21haW5OYW1lLFxuICAgICAgICBob3N0ZWRab25lOiBvcmlnaW5Ib3N0ZWRab25lLFxuICAgICAgfSkuY2VydGlmaWNhdGU7XG4gICAgY29uc3Qgdmlld2VyQ2VydGlmaWNhdGUgPSBwcm9wcy52aWV3ZXJDZXJ0aWZpY2F0ZVxuICAgICAgPz8gY3JlYXRlVmlld2VyQ2VydGlmaWNhdGUodGhpcywgcHVibGljRG9tYWluTmFtZXMsIHB1YmxpY0hvc3RlZFpvbmUpO1xuXG4gICAgaWYgKGtpbmQgPT09IEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQuSFRUUF9BUEkpIHtcbiAgICAgIHRoaXMub3JpZ2luRG9tYWluTmFtZSA9IG9yaWdpbkRvbWFpbk5hbWU7XG4gICAgICBjb25zdCBodHRwQXBpID0gcHJvcHMuaHR0cEFwaTtcbiAgICAgIGlmICghaHR0cEFwaSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5odHRwQXBpIGZvciBhcGlLaW5kIEhUVFBfQVBJICgke29yaWdpbkRvbWFpbk5hbWV9KWAsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBpZiAocHJvcHMucmVzdEFwaSB8fCBwcm9wcy5yZXN0U3RhZ2UpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5yZXN0QXBpL3Byb3BzLnJlc3RTdGFnZSBvbiBhcGlLaW5kIEhUVFBfQVBJICgke29yaWdpbkRvbWFpbk5hbWV9KTogb25lIHByb3RlY3RlZCBwdWJsaWMgQVBJIHBlciBjb25zdHJ1Y3RgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgY29uc3QgY2ZuQXBpID0gcmVxdWlyZURlZmF1bHRDaGlsZChodHRwQXBpLCBcIkFXUzo6QXBpR2F0ZXdheVYyOjpBcGlcIiwgXCJwcm9wcy5odHRwQXBpXCIpO1xuICAgICAgZXN0YWJsaXNoRGVmYXVsdEVuZHBvaW50UG9zdHVyZSh0aGlzLCBjZm5BcGksIG9yaWdpbkRvbWFpbk5hbWUpO1xuICAgICAgY29uc3Qgc3RhZ2UgPSBwcm9wcy5odHRwU3RhZ2UgPz8gaHR0cEFwaS5kZWZhdWx0U3RhZ2U7XG4gICAgICBpZiAoIXN0YWdlKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLmh0dHBTdGFnZSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IHRoZSBIVFRQIEFQSSBkZWNsYXJlcyBubyBkZWZhdWx0IHN0YWdlIGZvciB0aGUgY3VzdG9tLWRvbWFpbiBtYXBwaW5nYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IGRvbWFpbiA9IG5ldyBBcHBUaGVvcnlBcGlEb21haW4odGhpcywgXCJBcGlEb21haW5cIiwge1xuICAgICAgICBkb21haW5OYW1lOiBvcmlnaW5Eb21haW5OYW1lLFxuICAgICAgICBjZXJ0aWZpY2F0ZTogb3JpZ2luQ2VydGlmaWNhdGUsXG4gICAgICAgIGh0dHBBcGksXG4gICAgICAgIHN0YWdlLFxuICAgICAgICBob3N0ZWRab25lOiBvcmlnaW5Ib3N0ZWRab25lLFxuICAgICAgICBzZWN1cml0eVBvbGljeTogUkVDT01NRU5ERURfSFRUUF9BUElfU0VDVVJJVFlfUE9MSUNZLFxuICAgICAgfSk7XG4gICAgICB0aGlzLmh0dHBBcGlEb21haW4gPSBkb21haW4uZG9tYWluTmFtZTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5vcmlnaW5Eb21haW5OYW1lID0gb3JpZ2luRG9tYWluTmFtZTtcbiAgICAgIGNvbnN0IHJlc3RBcGkgPSBwcm9wcy5yZXN0QXBpO1xuICAgICAgaWYgKCFyZXN0QXBpKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLnJlc3RBcGkgZm9yIGFwaUtpbmQgUkVTVF9BUEkgKCR7b3JpZ2luRG9tYWluTmFtZX0pYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGlmIChwcm9wcy5odHRwQXBpIHx8IHByb3BzLmh0dHBTdGFnZSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLmh0dHBBcGkvcHJvcHMuaHR0cFN0YWdlIG9uIGFwaUtpbmQgUkVTVF9BUEkgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBvbmUgcHJvdGVjdGVkIHB1YmxpYyBBUEkgcGVyIGNvbnN0cnVjdGAsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBjb25zdCBjZm5BcGkgPSByZXF1aXJlRGVmYXVsdENoaWxkKHJlc3RBcGksIFwiQVdTOjpBcGlHYXRld2F5OjpSZXN0QXBpXCIsIFwicHJvcHMucmVzdEFwaVwiKTtcbiAgICAgIGVzdGFibGlzaERlZmF1bHRFbmRwb2ludFBvc3R1cmUodGhpcywgY2ZuQXBpLCBvcmlnaW5Eb21haW5OYW1lKTtcbiAgICAgIGNvbnN0IHN0YWdlID0gcHJvcHMucmVzdFN0YWdlID8/IHJlc3RBcGkuZGVwbG95bWVudFN0YWdlO1xuICAgICAgaWYgKCFzdGFnZSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5yZXN0U3RhZ2UgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiB0aGUgUkVTVCBBUEkgZGVjbGFyZXMgbm8gZGVwbG95bWVudCBzdGFnZSBmb3IgdGhlIGJhc2UtcGF0aCBtYXBwaW5nYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IGRvbWFpbiA9IG5ldyBhcGlndy5Eb21haW5OYW1lKHRoaXMsIFwiUmVzdEFwaURvbWFpblwiLCB7XG4gICAgICAgIGRvbWFpbk5hbWU6IG9yaWdpbkRvbWFpbk5hbWUsXG4gICAgICAgIGNlcnRpZmljYXRlOiBvcmlnaW5DZXJ0aWZpY2F0ZSxcbiAgICAgICAgZW5kcG9pbnRUeXBlOiBhcGlndy5FbmRwb2ludFR5cGUuUkVHSU9OQUwsXG4gICAgICAgIHNlY3VyaXR5UG9saWN5OiBhcGlndy5TZWN1cml0eVBvbGljeS5UTFNfMV8yLFxuICAgICAgfSk7XG4gICAgICBuZXcgYXBpZ3cuQmFzZVBhdGhNYXBwaW5nKHRoaXMsIFwiUmVzdEJhc2VQYXRoTWFwcGluZ1wiLCB7XG4gICAgICAgIGRvbWFpbk5hbWU6IGRvbWFpbixcbiAgICAgICAgcmVzdEFwaSxcbiAgICAgICAgc3RhZ2UsXG4gICAgICB9KTtcbiAgICAgIG5ldyByb3V0ZTUzLkFSZWNvcmQodGhpcywgXCJPcmlnaW5SZWNvcmRcIiwge1xuICAgICAgICB6b25lOiBvcmlnaW5Ib3N0ZWRab25lLFxuICAgICAgICByZWNvcmROYW1lOiByZWxhdGl2ZVJlY29yZE5hbWUob3JpZ2luRG9tYWluTmFtZSwgb3JpZ2luSG9zdGVkWm9uZSksXG4gICAgICAgIHRhcmdldDogcm91dGU1My5SZWNvcmRUYXJnZXQuZnJvbUFsaWFzKG5ldyByb3V0ZTUzdGFyZ2V0cy5BcGlHYXRld2F5RG9tYWluKGRvbWFpbikpLFxuICAgICAgfSk7XG4gICAgICB0aGlzLnJlc3RBcGlEb21haW4gPSBkb21haW47XG4gICAgfVxuXG4gICAgLy8gUnVsZSAyLCBhcyBhIGNvbnRyb2w6IHRoZSBDbG91ZEZyb250IG9yaWdpbiBpcyB0aGUgQVBJIGN1c3RvbSBkb21haW4uXG4gICAgLy8gVGhlIG9yaWdpbiBob3N0IGlzIGV4YWN0bHkgdGhlIG5hbWUgdGhlIGN1c3RvbSBkb21haW4gYWJvdmUgd2FzIGNyZWF0ZWRcbiAgICAvLyBmb3IsIGFuZCBgcmVxdWlyZUNvbnN1bWVyRG9tYWluYCBoYXMgYWxyZWFkeSByZWZ1c2VkIGEgcmF3IGV4ZWN1dGUtYXBpXG4gICAgLy8gaG9zdCDigJQgc28gbm8gcGF0aCB0aHJvdWdoIHRoaXMgY29uc3RydWN0IGNhbiBwb2ludCBDbG91ZEZyb250IGF0IG9uZS5cbiAgICBjb25zdCBvcmlnaW4gPSBuZXcgb3JpZ2lucy5IdHRwT3JpZ2luKHRoaXMub3JpZ2luRG9tYWluTmFtZSwge1xuICAgICAgcHJvdG9jb2xQb2xpY3k6IGNsb3VkZnJvbnQuT3JpZ2luUHJvdG9jb2xQb2xpY3kuSFRUUFNfT05MWSxcbiAgICB9KTtcblxuICAgIC8vIFJ1bGUgMzogdGhlIEFDTCB0aGUgZGlzdHJpYnV0aW9uIGNhcnJpZXMgaXMgQ0xPVURGUk9OVC1zY29wZS5cbiAgICBjb25zdCBlZGdlV2ViQWNsID0gcHJvcHMuZWRnZVdlYkFjbEFyblxuICAgICAgPyB1bmRlZmluZWRcbiAgICAgIDogbmV3IHdhZnYyLkNmbldlYkFDTCh0aGlzLCBcIkVkZ2VXZWJBY2xcIiwge1xuICAgICAgICAgIG5hbWU6IGAke25hbWVQcmVmaXh9LWVkZ2VgLFxuICAgICAgICAgIHNjb3BlOiBcIkNMT1VERlJPTlRcIixcbiAgICAgICAgICBkZWZhdWx0QWN0aW9uOiB7IGFsbG93OiB7fSB9LFxuICAgICAgICAgIHJ1bGVzOiBwcm90ZWN0ZWRBcGlXZWJBY2xSdWxlcyhwcm9wcy5ydWxlQWRkaXRpb25zLCBgJHttZXRyaWNQcmVmaXh9ZWRnZWApLFxuICAgICAgICAgIHZpc2liaWxpdHlDb25maWc6IHZpc2liaWxpdHkobWV0cmljUHJlZml4KSxcbiAgICAgICAgfSk7XG4gICAgdGhpcy5lZGdlV2ViQWNsID0gZWRnZVdlYkFjbDtcbiAgICB0aGlzLmVkZ2VXZWJBY2xBcm4gPSBwcm9wcy5lZGdlV2ViQWNsQXJuID8/IChlZGdlV2ViQWNsIGFzIHdhZnYyLkNmbldlYkFDTCkuYXR0ckFybjtcbiAgICBpZiAoZWRnZVdlYkFjbCkge1xuICAgICAgLy8gQW4gQUNMIHRoYXQgcmVmdXNlcyBhIHJlcXVlc3Qgd2l0aG91dCBhIGRlY2lzaW9uIGxvZyBpcyBlbmZvcmNpbmcgYW5kXG4gICAgICAvLyB1bnJlYWRhYmxlLiBUaGUgbG9nIGlzIGF1dGhvcmVkIHdpdGggdGhlIEFDTC5cbiAgICAgIGF0dGFjaFByb3RlY3RlZEFwaURlY2lzaW9uTG9nKHRoaXMsIFwiRWRnZVdlYkFjbFwiLCB7XG4gICAgICAgIHdlYkFjbDogZWRnZVdlYkFjbCxcbiAgICAgICAgbG9nR3JvdXBOYW1lU3VmZml4OiBgJHtuYW1lUHJlZml4fS1lZGdlYCxcbiAgICAgICAgcG9saWN5TmFtZVN1ZmZpeDogYCR7bmFtZVByZWZpeH0tZWRnZWAsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICBjb25zdCBkaXN0cmlidXRpb24gPSBuZXcgY2xvdWRmcm9udC5EaXN0cmlidXRpb24odGhpcywgXCJEaXN0cmlidXRpb25cIiwge1xuICAgICAgY29tbWVudDogcHJvcHMuY29tbWVudCA/PyBgQXBwVGhlb3J5IHByb3RlY3RlZCBwdWJsaWMgQVBJICR7cHVibGljRG9tYWluTmFtZXNbMF19YCxcbiAgICAgIGRlZmF1bHRCZWhhdmlvcjoge1xuICAgICAgICBvcmlnaW4sXG4gICAgICAgIHZpZXdlclByb3RvY29sUG9saWN5OiBjbG91ZGZyb250LlZpZXdlclByb3RvY29sUG9saWN5LlJFRElSRUNUX1RPX0hUVFBTLFxuICAgICAgICBjYWNoZVBvbGljeTogY2xvdWRmcm9udC5DYWNoZVBvbGljeS5DQUNISU5HX0RJU0FCTEVELFxuICAgICAgICBvcmlnaW5SZXF1ZXN0UG9saWN5OiBjbG91ZGZyb250Lk9yaWdpblJlcXVlc3RQb2xpY3kuQUxMX1ZJRVdFUl9FWENFUFRfSE9TVF9IRUFERVIsXG4gICAgICAgIGFsbG93ZWRNZXRob2RzOiBjbG91ZGZyb250LkFsbG93ZWRNZXRob2RzLkFMTE9XX0FMTCxcbiAgICAgIH0sXG4gICAgICBkb21haW5OYW1lczogcHVibGljRG9tYWluTmFtZXMsXG4gICAgICBjZXJ0aWZpY2F0ZTogdmlld2VyQ2VydGlmaWNhdGUsXG4gICAgICBtaW5pbXVtUHJvdG9jb2xWZXJzaW9uOiBSRUNPTU1FTkRFRF9DTE9VRF9GUk9OVF9TRUNVUklUWV9QT0xJQ1ksXG4gICAgICB3ZWJBY2xJZDogdGhpcy5lZGdlV2ViQWNsQXJuLFxuICAgIH0pO1xuICAgIHRoaXMuZGlzdHJpYnV0aW9uID0gZGlzdHJpYnV0aW9uO1xuXG4gICAgZm9yIChjb25zdCBbaW5kZXgsIG5hbWVdIG9mIHB1YmxpY0RvbWFpbk5hbWVzLmVudHJpZXMoKSkge1xuICAgICAgY29uc3QgcmVjb3JkTmFtZSA9IHJlbGF0aXZlUmVjb3JkTmFtZShuYW1lLCBwdWJsaWNIb3N0ZWRab25lKTtcbiAgICAgIGNvbnN0IHRhcmdldCA9IHJvdXRlNTMuUmVjb3JkVGFyZ2V0LmZyb21BbGlhcyhuZXcgcm91dGU1M3RhcmdldHMuQ2xvdWRGcm9udFRhcmdldChkaXN0cmlidXRpb24pKTtcbiAgICAgIG5ldyByb3V0ZTUzLkFSZWNvcmQodGhpcywgYFB1YmxpY0FsaWFzUmVjb3JkJHtpbmRleH1gLCB7IHpvbmU6IHB1YmxpY0hvc3RlZFpvbmUsIHJlY29yZE5hbWUsIHRhcmdldCB9KTtcbiAgICAgIG5ldyByb3V0ZTUzLkFhYWFSZWNvcmQodGhpcywgYFB1YmxpY0FsaWFzUmVjb3JkSXB2NiR7aW5kZXh9YCwgeyB6b25lOiBwdWJsaWNIb3N0ZWRab25lLCByZWNvcmROYW1lLCB0YXJnZXQgfSk7XG4gICAgfVxuXG4gICAgaWYgKGtpbmQgPT09IEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQuUkVTVF9BUEkpIHtcbiAgICAgIC8vIFJ1bGUgMzogdGhlIFJFU1Qgc3RhZ2UgdGFrZXMgYSBSRUdJT05BTC1zY29wZSBBQ0wgYW5kIGl0cyBhc3NvY2lhdGlvbixcbiAgICAgIC8vIGJ1aWx0IGZyb20gdGhlIHNhbWUgc2hpcHBlZCBiYXNlbGluZS5cbiAgICAgIGNvbnN0IHJlZ2lvbmFsV2ViQWNsID0gbmV3IHdhZnYyLkNmbldlYkFDTCh0aGlzLCBcIlJlZ2lvbmFsV2ViQWNsXCIsIHtcbiAgICAgICAgbmFtZTogYCR7bmFtZVByZWZpeH0tcmVnaW9uYWxgLFxuICAgICAgICBzY29wZTogXCJSRUdJT05BTFwiLFxuICAgICAgICBkZWZhdWx0QWN0aW9uOiB7IGFsbG93OiB7fSB9LFxuICAgICAgICBydWxlczogcHJvdGVjdGVkQXBpV2ViQWNsUnVsZXMocHJvcHMucnVsZUFkZGl0aW9ucywgYCR7bWV0cmljUHJlZml4fXJlZ2lvbmFsYCksXG4gICAgICAgIHZpc2liaWxpdHlDb25maWc6IHZpc2liaWxpdHkoYCR7bWV0cmljUHJlZml4fXJlZ2lvbmFsYCksXG4gICAgICB9KTtcbiAgICAgIHRoaXMucmVnaW9uYWxXZWJBY2wgPSByZWdpb25hbFdlYkFjbDtcbiAgICAgIGF0dGFjaFByb3RlY3RlZEFwaURlY2lzaW9uTG9nKHRoaXMsIFwiUmVnaW9uYWxXZWJBY2xcIiwge1xuICAgICAgICB3ZWJBY2w6IHJlZ2lvbmFsV2ViQWNsLFxuICAgICAgICBsb2dHcm91cE5hbWVTdWZmaXg6IGAke25hbWVQcmVmaXh9LXJlZ2lvbmFsYCxcbiAgICAgICAgcG9saWN5TmFtZVN1ZmZpeDogYCR7bmFtZVByZWZpeH0tcmVnaW9uYWxgLFxuICAgICAgfSk7XG4gICAgICB0aGlzLnJlZ2lvbmFsV2FmQXNzb2NpYXRpb24gPSBuZXcgd2FmdjIuQ2ZuV2ViQUNMQXNzb2NpYXRpb24odGhpcywgXCJSZWdpb25hbFdlYkFjbEFzc29jaWF0aW9uXCIsIHtcbiAgICAgICAgcmVzb3VyY2VBcm46IHJlc3RBcGlTdGFnZUFybihwcm9wcy5yZXN0QXBpIGFzIGFwaWd3LlJlc3RBcGksIChwcm9wcy5yZXN0U3RhZ2UgPz8gKHByb3BzLnJlc3RBcGkgYXMgYXBpZ3cuUmVzdEFwaSkuZGVwbG95bWVudFN0YWdlKSBhcyBhcGlndy5TdGFnZSksXG4gICAgICAgIHdlYkFjbEFybjogcmVnaW9uYWxXZWJBY2wuYXR0ckFybixcbiAgICAgIH0pO1xuICAgIH1cbiAgfVxufVxuXG4vKipcbiAqIFRoZSBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0IHRoZSBzaGlwcGVkIGJhc2VsaW5lIGlzIHNpemVkIHRvLCByZS1leHBvcnRlZFxuICogc28gYSBjb25zdW1lciBjYW4gcmVhZCB0aGUgY2FwIGl0IGluaGVyaXRzLlxuICovXG5leHBvcnQgY29uc3QgQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0JVREdFVCA9IEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9KT1VSTkVZX0JVREdFVDtcblxuZnVuY3Rpb24gdmlzaWJpbGl0eShtZXRyaWNOYW1lOiBzdHJpbmcpOiB3YWZ2Mi5DZm5XZWJBQ0wuVmlzaWJpbGl0eUNvbmZpZ1Byb3BlcnR5IHtcbiAgcmV0dXJuIHtcbiAgICBjbG91ZFdhdGNoTWV0cmljc0VuYWJsZWQ6IHRydWUsXG4gICAgbWV0cmljTmFtZTogc2FuaXRpemVXYWZNZXRyaWNOYW1lKG1ldHJpY05hbWUpLFxuICAgIHNhbXBsZWRSZXF1ZXN0c0VuYWJsZWQ6IHRydWUsXG4gIH07XG59XG5cbmZ1bmN0aW9uIHJlcXVpcmVDb25zdW1lckRvbWFpbihpbnB1dDogc3RyaW5nLCBwcm9wOiBzdHJpbmcsIHJvbGU6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNvbnN0IGRvbWFpbiA9IFN0cmluZyhpbnB1dCA/PyBcIlwiKS50cmltKCkucmVwbGFjZSgvXFwuJC8sIFwiXCIpO1xuICBpZiAoIWRvbWFpbikge1xuICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzICR7cHJvcH06ICR7cm9sZX0gaGFzIG5vIG5hbWVgKTtcbiAgfVxuICBpZiAoL1xcLmV4ZWN1dGUtYXBpXFwuL2kudGVzdChkb21haW4pKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzICR7cHJvcH0gPSAnJHtkb21haW59JzogYSByYXcgZXhlY3V0ZS1hcGkgaG9zdCBjYW5ub3QgYmUgJHtyb2xlfSBmb3IgYW4gQVBJIHdob3NlIGRlZmF1bHQgZW5kcG9pbnQgaXMgZGlzYWJsZWQg4oCUIHN1Y2ggYSBob3N0IGFuc3dlcnMgNDA0IG9uIGV2ZXJ5IHJvdXRlLCBhbmQgdGhlIG9yaWdpbiBpcyB0aGUgQVBJIEdhdGV3YXkgY3VzdG9tIGRvbWFpbiBpbnN0ZWFkIChydWxlIDIpYCxcbiAgICApO1xuICB9XG4gIGlmICgvKF58XFwuKWFtYXpvbmF3c1xcLmNvbSQvaS50ZXN0KGRvbWFpbikpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgJHtwcm9wfSA9ICcke2RvbWFpbn0nOiAke3JvbGV9IG11c3QgYmUgYSBkb21haW4gdGhlIGNvbnN1bWVyIGNvbnRyb2xzLCBub3QgYW4gQVdTLW93bmVkIGhvc3RuYW1lYCxcbiAgICApO1xuICB9XG4gIHJldHVybiBkb21haW47XG59XG5cbmZ1bmN0aW9uIHJlcXVpcmVQdWJsaWNEb21haW5OYW1lcyhpbnB1dDogc3RyaW5nW10sIG9yaWdpbkRvbWFpbk5hbWU6IHN0cmluZyk6IHN0cmluZ1tdIHtcbiAgY29uc3QgbmFtZXMgPSAoaW5wdXQgPz8gW10pLm1hcCgodmFsdWUpID0+IHJlcXVpcmVDb25zdW1lckRvbWFpbih2YWx1ZSwgXCJwcm9wcy5wdWJsaWNEb21haW5OYW1lc1wiLCBcImEgcHVibGljIHZpZXdlciBkb21haW5cIikpO1xuICBpZiAobmFtZXMubGVuZ3RoID09PSAwKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgXCJBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMucHVibGljRG9tYWluTmFtZXM6IGEgZGlzdHJpYnV0aW9uIHdpdGggbm8gYWxpYXMgYW5zd2VycyBvbmx5IGl0cyBjbG91ZGZyb250Lm5ldCBuYW1lLCB3aGljaCB0aGUgZWRnZSB3ZWIgQUNMIGRvZXMgbm90IGZyb250IHRoZSBBUEkgZm9yXCIsXG4gICAgKTtcbiAgfVxuICBjb25zdCBzZWVuID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIGZvciAoY29uc3QgbmFtZSBvZiBuYW1lcykge1xuICAgIGlmIChuYW1lID09PSBvcmlnaW5Eb21haW5OYW1lKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwdWJsaWNEb21haW5OYW1lcyA9ICcke25hbWV9JzogaXQgaXMgYWxzbyBwcm9wcy5vcmlnaW5Eb21haW5OYW1lLCBhbmQgdGhlIHB1YmxpYyBhbGlhcyBhbmQgdGhlIG9yaWdpbiB3b3VsZCBiZSB0aGUgc2FtZSBuYW1lYCxcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChzZWVuLmhhcyhuYW1lKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyB0aGUgZHVwbGljYXRlIHB1YmxpYyBkb21haW4gJyR7bmFtZX0nYCk7XG4gICAgfVxuICAgIHNlZW4uYWRkKG5hbWUpO1xuICB9XG4gIHJldHVybiBuYW1lcztcbn1cblxuLy8gVGhlIHNoYXBlIG9mIGEgV0FGdjIgd2ViIEFDTCBBUk4sIGdyb3VwIGJ5IGdyb3VwOiB0aGUgcGFydGl0aW9uLCB0aGUgc2VydmljZSxcbi8vIHRoZSByZWdpb24sIHRoZSBhY2NvdW50IGFuZCB0aGUgcmVzb3VyY2Ug4oCUIHdob3NlIGZpcnN0IHNlZ21lbnQgaXMgdGhlIEFDTCdzXG4vLyBzY29wZS4gQW5jaG9yZWQgYXQgYm90aCBlbmRzIGFuZCBtYXRjaGVkIGFzIGEgd2hvbGUsIHNvIGEgdmFsdWUgdGhhdCBtZXJlbHlcbi8vIGNvbnRhaW5zIGEgc2NvcGUgd29yZCBzb21ld2hlcmUgaW4gaXRzIG5hbWUsIHBhdGggb3IgYWNjb3VudCBjYW5ub3QgcGFzcyBmb3IgYW5cbi8vIEFSTiBvZiB0aGF0IHNjb3BlLlxuY29uc3QgV0FGVjJfV0VCX0FDTF9BUk4gPVxuICAvXmFybjooYXdzfGF3cy1jbnxhd3MtdXMtZ292KTp3YWZ2MjooW2EtejAtOS1dKyk6KFxcZHsxMn0pOihnbG9iYWx8cmVnaW9uYWwpXFwvd2ViYWNsXFwvKFtBLVphLXowLTlfLV0rKVxcLyhbMC05QS1aYS16LV0rKSQvO1xuXG5mdW5jdGlvbiByZWZ1c2VSZWdpb25hbEVkZ2VXZWJBY2xBcm4oYXJuOiBzdHJpbmcsIG9yaWdpbkRvbWFpbk5hbWU6IHN0cmluZyk6IHZvaWQge1xuICBjb25zdCB2YWx1ZSA9IFN0cmluZyhhcm4gPz8gXCJcIikudHJpbSgpO1xuICBpZiAoIXZhbHVlKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIGFuIGVtcHR5IHByb3BzLmVkZ2VXZWJBY2xBcm4gKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBvbWl0IHRoZSBwcm9wIHRvIGhhdmUgdGhlIGNvbnN0cnVjdCBjcmVhdGUgdGhlIENMT1VERlJPTlQtc2NvcGUgQUNMYCxcbiAgICApO1xuICB9XG4gIGNvbnN0IHBhcnNlZCA9IFdBRlYyX1dFQl9BQ0xfQVJOLmV4ZWModmFsdWUpO1xuICBpZiAocGFyc2VkID09PSBudWxsKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLmVkZ2VXZWJBY2xBcm4gPSAnJHt2YWx1ZX0nICgke29yaWdpbkRvbWFpbk5hbWV9KTogaXQgaXMgbm90IGEgV0FGdjIgd2ViIEFDTCBBUk4sIGFuZCBhIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9uJ3Mgd2ViIEFDTCBpcyBvbmUg4oCUIGFybjo8cGFydGl0aW9uPjp3YWZ2Mjp1cy1lYXN0LTE6PGFjY291bnQ+Omdsb2JhbC93ZWJhY2wvPG5hbWU+LzxpZD4gKHJ1bGUgMylgLFxuICAgICk7XG4gIH1cbiAgY29uc3QgcmVnaW9uID0gcGFyc2VkWzJdO1xuICBjb25zdCBzY29wZSA9IHBhcnNlZFs0XTtcbiAgaWYgKHNjb3BlICE9PSBcImdsb2JhbFwiKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLmVkZ2VXZWJBY2xBcm4gPSAnJHt2YWx1ZX0nICgke29yaWdpbkRvbWFpbk5hbWV9KTogaXQgaXMgYSBSRUdJT05BTC1zY29wZSB3ZWIgQUNMLCBhbmQgYSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbiB0YWtlcyBhIENMT1VERlJPTlQtc2NvcGUgb25lIChydWxlIDMpYCxcbiAgICApO1xuICB9XG4gIGlmIChyZWdpb24gIT09IFwidXMtZWFzdC0xXCIpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMuZWRnZVdlYkFjbEFybiA9ICcke3ZhbHVlfScgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBhIENMT1VERlJPTlQtc2NvcGUgd2ViIEFDTCBBUk4gbmFtZXMgdGhlIHVzLWVhc3QtMSByZWdpb24gdGhlIEFDTCBsaXZlcyBpbiwgYW5kIHRoaXMgQVJOIG5hbWVzICR7cmVnaW9ufSAocnVsZSAzKWAsXG4gICAgKTtcbiAgfVxufVxuXG4vLyBUaGUgcmVnaW9uIGlzIHNldHRsZWQgYmVmb3JlIHRoaXMgcnVuczogcmVxdWlyZVVzRWFzdE9uZSByZWZ1c2VzIGFueSBzdGFjayB0aGF0XG4vLyBzeW50aGVzaXplcyBmb3IgYSByZWdpb24gb3RoZXIgdGhhbiB1cy1lYXN0LTEsIHNvIGEgY2VydGlmaWNhdGUgYXV0aG9yZWQgaGVyZVxuLy8gaXMgYWx3YXlzIG9uZSB0aGUgZGlzdHJpYnV0aW9uIGNhbiBwcmVzZW50LlxuZnVuY3Rpb24gY3JlYXRlVmlld2VyQ2VydGlmaWNhdGUoXG4gIHNjb3BlOiBDb25zdHJ1Y3QsXG4gIHB1YmxpY0RvbWFpbk5hbWVzOiBzdHJpbmdbXSxcbiAgem9uZTogcm91dGU1My5JSG9zdGVkWm9uZSxcbik6IGFjbS5JQ2VydGlmaWNhdGUge1xuICByZXR1cm4gbmV3IEFwcFRoZW9yeUNlcnRpZmljYXRlKHNjb3BlLCBcIlZpZXdlckNlcnRpZmljYXRlXCIsIHtcbiAgICBkb21haW5OYW1lOiBwdWJsaWNEb21haW5OYW1lc1swXSxcbiAgICBzdWJqZWN0QWx0ZXJuYXRpdmVOYW1lczogcHVibGljRG9tYWluTmFtZXMubGVuZ3RoID4gMSA/IHB1YmxpY0RvbWFpbk5hbWVzLnNsaWNlKDEpIDogdW5kZWZpbmVkLFxuICAgIGhvc3RlZFpvbmU6IHpvbmUsXG4gIH0pLmNlcnRpZmljYXRlO1xufVxuXG4vLyBBIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9uJ3MgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIGFuZCBpdHMgdmlld2VyIGNlcnRpZmljYXRlXG4vLyBib3RoIGxpdmUgaW4gdXMtZWFzdC0xLCBhbmQgdGhpcyBjb25zdHJ1Y3QgYXV0aG9ycyB0aGUgZGlzdHJpYnV0aW9uLCBzbyB0aGVcbi8vIHdob2xlIGNvbnN0cnVjdCBpcyB1cy1lYXN0LTEgb25seS4gVGhlIHJlZnVzYWwgaXMgc3RhdGVkIG9uY2UsIHdpdGggdGhlIHJlYXNvblxuLy8gYW5kIHRoZSByZWdpb24sIGFuZCBpdCBob2xkcyB3aGF0ZXZlciB0aGUgY29uc3VtZXIgc3VwcGxpZWQ6IGFuIGVhcmxpZXIgbWVzc2FnZVxuLy8gY2xhaW1lZCB0aGUgY29uc3RydWN0IFwicmVxdWlyZXMgcHJvcHMudmlld2VyQ2VydGlmaWNhdGVcIiBmb3IgYSBzdGFjayB0aGVcbi8vIGNvbnN0cnVjdCByZWZ1c2VzIGFueXdheSwgYW5kIGFub3RoZXIgbmFtZWQgdGhlIGVkZ2UgQUNMIGFzIHRoZSB0aGluZyB0aGF0IGhhZFxuLy8gdG8gYmUgYXV0aG9yZWQgaW4gdXMtZWFzdC0xIHdoZW4gdGhlIGNvbnN1bWVyIGhhZCBzdXBwbGllZCBhbiBBUk4gaW5zdGVhZC5cbmZ1bmN0aW9uIHJlcXVpcmVVc0Vhc3RPbmUoc2NvcGU6IENvbnN0cnVjdCwgb3JpZ2luRG9tYWluTmFtZTogc3RyaW5nKTogdm9pZCB7XG4gIGNvbnN0IHJlZ2lvbiA9IFN0YWNrLm9mKHNjb3BlKS5yZWdpb247XG4gIGlmIChUb2tlbi5pc1VucmVzb2x2ZWQocmVnaW9uKSkgcmV0dXJuO1xuICBpZiAoU3RyaW5nKHJlZ2lvbikgIT09IFwidXMtZWFzdC0xXCIpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgYSBzdGFjayB0aGF0IHN5bnRoZXNpemVzIGZvciAke1N0cmluZyhyZWdpb24pfSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IHRoZSBjb25zdHJ1Y3QgaXMgdXMtZWFzdC0xIG9ubHksIGJlY2F1c2UgYSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbidzIENMT1VERlJPTlQtc2NvcGUgd2ViIEFDTCBhbmQgaXRzIHZpZXdlciBjZXJ0aWZpY2F0ZSBib3RoIGxpdmUgaW4gdXMtZWFzdC0xLiBTdXBwbHlpbmcgcHJvcHMudmlld2VyQ2VydGlmaWNhdGUgb3IgcHJvcHMuZWRnZVdlYkFjbEFybiBkb2VzIG5vdCBjaGFuZ2UgdGhhdCDigJQgZGVwbG95IHRoZSBzdGFjayBpbiB1cy1lYXN0LTFgLFxuICAgICk7XG4gIH1cbn1cblxuZnVuY3Rpb24gcmVxdWlyZURlZmF1bHRDaGlsZChhcGk6IHVua25vd24sIHJlc291cmNlVHlwZTogc3RyaW5nLCBwcm9wOiBzdHJpbmcpOiBDZm5SZXNvdXJjZSB7XG4gIGNvbnN0IGNoaWxkID0gKGFwaSBhcyB7IG5vZGU/OiB7IGRlZmF1bHRDaGlsZD86IHsgY2ZuUmVzb3VyY2VUeXBlPzogc3RyaW5nIH0gfSB9KT8ubm9kZT8uZGVmYXVsdENoaWxkO1xuICBpZiAoIWNoaWxkIHx8IGNoaWxkLmNmblJlc291cmNlVHlwZSAhPT0gcmVzb3VyY2VUeXBlKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyAke3Byb3B9IHRvIHJlc29sdmUgdG8gYW4gJHtyZXNvdXJjZVR5cGV9OiB0aGUgZGVmYXVsdCBlbmRwb2ludCBjYW4gb25seSBiZSBkaXNhYmxlZCBvbiB0aGF0IHJlc291cmNlLCBzbyB0aGUgY29uc3RydWN0IHJlZnVzZXMgdG8gc3ludGhlc2l6ZSBhIHN0YWdlIHdob3NlIGRpcmVjdCBvcmlnaW4gd291bGQgcXVpZXRseSBzdGF5IG9wZW5gLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIGNoaWxkIGFzIENmblJlc291cmNlO1xufVxuXG4vKipcbiAqIEVzdGFibGlzaCBgRGlzYWJsZUV4ZWN1dGVBcGlFbmRwb2ludDogdHJ1ZWAgb24gdGhlIEFQSSdzIG93biBDbG91ZEZvcm1hdGlvblxuICogcmVzb3VyY2UsIGFuZCBwcm92ZSBhdCBzeW50aGVzaXMgdGhhdCB0aGUgZW1pdHRlZCB0ZW1wbGF0ZSBzdGlsbCBjYXJyaWVzIGl0LlxuICpcbiAqIFRoZSB3cml0ZSBpcyBgYWRkUHJvcGVydHlPdmVycmlkZWA6IHRoZSBBUEkgYmVsb25ncyB0byB0aGUgY29uc3VtZXIsIHNvIGl0XG4gKiB3YXMgY29uc3RydWN0ZWQg4oCUIGFuZCBpdHMgTDEgYnVpbHQg4oCUIGJlZm9yZSB0aGlzIGNvbnN0cnVjdCByYW4sIHdoaWNoIG1ha2VzXG4gKiB0aGUgb3ZlcnJpZGUgdGhlIG9uZSB3cml0ZSB0aGF0IHJlYWNoZXMgdGhlIHRlbXBsYXRlIHJlZ2FyZGxlc3Mgb2Ygd2hlbiB0aGVcbiAqIEwxIGNhcHR1cmVkIGl0cyBwcm9wZXJ0aWVzLiBgQXBwVGhlb3J5TWNwU2VydmVyYCdzIGF0dGFjaC1tb2RlIHByb29mIGFuZCB0aGlzXG4gKiBjb25zdHJ1Y3QgYm90aCByZWFkIHRoZSBwb3N0dXJlIGJhY2sgdGhyb3VnaCBgYXBpRGVmYXVsdEVuZHBvaW50UG9zdHVyZWAsIHNvXG4gKiB0aGUgcHJvb2YgcmVjb2duaXNlcyB0aGlzIHdyaXRlIGFzIHRoZSBwb3N0dXJlIGl0IGlzLlxuICpcbiAqIFRoZSBwcm9vZiBpcyBoZXJlIGFzIHdlbGwgYXMgaW4gdGhlIGNvbnN1bWVyJ3Mgb3duIGNvbnN0cnVjdCBiZWNhdXNlIHRoZVxuICogY29uc3RydWN0J3MgcHJvbWlzZSBpcyBhIHByb3BlcnR5IG9mIHRoZSBlbWl0dGVkIHRlbXBsYXRlOiBhIGxhdGVyXG4gKiBgYWRkUHJvcGVydHlEZWxldGlvbk92ZXJyaWRlYC9gYWRkUHJvcGVydHlPdmVycmlkZWAgdGhhdCByZW9wZW5zIHRoZSBkZWZhdWx0XG4gKiBlbmRwb2ludCBmYWlscyBzeW50aGVzaXMgYnkgbmFtZSBpbnN0ZWFkIG9mIGxlYXZpbmcgYSBcInByb3RlY3RlZFwiIEFQSSB3aG9zZVxuICogZGlyZWN0IG9yaWdpbiBhbnN3ZXJzLlxuICovXG5mdW5jdGlvbiBlc3RhYmxpc2hEZWZhdWx0RW5kcG9pbnRQb3N0dXJlKFxuICBzY29wZTogQ29uc3RydWN0LFxuICBjZm5BcGk6IENmblJlc291cmNlLFxuICBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmcsXG4pOiB2b2lkIHtcbiAgY2ZuQXBpLmFkZFByb3BlcnR5T3ZlcnJpZGUoQVBJX0RFRkFVTFRfRU5EUE9JTlRfUFJPUEVSVFksIHRydWUpO1xuICBjb25zdCBzdGFjayA9IFN0YWNrLm9mKHNjb3BlKTtcbiAgc3RhY2subm9kZS5hZGRWYWxpZGF0aW9uKHtcbiAgICB2YWxpZGF0ZTogKCkgPT4ge1xuICAgICAgY29uc3QgcG9zdHVyZSA9IGFwaURlZmF1bHRFbmRwb2ludFBvc3R1cmUoc2NvcGUsIGNmbkFwaSk7XG4gICAgICBpZiAocG9zdHVyZS5kaXNhYmxlZCkgcmV0dXJuIFtdO1xuICAgICAgcmV0dXJuIFtcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyAke2NmbkFwaS5ub2RlLnBhdGh9IHRvIGtlZXAgJHtBUElfREVGQVVMVF9FTkRQT0lOVF9QUk9QRVJUWX09dHJ1ZSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6ICR7ZGVzY3JpYmVBcGlEZWZhdWx0RW5kcG9pbnRQb3N0dXJlKHBvc3R1cmUpfSwgc28gdGhlIGRlZmF1bHQgZXhlY3V0ZS1hcGkgZW5kcG9pbnQgd291bGQgYW5zd2VyIGJlc2lkZSB0aGUgY3VzdG9tIGRvbWFpbmAsXG4gICAgICBdO1xuICAgIH0sXG4gIH0pO1xufVxuXG5mdW5jdGlvbiByZWxhdGl2ZVJlY29yZE5hbWUoZG9tYWluTmFtZTogc3RyaW5nLCB6b25lOiByb3V0ZTUzLklIb3N0ZWRab25lKTogc3RyaW5nIHtcbiAgY29uc3QgZnFkbiA9IFN0cmluZyhkb21haW5OYW1lID8/IFwiXCIpLnRyaW0oKS5yZXBsYWNlKC9cXC4kLywgXCJcIik7XG4gIGNvbnN0IHpvbmVOYW1lID0gU3RyaW5nKHpvbmUuem9uZU5hbWUgPz8gXCJcIikudHJpbSgpLnJlcGxhY2UoL1xcLiQvLCBcIlwiKTtcbiAgaWYgKCF6b25lTmFtZSkgcmV0dXJuIGZxZG47XG4gIGlmIChmcWRuID09PSB6b25lTmFtZSkgcmV0dXJuIFwiXCI7XG4gIGNvbnN0IHN1ZmZpeCA9IGAuJHt6b25lTmFtZX1gO1xuICBpZiAoZnFkbi5lbmRzV2l0aChzdWZmaXgpKSByZXR1cm4gZnFkbi5zbGljZSgwLCAtc3VmZml4Lmxlbmd0aCk7XG4gIHJldHVybiBmcWRuO1xufVxuIl19