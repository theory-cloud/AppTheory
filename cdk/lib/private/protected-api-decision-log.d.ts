import type * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";
/**
 * The request headers a WAF decision log must never carry.
 *
 * The same discipline the platform's other log surfaces keep: identity and
 * routing facts, never a credential. AWS WAF's decision log record carries no
 * request body at all; this set withholds every header that can carry a secret.
 */
export declare const PROTECTED_API_DECISION_LOG_REDACTED_HEADERS: readonly string[];
/**
 * The URL-borne parts a WAF decision log must never carry.
 *
 * `uriPath` and `queryString` are whole fields in a WAFv2 redaction (there is no
 * pattern redaction), because a credential in a path — an invite token — or in
 * the query string — an OAuth `code` or `state` — would otherwise land in a
 * year-long retained log group nobody asked to be a credential store.
 */
export declare const PROTECTED_API_DECISION_LOG_REDACTED_URL_FIELDS: readonly string[];
/**
 * How long a WAF decision log group is retained, in days.
 */
export declare const PROTECTED_API_DECISION_LOG_RETENTION_DAYS = 365;
/**
 * The name prefix CloudWatch Logs requires of a WAF log destination.
 *
 * Logs refuses a destination whose group name does not begin with
 * `aws-waf-logs-`, so these groups are named outside any composition contract.
 */
export declare const PROTECTED_API_DECISION_LOG_GROUP_PREFIX = "aws-waf-logs-";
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
export declare function attachProtectedApiDecisionLog(scope: Construct, id: string, props: ProtectedApiDecisionLogProps): void;
