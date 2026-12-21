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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVzdC1hcGktd2FmLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsicmVzdC1hcGktd2FmLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBWUEsa0VBY0M7QUE0REQsMENBUUM7QUE5RkQsNkNBQStDO0FBRS9DLDZEQUErQztBQVUvQyxTQUFnQiwyQkFBMkIsQ0FDekMsS0FBZ0IsRUFDaEIsR0FBa0IsRUFDbEIsS0FBbUIsRUFDbkIsS0FBNEMsRUFDNUMsaUJBQXlCO0lBRXpCLE1BQU0sT0FBTyxHQUFnQyxLQUFLLEtBQUssSUFBSSxJQUFJLEtBQUssS0FBSyxLQUFLLENBQUMsQ0FBQyxDQUFDLEVBQUUsQ0FBQyxDQUFDLENBQUMsS0FBSyxDQUFDO0lBQzVGLE1BQU0sTUFBTSxHQUFHLE9BQU8sQ0FBQyxTQUFTLENBQUMsQ0FBQyxDQUFDLFNBQVMsQ0FBQyxDQUFDLENBQUMsWUFBWSxDQUFDLEtBQUssRUFBRSxPQUFPLEVBQUUsaUJBQWlCLENBQUMsQ0FBQztJQUMvRixNQUFNLFdBQVcsR0FBRyxJQUFJLEtBQUssQ0FBQyxvQkFBb0IsQ0FBQyxLQUFLLEVBQUUsbUJBQW1CLEVBQUU7UUFDN0UsV0FBVyxFQUFFLGVBQWUsQ0FBQyxHQUFHLEVBQUUsS0FBSyxDQUFDO1FBQ3hDLFNBQVMsRUFBRSxPQUFPLENBQUMsU0FBUyxJQUFJLE1BQU8sQ0FBQyxPQUFPO0tBQ2hELENBQUMsQ0FBQztJQUNILE9BQU8sRUFBRSxNQUFNLEVBQUUsY0FBYyxFQUFFLFdBQVcsRUFBRSxDQUFDO0FBQ2pELENBQUM7QUFFRCxTQUFTLFlBQVksQ0FDbkIsS0FBZ0IsRUFDaEIsT0FBb0MsRUFDcEMsaUJBQXlCO0lBRXpCLE1BQU0sUUFBUSxHQUFHLGtCQUFrQixDQUFDLE9BQU8sQ0FBQyxVQUFVLElBQUksT0FBTyxDQUFDLElBQUksSUFBSSxpQkFBaUIsQ0FBQyxDQUFDO0lBQzdGLE1BQU0sS0FBSyxHQUFtQztRQUM1QztZQUNFLElBQUksRUFBRSw4QkFBOEI7WUFDcEMsUUFBUSxFQUFFLENBQUM7WUFDWCxjQUFjLEVBQUUsRUFBRSxJQUFJLEVBQUUsRUFBRSxFQUFFO1lBQzVCLFNBQVMsRUFBRTtnQkFDVCx5QkFBeUIsRUFBRTtvQkFDekIsVUFBVSxFQUFFLEtBQUs7b0JBQ2pCLElBQUksRUFBRSw4QkFBOEI7aUJBQ3JDO2FBQ0Y7WUFDRCxnQkFBZ0IsRUFBRSxhQUFhLENBQUMsR0FBRyxRQUFRLFFBQVEsQ0FBQztTQUNyRDtLQUNGLENBQUM7SUFFRixJQUFJLE9BQU8sQ0FBQyxTQUFTLEtBQUssU0FBUyxFQUFFLENBQUM7UUFDcEMsTUFBTSxLQUFLLEdBQUcsSUFBSSxDQUFDLEtBQUssQ0FBQyxPQUFPLENBQUMsU0FBUyxDQUFDLENBQUM7UUFDNUMsSUFBSSxLQUFLLElBQUksQ0FBQyxFQUFFLENBQUM7WUFDZixNQUFNLElBQUksS0FBSyxDQUFDLDREQUE0RCxDQUFDLENBQUM7UUFDaEYsQ0FBQztRQUNELEtBQUssQ0FBQyxJQUFJLENBQUM7WUFDVCxJQUFJLEVBQUUsV0FBVztZQUNqQixRQUFRLEVBQUUsQ0FBQztZQUNYLE1BQU0sRUFBRSxFQUFFLEtBQUssRUFBRSxFQUFFLEVBQUU7WUFDckIsU0FBUyxFQUFFO2dCQUNULGtCQUFrQixFQUFFO29CQUNsQixLQUFLO29CQUNMLGdCQUFnQixFQUFFLElBQUk7aUJBQ3ZCO2FBQ0Y7WUFDRCxnQkFBZ0IsRUFBRSxhQUFhLENBQUMsR0FBRyxRQUFRLFdBQVcsQ0FBQztTQUN4RCxDQUFDLENBQUM7SUFDTCxDQUFDO0lBRUQsT0FBTyxJQUFJLEtBQUssQ0FBQyxTQUFTLENBQUMsS0FBSyxFQUFFLFFBQVEsRUFBRTtRQUMxQyxJQUFJLEVBQUUsT0FBTyxDQUFDLElBQUk7UUFDbEIsS0FBSyxFQUFFLFVBQVU7UUFDakIsYUFBYSxFQUFFLEVBQUUsS0FBSyxFQUFFLEVBQUUsRUFBRTtRQUM1QixnQkFBZ0IsRUFBRSxhQUFhLENBQUMsUUFBUSxDQUFDO1FBQ3pDLEtBQUs7S0FDTixDQUFDLENBQUM7QUFDTCxDQUFDO0FBRUQ7Ozs7Ozs7O0dBUUc7QUFDSCxTQUFnQixlQUFlLENBQUMsR0FBa0IsRUFBRSxLQUFtQjtJQUNyRSxPQUFPLG1CQUFLLENBQUMsRUFBRSxDQUFDLEdBQUcsQ0FBQyxDQUFDLFNBQVMsQ0FBQztRQUM3QixPQUFPLEVBQUUsWUFBWTtRQUNyQixPQUFPLEVBQUUsRUFBRTtRQUNYLFFBQVEsRUFBRSxXQUFXO1FBQ3JCLFlBQVksRUFBRSxHQUFHLEdBQUcsQ0FBQyxTQUFTLFdBQVcsS0FBSyxDQUFDLFNBQVMsRUFBRTtRQUMxRCxTQUFTLEVBQUUsdUJBQVMsQ0FBQyxtQkFBbUI7S0FDekMsQ0FBQyxDQUFDO0FBQ0wsQ0FBQztBQUVELFNBQVMsYUFBYSxDQUFDLFVBQWtCO0lBQ3ZDLE9BQU87UUFDTCx3QkFBd0IsRUFBRSxJQUFJO1FBQzlCLFVBQVUsRUFBRSxrQkFBa0IsQ0FBQyxVQUFVLENBQUM7UUFDMUMsc0JBQXNCLEVBQUUsSUFBSTtLQUM3QixDQUFDO0FBQ0osQ0FBQztBQUVELFNBQVMsa0JBQWtCLENBQUMsS0FBYTtJQUN2QyxNQUFNLFNBQVMsR0FBRyxNQUFNLENBQUMsS0FBSyxJQUFJLGtCQUFrQixDQUFDLENBQUMsT0FBTyxDQUFDLGlCQUFpQixFQUFFLEVBQUUsQ0FBQyxDQUFDO0lBQ3JGLE9BQU8sU0FBUyxJQUFJLGtCQUFrQixDQUFDO0FBQ3pDLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBBcm5Gb3JtYXQsIFN0YWNrIH0gZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgKiBhcyBhcGlndyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWFwaWdhdGV3YXlcIjtcbmltcG9ydCAqIGFzIHdhZnYyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtd2FmdjJcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbmltcG9ydCB0eXBlIHsgQXBwVGhlb3J5UmVnaW9uYWxXYWZPcHRpb25zIH0gZnJvbSBcIi4uL3JlZ2lvbmFsLXdhZlwiO1xuXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVJlc3RBcGlXYWZSZXNvdXJjZXMge1xuICByZWFkb25seSB3ZWJBY2w/OiB3YWZ2Mi5DZm5XZWJBQ0w7XG4gIHJlYWRvbmx5IHdhZkFzc29jaWF0aW9uOiB3YWZ2Mi5DZm5XZWJBQ0xBc3NvY2lhdGlvbjtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNvbmZpZ3VyZVJlc3RBcGlSZWdpb25hbFdhZihcbiAgc2NvcGU6IENvbnN0cnVjdCxcbiAgYXBpOiBhcGlndy5SZXN0QXBpLFxuICBzdGFnZTogYXBpZ3cuSVN0YWdlLFxuICBpbnB1dDogYm9vbGVhbiB8IEFwcFRoZW9yeVJlZ2lvbmFsV2FmT3B0aW9ucyxcbiAgZGVmYXVsdE1ldHJpY05hbWU6IHN0cmluZyxcbik6IEFwcFRoZW9yeVJlc3RBcGlXYWZSZXNvdXJjZXMge1xuICBjb25zdCBvcHRpb25zOiBBcHBUaGVvcnlSZWdpb25hbFdhZk9wdGlvbnMgPSBpbnB1dCA9PT0gdHJ1ZSB8fCBpbnB1dCA9PT0gZmFsc2UgPyB7fSA6IGlucHV0O1xuICBjb25zdCB3ZWJBY2wgPSBvcHRpb25zLndlYkFjbEFybiA/IHVuZGVmaW5lZCA6IGNyZWF0ZVdlYkFjbChzY29wZSwgb3B0aW9ucywgZGVmYXVsdE1ldHJpY05hbWUpO1xuICBjb25zdCBhc3NvY2lhdGlvbiA9IG5ldyB3YWZ2Mi5DZm5XZWJBQ0xBc3NvY2lhdGlvbihzY29wZSwgXCJXZWJBY2xBc3NvY2lhdGlvblwiLCB7XG4gICAgcmVzb3VyY2VBcm46IHJlc3RBcGlTdGFnZUFybihhcGksIHN0YWdlKSxcbiAgICB3ZWJBY2xBcm46IG9wdGlvbnMud2ViQWNsQXJuID8/IHdlYkFjbCEuYXR0ckFybixcbiAgfSk7XG4gIHJldHVybiB7IHdlYkFjbCwgd2FmQXNzb2NpYXRpb246IGFzc29jaWF0aW9uIH07XG59XG5cbmZ1bmN0aW9uIGNyZWF0ZVdlYkFjbChcbiAgc2NvcGU6IENvbnN0cnVjdCxcbiAgb3B0aW9uczogQXBwVGhlb3J5UmVnaW9uYWxXYWZPcHRpb25zLFxuICBkZWZhdWx0TWV0cmljTmFtZTogc3RyaW5nLFxuKTogd2FmdjIuQ2ZuV2ViQUNMIHtcbiAgY29uc3QgYmFzZU5hbWUgPSBzYW5pdGl6ZU1ldHJpY05hbWUob3B0aW9ucy5tZXRyaWNOYW1lID8/IG9wdGlvbnMubmFtZSA/PyBkZWZhdWx0TWV0cmljTmFtZSk7XG4gIGNvbnN0IHJ1bGVzOiB3YWZ2Mi5DZm5XZWJBQ0wuUnVsZVByb3BlcnR5W10gPSBbXG4gICAge1xuICAgICAgbmFtZTogXCJBV1NNYW5hZ2VkUnVsZXNDb21tb25SdWxlU2V0XCIsXG4gICAgICBwcmlvcml0eTogMCxcbiAgICAgIG92ZXJyaWRlQWN0aW9uOiB7IG5vbmU6IHt9IH0sXG4gICAgICBzdGF0ZW1lbnQ6IHtcbiAgICAgICAgbWFuYWdlZFJ1bGVHcm91cFN0YXRlbWVudDoge1xuICAgICAgICAgIHZlbmRvck5hbWU6IFwiQVdTXCIsXG4gICAgICAgICAgbmFtZTogXCJBV1NNYW5hZ2VkUnVsZXNDb21tb25SdWxlU2V0XCIsXG4gICAgICAgIH0sXG4gICAgICB9LFxuICAgICAgdmlzaWJpbGl0eUNvbmZpZzogd2FmVmlzaWJpbGl0eShgJHtiYXNlTmFtZX1Db21tb25gKSxcbiAgICB9LFxuICBdO1xuXG4gIGlmIChvcHRpb25zLnJhdGVMaW1pdCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgY29uc3QgbGltaXQgPSBNYXRoLnRydW5jKG9wdGlvbnMucmF0ZUxpbWl0KTtcbiAgICBpZiAobGltaXQgPD0gMCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5IHJlZ2lvbmFsIFdBRiByYXRlTGltaXQgbXVzdCBiZSBncmVhdGVyIHRoYW4gemVyb1wiKTtcbiAgICB9XG4gICAgcnVsZXMucHVzaCh7XG4gICAgICBuYW1lOiBcIlJhdGVMaW1pdFwiLFxuICAgICAgcHJpb3JpdHk6IDEsXG4gICAgICBhY3Rpb246IHsgYmxvY2s6IHt9IH0sXG4gICAgICBzdGF0ZW1lbnQ6IHtcbiAgICAgICAgcmF0ZUJhc2VkU3RhdGVtZW50OiB7XG4gICAgICAgICAgbGltaXQsXG4gICAgICAgICAgYWdncmVnYXRlS2V5VHlwZTogXCJJUFwiLFxuICAgICAgICB9LFxuICAgICAgfSxcbiAgICAgIHZpc2liaWxpdHlDb25maWc6IHdhZlZpc2liaWxpdHkoYCR7YmFzZU5hbWV9UmF0ZUxpbWl0YCksXG4gICAgfSk7XG4gIH1cblxuICByZXR1cm4gbmV3IHdhZnYyLkNmbldlYkFDTChzY29wZSwgXCJXZWJBY2xcIiwge1xuICAgIG5hbWU6IG9wdGlvbnMubmFtZSxcbiAgICBzY29wZTogXCJSRUdJT05BTFwiLFxuICAgIGRlZmF1bHRBY3Rpb246IHsgYWxsb3c6IHt9IH0sXG4gICAgdmlzaWJpbGl0eUNvbmZpZzogd2FmVmlzaWJpbGl0eShiYXNlTmFtZSksXG4gICAgcnVsZXMsXG4gIH0pO1xufVxuXG4vKipcbiAqIFRoZSBBUk4gYSBSRUdJT05BTC1zY29wZSBXQUZ2MiBhc3NvY2lhdGlvbiB0YXJnZXRzIGZvciBhIFJFU1QgQVBJIHN0YWdlOlxuICogYGFybjoke3BhcnRpdGlvbn06YXBpZ2F0ZXdheToke3JlZ2lvbn06Oi9yZXN0YXBpcy8ke2FwaUlkfS9zdGFnZXMvJHtzdGFnZU5hbWV9YC5cbiAqXG4gKiBFeHBvcnRlZCBzbyB0aGUgcHJvdGVjdGVkIHB1YmxpYyBBUEkgY29uc3RydWN0IGFzc29jaWF0ZXMgaXRzIFJFR0lPTkFMLXNjb3BlXG4gKiBBQ0wgdGhyb3VnaCB0aGUgb25lIEFSTiBzaGFwZSB0aGlzIHJlcG9zaXRvcnkgYWxyZWFkeSBhdXRob3JzLiBUaGVyZSBpcyBub1xuICogZXF1aXZhbGVudCBmb3IgYW4gQVBJIEdhdGV3YXkgdjIgSFRUUCBBUEkgc3RhZ2U6IEFXUyBXQUZ2MiBkb2VzIG5vdCBhY2NlcHRcbiAqIHRoYXQgYXNzb2NpYXRpb24gYXQgYWxsLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcmVzdEFwaVN0YWdlQXJuKGFwaTogYXBpZ3cuUmVzdEFwaSwgc3RhZ2U6IGFwaWd3LklTdGFnZSk6IHN0cmluZyB7XG4gIHJldHVybiBTdGFjay5vZihhcGkpLmZvcm1hdEFybih7XG4gICAgc2VydmljZTogXCJhcGlnYXRld2F5XCIsXG4gICAgYWNjb3VudDogXCJcIixcbiAgICByZXNvdXJjZTogXCIvcmVzdGFwaXNcIixcbiAgICByZXNvdXJjZU5hbWU6IGAke2FwaS5yZXN0QXBpSWR9L3N0YWdlcy8ke3N0YWdlLnN0YWdlTmFtZX1gLFxuICAgIGFybkZvcm1hdDogQXJuRm9ybWF0LlNMQVNIX1JFU09VUkNFX05BTUUsXG4gIH0pO1xufVxuXG5mdW5jdGlvbiB3YWZWaXNpYmlsaXR5KG1ldHJpY05hbWU6IHN0cmluZyk6IHdhZnYyLkNmbldlYkFDTC5WaXNpYmlsaXR5Q29uZmlnUHJvcGVydHkge1xuICByZXR1cm4ge1xuICAgIGNsb3VkV2F0Y2hNZXRyaWNzRW5hYmxlZDogdHJ1ZSxcbiAgICBtZXRyaWNOYW1lOiBzYW5pdGl6ZU1ldHJpY05hbWUobWV0cmljTmFtZSksXG4gICAgc2FtcGxlZFJlcXVlc3RzRW5hYmxlZDogdHJ1ZSxcbiAgfTtcbn1cblxuZnVuY3Rpb24gc2FuaXRpemVNZXRyaWNOYW1lKGlucHV0OiBzdHJpbmcpOiBzdHJpbmcge1xuICBjb25zdCBzYW5pdGl6ZWQgPSBTdHJpbmcoaW5wdXQgPz8gXCJBcHBUaGVvcnlSZXN0QXBpXCIpLnJlcGxhY2UoL1teQS1aYS16MC05Xy1dL2csIFwiXCIpO1xuICByZXR1cm4gc2FuaXRpemVkIHx8IFwiQXBwVGhlb3J5UmVzdEFwaVwiO1xufVxuIl19