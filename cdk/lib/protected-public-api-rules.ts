import type * as wafv2 from "aws-cdk-lib/aws-wafv2";

/**
 * The action a protected public API rule takes when its statement matches.
 */
export enum AppTheoryProtectedApiRuleAction {
  /**
   * Refuse the request at the edge.
   */
  BLOCK = "BLOCK",
  /**
   * Count the request and let it through, so its decision is observable in the
   * web ACL's sampled requests and its metric before anything blocks.
   */
  COUNT = "COUNT",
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
export const APP_THEORY_PROTECTED_API_JOURNEY_BUDGET: AppTheoryProtectedApiLegitimateJourneyBudget = Object.freeze({
  windowSeconds: 300,
  requestsPerWindowPerIp: 2000,
  stageThrottlingRatePerSecond: 300,
  stageThrottlingBurst: 600,
  sourceRecord: "M2-TCA/THE-3759 OBS-B5/TCA-P3-adjacent: the edge rate cap and the stage throttling budget, theorycloud-ai infra/lib/security-controls.js (createEdgeWebAcl rateBasedStatement limit 2000 / 5-minute window; CONTROL_PLANE_THROTTLING_RATE_LIMIT 300, CONTROL_PLANE_THROTTLING_BURST_LIMIT 600); the values are deliberately generous because a cap tight enough to shape a portal session would be a self-DoS",
});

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
export const APP_THEORY_PROTECTED_API_RULE_BASELINE: readonly AppTheoryProtectedApiBaselineRule[] = Object.freeze([
  Object.freeze({
    name: "RateLimitPerIp",
    priority: 0,
    rateLimitPerIp: APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.requestsPerWindowPerIp,
    sourceRecord: APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.sourceRecord,
  }),
  Object.freeze({
    name: "AWSManagedRulesAmazonIpReputationList",
    priority: 1,
    managedRuleGroupName: "AWSManagedRulesAmazonIpReputationList",
    sourceRecord: "M2-TCA/THE-3759 OBS-B5: the edge web ACL as built, theorycloud-ai infra/lib/security-controls.js createEdgeWebAcl managedRule('AWSManagedRulesAmazonIpReputationList', 1); one of the four managed groups of the complete shape the lab deploy of 2026-12-17 found the other two applications had each got a subset of",
  }),
  Object.freeze({
    name: "AWSManagedRulesCommonRuleSet",
    priority: 2,
    managedRuleGroupName: "AWSManagedRulesCommonRuleSet",
    countedRules: Object.freeze(["NoUserAgent_HEADER"]) as readonly string[],
    sourceRecord: "M2-TCA/THE-3759 OBS-B5 for the group (createEdgeWebAcl managedRule('AWSManagedRulesCommonRuleSet', 2)); the NoUserAgent_HEADER count override is the recorded WAF finding of the 2026-12-17 lab deploy (factory-receipts lab-deploy-20261217/README.md: the common rule set's NoUserAgent_HEADER was confirmed Block, and is the rule the proof's own no-user-agent request met) and is in the complete shape as built (EDGE_WAF_COUNTED_MANAGED_RULES)",
  }),
  Object.freeze({
    name: "AWSManagedRulesKnownBadInputsRuleSet",
    priority: 3,
    managedRuleGroupName: "AWSManagedRulesKnownBadInputsRuleSet",
    sourceRecord: "M2-TCA/THE-3759 OBS-B5: the edge web ACL as built, theorycloud-ai infra/lib/security-controls.js createEdgeWebAcl managedRule('AWSManagedRulesKnownBadInputsRuleSet', 3)",
  }),
  Object.freeze({
    name: "AWSManagedRulesBotControlRuleSet",
    priority: 4,
    managedRuleGroupName: "AWSManagedRulesBotControlRuleSet",
    countedRules: Object.freeze([
      "CategoryHttpLibrary",
      "CategoryMiscellaneous",
      "CategoryMonitoring",
      "CategoryScrapingFramework",
      "CategoryAI",
      "SignalAutomatedBrowser",
      "SignalKnownBotDataCenter",
      "SignalNonBrowserUserAgent",
    ]) as readonly string[],
    sourceRecord: "M2-TCA/THE-3759 OBS-B5 for the group (createEdgeWebAcl managedRule('AWSManagedRulesBotControlRuleSet', 4)); the eight Count categories are what the 2026-12-17 lab receipt records as the remedy for its WAF finding and as landed by Autheory (#689, eight Bot Control categories counting) and TheoryMCP (#1269, the eight Count overrides)",
  }),
]);

/**
 * The highest priority any baseline rule occupies. An addition must sort after
 * it.
 */
export function protectedApiBaselineMaxPriority(): number {
  return APP_THEORY_PROTECTED_API_RULE_BASELINE.reduce((highest, rule) => Math.max(highest, rule.priority), 0);
}

/**
 * Validate an application's rule additions against the shipped baseline.
 *
 * Every refusal names the addition and the baseline rule or budget it breaks:
 * an addition that collides with the baseline is refused by synthesising, not
 * silently reordered.
 */
export function validateProtectedApiRuleAdditions(
  additions: readonly AppTheoryProtectedApiRuleAddition[] | undefined,
): readonly AppTheoryProtectedApiRuleAddition[] {
  const input = additions ?? [];
  const seenNames = new Set(APP_THEORY_PROTECTED_API_RULE_BASELINE.map((rule) => rule.name));
  const seenPriorities = new Set(APP_THEORY_PROTECTED_API_RULE_BASELINE.map((rule) => rule.priority));
  const baselineMax = protectedApiBaselineMaxPriority();
  const validated: AppTheoryProtectedApiRuleAddition[] = [];

  for (const raw of input) {
    const name = String(raw?.name ?? "").trim();
    if (!name) {
      throw new Error(
        "AppTheoryProtectedPublicApi refuses a rule addition without props.name: an unnamed rule cannot be attributed in a WAF decision",
      );
    }
    if (seenNames.has(name)) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses the rule addition '${name}': it collides with a shipped baseline rule of the same name, and an addition cannot replace, rename or re-prioritise the baseline`,
      );
    }
    const priority = raw?.priority;
    if (!Number.isInteger(priority)) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses the rule addition '${name}': props.priority must be an integer (got ${String(priority)})`,
      );
    }
    if ((priority as number) <= baselineMax) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses the rule addition '${name}': priority ${priority} is not greater than the baseline's highest priority ${baselineMax}, so the addition would be evaluated ahead of the shipped baseline`,
      );
    }
    if (seenPriorities.has(priority as number)) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses the rule addition '${name}': priority ${priority} is already used in this web ACL`,
      );
    }

    const managed = raw?.managedRuleGroupName === undefined ? undefined : String(raw.managedRuleGroupName).trim();
    const rate = raw?.rateLimitPerIp;
    if ((managed === undefined) === (rate === undefined)) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses the rule addition '${name}': exactly one of props.managedRuleGroupName and props.rateLimitPerIp is required`,
      );
    }
    if (managed !== undefined && !managed) {
      throw new Error(
        `AppTheoryProtectedPublicApi refuses the rule addition '${name}': props.managedRuleGroupName is empty`,
      );
    }
    if (rate !== undefined) {
      const limit = Number(rate);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new Error(
          `AppTheoryProtectedPublicApi refuses the rule addition '${name}': props.rateLimitPerIp must be a positive integer count of requests per five-minute window (got ${String(rate)})`,
        );
      }
      if (limit < APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.requestsPerWindowPerIp) {
        throw new Error(
          `AppTheoryProtectedPublicApi refuses the rule addition '${name}': a per-IP cap of ${limit} requests per ${APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.windowSeconds}s is tighter than the baseline's legitimate-journey budget of ${APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.requestsPerWindowPerIp}, which is a self-DoS on the application's own clients; grow the baseline instead`,
        );
      }
    }

    seenNames.add(name);
    seenPriorities.add(priority as number);
    validated.push({ ...raw, name });
  }

  return validated;
}

/**
 * Build the web ACL rules for a protected public API: the shipped baseline,
 * then the application's additions.
 */
export function protectedApiWebAclRules(
  additions: readonly AppTheoryProtectedApiRuleAddition[] | undefined,
  metricPrefix: string,
): wafv2.CfnWebACL.RuleProperty[] {
  const rules: wafv2.CfnWebACL.RuleProperty[] = [];
  for (const rule of APP_THEORY_PROTECTED_API_RULE_BASELINE) {
    rules.push(
      rule.rateLimitPerIp !== undefined
        ? rateBasedRule(rule.name, rule.priority, rule.rateLimitPerIp, AppTheoryProtectedApiRuleAction.BLOCK, metricPrefix)
        : managedGroupRule(
            rule.name,
            rule.priority,
            rule.managedRuleGroupName ?? rule.name,
            AppTheoryProtectedApiRuleAction.BLOCK,
            rule.countedRules,
            metricPrefix,
          ),
    );
  }
  for (const addition of validateProtectedApiRuleAdditions(additions)) {
    const action = addition.action ?? AppTheoryProtectedApiRuleAction.BLOCK;
    rules.push(
      addition.rateLimitPerIp !== undefined
        ? rateBasedRule(addition.name, addition.priority, addition.rateLimitPerIp, action, metricPrefix)
        : managedGroupRule(
            addition.name,
            addition.priority,
            addition.managedRuleGroupName as string,
            action,
            addition.countedRules,
            metricPrefix,
          ),
    );
  }
  return rules;
}

function rateBasedRule(
  name: string,
  priority: number,
  limit: number,
  action: AppTheoryProtectedApiRuleAction,
  metricPrefix: string,
): wafv2.CfnWebACL.RuleProperty {
  return {
    name,
    priority,
    action: ruleAction(action),
    statement: {
      rateBasedStatement: {
        limit,
        aggregateKeyType: "IP",
        // The cap is a count per evaluation window, and the window is a
        // property of the rate-based statement — not of the web ACL. Left
        // unset the statement takes the WAFv2 default (300 s), which is the
        // window `JourneyBudget()` publishes as its budget; the construct
        // states the window it sized the cap to, so a reader of the template
        // (and a change of the default) cannot silently re-read the budget.
        evaluationWindowSec: APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.windowSeconds,
      },
    },
    visibilityConfig: visibility(`${metricPrefix}-${name.toLowerCase()}`),
  };
}

function managedGroupRule(
  name: string,
  priority: number,
  managedRuleGroupName: string,
  action: AppTheoryProtectedApiRuleAction,
  countedRules: readonly string[] | undefined,
  metricPrefix: string,
): wafv2.CfnWebACL.RuleProperty {
  // A managed rule group carries its own rule actions, so the statement's
  // override action decides whether they apply at all. `none` means the group's
  // own Block actions apply — the WAF finding of the 2026-12-17 lab receipt. The
  // count action on the rule itself is the remedy the same receipt names: the
  // group's decision is still rendered, and the overridden rules observe instead
  // of refusing.
  const overrideAction = action === AppTheoryProtectedApiRuleAction.COUNT ? { count: {} } : { none: {} };
  const overrides = (countedRules ?? []).map((rule) => ({ name: rule, actionToUse: { count: {} } }));
  return {
    name,
    priority,
    overrideAction,
    statement: {
      managedRuleGroupStatement: {
        vendorName: "AWS",
        name: managedRuleGroupName,
        ...(overrides.length > 0 ? { ruleActionOverrides: overrides } : {}),
      },
    },
    visibilityConfig: visibility(`${metricPrefix}-${name.toLowerCase()}`),
  };
}

function ruleAction(action: AppTheoryProtectedApiRuleAction): { block?: Record<string, never>; count?: Record<string, never> } {
  return action === AppTheoryProtectedApiRuleAction.COUNT ? { count: {} } : { block: {} };
}

function visibility(metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty {
  return {
    cloudWatchMetricsEnabled: true,
    metricName: sanitizeWafMetricName(metricName),
    sampledRequestsEnabled: true,
  };
}

/**
 * WAFv2 metric names admit letters, digits and `-_`, and must be under 128
 * characters.
 */
export function sanitizeWafMetricName(input: string): string {
  const sanitized = String(input ?? "").replace(/[^A-Za-z0-9_-]/g, "");
  return sanitized.slice(0, 127) || "AppTheoryProtectedPublicApi";
}
