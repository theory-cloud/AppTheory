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
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryProtectedPublicApi", version: "7.12.0-rc.1" };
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJvdGVjdGVkLXB1YmxpYy1hcGkuanMiLCJzb3VyY2VzIjpbInByb3RlY3RlZC1wdWJsaWMtYXBpLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBMkM7QUFHM0MsTUFBWSxLQUFLLHVEQUFtQztBQUVwRCxNQUFZLFVBQVUsdURBQW1DO0FBQ3pELE1BQVksT0FBTywrREFBMkM7QUFDOUQsTUFBWSxPQUFPLG9EQUFnQztBQUNuRCxNQUFZLGNBQWMsNERBQXdDO0FBQ2xFLE1BQVksS0FBSyxrREFBOEI7QUFDL0MsMkNBQXVDO0FBRXZDLDZDQUFrRDtBQUNsRCwrQ0FBcUQ7QUFDckQseUZBSWdEO0FBQ2hELHFGQUFxRjtBQUNyRix5REFBeUQ7QUFDekQsK0RBQTBIO0FBQzFILDZFQVFzQztBQUV0Qzs7R0FFRztBQUNILElBQVkseUJBU1g7QUFURCxXQUFZLHlCQUF5QjtJQUNuQzs7T0FFRztJQUNILGtEQUFxQixDQUFBO0lBQ3JCOztPQUVHO0lBQ0gsa0RBQXFCLENBQUE7QUFDdkIsQ0FBQyxFQVRXLHlCQUF5QixhQUF6Qix5QkFBeUIsR0FBekIseUJBQXlCLFFBU3BDO0FBdUpEOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0F3Qkc7QUFDSCxpQ0FBeUMsU0FBUSxzQkFBUzs7SUFDeEQ7O09BRUc7SUFDYSxZQUFZLENBQTBCO0lBQ3REOzs7T0FHRztJQUNhLGFBQWEsQ0FBc0I7SUFDbkQ7OztPQUdHO0lBQ2EsYUFBYSxDQUFvQjtJQUNqRDs7T0FFRztJQUNhLGdCQUFnQixDQUFTO0lBQ3pDOzs7T0FHRztJQUNhLFVBQVUsQ0FBbUI7SUFDN0M7O09BRUc7SUFDYSxhQUFhLENBQVM7SUFDdEM7OztPQUdHO0lBQ2EsY0FBYyxDQUFtQjtJQUNqRDs7T0FFRztJQUNhLHNCQUFzQixDQUE4QjtJQUVwRTs7Ozs7OztPQU9HO0lBQ0ksTUFBTSxDQUFDLGFBQWE7UUFDekIsMkVBQTJFO1FBQzNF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Q0FBQyxDQUFDLElBQUksRUFBRSxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUM7SUFDaEUsTUFBTSxRQUFRLEdBQUcsTUFBTSxDQUFDLElBQUksQ0FBQyxRQUFRLElBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztJQUN2RSxJQUFJLENBQUMsUUFBUTtRQUFFLE9BQU8sSUFBSSxDQUFDO0lBQzNCLElBQUksSUFBSSxLQUFLLFFBQVE7UUFBRSxPQUFPLEVBQUUsQ0FBQztJQUNqQyxNQUFNLE1BQU0sR0FBRyxJQUFJLFFBQVEsRUFBRSxDQUFDO0lBQzlCLElBQUksSUFBSSxDQUFDLFFBQVEsQ0FBQyxNQUFNLENBQUM7UUFBRSxPQUFPLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQyxFQUFFLENBQUMsTUFBTSxDQUFDLE1BQU0sQ0FBQyxDQUFDO0lBQ2hFLE9BQU8sSUFBSSxDQUFDO0FBQ2QsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IFN0YWNrLCBUb2tlbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0IHR5cGUgeyBDZm5SZXNvdXJjZSB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgYWNtIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2VydGlmaWNhdGVtYW5hZ2VyXCI7XG5pbXBvcnQgKiBhcyBhcGlndyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWFwaWdhdGV3YXlcIjtcbmltcG9ydCAqIGFzIGFwaWd3djIgZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5djJcIjtcbmltcG9ydCAqIGFzIGNsb3VkZnJvbnQgZnJvbSBcImF3cy1jZGstbGliL2F3cy1jbG91ZGZyb250XCI7XG5pbXBvcnQgKiBhcyBvcmlnaW5zIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2xvdWRmcm9udC1vcmlnaW5zXCI7XG5pbXBvcnQgKiBhcyByb3V0ZTUzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtcm91dGU1M1wiO1xuaW1wb3J0ICogYXMgcm91dGU1M3RhcmdldHMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1yb3V0ZTUzLXRhcmdldHNcIjtcbmltcG9ydCAqIGFzIHdhZnYyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtd2FmdjJcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbmltcG9ydCB7IEFwcFRoZW9yeUFwaURvbWFpbiB9IGZyb20gXCIuL2FwaS1kb21haW5cIjtcbmltcG9ydCB7IEFwcFRoZW9yeUNlcnRpZmljYXRlIH0gZnJvbSBcIi4vY2VydGlmaWNhdGVcIjtcbmltcG9ydCB7XG4gIEFQSV9ERUZBVUxUX0VORFBPSU5UX1BST1BFUlRZLFxuICBhcGlEZWZhdWx0RW5kcG9pbnRQb3N0dXJlLFxuICBkZXNjcmliZUFwaURlZmF1bHRFbmRwb2ludFBvc3R1cmUsXG59IGZyb20gXCIuL3ByaXZhdGUvYXBpLWRlZmF1bHQtZW5kcG9pbnQtcG9zdHVyZVwiO1xuaW1wb3J0IHsgYXR0YWNoUHJvdGVjdGVkQXBpRGVjaXNpb25Mb2cgfSBmcm9tIFwiLi9wcml2YXRlL3Byb3RlY3RlZC1hcGktZGVjaXNpb24tbG9nXCI7XG5pbXBvcnQgeyByZXN0QXBpU3RhZ2VBcm4gfSBmcm9tIFwiLi9wcml2YXRlL3Jlc3QtYXBpLXdhZlwiO1xuaW1wb3J0IHsgUkVDT01NRU5ERURfQ0xPVURfRlJPTlRfU0VDVVJJVFlfUE9MSUNZLCBSRUNPTU1FTkRFRF9IVFRQX0FQSV9TRUNVUklUWV9QT0xJQ1kgfSBmcm9tIFwiLi9wcml2YXRlL3NlY3VyZS1kZWZhdWx0c1wiO1xuaW1wb3J0IHtcbiAgQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VULFxuICBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfUlVMRV9CQVNFTElORSxcbiAgQXBwVGhlb3J5UHJvdGVjdGVkQXBpQmFzZWxpbmVSdWxlLFxuICBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlMZWdpdGltYXRlSm91cm5leUJ1ZGdldCxcbiAgQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFkZGl0aW9uLFxuICBwcm90ZWN0ZWRBcGlXZWJBY2xSdWxlcyxcbiAgc2FuaXRpemVXYWZNZXRyaWNOYW1lLFxufSBmcm9tIFwiLi9wcm90ZWN0ZWQtcHVibGljLWFwaS1ydWxlc1wiO1xuXG4vKipcbiAqIFdoaWNoIEFQSSBHYXRld2F5IEFQSSB0aGUgcHJvdGVjdGVkIHB1YmxpYyBBUEkgZnJvbnRzLlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kIHtcbiAgLyoqXG4gICAqIEFuIEFQSSBHYXRld2F5IHYyIEhUVFAgQVBJLlxuICAgKi9cbiAgSFRUUF9BUEkgPSBcIkhUVFBfQVBJXCIsXG4gIC8qKlxuICAgKiBBbiBBUEkgR2F0ZXdheSB2MSBSRVNUIEFQSS5cbiAgICovXG4gIFJFU1RfQVBJID0gXCJSRVNUX0FQSVwiLFxufVxuXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaVByb3BzIHtcbiAgLyoqXG4gICAqIFdoaWNoIEFQSSB0aGlzIGNvbnN0cnVjdCBwcm90ZWN0cy4gUmVxdWlyZWQ6IHRoZSB0d28ga2luZHMgdGFrZSBkaWZmZXJlbnRcbiAgICogQVdTIHNoYXBlcywgc28gYW4gdW5zdGF0ZWQga2luZCBjYW5ub3QgYmUgaW5mZXJyZWQgc2FmZWx5LlxuICAgKi9cbiAgcmVhZG9ubHkgYXBpS2luZDogQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZDtcblxuICAvKipcbiAgICogVGhlIEhUVFAgQVBJIChBUEkgR2F0ZXdheSB2MikgdG8gcHJvdGVjdC4gUmVxdWlyZWQgd2hlbiBgYXBpS2luZGAgaXNcbiAgICogYEhUVFBfQVBJYC5cbiAgICpcbiAgICogVGhlIGNvbnN0cnVjdCBzZXRzIGBEaXNhYmxlRXhlY3V0ZUFwaUVuZHBvaW50OiB0cnVlYCBvbiB0aGUgQVBJJ3NcbiAgICogYEFXUzo6QXBpR2F0ZXdheVYyOjpBcGlgIGFzIGEgcHJvcGVydHkgb3ZlcnJpZGUg4oCUIHRoZSBBUEkgaXMgYWxyZWFkeVxuICAgKiBjb25zdHJ1Y3RlZCB3aGVuIHRoZSBjb25zdHJ1Y3QgcnVucyDigJQgYW5kIHByb3ZlcyB0aGUgZW1pdHRlZCB0ZW1wbGF0ZVxuICAgKiBjYXJyaWVzIGl0IGF0IHN5bnRoZXNpcywgc28gdGhlIEFQSSdzIGBleGVjdXRlLWFwaWAgZGVmYXVsdCBlbmRwb2ludCBpcyBvZmZcbiAgICogYW5kIHRoZSBBUEkgYW5zd2VycyBvbmx5IGl0cyBjdXN0b20gZG9tYWluLiBgQXBwVGhlb3J5TWNwU2VydmVyYCdzXG4gICAqIGF0dGFjaC1tb2RlIGBvcmlnaW5SZWFjaGFiaWxpdHk6IERJU0FCTEVEYCBwcm9vZiByZWFkcyB0aGUgc2FtZSBlbWl0dGVkXG4gICAqIHByb3BlcnR5LCBzbyBhIGNvbnN1bWVyIGNvbXBvc2VzIHRoZSB0d28gd2l0aCBub3RoaW5nIG9mIGl0cyBvd24uXG4gICAqL1xuICByZWFkb25seSBodHRwQXBpPzogYXBpZ3d2Mi5JSHR0cEFwaTtcblxuICAvKipcbiAgICogVGhlIEhUVFAgQVBJIHN0YWdlIHRoZSBjdXN0b20tZG9tYWluIG1hcHBpbmcgdGFyZ2V0cy5cbiAgICogQGRlZmF1bHQgdGhlIEhUVFAgQVBJJ3MgZGVmYXVsdCBzdGFnZVxuICAgKi9cbiAgcmVhZG9ubHkgaHR0cFN0YWdlPzogYXBpZ3d2Mi5JU3RhZ2U7XG5cbiAgLyoqXG4gICAqIFRoZSBSRVNUIEFQSSAoQVBJIEdhdGV3YXkgdjEpIHRvIHByb3RlY3QuIFJlcXVpcmVkIHdoZW4gYGFwaUtpbmRgIGlzXG4gICAqIGBSRVNUX0FQSWAuXG4gICAqXG4gICAqIFRoZSBjb25zdHJ1Y3Qgc2V0cyBgRGlzYWJsZUV4ZWN1dGVBcGlFbmRwb2ludDogdHJ1ZWAgb24gdGhlIEFQSSdzXG4gICAqIGBBV1M6OkFwaUdhdGV3YXk6OlJlc3RBcGlgIGFzIGEgcHJvcGVydHkgb3ZlcnJpZGUgYW5kIHByb3ZlcyB0aGUgZW1pdHRlZFxuICAgKiB0ZW1wbGF0ZSBjYXJyaWVzIGl0IGF0IHN5bnRoZXNpcy5cbiAgICovXG4gIHJlYWRvbmx5IHJlc3RBcGk/OiBhcGlndy5SZXN0QXBpO1xuXG4gIC8qKlxuICAgKiBUaGUgUkVTVCBBUEkgc3RhZ2UgdGhlIGJhc2UtcGF0aCBtYXBwaW5nIHRhcmdldHMuXG4gICAqIEBkZWZhdWx0IHRoZSBSRVNUIEFQSSdzIGRlcGxveW1lbnQgc3RhZ2VcbiAgICovXG4gIHJlYWRvbmx5IHJlc3RTdGFnZT86IGFwaWd3LlN0YWdlO1xuXG4gIC8qKlxuICAgKiBUaGUgQVBJIEdhdGV3YXkgY3VzdG9tIGRvbWFpbiBuYW1lIOKAlCBhbmQgdGhlIENsb3VkRnJvbnQgb3JpZ2luIGhvc3QuXG4gICAqXG4gICAqIFRoaXMgaXMgdGhlIG5hbWUgdGhlIEFQSSBhbnN3ZXJzIG9uIGFuZCB0aGUgbmFtZSBDbG91ZEZyb250IGNhbGxzLiBJdCBtdXN0XG4gICAqIGJlIGEgZG9tYWluIHRoZSBjb25zdW1lciBjb250cm9sczsgYSByYXcgYGV4ZWN1dGUtYXBpYCBob3N0IGlzIHJlZnVzZWQgYXRcbiAgICogc3ludGhlc2lzLlxuICAgKi9cbiAgcmVhZG9ubHkgb3JpZ2luRG9tYWluTmFtZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgaG9zdGVkIHpvbmUgdGhhdCBob2xkcyB0aGUgb3JpZ2luIGRvbWFpbidzIHJlY29yZCBvbnRvIEFQSSBHYXRld2F5LlxuICAgKi9cbiAgcmVhZG9ubHkgb3JpZ2luSG9zdGVkWm9uZTogcm91dGU1My5JSG9zdGVkWm9uZTtcblxuICAvKipcbiAgICogVGhlIHB1YmxpYyBkb21haW4gbmFtZXMgdmlld2VycyB1c2Ug4oCUIHRoZSBkaXN0cmlidXRpb24ncyBhbGlhc2VzLlxuICAgKi9cbiAgcmVhZG9ubHkgcHVibGljRG9tYWluTmFtZXM6IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBUaGUgaG9zdGVkIHpvbmUgdGhhdCBob2xkcyB0aGUgcHVibGljIGFsaWFzZXMuXG4gICAqIEBkZWZhdWx0IHByb3BzLm9yaWdpbkhvc3RlZFpvbmVcbiAgICovXG4gIHJlYWRvbmx5IHB1YmxpY0hvc3RlZFpvbmU/OiByb3V0ZTUzLklIb3N0ZWRab25lO1xuXG4gIC8qKlxuICAgKiBUaGUgcmVnaW9uYWwgY2VydGlmaWNhdGUgdGhlIEFQSSBjdXN0b20gZG9tYWluIHByZXNlbnRzLCBjb3ZlcmluZ1xuICAgKiBgb3JpZ2luRG9tYWluTmFtZWAuXG4gICAqXG4gICAqIEBkZWZhdWx0IHRoZSBjb25zdHJ1Y3QgY3JlYXRlcyBvbmUgYW5kIHZhbGlkYXRlcyBpdCBieSBETlMgaW5cbiAgICogYHByb3BzLm9yaWdpbkhvc3RlZFpvbmVgXG4gICAqL1xuICByZWFkb25seSBvcmlnaW5DZXJ0aWZpY2F0ZT86IGFjbS5JQ2VydGlmaWNhdGU7XG5cbiAgLyoqXG4gICAqIFRoZSBgdXMtZWFzdC0xYCBjZXJ0aWZpY2F0ZSB0aGUgZGlzdHJpYnV0aW9uIHByZXNlbnRzIHRvIHZpZXdlcnMsIGNvdmVyaW5nXG4gICAqIGBwcm9wcy5wdWJsaWNEb21haW5OYW1lc2AuXG4gICAqXG4gICAqIEEgQ2xvdWRGcm9udCB2aWV3ZXIgY2VydGlmaWNhdGUgbGl2ZXMgaW4gYHVzLWVhc3QtMWAsIGFuZCB0aGlzIGNvbnN0cnVjdFxuICAgKiBzeW50aGVzaXplcyBmb3IgYHVzLWVhc3QtMWAgb25seTogYSBzdGFjayBpbiBhbnkgb3RoZXIgcmVnaW9uIGlzIHJlZnVzZWQgYXRcbiAgICogc3ludGhlc2lzIHdoZXRoZXIgb3Igbm90IHRoaXMgcHJvcCBpcyBzdXBwbGllZCwgYmVjYXVzZSB0aGUgQ0xPVURGUk9OVC1zY29wZVxuICAgKiB3ZWIgQUNMIHRoZSBkaXN0cmlidXRpb24gdGFrZXMgbGl2ZXMgaW4gYHVzLWVhc3QtMWAgdG9vLiBTdXBwbHlpbmcgYVxuICAgKiBjZXJ0aWZpY2F0ZSBjaG9vc2VzIHRoZSBjZXJ0aWZpY2F0ZTsgaXQgZG9lcyBub3QgbWFrZSBhbm90aGVyIHJlZ2lvbiB2aWFibGUuXG4gICAqXG4gICAqIEBkZWZhdWx0IHRoZSBjb25zdHJ1Y3QgY3JlYXRlcyBvbmUgYW5kIHZhbGlkYXRlcyBpdCBieSBETlMgaW5cbiAgICogYHByb3BzLnB1YmxpY0hvc3RlZFpvbmVgLCBpbiB0aGUgc3RhY2sncyBvd24gYHVzLWVhc3QtMWAgcmVnaW9uXG4gICAqL1xuICByZWFkb25seSB2aWV3ZXJDZXJ0aWZpY2F0ZT86IGFjbS5JQ2VydGlmaWNhdGU7XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgdGhlIGNvbnN0cnVjdCBhc3NvY2lhdGVzIGEgUkVHSU9OQUwtc2NvcGUgd2ViIEFDTCB3aXRoIHRoZSBBUElcbiAgICogR2F0ZXdheSBzdGFnZS5cbiAgICpcbiAgICogRm9yIGBSRVNUX0FQSWAgdGhlIGFuc3dlciBpcyB0aGUgc2hhcGU6IHRoZSBjb25zdHJ1Y3QgY3JlYXRlcyB0aGVcbiAgICogUkVHSU9OQUwtc2NvcGUgQUNMIGZyb20gdGhlIHNoaXBwZWQgYmFzZWxpbmUgYW5kIGFzc29jaWF0ZXMgaXQgd2l0aCB0aGVcbiAgICogUkVTVCBzdGFnZSwgYW5kIGBmYWxzZWAgaXMgcmVmdXNlZC5cbiAgICpcbiAgICogRm9yIGBIVFRQX0FQSWAgYW55IHRydXRoeSB2YWx1ZSBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpczogYW4gQVBJIEdhdGV3YXkgdjJcbiAgICogSFRUUCBBUEkgc3RhZ2UgaXMgbm90IGEgc3VwcG9ydGVkIHJlZ2lvbmFsIFdBRnYyIGFzc29jaWF0aW9uIHRhcmdldCwgc28gbm9cbiAgICogY29kZSBwYXRoIG9mIHRoaXMgY29uc3RydWN0IGNhbiBwcm9kdWNlIHRoYXQgYXNzb2NpYXRpb24uIExlYXZpbmcgaXQgdW5zZXRcbiAgICogYXV0aG9ycyBubyByZWdpb25hbCBBQ0wgYXQgYWxsOyB0aGUgZGlzdHJpYnV0aW9uJ3MgQ0xPVURGUk9OVC1zY29wZSBBQ0wgaXNcbiAgICogYXV0aG9yZWQgZWl0aGVyIHdheS5cbiAgICpcbiAgICogQGRlZmF1bHQgLSBgUkVTVF9BUElgIGFsd2F5cyBhdXRob3JzIHRoZSBSRUdJT05BTC1zY29wZSBBQ0wgYW5kIGl0cyBzdGFnZVxuICAgKiBhc3NvY2lhdGlvbiwgc28gYGZhbHNlYCBpcyByZWZ1c2VkOyBgSFRUUF9BUElgIGF1dGhvcnMgbm8gcmVnaW9uYWwgQUNMIHdoZW5cbiAgICogdGhlIHByb3AgaXMgdW5zZXQsIGFuZCBhbnkgdHJ1dGh5IHZhbHVlIGlzIHJlZnVzZWRcbiAgICovXG4gIHJlYWRvbmx5IHJlZ2lvbmFsV2FmPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogQW4gZXhpc3RpbmcgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIEFSTiB0byBhdHRhY2ggdG8gdGhlIGRpc3RyaWJ1dGlvbi5cbiAgICpcbiAgICogVGhlIEFSTiBtdXN0IGJlIGEgV0FGdjIgd2ViIEFDTCBBUk4gb2YgdGhlIENMT1VERlJPTlQgc2NvcGUg4oCUXG4gICAqIGBhcm46PHBhcnRpdGlvbj46d2FmdjI6dXMtZWFzdC0xOjxhY2NvdW50PjpnbG9iYWwvd2ViYWNsLzxuYW1lPi88aWQ+YCDigJQgYW5kXG4gICAqIGV2ZXJ5IG90aGVyIHZhbHVlIGlzIHJlZnVzZWQgYXQgc3ludGhlc2lzLCBhIFJFR0lPTkFMLXNjb3BlIEFSTiBpbmNsdWRlZDogYVxuICAgKiBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbiB0YWtlcyBhIENMT1VERlJPTlQtc2NvcGUgQUNMLiBBIGNvbnN1bWVyIHRoYXRcbiAgICogc3VwcGxpZXMgYW4gQVJOIHRha2VzIHJlc3BvbnNpYmlsaXR5IGZvciBpdHMgcnVsZSBzZXQsIHdoaWNoIGlzIHdoeVxuICAgKiBzdXBwbHlpbmcgb25lIGlzIHRoZSBjb25zdW1lcidzIGV4cGxpY2l0IGNob2ljZSBhbmQgbm90IGEgZGVmYXVsdC5cbiAgICpcbiAgICogQGRlZmF1bHQgdGhlIGNvbnN0cnVjdCBjcmVhdGVzIHRoZSBDTE9VREZST05ULXNjb3BlIEFDTCBmcm9tIHRoZSBzaGlwcGVkXG4gICAqIGJhc2VsaW5lXG4gICAqL1xuICByZWFkb25seSBlZGdlV2ViQWNsQXJuPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBcHBsaWNhdGlvbi1zcGVjaWZpYyBydWxlcyBhZGRlZCBvbiB0b3Agb2YgdGhlIHNoaXBwZWQgYmFzZWxpbmUuXG4gICAqXG4gICAqIEFkZGl0aW9ucyBhcmUgc3RyaWN0bHkgYWRkaXRpdmU6IHRoZSBiYXNlbGluZSBjYW5ub3QgYmUgcmVuYW1lZCxcbiAgICogcmUtcHJpb3JpdGlzZWQsIHJlcGxhY2VkIG9yIHJlbW92ZWQsIGFuZCBhbiBhZGRpdGlvbiBjYW5ub3QgdGlnaHRlbiB0aGVcbiAgICogYmFzZWxpbmUncyBwZXItSVAgY2FwIGJlbG93IHRoZSBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0LlxuICAgKi9cbiAgcmVhZG9ubHkgcnVsZUFkZGl0aW9ucz86IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbltdO1xuXG4gIC8qKlxuICAgKiBQcmVmaXggZm9yIHRoZSB3ZWIgQUNMIG5hbWVzIGFuZCB0aGUgbWV0cmljIG5hbWVzIHRoaXMgY29uc3RydWN0IGF1dGhvcnMuXG4gICAqIEBkZWZhdWx0IFwiYXBwdGhlb3J5LXByb3RlY3RlZC1wdWJsaWMtYXBpXCJcbiAgICovXG4gIHJlYWRvbmx5IG5hbWVQcmVmaXg/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIENvbW1lbnQgZm9yIHRoZSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbi5cbiAgICogQGRlZmF1bHQgXCJBcHBUaGVvcnkgcHJvdGVjdGVkIHB1YmxpYyBBUEkgPGZpcnN0IHB1YmxpYyBkb21haW4+XCJcbiAgICovXG4gIHJlYWRvbmx5IGNvbW1lbnQ/OiBzdHJpbmc7XG59XG5cbi8qKlxuICogQSBwcm90ZWN0ZWQgcHVibGljIEFQSTogQVBJIEdhdGV3YXkgYmVoaW5kIENsb3VkRnJvbnQsIHdpdGggdGhlIGVudHJ5IHBvaW50XG4gKiB0aGUgcGxhdGZvcm0gcmVxdWlyZXMgYW5kIHRoZSB3ZWIgQUNMcyBBV1MgYWN0dWFsbHkgYWNjZXB0cy5cbiAqXG4gKiBUaGUgY29uc3RydWN0IGVuY29kZXMgdGhlIHRocmVlIEFXUyBydWxlcyB0aGUgMjAyNi0xMi0xNyBNMiBsYWIgZGVwbG95IGZvdW5kXG4gKiB0aGUgYXBwbGljYXRpb25zIHJlLWRlcml2aW5nLiBFYWNoIGlzIGEgY29udHJvbCB0aGUgY29uc3RydWN0IHNoaXBzLCBzbyBhXG4gKiBmb3JiaWRkZW4gc2hhcGUgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMgYnkgbmFtZSBpbnN0ZWFkIG9mIGF0IGRlcGxveSB0aW1lOlxuICpcbiAqIDEuIEFXUyBXQUZ2MiBjYW5ub3QgYXNzb2NpYXRlIGEgcmVnaW9uYWwgd2ViIEFDTCB3aXRoIGFuIEFQSSBHYXRld2F5IEhUVFAgQVBJXG4gKiAgICBzdGFnZS4gVGhlIHJlZ2lvbmFsIHRhcmdldHMgYXJlIEFMQiwgUkVTVCBBUEkgKGAvcmVzdGFwaXMv4oCmYCksIEFwcFN5bmMsXG4gKiAgICBDb2duaXRvIHVzZXIgcG9vbHMsIEFwcCBSdW5uZXIsIFZlcmlmaWVkIEFjY2VzcyBhbmQgQW1wbGlmeS4gQSBgUkVTVF9BUElgXG4gKiAgICBnZXRzIGEgUkVHSU9OQUwtc2NvcGUgQUNMIGFuZCBpdHMgc3RhZ2UgYXNzb2NpYXRpb247IGEgYEhUVFBfQVBJYCBnZXRzXG4gKiAgICBuZWl0aGVyLCBhbmQgbm8gY29kZSBwYXRoIGhlcmUgY2FuIHByb2R1Y2Ugb25lLlxuICogMi4gQSBwdWJsaWMgQVBJIHdpdGggaXRzIGRlZmF1bHQgZW5kcG9pbnQgZGlzYWJsZWQgYW5zd2VycyBvbmx5IGl0cyBBUElcbiAqICAgIEdhdGV3YXkgY3VzdG9tIGRvbWFpbiBuYW1lLCBzbyB0aGUgQ2xvdWRGcm9udCBvcmlnaW4gaXMgdGhhdCBjdXN0b20gZG9tYWluXG4gKiAgICDigJQgbmV2ZXIgYSByYXcgYGV4ZWN1dGUtYXBpYCBob3N0LCB3aGljaCBhbnN3ZXJzIDQwNCBvbiBldmVyeSByb3V0ZS5cbiAqIDMuIEEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdGFrZXMgYSBDTE9VREZST05ULXNjb3BlIEFDTDsgYSBSRVNUIEFQSSBzdGFnZVxuICogICAgdGFrZXMgYSBSRUdJT05BTC1zY29wZSBvbmUuIEEgcmVnaW9uYWwgQVJOIGlzIHJlZnVzZWQgb24gdGhlIGRpc3RyaWJ1dGlvbi5cbiAqXG4gKiBJbnB1dHM6IHRoZSBBUEkgKEhUVFAgb3IgUkVTVCkgYW5kIGl0cyBzdGFnZSwgdGhlIHB1YmxpYyBkb21haW4ocykgYmVoaW5kXG4gKiBDbG91ZEZyb250LCB0aGUgb3JpZ2luIGRvbWFpbiBhbmQgaXRzIGhvc3RlZCB6b25lLCB0aGUgY2VydGlmaWNhdGUgKG9yIHRoZVxuICogaW5wdXRzIHRvIG1ha2Ugb25lKSwgYW5kIHRoZSBydWxlIGFkZGl0aW9ucy5cbiAqXG4gKiBPdXRwdXRzOiB0aGUgZGlzdHJpYnV0aW9uLCB0aGUgQVBJIGN1c3RvbSBkb21haW4sIGFuZCB0aGUgd2ViIEFDTChzKS5cbiAqL1xuZXhwb3J0IGNsYXNzIEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSBleHRlbmRzIENvbnN0cnVjdCB7XG4gIC8qKlxuICAgKiBUaGUgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdmlld2VycyByZWFjaC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBkaXN0cmlidXRpb246IGNsb3VkZnJvbnQuRGlzdHJpYnV0aW9uO1xuICAvKipcbiAgICogVGhlIEFQSSBjdXN0b20gZG9tYWluLCBhIGNvbnN0cnVjdCBvZiB0aGUgQVBJJ3Mgb3duIGtpbmQ6IGFuXG4gICAqIGBBcHBUaGVvcnlBcGlEb21haW5gIGZvciBhbiBIVFRQIEFQSSwgb3IgdGhlIFJFU1QgQVBJJ3MgYElQdWJsaWNBcGlEb21haW5gLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGh0dHBBcGlEb21haW4/OiBhcGlnd3YyLkRvbWFpbk5hbWU7XG4gIC8qKlxuICAgKiBUaGUgUkVTVCBBUEkncyBjdXN0b20gZG9tYWluIChhbmQgYmFzZS1wYXRoIG1hcHBpbmcgdGFyZ2V0KSwgZm9yIGFcbiAgICogYFJFU1RfQVBJYC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSByZXN0QXBpRG9tYWluPzogYXBpZ3cuRG9tYWluTmFtZTtcbiAgLyoqXG4gICAqIFRoZSBDbG91ZEZyb250IG9yaWdpbiBob3N0OiB0aGUgQVBJIGN1c3RvbSBkb21haW4gbmFtZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmc7XG4gIC8qKlxuICAgKiBUaGUgQ0xPVURGUk9OVC1zY29wZSB3ZWIgQUNMIGF0dGFjaGVkIHRvIHRoZSBkaXN0cmlidXRpb24uIEFic2VudCB3aGVuIHRoZVxuICAgKiBjb25zdW1lciBzdXBwbGllZCBgZWRnZVdlYkFjbEFybmAuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgZWRnZVdlYkFjbD86IHdhZnYyLkNmbldlYkFDTDtcbiAgLyoqXG4gICAqIFRoZSBBUk4gb2YgdGhlIENMT1VERlJPTlQtc2NvcGUgd2ViIEFDTCB0aGUgZGlzdHJpYnV0aW9uIGNhcnJpZXMuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgZWRnZVdlYkFjbEFybjogc3RyaW5nO1xuICAvKipcbiAgICogVGhlIFJFR0lPTkFMLXNjb3BlIHdlYiBBQ0wgZm9yIGEgYFJFU1RfQVBJYCBzdGFnZS4gQWJzZW50IGZvciBhIGBIVFRQX0FQSWAsXG4gICAqIHdoaWNoIGhhcyBubyBzdWNoIGFzc29jaWF0aW9uLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHJlZ2lvbmFsV2ViQWNsPzogd2FmdjIuQ2ZuV2ViQUNMO1xuICAvKipcbiAgICogVGhlIFJFU1QgQVBJIHN0YWdlJ3Mgd2ViIEFDTCBhc3NvY2lhdGlvbi4gQWJzZW50IGZvciBhIGBIVFRQX0FQSWAuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgcmVnaW9uYWxXYWZBc3NvY2lhdGlvbj86IHdhZnYyLkNmbldlYkFDTEFzc29jaWF0aW9uO1xuXG4gIC8qKlxuICAgKiBUaGUgTTIgcnVsZSBiYXNlbGluZSBldmVyeSBwcm90ZWN0ZWQgcHVibGljIEFQSSBzaGlwcywgaW4gZXZhbHVhdGlvbiBvcmRlcixcbiAgICogd2l0aCB0aGUgcmVjb3JkIGVhY2ggcnVsZSBjb21lcyBmcm9tLlxuICAgKlxuICAgKiBSZWFkLW9ubHk6IGl0IGlzIHRoZSBzcGVjaWZpY2F0aW9uIGEgY29uc3VtZXIgaW5oZXJpdHMsIG5vdCBhIGtub2IuIEFcbiAgICogY29uc3VtZXIgdGhhdCBuZWVkcyBkaWZmZXJlbnQgcnVsZXMgZ3Jvd3MgdGhlIGJhc2VsaW5lIHRocm91Z2ggdGhlIGNvbnRyYWN0O1xuICAgKiBhZGRpdGlvbnMgYXBwZW5kIGFmdGVyIGl0IHRocm91Z2ggYHByb3BzLnJ1bGVBZGRpdGlvbnNgLlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBiYXNlbGluZVJ1bGVzKCk6IEFwcFRoZW9yeVByb3RlY3RlZEFwaUJhc2VsaW5lUnVsZVtdIHtcbiAgICAvLyBGcmVzaCBjb3BpZXMsIG5ldmVyIHRoZSBmcm96ZW4gdGFibGU6IHRoZSBqc2lpIGtlcm5lbCB0YWdzIHRoZSB2YWx1ZXMgaXRcbiAgICAvLyBtYXJzaGFscywgYW5kIGEgY29uc3VtZXIgaW4gR28gb3IgUHl0aG9uIG11c3Qgbm90IGJlIGFibGUgdG8gZWRpdCB0aGVcbiAgICAvLyBzcGVjaWZpY2F0aW9uIGl0IGluaGVyaXRzLlxuICAgIHJldHVybiBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfUlVMRV9CQVNFTElORS5tYXAoKHJ1bGUpID0+ICh7XG4gICAgICBuYW1lOiBydWxlLm5hbWUsXG4gICAgICBwcmlvcml0eTogcnVsZS5wcmlvcml0eSxcbiAgICAgIG1hbmFnZWRSdWxlR3JvdXBOYW1lOiBydWxlLm1hbmFnZWRSdWxlR3JvdXBOYW1lLFxuICAgICAgcmF0ZUxpbWl0UGVySXA6IHJ1bGUucmF0ZUxpbWl0UGVySXAsXG4gICAgICBjb3VudGVkUnVsZXM6IHJ1bGUuY291bnRlZFJ1bGVzID8gWy4uLnJ1bGUuY291bnRlZFJ1bGVzXSA6IHVuZGVmaW5lZCxcbiAgICAgIHNvdXJjZVJlY29yZDogcnVsZS5zb3VyY2VSZWNvcmQsXG4gICAgfSkpO1xuICB9XG5cbiAgLyoqXG4gICAqIFRoZSBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0IHRoZSBzaGlwcGVkIGJhc2VsaW5lIGlzIHNpemVkIHRvOiB0aGUgcGVyLUlQXG4gICAqIGNhcCwgaXRzIHdpbmRvdywgYW5kIHRoZSBzdGFnZSB0aHJvdHRsaW5nIGZpZ3VyZXMgdGhlIE0yIHJlY29yZCBwYWlycyB3aXRoXG4gICAqIGl0LlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBqb3VybmV5QnVkZ2V0KCk6IEFwcFRoZW9yeVByb3RlY3RlZEFwaUxlZ2l0aW1hdGVKb3VybmV5QnVkZ2V0IHtcbiAgICBjb25zdCBidWRnZXQgPSBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQ7XG4gICAgcmV0dXJuIHtcbiAgICAgIHdpbmRvd1NlY29uZHM6IGJ1ZGdldC53aW5kb3dTZWNvbmRzLFxuICAgICAgcmVxdWVzdHNQZXJXaW5kb3dQZXJJcDogYnVkZ2V0LnJlcXVlc3RzUGVyV2luZG93UGVySXAsXG4gICAgICBzdGFnZVRocm90dGxpbmdSYXRlUGVyU2Vjb25kOiBidWRnZXQuc3RhZ2VUaHJvdHRsaW5nUmF0ZVBlclNlY29uZCxcbiAgICAgIHN0YWdlVGhyb3R0bGluZ0J1cnN0OiBidWRnZXQuc3RhZ2VUaHJvdHRsaW5nQnVyc3QsXG4gICAgICBzb3VyY2VSZWNvcmQ6IGJ1ZGdldC5zb3VyY2VSZWNvcmQsXG4gICAgfTtcbiAgfVxuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGlQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBjb25zdCBraW5kID0gcHJvcHMuYXBpS2luZDtcbiAgICBpZiAoa2luZCAhPT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5IVFRQX0FQSSAmJiBraW5kICE9PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kLlJFU1RfQVBJKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMuYXBpS2luZCB0byBiZSBIVFRQX0FQSSBvciBSRVNUX0FQSSAoZ290ICR7U3RyaW5nKGtpbmQpfSk6IHRoZSB0d28gQVBJIGtpbmRzIHRha2UgZGlmZmVyZW50IEFXUyBzaGFwZXNgLFxuICAgICAgKTtcbiAgICB9XG5cbiAgICBjb25zdCBvcmlnaW5Eb21haW5OYW1lID0gcmVxdWlyZUNvbnN1bWVyRG9tYWluKHByb3BzLm9yaWdpbkRvbWFpbk5hbWUsIFwicHJvcHMub3JpZ2luRG9tYWluTmFtZVwiLCBcInRoZSBDbG91ZEZyb250IG9yaWdpblwiKTtcbiAgICBjb25zdCBwdWJsaWNEb21haW5OYW1lcyA9IHJlcXVpcmVQdWJsaWNEb21haW5OYW1lcyhwcm9wcy5wdWJsaWNEb21haW5OYW1lcywgb3JpZ2luRG9tYWluTmFtZSk7XG4gICAgY29uc3Qgb3JpZ2luSG9zdGVkWm9uZSA9IHByb3BzLm9yaWdpbkhvc3RlZFpvbmU7XG4gICAgaWYgKCFvcmlnaW5Ib3N0ZWRab25lKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIFwiQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLm9yaWdpbkhvc3RlZFpvbmU6IHRoZSBvcmlnaW4gZG9tYWluJ3MgcmVjb3JkIG9udG8gQVBJIEdhdGV3YXkgY2Fubm90IGJlIGF1dGhvcmVkIHdpdGhvdXQgdGhlIHpvbmUgaXQgbGl2ZXMgaW5cIixcbiAgICAgICk7XG4gICAgfVxuICAgIGNvbnN0IHB1YmxpY0hvc3RlZFpvbmUgPSBwcm9wcy5wdWJsaWNIb3N0ZWRab25lID8/IG9yaWdpbkhvc3RlZFpvbmU7XG5cbiAgICAvLyBSdWxlIDEsIGFzIGEgY29udHJvbDogYW4gQVBJIEdhdGV3YXkgdjIgSFRUUCBBUEkgc3RhZ2UgaGFzIG5vIHJlZ2lvbmFsXG4gICAgLy8gV0FGdjIgYXNzb2NpYXRpb24gdGFyZ2V0LCBhbmQgYSBSRVNUIEFQSSBzdGFnZSdzIGFzc29jaWF0aW9uIGlzIHRoZSBzaGFwZS5cbiAgICBpZiAoa2luZCA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5IVFRQX0FQSSAmJiBwcm9wcy5yZWdpb25hbFdhZikge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMucmVnaW9uYWxXYWYgb24gYXBpS2luZCBIVFRQX0FQSSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IEFXUyBXQUZ2MiBoYXMgbm8gcmVnaW9uYWwgYXNzb2NpYXRpb24gdGFyZ2V0IGZvciBhbiBBUEkgR2F0ZXdheSB2MiBIVFRQIEFQSSBzdGFnZSDigJQgaXRzIHJlZ2lvbmFsIHRhcmdldHMgYXJlIEFMQiwgUkVTVCBBUEkgKC9yZXN0YXBpcy/igKYpLCBBcHBTeW5jLCBDb2duaXRvIHVzZXIgcG9vbHMsIEFwcCBSdW5uZXIsIFZlcmlmaWVkIEFjY2VzcyBhbmQgQW1wbGlmeS4gRGVjbGFyZSB0aGUgQVBJIGFzIFJFU1RfQVBJIHRvIGdldCB0aGUgUkVHSU9OQUwtc2NvcGUgQUNMIGFuZCBpdHMgc3RhZ2UgYXNzb2NpYXRpb24sIG9yIGxlYXZlIHJlZ2lvbmFsV2FmIHVuc2V0IGZvciB0aGUgQ0xPVURGUk9OVC1zY29wZSBBQ0wgb24gdGhlIGRpc3RyaWJ1dGlvbiAocnVsZSAxKWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAoa2luZCA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpS2luZC5SRVNUX0FQSSAmJiBwcm9wcy5yZWdpb25hbFdhZiA9PT0gZmFsc2UpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLnJlZ2lvbmFsV2FmID0gZmFsc2Ugb24gYXBpS2luZCBSRVNUX0FQSSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IHRoZSBSRUdJT05BTC1zY29wZSBBQ0wgYW5kIGl0cyBzdGFnZSBhc3NvY2lhdGlvbiBhcmUgcGFydCBvZiB0aGUgcHJvdGVjdGVkIFJFU1Qgc2hhcGUsIHNvIHRoZXJlIGlzIG5vIHdheSB0byBvbWl0IHRoZW0uIEFkZCBydWxlcyB0aHJvdWdoIHByb3BzLnJ1bGVBZGRpdGlvbnM7IGdyb3cgdGhlIGJhc2VsaW5lIGluc3RlYWQgb2YgZHJvcHBpbmcgaXRgLFxuICAgICAgKTtcbiAgICB9XG5cbiAgICAvLyBSdWxlIDMsIGFzIGEgY29udHJvbDogYSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbiB0YWtlcyBhIENMT1VERlJPTlQtc2NvcGUgQUNMLlxuICAgIGlmIChwcm9wcy5lZGdlV2ViQWNsQXJuICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIHJlZnVzZVJlZ2lvbmFsRWRnZVdlYkFjbEFybihwcm9wcy5lZGdlV2ViQWNsQXJuLCBvcmlnaW5Eb21haW5OYW1lKTtcbiAgICB9XG5cbiAgICAvLyBUaGUgY29uc3RydWN0IGlzIHVzLWVhc3QtMSBvbmx5LCBhbmQgc2F5cyBzbyBiZWZvcmUgaXQgYXV0aG9ycyBhbnl0aGluZzpcbiAgICAvLyB0aGUgcmVmdXNhbCBpcyB0aGUgc2FtZSB3aGV0aGVyIG9yIG5vdCB0aGUgY29uc3VtZXIgc3VwcGxpZWQgYSB2aWV3ZXJcbiAgICAvLyBjZXJ0aWZpY2F0ZSBvciBhbiBlZGdlIEFSTiwgd2hpY2ggaXMgd2hhdCBtYWtlcyB0aGUgbWVzc2FnZSB0cnVlIGluIGV2ZXJ5XG4gICAgLy8gY29uZmlndXJhdGlvbi5cbiAgICByZXF1aXJlVXNFYXN0T25lKHRoaXMsIG9yaWdpbkRvbWFpbk5hbWUpO1xuXG4gICAgY29uc3QgbmFtZVByZWZpeCA9IFN0cmluZyhwcm9wcy5uYW1lUHJlZml4ID8/IFwiYXBwdGhlb3J5LXByb3RlY3RlZC1wdWJsaWMtYXBpXCIpLnRyaW0oKSB8fCBcImFwcHRoZW9yeS1wcm90ZWN0ZWQtcHVibGljLWFwaVwiO1xuICAgIGNvbnN0IG1ldHJpY1ByZWZpeCA9IHNhbml0aXplV2FmTWV0cmljTmFtZShuYW1lUHJlZml4KTtcblxuICAgIGNvbnN0IG9yaWdpbkNlcnRpZmljYXRlID0gcHJvcHMub3JpZ2luQ2VydGlmaWNhdGVcbiAgICAgID8/IG5ldyBBcHBUaGVvcnlDZXJ0aWZpY2F0ZSh0aGlzLCBcIk9yaWdpbkNlcnRpZmljYXRlXCIsIHtcbiAgICAgICAgZG9tYWluTmFtZTogb3JpZ2luRG9tYWluTmFtZSxcbiAgICAgICAgaG9zdGVkWm9uZTogb3JpZ2luSG9zdGVkWm9uZSxcbiAgICAgIH0pLmNlcnRpZmljYXRlO1xuICAgIGNvbnN0IHZpZXdlckNlcnRpZmljYXRlID0gcHJvcHMudmlld2VyQ2VydGlmaWNhdGVcbiAgICAgID8/IGNyZWF0ZVZpZXdlckNlcnRpZmljYXRlKHRoaXMsIHB1YmxpY0RvbWFpbk5hbWVzLCBwdWJsaWNIb3N0ZWRab25lKTtcblxuICAgIGlmIChraW5kID09PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kLkhUVFBfQVBJKSB7XG4gICAgICB0aGlzLm9yaWdpbkRvbWFpbk5hbWUgPSBvcmlnaW5Eb21haW5OYW1lO1xuICAgICAgY29uc3QgaHR0cEFwaSA9IHByb3BzLmh0dHBBcGk7XG4gICAgICBpZiAoIWh0dHBBcGkpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMuaHR0cEFwaSBmb3IgYXBpS2luZCBIVFRQX0FQSSAoJHtvcmlnaW5Eb21haW5OYW1lfSlgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgaWYgKHByb3BzLnJlc3RBcGkgfHwgcHJvcHMucmVzdFN0YWdlKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHJvcHMucmVzdEFwaS9wcm9wcy5yZXN0U3RhZ2Ugb24gYXBpS2luZCBIVFRQX0FQSSAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IG9uZSBwcm90ZWN0ZWQgcHVibGljIEFQSSBwZXIgY29uc3RydWN0YCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IGNmbkFwaSA9IHJlcXVpcmVEZWZhdWx0Q2hpbGQoaHR0cEFwaSwgXCJBV1M6OkFwaUdhdGV3YXlWMjo6QXBpXCIsIFwicHJvcHMuaHR0cEFwaVwiKTtcbiAgICAgIGVzdGFibGlzaERlZmF1bHRFbmRwb2ludFBvc3R1cmUodGhpcywgY2ZuQXBpLCBvcmlnaW5Eb21haW5OYW1lKTtcbiAgICAgIGNvbnN0IHN0YWdlID0gcHJvcHMuaHR0cFN0YWdlID8/IGh0dHBBcGkuZGVmYXVsdFN0YWdlO1xuICAgICAgaWYgKCFzdGFnZSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5odHRwU3RhZ2UgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiB0aGUgSFRUUCBBUEkgZGVjbGFyZXMgbm8gZGVmYXVsdCBzdGFnZSBmb3IgdGhlIGN1c3RvbS1kb21haW4gbWFwcGluZ2AsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBjb25zdCBkb21haW4gPSBuZXcgQXBwVGhlb3J5QXBpRG9tYWluKHRoaXMsIFwiQXBpRG9tYWluXCIsIHtcbiAgICAgICAgZG9tYWluTmFtZTogb3JpZ2luRG9tYWluTmFtZSxcbiAgICAgICAgY2VydGlmaWNhdGU6IG9yaWdpbkNlcnRpZmljYXRlLFxuICAgICAgICBodHRwQXBpLFxuICAgICAgICBzdGFnZSxcbiAgICAgICAgaG9zdGVkWm9uZTogb3JpZ2luSG9zdGVkWm9uZSxcbiAgICAgICAgc2VjdXJpdHlQb2xpY3k6IFJFQ09NTUVOREVEX0hUVFBfQVBJX1NFQ1VSSVRZX1BPTElDWSxcbiAgICAgIH0pO1xuICAgICAgdGhpcy5odHRwQXBpRG9tYWluID0gZG9tYWluLmRvbWFpbk5hbWU7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMub3JpZ2luRG9tYWluTmFtZSA9IG9yaWdpbkRvbWFpbk5hbWU7XG4gICAgICBjb25zdCByZXN0QXBpID0gcHJvcHMucmVzdEFwaTtcbiAgICAgIGlmICghcmVzdEFwaSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBwcm9wcy5yZXN0QXBpIGZvciBhcGlLaW5kIFJFU1RfQVBJICgke29yaWdpbkRvbWFpbk5hbWV9KWAsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBpZiAocHJvcHMuaHR0cEFwaSB8fCBwcm9wcy5odHRwU3RhZ2UpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5odHRwQXBpL3Byb3BzLmh0dHBTdGFnZSBvbiBhcGlLaW5kIFJFU1RfQVBJICgke29yaWdpbkRvbWFpbk5hbWV9KTogb25lIHByb3RlY3RlZCBwdWJsaWMgQVBJIHBlciBjb25zdHJ1Y3RgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgY29uc3QgY2ZuQXBpID0gcmVxdWlyZURlZmF1bHRDaGlsZChyZXN0QXBpLCBcIkFXUzo6QXBpR2F0ZXdheTo6UmVzdEFwaVwiLCBcInByb3BzLnJlc3RBcGlcIik7XG4gICAgICBlc3RhYmxpc2hEZWZhdWx0RW5kcG9pbnRQb3N0dXJlKHRoaXMsIGNmbkFwaSwgb3JpZ2luRG9tYWluTmFtZSk7XG4gICAgICBjb25zdCBzdGFnZSA9IHByb3BzLnJlc3RTdGFnZSA/PyByZXN0QXBpLmRlcGxveW1lbnRTdGFnZTtcbiAgICAgIGlmICghc3RhZ2UpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgcHJvcHMucmVzdFN0YWdlICgke29yaWdpbkRvbWFpbk5hbWV9KTogdGhlIFJFU1QgQVBJIGRlY2xhcmVzIG5vIGRlcGxveW1lbnQgc3RhZ2UgZm9yIHRoZSBiYXNlLXBhdGggbWFwcGluZ2AsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBjb25zdCBkb21haW4gPSBuZXcgYXBpZ3cuRG9tYWluTmFtZSh0aGlzLCBcIlJlc3RBcGlEb21haW5cIiwge1xuICAgICAgICBkb21haW5OYW1lOiBvcmlnaW5Eb21haW5OYW1lLFxuICAgICAgICBjZXJ0aWZpY2F0ZTogb3JpZ2luQ2VydGlmaWNhdGUsXG4gICAgICAgIGVuZHBvaW50VHlwZTogYXBpZ3cuRW5kcG9pbnRUeXBlLlJFR0lPTkFMLFxuICAgICAgICBzZWN1cml0eVBvbGljeTogYXBpZ3cuU2VjdXJpdHlQb2xpY3kuVExTXzFfMixcbiAgICAgIH0pO1xuICAgICAgbmV3IGFwaWd3LkJhc2VQYXRoTWFwcGluZyh0aGlzLCBcIlJlc3RCYXNlUGF0aE1hcHBpbmdcIiwge1xuICAgICAgICBkb21haW5OYW1lOiBkb21haW4sXG4gICAgICAgIHJlc3RBcGksXG4gICAgICAgIHN0YWdlLFxuICAgICAgfSk7XG4gICAgICBuZXcgcm91dGU1My5BUmVjb3JkKHRoaXMsIFwiT3JpZ2luUmVjb3JkXCIsIHtcbiAgICAgICAgem9uZTogb3JpZ2luSG9zdGVkWm9uZSxcbiAgICAgICAgcmVjb3JkTmFtZTogcmVsYXRpdmVSZWNvcmROYW1lKG9yaWdpbkRvbWFpbk5hbWUsIG9yaWdpbkhvc3RlZFpvbmUpLFxuICAgICAgICB0YXJnZXQ6IHJvdXRlNTMuUmVjb3JkVGFyZ2V0LmZyb21BbGlhcyhuZXcgcm91dGU1M3RhcmdldHMuQXBpR2F0ZXdheURvbWFpbihkb21haW4pKSxcbiAgICAgIH0pO1xuICAgICAgdGhpcy5yZXN0QXBpRG9tYWluID0gZG9tYWluO1xuICAgIH1cblxuICAgIC8vIFJ1bGUgMiwgYXMgYSBjb250cm9sOiB0aGUgQ2xvdWRGcm9udCBvcmlnaW4gaXMgdGhlIEFQSSBjdXN0b20gZG9tYWluLlxuICAgIC8vIFRoZSBvcmlnaW4gaG9zdCBpcyBleGFjdGx5IHRoZSBuYW1lIHRoZSBjdXN0b20gZG9tYWluIGFib3ZlIHdhcyBjcmVhdGVkXG4gICAgLy8gZm9yLCBhbmQgYHJlcXVpcmVDb25zdW1lckRvbWFpbmAgaGFzIGFscmVhZHkgcmVmdXNlZCBhIHJhdyBleGVjdXRlLWFwaVxuICAgIC8vIGhvc3Qg4oCUIHNvIG5vIHBhdGggdGhyb3VnaCB0aGlzIGNvbnN0cnVjdCBjYW4gcG9pbnQgQ2xvdWRGcm9udCBhdCBvbmUuXG4gICAgY29uc3Qgb3JpZ2luID0gbmV3IG9yaWdpbnMuSHR0cE9yaWdpbih0aGlzLm9yaWdpbkRvbWFpbk5hbWUsIHtcbiAgICAgIHByb3RvY29sUG9saWN5OiBjbG91ZGZyb250Lk9yaWdpblByb3RvY29sUG9saWN5LkhUVFBTX09OTFksXG4gICAgfSk7XG5cbiAgICAvLyBSdWxlIDM6IHRoZSBBQ0wgdGhlIGRpc3RyaWJ1dGlvbiBjYXJyaWVzIGlzIENMT1VERlJPTlQtc2NvcGUuXG4gICAgY29uc3QgZWRnZVdlYkFjbCA9IHByb3BzLmVkZ2VXZWJBY2xBcm5cbiAgICAgID8gdW5kZWZpbmVkXG4gICAgICA6IG5ldyB3YWZ2Mi5DZm5XZWJBQ0wodGhpcywgXCJFZGdlV2ViQWNsXCIsIHtcbiAgICAgICAgICBuYW1lOiBgJHtuYW1lUHJlZml4fS1lZGdlYCxcbiAgICAgICAgICBzY29wZTogXCJDTE9VREZST05UXCIsXG4gICAgICAgICAgZGVmYXVsdEFjdGlvbjogeyBhbGxvdzoge30gfSxcbiAgICAgICAgICBydWxlczogcHJvdGVjdGVkQXBpV2ViQWNsUnVsZXMocHJvcHMucnVsZUFkZGl0aW9ucywgYCR7bWV0cmljUHJlZml4fWVkZ2VgKSxcbiAgICAgICAgICB2aXNpYmlsaXR5Q29uZmlnOiB2aXNpYmlsaXR5KG1ldHJpY1ByZWZpeCksXG4gICAgICAgIH0pO1xuICAgIHRoaXMuZWRnZVdlYkFjbCA9IGVkZ2VXZWJBY2w7XG4gICAgdGhpcy5lZGdlV2ViQWNsQXJuID0gcHJvcHMuZWRnZVdlYkFjbEFybiA/PyAoZWRnZVdlYkFjbCBhcyB3YWZ2Mi5DZm5XZWJBQ0wpLmF0dHJBcm47XG4gICAgaWYgKGVkZ2VXZWJBY2wpIHtcbiAgICAgIC8vIEFuIEFDTCB0aGF0IHJlZnVzZXMgYSByZXF1ZXN0IHdpdGhvdXQgYSBkZWNpc2lvbiBsb2cgaXMgZW5mb3JjaW5nIGFuZFxuICAgICAgLy8gdW5yZWFkYWJsZS4gVGhlIGxvZyBpcyBhdXRob3JlZCB3aXRoIHRoZSBBQ0wuXG4gICAgICBhdHRhY2hQcm90ZWN0ZWRBcGlEZWNpc2lvbkxvZyh0aGlzLCBcIkVkZ2VXZWJBY2xcIiwge1xuICAgICAgICB3ZWJBY2w6IGVkZ2VXZWJBY2wsXG4gICAgICAgIGxvZ0dyb3VwTmFtZVN1ZmZpeDogYCR7bmFtZVByZWZpeH0tZWRnZWAsXG4gICAgICAgIHBvbGljeU5hbWVTdWZmaXg6IGAke25hbWVQcmVmaXh9LWVkZ2VgLFxuICAgICAgfSk7XG4gICAgfVxuXG4gICAgY29uc3QgZGlzdHJpYnV0aW9uID0gbmV3IGNsb3VkZnJvbnQuRGlzdHJpYnV0aW9uKHRoaXMsIFwiRGlzdHJpYnV0aW9uXCIsIHtcbiAgICAgIGNvbW1lbnQ6IHByb3BzLmNvbW1lbnQgPz8gYEFwcFRoZW9yeSBwcm90ZWN0ZWQgcHVibGljIEFQSSAke3B1YmxpY0RvbWFpbk5hbWVzWzBdfWAsXG4gICAgICBkZWZhdWx0QmVoYXZpb3I6IHtcbiAgICAgICAgb3JpZ2luLFxuICAgICAgICB2aWV3ZXJQcm90b2NvbFBvbGljeTogY2xvdWRmcm9udC5WaWV3ZXJQcm90b2NvbFBvbGljeS5SRURJUkVDVF9UT19IVFRQUyxcbiAgICAgICAgY2FjaGVQb2xpY3k6IGNsb3VkZnJvbnQuQ2FjaGVQb2xpY3kuQ0FDSElOR19ESVNBQkxFRCxcbiAgICAgICAgb3JpZ2luUmVxdWVzdFBvbGljeTogY2xvdWRmcm9udC5PcmlnaW5SZXF1ZXN0UG9saWN5LkFMTF9WSUVXRVJfRVhDRVBUX0hPU1RfSEVBREVSLFxuICAgICAgICBhbGxvd2VkTWV0aG9kczogY2xvdWRmcm9udC5BbGxvd2VkTWV0aG9kcy5BTExPV19BTEwsXG4gICAgICB9LFxuICAgICAgZG9tYWluTmFtZXM6IHB1YmxpY0RvbWFpbk5hbWVzLFxuICAgICAgY2VydGlmaWNhdGU6IHZpZXdlckNlcnRpZmljYXRlLFxuICAgICAgbWluaW11bVByb3RvY29sVmVyc2lvbjogUkVDT01NRU5ERURfQ0xPVURfRlJPTlRfU0VDVVJJVFlfUE9MSUNZLFxuICAgICAgd2ViQWNsSWQ6IHRoaXMuZWRnZVdlYkFjbEFybixcbiAgICB9KTtcbiAgICB0aGlzLmRpc3RyaWJ1dGlvbiA9IGRpc3RyaWJ1dGlvbjtcblxuICAgIGZvciAoY29uc3QgW2luZGV4LCBuYW1lXSBvZiBwdWJsaWNEb21haW5OYW1lcy5lbnRyaWVzKCkpIHtcbiAgICAgIGNvbnN0IHJlY29yZE5hbWUgPSByZWxhdGl2ZVJlY29yZE5hbWUobmFtZSwgcHVibGljSG9zdGVkWm9uZSk7XG4gICAgICBjb25zdCB0YXJnZXQgPSByb3V0ZTUzLlJlY29yZFRhcmdldC5mcm9tQWxpYXMobmV3IHJvdXRlNTN0YXJnZXRzLkNsb3VkRnJvbnRUYXJnZXQoZGlzdHJpYnV0aW9uKSk7XG4gICAgICBuZXcgcm91dGU1My5BUmVjb3JkKHRoaXMsIGBQdWJsaWNBbGlhc1JlY29yZCR7aW5kZXh9YCwgeyB6b25lOiBwdWJsaWNIb3N0ZWRab25lLCByZWNvcmROYW1lLCB0YXJnZXQgfSk7XG4gICAgICBuZXcgcm91dGU1My5BYWFhUmVjb3JkKHRoaXMsIGBQdWJsaWNBbGlhc1JlY29yZElwdjYke2luZGV4fWAsIHsgem9uZTogcHVibGljSG9zdGVkWm9uZSwgcmVjb3JkTmFtZSwgdGFyZ2V0IH0pO1xuICAgIH1cblxuICAgIGlmIChraW5kID09PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlLaW5kLlJFU1RfQVBJKSB7XG4gICAgICAvLyBSdWxlIDM6IHRoZSBSRVNUIHN0YWdlIHRha2VzIGEgUkVHSU9OQUwtc2NvcGUgQUNMIGFuZCBpdHMgYXNzb2NpYXRpb24sXG4gICAgICAvLyBidWlsdCBmcm9tIHRoZSBzYW1lIHNoaXBwZWQgYmFzZWxpbmUuXG4gICAgICBjb25zdCByZWdpb25hbFdlYkFjbCA9IG5ldyB3YWZ2Mi5DZm5XZWJBQ0wodGhpcywgXCJSZWdpb25hbFdlYkFjbFwiLCB7XG4gICAgICAgIG5hbWU6IGAke25hbWVQcmVmaXh9LXJlZ2lvbmFsYCxcbiAgICAgICAgc2NvcGU6IFwiUkVHSU9OQUxcIixcbiAgICAgICAgZGVmYXVsdEFjdGlvbjogeyBhbGxvdzoge30gfSxcbiAgICAgICAgcnVsZXM6IHByb3RlY3RlZEFwaVdlYkFjbFJ1bGVzKHByb3BzLnJ1bGVBZGRpdGlvbnMsIGAke21ldHJpY1ByZWZpeH1yZWdpb25hbGApLFxuICAgICAgICB2aXNpYmlsaXR5Q29uZmlnOiB2aXNpYmlsaXR5KGAke21ldHJpY1ByZWZpeH1yZWdpb25hbGApLFxuICAgICAgfSk7XG4gICAgICB0aGlzLnJlZ2lvbmFsV2ViQWNsID0gcmVnaW9uYWxXZWJBY2w7XG4gICAgICBhdHRhY2hQcm90ZWN0ZWRBcGlEZWNpc2lvbkxvZyh0aGlzLCBcIlJlZ2lvbmFsV2ViQWNsXCIsIHtcbiAgICAgICAgd2ViQWNsOiByZWdpb25hbFdlYkFjbCxcbiAgICAgICAgbG9nR3JvdXBOYW1lU3VmZml4OiBgJHtuYW1lUHJlZml4fS1yZWdpb25hbGAsXG4gICAgICAgIHBvbGljeU5hbWVTdWZmaXg6IGAke25hbWVQcmVmaXh9LXJlZ2lvbmFsYCxcbiAgICAgIH0pO1xuICAgICAgdGhpcy5yZWdpb25hbFdhZkFzc29jaWF0aW9uID0gbmV3IHdhZnYyLkNmbldlYkFDTEFzc29jaWF0aW9uKHRoaXMsIFwiUmVnaW9uYWxXZWJBY2xBc3NvY2lhdGlvblwiLCB7XG4gICAgICAgIHJlc291cmNlQXJuOiByZXN0QXBpU3RhZ2VBcm4ocHJvcHMucmVzdEFwaSBhcyBhcGlndy5SZXN0QXBpLCAocHJvcHMucmVzdFN0YWdlID8/IChwcm9wcy5yZXN0QXBpIGFzIGFwaWd3LlJlc3RBcGkpLmRlcGxveW1lbnRTdGFnZSkgYXMgYXBpZ3cuU3RhZ2UpLFxuICAgICAgICB3ZWJBY2xBcm46IHJlZ2lvbmFsV2ViQWNsLmF0dHJBcm4sXG4gICAgICB9KTtcbiAgICB9XG4gIH1cbn1cblxuLyoqXG4gKiBUaGUgbGVnaXRpbWF0ZS1qb3VybmV5IGJ1ZGdldCB0aGUgc2hpcHBlZCBiYXNlbGluZSBpcyBzaXplZCB0bywgcmUtZXhwb3J0ZWRcbiAqIHNvIGEgY29uc3VtZXIgY2FuIHJlYWQgdGhlIGNhcCBpdCBpbmhlcml0cy5cbiAqL1xuZXhwb3J0IGNvbnN0IEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9CVURHRVQgPSBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQ7XG5cbmZ1bmN0aW9uIHZpc2liaWxpdHkobWV0cmljTmFtZTogc3RyaW5nKTogd2FmdjIuQ2ZuV2ViQUNMLlZpc2liaWxpdHlDb25maWdQcm9wZXJ0eSB7XG4gIHJldHVybiB7XG4gICAgY2xvdWRXYXRjaE1ldHJpY3NFbmFibGVkOiB0cnVlLFxuICAgIG1ldHJpY05hbWU6IHNhbml0aXplV2FmTWV0cmljTmFtZShtZXRyaWNOYW1lKSxcbiAgICBzYW1wbGVkUmVxdWVzdHNFbmFibGVkOiB0cnVlLFxuICB9O1xufVxuXG5mdW5jdGlvbiByZXF1aXJlQ29uc3VtZXJEb21haW4oaW5wdXQ6IHN0cmluZywgcHJvcDogc3RyaW5nLCByb2xlOiBzdHJpbmcpOiBzdHJpbmcge1xuICBjb25zdCBkb21haW4gPSBTdHJpbmcoaW5wdXQgPz8gXCJcIikudHJpbSgpLnJlcGxhY2UoL1xcLiQvLCBcIlwiKTtcbiAgaWYgKCFkb21haW4pIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyAke3Byb3B9OiAke3JvbGV9IGhhcyBubyBuYW1lYCk7XG4gIH1cbiAgaWYgKC9cXC5leGVjdXRlLWFwaVxcLi9pLnRlc3QoZG9tYWluKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyAke3Byb3B9ID0gJyR7ZG9tYWlufSc6IGEgcmF3IGV4ZWN1dGUtYXBpIGhvc3QgY2Fubm90IGJlICR7cm9sZX0gZm9yIGFuIEFQSSB3aG9zZSBkZWZhdWx0IGVuZHBvaW50IGlzIGRpc2FibGVkIOKAlCBzdWNoIGEgaG9zdCBhbnN3ZXJzIDQwNCBvbiBldmVyeSByb3V0ZSwgYW5kIHRoZSBvcmlnaW4gaXMgdGhlIEFQSSBHYXRld2F5IGN1c3RvbSBkb21haW4gaW5zdGVhZCAocnVsZSAyKWAsXG4gICAgKTtcbiAgfVxuICBpZiAoLyhefFxcLilhbWF6b25hd3NcXC5jb20kL2kudGVzdChkb21haW4pKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzICR7cHJvcH0gPSAnJHtkb21haW59JzogJHtyb2xlfSBtdXN0IGJlIGEgZG9tYWluIHRoZSBjb25zdW1lciBjb250cm9scywgbm90IGFuIEFXUy1vd25lZCBob3N0bmFtZWAsXG4gICAgKTtcbiAgfVxuICByZXR1cm4gZG9tYWluO1xufVxuXG5mdW5jdGlvbiByZXF1aXJlUHVibGljRG9tYWluTmFtZXMoaW5wdXQ6IHN0cmluZ1tdLCBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmcpOiBzdHJpbmdbXSB7XG4gIGNvbnN0IG5hbWVzID0gKGlucHV0ID8/IFtdKS5tYXAoKHZhbHVlKSA9PiByZXF1aXJlQ29uc3VtZXJEb21haW4odmFsdWUsIFwicHJvcHMucHVibGljRG9tYWluTmFtZXNcIiwgXCJhIHB1YmxpYyB2aWV3ZXIgZG9tYWluXCIpKTtcbiAgaWYgKG5hbWVzLmxlbmd0aCA9PT0gMCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIFwiQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlcXVpcmVzIHByb3BzLnB1YmxpY0RvbWFpbk5hbWVzOiBhIGRpc3RyaWJ1dGlvbiB3aXRoIG5vIGFsaWFzIGFuc3dlcnMgb25seSBpdHMgY2xvdWRmcm9udC5uZXQgbmFtZSwgd2hpY2ggdGhlIGVkZ2Ugd2ViIEFDTCBkb2VzIG5vdCBmcm9udCB0aGUgQVBJIGZvclwiLFxuICAgICk7XG4gIH1cbiAgY29uc3Qgc2VlbiA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuICBmb3IgKGNvbnN0IG5hbWUgb2YgbmFtZXMpIHtcbiAgICBpZiAobmFtZSA9PT0gb3JpZ2luRG9tYWluTmFtZSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgcHVibGljRG9tYWluTmFtZXMgPSAnJHtuYW1lfSc6IGl0IGlzIGFsc28gcHJvcHMub3JpZ2luRG9tYWluTmFtZSwgYW5kIHRoZSBwdWJsaWMgYWxpYXMgYW5kIHRoZSBvcmlnaW4gd291bGQgYmUgdGhlIHNhbWUgbmFtZWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAoc2Vlbi5oYXMobmFtZSkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgdGhlIGR1cGxpY2F0ZSBwdWJsaWMgZG9tYWluICcke25hbWV9J2ApO1xuICAgIH1cbiAgICBzZWVuLmFkZChuYW1lKTtcbiAgfVxuICByZXR1cm4gbmFtZXM7XG59XG5cbi8vIFRoZSBzaGFwZSBvZiBhIFdBRnYyIHdlYiBBQ0wgQVJOLCBncm91cCBieSBncm91cDogdGhlIHBhcnRpdGlvbiwgdGhlIHNlcnZpY2UsXG4vLyB0aGUgcmVnaW9uLCB0aGUgYWNjb3VudCBhbmQgdGhlIHJlc291cmNlIOKAlCB3aG9zZSBmaXJzdCBzZWdtZW50IGlzIHRoZSBBQ0wnc1xuLy8gc2NvcGUuIEFuY2hvcmVkIGF0IGJvdGggZW5kcyBhbmQgbWF0Y2hlZCBhcyBhIHdob2xlLCBzbyBhIHZhbHVlIHRoYXQgbWVyZWx5XG4vLyBjb250YWlucyBhIHNjb3BlIHdvcmQgc29tZXdoZXJlIGluIGl0cyBuYW1lLCBwYXRoIG9yIGFjY291bnQgY2Fubm90IHBhc3MgZm9yIGFuXG4vLyBBUk4gb2YgdGhhdCBzY29wZS5cbmNvbnN0IFdBRlYyX1dFQl9BQ0xfQVJOID1cbiAgL15hcm46KGF3c3xhd3MtY258YXdzLXVzLWdvdik6d2FmdjI6KFthLXowLTktXSspOihcXGR7MTJ9KTooZ2xvYmFsfHJlZ2lvbmFsKVxcL3dlYmFjbFxcLyhbQS1aYS16MC05Xy1dKylcXC8oWzAtOUEtWmEtei1dKykkLztcblxuZnVuY3Rpb24gcmVmdXNlUmVnaW9uYWxFZGdlV2ViQWNsQXJuKGFybjogc3RyaW5nLCBvcmlnaW5Eb21haW5OYW1lOiBzdHJpbmcpOiB2b2lkIHtcbiAgY29uc3QgdmFsdWUgPSBTdHJpbmcoYXJuID8/IFwiXCIpLnRyaW0oKTtcbiAgaWYgKCF2YWx1ZSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBhbiBlbXB0eSBwcm9wcy5lZGdlV2ViQWNsQXJuICgke29yaWdpbkRvbWFpbk5hbWV9KTogb21pdCB0aGUgcHJvcCB0byBoYXZlIHRoZSBjb25zdHJ1Y3QgY3JlYXRlIHRoZSBDTE9VREZST05ULXNjb3BlIEFDTGAsXG4gICAgKTtcbiAgfVxuICBjb25zdCBwYXJzZWQgPSBXQUZWMl9XRUJfQUNMX0FSTi5leGVjKHZhbHVlKTtcbiAgaWYgKHBhcnNlZCA9PT0gbnVsbCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5lZGdlV2ViQWNsQXJuID0gJyR7dmFsdWV9JyAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IGl0IGlzIG5vdCBhIFdBRnYyIHdlYiBBQ0wgQVJOLCBhbmQgYSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbidzIHdlYiBBQ0wgaXMgb25lIOKAlCBhcm46PHBhcnRpdGlvbj46d2FmdjI6dXMtZWFzdC0xOjxhY2NvdW50PjpnbG9iYWwvd2ViYWNsLzxuYW1lPi88aWQ+IChydWxlIDMpYCxcbiAgICApO1xuICB9XG4gIGNvbnN0IHJlZ2lvbiA9IHBhcnNlZFsyXTtcbiAgY29uc3Qgc2NvcGUgPSBwYXJzZWRbNF07XG4gIGlmIChzY29wZSAhPT0gXCJnbG9iYWxcIikge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBwcm9wcy5lZGdlV2ViQWNsQXJuID0gJyR7dmFsdWV9JyAoJHtvcmlnaW5Eb21haW5OYW1lfSk6IGl0IGlzIGEgUkVHSU9OQUwtc2NvcGUgd2ViIEFDTCwgYW5kIGEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24gdGFrZXMgYSBDTE9VREZST05ULXNjb3BlIG9uZSAocnVsZSAzKWAsXG4gICAgKTtcbiAgfVxuICBpZiAocmVnaW9uICE9PSBcInVzLWVhc3QtMVwiKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHByb3BzLmVkZ2VXZWJBY2xBcm4gPSAnJHt2YWx1ZX0nICgke29yaWdpbkRvbWFpbk5hbWV9KTogYSBDTE9VREZST05ULXNjb3BlIHdlYiBBQ0wgQVJOIG5hbWVzIHRoZSB1cy1lYXN0LTEgcmVnaW9uIHRoZSBBQ0wgbGl2ZXMgaW4sIGFuZCB0aGlzIEFSTiBuYW1lcyAke3JlZ2lvbn0gKHJ1bGUgMylgLFxuICAgICk7XG4gIH1cbn1cblxuLy8gVGhlIHJlZ2lvbiBpcyBzZXR0bGVkIGJlZm9yZSB0aGlzIHJ1bnM6IHJlcXVpcmVVc0Vhc3RPbmUgcmVmdXNlcyBhbnkgc3RhY2sgdGhhdFxuLy8gc3ludGhlc2l6ZXMgZm9yIGEgcmVnaW9uIG90aGVyIHRoYW4gdXMtZWFzdC0xLCBzbyBhIGNlcnRpZmljYXRlIGF1dGhvcmVkIGhlcmVcbi8vIGlzIGFsd2F5cyBvbmUgdGhlIGRpc3RyaWJ1dGlvbiBjYW4gcHJlc2VudC5cbmZ1bmN0aW9uIGNyZWF0ZVZpZXdlckNlcnRpZmljYXRlKFxuICBzY29wZTogQ29uc3RydWN0LFxuICBwdWJsaWNEb21haW5OYW1lczogc3RyaW5nW10sXG4gIHpvbmU6IHJvdXRlNTMuSUhvc3RlZFpvbmUsXG4pOiBhY20uSUNlcnRpZmljYXRlIHtcbiAgcmV0dXJuIG5ldyBBcHBUaGVvcnlDZXJ0aWZpY2F0ZShzY29wZSwgXCJWaWV3ZXJDZXJ0aWZpY2F0ZVwiLCB7XG4gICAgZG9tYWluTmFtZTogcHVibGljRG9tYWluTmFtZXNbMF0sXG4gICAgc3ViamVjdEFsdGVybmF0aXZlTmFtZXM6IHB1YmxpY0RvbWFpbk5hbWVzLmxlbmd0aCA+IDEgPyBwdWJsaWNEb21haW5OYW1lcy5zbGljZSgxKSA6IHVuZGVmaW5lZCxcbiAgICBob3N0ZWRab25lOiB6b25lLFxuICB9KS5jZXJ0aWZpY2F0ZTtcbn1cblxuLy8gQSBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbidzIENMT1VERlJPTlQtc2NvcGUgd2ViIEFDTCBhbmQgaXRzIHZpZXdlciBjZXJ0aWZpY2F0ZVxuLy8gYm90aCBsaXZlIGluIHVzLWVhc3QtMSwgYW5kIHRoaXMgY29uc3RydWN0IGF1dGhvcnMgdGhlIGRpc3RyaWJ1dGlvbiwgc28gdGhlXG4vLyB3aG9sZSBjb25zdHJ1Y3QgaXMgdXMtZWFzdC0xIG9ubHkuIFRoZSByZWZ1c2FsIGlzIHN0YXRlZCBvbmNlLCB3aXRoIHRoZSByZWFzb25cbi8vIGFuZCB0aGUgcmVnaW9uLCBhbmQgaXQgaG9sZHMgd2hhdGV2ZXIgdGhlIGNvbnN1bWVyIHN1cHBsaWVkOiBhbiBlYXJsaWVyIG1lc3NhZ2Vcbi8vIGNsYWltZWQgdGhlIGNvbnN0cnVjdCBcInJlcXVpcmVzIHByb3BzLnZpZXdlckNlcnRpZmljYXRlXCIgZm9yIGEgc3RhY2sgdGhlXG4vLyBjb25zdHJ1Y3QgcmVmdXNlcyBhbnl3YXksIGFuZCBhbm90aGVyIG5hbWVkIHRoZSBlZGdlIEFDTCBhcyB0aGUgdGhpbmcgdGhhdCBoYWRcbi8vIHRvIGJlIGF1dGhvcmVkIGluIHVzLWVhc3QtMSB3aGVuIHRoZSBjb25zdW1lciBoYWQgc3VwcGxpZWQgYW4gQVJOIGluc3RlYWQuXG5mdW5jdGlvbiByZXF1aXJlVXNFYXN0T25lKHNjb3BlOiBDb25zdHJ1Y3QsIG9yaWdpbkRvbWFpbk5hbWU6IHN0cmluZyk6IHZvaWQge1xuICBjb25zdCByZWdpb24gPSBTdGFjay5vZihzY29wZSkucmVnaW9uO1xuICBpZiAoVG9rZW4uaXNVbnJlc29sdmVkKHJlZ2lvbikpIHJldHVybjtcbiAgaWYgKFN0cmluZyhyZWdpb24pICE9PSBcInVzLWVhc3QtMVwiKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIGEgc3RhY2sgdGhhdCBzeW50aGVzaXplcyBmb3IgJHtTdHJpbmcocmVnaW9uKX0gKCR7b3JpZ2luRG9tYWluTmFtZX0pOiB0aGUgY29uc3RydWN0IGlzIHVzLWVhc3QtMSBvbmx5LCBiZWNhdXNlIGEgQ2xvdWRGcm9udCBkaXN0cmlidXRpb24ncyBDTE9VREZST05ULXNjb3BlIHdlYiBBQ0wgYW5kIGl0cyB2aWV3ZXIgY2VydGlmaWNhdGUgYm90aCBsaXZlIGluIHVzLWVhc3QtMS4gU3VwcGx5aW5nIHByb3BzLnZpZXdlckNlcnRpZmljYXRlIG9yIHByb3BzLmVkZ2VXZWJBY2xBcm4gZG9lcyBub3QgY2hhbmdlIHRoYXQg4oCUIGRlcGxveSB0aGUgc3RhY2sgaW4gdXMtZWFzdC0xYCxcbiAgICApO1xuICB9XG59XG5cbmZ1bmN0aW9uIHJlcXVpcmVEZWZhdWx0Q2hpbGQoYXBpOiB1bmtub3duLCByZXNvdXJjZVR5cGU6IHN0cmluZywgcHJvcDogc3RyaW5nKTogQ2ZuUmVzb3VyY2Uge1xuICBjb25zdCBjaGlsZCA9IChhcGkgYXMgeyBub2RlPzogeyBkZWZhdWx0Q2hpbGQ/OiB7IGNmblJlc291cmNlVHlwZT86IHN0cmluZyB9IH0gfSk/Lm5vZGU/LmRlZmF1bHRDaGlsZDtcbiAgaWYgKCFjaGlsZCB8fCBjaGlsZC5jZm5SZXNvdXJjZVR5cGUgIT09IHJlc291cmNlVHlwZSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgJHtwcm9wfSB0byByZXNvbHZlIHRvIGFuICR7cmVzb3VyY2VUeXBlfTogdGhlIGRlZmF1bHQgZW5kcG9pbnQgY2FuIG9ubHkgYmUgZGlzYWJsZWQgb24gdGhhdCByZXNvdXJjZSwgc28gdGhlIGNvbnN0cnVjdCByZWZ1c2VzIHRvIHN5bnRoZXNpemUgYSBzdGFnZSB3aG9zZSBkaXJlY3Qgb3JpZ2luIHdvdWxkIHF1aWV0bHkgc3RheSBvcGVuYCxcbiAgICApO1xuICB9XG4gIHJldHVybiBjaGlsZCBhcyBDZm5SZXNvdXJjZTtcbn1cblxuLyoqXG4gKiBFc3RhYmxpc2ggYERpc2FibGVFeGVjdXRlQXBpRW5kcG9pbnQ6IHRydWVgIG9uIHRoZSBBUEkncyBvd24gQ2xvdWRGb3JtYXRpb25cbiAqIHJlc291cmNlLCBhbmQgcHJvdmUgYXQgc3ludGhlc2lzIHRoYXQgdGhlIGVtaXR0ZWQgdGVtcGxhdGUgc3RpbGwgY2FycmllcyBpdC5cbiAqXG4gKiBUaGUgd3JpdGUgaXMgYGFkZFByb3BlcnR5T3ZlcnJpZGVgOiB0aGUgQVBJIGJlbG9uZ3MgdG8gdGhlIGNvbnN1bWVyLCBzbyBpdFxuICogd2FzIGNvbnN0cnVjdGVkIOKAlCBhbmQgaXRzIEwxIGJ1aWx0IOKAlCBiZWZvcmUgdGhpcyBjb25zdHJ1Y3QgcmFuLCB3aGljaCBtYWtlc1xuICogdGhlIG92ZXJyaWRlIHRoZSBvbmUgd3JpdGUgdGhhdCByZWFjaGVzIHRoZSB0ZW1wbGF0ZSByZWdhcmRsZXNzIG9mIHdoZW4gdGhlXG4gKiBMMSBjYXB0dXJlZCBpdHMgcHJvcGVydGllcy4gYEFwcFRoZW9yeU1jcFNlcnZlcmAncyBhdHRhY2gtbW9kZSBwcm9vZiBhbmQgdGhpc1xuICogY29uc3RydWN0IGJvdGggcmVhZCB0aGUgcG9zdHVyZSBiYWNrIHRocm91Z2ggYGFwaURlZmF1bHRFbmRwb2ludFBvc3R1cmVgLCBzb1xuICogdGhlIHByb29mIHJlY29nbmlzZXMgdGhpcyB3cml0ZSBhcyB0aGUgcG9zdHVyZSBpdCBpcy5cbiAqXG4gKiBUaGUgcHJvb2YgaXMgaGVyZSBhcyB3ZWxsIGFzIGluIHRoZSBjb25zdW1lcidzIG93biBjb25zdHJ1Y3QgYmVjYXVzZSB0aGVcbiAqIGNvbnN0cnVjdCdzIHByb21pc2UgaXMgYSBwcm9wZXJ0eSBvZiB0aGUgZW1pdHRlZCB0ZW1wbGF0ZTogYSBsYXRlclxuICogYGFkZFByb3BlcnR5RGVsZXRpb25PdmVycmlkZWAvYGFkZFByb3BlcnR5T3ZlcnJpZGVgIHRoYXQgcmVvcGVucyB0aGUgZGVmYXVsdFxuICogZW5kcG9pbnQgZmFpbHMgc3ludGhlc2lzIGJ5IG5hbWUgaW5zdGVhZCBvZiBsZWF2aW5nIGEgXCJwcm90ZWN0ZWRcIiBBUEkgd2hvc2VcbiAqIGRpcmVjdCBvcmlnaW4gYW5zd2Vycy5cbiAqL1xuZnVuY3Rpb24gZXN0YWJsaXNoRGVmYXVsdEVuZHBvaW50UG9zdHVyZShcbiAgc2NvcGU6IENvbnN0cnVjdCxcbiAgY2ZuQXBpOiBDZm5SZXNvdXJjZSxcbiAgb3JpZ2luRG9tYWluTmFtZTogc3RyaW5nLFxuKTogdm9pZCB7XG4gIGNmbkFwaS5hZGRQcm9wZXJ0eU92ZXJyaWRlKEFQSV9ERUZBVUxUX0VORFBPSU5UX1BST1BFUlRZLCB0cnVlKTtcbiAgY29uc3Qgc3RhY2sgPSBTdGFjay5vZihzY29wZSk7XG4gIHN0YWNrLm5vZGUuYWRkVmFsaWRhdGlvbih7XG4gICAgdmFsaWRhdGU6ICgpID0+IHtcbiAgICAgIGNvbnN0IHBvc3R1cmUgPSBhcGlEZWZhdWx0RW5kcG9pbnRQb3N0dXJlKHNjb3BlLCBjZm5BcGkpO1xuICAgICAgaWYgKHBvc3R1cmUuZGlzYWJsZWQpIHJldHVybiBbXTtcbiAgICAgIHJldHVybiBbXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgJHtjZm5BcGkubm9kZS5wYXRofSB0byBrZWVwICR7QVBJX0RFRkFVTFRfRU5EUE9JTlRfUFJPUEVSVFl9PXRydWUgKCR7b3JpZ2luRG9tYWluTmFtZX0pOiAke2Rlc2NyaWJlQXBpRGVmYXVsdEVuZHBvaW50UG9zdHVyZShwb3N0dXJlKX0sIHNvIHRoZSBkZWZhdWx0IGV4ZWN1dGUtYXBpIGVuZHBvaW50IHdvdWxkIGFuc3dlciBiZXNpZGUgdGhlIGN1c3RvbSBkb21haW5gLFxuICAgICAgXTtcbiAgICB9LFxuICB9KTtcbn1cblxuZnVuY3Rpb24gcmVsYXRpdmVSZWNvcmROYW1lKGRvbWFpbk5hbWU6IHN0cmluZywgem9uZTogcm91dGU1My5JSG9zdGVkWm9uZSk6IHN0cmluZyB7XG4gIGNvbnN0IGZxZG4gPSBTdHJpbmcoZG9tYWluTmFtZSA/PyBcIlwiKS50cmltKCkucmVwbGFjZSgvXFwuJC8sIFwiXCIpO1xuICBjb25zdCB6b25lTmFtZSA9IFN0cmluZyh6b25lLnpvbmVOYW1lID8/IFwiXCIpLnRyaW0oKS5yZXBsYWNlKC9cXC4kLywgXCJcIik7XG4gIGlmICghem9uZU5hbWUpIHJldHVybiBmcWRuO1xuICBpZiAoZnFkbiA9PT0gem9uZU5hbWUpIHJldHVybiBcIlwiO1xuICBjb25zdCBzdWZmaXggPSBgLiR7em9uZU5hbWV9YDtcbiAgaWYgKGZxZG4uZW5kc1dpdGgoc3VmZml4KSkgcmV0dXJuIGZxZG4uc2xpY2UoMCwgLXN1ZmZpeC5sZW5ndGgpO1xuICByZXR1cm4gZnFkbjtcbn1cbiJdfQ==