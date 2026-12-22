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
exports.PROTECTED_API_DECISION_LOG_GROUP_PREFIX = exports.PROTECTED_API_DECISION_LOG_RETENTION_DAYS = exports.PROTECTED_API_DECISION_LOG_REDACTED_URL_FIELDS = exports.PROTECTED_API_DECISION_LOG_REDACTED_HEADERS = void 0;
exports.attachProtectedApiDecisionLog = attachProtectedApiDecisionLog;
const aws_cdk_lib_1 = require("aws-cdk-lib");
const logs = __importStar(require("aws-cdk-lib/aws-logs"));
const aws_logs_1 = require("aws-cdk-lib/aws-logs");
const aws_wafv2_1 = require("aws-cdk-lib/aws-wafv2");
/**
 * The request headers a WAF decision log must never carry.
 *
 * The same discipline the platform's other log surfaces keep: identity and
 * routing facts, never a credential. AWS WAF's decision log record carries no
 * request body at all; this set withholds every header that can carry a secret.
 */
exports.PROTECTED_API_DECISION_LOG_REDACTED_HEADERS = Object.freeze([
    "authorization",
    "proxy-authorization",
    "cookie",
    "x-api-key",
    "x-amz-security-token",
]);
/**
 * The URL-borne parts a WAF decision log must never carry.
 *
 * `uriPath` and `queryString` are whole fields in a WAFv2 redaction (there is no
 * pattern redaction), because a credential in a path — an invite token — or in
 * the query string — an OAuth `code` or `state` — would otherwise land in a
 * year-long retained log group nobody asked to be a credential store.
 */
exports.PROTECTED_API_DECISION_LOG_REDACTED_URL_FIELDS = Object.freeze([
    "uriPath",
    "queryString",
]);
/**
 * How long a WAF decision log group is retained, in days.
 */
exports.PROTECTED_API_DECISION_LOG_RETENTION_DAYS = 365;
/**
 * The name prefix CloudWatch Logs requires of a WAF log destination.
 *
 * Logs refuses a destination whose group name does not begin with
 * `aws-waf-logs-`, so these groups are named outside any composition contract.
 */
exports.PROTECTED_API_DECISION_LOG_GROUP_PREFIX = "aws-waf-logs-";
/**
 * Attach the decision log to one web ACL.
 *
 * An ACL that refuses a request without a decision log is attached and
 * enforcing and unreadable: the sampled-requests store lags, and a
 * `terminatingRuleId` is the one fact an operator needs to attribute a refusal
 * (the M2 evidence waited over an hour for a sampled-requests window that never
 * published). So the log is authored with the ACL, not left to an operator step:
 * the group, the delivery policy the WAF service needs, and the logging
 * configuration whose redaction keeps credentials out of a retained group.
 *
 * Evidence class: this shapes a template. No rule has fired and no log line has
 * been delivered in any account.
 */
function attachProtectedApiDecisionLog(scope, id, props) {
    const suffix = String(props.logGroupNameSuffix ?? "").trim();
    if (!suffix) {
        throw new Error("AppTheoryProtectedPublicApi requires a log group name suffix for its decision log");
    }
    const logGroup = new logs.LogGroup(scope, `${id}LogGroup`, {
        logGroupName: `${exports.PROTECTED_API_DECISION_LOG_GROUP_PREFIX}${suffix}`,
        retention: logs.RetentionDays.ONE_YEAR,
        removalPolicy: aws_cdk_lib_1.RemovalPolicy.DESTROY,
    });
    // The two ARN forms AWS documents, both composed from this group's own ARN:
    // the logging destination is the bare log-group ARN (`Fn::GetAtt Arn`
    // documents itself as `…:log-group:<name>:*`, and the destination carries no
    // suffix), while the delivery policy's resource is the documented
    // `…:log-group:<name>:log-stream:*` form rather than a `…:*:*` glob that would
    // also match colon-suffixed sibling group names.
    const bareLogGroupArn = aws_cdk_lib_1.Fn.select(0, aws_cdk_lib_1.Fn.split(":*", logGroup.logGroupArn));
    new aws_logs_1.CfnResourcePolicy(scope, `${id}LogDeliveryPolicy`, {
        policyName: `${props.policyNameSuffix}-waf-log-delivery`,
        policyDocument: aws_cdk_lib_1.Stack.of(scope).toJsonString({
            Version: "2012-10-17",
            Statement: [
                {
                    Sid: "AWSWAFLogDelivery",
                    Effect: "Allow",
                    Principal: { Service: "delivery.logs.amazonaws.com" },
                    Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
                    Resource: aws_cdk_lib_1.Fn.join("", [bareLogGroupArn, ":log-stream:*"]),
                    Condition: { StringEquals: { "aws:SourceAccount": aws_cdk_lib_1.Aws.ACCOUNT_ID } },
                },
            ],
        }),
    });
    new aws_wafv2_1.CfnLoggingConfiguration(scope, `${id}LoggingConfiguration`, {
        resourceArn: props.webAcl.attrArn,
        logDestinationConfigs: [bareLogGroupArn],
        redactedFields: [
            ...exports.PROTECTED_API_DECISION_LOG_REDACTED_HEADERS.map((header) => ({ singleHeader: { Name: header } })),
            ...exports.PROTECTED_API_DECISION_LOG_REDACTED_URL_FIELDS.map((field) => ({ [field]: {} })),
        ],
    });
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJvdGVjdGVkLWFwaS1kZWNpc2lvbi1sb2cuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJwcm90ZWN0ZWQtYXBpLWRlY2lzaW9uLWxvZy50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUE2RUEsc0VBaURDO0FBOUhELDZDQUE0RDtBQUM1RCwyREFBNkM7QUFDN0MsbURBQXlEO0FBRXpELHFEQUFnRTtBQUdoRTs7Ozs7O0dBTUc7QUFDVSxRQUFBLDJDQUEyQyxHQUFzQixNQUFNLENBQUMsTUFBTSxDQUFDO0lBQzFGLGVBQWU7SUFDZixxQkFBcUI7SUFDckIsUUFBUTtJQUNSLFdBQVc7SUFDWCxzQkFBc0I7Q0FDdkIsQ0FBQyxDQUFDO0FBRUg7Ozs7Ozs7R0FPRztBQUNVLFFBQUEsOENBQThDLEdBQXNCLE1BQU0sQ0FBQyxNQUFNLENBQUM7SUFDN0YsU0FBUztJQUNULGFBQWE7Q0FDZCxDQUFDLENBQUM7QUFFSDs7R0FFRztBQUNVLFFBQUEseUNBQXlDLEdBQUcsR0FBRyxDQUFDO0FBRTdEOzs7OztHQUtHO0FBQ1UsUUFBQSx1Q0FBdUMsR0FBRyxlQUFlLENBQUM7QUFpQnZFOzs7Ozs7Ozs7Ozs7O0dBYUc7QUFDSCxTQUFnQiw2QkFBNkIsQ0FDM0MsS0FBZ0IsRUFDaEIsRUFBVSxFQUNWLEtBQW1DO0lBRW5DLE1BQU0sTUFBTSxHQUFHLE1BQU0sQ0FBQyxLQUFLLENBQUMsa0JBQWtCLElBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7SUFDN0QsSUFBSSxDQUFDLE1BQU0sRUFBRSxDQUFDO1FBQ1osTUFBTSxJQUFJLEtBQUssQ0FBQyxtRkFBbUYsQ0FBQyxDQUFDO0lBQ3ZHLENBQUM7SUFFRCxNQUFNLFFBQVEsR0FBRyxJQUFJLElBQUksQ0FBQyxRQUFRLENBQUMsS0FBSyxFQUFFLEdBQUcsRUFBRSxVQUFVLEVBQUU7UUFDekQsWUFBWSxFQUFFLEdBQUcsK0NBQXVDLEdBQUcsTUFBTSxFQUFFO1FBQ25FLFNBQVMsRUFBRSxJQUFJLENBQUMsYUFBYSxDQUFDLFFBQVE7UUFDdEMsYUFBYSxFQUFFLDJCQUFhLENBQUMsT0FBTztLQUNyQyxDQUFDLENBQUM7SUFFSCw0RUFBNEU7SUFDNUUsc0VBQXNFO0lBQ3RFLDZFQUE2RTtJQUM3RSxrRUFBa0U7SUFDbEUsK0VBQStFO0lBQy9FLGlEQUFpRDtJQUNqRCxNQUFNLGVBQWUsR0FBRyxnQkFBRSxDQUFDLE1BQU0sQ0FBQyxDQUFDLEVBQUUsZ0JBQUUsQ0FBQyxLQUFLLENBQUMsSUFBSSxFQUFFLFFBQVEsQ0FBQyxXQUFXLENBQUMsQ0FBQyxDQUFDO0lBRTNFLElBQUksNEJBQWlCLENBQUMsS0FBSyxFQUFFLEdBQUcsRUFBRSxtQkFBbUIsRUFBRTtRQUNyRCxVQUFVLEVBQUUsR0FBRyxLQUFLLENBQUMsZ0JBQWdCLG1CQUFtQjtRQUN4RCxjQUFjLEVBQUUsbUJBQUssQ0FBQyxFQUFFLENBQUMsS0FBSyxDQUFDLENBQUMsWUFBWSxDQUFDO1lBQzNDLE9BQU8sRUFBRSxZQUFZO1lBQ3JCLFNBQVMsRUFBRTtnQkFDVDtvQkFDRSxHQUFHLEVBQUUsbUJBQW1CO29CQUN4QixNQUFNLEVBQUUsT0FBTztvQkFDZixTQUFTLEVBQUUsRUFBRSxPQUFPLEVBQUUsNkJBQTZCLEVBQUU7b0JBQ3JELE1BQU0sRUFBRSxDQUFDLHNCQUFzQixFQUFFLG1CQUFtQixDQUFDO29CQUNyRCxRQUFRLEVBQUUsZ0JBQUUsQ0FBQyxJQUFJLENBQUMsRUFBRSxFQUFFLENBQUMsZUFBZSxFQUFFLGVBQWUsQ0FBQyxDQUFDO29CQUN6RCxTQUFTLEVBQUUsRUFBRSxZQUFZLEVBQUUsRUFBRSxtQkFBbUIsRUFBRSxpQkFBRyxDQUFDLFVBQVUsRUFBRSxFQUFFO2lCQUNyRTthQUNGO1NBQ0YsQ0FBQztLQUNILENBQUMsQ0FBQztJQUVILElBQUksbUNBQXVCLENBQUMsS0FBSyxFQUFFLEdBQUcsRUFBRSxzQkFBc0IsRUFBRTtRQUM5RCxXQUFXLEVBQUUsS0FBSyxDQUFDLE1BQU0sQ0FBQyxPQUFPO1FBQ2pDLHFCQUFxQixFQUFFLENBQUMsZUFBZSxDQUFDO1FBQ3hDLGNBQWMsRUFBRTtZQUNkLEdBQUcsbURBQTJDLENBQUMsR0FBRyxDQUFDLENBQUMsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLEVBQUUsWUFBWSxFQUFFLEVBQUUsSUFBSSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQztZQUNwRyxHQUFHLHNEQUE4QyxDQUFDLEdBQUcsQ0FBQyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQyxFQUFFLENBQUMsS0FBSyxDQUFDLEVBQUUsRUFBRSxFQUFFLENBQUMsQ0FBQztTQUNwRjtLQUNGLENBQUMsQ0FBQztBQUNMLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBBd3MsIEZuLCBSZW1vdmFsUG9saWN5LCBTdGFjayB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgbG9ncyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxvZ3NcIjtcbmltcG9ydCB7IENmblJlc291cmNlUG9saWN5IH0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1sb2dzXCI7XG5pbXBvcnQgdHlwZSAqIGFzIHdhZnYyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtd2FmdjJcIjtcbmltcG9ydCB7IENmbkxvZ2dpbmdDb25maWd1cmF0aW9uIH0gZnJvbSBcImF3cy1jZGstbGliL2F3cy13YWZ2MlwiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuLyoqXG4gKiBUaGUgcmVxdWVzdCBoZWFkZXJzIGEgV0FGIGRlY2lzaW9uIGxvZyBtdXN0IG5ldmVyIGNhcnJ5LlxuICpcbiAqIFRoZSBzYW1lIGRpc2NpcGxpbmUgdGhlIHBsYXRmb3JtJ3Mgb3RoZXIgbG9nIHN1cmZhY2VzIGtlZXA6IGlkZW50aXR5IGFuZFxuICogcm91dGluZyBmYWN0cywgbmV2ZXIgYSBjcmVkZW50aWFsLiBBV1MgV0FGJ3MgZGVjaXNpb24gbG9nIHJlY29yZCBjYXJyaWVzIG5vXG4gKiByZXF1ZXN0IGJvZHkgYXQgYWxsOyB0aGlzIHNldCB3aXRoaG9sZHMgZXZlcnkgaGVhZGVyIHRoYXQgY2FuIGNhcnJ5IGEgc2VjcmV0LlxuICovXG5leHBvcnQgY29uc3QgUFJPVEVDVEVEX0FQSV9ERUNJU0lPTl9MT0dfUkVEQUNURURfSEVBREVSUzogcmVhZG9ubHkgc3RyaW5nW10gPSBPYmplY3QuZnJlZXplKFtcbiAgXCJhdXRob3JpemF0aW9uXCIsXG4gIFwicHJveHktYXV0aG9yaXphdGlvblwiLFxuICBcImNvb2tpZVwiLFxuICBcIngtYXBpLWtleVwiLFxuICBcIngtYW16LXNlY3VyaXR5LXRva2VuXCIsXG5dKTtcblxuLyoqXG4gKiBUaGUgVVJMLWJvcm5lIHBhcnRzIGEgV0FGIGRlY2lzaW9uIGxvZyBtdXN0IG5ldmVyIGNhcnJ5LlxuICpcbiAqIGB1cmlQYXRoYCBhbmQgYHF1ZXJ5U3RyaW5nYCBhcmUgd2hvbGUgZmllbGRzIGluIGEgV0FGdjIgcmVkYWN0aW9uICh0aGVyZSBpcyBub1xuICogcGF0dGVybiByZWRhY3Rpb24pLCBiZWNhdXNlIGEgY3JlZGVudGlhbCBpbiBhIHBhdGgg4oCUIGFuIGludml0ZSB0b2tlbiDigJQgb3IgaW5cbiAqIHRoZSBxdWVyeSBzdHJpbmcg4oCUIGFuIE9BdXRoIGBjb2RlYCBvciBgc3RhdGVgIOKAlCB3b3VsZCBvdGhlcndpc2UgbGFuZCBpbiBhXG4gKiB5ZWFyLWxvbmcgcmV0YWluZWQgbG9nIGdyb3VwIG5vYm9keSBhc2tlZCB0byBiZSBhIGNyZWRlbnRpYWwgc3RvcmUuXG4gKi9cbmV4cG9ydCBjb25zdCBQUk9URUNURURfQVBJX0RFQ0lTSU9OX0xPR19SRURBQ1RFRF9VUkxfRklFTERTOiByZWFkb25seSBzdHJpbmdbXSA9IE9iamVjdC5mcmVlemUoW1xuICBcInVyaVBhdGhcIixcbiAgXCJxdWVyeVN0cmluZ1wiLFxuXSk7XG5cbi8qKlxuICogSG93IGxvbmcgYSBXQUYgZGVjaXNpb24gbG9nIGdyb3VwIGlzIHJldGFpbmVkLCBpbiBkYXlzLlxuICovXG5leHBvcnQgY29uc3QgUFJPVEVDVEVEX0FQSV9ERUNJU0lPTl9MT0dfUkVURU5USU9OX0RBWVMgPSAzNjU7XG5cbi8qKlxuICogVGhlIG5hbWUgcHJlZml4IENsb3VkV2F0Y2ggTG9ncyByZXF1aXJlcyBvZiBhIFdBRiBsb2cgZGVzdGluYXRpb24uXG4gKlxuICogTG9ncyByZWZ1c2VzIGEgZGVzdGluYXRpb24gd2hvc2UgZ3JvdXAgbmFtZSBkb2VzIG5vdCBiZWdpbiB3aXRoXG4gKiBgYXdzLXdhZi1sb2dzLWAsIHNvIHRoZXNlIGdyb3VwcyBhcmUgbmFtZWQgb3V0c2lkZSBhbnkgY29tcG9zaXRpb24gY29udHJhY3QuXG4gKi9cbmV4cG9ydCBjb25zdCBQUk9URUNURURfQVBJX0RFQ0lTSU9OX0xPR19HUk9VUF9QUkVGSVggPSBcImF3cy13YWYtbG9ncy1cIjtcblxuZXhwb3J0IGludGVyZmFjZSBQcm90ZWN0ZWRBcGlEZWNpc2lvbkxvZ1Byb3BzIHtcbiAgLyoqXG4gICAqIFRoZSB3ZWIgQUNMIHdob3NlIGRlY2lzaW9ucyBhcmUgbG9nZ2VkLlxuICAgKi9cbiAgcmVhZG9ubHkgd2ViQWNsOiB3YWZ2Mi5DZm5XZWJBQ0w7XG4gIC8qKlxuICAgKiBUaGUgYGF3cy13YWYtbG9ncy1gLXByZWZpeGVkIGdyb3VwIG5hbWUsIHdpdGhvdXQgdGhlIHByZWZpeC5cbiAgICovXG4gIHJlYWRvbmx5IGxvZ0dyb3VwTmFtZVN1ZmZpeDogc3RyaW5nO1xuICAvKipcbiAgICogVGhlIHJlc291cmNlLXBvbGljeSBuYW1lLCB1bmlxdWUgaW4gdGhlIGFjY291bnQgZm9yIHRoZSByZWdpb24uXG4gICAqL1xuICByZWFkb25seSBwb2xpY3lOYW1lU3VmZml4OiBzdHJpbmc7XG59XG5cbi8qKlxuICogQXR0YWNoIHRoZSBkZWNpc2lvbiBsb2cgdG8gb25lIHdlYiBBQ0wuXG4gKlxuICogQW4gQUNMIHRoYXQgcmVmdXNlcyBhIHJlcXVlc3Qgd2l0aG91dCBhIGRlY2lzaW9uIGxvZyBpcyBhdHRhY2hlZCBhbmRcbiAqIGVuZm9yY2luZyBhbmQgdW5yZWFkYWJsZTogdGhlIHNhbXBsZWQtcmVxdWVzdHMgc3RvcmUgbGFncywgYW5kIGFcbiAqIGB0ZXJtaW5hdGluZ1J1bGVJZGAgaXMgdGhlIG9uZSBmYWN0IGFuIG9wZXJhdG9yIG5lZWRzIHRvIGF0dHJpYnV0ZSBhIHJlZnVzYWxcbiAqICh0aGUgTTIgZXZpZGVuY2Ugd2FpdGVkIG92ZXIgYW4gaG91ciBmb3IgYSBzYW1wbGVkLXJlcXVlc3RzIHdpbmRvdyB0aGF0IG5ldmVyXG4gKiBwdWJsaXNoZWQpLiBTbyB0aGUgbG9nIGlzIGF1dGhvcmVkIHdpdGggdGhlIEFDTCwgbm90IGxlZnQgdG8gYW4gb3BlcmF0b3Igc3RlcDpcbiAqIHRoZSBncm91cCwgdGhlIGRlbGl2ZXJ5IHBvbGljeSB0aGUgV0FGIHNlcnZpY2UgbmVlZHMsIGFuZCB0aGUgbG9nZ2luZ1xuICogY29uZmlndXJhdGlvbiB3aG9zZSByZWRhY3Rpb24ga2VlcHMgY3JlZGVudGlhbHMgb3V0IG9mIGEgcmV0YWluZWQgZ3JvdXAuXG4gKlxuICogRXZpZGVuY2UgY2xhc3M6IHRoaXMgc2hhcGVzIGEgdGVtcGxhdGUuIE5vIHJ1bGUgaGFzIGZpcmVkIGFuZCBubyBsb2cgbGluZSBoYXNcbiAqIGJlZW4gZGVsaXZlcmVkIGluIGFueSBhY2NvdW50LlxuICovXG5leHBvcnQgZnVuY3Rpb24gYXR0YWNoUHJvdGVjdGVkQXBpRGVjaXNpb25Mb2coXG4gIHNjb3BlOiBDb25zdHJ1Y3QsXG4gIGlkOiBzdHJpbmcsXG4gIHByb3BzOiBQcm90ZWN0ZWRBcGlEZWNpc2lvbkxvZ1Byb3BzLFxuKTogdm9pZCB7XG4gIGNvbnN0IHN1ZmZpeCA9IFN0cmluZyhwcm9wcy5sb2dHcm91cE5hbWVTdWZmaXggPz8gXCJcIikudHJpbSgpO1xuICBpZiAoIXN1ZmZpeCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZXF1aXJlcyBhIGxvZyBncm91cCBuYW1lIHN1ZmZpeCBmb3IgaXRzIGRlY2lzaW9uIGxvZ1wiKTtcbiAgfVxuXG4gIGNvbnN0IGxvZ0dyb3VwID0gbmV3IGxvZ3MuTG9nR3JvdXAoc2NvcGUsIGAke2lkfUxvZ0dyb3VwYCwge1xuICAgIGxvZ0dyb3VwTmFtZTogYCR7UFJPVEVDVEVEX0FQSV9ERUNJU0lPTl9MT0dfR1JPVVBfUFJFRklYfSR7c3VmZml4fWAsXG4gICAgcmV0ZW50aW9uOiBsb2dzLlJldGVudGlvbkRheXMuT05FX1lFQVIsXG4gICAgcmVtb3ZhbFBvbGljeTogUmVtb3ZhbFBvbGljeS5ERVNUUk9ZLFxuICB9KTtcblxuICAvLyBUaGUgdHdvIEFSTiBmb3JtcyBBV1MgZG9jdW1lbnRzLCBib3RoIGNvbXBvc2VkIGZyb20gdGhpcyBncm91cCdzIG93biBBUk46XG4gIC8vIHRoZSBsb2dnaW5nIGRlc3RpbmF0aW9uIGlzIHRoZSBiYXJlIGxvZy1ncm91cCBBUk4gKGBGbjo6R2V0QXR0IEFybmBcbiAgLy8gZG9jdW1lbnRzIGl0c2VsZiBhcyBg4oCmOmxvZy1ncm91cDo8bmFtZT46KmAsIGFuZCB0aGUgZGVzdGluYXRpb24gY2FycmllcyBub1xuICAvLyBzdWZmaXgpLCB3aGlsZSB0aGUgZGVsaXZlcnkgcG9saWN5J3MgcmVzb3VyY2UgaXMgdGhlIGRvY3VtZW50ZWRcbiAgLy8gYOKApjpsb2ctZ3JvdXA6PG5hbWU+OmxvZy1zdHJlYW06KmAgZm9ybSByYXRoZXIgdGhhbiBhIGDigKY6KjoqYCBnbG9iIHRoYXQgd291bGRcbiAgLy8gYWxzbyBtYXRjaCBjb2xvbi1zdWZmaXhlZCBzaWJsaW5nIGdyb3VwIG5hbWVzLlxuICBjb25zdCBiYXJlTG9nR3JvdXBBcm4gPSBGbi5zZWxlY3QoMCwgRm4uc3BsaXQoXCI6KlwiLCBsb2dHcm91cC5sb2dHcm91cEFybikpO1xuXG4gIG5ldyBDZm5SZXNvdXJjZVBvbGljeShzY29wZSwgYCR7aWR9TG9nRGVsaXZlcnlQb2xpY3lgLCB7XG4gICAgcG9saWN5TmFtZTogYCR7cHJvcHMucG9saWN5TmFtZVN1ZmZpeH0td2FmLWxvZy1kZWxpdmVyeWAsXG4gICAgcG9saWN5RG9jdW1lbnQ6IFN0YWNrLm9mKHNjb3BlKS50b0pzb25TdHJpbmcoe1xuICAgICAgVmVyc2lvbjogXCIyMDEyLTEwLTE3XCIsXG4gICAgICBTdGF0ZW1lbnQ6IFtcbiAgICAgICAge1xuICAgICAgICAgIFNpZDogXCJBV1NXQUZMb2dEZWxpdmVyeVwiLFxuICAgICAgICAgIEVmZmVjdDogXCJBbGxvd1wiLFxuICAgICAgICAgIFByaW5jaXBhbDogeyBTZXJ2aWNlOiBcImRlbGl2ZXJ5LmxvZ3MuYW1hem9uYXdzLmNvbVwiIH0sXG4gICAgICAgICAgQWN0aW9uOiBbXCJsb2dzOkNyZWF0ZUxvZ1N0cmVhbVwiLCBcImxvZ3M6UHV0TG9nRXZlbnRzXCJdLFxuICAgICAgICAgIFJlc291cmNlOiBGbi5qb2luKFwiXCIsIFtiYXJlTG9nR3JvdXBBcm4sIFwiOmxvZy1zdHJlYW06KlwiXSksXG4gICAgICAgICAgQ29uZGl0aW9uOiB7IFN0cmluZ0VxdWFsczogeyBcImF3czpTb3VyY2VBY2NvdW50XCI6IEF3cy5BQ0NPVU5UX0lEIH0gfSxcbiAgICAgICAgfSxcbiAgICAgIF0sXG4gICAgfSksXG4gIH0pO1xuXG4gIG5ldyBDZm5Mb2dnaW5nQ29uZmlndXJhdGlvbihzY29wZSwgYCR7aWR9TG9nZ2luZ0NvbmZpZ3VyYXRpb25gLCB7XG4gICAgcmVzb3VyY2VBcm46IHByb3BzLndlYkFjbC5hdHRyQXJuLFxuICAgIGxvZ0Rlc3RpbmF0aW9uQ29uZmlnczogW2JhcmVMb2dHcm91cEFybl0sXG4gICAgcmVkYWN0ZWRGaWVsZHM6IFtcbiAgICAgIC4uLlBST1RFQ1RFRF9BUElfREVDSVNJT05fTE9HX1JFREFDVEVEX0hFQURFUlMubWFwKChoZWFkZXIpID0+ICh7IHNpbmdsZUhlYWRlcjogeyBOYW1lOiBoZWFkZXIgfSB9KSksXG4gICAgICAuLi5QUk9URUNURURfQVBJX0RFQ0lTSU9OX0xPR19SRURBQ1RFRF9VUkxfRklFTERTLm1hcCgoZmllbGQpID0+ICh7IFtmaWVsZF06IHt9IH0pKSxcbiAgICBdLFxuICB9KTtcbn1cbiJdfQ==