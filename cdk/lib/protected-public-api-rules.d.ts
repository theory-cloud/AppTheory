import type * as wafv2 from "aws-cdk-lib/aws-wafv2";
/**
 * The action a protected public API rule takes when its statement matches.
 */
export declare enum AppTheoryProtectedApiRuleAction {
    /**
     * Refuse the request at the edge.
     */
    BLOCK = "BLOCK",
    /**
     * Count the request and let it through, so its decision is observable in the
     * web ACL's sampled requests and its metric before anything blocks.
     */
    COUNT = "COUNT"
}
/**
 * One application-specific rule added on top of the shipped baseline.
 *
 * An addition is strictly additive: it cannot rename, re-prioritise, replace or
 * remove a baseline rule, and it cannot tighten the baseline's per-IP cap below
 * the legitimate-journey budget. A consumer that needs a different baseline
 * grows the contract instead of reaching past it.
 */
export interface AppTheoryProtectedApiRuleAddition {
    /**
     * Rule name, unique within the web ACL and distinct from every baseline rule.
     */
    readonly name: string;
    /**
     * Rule priority. Must be greater than the highest baseline priority, so no
     * addition can be evaluated ahead of the shipped baseline.
     */
    readonly priority: number;
    /**
     * Action taken when this rule matches.
     * @default AppTheoryProtectedApiRuleAction.BLOCK
     */
    readonly action?: AppTheoryProtectedApiRuleAction;
    /**
     * AWS managed rule group name (vendor `AWS`) to evaluate.
     *
     * Exactly one of `managedRuleGroupName` and `rateLimitPerIp` is required.
     */
    readonly managedRuleGroupName?: string;
    /**
     * Per-IP rate cap for the rule, in requests per evaluation window —
     * `JourneyBudget().windowSeconds`, the window the construct sets as the
     * statement's `EvaluationWindowSec` (a WAFv2 rate-based statement's window;
     * the web ACL carries none of its own).
     *
     * Must not be tighter than the shipped baseline's cap: a cap below the
     * legitimate-journey budget refuses the application's own clients (a
     * self-DoS), which is what the M2 evidence recorded.
     *
     * Exactly one of `managedRuleGroupName` and `rateLimitPerIp` is required.
     */
    readonly rateLimitPerIp?: number;
    /**
     * Managed rule group rules that count instead of taking the group's own
     * action, so the group observes a client this application legitimately
     * serves before it refuses one.
     * @default undefined
     */
    readonly countedRules?: string[];
}
/**
 * One rule of the shipped baseline.
 */
export interface AppTheoryProtectedApiBaselineRule {
    /**
     * Rule name inside the web ACL.
     */
    readonly name: string;
    /**
     * Evaluation priority, ascending from zero.
     */
    readonly priority: number;
    /**
     * AWS managed rule group name, when the baseline rule is a managed group.
     */
    readonly managedRuleGroupName?: string;
    /**
     * Per-IP cap in requests per five-minute window, when the rule is rate-based.
     */
    readonly rateLimitPerIp?: number;
    /**
     * Managed rule group rules overridden to count.
     */
    readonly countedRules?: readonly string[];
    /**
     * The record this rule comes from: the M2 evidence that names or observes it.
     *
     * Every baseline rule carries one, and a control asserts it: a rule with no
     * record is a rule someone invented, not one the evidence requires.
     */
    readonly sourceRecord: string;
}
/**
 * The legitimate-journey budget the shipped baseline is sized to.
 *
 * The baseline's per-IP cap is the bound on a flood. It is deliberately far
 * above what a legitimate journey spends, because a cap tight enough to shape a
 * session refuses the application's own users and drivers — the self-DoS the
 * M2 evidence recorded. An addition therefore cannot tighten it.
 */
export interface AppTheoryProtectedApiLegitimateJourneyBudget {
    /**
     * The evaluation window of a WAFv2 rate-based statement, in seconds.
     */
    readonly windowSeconds: number;
    /**
     * Requests one IP may send inside one window before the baseline rate rule
     * blocks it.
     */
    readonly requestsPerWindowPerIp: number;
    /**
     * The other half of the recorded budget: the API stage's own request-rate
     * bound, in requests per second, as the M2 record encodes it.
     *
     * The M2 record puts this bound on the stage — "the request-rate bound on the
     * control plane's own entry is the stage's throttling setting rather than a
     * WebACL rule" — because AWS WAFv2 cannot associate with an API Gateway v2
     * HTTP API stage. The stage belongs to the application, so the construct does
     * not impose it; it is recorded here so the budget is read in one place and an
     * application that sets its stage throttle reads the same figure the evidence
     * does.
     */
    readonly stageThrottlingRatePerSecond: number;
    /**
     * The stage's burst bound beside `stageThrottlingRatePerSecond`.
     */
    readonly stageThrottlingBurst: number;
    /**
     * The record this budget comes from.
     */
    readonly sourceRecord: string;
}
/**
 * The baseline's legitimate-journey budget: 2000 requests per IP per
 * five-minute window.
 *
 * Source: the M2 edge ACL as built and observed — `createEdgeWebAcl` in
 * theorycloud-ai `infra/lib/security-controls.js` (`rateBasedStatement.limit =
 * 2000`, `aggregateKeyType: IP`), whose own comment states the intent: a cap
 * tight enough to shape a portal session would be a self-DoS.
 */
export declare const APP_THEORY_PROTECTED_API_JOURNEY_BUDGET: AppTheoryProtectedApiLegitimateJourneyBudget;
/**
 * The rule set every protected public API ships, in evaluation order.
 *
 * Source record per rule (M2, wave `wave_t2_fa_fw_20261206`, `THE-3759`):
 *
 * - `RateLimitPerIp` and the four managed groups are the edge web ACL as
 *   theorycloud-ai built it (`createEdgeWebAcl`,
 *   `infra/lib/security-controls.js`) — the complete shape the 2026-12-17 lab
 *   deploy found the other two applications had each got a different subset of
 *   (`factory-receipts/waves/2026-12-06-remediation-wave/lab-deploy-20261217/README.md`).
 * - The managed rule groups carry `overrideAction: none`, which in WAF
 *   semantics means the group's own Block actions apply. That is the recorded
 *   WAF finding of the same lab receipt: the ACL's comment claimed four groups
 *   in Count, the groups were in Block, and the front's legitimate automation
 *   clients were refused. The Count overrides below are the remedy that receipt
 *   names — "Count overrides on the automation-affecting rules, observed through
 *   the WAF's decisions before anything is flipped back". Autheory's run
 *   (`#689`, "eight Bot Control categories counting") and TheoryMCP's (`#1269`,
 *   "the eight Count overrides") landed the same eight Bot Control categories.
 * - `AWSManagedRulesCommonRuleSet` also counts `NoUserAgent_HEADER`, the rule
 *   the same receipt records the proof's own `node` client meeting
 *   ("the common rule set's `NoUserAgent_HEADER` was confirmed Block in the same
 *   way, and is the rule this repository's own no-user-agent request met").
 *   That override is in the complete shape as built; it is broader than the
 *   eight-category set the receipts name, and it is named here as such.
 *
 * A baseline rule is not a consumer choice: there is no prop that removes,
 * renames or re-prioritises one.
 */
export declare const APP_THEORY_PROTECTED_API_RULE_BASELINE: readonly AppTheoryProtectedApiBaselineRule[];
/**
 * The highest priority any baseline rule occupies. An addition must sort after
 * it.
 */
export declare function protectedApiBaselineMaxPriority(): number;
/**
 * Validate an application's rule additions against the shipped baseline.
 *
 * Every refusal names the addition and the baseline rule or budget it breaks:
 * an addition that collides with the baseline is refused by synthesising, not
 * silently reordered.
 */
export declare function validateProtectedApiRuleAdditions(additions: readonly AppTheoryProtectedApiRuleAddition[] | undefined): readonly AppTheoryProtectedApiRuleAddition[];
/**
 * Build the web ACL rules for a protected public API: the shipped baseline,
 * then the application's additions.
 */
export declare function protectedApiWebAclRules(additions: readonly AppTheoryProtectedApiRuleAddition[] | undefined, metricPrefix: string): wafv2.CfnWebACL.RuleProperty[];
/**
 * WAFv2 metric names admit letters, digits and `-_`, and must be under 128
 * characters.
 */
export declare function sanitizeWafMetricName(input: string): string;
