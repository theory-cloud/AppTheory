import { Aws, Fn, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as logs from "aws-cdk-lib/aws-logs";
import { CfnResourcePolicy } from "aws-cdk-lib/aws-logs";
import type * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { CfnLoggingConfiguration } from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";

/**
 * The request headers a WAF decision log must never carry.
 *
 * The same discipline the platform's other log surfaces keep: identity and
 * routing facts, never a credential. AWS WAF's decision log record carries no
 * request body at all; this set withholds every header that can carry a secret.
 */
export const PROTECTED_API_DECISION_LOG_REDACTED_HEADERS: readonly string[] = Object.freeze([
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
export const PROTECTED_API_DECISION_LOG_REDACTED_URL_FIELDS: readonly string[] = Object.freeze([
  "uriPath",
  "queryString",
]);

/**
 * How long a WAF decision log group is retained, in days.
 */
export const PROTECTED_API_DECISION_LOG_RETENTION_DAYS = 365;

/**
 * The name prefix CloudWatch Logs requires of a WAF log destination.
 *
 * Logs refuses a destination whose group name does not begin with
 * `aws-waf-logs-`, so these groups are named outside any composition contract.
 */
export const PROTECTED_API_DECISION_LOG_GROUP_PREFIX = "aws-waf-logs-";

export interface ProtectedApiDecisionLogProps {
  /**
   * The web ACL whose decisions are logged.
   */
  readonly webAcl: wafv2.CfnWebACL;
  /**
   * The `aws-waf-logs-`-prefixed group name, without the prefix.
   */
  readonly logGroupNameSuffix: string;
  /**
   * The resource-policy name, unique in the account for the region.
   */
  readonly policyNameSuffix: string;
}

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
export function attachProtectedApiDecisionLog(
  scope: Construct,
  id: string,
  props: ProtectedApiDecisionLogProps,
): void {
  const suffix = String(props.logGroupNameSuffix ?? "").trim();
  if (!suffix) {
    throw new Error("AppTheoryProtectedPublicApi requires a log group name suffix for its decision log");
  }

  const logGroup = new logs.LogGroup(scope, `${id}LogGroup`, {
    logGroupName: `${PROTECTED_API_DECISION_LOG_GROUP_PREFIX}${suffix}`,
    retention: logs.RetentionDays.ONE_YEAR,
    removalPolicy: RemovalPolicy.DESTROY,
  });

  // The two ARN forms AWS documents, both composed from this group's own ARN:
  // the logging destination is the bare log-group ARN (`Fn::GetAtt Arn`
  // documents itself as `…:log-group:<name>:*`, and the destination carries no
  // suffix), while the delivery policy's resource is the documented
  // `…:log-group:<name>:log-stream:*` form rather than a `…:*:*` glob that would
  // also match colon-suffixed sibling group names.
  const bareLogGroupArn = Fn.select(0, Fn.split(":*", logGroup.logGroupArn));

  new CfnResourcePolicy(scope, `${id}LogDeliveryPolicy`, {
    policyName: `${props.policyNameSuffix}-waf-log-delivery`,
    policyDocument: Stack.of(scope).toJsonString({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "AWSWAFLogDelivery",
          Effect: "Allow",
          Principal: { Service: "delivery.logs.amazonaws.com" },
          Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
          Resource: Fn.join("", [bareLogGroupArn, ":log-stream:*"]),
          Condition: { StringEquals: { "aws:SourceAccount": Aws.ACCOUNT_ID } },
        },
      ],
    }),
  });

  new CfnLoggingConfiguration(scope, `${id}LoggingConfiguration`, {
    resourceArn: props.webAcl.attrArn,
    logDestinationConfigs: [bareLogGroupArn],
    redactedFields: [
      ...PROTECTED_API_DECISION_LOG_REDACTED_HEADERS.map((header) => ({ singleHeader: { Name: header } })),
      ...PROTECTED_API_DECISION_LOG_REDACTED_URL_FIELDS.map((field) => ({ [field]: {} })),
    ],
  });
}
