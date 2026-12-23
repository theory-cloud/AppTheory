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
exports.configureRestApiRegionalWaf = configureRestApiRegionalWaf;
exports.restApiStageArn = restApiStageArn;
const aws_cdk_lib_1 = require("aws-cdk-lib");
const wafv2 = __importStar(require("aws-cdk-lib/aws-wafv2"));
function configureRestApiRegionalWaf(scope, api, stage, input, defaultMetricName) {
    const options = input === true || input === false ? {} : input;
    const webAcl = options.webAclArn ? undefined : createWebAcl(scope, options, defaultMetricName);
    const association = new wafv2.CfnWebACLAssociation(scope, "WebAclAssociation", {
        resourceArn: restApiStageArn(api, stage),
        webAclArn: options.webAclArn ?? webAcl.attrArn,
    });
    return { webAcl, wafAssociation: association };
}
function createWebAcl(scope, options, defaultMetricName) {
    const baseName = sanitizeMetricName(options.metricName ?? options.name ?? defaultMetricName);
    const rules = [
        {
            name: "AWSManagedRulesCommonRuleSet",
            priority: 0,
            overrideAction: { none: {} },
            statement: {
                managedRuleGroupStatement: {
                    vendorName: "AWS",
                    name: "AWSManagedRulesCommonRuleSet",
                },
            },
            visibilityConfig: wafVisibility(`${baseName}Common`),
        },
    ];
    if (options.rateLimit !== undefined) {
        const limit = Math.trunc(options.rateLimit);
        if (limit <= 0) {
            throw new Error("AppTheory regional WAF rateLimit must be greater than zero");
        }
        rules.push({
            name: "RateLimit",
            priority: 1,
            action: { block: {} },
            statement: {
                rateBasedStatement: {
                    limit,
                    aggregateKeyType: "IP",
                },
            },
            visibilityConfig: wafVisibility(`${baseName}RateLimit`),
        });
    }
    return new wafv2.CfnWebACL(scope, "WebAcl", {
        name: options.name,
        scope: "REGIONAL",
        defaultAction: { allow: {} },
        visibilityConfig: wafVisibility(baseName),
        rules,
    });
}
/**
 * The ARN a REGIONAL-scope WAFv2 association targets for a REST API stage:
 * `arn:${partition}:apigateway:${region}::/restapis/${apiId}/stages/${stageName}`.
 *
 * Exported so the protected public API construct associates its REGIONAL-scope
 * ACL through the one ARN shape this repository already authors. There is no
 * equivalent for an API Gateway v2 HTTP API stage: AWS WAFv2 does not accept
 * that association at all.
 */
function restApiStageArn(api, stage) {
    return aws_cdk_lib_1.Stack.of(api).formatArn({
        service: "apigateway",
        account: "",
        resource: "/restapis",
        resourceName: `${api.restApiId}/stages/${stage.stageName}`,
        arnFormat: aws_cdk_lib_1.ArnFormat.SLASH_RESOURCE_NAME,
    });
}
function wafVisibility(metricName) {
    return {
        cloudWatchMetricsEnabled: true,
        metricName: sanitizeMetricName(metricName),
        sampledRequestsEnabled: true,
    };
}
function sanitizeMetricName(input) {
    const sanitized = String(input ?? "AppTheoryRestApi").replace(/[^A-Za-z0-9_-]/g, "");
    return sanitized || "AppTheoryRestApi";
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVzdC1hcGktd2FmLmpzIiwic291cmNlcyI6WyJyZXN0LWFwaS13YWYudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUErQztBQUUvQyxNQUFZLEtBQUssa0RBQThCO0FBVS9DLHFDQUNFLEtBQWdCLEVBQ2hCLEdBQWtCLEVBQ2xCLEtBQW1CLEVBQ25CLEtBQTRDLEVBQzVDLGlCQUF5QjtJQUV6QixNQUFNLE9BQU8sR0FBZ0MsS0FBSyxLQUFLLElBQUksSUFBSSxLQUFLLEtBQUssS0FBSyxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUMsQ0FBQyxDQUFDLEtBQUssQ0FBQztJQUM1RixNQUFNLE1BQU0sR0FBRyxPQUFPLENBQUMsU0FBUyxDQUFDLENBQUMsQ0FBQyxTQUFTLENBQUMsQ0FBQyxDQUFDLFlBQVksQ0FBQyxLQUFLLEVBQUUsT0FBTyxFQUFFLGlCQUFpQixDQUFDLENBQUM7SUFDL0YsTUFBTSxXQUFXLEdBQUcsSUFBSSxLQUFLLENBQUMsb0JBQW9CLENBQUMsS0FBSyxFQUFFLG1CQUFtQixFQUFFO1FBQzdFLFdBQVcsRUFBRSxlQUFlLENBQUMsR0FBRyxFQUFFLEtBQUssQ0FBQztRQUN4QyxTQUFTLEVBQUUsT0FBTyxDQUFDLFNBQVMsSUFBSSxNQUFPLENBQUMsT0FBTztLQUNoRCxDQUFDLENBQUM7SUFDSCxPQUFPLEVBQUUsTUFBTSxFQUFFLGNBQWMsRUFBRSxXQUFXLEVBQUUsQ0FBQztBQUNqRCxDQUFDO0FBRUQsU0FBUyxZQUFZLENBQ25CLEtBQWdCLEVBQ2hCLE9BQW9DLEVBQ3BDLGlCQUF5QjtJQUV6QixNQUFNLFFBQVEsR0FBRyxrQkFBa0IsQ0FBQyxPQUFPLENBQUMsVUFBVSxJQUFJLE9BQU8sQ0FBQyxJQUFJLElBQUksaUJBQWlCLENBQUMsQ0FBQztJQUM3RixNQUFNLEtBQUssR0FBbUM7UUFDNUM7WUFDRSxJQUFJLEVBQUUsOEJBQThCO1lBQ3BDLFFBQVEsRUFBRSxDQUFDO1lBQ1gsY0FBYyxFQUFFLEVBQUUsSUFBSSxFQUFFLEVBQUUsRUFBRTtZQUM1QixTQUFTLEVBQUU7Z0JBQ1QseUJBQXlCLEVBQUU7b0JBQ3pCLFVBQVUsRUFBRSxLQUFLO29CQUNqQixJQUFJLEVBQUUsOEJBQThCO2lCQUNyQzthQUNGO1lBQ0QsZ0JBQWdCLEVBQUUsYUFBYSxDQUFDLEdBQUcsUUFBUSxRQUFRLENBQUM7U0FDckQ7S0FDRixDQUFDO0lBRUYsSUFBSSxPQUFPLENBQUMsU0FBUyxLQUFLLFNBQVMsRUFBRSxDQUFDO1FBQ3BDLE1BQU0sS0FBSyxHQUFHLElBQUksQ0FBQyxLQUFLLENBQUMsT0FBTyxDQUFDLFNBQVMsQ0FBQyxDQUFDO1FBQzVDLElBQUksS0FBSyxJQUFJLENBQUMsRUFBRSxDQUFDO1lBQ2YsTUFBTSxJQUFJLEtBQUssQ0FBQyw0REFBNEQsQ0FBQyxDQUFDO1FBQ2hGLENBQUM7UUFDRCxLQUFLLENBQUMsSUFBSSxDQUFDO1lBQ1QsSUFBSSxFQUFFLFdBQVc7WUFDakIsUUFBUSxFQUFFLENBQUM7WUFDWCxNQUFNLEVBQUUsRUFBRSxLQUFLLEVBQUUsRUFBRSxFQUFFO1lBQ3JCLFNBQVMsRUFBRTtnQkFDVCxrQkFBa0IsRUFBRTtvQkFDbEIsS0FBSztvQkFDTCxnQkFBZ0IsRUFBRSxJQUFJO2lCQUN2QjthQUNGO1lBQ0QsZ0JBQWdCLEVBQUUsYUFBYSxDQUFDLEdBQUcsUUFBUSxXQUFXLENBQUM7U0FDeEQsQ0FBQyxDQUFDO0lBQ0wsQ0FBQztJQUVELE9BQU8sSUFBSSxLQUFLLENBQUMsU0FBUyxDQUFDLEtBQUssRUFBRSxRQUFRLEVBQUU7UUFDMUMsSUFBSSxFQUFFLE9BQU8sQ0FBQyxJQUFJO1FBQ2xCLEtBQUssRUFBRSxVQUFVO1FBQ2pCLGFBQWEsRUFBRSxFQUFFLEtBQUssRUFBRSxFQUFFLEVBQUU7UUFDNUIsZ0JBQWdCLEVBQUUsYUFBYSxDQUFDLFFBQVEsQ0FBQztRQUN6QyxLQUFLO0tBQ04sQ0FBQyxDQUFDO0FBQ0wsQ0FBQztBQUVEOzs7Ozs7OztHQVFHO0FBQ0gseUJBQWdDLEdBQWtCLEVBQUUsS0FBbUI7SUFDckUsT0FBTyxtQkFBSyxDQUFDLEVBQUUsQ0FBQyxHQUFHLENBQUMsQ0FBQyxTQUFTLENBQUM7UUFDN0IsT0FBTyxFQUFFLFlBQVk7UUFDckIsT0FBTyxFQUFFLEVBQUU7UUFDWCxRQUFRLEVBQUUsV0FBVztRQUNyQixZQUFZLEVBQUUsR0FBRyxHQUFHLENBQUMsU0FBUyxXQUFXLEtBQUssQ0FBQyxTQUFTLEVBQUU7UUFDMUQsU0FBUyxFQUFFLHVCQUFTLENBQUMsbUJBQW1CO0tBQ3pDLENBQUMsQ0FBQztBQUNMLENBQUM7QUFFRCxTQUFTLGFBQWEsQ0FBQyxVQUFrQjtJQUN2QyxPQUFPO1FBQ0wsd0JBQXdCLEVBQUUsSUFBSTtRQUM5QixVQUFVLEVBQUUsa0JBQWtCLENBQUMsVUFBVSxDQUFDO1FBQzFDLHNCQUFzQixFQUFFLElBQUk7S0FDN0IsQ0FBQztBQUNKLENBQUM7QUFFRCxTQUFTLGtCQUFrQixDQUFDLEtBQWE7SUFDdkMsTUFBTSxTQUFTLEdBQUcsTUFBTSxDQUFDLEtBQUssSUFBSSxrQkFBa0IsQ0FBQyxDQUFDLE9BQU8sQ0FBQyxpQkFBaUIsRUFBRSxFQUFFLENBQUMsQ0FBQztJQUNyRixPQUFPLFNBQVMsSUFBSSxrQkFBa0IsQ0FBQztBQUN6QyxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgQXJuRm9ybWF0LCBTdGFjayB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgYXBpZ3cgZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5XCI7XG5pbXBvcnQgKiBhcyB3YWZ2MiBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXdhZnYyXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG5pbXBvcnQgdHlwZSB7IEFwcFRoZW9yeVJlZ2lvbmFsV2FmT3B0aW9ucyB9IGZyb20gXCIuLi9yZWdpb25hbC13YWZcIjtcblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlSZXN0QXBpV2FmUmVzb3VyY2VzIHtcbiAgcmVhZG9ubHkgd2ViQWNsPzogd2FmdjIuQ2ZuV2ViQUNMO1xuICByZWFkb25seSB3YWZBc3NvY2lhdGlvbjogd2FmdjIuQ2ZuV2ViQUNMQXNzb2NpYXRpb247XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjb25maWd1cmVSZXN0QXBpUmVnaW9uYWxXYWYoXG4gIHNjb3BlOiBDb25zdHJ1Y3QsXG4gIGFwaTogYXBpZ3cuUmVzdEFwaSxcbiAgc3RhZ2U6IGFwaWd3LklTdGFnZSxcbiAgaW5wdXQ6IGJvb2xlYW4gfCBBcHBUaGVvcnlSZWdpb25hbFdhZk9wdGlvbnMsXG4gIGRlZmF1bHRNZXRyaWNOYW1lOiBzdHJpbmcsXG4pOiBBcHBUaGVvcnlSZXN0QXBpV2FmUmVzb3VyY2VzIHtcbiAgY29uc3Qgb3B0aW9uczogQXBwVGhlb3J5UmVnaW9uYWxXYWZPcHRpb25zID0gaW5wdXQgPT09IHRydWUgfHwgaW5wdXQgPT09IGZhbHNlID8ge30gOiBpbnB1dDtcbiAgY29uc3Qgd2ViQWNsID0gb3B0aW9ucy53ZWJBY2xBcm4gPyB1bmRlZmluZWQgOiBjcmVhdGVXZWJBY2woc2NvcGUsIG9wdGlvbnMsIGRlZmF1bHRNZXRyaWNOYW1lKTtcbiAgY29uc3QgYXNzb2NpYXRpb24gPSBuZXcgd2FmdjIuQ2ZuV2ViQUNMQXNzb2NpYXRpb24oc2NvcGUsIFwiV2ViQWNsQXNzb2NpYXRpb25cIiwge1xuICAgIHJlc291cmNlQXJuOiByZXN0QXBpU3RhZ2VBcm4oYXBpLCBzdGFnZSksXG4gICAgd2ViQWNsQXJuOiBvcHRpb25zLndlYkFjbEFybiA/PyB3ZWJBY2whLmF0dHJBcm4sXG4gIH0pO1xuICByZXR1cm4geyB3ZWJBY2wsIHdhZkFzc29jaWF0aW9uOiBhc3NvY2lhdGlvbiB9O1xufVxuXG5mdW5jdGlvbiBjcmVhdGVXZWJBY2woXG4gIHNjb3BlOiBDb25zdHJ1Y3QsXG4gIG9wdGlvbnM6IEFwcFRoZW9yeVJlZ2lvbmFsV2FmT3B0aW9ucyxcbiAgZGVmYXVsdE1ldHJpY05hbWU6IHN0cmluZyxcbik6IHdhZnYyLkNmbldlYkFDTCB7XG4gIGNvbnN0IGJhc2VOYW1lID0gc2FuaXRpemVNZXRyaWNOYW1lKG9wdGlvbnMubWV0cmljTmFtZSA/PyBvcHRpb25zLm5hbWUgPz8gZGVmYXVsdE1ldHJpY05hbWUpO1xuICBjb25zdCBydWxlczogd2FmdjIuQ2ZuV2ViQUNMLlJ1bGVQcm9wZXJ0eVtdID0gW1xuICAgIHtcbiAgICAgIG5hbWU6IFwiQVdTTWFuYWdlZFJ1bGVzQ29tbW9uUnVsZVNldFwiLFxuICAgICAgcHJpb3JpdHk6IDAsXG4gICAgICBvdmVycmlkZUFjdGlvbjogeyBub25lOiB7fSB9LFxuICAgICAgc3RhdGVtZW50OiB7XG4gICAgICAgIG1hbmFnZWRSdWxlR3JvdXBTdGF0ZW1lbnQ6IHtcbiAgICAgICAgICB2ZW5kb3JOYW1lOiBcIkFXU1wiLFxuICAgICAgICAgIG5hbWU6IFwiQVdTTWFuYWdlZFJ1bGVzQ29tbW9uUnVsZVNldFwiLFxuICAgICAgICB9LFxuICAgICAgfSxcbiAgICAgIHZpc2liaWxpdHlDb25maWc6IHdhZlZpc2liaWxpdHkoYCR7YmFzZU5hbWV9Q29tbW9uYCksXG4gICAgfSxcbiAgXTtcblxuICBpZiAob3B0aW9ucy5yYXRlTGltaXQgIT09IHVuZGVmaW5lZCkge1xuICAgIGNvbnN0IGxpbWl0ID0gTWF0aC50cnVuYyhvcHRpb25zLnJhdGVMaW1pdCk7XG4gICAgaWYgKGxpbWl0IDw9IDApIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeSByZWdpb25hbCBXQUYgcmF0ZUxpbWl0IG11c3QgYmUgZ3JlYXRlciB0aGFuIHplcm9cIik7XG4gICAgfVxuICAgIHJ1bGVzLnB1c2goe1xuICAgICAgbmFtZTogXCJSYXRlTGltaXRcIixcbiAgICAgIHByaW9yaXR5OiAxLFxuICAgICAgYWN0aW9uOiB7IGJsb2NrOiB7fSB9LFxuICAgICAgc3RhdGVtZW50OiB7XG4gICAgICAgIHJhdGVCYXNlZFN0YXRlbWVudDoge1xuICAgICAgICAgIGxpbWl0LFxuICAgICAgICAgIGFnZ3JlZ2F0ZUtleVR5cGU6IFwiSVBcIixcbiAgICAgICAgfSxcbiAgICAgIH0sXG4gICAgICB2aXNpYmlsaXR5Q29uZmlnOiB3YWZWaXNpYmlsaXR5KGAke2Jhc2VOYW1lfVJhdGVMaW1pdGApLFxuICAgIH0pO1xuICB9XG5cbiAgcmV0dXJuIG5ldyB3YWZ2Mi5DZm5XZWJBQ0woc2NvcGUsIFwiV2ViQWNsXCIsIHtcbiAgICBuYW1lOiBvcHRpb25zLm5hbWUsXG4gICAgc2NvcGU6IFwiUkVHSU9OQUxcIixcbiAgICBkZWZhdWx0QWN0aW9uOiB7IGFsbG93OiB7fSB9LFxuICAgIHZpc2liaWxpdHlDb25maWc6IHdhZlZpc2liaWxpdHkoYmFzZU5hbWUpLFxuICAgIHJ1bGVzLFxuICB9KTtcbn1cblxuLyoqXG4gKiBUaGUgQVJOIGEgUkVHSU9OQUwtc2NvcGUgV0FGdjIgYXNzb2NpYXRpb24gdGFyZ2V0cyBmb3IgYSBSRVNUIEFQSSBzdGFnZTpcbiAqIGBhcm46JHtwYXJ0aXRpb259OmFwaWdhdGV3YXk6JHtyZWdpb259OjovcmVzdGFwaXMvJHthcGlJZH0vc3RhZ2VzLyR7c3RhZ2VOYW1lfWAuXG4gKlxuICogRXhwb3J0ZWQgc28gdGhlIHByb3RlY3RlZCBwdWJsaWMgQVBJIGNvbnN0cnVjdCBhc3NvY2lhdGVzIGl0cyBSRUdJT05BTC1zY29wZVxuICogQUNMIHRocm91Z2ggdGhlIG9uZSBBUk4gc2hhcGUgdGhpcyByZXBvc2l0b3J5IGFscmVhZHkgYXV0aG9ycy4gVGhlcmUgaXMgbm9cbiAqIGVxdWl2YWxlbnQgZm9yIGFuIEFQSSBHYXRld2F5IHYyIEhUVFAgQVBJIHN0YWdlOiBBV1MgV0FGdjIgZG9lcyBub3QgYWNjZXB0XG4gKiB0aGF0IGFzc29jaWF0aW9uIGF0IGFsbC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHJlc3RBcGlTdGFnZUFybihhcGk6IGFwaWd3LlJlc3RBcGksIHN0YWdlOiBhcGlndy5JU3RhZ2UpOiBzdHJpbmcge1xuICByZXR1cm4gU3RhY2sub2YoYXBpKS5mb3JtYXRBcm4oe1xuICAgIHNlcnZpY2U6IFwiYXBpZ2F0ZXdheVwiLFxuICAgIGFjY291bnQ6IFwiXCIsXG4gICAgcmVzb3VyY2U6IFwiL3Jlc3RhcGlzXCIsXG4gICAgcmVzb3VyY2VOYW1lOiBgJHthcGkucmVzdEFwaUlkfS9zdGFnZXMvJHtzdGFnZS5zdGFnZU5hbWV9YCxcbiAgICBhcm5Gb3JtYXQ6IEFybkZvcm1hdC5TTEFTSF9SRVNPVVJDRV9OQU1FLFxuICB9KTtcbn1cblxuZnVuY3Rpb24gd2FmVmlzaWJpbGl0eShtZXRyaWNOYW1lOiBzdHJpbmcpOiB3YWZ2Mi5DZm5XZWJBQ0wuVmlzaWJpbGl0eUNvbmZpZ1Byb3BlcnR5IHtcbiAgcmV0dXJuIHtcbiAgICBjbG91ZFdhdGNoTWV0cmljc0VuYWJsZWQ6IHRydWUsXG4gICAgbWV0cmljTmFtZTogc2FuaXRpemVNZXRyaWNOYW1lKG1ldHJpY05hbWUpLFxuICAgIHNhbXBsZWRSZXF1ZXN0c0VuYWJsZWQ6IHRydWUsXG4gIH07XG59XG5cbmZ1bmN0aW9uIHNhbml0aXplTWV0cmljTmFtZShpbnB1dDogc3RyaW5nKTogc3RyaW5nIHtcbiAgY29uc3Qgc2FuaXRpemVkID0gU3RyaW5nKGlucHV0ID8/IFwiQXBwVGhlb3J5UmVzdEFwaVwiKS5yZXBsYWNlKC9bXkEtWmEtejAtOV8tXS9nLCBcIlwiKTtcbiAgcmV0dXJuIHNhbml0aXplZCB8fCBcIkFwcFRoZW9yeVJlc3RBcGlcIjtcbn1cbiJdfQ==