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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJvdGVjdGVkLWFwaS1kZWNpc2lvbi1sb2cuanMiLCJzb3VyY2VzIjpbInByb3RlY3RlZC1hcGktZGVjaXNpb24tbG9nLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBNEQ7QUFDNUQsTUFBWSxJQUFJLGlEQUE2QjtBQUM3QyxtREFBeUQ7QUFFekQscURBQWdFO0FBR2hFOzs7Ozs7R0FNRztBQUNVLFFBQUEsMkNBQTJDLEdBQXNCLE1BQU0sQ0FBQyxNQUFNLENBQUM7SUFDMUYsZUFBZTtJQUNmLHFCQUFxQjtJQUNyQixRQUFRO0lBQ1IsV0FBVztJQUNYLHNCQUFzQjtDQUN2QixDQUFDLENBQUM7QUFFSDs7Ozs7OztHQU9HO0FBQ1UsUUFBQSw4Q0FBOEMsR0FBc0IsTUFBTSxDQUFDLE1BQU0sQ0FBQztJQUM3RixTQUFTO0lBQ1QsYUFBYTtDQUNkLENBQUMsQ0FBQztBQUVIOztHQUVHO0FBQ1UsUUFBQSx5Q0FBeUMsR0FBRyxHQUFHLENBQUM7QUFFN0Q7Ozs7O0dBS0c7QUFDVSxRQUFBLHVDQUF1QyxHQUFHLGVBQWUsQ0FBQztBQWlCdkU7Ozs7Ozs7Ozs7Ozs7R0FhRztBQUNILHVDQUNFLEtBQWdCLEVBQ2hCLEVBQVUsRUFDVixLQUFtQztJQUVuQyxNQUFNLE1BQU0sR0FBRyxNQUFNLENBQUMsS0FBSyxDQUFDLGtCQUFrQixJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQzdELElBQUksQ0FBQyxNQUFNLEVBQUUsQ0FBQztRQUNaLE1BQU0sSUFBSSxLQUFLLENBQUMsbUZBQW1GLENBQUMsQ0FBQztJQUN2RyxDQUFDO0lBRUQsTUFBTSxRQUFRLEdBQUcsSUFBSSxJQUFJLENBQUMsUUFBUSxDQUFDLEtBQUssRUFBRSxHQUFHLEVBQUUsVUFBVSxFQUFFO1FBQ3pELFlBQVksRUFBRSxHQUFHLFFBQUEsdUNBQXVDLEdBQUcsTUFBTSxFQUFFO1FBQ25FLFNBQVMsRUFBRSxJQUFJLENBQUMsYUFBYSxDQUFDLFFBQVE7UUFDdEMsYUFBYSxFQUFFLDJCQUFhLENBQUMsT0FBTztLQUNyQyxDQUFDLENBQUM7SUFFSCw0RUFBNEU7SUFDNUUsc0VBQXNFO0lBQ3RFLDZFQUE2RTtJQUM3RSxrRUFBa0U7SUFDbEUsK0VBQStFO0lBQy9FLGlEQUFpRDtJQUNqRCxNQUFNLGVBQWUsR0FBRyxnQkFBRSxDQUFDLE1BQU0sQ0FBQyxDQUFDLEVBQUUsZ0JBQUUsQ0FBQyxLQUFLLENBQUMsSUFBSSxFQUFFLFFBQVEsQ0FBQyxXQUFXLENBQUMsQ0FBQyxDQUFDO0lBRTNFLElBQUksNEJBQWlCLENBQUMsS0FBSyxFQUFFLEdBQUcsRUFBRSxtQkFBbUIsRUFBRTtRQUNyRCxVQUFVLEVBQUUsR0FBRyxLQUFLLENBQUMsZ0JBQWdCLG1CQUFtQjtRQUN4RCxjQUFjLEVBQUUsbUJBQUssQ0FBQyxFQUFFLENBQUMsS0FBSyxDQUFDLENBQUMsWUFBWSxDQUFDO1lBQzNDLE9BQU8sRUFBRSxZQUFZO1lBQ3JCLFNBQVMsRUFBRTtnQkFDVDtvQkFDRSxHQUFHLEVBQUUsbUJBQW1CO29CQUN4QixNQUFNLEVBQUUsT0FBTztvQkFDZixTQUFTLEVBQUUsRUFBRSxPQUFPLEVBQUUsNkJBQTZCLEVBQUU7b0JBQ3JELE1BQU0sRUFBRSxDQUFDLHNCQUFzQixFQUFFLG1CQUFtQixDQUFDO29CQUNyRCxRQUFRLEVBQUUsZ0JBQUUsQ0FBQyxJQUFJLENBQUMsRUFBRSxFQUFFLENBQUMsZUFBZSxFQUFFLGVBQWUsQ0FBQyxDQUFDO29CQUN6RCxTQUFTLEVBQUUsRUFBRSxZQUFZLEVBQUUsRUFBRSxtQkFBbUIsRUFBRSxpQkFBRyxDQUFDLFVBQVUsRUFBRSxFQUFFO2lCQUNyRTthQUNGO1NBQ0YsQ0FBQztLQUNILENBQUMsQ0FBQztJQUVILElBQUksbUNBQXVCLENBQUMsS0FBSyxFQUFFLEdBQUcsRUFBRSxzQkFBc0IsRUFBRTtRQUM5RCxXQUFXLEVBQUUsS0FBSyxDQUFDLE1BQU0sQ0FBQyxPQUFPO1FBQ2pDLHFCQUFxQixFQUFFLENBQUMsZUFBZSxDQUFDO1FBQ3hDLGNBQWMsRUFBRTtZQUNkLEdBQUcsUUFBQSwyQ0FBMkMsQ0FBQyxHQUFHLENBQUMsQ0FBQyxNQUFNLEVBQUUsRUFBRSxDQUFDLENBQUMsRUFBRSxZQUFZLEVBQUUsRUFBRSxJQUFJLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDO1lBQ3BHLEdBQUcsUUFBQSw4Q0FBOEMsQ0FBQyxHQUFHLENBQUMsQ0FBQyxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUMsRUFBRSxDQUFDLEtBQUssQ0FBQyxFQUFFLEVBQUUsRUFBRSxDQUFDLENBQUM7U0FDcEY7S0FDRixDQUFDLENBQUM7QUFDTCxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgQXdzLCBGbiwgUmVtb3ZhbFBvbGljeSwgU3RhY2sgfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGxvZ3MgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sb2dzXCI7XG5pbXBvcnQgeyBDZm5SZXNvdXJjZVBvbGljeSB9IGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbG9nc1wiO1xuaW1wb3J0IHR5cGUgKiBhcyB3YWZ2MiBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXdhZnYyXCI7XG5pbXBvcnQgeyBDZm5Mb2dnaW5nQ29uZmlndXJhdGlvbiB9IGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtd2FmdjJcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbi8qKlxuICogVGhlIHJlcXVlc3QgaGVhZGVycyBhIFdBRiBkZWNpc2lvbiBsb2cgbXVzdCBuZXZlciBjYXJyeS5cbiAqXG4gKiBUaGUgc2FtZSBkaXNjaXBsaW5lIHRoZSBwbGF0Zm9ybSdzIG90aGVyIGxvZyBzdXJmYWNlcyBrZWVwOiBpZGVudGl0eSBhbmRcbiAqIHJvdXRpbmcgZmFjdHMsIG5ldmVyIGEgY3JlZGVudGlhbC4gQVdTIFdBRidzIGRlY2lzaW9uIGxvZyByZWNvcmQgY2FycmllcyBub1xuICogcmVxdWVzdCBib2R5IGF0IGFsbDsgdGhpcyBzZXQgd2l0aGhvbGRzIGV2ZXJ5IGhlYWRlciB0aGF0IGNhbiBjYXJyeSBhIHNlY3JldC5cbiAqL1xuZXhwb3J0IGNvbnN0IFBST1RFQ1RFRF9BUElfREVDSVNJT05fTE9HX1JFREFDVEVEX0hFQURFUlM6IHJlYWRvbmx5IHN0cmluZ1tdID0gT2JqZWN0LmZyZWV6ZShbXG4gIFwiYXV0aG9yaXphdGlvblwiLFxuICBcInByb3h5LWF1dGhvcml6YXRpb25cIixcbiAgXCJjb29raWVcIixcbiAgXCJ4LWFwaS1rZXlcIixcbiAgXCJ4LWFtei1zZWN1cml0eS10b2tlblwiLFxuXSk7XG5cbi8qKlxuICogVGhlIFVSTC1ib3JuZSBwYXJ0cyBhIFdBRiBkZWNpc2lvbiBsb2cgbXVzdCBuZXZlciBjYXJyeS5cbiAqXG4gKiBgdXJpUGF0aGAgYW5kIGBxdWVyeVN0cmluZ2AgYXJlIHdob2xlIGZpZWxkcyBpbiBhIFdBRnYyIHJlZGFjdGlvbiAodGhlcmUgaXMgbm9cbiAqIHBhdHRlcm4gcmVkYWN0aW9uKSwgYmVjYXVzZSBhIGNyZWRlbnRpYWwgaW4gYSBwYXRoIOKAlCBhbiBpbnZpdGUgdG9rZW4g4oCUIG9yIGluXG4gKiB0aGUgcXVlcnkgc3RyaW5nIOKAlCBhbiBPQXV0aCBgY29kZWAgb3IgYHN0YXRlYCDigJQgd291bGQgb3RoZXJ3aXNlIGxhbmQgaW4gYVxuICogeWVhci1sb25nIHJldGFpbmVkIGxvZyBncm91cCBub2JvZHkgYXNrZWQgdG8gYmUgYSBjcmVkZW50aWFsIHN0b3JlLlxuICovXG5leHBvcnQgY29uc3QgUFJPVEVDVEVEX0FQSV9ERUNJU0lPTl9MT0dfUkVEQUNURURfVVJMX0ZJRUxEUzogcmVhZG9ubHkgc3RyaW5nW10gPSBPYmplY3QuZnJlZXplKFtcbiAgXCJ1cmlQYXRoXCIsXG4gIFwicXVlcnlTdHJpbmdcIixcbl0pO1xuXG4vKipcbiAqIEhvdyBsb25nIGEgV0FGIGRlY2lzaW9uIGxvZyBncm91cCBpcyByZXRhaW5lZCwgaW4gZGF5cy5cbiAqL1xuZXhwb3J0IGNvbnN0IFBST1RFQ1RFRF9BUElfREVDSVNJT05fTE9HX1JFVEVOVElPTl9EQVlTID0gMzY1O1xuXG4vKipcbiAqIFRoZSBuYW1lIHByZWZpeCBDbG91ZFdhdGNoIExvZ3MgcmVxdWlyZXMgb2YgYSBXQUYgbG9nIGRlc3RpbmF0aW9uLlxuICpcbiAqIExvZ3MgcmVmdXNlcyBhIGRlc3RpbmF0aW9uIHdob3NlIGdyb3VwIG5hbWUgZG9lcyBub3QgYmVnaW4gd2l0aFxuICogYGF3cy13YWYtbG9ncy1gLCBzbyB0aGVzZSBncm91cHMgYXJlIG5hbWVkIG91dHNpZGUgYW55IGNvbXBvc2l0aW9uIGNvbnRyYWN0LlxuICovXG5leHBvcnQgY29uc3QgUFJPVEVDVEVEX0FQSV9ERUNJU0lPTl9MT0dfR1JPVVBfUFJFRklYID0gXCJhd3Mtd2FmLWxvZ3MtXCI7XG5cbmV4cG9ydCBpbnRlcmZhY2UgUHJvdGVjdGVkQXBpRGVjaXNpb25Mb2dQcm9wcyB7XG4gIC8qKlxuICAgKiBUaGUgd2ViIEFDTCB3aG9zZSBkZWNpc2lvbnMgYXJlIGxvZ2dlZC5cbiAgICovXG4gIHJlYWRvbmx5IHdlYkFjbDogd2FmdjIuQ2ZuV2ViQUNMO1xuICAvKipcbiAgICogVGhlIGBhd3Mtd2FmLWxvZ3MtYC1wcmVmaXhlZCBncm91cCBuYW1lLCB3aXRob3V0IHRoZSBwcmVmaXguXG4gICAqL1xuICByZWFkb25seSBsb2dHcm91cE5hbWVTdWZmaXg6IHN0cmluZztcbiAgLyoqXG4gICAqIFRoZSByZXNvdXJjZS1wb2xpY3kgbmFtZSwgdW5pcXVlIGluIHRoZSBhY2NvdW50IGZvciB0aGUgcmVnaW9uLlxuICAgKi9cbiAgcmVhZG9ubHkgcG9saWN5TmFtZVN1ZmZpeDogc3RyaW5nO1xufVxuXG4vKipcbiAqIEF0dGFjaCB0aGUgZGVjaXNpb24gbG9nIHRvIG9uZSB3ZWIgQUNMLlxuICpcbiAqIEFuIEFDTCB0aGF0IHJlZnVzZXMgYSByZXF1ZXN0IHdpdGhvdXQgYSBkZWNpc2lvbiBsb2cgaXMgYXR0YWNoZWQgYW5kXG4gKiBlbmZvcmNpbmcgYW5kIHVucmVhZGFibGU6IHRoZSBzYW1wbGVkLXJlcXVlc3RzIHN0b3JlIGxhZ3MsIGFuZCBhXG4gKiBgdGVybWluYXRpbmdSdWxlSWRgIGlzIHRoZSBvbmUgZmFjdCBhbiBvcGVyYXRvciBuZWVkcyB0byBhdHRyaWJ1dGUgYSByZWZ1c2FsXG4gKiAodGhlIE0yIGV2aWRlbmNlIHdhaXRlZCBvdmVyIGFuIGhvdXIgZm9yIGEgc2FtcGxlZC1yZXF1ZXN0cyB3aW5kb3cgdGhhdCBuZXZlclxuICogcHVibGlzaGVkKS4gU28gdGhlIGxvZyBpcyBhdXRob3JlZCB3aXRoIHRoZSBBQ0wsIG5vdCBsZWZ0IHRvIGFuIG9wZXJhdG9yIHN0ZXA6XG4gKiB0aGUgZ3JvdXAsIHRoZSBkZWxpdmVyeSBwb2xpY3kgdGhlIFdBRiBzZXJ2aWNlIG5lZWRzLCBhbmQgdGhlIGxvZ2dpbmdcbiAqIGNvbmZpZ3VyYXRpb24gd2hvc2UgcmVkYWN0aW9uIGtlZXBzIGNyZWRlbnRpYWxzIG91dCBvZiBhIHJldGFpbmVkIGdyb3VwLlxuICpcbiAqIEV2aWRlbmNlIGNsYXNzOiB0aGlzIHNoYXBlcyBhIHRlbXBsYXRlLiBObyBydWxlIGhhcyBmaXJlZCBhbmQgbm8gbG9nIGxpbmUgaGFzXG4gKiBiZWVuIGRlbGl2ZXJlZCBpbiBhbnkgYWNjb3VudC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGF0dGFjaFByb3RlY3RlZEFwaURlY2lzaW9uTG9nKFxuICBzY29wZTogQ29uc3RydWN0LFxuICBpZDogc3RyaW5nLFxuICBwcm9wczogUHJvdGVjdGVkQXBpRGVjaXNpb25Mb2dQcm9wcyxcbik6IHZvaWQge1xuICBjb25zdCBzdWZmaXggPSBTdHJpbmcocHJvcHMubG9nR3JvdXBOYW1lU3VmZml4ID8/IFwiXCIpLnRyaW0oKTtcbiAgaWYgKCFzdWZmaXgpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVxdWlyZXMgYSBsb2cgZ3JvdXAgbmFtZSBzdWZmaXggZm9yIGl0cyBkZWNpc2lvbiBsb2dcIik7XG4gIH1cblxuICBjb25zdCBsb2dHcm91cCA9IG5ldyBsb2dzLkxvZ0dyb3VwKHNjb3BlLCBgJHtpZH1Mb2dHcm91cGAsIHtcbiAgICBsb2dHcm91cE5hbWU6IGAke1BST1RFQ1RFRF9BUElfREVDSVNJT05fTE9HX0dST1VQX1BSRUZJWH0ke3N1ZmZpeH1gLFxuICAgIHJldGVudGlvbjogbG9ncy5SZXRlbnRpb25EYXlzLk9ORV9ZRUFSLFxuICAgIHJlbW92YWxQb2xpY3k6IFJlbW92YWxQb2xpY3kuREVTVFJPWSxcbiAgfSk7XG5cbiAgLy8gVGhlIHR3byBBUk4gZm9ybXMgQVdTIGRvY3VtZW50cywgYm90aCBjb21wb3NlZCBmcm9tIHRoaXMgZ3JvdXAncyBvd24gQVJOOlxuICAvLyB0aGUgbG9nZ2luZyBkZXN0aW5hdGlvbiBpcyB0aGUgYmFyZSBsb2ctZ3JvdXAgQVJOIChgRm46OkdldEF0dCBBcm5gXG4gIC8vIGRvY3VtZW50cyBpdHNlbGYgYXMgYOKApjpsb2ctZ3JvdXA6PG5hbWU+OipgLCBhbmQgdGhlIGRlc3RpbmF0aW9uIGNhcnJpZXMgbm9cbiAgLy8gc3VmZml4KSwgd2hpbGUgdGhlIGRlbGl2ZXJ5IHBvbGljeSdzIHJlc291cmNlIGlzIHRoZSBkb2N1bWVudGVkXG4gIC8vIGDigKY6bG9nLWdyb3VwOjxuYW1lPjpsb2ctc3RyZWFtOipgIGZvcm0gcmF0aGVyIHRoYW4gYSBg4oCmOio6KmAgZ2xvYiB0aGF0IHdvdWxkXG4gIC8vIGFsc28gbWF0Y2ggY29sb24tc3VmZml4ZWQgc2libGluZyBncm91cCBuYW1lcy5cbiAgY29uc3QgYmFyZUxvZ0dyb3VwQXJuID0gRm4uc2VsZWN0KDAsIEZuLnNwbGl0KFwiOipcIiwgbG9nR3JvdXAubG9nR3JvdXBBcm4pKTtcblxuICBuZXcgQ2ZuUmVzb3VyY2VQb2xpY3koc2NvcGUsIGAke2lkfUxvZ0RlbGl2ZXJ5UG9saWN5YCwge1xuICAgIHBvbGljeU5hbWU6IGAke3Byb3BzLnBvbGljeU5hbWVTdWZmaXh9LXdhZi1sb2ctZGVsaXZlcnlgLFxuICAgIHBvbGljeURvY3VtZW50OiBTdGFjay5vZihzY29wZSkudG9Kc29uU3RyaW5nKHtcbiAgICAgIFZlcnNpb246IFwiMjAxMi0xMC0xN1wiLFxuICAgICAgU3RhdGVtZW50OiBbXG4gICAgICAgIHtcbiAgICAgICAgICBTaWQ6IFwiQVdTV0FGTG9nRGVsaXZlcnlcIixcbiAgICAgICAgICBFZmZlY3Q6IFwiQWxsb3dcIixcbiAgICAgICAgICBQcmluY2lwYWw6IHsgU2VydmljZTogXCJkZWxpdmVyeS5sb2dzLmFtYXpvbmF3cy5jb21cIiB9LFxuICAgICAgICAgIEFjdGlvbjogW1wibG9nczpDcmVhdGVMb2dTdHJlYW1cIiwgXCJsb2dzOlB1dExvZ0V2ZW50c1wiXSxcbiAgICAgICAgICBSZXNvdXJjZTogRm4uam9pbihcIlwiLCBbYmFyZUxvZ0dyb3VwQXJuLCBcIjpsb2ctc3RyZWFtOipcIl0pLFxuICAgICAgICAgIENvbmRpdGlvbjogeyBTdHJpbmdFcXVhbHM6IHsgXCJhd3M6U291cmNlQWNjb3VudFwiOiBBd3MuQUNDT1VOVF9JRCB9IH0sXG4gICAgICAgIH0sXG4gICAgICBdLFxuICAgIH0pLFxuICB9KTtcblxuICBuZXcgQ2ZuTG9nZ2luZ0NvbmZpZ3VyYXRpb24oc2NvcGUsIGAke2lkfUxvZ2dpbmdDb25maWd1cmF0aW9uYCwge1xuICAgIHJlc291cmNlQXJuOiBwcm9wcy53ZWJBY2wuYXR0ckFybixcbiAgICBsb2dEZXN0aW5hdGlvbkNvbmZpZ3M6IFtiYXJlTG9nR3JvdXBBcm5dLFxuICAgIHJlZGFjdGVkRmllbGRzOiBbXG4gICAgICAuLi5QUk9URUNURURfQVBJX0RFQ0lTSU9OX0xPR19SRURBQ1RFRF9IRUFERVJTLm1hcCgoaGVhZGVyKSA9PiAoeyBzaW5nbGVIZWFkZXI6IHsgTmFtZTogaGVhZGVyIH0gfSkpLFxuICAgICAgLi4uUFJPVEVDVEVEX0FQSV9ERUNJU0lPTl9MT0dfUkVEQUNURURfVVJMX0ZJRUxEUy5tYXAoKGZpZWxkKSA9PiAoeyBbZmllbGRdOiB7fSB9KSksXG4gICAgXSxcbiAgfSk7XG59XG4iXX0=