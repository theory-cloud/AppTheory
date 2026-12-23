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
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryProtectedPublicApi", version: "7.12.1-rc" };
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
     * The ARN of the CLOUDFRONT-scope web ACL the distribution carries. A consumer
     * supplied `props.edgeWebAclArn` is emitted trimmed of surrounding whitespace.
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
        const suppliedEdgeWebAclArn = props.edgeWebAclArn !== undefined ? String(props.edgeWebAclArn).trim() : undefined;
        const edgeWebAcl = suppliedEdgeWebAclArn !== undefined
            ? undefined
            : new wafv2.CfnWebACL(this, "EdgeWebAcl", {
                name: `${namePrefix}-edge`,
                scope: "CLOUDFRONT",
                defaultAction: { allow: {} },
                rules: (0, protected_public_api_rules_1.protectedApiWebAclRules)(props.ruleAdditions, `${metricPrefix}edge`),
                visibilityConfig: visibility(metricPrefix),
            });
        this.edgeWebAcl = edgeWebAcl;
        this.edgeWebAclArn = suppliedEdgeWebAclArn ?? edgeWebAcl.attrArn;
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJvdGVjdGVkLXB1YmxpYy1hcGkuanMiLCJzb3VyY2VzIjpbInByb3RlY3RlZC1wdWJsaWMtYXBpLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBMkM7QUFHM0MsTUFBWSxLQUFLLHVEQUFtQztBQUVwRCxNQUFZLFVBQVUsdURBQW1DO0FBQ3pELE1BQVksT0FBTywrREFBMkM7QUFDOUQsTUFBWSxPQUFPLG9EQUFnQztBQUNuRCxNQUFZLGNBQWMsNERBQXdDO0FBQ2xFLE1BQVksS0FBSyxrREFBOEI7QUFDL0MsMkNBQXVDO0FBRXZDLDZDQUFrRDtBQUNsRCwrQ0FBcUQ7QUFDckQseUZBSWdEO0FBQ2hELHFGQUFxRjtBQUNyRix5REFBeUQ7QUFDekQsK0RBQTBIO0FBQzFILDZFQVFzQztBQUV0Qzs7R0FFRztBQUNILElBQVkseUJBU1g7QUFURCxXQUFZLHlCQUF5QjtJQUNuQzs7T0FFRztJQUNILGtEQUFxQixDQUFBO0lBQ3JCOztPQUVHO0lBQ0gsa0RBQXFCLENBQUE7QUFDdkIsQ0FBQyxFQVRXLHlCQUF5QixhQUF6Qix5QkFBeUIsR0FBekIseUJBQXlCLFFBU3BDO0FBdUpEOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0F3Qkc7QUFDSCxpQ0FBeUMsU0FBUSxzQkFBUzs7SUFDeEQ7O09BRUc7SUFDYSxZQUFZLENBQTBCO0lBQ3REOzs7T0FHRztJQUNhLGFBQWEsQ0FBc0I7SUFDbkQ7OztPQUdHO0lBQ2EsYUFBYSxDQUFvQjtJQUNqRDs7T0FFRztJQUNhLGdCQUFnQixDQUFTO0lBQ3pDOzs7T0FHRztJQUNhLFVBQVUsQ0FBbUI7SUFDN0M7OztPQUdHO0lBQ2EsYUFBYSxDQUFTO0lBQ3RDOzs7T0FHRztJQUNhLGNBQWMsQ0FBbUI7SUFDakQ7O09BRUc7SUFDYSxzQkFBc0IsQ0FBOEI7SUFFcEU7Ozs7Ozs7T0FPRztJQUNJLE1BQU0sQ0FBQyxhQUFhO1FBQ3pCLDJFQUEyRTtRQUMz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Q3pQLENBQUM7UUFDSixDQUFDO0tBQ0YsQ0FBQyxDQUFDO0FBQ0wsQ0FBQztBQUVELFNBQVMsa0JBQWtCLENBQUMsVUFBa0IsRUFBRSxJQUF5QjtJQUN2RSxNQUFNLElBQUksR0FBRyxNQUFNLENBQUMsVUFBVSxJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUM7SUFDaEUsTUFBTSxRQUFRLEdBQUcsTUFBTSxDQUFDLElBQUksQ0FBQyxRQUFRLElBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztJQUN2RSxJQUFJLENBQUMsUUFBUTtRQUFFLE9BQU8sSUFBSSxDQUFDO0lBQzNCLElBQUksSUFBSSxLQUFLLFFBQVE7UUFBRSxPQUFPLEVBQUUsQ0FBQztJQUNqQyxNQUFNLE1BQU0sR0FBRyxJQUFJLFFBQVEsRUFBRSxDQUFDO0lBQzlCLElBQUksSUFBSSxDQUFDLFFBQVEsQ0FBQyxNQUFNLENBQUM7UUFBRSxPQUFPLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQyxFQUFFLENBQUMsTUFBTSxDQUFDLE1BQU0sQ0FBQyxDQUFDO0lBQ2hFLE9BQU8sSUFBSSxDQUFDO0FBQ2QsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IFN0YWNrLCBUb2tlbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0IHR5cGUgeyBDZm5SZXNvdXJjZSB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgYWNtIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2VydGlmaWNhdGVtYW5hZ2VyXCI7XG5pbXBvcnQgKiBhcyBhcGlndyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWFwaWdhdGV3YXlcIjtcbmltcG9ydCAqIGFzIGFwaWd3djIgZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5djJcIjtcbmltcG9ydCAqIGFzIGNsb3VkZnJvbnQgZnJvbSBcImF3cy1jZGstbGliL2F3cy1jbG91ZGZyb250XCI7XG5pbXBvcnQgKiBhcyBvcmlnaW5zIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2xvdWRmcm9udC1vcmlnaW5zXCI7XG5pbXBvcnQgKiBhcyByb3V0ZTUzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtcm91dGU1M1wiO1xuaW1wb3J0ICogYXMgcm91dGU1M3RhcmdldHMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1yb3V0ZTUzLXRhcmdldHNcIjtcbmltcG9ydCAqIGFzIHdhZnYyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtd2FmdjJcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbmltcG9ydCB7IEFwcFRoZW9yeUFwaURvbWFpbiB9IGZyb20gXCIuL2FwaS1kb21haW5cIjtcbmltcG9ydCB7IEFwcFRoZW9yeUNlcnRpZmljYXRlIH0gZnJvbSBcIi4vY2VydGlmaWNhdGVcIjtcbmltcG9ydCB7XG4gIEFQSV9ERUZBVUxUX0VORFBPSU5UX1BST1BFUlRZLFxuICBhcGlEZWZhdWx0RW5kcG9pbnRQb3N0dXJlLFxuICBkZXNjcmliZUFwaURlZmF1bHRFbmRwb2ludFBvc3R1cmUsXG59IGZyb20gXCIuL3ByaXZhdGUvYXBpLWRlZmF1bHQtZW5kcG9pbnQtcG9zdHVyZVwiO1xuaW1wb3J0IHsgYXR0YWNoUHJvdGVjdGVkQXBpRGVjaXNpb25Mb2cgfSBmcm9tIFwiLi9wcml2YXRlL3Byb3RlY3RlZC1hcGktZGVjaXNpb24tbG9nXCI7XG5pbXBvcnQgeyByZXN0QXBpU3RhZ2VBcm4gfSBmcm9tIFwiLi9wcml2YXRlL3Jlc3QtYXBpLXdhZlwiO1xuaW1wb3J0IHsgUkVDT01NRU5ERURfQ0xPVURfRlJPTlRfU0VDVVJJVFlfUE9MSUNZLCBSRUNPTU1FTkRFRF9IVFRQX0FQSV9TRUNVUklUWV9QT0xJQ1kgfSBmcm9tIFwiLi9wcml2YXRlL3NlY3VyZS1kZWZhdWx0c1wiO1xuaW1wb3J0IHtcbiAgQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VULFxuICBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfUlVMRV9CQVNFTElORSxcbiAgQXBwVGhlb3J5UHJvdGVjdGVkQXBpQmFzZWxpbmVSdWxlLFxuICBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlMZWdpdGltYXRlSm91cm5leUJ1ZGdldCxcbiAgQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFkZGl0aW9uLFxuICBwcm90ZWN0ZWRBcGlXZWJBY2xSdWxlcyxcbiAgc2FuaXRpemVXYWZNZXRyaWNOYW1lLFxufSBmcm9tIFwiLi9wcm90ZWN0ZWQtcHVibGljLWFwaS1ydWxlc1wiO1xuXG4vKipcbiAqIFdoaWNoIEFQSSBHYXRld2F5IEFQSSB0aGUgcHJvdGVjdGVkIHB1YmxpYyBBUEkgZnJvbnRzLlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kIHtcbiAgLyoqXG4gICAqIEFuIEFQSSBHYXRld2F5IHYyIEhUVFAgQVBJLlxuICAgKi9cbiAgSFRUUF9BUEkgPSBcIkhUVFBfQVBJXCIsXG4gIC8qKlxuICAgKiBBbiBBUEkgR2F0ZXdheSB2MSBSRVNUIEFQSS5cbiAgICovXG4gIFJFU1RfQVBJID0gXCJSRVNUX0FQSVwiLFxufVxuXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaVByb3BzIHtcbiAgLyoqXG4gICAqIFdoaWNoIEFQSSB0aGlzIGNvbnN0cnVjdCBwcm90ZWN0cy4gUmVxdWlyZWQ6IHRoZSB0d28ga2luZHMgdGFrZSBkaWZmZXJlbnRcbiAgICogQVdTIHNoYXBlcywgc28gYW4gdW5zdGF0ZWQga2luZCBjYW5ub3QgYmUgaW5mZXJyZWQgc2FmZWx5LlxuICAgKi9cbiAgcmVhZG9ubHkgYXBpS2luZDogQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZDtcblxuICAvKipcbiAgICogVGhlIEhUVFAgQVBJIChBUEkgR2F0ZXdheSB2MikgdG8gcHJvdGVjdC4gUmVxdWlyZWQgd2hlbiBgYXBpS2luZGAgaXNcbiAgICogYEhUVFBfQVBJYC5cbiAgICpcbiAgICogVGhlIGNvbnN0cnVjdCBzZXRzIGBEaXNhYmxlRXhlY3V0ZUFwaUVuZHBvaW50OiB0cnVlYCBvbiB0aGUgQVBJJ3NcbiAgICogYEFXUzo6QXBpR2F0ZXdheVYyOjpBcGlgIGFzIGEgcHJvcGVydHkgb3ZlcnJpZGUg4oCUIHRoZSBBUEkgaXMgYWxyZWFkeVxuICAgKiBjb25zdHJ1Y3RlZCB3aGVuIHRoZSBjb25zdHJ1Y3QgcnVucyDigJQgYW5kIHByb3ZlcyB0aGUgZW1pdHRlZCB0ZW1wbGF0ZVxuICAgKiBjYXJyaWVzIGl0IGF0IHN5bnRoZXNpcywgc28gdGhlIEFQSSdzIGBleGVjdXRlLWFwaWAgZGVmYXVsdCBlbmRwb2ludCBpcyBvZmZcbiAgICogYW5kIHRoZSBBUEkgYW5zd2VycyBvbmx5IGl0cyBjdXN0b20gZG9tYWluLiBgQXBwVGhlb3J5TWNwU2VydmVyYCdzXG4gICAqIGF0dGFjaC1tb2RlIGBvcmlnaW5SZWFjaGFiaWxpdHk6IERJU0FCTEVEYCBwcm9vZiByZWFkcyB0aGUgc2FtZSBlbWl0dGVkXG4gICAqIHByb3BlcnR5LCBzbyBhIGNvbnN1bWVyIGNvbXBvc2VzIHRoZSB0d28gd2l0aCBub3RoaW5nIG9mIGl0cyBvd24uXG4gICAqL1xuICByZWFkb25seSBodHRwQXBpPzogYXBpZ3d2Mi5JSHR0cEFwaTtcblxuICAvKipcbiAgICogVGhlIEhUVFAgQVBJIHN0YWdlIHRoZSBjdXN0b20tZG9tYWluIG1hcHBpbmcgdGFyZ2V0cy5cbiAgICogQGRlZmF1bHQgdGhlIEhUVFAgQVBJJ3MgZGVmYXVsdCBzdGFnZVxuICAgKi9cbiAgcmVhZG9ubHkgaHR0cFN0YWdlPzogYXBpZ3d2Mi5JU3RhZ2U7XG5cbiAgLyoqXG4gICAqIFRoZSBSRVNUIEFQSSAoQVBJIEdhdGV3YXkgdjEpIHRvIHByb3RlY3QuIFJlcXVpcmVkIHdoZW4gYGFwaUtpbmRgIGlzXG4gICAqIGBSRVNUX0FQSWAuXG4gICAqXG4gICAqIFRoZSBjb25zdHJ1Y3Qgc2V0cyBgRGlzYWJsZUV4ZWN1dGVBcGlFbmRwb2ludDogdHJ1ZWAgb24gdGhlIEFQSSdzXG4gICAqIGBBV1M6OkFwaUdhdGV3YXk6OlJlc3RBcGlgIGFzIGEgcHJvcGVydHkgb3ZlcnJpZGUgYW5kIHByb3ZlcyB0aGUgZW1pdHRlZFxuICAgKiB0ZW1wbGF0ZSBjYXJyaWVzIGl0IGF0IHN5bnRoZXNpcy5cbiAgICovXG4gIHJlYWRvbmx5IHJlc3RBcGk/OiBhcGlndy5SZXN0QXBpO1xuXG4gIC8qKlxuICAgKiBUaGUgUkVTVCBBUEkgc3RhZ2UgdGhlIGJhc2UtcGF0aCBtYXBwaW5nIHRhcmdldHMuXG4gICAqIEBkZWZhdWx0IHRoZSBSRVNUIEFQSSdzIGRlcGxveW1lbnQgc3RhZ2VcbiAgICovXG4gIHJlYWRvbmx5IHJlc3RTdGFnZT86IGFwaWd3LlN0YWdlO1xuXG4gIC8qKlxuICAgKiBUaGUgQVBJIEdhdGV3YXkgY3VzdG9tIGRvbWFpbiBuYW1lIOKAlCBhbmQgdGhlIENsb3VkRnJvbnQgb3JpZ2luIGhvc3QuXG4gICAqXG4gICAqIFRoaXMgaXMgdGhlIG5hbWUgdGhlIEFQSSBhbnN3ZXJzIG9uIGFuZCB0aGUgbmFtZSBDbG91ZEZyb250IGNhbGxzLiBJdCBtdXN0XG4gICAqIGJlIGEgZG9tYWluIHRoZSBjb25zdW1lciBjb250cm9sczsgYSByYXcgYGV4ZWN1dGUtYXBpYCBob3N0IGlzIHJlZnVzZWQgYXRcbiAgICogc3ludGhlc2lzLlxuICAgKi9cbiAgcmVhZG9ubHkgb3JpZ2luRG9tYWluTmFtZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgaG9zdGVkIHpvbmUgdGhhdCBob2xkcyB0aGUgb3JpZ2luIGRvbWFpbidzIHJlY29yZCBvbnRvIEFQSSBHYXRld2F5LlxuICAgKi9cbiAgcmVhZG9ubHkgb3JpZ2luSG9zdGVkWm9uZTogcm91dGU1My5JSG9zdGVkWm9uZTtcblxuICAvKipcbiAgICogVGhlIHB1YmxpYyBkb21haW4gbmFtZXMgdmlld2VycyB1c2Ug4oCUIHRoZSBkaXN0cmlidXRpb24ncyBhbGlhc2VzLlxuICAgKi9cbiAgcmVhZG9ubHkgcHVibGljRG9tYWluTmFtZXM6IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBUaGUgaG9zdGVkIHpvbmUgdGhhdCBob2xkcyB0aGUgcHVibGljIGFsaWFzZXMuXG4gICAqIEBkZWZhdWx0IHByb3BzLm9yaWdpbkhvc3RlZFpvbmVcbiAgICovXG4gIHJlYWRvbmx5IHB1YmxpY0hvc3RlZFpvbmU/OiByb3V0ZTUzLklIb3N0ZWRab25lO1xuXG4gIC8qKlxuICAgKiBUaGUgcmVnaW9uYWwgY2VydGlmaWNhdGUgdGhlIEFQSSBjdXN0b20gZG9tYWluIHByZXNlbnRzLCBjb3ZlcmluZ1xuICAgKiBgb3JpZ2luRG9tYWluTmFtZWAuXG4gICAqXG4gICAqIEBkZWZhdWx0IHRoZSBjb25zdHJ1Y3QgY3JlYXRlcyBvbmUgYW5kIHZhbGlkYXRlcyBpdCBieSBETlMgaW5cbiAgICogYHByb3BzLm9yaWdpbkhvc3RlZFpvbmVgXG4gICAqL1xuICByZWFkb25seSBvcmlnaW5DZXJ0aWZpY2F0ZT86IGFjbS5JQ2VydGlmaWNhdGU7XG5cbiAgLyoqXG4gICAqIFRoZSBgdXMtZWFzdC0xYCBjZXJ0aWZpY2F0ZSB0aGUgZGlzdHJpYnV0aW9uIHByZXNlbnRzIHRvIHZpZXdlcnMsIGNvdmVyaW5nXG4gICAqIGBwcm9wcy5wdWJsaWNEb21haW5OYW1lc2AuXG4gICAqXG4gICAqIEEgQ2xvdWRGcm9udCB2aWV3ZXIgY2VydGlmaWNhdGUgbGl2ZXMgaW4gYHVzLWVhc3QtMWAsIGFuZCB0aGlzIGNvbnN0cnVjdFxuICAgKiBzeW50aGVzaXplcyBmb3IgYHVzLWVhc3QtMWAgb25seTogYSBzdGFjayBpbiBhbnkgb3RoZXIgcmVnaW9uIGlzIHJlZnVzZWQgYXRcbiAgICogc3ludGhlc2lzIHdoZXRoZXIgb3Igbm90IHRoaXMgcHJvcCBpcyBzdXBwbGllZCwgYmVjYXVzZSB0aGUgQ0xPVURGUk9OVC1zY29wZVxuICAgKiB3ZWIgQUNMIHRoZSBkaXN0cmlidXRpb24gdGFrZXMgbGl2ZXMgaW4gYHVzLWVhc3QtMWAgdG9vLiBTdXBwbHlpbmcgYVxuICAgKiBjZXJ0aWZpY2F0ZSBjaG9vc2VzIHRoZSBjZXJ0aWZpY2F0ZTsgaXQgZG9lcyBub3QgbWFrZSBhbm90aGVyIHJlZ2lvbiB2aWFibGUuXG4gICAqXG4gICAqIEBkZWZhdWx0IHRoZSBjb25zdHJ1Y3QgY3JlYXRlcyBvbmUgYW5kIHZhbGlkYXRlcyBpdCBieSBETlMgaW5cbiAgICogYHByb3BzLnB1YmxpY0hvc3RlZFpvbmVgLCBpbiB0aGUgc3RhY2sncyBvd24gYHVzLWVhc3QtMWAgcmVnaW9uXG4gICAqL1xuICByZWFkb25seSB2aWV3ZXJDZXJ0aWZpY2F0ZT86IGFjbS5JQ2VydGlmaWNhdGU7XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgdGhlIGNvbnN0cnVjdCBhc3NvY2lhdGVzIGEgUkVHSU9OQUwtc2NvcGUgd2ViIEFDTCB3aXRoIHRoZSBBUElcbiAgICogR2F0ZXdheSBzdGFnZS5cbiAgICpcbiAgICogRm9yIGBSRVNUX0FQSWAgdGhlIGFuc3dlciBpcyB0aGUgc2hhcGU6IHRoZSBjb25zdHJ1Y3QgY3JlYXRlcyB0aGVcbiAgICogUkVHSU9OQUwtc2NvcGUgQUNMIGZyb20gdGhlIHNoaXBwZWQgYmFzZWxpbmUgYW5kIGFzc29jaWF0ZXMgaXQgd2l0aCB0aGVcbiAgICogUkVTVCBzdGFnZSwgYW5kIGBmYWxzZWAgaXMgcmVmdXNlZC5cbiAgICpcbiAgICogRm9yIGBIVFRQX0FQSWAgYW55IHRydXRoeSB2YWx1ZSBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpczogYW4gQVBJIEdhdGV3YXkgdjJcbiAgICogSFRUUCBBUEkgc3RhZ2UgaXMgbm90IGEgc3VwcG9ydGVkIHJlZ2lvbmFsIFdBRnYyIGFzc29jaWF0aW9uIHRhcmdldCwgc28gbm9cbiAgICogY29kZSBwYXRoIG9mIHRoaXMgY29uc3RydWN0IGNhbiBwcm9kdWNlIHRoYXQgYXNzb2NpYXRpb24uIExlYXZpbmcgaXQgdW5zZXRcbiAgICogYXV0aG9ycyBubyByZWdpb25hbCBBQ0wgYXQgYWxsOyB0aGUgZGlzdHJpYnV0aW9uJ3MgQ0xPVURGUk9OVC1zY29wZSBBQ0wgaXNcbiAgICogYXV0aG9yZWQgZWl0aGVyIHdheS5cbiAgICpcbiAgICogQGRlZmF1bHQgLSBgUkVTVF9BUElgIGFsd2F5cyBhdXRob3JzIHRoZSBSRUdJT05BTC1zY29wZSBBQ0wgYW5kIGl0cyBzdGFnZVxuICAgKiBhc3NvY2lhdGlvbiwgc28gYGZhbHNlYCBpcyByZWZ1c2VkOyBgSFRUUF9BUElgIGF1dGhvcnMgbm8gcmVnaW9uYWwgQUNMIHdoZW5cbiAgICogdGhlIHByb3AgaXMgdW5zZXQsIGFuZCBhbnkgdHJ1dGh5IHZhbHVlIGlzIHJlZnVzZWRcbiAgICovXG4gIHJlYWRvbmx5IHJlZ2lvbmFsV2FmPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogQW4gZXhpc3RpbmcgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIEFSTiB0byBhdHRhY2ggdG8gdGhlIGRpc3RyaWJ1dGlvbi5cbiAgICpcbiAgICogVGhlIEFSTiBtdXN0IGJlIGEgV0FGdjIgd2ViIEFDTCBBUk4gb2YgdGhlIENMT1VERlJPTlQgc2NvcGUg4oCUXG4gICAqIGBhcm46PHBhcnRpdGlvbj46d2FmdjI6dXMtZWFzdC0xOjxhY2NvdW50PjpnbG9iYWwvd2ViYWNsLzxuYW1lPi88aWQ+YCDigJQgYW5kXG4gICAqIGV2ZXJ5IG90aGVyIHZhbHVlIGlzIHJlZnVzZWQgYXQgc3ludGhlc2lzLCBhIFJFR0lPTkFMLXNjb3BlIEFSTiBpbmNsdWRlZDogYVxuICAgKiBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbiB0YWtlcyBhIENMT1VERlJPTlQtc2NvcGUgQUNMLiBBIGNvbnN1bWVyIHRoYXRcbiAgICogc3VwcGxpZXMgYW4gQVJOIHRha2VzIHJlc3BvbnNpYmlsaXR5IGZvciBpdHMgcnVsZSBzZXQsIHdoaWNoIGlzIHdoeVxuICAgKiBzdXBwbHlpbmcgb25lIGlzIHRoZSBjb25zdW1lcidzIGV4cGxpY2l0IGNob2ljZSBhbmQgbm90IGEgZGVmYXVsdC5cbiAgICpcbiAgICogQGRlZmF1bHQgdGhlIGNvbnN0cnVjdCBjcmVhdGVzIHRoZSBDTE9VREZST05ULXNjb3BlIEFDTCBmcm9tIHRoZSBzaGlwcGVkXG4gICAqIGJhc2VsaW5lXG4gICAqL1xuICByZWFkb25seSBlZGdlV2ViQWNsQXJuPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBcHBsaWNhdGlvbi1zcGVjaWZpYyBydWxlcyBhZGRlZCBvbiB0b3Agb2YgdGhlIHNoaXBwZWQgYmFzZWxpbmUuXG4gICAqXG4gICAqIEFkZGl0aW9ucyBhcmUgc3RyaWN0bHkgYWRkaXRpdmU6IHRoZSBiYXNlbGluZSBjYW5ub3QgYmUgcmVuYW1lZCxcbiAgICogcmUtcHJpb3JpdGlzZWQsIHJlcGxhY2VkIG9yIHJlbW92ZWQsIGFuZCBhbiBhZGRpdGlvbiBjYW5ub3QgdGlnaHRlbiB0aGVcbiAgICogYmFzZWxpbmUncyBwZXItSVAgY2FwIGJlbG93IHRoZSBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0LlxuICAgKi9cbiAgcmVhZG9ubHkgcnVsZUFkZGl0aW9ucz86IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbltdO1xuXG4gIC8qKlxuICAgKiBQcmVmaXggZm9yIHRoZSB3ZWIgQUNMIG5hbWVzIGFuZCB0aGUgbWV0cmljIG5hbWVzIHRoaXMgY29uc3RydWN0IGF1dGhvcnMuXG4gICAqIEBkZWZhdWx0IFwiYXBwdGhlb3J5LXByb3RlY3RlZC1wdWJsaWMtYXBpXCJcbiAgICovXG4gIHJlYWRvbmx5IG5hbWVQcmVmaXg/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIENvbW1lbnQgZm9yIHRoZSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbi5cbiAgICogQGRlZmF1bHQgXCJBcHBUaGVvcnkgcHJvdGVjdGVkIHB1YmxpYyBBUEkgPGZpcnN0IHB1YmxpYyBkb21haW4+XCJcbiAgICovXG4gIHJlYWRvbmx5IGNvbW1lbnQ/OiBzdHJpbmc7XG59XG5cbi8qKlxuICogQSBwcm90ZWN0ZWQgcHVibGljIEFQSTogQVBJIEdhdGV3YXkgYmVoaW5kIENsb3VkRnJvbnQsIHdpdGggdGhlIGVudHJ5IHBvaW50XG4gKiB0aGUgcGxhdGZvcm0gcmVxdWlyZXMgYW5kIHRoZSB3ZWIgQUNMcyBBV1MgYWN0dWFsbHkgYWNjZXB0cy5cbiAqXG4gKiBUaGUgY29uc3RydWN0IGVuY29kZXMgdGhlIHRocmVlIEFXUyBydWxlcyB0aGUgMjAyNi0xMi0xNyBNMiBsYWIgZGVwbG95IGZvdW5kXG4gKiB0aGUgYXBwbGljYXRpb25zIHJlLWRlcml2aW5nLiBFYWNoIGlzIGEgY29udHJvbCB0aGUgY29uc3RydWN0IHNoaXBzLCBzbyBhXG4gKiBmb3JiaWRkZW4gc2hhcGUgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMgYnkgbmFtZSBpbnN0ZWFkIG9mIGF0IGRlcGxveSB0aW1lOlxuICpcbiAqIDEuIEFXUyBXQUZ2MiBjYW5ub3QgYXNzb2NpYXRlIGEgcmVnaW9uYWwgd2ViIEFDTCB3aXRoIGFuIEFQSSBHYXRld2F5IEhUVFAgQVBJXG4gKiAgICBzdGFnZS4gVGhlIHJlZ2lvbmFsIHRhcmdldHMgYXJlIEFMQiwgUkVTVCBBUEkgKGAvcmVzdGFwaXMv4oCmYCksIEFwcFN5bmMsXG4gKiAgICBDb2duaXRvIHVzZXIgcG9vbHMsIEFwcCBSdW5uZXIsIFZlcmlmaWVkIEFjY2VzcyBhbmQgQW1wbGlmeS4gQSBgUkVTVF9BUElgXG4gKiAgICBnZXRzIGEgUkVHSU9OQUwtc2NvcGUgQUNMIGFuZCBpdHMgc3RhZ2UgYXNzb2NpYXRpb247IGEgYEhUVFBfQVBJYCBnZXRzXG4gKiAgICBuZWl0aGVyLCBhbmQgbm8gY29kZSBwYXRoIGhlcmUgY2FuIHByb2R1Y2Ugb25lLlxuICogMi4gQSBwdWJsaWMgQVBJIHdpdGggaXRzIGRlZmF1bHQgZW5kcG9pbnQgZGlzYWJsZWQgYW5zd2VycyBvbmx5IGl0cyBBUElcbiAqICAgIEdhdGV3YXkgY3VzdG9tIGRvbWFpbiBuYW1lLCBzbyB0aGUgQ2xvdWRGcm9udCBvcmlnaW4gaXMgdGhhdCBjdXN0b20gZG9tYWluXG4gKiAgICDigJQgbmV2ZXIgYSByYXcgYGV4ZWN1dGUtYXBpYCBob3N0LCB3aGljaCBhbnN3ZXJzIDQwNCBvbiBldmVyeSByb3V0ZS5cbiAqIDMuIEEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdGFrZXMgYSBDTE9VREZST05ULXNjb3BlIEFDTDsgYSBSRVNUIEFQSSBzdGFnZVxuICogICAgdGFrZXMgYSBSRUdJT05BTC1zY29wZSBvbmUuIEEgcmVnaW9uYWwgQVJOIGlzIHJlZnVzZWQgb24gdGhlIGRpc3RyaWJ1dGlvbi5cbiAqXG4gKiBJbnB1dHM6IHRoZSBBUEkgKEhUVFAgb3IgUkVTVCkgYW5kIGl0cyBzdGFnZSwgdGhlIHB1YmxpYyBkb21haW4ocykgYmVoaW5kXG4gKiBDbG91ZEZyb250LCB0aGUgb3JpZ2luIGRvbWFpbiBhbmQgaXRzIGhvc3RlZCB6b25lLCB0aGUgY2VydGlmaWNhdGUgKG9yIHRoZVxuICogaW5wdXRzIHRvIG1ha2Ugb25lKSwgYW5kIHRoZSBydWxlIGFkZGl0aW9ucy5cbiAqXG4gKiBPdXRwdXRzOiB0aGUgZGlzdHJpYnV0aW9uLCB0aGUgQVBJIGN1c3RvbSBkb21haW4sIGFuZCB0aGUgd2ViIEFDTChzKS5cbiAqL1xuZXhwb3J0IGNsYXNzIEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSBleHRlbmRzIENvbnN0cnVjdCB7XG4gIC8qKlxuICAgKiBUaGUgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdmlld2VycyByZWFjaC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBkaXN0cmlidXRpb246IGNsb3VkZnJvbnQuRGlzdHJpYnV0aW9uO1xuICAvKipcbiAgICogVGhlIEFQSSBjdXN0b20gZG9tYWluLCBhIGNvbnN0cnVjdCBvZiB0aGUgQVBJJ3Mgb3duIGtpbmQ6IGFuXG4gICAqIGBBcHBUaGVvcnlBcGlEb21haW5gIGZvciBhbiBIVFRQIEFQSSwgb3IgdGhlIFJFU1QgQVBJJ3MgYElQdWJsaWNBcGlEb21haW5gLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGh0dHBBcGlEb21haW4/OiBhcGlnd3YyLkRvbWFpbk5hbWU7XG4gIC8qKlxuICAgKiBUaGUgUkVTVCBBUEkncyBjdXN0b20gZG9tYWluIChhbmQgYmFzZS1wYXRoIG1hcHBpbmcgdGFyZ2V0KSwgZm9yIGFcbiAgICogYFJFU1RfQVBJYC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSByZXN0QXBpRG9tYWluPzogYXBpZ3cuRG9tYWluTmFtZTtcbiAgLyoqXG4gICAqIFRoZSBDbG91ZEZyb250IG9yaWdpbiBob3N0OiB0aGUgQVBJIGN1c3RvbSBkb21haW4gbmFtZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmc7XG4gIC8qKlxuICAgKiBUaGUgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIGF0dGFjaGVkIHRvIHRoZSBkaXN0cmlidXRpb24uIEFic2VudCB3aGVuIHRoZVxuICAgKiBjb25zdW1lciBzdXBwbGllZCBgZWRnZVdlYkFjbEFybmAuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgZWRnZVdlYkFjbD86IHdhZnYyLkNmbldlYkFDTDtcbiAgLyoqXG4gICAqIFRoZSBBUk4gb2YgdGhlIENMT1VERlJPTlQtc2NvcGUgd2ViIEFDTCB0aGUgZGlzdHJpYnV0aW9uIGNhcnJpZXMuIEEgY29uc3VtZXJcbiAgICogc3VwcGxpZWQgYHByb3BzLmVkZ2VXZWJBY2xBcm5gIGlzIGVtaXR0ZWQgdHJpbW1lZCBvZiBzdXJyb3VuZGluZyB3aGl0ZXNwYWNlLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGVkZ2VXZWJBY2xBcm46IHN0cmluZztcbiAgLyoqXG4gICAqIFRoZSBSRUdJT05BTC1zY29wZSB3ZWIgQUNMIGZvciBhIGBSRVNUX0FQSWAgc3RhZ2UuIEFic2VudCBmb3IgYSBgSFRUUF9BUElgLFxuICAgKiB3aGljaCBoYXMgbm8gc3VjaCBhc3NvY2lhdGlvbi5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSByZWdpb25hbFdlYkFjbD86IHdhZnYyLkNmbldlYkFDTDtcbiAgLyoqXG4gICAqIFRoZSBSRVNUIEFQSSBzdGFnZSdzIHdlYiBBQ0wgYXNzb2NpYXRpb24uIEFic2VudCBmb3IgYSBgSFRUUF9BUElgLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHJlZ2lvbmFsV2FmQXNzb2NpYXRpb24/OiB3YWZ2Mi5DZm5XZWJBQ0xBc3NvY2lhdGlvbjtcblxuICAvKipcbiAgICogVGhlIE0yIHJ1bGUgYmFzZWxpbmUgZXZlcnkgcHJvdGVjdGVkIHB1YmxpYyBBUEkgc2hpcHMsIGluIGV2YWx1YXRpb24gb3JkZXIsXG4gICAqIHdpdGggdGhlIHJlY29yZCBlYWNoIHJ1bGUgY29tZXMgZnJvbS5cbiAgICpcbiAgICogUmVhZC1vbmx5OiBpdCBpcyB0aGUgc3BlY2lmaWNhdGlvbiBhIGNvbnN1bWVyIGluaGVyaXRzLCBub3QgYSBrbm9iLiBBXG4gICAqIGNvbnN1bWVyIHRoYXQgbmVlZHMgZGlmZmVyZW50IHJ1bGVzIGdyb3dzIHRoZSBiYXNlbGluZSB0aHJvdWdoIHRoZSBjb250cmFjdDtcbiAgICogYWRkaXRpb25zIGFwcGVuZCBhZnRlciBpdCB0aHJvdWdoIGBwcm9wcy5ydWxlQWRkaXRpb25zYC5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgYmFzZWxpbmVSdWxlcygpOiBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlCYXNlbGluZVJ1bGVbXSB7XG4gICAgLy8gRnJlc2ggY29waWVzLCBuZXZlciB0aGUgZnJvemVuIHRhYmxlOiB0aGUganNpaSBrZXJuZWwgdGFncyB0aGUgdmFsdWVzIGl0XG4gICAgLy8gbWFyc2hhbHMsIGFuZCBhIGNvbnN1bWVyIGluIEdvIG9yIFB5dGhvbiBtdXN0IG5vdCBiZSBhYmxlIHRvIGVkaXQgdGhlXG4gICAgLy8gc3BlY2lmaWNhdGlvbiBpdCBpbmhlcml0cy5cbiAgICByZXR1cm4gQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX1JVTEVfQkFTRUxJTkUubWFwKChydWxlKSA9PiAoe1xuICAgICAgbmFtZTogcnVsZS5uYW1lLFxuICAgICAgcHJpb3JpdHk6IHJ1bGUucHJpb3JpdHksXG4gICAgICBtYW5hZ2VkUnVsZUdyb3VwTmFtZTogcnVsZS5tYW5hZ2VkUnVsZUdyb3VwTmFtZSxcbiAgICAgIHJhdGVMaW1pdFBlcklwOiBydWxlLnJhdGVMaW1pdFBlcklwLFxuICAgICAgY291bnRlZFJ1bGVzOiBydWxlLmNvdW50ZWRSdWxlcyA/IFsuLi5ydWxlLmNvdW50ZWRSdWxlc10gOiB1bmRlZmluZWQsXG4gICAgICBzb3VyY2VSZWNvcmQ6IHJ1bGUuc291cmNlUmVjb3JkLFxuICAgIH0pKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBUaGUgbGVnaXRpbWF0ZS1qb3VybmV5IGJ1ZGdldCB0aGUgc2hpcHBlZCBiYXNlbGluZSBpcyBzaXplZCB0bzogdGhlIHBlci1JUFxuICAgKiBjYXAsIGl0cyB3aW5kb3csIGFuZCB0aGUgc3RhZ2UgdGhyb3R0bGluZyBmaWd1cmVzIHRoZSBNMiByZWNvcmQgcGFpcnMgd2l0aFxuICAgKiBpdC5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgam91cm5leUJ1ZGdldCgpOiBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlMZWdpdGltYXRlSm91cm5leUJ1ZGdldCB7XG4gICAgY29uc3QgYnVkZ2V0ID0gQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VUO1xuICAgIHJldHVybiB7XG4gICAgICB3aW5kb3dTZWNvbmRzOiBidWRnZXQud2luZG93U2Vjb25kcyxcbiAgICAgIHJlcXVlc3RzUGVyV2luZG93UGVySXA6IGJ1ZGdldC5yZXF1ZXN0c1BlcldpbmRvd1BlcklwLFxuICAgICAgc3RhZ2VUaHJvdHRsaW5nUmF0ZVBlclNlY29uZDogYnVkZ2V0LnN0YWdlVGhyb3R0bGluZ1JhdGVQZXJTZWNvbmQsXG4gICAgICBzdGFnZVRocm90dGxpbmdCdXJzdDogYnVkZ2V0LnN0YWdlVGhyb3R0bGluZ0J1cnN0LFxuICAgICAgc291cmNlUmVjb3JkOiBidWRnZXQuc291cmNlUmVjb3JkLFxuICAgIH07XG4gIH1cblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpUHJvcHMpIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgY29uc3Qga2luZCA9IHByb3BzLmFwaUtpbmQ7XG4gICAgaWYgKGtpbmQgIT09IEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQuSFRUUF9BUEkgJiYga2luZCAhPT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5SRVNUX0FQSSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLmFwaUtpbmQgdG8gYmUgSFRUUF9BUEkgb3IgUkVTVF9BUEkgKGdvdCAke1N0cmluZyhraW5kKX0pOiB0aGUgdHdvIEFQSSBraW5kcyB0YWtlIGRpZmZlcmVudCBBV1Mgc2hhcGVzYCxcbiAgICAgICk7XG4gICAgfVxuXG4gICAgY29uc3Qgb3JpZ2luRG9tYWluTmFtZSA9IHJlcXVpcmVDb25zdW1lckRvbWFpbihwcm9wcy5vcmlnaW5Eb21haW5OYW1lLCBcInByb3BzLm9yaWdpbkRvbWFpbk5hbWVcIiwgXCJ0aGUgQ2xvdWRGcm9udCBvcmlnaW5cIik7XG4gICAgY29uc3QgcHVibGljRG9tYWluTmFtZXMgPSByZXF1aXJlUHVibGljRG9tYWluTmFtZXMocHJvcHMucHVibGljRG9tYWluTmFtZXMsIG9yaWdpbkRvbWFpbk5hbWUpO1xuICAgIGNvbnN0IG9yaWdpbkhvc3RlZFpvbmUgPSBwcm9wcy5vcmlnaW5Ib3N0ZWRab25lO1xuICAgIGlmICghb3JpZ2luSG9zdGVkWm9uZSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBcIkFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5vcmlnaW5Ib3N0ZWRab25lOiB0aGUgb3JpZ2luIGRvbWFpbidzIHJlY29yZCBvbnRvIEFQSSBHYXRld2F5IGNhbm5vdCBiZSBhdXRob3JlZCB3aXRob3V0IHRoZSB6b25lIGl0IGxpdmVzIGluXCIsXG4gICAgICApO1xuICAgIH1cbiAgICBjb25zdCBwdWJsaWNIb3N0ZWRab25lID0gcHJvcHMucHVibGljSG9zdGVkWm9uZSA/PyBvcmlnaW5Ib3N0ZWRab25lO1xuXG4gICAgLy8gUnVsZSAxLCBhcyBhIGNvbnRyb2w6IGFuIEFQSSBHYXRld2F5IHYyIEhUVFAgQVBJIHN0YWdlIGhhcyBubyByZWdpb25hbFxuICAgIC8vIFdBRnYyIGFzc29jaWF0aW9uIHRhcmdldCwgYW5kIGEgUkVTVCBBUEkgc3RhZ2UncyBhc3NvY2lhdGlvbiBpcyB0aGUgc2hhcGUuXG4gICAgaWYgKGtpbmQgPT09IEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQuSFRUUF9BUEkgJiYgcHJvcHMucmVnaW9uYWxXYWYpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLnJlZ2lvbmFsV2FmIG9uIGFwaUtpbmQgSFRUUF9BUEkgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBBV1MgV0FGdjIgaGFzIG5vIHJlZ2lvbmFsIGFzc29jaWF0aW9uIHRhcmdldCBmb3IgYW4gQVBJIEdhdGV3YXkgdjIgSFRUUCBBUEkgc3RhZ2Ug4oCUIGl0cyByZWdpb25hbCB0YXJnZXRzIGFyZSBBTEIsIFJFU1QgQVBJICgvcmVzdGFwaXMv4oCmKSwgQXBwU3luYywgQ29nbml0byB1c2VyIHBvb2xzLCBBcHAgUnVubmVyLCBWZXJpZmllZCBBY2Nlc3MgYW5kIEFtcGxpZnkuIERlY2xhcmUgdGhlIEFQSSBhcyBSRVNUX0FQSSB0byBnZXQgdGhlIFJFR0lPTkFMLXNjb3BlIEFDTCBhbmQgaXRzIHN0YWdlIGFzc29jaWF0aW9uLCBvciBsZWF2ZSByZWdpb25hbFdhZiB1bnNldCBmb3IgdGhlIENMT1VERlJPTlQtc2NvcGUgQUNMIG9uIHRoZSBkaXN0cmlidXRpb24gKHJ1bGUgMSlgLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKGtpbmQgPT09IEFwcFRoZW9yeVByb3RlY3RlZEFwaUtpbmQuUkVTVF9BUEkgJiYgcHJvcHMucmVnaW9uYWxXYWYgPT09IGZhbHNlKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5yZWdpb25hbFdhZiA9IGZhbHNlIG9uIGFwaUtpbmQgUkVTVF9BUEkgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiB0aGUgUkVHSU9OQUwtc2NvcGUgQUNMIGFuZCBpdHMgc3RhZ2UgYXNzb2NpYXRpb24gYXJlIHBhcnQgb2YgdGhlIHByb3RlY3RlZCBSRVNUIHNoYXBlLCBzbyB0aGVyZSBpcyBubyB3YXkgdG8gb21pdCB0aGVtLiBBZGQgcnVsZXMgdGhyb3VnaCBwcm9wcy5ydWxlQWRkaXRpb25zOyBncm93IHRoZSBiYXNlbGluZSBpbnN0ZWFkIG9mIGRyb3BwaW5nIGl0YCxcbiAgICAgICk7XG4gICAgfVxuXG4gICAgLy8gUnVsZSAzLCBhcyBhIGNvbnRyb2w6IGEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdGFrZXMgYSBDTE9VREZST05ULXNjb3BlIEFDTC5cbiAgICBpZiAocHJvcHMuZWRnZVdlYkFjbEFybiAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICByZWZ1c2VSZWdpb25hbEVkZ2VXZWJBY2xBcm4ocHJvcHMuZWRnZVdlYkFjbEFybiwgb3JpZ2luRG9tYWluTmFtZSk7XG4gICAgfVxuXG4gICAgLy8gVGhlIGNvbnN0cnVjdCBpcyB1cy1lYXN0LTEgb25seSwgYW5kIHNheXMgc28gYmVmb3JlIGl0IGF1dGhvcnMgYW55dGhpbmc6XG4gICAgLy8gdGhlIHJlZnVzYWwgaXMgdGhlIHNhbWUgd2hldGhlciBvciBub3QgdGhlIGNvbnN1bWVyIHN1cHBsaWVkIGEgdmlld2VyXG4gICAgLy8gY2VydGlmaWNhdGUgb3IgYW4gZWRnZSBBUk4sIHdoaWNoIGlzIHdoYXQgbWFrZXMgdGhlIG1lc3NhZ2UgdHJ1ZSBpbiBldmVyeVxuICAgIC8vIGNvbmZpZ3VyYXRpb24uXG4gICAgcmVxdWlyZVVzRWFzdE9uZSh0aGlzLCBvcmlnaW5Eb21haW5OYW1lKTtcblxuICAgIGNvbnN0IG5hbWVQcmVmaXggPSBTdHJpbmcocHJvcHMubmFtZVByZWZpeCA/PyBcImFwcHRoZW9yeS1wcm90ZWN0ZWQtcHVibGljLWFwaVwiKS50cmltKCkgfHwgXCJhcHB0aGVvcnktcHJvdGVjdGVkLXB1YmxpYy1hcGlcIjtcbiAgICBjb25zdCBtZXRyaWNQcmVmaXggPSBzYW5pdGl6ZVdhZk1ldHJpY05hbWUobmFtZVByZWZpeCk7XG5cbiAgICBjb25zdCBvcmlnaW5DZXJ0aWZpY2F0ZSA9IHByb3BzLm9yaWdpbkNlcnRpZmljYXRlXG4gICAgICA/PyBuZXcgQXBwVGhlb3J5Q2VydGlmaWNhdGUodGhpcywgXCJPcmlnaW5DZXJ0aWZpY2F0ZVwiLCB7XG4gICAgICAgIGRvbWFpbk5hbWU6IG9yaWdpbkRvbWFpbk5hbWUsXG4gICAgICAgIGhvc3RlZFpvbmU6IG9yaWdpbkhvc3RlZFpvbmUsXG4gICAgICB9KS5jZXJ0aWZpY2F0ZTtcbiAgICBjb25zdCB2aWV3ZXJDZXJ0aWZpY2F0ZSA9IHByb3BzLnZpZXdlckNlcnRpZmljYXRlXG4gICAgICA/PyBjcmVhdGVWaWV3ZXJDZXJ0aWZpY2F0ZSh0aGlzLCBwdWJsaWNEb21haW5OYW1lcywgcHVibGljSG9zdGVkWm9uZSk7XG5cbiAgICBpZiAoa2luZCA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5IVFRQX0FQSSkge1xuICAgICAgdGhpcy5vcmlnaW5Eb21haW5OYW1lID0gb3JpZ2luRG9tYWluTmFtZTtcbiAgICAgIGNvbnN0IGh0dHBBcGkgPSBwcm9wcy5odHRwQXBpO1xuICAgICAgaWYgKCFodHRwQXBpKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLmh0dHBBcGkgZm9yIGFwaUtpbmQgSFRUUF9BUEkgKCR7b3JpZ2luRG9tYWluTmFtZX0pYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGlmIChwcm9wcy5yZXN0QXBpIHx8IHByb3BzLnJlc3RTdGFnZSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLnJlc3RBcGkvcHJvcHMucmVzdFN0YWdlIG9uIGFwaUtpbmQgSFRUUF9BUEkgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBvbmUgcHJvdGVjdGVkIHB1YmxpYyBBUEkgcGVyIGNvbnN0cnVjdGAsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBjb25zdCBjZm5BcGkgPSByZXF1aXJlRGVmYXVsdENoaWxkKGh0dHBBcGksIFwiQVdTOjpBcGlHYXRld2F5VjI6OkFwaVwiLCBcInByb3BzLmh0dHBBcGlcIik7XG4gICAgICBlc3RhYmxpc2hEZWZhdWx0RW5kcG9pbnRQb3N0dXJlKHRoaXMsIGNmbkFwaSwgb3JpZ2luRG9tYWluTmFtZSk7XG4gICAgICBjb25zdCBzdGFnZSA9IHByb3BzLmh0dHBTdGFnZSA/PyBodHRwQXBpLmRlZmF1bHRTdGFnZTtcbiAgICAgIGlmICghc3RhZ2UpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMuaHR0cFN0YWdlICgke29yaWdpbkRvbWFpbk5hbWV9KTogdGhlIEhUVFAgQVBJIGRlY2xhcmVzIG5vIGRlZmF1bHQgc3RhZ2UgZm9yIHRoZSBjdXN0b20tZG9tYWluIG1hcHBpbmdgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgY29uc3QgZG9tYWluID0gbmV3IEFwcFRoZW9yeUFwaURvbWFpbih0aGlzLCBcIkFwaURvbWFpblwiLCB7XG4gICAgICAgIGRvbWFpbk5hbWU6IG9yaWdpbkRvbWFpbk5hbWUsXG4gICAgICAgIGNlcnRpZmljYXRlOiBvcmlnaW5DZXJ0aWZpY2F0ZSxcbiAgICAgICAgaHR0cEFwaSxcbiAgICAgICAgc3RhZ2UsXG4gICAgICAgIGhvc3RlZFpvbmU6IG9yaWdpbkhvc3RlZFpvbmUsXG4gICAgICAgIHNlY3VyaXR5UG9saWN5OiBSRUNPTU1FTkRFRF9IVFRQX0FQSV9TRUNVUklUWV9QT0xJQ1ksXG4gICAgICB9KTtcbiAgICAgIHRoaXMuaHR0cEFwaURvbWFpbiA9IGRvbWFpbi5kb21haW5OYW1lO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLm9yaWdpbkRvbWFpbk5hbWUgPSBvcmlnaW5Eb21haW5OYW1lO1xuICAgICAgY29uc3QgcmVzdEFwaSA9IHByb3BzLnJlc3RBcGk7XG4gICAgICBpZiAoIXJlc3RBcGkpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMucmVzdEFwaSBmb3IgYXBpS2luZCBSRVNUX0FQSSAoJHtvcmlnaW5Eb21haW5OYW1lfSlgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgaWYgKHByb3BzLmh0dHBBcGkgfHwgcHJvcHMuaHR0cFN0YWdlKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMuaHR0cEFwaS9wcm9wcy5odHRwU3RhZ2Ugb24gYXBpS2luZCBSRVNUX0FQSSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IG9uZSBwcm90ZWN0ZWQgcHVibGljIEFQSSBwZXIgY29uc3RydWN0YCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IGNmbkFwaSA9IHJlcXVpcmVEZWZhdWx0Q2hpbGQocmVzdEFwaSwgXCJBV1M6OkFwaUdhdGV3YXk6OlJlc3RBcGlcIiwgXCJwcm9wcy5yZXN0QXBpXCIpO1xuICAgICAgZXN0YWJsaXNoRGVmYXVsdEVuZHBvaW50UG9zdHVyZSh0aGlzLCBjZm5BcGksIG9yaWdpbkRvbWFpbk5hbWUpO1xuICAgICAgY29uc3Qgc3RhZ2UgPSBwcm9wcy5yZXN0U3RhZ2UgPz8gcmVzdEFwaS5kZXBsb3ltZW50U3RhZ2U7XG4gICAgICBpZiAoIXN0YWdlKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLnJlc3RTdGFnZSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IHRoZSBSRVNUIEFQSSBkZWNsYXJlcyBubyBkZXBsb3ltZW50IHN0YWdlIGZvciB0aGUgYmFzZS1wYXRoIG1hcHBpbmdgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgY29uc3QgZG9tYWluID0gbmV3IGFwaWd3LkRvbWFpbk5hbWUodGhpcywgXCJSZXN0QXBpRG9tYWluXCIsIHtcbiAgICAgICAgZG9tYWluTmFtZTogb3JpZ2luRG9tYWluTmFtZSxcbiAgICAgICAgY2VydGlmaWNhdGU6IG9yaWdpbkNlcnRpZmljYXRlLFxuICAgICAgICBlbmRwb2ludFR5cGU6IGFwaWd3LkVuZHBvaW50VHlwZS5SRUdJT05BTCxcbiAgICAgICAgc2VjdXJpdHlQb2xpY3k6IGFwaWd3LlNlY3VyaXR5UG9saWN5LlRMU18xXzIsXG4gICAgICB9KTtcbiAgICAgIG5ldyBhcGlndy5CYXNlUGF0aE1hcHBpbmcodGhpcywgXCJSZXN0QmFzZVBhdGhNYXBwaW5nXCIsIHtcbiAgICAgICAgZG9tYWluTmFtZTogZG9tYWluLFxuICAgICAgICByZXN0QXBpLFxuICAgICAgICBzdGFnZSxcbiAgICAgIH0pO1xuICAgICAgbmV3IHJvdXRlNTMuQVJlY29yZCh0aGlzLCBcIk9yaWdpblJlY29yZFwiLCB7XG4gICAgICAgIHpvbmU6IG9yaWdpbkhvc3RlZFpvbmUsXG4gICAgICAgIHJlY29yZE5hbWU6IHJlbGF0aXZlUmVjb3JkTmFtZShvcmlnaW5Eb21haW5OYW1lLCBvcmlnaW5Ib3N0ZWRab25lKSxcbiAgICAgICAgdGFyZ2V0OiByb3V0ZTUzLlJlY29yZFRhcmdldC5mcm9tQWxpYXMobmV3IHJvdXRlNTN0YXJnZXRzLkFwaUdhdGV3YXlEb21haW4oZG9tYWluKSksXG4gICAgICB9KTtcbiAgICAgIHRoaXMucmVzdEFwaURvbWFpbiA9IGRvbWFpbjtcbiAgICB9XG5cbiAgICAvLyBSdWxlIDIsIGFzIGEgY29udHJvbDogdGhlIENsb3VkRnJvbnQgb3JpZ2luIGlzIHRoZSBBUEkgY3VzdG9tIGRvbWFpbi5cbiAgICAvLyBUaGUgb3JpZ2luIGhvc3QgaXMgZXhhY3RseSB0aGUgbmFtZSB0aGUgY3VzdG9tIGRvbWFpbiBhYm92ZSB3YXMgY3JlYXRlZFxuICAgIC8vIGZvciwgYW5kIGByZXF1aXJlQ29uc3VtZXJEb21haW5gIGhhcyBhbHJlYWR5IHJlZnVzZWQgYSByYXcgZXhlY3V0ZS1hcGlcbiAgICAvLyBob3N0IOKAlCBzbyBubyBwYXRoIHRocm91Z2ggdGhpcyBjb25zdHJ1Y3QgY2FuIHBvaW50IENsb3VkRnJvbnQgYXQgb25lLlxuICAgIGNvbnN0IG9yaWdpbiA9IG5ldyBvcmlnaW5zLkh0dHBPcmlnaW4odGhpcy5vcmlnaW5Eb21haW5OYW1lLCB7XG4gICAgICBwcm90b2NvbFBvbGljeTogY2xvdWRmcm9udC5PcmlnaW5Qcm90b2NvbFBvbGljeS5IVFRQU19PTkxZLFxuICAgIH0pO1xuXG4gICAgLy8gUnVsZSAzOiB0aGUgQUNMIHRoZSBkaXN0cmlidXRpb24gY2FycmllcyBpcyBDTE9VREZST05ULXNjb3BlLlxuICAgIGNvbnN0IHN1cHBsaWVkRWRnZVdlYkFjbEFybiA9XG4gICAgICBwcm9wcy5lZGdlV2ViQWNsQXJuICE9PSB1bmRlZmluZWQgPyBTdHJpbmcocHJvcHMuZWRnZVdlYkFjbEFybikudHJpbSgpIDogdW5kZWZpbmVkO1xuICAgIGNvbnN0IGVkZ2VXZWJBY2wgPSBzdXBwbGllZEVkZ2VXZWJBY2xBcm4gIT09IHVuZGVmaW5lZFxuICAgICAgPyB1bmRlZmluZWRcbiAgICAgIDogbmV3IHdhZnYyLkNmbldlYkFDTCh0aGlzLCBcIkVkZ2VXZWJBY2xcIiwge1xuICAgICAgICAgIG5hbWU6IGAke25hbWVQcmVmaXh9LWVkZ2VgLFxuICAgICAgICAgIHNjb3BlOiBcIkNMT1VERlJPTlRcIixcbiAgICAgICAgICBkZWZhdWx0QWN0aW9uOiB7IGFsbG93OiB7fSB9LFxuICAgICAgICAgIHJ1bGVzOiBwcm90ZWN0ZWRBcGlXZWJBY2xSdWxlcyhwcm9wcy5ydWxlQWRkaXRpb25zLCBgJHttZXRyaWNQcmVmaXh9ZWRnZWApLFxuICAgICAgICAgIHZpc2liaWxpdHlDb25maWc6IHZpc2liaWxpdHkobWV0cmljUHJlZml4KSxcbiAgICAgICAgfSk7XG4gICAgdGhpcy5lZGdlV2ViQWNsID0gZWRnZVdlYkFjbDtcbiAgICB0aGlzLmVkZ2VXZWJBY2xBcm4gPSBzdXBwbGllZEVkZ2VXZWJBY2xBcm4gPz8gKGVkZ2VXZWJBY2wgYXMgd2FmdjIuQ2ZuV2ViQUNMKS5hdHRyQXJuO1xuICAgIGlmIChlZGdlV2ViQWNsKSB7XG4gICAgICAvLyBBbiBBQ0wgdGhhdCByZWZ1c2VzIGEgcmVxdWVzdCB3aXRob3V0IGEgZGVjaXNpb24gbG9nIGlzIGVuZm9yY2luZyBhbmRcbiAgICAgIC8vIHVucmVhZGFibGUuIFRoZSBsb2cgaXMgYXV0aG9yZWQgd2l0aCB0aGUgQUNMLlxuICAgICAgYXR0YWNoUHJvdGVjdGVkQXBpRGVjaXNpb25Mb2codGhpcywgXCJFZGdlV2ViQWNsXCIsIHtcbiAgICAgICAgd2ViQWNsOiBlZGdlV2ViQWNsLFxuICAgICAgICBsb2dHcm91cE5hbWVTdWZmaXg6IGAke25hbWVQcmVmaXh9LWVkZ2VgLFxuICAgICAgICBwb2xpY3lOYW1lU3VmZml4OiBgJHtuYW1lUHJlZml4fS1lZGdlYCxcbiAgICAgIH0pO1xuICAgIH1cblxuICAgIGNvbnN0IGRpc3RyaWJ1dGlvbiA9IG5ldyBjbG91ZGZyb250LkRpc3RyaWJ1dGlvbih0aGlzLCBcIkRpc3RyaWJ1dGlvblwiLCB7XG4gICAgICBjb21tZW50OiBwcm9wcy5jb21tZW50ID8/IGBBcHBUaGVvcnkgcHJvdGVjdGVkIHB1YmxpYyBBUEkgJHtwdWJsaWNEb21haW5OYW1lc1swXX1gLFxuICAgICAgZGVmYXVsdEJlaGF2aW9yOiB7XG4gICAgICAgIG9yaWdpbixcbiAgICAgICAgdmlld2VyUHJvdG9jb2xQb2xpY3k6IGNsb3VkZnJvbnQuVmlld2VyUHJvdG9jb2xQb2xpY3kuUkVESVJFQ1RfVE9fSFRUUFMsXG4gICAgICAgIGNhY2hlUG9saWN5OiBjbG91ZGZyb250LkNhY2hlUG9saWN5LkNBQ0hJTkdfRElTQUJMRUQsXG4gICAgICAgIG9yaWdpblJlcXVlc3RQb2xpY3k6IGNsb3VkZnJvbnQuT3JpZ2luUmVxdWVzdFBvbGljeS5BTExfVklFV0VSX0VYQ0VQVF9IT1NUX0hFQURFUixcbiAgICAgICAgYWxsb3dlZE1ldGhvZHM6IGNsb3VkZnJvbnQuQWxsb3dlZE1ldGhvZHMuQUxMT1dfQUxMLFxuICAgICAgfSxcbiAgICAgIGRvbWFpbk5hbWVzOiBwdWJsaWNEb21haW5OYW1lcyxcbiAgICAgIGNlcnRpZmljYXRlOiB2aWV3ZXJDZXJ0aWZpY2F0ZSxcbiAgICAgIG1pbmltdW1Qcm90b2NvbFZlcnNpb246IFJFQ09NTUVOREVEX0NMT1VEX0ZST05UX1NFQ1VSSVRZX1BPTElDWSxcbiAgICAgIHdlYkFjbElkOiB0aGlzLmVkZ2VXZWJBY2xBcm4sXG4gICAgfSk7XG4gICAgdGhpcy5kaXN0cmlidXRpb24gPSBkaXN0cmlidXRpb247XG5cbiAgICBmb3IgKGNvbnN0IFtpbmRleCwgbmFtZV0gb2YgcHVibGljRG9tYWluTmFtZXMuZW50cmllcygpKSB7XG4gICAgICBjb25zdCByZWNvcmROYW1lID0gcmVsYXRpdmVSZWNvcmROYW1lKG5hbWUsIHB1YmxpY0hvc3RlZFpvbmUpO1xuICAgICAgY29uc3QgdGFyZ2V0ID0gcm91dGU1My5SZWNvcmRUYXJnZXQuZnJvbUFsaWFzKG5ldyByb3V0ZTUzdGFyZ2V0cy5DbG91ZEZyb250VGFyZ2V0KGRpc3RyaWJ1dGlvbikpO1xuICAgICAgbmV3IHJvdXRlNTMuQVJlY29yZCh0aGlzLCBgUHVibGljQWxpYXNSZWNvcmQke2luZGV4fWAsIHsgem9uZTogcHVibGljSG9zdGVkWm9uZSwgcmVjb3JkTmFtZSwgdGFyZ2V0IH0pO1xuICAgICAgbmV3IHJvdXRlNTMuQWFhYVJlY29yZCh0aGlzLCBgUHVibGljQWxpYXNSZWNvcmRJcHY2JHtpbmRleH1gLCB7IHpvbmU6IHB1YmxpY0hvc3RlZFpvbmUsIHJlY29yZE5hbWUsIHRhcmdldCB9KTtcbiAgICB9XG5cbiAgICBpZiAoa2luZCA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5SRVNUX0FQSSkge1xuICAgICAgLy8gUnVsZSAzOiB0aGUgUkVTVCBzdGFnZSB0YWtlcyBhIFJFR0lPTkFMLXNjb3BlIEFDTCBhbmQgaXRzIGFzc29jaWF0aW9uLFxuICAgICAgLy8gYnVpbHQgZnJvbSB0aGUgc2FtZSBzaGlwcGVkIGJhc2VsaW5lLlxuICAgICAgY29uc3QgcmVnaW9uYWxXZWJBY2wgPSBuZXcgd2FmdjIuQ2ZuV2ViQUNMKHRoaXMsIFwiUmVnaW9uYWxXZWJBY2xcIiwge1xuICAgICAgICBuYW1lOiBgJHtuYW1lUHJlZml4fS1yZWdpb25hbGAsXG4gICAgICAgIHNjb3BlOiBcIlJFR0lPTkFMXCIsXG4gICAgICAgIGRlZmF1bHRBY3Rpb246IHsgYWxsb3c6IHt9IH0sXG4gICAgICAgIHJ1bGVzOiBwcm90ZWN0ZWRBcGlXZWJBY2xSdWxlcyhwcm9wcy5ydWxlQWRkaXRpb25zLCBgJHttZXRyaWNQcmVmaXh9cmVnaW9uYWxgKSxcbiAgICAgICAgdmlzaWJpbGl0eUNvbmZpZzogdmlzaWJpbGl0eShgJHttZXRyaWNQcmVmaXh9cmVnaW9uYWxgKSxcbiAgICAgIH0pO1xuICAgICAgdGhpcy5yZWdpb25hbFdlYkFjbCA9IHJlZ2lvbmFsV2ViQWNsO1xuICAgICAgYXR0YWNoUHJvdGVjdGVkQXBpRGVjaXNpb25Mb2codGhpcywgXCJSZWdpb25hbFdlYkFjbFwiLCB7XG4gICAgICAgIHdlYkFjbDogcmVnaW9uYWxXZWJBY2wsXG4gICAgICAgIGxvZ0dyb3VwTmFtZVN1ZmZpeDogYCR7bmFtZVByZWZpeH0tcmVnaW9uYWxgLFxuICAgICAgICBwb2xpY3lOYW1lU3VmZml4OiBgJHtuYW1lUHJlZml4fS1yZWdpb25hbGAsXG4gICAgICB9KTtcbiAgICAgIHRoaXMucmVnaW9uYWxXYWZBc3NvY2lhdGlvbiA9IG5ldyB3YWZ2Mi5DZm5XZWJBQ0xBc3NvY2lhdGlvbih0aGlzLCBcIlJlZ2lvbmFsV2ViQWNsQXNzb2NpYXRpb25cIiwge1xuICAgICAgICByZXNvdXJjZUFybjogcmVzdEFwaVN0YWdlQXJuKHByb3BzLnJlc3RBcGkgYXMgYXBpZ3cuUmVzdEFwaSwgKHByb3BzLnJlc3RTdGFnZSA/PyAocHJvcHMucmVzdEFwaSBhcyBhcGlndy5SZXN0QXBpKS5kZXBsb3ltZW50U3RhZ2UpIGFzIGFwaWd3LlN0YWdlKSxcbiAgICAgICAgd2ViQWNsQXJuOiByZWdpb25hbFdlYkFjbC5hdHRyQXJuLFxuICAgICAgfSk7XG4gICAgfVxuICB9XG59XG5cbi8qKlxuICogVGhlIGxlZ2l0aW1hdGUtam91cm5leSBidWRnZXQgdGhlIHNoaXBwZWQgYmFzZWxpbmUgaXMgc2l6ZWQgdG8sIHJlLWV4cG9ydGVkXG4gKiBzbyBhIGNvbnN1bWVyIGNhbiByZWFkIHRoZSBjYXAgaXQgaW5oZXJpdHMuXG4gKi9cbmV4cG9ydCBjb25zdCBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfQlVER0VUID0gQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VUO1xuXG5mdW5jdGlvbiB2aXNpYmlsaXR5KG1ldHJpY05hbWU6IHN0cmluZyk6IHdhZnYyLkNmbldlYkFDTC5WaXNpYmlsaXR5Q29uZmlnUHJvcGVydHkge1xuICByZXR1cm4ge1xuICAgIGNsb3VkV2F0Y2hNZXRyaWNzRW5hYmxlZDogdHJ1ZSxcbiAgICBtZXRyaWNOYW1lOiBzYW5pdGl6ZVdhZk1ldHJpY05hbWUobWV0cmljTmFtZSksXG4gICAgc2FtcGxlZFJlcXVlc3RzRW5hYmxlZDogdHJ1ZSxcbiAgfTtcbn1cblxuZnVuY3Rpb24gcmVxdWlyZUNvbnN1bWVyRG9tYWluKGlucHV0OiBzdHJpbmcsIHByb3A6IHN0cmluZywgcm9sZTogc3RyaW5nKTogc3RyaW5nIHtcbiAgY29uc3QgZG9tYWluID0gU3RyaW5nKGlucHV0ID8/IFwiXCIpLnRyaW0oKS5yZXBsYWNlKC9cXC4kLywgXCJcIik7XG4gIGlmICghZG9tYWluKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgJHtwcm9wfTogJHtyb2xlfSBoYXMgbm8gbmFtZWApO1xuICB9XG4gIGlmICgvXFwuZXhlY3V0ZS1hcGlcXC4vaS50ZXN0KGRvbWFpbikpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgJHtwcm9wfSA9ICcke2RvbWFpbn0nOiBhIHJhdyBleGVjdXRlLWFwaSBob3N0IGNhbm5vdCBiZSAke3JvbGV9IGZvciBhbiBBUEkgd2hvc2UgZGVmYXVsdCBlbmRwb2ludCBpcyBkaXNhYmxlZCDigJQgc3VjaCBhIGhvc3QgYW5zd2VycyA0MDQgb24gZXZlcnkgcm91dGUsIGFuZCB0aGUgb3JpZ2luIGlzIHRoZSBBUEkgR2F0ZXdheSBjdXN0b20gZG9tYWluIGluc3RlYWQgKHJ1bGUgMilgLFxuICAgICk7XG4gIH1cbiAgaWYgKC8oXnxcXC4pYW1hem9uYXdzXFwuY29tJC9pLnRlc3QoZG9tYWluKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyAke3Byb3B9ID0gJyR7ZG9tYWlufSc6ICR7cm9sZX0gbXVzdCBiZSBhIGRvbWFpbiB0aGUgY29uc3VtZXIgY29udHJvbHMsIG5vdCBhbiBBV1Mtb3duZWQgaG9zdG5hbWVgLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIGRvbWFpbjtcbn1cblxuZnVuY3Rpb24gcmVxdWlyZVB1YmxpY0RvbWFpbk5hbWVzKGlucHV0OiBzdHJpbmdbXSwgb3JpZ2luRG9tYWluTmFtZTogc3RyaW5nKTogc3RyaW5nW10ge1xuICBjb25zdCBuYW1lcyA9IChpbnB1dCA/PyBbXSkubWFwKCh2YWx1ZSkgPT4gcmVxdWlyZUNvbnN1bWVyRG9tYWluKHZhbHVlLCBcInByb3BzLnB1YmxpY0RvbWFpbk5hbWVzXCIsIFwiYSBwdWJsaWMgdmlld2VyIGRvbWFpblwiKSk7XG4gIGlmIChuYW1lcy5sZW5ndGggPT09IDApIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBcIkFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5wdWJsaWNEb21haW5OYW1lczogYSBkaXN0cmlidXRpb24gd2l0aCBubyBhbGlhcyBhbnN3ZXJzIG9ubHkgaXRzIGNsb3VkZnJvbnQubmV0IG5hbWUsIHdoaWNoIHRoZSBlZGdlIHdlYiBBQ0wgZG9lcyBub3QgZnJvbnQgdGhlIEFQSSBmb3JcIixcbiAgICApO1xuICB9XG4gIGNvbnN0IHNlZW4gPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgZm9yIChjb25zdCBuYW1lIG9mIG5hbWVzKSB7XG4gICAgaWYgKG5hbWUgPT09IG9yaWdpbkRvbWFpbk5hbWUpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHB1YmxpY0RvbWFpbk5hbWVzID0gJyR7bmFtZX0nOiBpdCBpcyBhbHNvIHByb3BzLm9yaWdpbkRvbWFpbk5hbWUsIGFuZCB0aGUgcHVibGljIGFsaWFzIGFuZCB0aGUgb3JpZ2luIHdvdWxkIGJlIHRoZSBzYW1lIG5hbWVgLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKHNlZW4uaGFzKG5hbWUpKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHRoZSBkdXBsaWNhdGUgcHVibGljIGRvbWFpbiAnJHtuYW1lfSdgKTtcbiAgICB9XG4gICAgc2Vlbi5hZGQobmFtZSk7XG4gIH1cbiAgcmV0dXJuIG5hbWVzO1xufVxuXG4vLyBUaGUgc2hhcGUgb2YgYSBXQUZ2MiB3ZWIgQUNMIEFSTiwgZ3JvdXAgYnkgZ3JvdXA6IHRoZSBwYXJ0aXRpb24sIHRoZSBzZXJ2aWNlLFxuLy8gdGhlIHJlZ2lvbiwgdGhlIGFjY291bnQgYW5kIHRoZSByZXNvdXJjZSDigJQgd2hvc2UgZmlyc3Qgc2VnbWVudCBpcyB0aGUgQUNMJ3Ncbi8vIHNjb3BlLiBBbmNob3JlZCBhdCBib3RoIGVuZHMgYW5kIG1hdGNoZWQgYXMgYSB3aG9sZSwgc28gYSB2YWx1ZSB0aGF0IG1lcmVseVxuLy8gY29udGFpbnMgYSBzY29wZSB3b3JkIHNvbWV3aGVyZSBpbiBpdHMgbmFtZSwgcGF0aCBvciBhY2NvdW50IGNhbm5vdCBwYXNzIGZvciBhblxuLy8gQVJOIG9mIHRoYXQgc2NvcGUuXG5jb25zdCBXQUZWMl9XRUJfQUNMX0FSTiA9XG4gIC9eYXJuOihhd3N8YXdzLWNufGF3cy11cy1nb3YpOndhZnYyOihbYS16MC05LV0rKTooXFxkezEyfSk6KGdsb2JhbHxyZWdpb25hbClcXC93ZWJhY2xcXC8oW0EtWmEtejAtOV8tXSspXFwvKFswLTlBLVphLXotXSspJC87XG5cbmZ1bmN0aW9uIHJlZnVzZVJlZ2lvbmFsRWRnZVdlYkFjbEFybihhcm46IHN0cmluZywgb3JpZ2luRG9tYWluTmFtZTogc3RyaW5nKTogdm9pZCB7XG4gIGNvbnN0IHZhbHVlID0gU3RyaW5nKGFybiA/PyBcIlwiKS50cmltKCk7XG4gIGlmICghdmFsdWUpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgYW4gZW1wdHkgcHJvcHMuZWRnZVdlYkFjbEFybiAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IG9taXQgdGhlIHByb3AgdG8gaGF2ZSB0aGUgY29uc3RydWN0IGNyZWF0ZSB0aGUgQ0xPVURGUk9OVC1zY29wZSBBQ0xgLFxuICAgICk7XG4gIH1cbiAgY29uc3QgcGFyc2VkID0gV0FGVjJfV0VCX0FDTF9BUk4uZXhlYyh2YWx1ZSk7XG4gIGlmIChwYXJzZWQgPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMuZWRnZVdlYkFjbEFybiA9ICcke3ZhbHVlfScgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBpdCBpcyBub3QgYSBXQUZ2MiB3ZWIgQUNMIEFSTiwgYW5kIGEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24ncyB3ZWIgQUNMIGlzIG9uZSDigJQgYXJuOjxwYXJ0aXRpb24+OndhZnYyOnVzLWVhc3QtMTo8YWNjb3VudD46Z2xvYmFsL3dlYmFjbC88bmFtZT4vPGlkPiAocnVsZSAzKWAsXG4gICAgKTtcbiAgfVxuICBjb25zdCByZWdpb24gPSBwYXJzZWRbMl07XG4gIGNvbnN0IHNjb3BlID0gcGFyc2VkWzRdO1xuICBpZiAoc2NvcGUgIT09IFwiZ2xvYmFsXCIpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMuZWRnZVdlYkFjbEFybiA9ICcke3ZhbHVlfScgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiBpdCBpcyBhIFJFR0lPTkFMLXNjb3BlIHdlYiBBQ0wsIGFuZCBhIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9uIHRha2VzIGEgQ0xPVURGUk9OVC1zY29wZSBvbmUgKHJ1bGUgMylgLFxuICAgICk7XG4gIH1cbiAgaWYgKHJlZ2lvbiAhPT0gXCJ1cy1lYXN0LTFcIikge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5lZGdlV2ViQWNsQXJuID0gJyR7dmFsdWV9JyAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IGEgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIEFSTiBuYW1lcyB0aGUgdXMtZWFzdC0xIHJlZ2lvbiB0aGUgQUNMIGxpdmVzIGluLCBhbmQgdGhpcyBBUk4gbmFtZXMgJHtyZWdpb259IChydWxlIDMpYCxcbiAgICApO1xuICB9XG59XG5cbi8vIFRoZSByZWdpb24gaXMgc2V0dGxlZCBiZWZvcmUgdGhpcyBydW5zOiByZXF1aXJlVXNFYXN0T25lIHJlZnVzZXMgYW55IHN0YWNrIHRoYXRcbi8vIHN5bnRoZXNpemVzIGZvciBhIHJlZ2lvbiBvdGhlciB0aGFuIHVzLWVhc3QtMSwgc28gYSBjZXJ0aWZpY2F0ZSBhdXRob3JlZCBoZXJlXG4vLyBpcyBhbHdheXMgb25lIHRoZSBkaXN0cmlidXRpb24gY2FuIHByZXNlbnQuXG5mdW5jdGlvbiBjcmVhdGVWaWV3ZXJDZXJ0aWZpY2F0ZShcbiAgc2NvcGU6IENvbnN0cnVjdCxcbiAgcHVibGljRG9tYWluTmFtZXM6IHN0cmluZ1tdLFxuICB6b25lOiByb3V0ZTUzLklIb3N0ZWRab25lLFxuKTogYWNtLklDZXJ0aWZpY2F0ZSB7XG4gIHJldHVybiBuZXcgQXBwVGhlb3J5Q2VydGlmaWNhdGUoc2NvcGUsIFwiVmlld2VyQ2VydGlmaWNhdGVcIiwge1xuICAgIGRvbWFpbk5hbWU6IHB1YmxpY0RvbWFpbk5hbWVzWzBdLFxuICAgIHN1YmplY3RBbHRlcm5hdGl2ZU5hbWVzOiBwdWJsaWNEb21haW5OYW1lcy5sZW5ndGggPiAxID8gcHVibGljRG9tYWluTmFtZXMuc2xpY2UoMSkgOiB1bmRlZmluZWQsXG4gICAgaG9zdGVkWm9uZTogem9uZSxcbiAgfSkuY2VydGlmaWNhdGU7XG59XG5cbi8vIEEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24ncyBDTE9VREZST05ULXNjb3BlIHdlYiBBQ0wgYW5kIGl0cyB2aWV3ZXIgY2VydGlmaWNhdGVcbi8vIGJvdGggbGl2ZSBpbiB1cy1lYXN0LTEsIGFuZCB0aGlzIGNvbnN0cnVjdCBhdXRob3JzIHRoZSBkaXN0cmlidXRpb24sIHNvIHRoZVxuLy8gd2hvbGUgY29uc3RydWN0IGlzIHVzLWVhc3QtMSBvbmx5LiBUaGUgcmVmdXNhbCBpcyBzdGF0ZWQgb25jZSwgd2l0aCB0aGUgcmVhc29uXG4vLyBhbmQgdGhlIHJlZ2lvbiwgYW5kIGl0IGhvbGRzIHdoYXRldmVyIHRoZSBjb25zdW1lciBzdXBwbGllZDogYW4gZWFybGllciBtZXNzYWdlXG4vLyBjbGFpbWVkIHRoZSBjb25zdHJ1Y3QgXCJyZXF1aXJlcyBwcm9wcy52aWV3ZXJDZXJ0aWZpY2F0ZVwiIGZvciBhIHN0YWNrIHRoZVxuLy8gY29uc3RydWN0IHJlZnVzZXMgYW55d2F5LCBhbmQgYW5vdGhlciBuYW1lZCB0aGUgZWRnZSBBQ0wgYXMgdGhlIHRoaW5nIHRoYXQgaGFkXG4vLyB0byBiZSBhdXRob3JlZCBpbiB1cy1lYXN0LTEgd2hlbiB0aGUgY29uc3VtZXIgaGFkIHN1cHBsaWVkIGFuIEFSTiBpbnN0ZWFkLlxuZnVuY3Rpb24gcmVxdWlyZVVzRWFzdE9uZShzY29wZTogQ29uc3RydWN0LCBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmcpOiB2b2lkIHtcbiAgY29uc3QgcmVnaW9uID0gU3RhY2sub2Yoc2NvcGUpLnJlZ2lvbjtcbiAgaWYgKFRva2VuLmlzVW5yZXNvbHZlZChyZWdpb24pKSByZXR1cm47XG4gIGlmIChTdHJpbmcocmVnaW9uKSAhPT0gXCJ1cy1lYXN0LTFcIikge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBhIHN0YWNrIHRoYXQgc3ludGhlc2l6ZXMgZm9yICR7U3RyaW5nKHJlZ2lvbil9ICgke29yaWdpbkRvbWFpbk5hbWV9KTogdGhlIGNvbnN0cnVjdCBpcyB1cy1lYXN0LTEgb25seSwgYmVjYXVzZSBhIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9uJ3MgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIGFuZCBpdHMgdmlld2VyIGNlcnRpZmljYXRlIGJvdGggbGl2ZSBpbiB1cy1lYXN0LTEuIFN1cHBseWluZyBwcm9wcy52aWV3ZXJDZXJ0aWZpY2F0ZSBvciBwcm9wcy5lZGdlV2ViQWNsQXJuIGRvZXMgbm90IGNoYW5nZSB0aGF0IOKAlCBkZXBsb3kgdGhlIHN0YWNrIGluIHVzLWVhc3QtMWAsXG4gICAgKTtcbiAgfVxufVxuXG5mdW5jdGlvbiByZXF1aXJlRGVmYXVsdENoaWxkKGFwaTogdW5rbm93biwgcmVzb3VyY2VUeXBlOiBzdHJpbmcsIHByb3A6IHN0cmluZyk6IENmblJlc291cmNlIHtcbiAgY29uc3QgY2hpbGQgPSAoYXBpIGFzIHsgbm9kZT86IHsgZGVmYXVsdENoaWxkPzogeyBjZm5SZXNvdXJjZVR5cGU/OiBzdHJpbmcgfSB9IH0pPy5ub2RlPy5kZWZhdWx0Q2hpbGQ7XG4gIGlmICghY2hpbGQgfHwgY2hpbGQuY2ZuUmVzb3VyY2VUeXBlICE9PSByZXNvdXJjZVR5cGUpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzICR7cHJvcH0gdG8gcmVzb2x2ZSB0byBhbiAke3Jlc291cmNlVHlwZX06IHRoZSBkZWZhdWx0IGVuZHBvaW50IGNhbiBvbmx5IGJlIGRpc2FibGVkIG9uIHRoYXQgcmVzb3VyY2UsIHNvIHRoZSBjb25zdHJ1Y3QgcmVmdXNlcyB0byBzeW50aGVzaXplIGEgc3RhZ2Ugd2hvc2UgZGlyZWN0IG9yaWdpbiB3b3VsZCBxdWlldGx5IHN0YXkgb3BlbmAsXG4gICAgKTtcbiAgfVxuICByZXR1cm4gY2hpbGQgYXMgQ2ZuUmVzb3VyY2U7XG59XG5cbi8qKlxuICogRXN0YWJsaXNoIGBEaXNhYmxlRXhlY3V0ZUFwaUVuZHBvaW50OiB0cnVlYCBvbiB0aGUgQVBJJ3Mgb3duIENsb3VkRm9ybWF0aW9uXG4gKiByZXNvdXJjZSwgYW5kIHByb3ZlIGF0IHN5bnRoZXNpcyB0aGF0IHRoZSBlbWl0dGVkIHRlbXBsYXRlIHN0aWxsIGNhcnJpZXMgaXQuXG4gKlxuICogVGhlIHdyaXRlIGlzIGBhZGRQcm9wZXJ0eU92ZXJyaWRlYDogdGhlIEFQSSBiZWxvbmdzIHRvIHRoZSBjb25zdW1lciwgc28gaXRcbiAqIHdhcyBjb25zdHJ1Y3RlZCDigJQgYW5kIGl0cyBMMSBidWlsdCDigJQgYmVmb3JlIHRoaXMgY29uc3RydWN0IHJhbiwgd2hpY2ggbWFrZXNcbiAqIHRoZSBvdmVycmlkZSB0aGUgb25lIHdyaXRlIHRoYXQgcmVhY2hlcyB0aGUgdGVtcGxhdGUgcmVnYXJkbGVzcyBvZiB3aGVuIHRoZVxuICogTDEgY2FwdHVyZWQgaXRzIHByb3BlcnRpZXMuIGBBcHBUaGVvcnlNY3BTZXJ2ZXJgJ3MgYXR0YWNoLW1vZGUgcHJvb2YgYW5kIHRoaXNcbiAqIGNvbnN0cnVjdCBib3RoIHJlYWQgdGhlIHBvc3R1cmUgYmFjayB0aHJvdWdoIGBhcGlEZWZhdWx0RW5kcG9pbnRQb3N0dXJlYCwgc29cbiAqIHRoZSBwcm9vZiByZWNvZ25pc2VzIHRoaXMgd3JpdGUgYXMgdGhlIHBvc3R1cmUgaXQgaXMuXG4gKlxuICogVGhlIHByb29mIGlzIGhlcmUgYXMgd2VsbCBhcyBpbiB0aGUgY29uc3VtZXIncyBvd24gY29uc3RydWN0IGJlY2F1c2UgdGhlXG4gKiBjb25zdHJ1Y3QncyBwcm9taXNlIGlzIGEgcHJvcGVydHkgb2YgdGhlIGVtaXR0ZWQgdGVtcGxhdGU6IGEgbGF0ZXJcbiAqIGBhZGRQcm9wZXJ0eURlbGV0aW9uT3ZlcnJpZGVgL2BhZGRQcm9wZXJ0eU92ZXJyaWRlYCB0aGF0IHJlb3BlbnMgdGhlIGRlZmF1bHRcbiAqIGVuZHBvaW50IGZhaWxzIHN5bnRoZXNpcyBieSBuYW1lIGluc3RlYWQgb2YgbGVhdmluZyBhIFwicHJvdGVjdGVkXCIgQVBJIHdob3NlXG4gKiBkaXJlY3Qgb3JpZ2luIGFuc3dlcnMuXG4gKi9cbmZ1bmN0aW9uIGVzdGFibGlzaERlZmF1bHRFbmRwb2ludFBvc3R1cmUoXG4gIHNjb3BlOiBDb25zdHJ1Y3QsXG4gIGNmbkFwaTogQ2ZuUmVzb3VyY2UsXG4gIG9yaWdpbkRvbWFpbk5hbWU6IHN0cmluZyxcbik6IHZvaWQge1xuICBjZm5BcGkuYWRkUHJvcGVydHlPdmVycmlkZShBUElfREVGQVVMVF9FTkRQT0lOVF9QUk9QRVJUWSwgdHJ1ZSk7XG4gIGNvbnN0IHN0YWNrID0gU3RhY2sub2Yoc2NvcGUpO1xuICBzdGFjay5ub2RlLmFkZFZhbGlkYXRpb24oe1xuICAgIHZhbGlkYXRlOiAoKSA9PiB7XG4gICAgICBjb25zdCBwb3N0dXJlID0gYXBpRGVmYXVsdEVuZHBvaW50UG9zdHVyZShzY29wZSwgY2ZuQXBpKTtcbiAgICAgIGlmIChwb3N0dXJlLmRpc2FibGVkKSByZXR1cm4gW107XG4gICAgICByZXR1cm4gW1xuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzICR7Y2ZuQXBpLm5vZGUucGF0aH0gdG8ga2VlcCAke0FQSV9ERUZBVUxUX0VORFBPSU5UX1BST1BFUlRZfT10cnVlICgke29yaWdpbkRvbWFpbk5hbWV9KTogJHtkZXNjcmliZUFwaURlZmF1bHRFbmRwb2ludFBvc3R1cmUocG9zdHVyZSl9LCBzbyB0aGUgZGVmYXVsdCBleGVjdXRlLWFwaSBlbmRwb2ludCB3b3VsZCBhbnN3ZXIgYmVzaWRlIHRoZSBjdXN0b20gZG9tYWluYCxcbiAgICAgIF07XG4gICAgfSxcbiAgfSk7XG59XG5cbmZ1bmN0aW9uIHJlbGF0aXZlUmVjb3JkTmFtZShkb21haW5OYW1lOiBzdHJpbmcsIHpvbmU6IHJvdXRlNTMuSUhvc3RlZFpvbmUpOiBzdHJpbmcge1xuICBjb25zdCBmcWRuID0gU3RyaW5nKGRvbWFpbk5hbWUgPz8gXCJcIikudHJpbSgpLnJlcGxhY2UoL1xcLiQvLCBcIlwiKTtcbiAgY29uc3Qgem9uZU5hbWUgPSBTdHJpbmcoem9uZS56b25lTmFtZSA/PyBcIlwiKS50cmltKCkucmVwbGFjZSgvXFwuJC8sIFwiXCIpO1xuICBpZiAoIXpvbmVOYW1lKSByZXR1cm4gZnFkbjtcbiAgaWYgKGZxZG4gPT09IHpvbmVOYW1lKSByZXR1cm4gXCJcIjtcbiAgY29uc3Qgc3VmZml4ID0gYC4ke3pvbmVOYW1lfWA7XG4gIGlmIChmcWRuLmVuZHNXaXRoKHN1ZmZpeCkpIHJldHVybiBmcWRuLnNsaWNlKDAsIC1zdWZmaXgubGVuZ3RoKTtcbiAgcmV0dXJuIGZxZG47XG59XG4iXX0=