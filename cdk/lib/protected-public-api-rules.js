"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.APP_THEORY_PROTECTED_API_RULE_BASELINE = exports.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET = exports.AppTheoryProtectedApiRuleAction = void 0;
exports.protectedApiBaselineMaxPriority = protectedApiBaselineMaxPriority;
exports.validateProtectedApiRuleAdditions = validateProtectedApiRuleAdditions;
exports.protectedApiWebAclRules = protectedApiWebAclRules;
exports.sanitizeWafMetricName = sanitizeWafMetricName;
/**
 * The action a protected public API rule takes when its statement matches.
 */
var AppTheoryProtectedApiRuleAction;
(function (AppTheoryProtectedApiRuleAction) {
    /**
     * Refuse the request at the edge.
     */
    AppTheoryProtectedApiRuleAction["BLOCK"] = "BLOCK";
    /**
     * Count the request and let it through, so its decision is observable in the
     * web ACL's sampled requests and its metric before anything blocks.
     */
    AppTheoryProtectedApiRuleAction["COUNT"] = "COUNT";
})(AppTheoryProtectedApiRuleAction || (exports.AppTheoryProtectedApiRuleAction = AppTheoryProtectedApiRuleAction = {}));
/**
 * The baseline's legitimate-journey budget: 2000 requests per IP per
 * five-minute window.
 *
 * Source: the M2 edge ACL as built and observed — `createEdgeWebAcl` in
 * theorycloud-ai `infra/lib/security-controls.js` (`rateBasedStatement.limit =
 * 2000`, `aggregateKeyType: IP`), whose own comment states the intent: a cap
 * tight enough to shape a portal session would be a self-DoS.
 */
exports.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET = Object.freeze({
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
exports.APP_THEORY_PROTECTED_API_RULE_BASELINE = Object.freeze([
    Object.freeze({
        name: "RateLimitPerIp",
        priority: 0,
        rateLimitPerIp: exports.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.requestsPerWindowPerIp,
        sourceRecord: exports.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.sourceRecord,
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
        countedRules: Object.freeze(["NoUserAgent_HEADER"]),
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
        ]),
        sourceRecord: "M2-TCA/THE-3759 OBS-B5 for the group (createEdgeWebAcl managedRule('AWSManagedRulesBotControlRuleSet', 4)); the eight Count categories are what the 2026-12-17 lab receipt records as the remedy for its WAF finding and as landed by Autheory (#689, eight Bot Control categories counting) and TheoryMCP (#1269, the eight Count overrides)",
    }),
]);
/**
 * The highest priority any baseline rule occupies. An addition must sort after
 * it.
 */
function protectedApiBaselineMaxPriority() {
    return exports.APP_THEORY_PROTECTED_API_RULE_BASELINE.reduce((highest, rule) => Math.max(highest, rule.priority), 0);
}
/**
 * Validate an application's rule additions against the shipped baseline.
 *
 * Every refusal names the addition and the baseline rule or budget it breaks:
 * an addition that collides with the baseline is refused by synthesising, not
 * silently reordered.
 */
function validateProtectedApiRuleAdditions(additions) {
    const input = additions ?? [];
    const seenNames = new Set(exports.APP_THEORY_PROTECTED_API_RULE_BASELINE.map((rule) => rule.name));
    const seenPriorities = new Set(exports.APP_THEORY_PROTECTED_API_RULE_BASELINE.map((rule) => rule.priority));
    const baselineMax = protectedApiBaselineMaxPriority();
    const validated = [];
    for (const raw of input) {
        const name = String(raw?.name ?? "").trim();
        if (!name) {
            throw new Error("AppTheoryProtectedPublicApi refuses a rule addition without props.name: an unnamed rule cannot be attributed in a WAF decision");
        }
        if (seenNames.has(name)) {
            throw new Error(`AppTheoryProtectedPublicApi refuses the rule addition '${name}': it collides with a shipped baseline rule of the same name, and an addition cannot replace, rename or re-prioritise the baseline`);
        }
        const priority = raw?.priority;
        if (!Number.isInteger(priority)) {
            throw new Error(`AppTheoryProtectedPublicApi refuses the rule addition '${name}': props.priority must be an integer (got ${String(priority)})`);
        }
        if (priority <= baselineMax) {
            throw new Error(`AppTheoryProtectedPublicApi refuses the rule addition '${name}': priority ${priority} is not greater than the baseline's highest priority ${baselineMax}, so the addition would be evaluated ahead of the shipped baseline`);
        }
        if (seenPriorities.has(priority)) {
            throw new Error(`AppTheoryProtectedPublicApi refuses the rule addition '${name}': priority ${priority} is already used in this web ACL`);
        }
        const managed = raw?.managedRuleGroupName === undefined ? undefined : String(raw.managedRuleGroupName).trim();
        const rate = raw?.rateLimitPerIp;
        if ((managed === undefined) === (rate === undefined)) {
            throw new Error(`AppTheoryProtectedPublicApi refuses the rule addition '${name}': exactly one of props.managedRuleGroupName and props.rateLimitPerIp is required`);
        }
        if (managed !== undefined && !managed) {
            throw new Error(`AppTheoryProtectedPublicApi refuses the rule addition '${name}': props.managedRuleGroupName is empty`);
        }
        if (rate !== undefined) {
            const limit = Number(rate);
            if (!Number.isInteger(limit) || limit <= 0) {
                throw new Error(`AppTheoryProtectedPublicApi refuses the rule addition '${name}': props.rateLimitPerIp must be a positive integer count of requests per five-minute window (got ${String(rate)})`);
            }
            if (limit < exports.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.requestsPerWindowPerIp) {
                throw new Error(`AppTheoryProtectedPublicApi refuses the rule addition '${name}': a per-IP cap of ${limit} requests per ${exports.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.windowSeconds}s is tighter than the baseline's legitimate-journey budget of ${exports.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.requestsPerWindowPerIp}, which is a self-DoS on the application's own clients; grow the baseline instead`);
            }
        }
        seenNames.add(name);
        seenPriorities.add(priority);
        validated.push({ ...raw, name });
    }
    return validated;
}
/**
 * Build the web ACL rules for a protected public API: the shipped baseline,
 * then the application's additions.
 */
function protectedApiWebAclRules(additions, metricPrefix) {
    const rules = [];
    for (const rule of exports.APP_THEORY_PROTECTED_API_RULE_BASELINE) {
        rules.push(rule.rateLimitPerIp !== undefined
            ? rateBasedRule(rule.name, rule.priority, rule.rateLimitPerIp, AppTheoryProtectedApiRuleAction.BLOCK, metricPrefix)
            : managedGroupRule(rule.name, rule.priority, rule.managedRuleGroupName ?? rule.name, AppTheoryProtectedApiRuleAction.BLOCK, rule.countedRules, metricPrefix));
    }
    for (const addition of validateProtectedApiRuleAdditions(additions)) {
        const action = addition.action ?? AppTheoryProtectedApiRuleAction.BLOCK;
        rules.push(addition.rateLimitPerIp !== undefined
            ? rateBasedRule(addition.name, addition.priority, addition.rateLimitPerIp, action, metricPrefix)
            : managedGroupRule(addition.name, addition.priority, addition.managedRuleGroupName, action, addition.countedRules, metricPrefix));
    }
    return rules;
}
function rateBasedRule(name, priority, limit, action, metricPrefix) {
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
                evaluationWindowSec: exports.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET.windowSeconds,
            },
        },
        visibilityConfig: visibility(`${metricPrefix}-${name.toLowerCase()}`),
    };
}
function managedGroupRule(name, priority, managedRuleGroupName, action, countedRules, metricPrefix) {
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
function ruleAction(action) {
    return action === AppTheoryProtectedApiRuleAction.COUNT ? { count: {} } : { block: {} };
}
function visibility(metricName) {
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
function sanitizeWafMetricName(input) {
    const sanitized = String(input ?? "").replace(/[^A-Za-z0-9_-]/g, "");
    return sanitized.slice(0, 127) || "AppTheoryProtectedPublicApi";
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJvdGVjdGVkLXB1YmxpYy1hcGktcnVsZXMuanMiLCJzb3VyY2VzIjpbInByb3RlY3RlZC1wdWJsaWMtYXBpLXJ1bGVzLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7QUFFQTs7R0FFRztBQUNILElBQVksK0JBVVg7QUFWRCxXQUFZLCtCQUErQjtJQUN6Qzs7T0FFRztJQUNILGtEQUFlLENBQUE7SUFDZjs7O09BR0c7SUFDSCxrREFBZSxDQUFBO0FBQ2pCLENBQUMsRUFWVywrQkFBK0IsYUFBL0IsK0JBQStCLEdBQS9CLCtCQUErQixRQVUxQztBQXFJRDs7Ozs7Ozs7R0FRRztBQUNVLFFBQUEsdUNBQXVDLEdBQWlELE1BQU0sQ0FBQyxNQUFNLENBQUM7SUFDakgsYUFBYSxFQUFFLEdBQUc7SUFDbEIsc0JBQXNCLEVBQUUsSUFBSTtJQUM1Qiw0QkFBNEIsRUFBRSxHQUFHO0lBQ2pDLG9CQUFvQixFQUFFLEdBQUc7SUFDekIsWUFBWSxFQUFFLCtZQUErWTtDQUM5WixDQUFDLENBQUM7QUFFSDs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztHQTRCRztBQUNVLFFBQUEsc0NBQXNDLEdBQWlELE1BQU0sQ0FBQyxNQUFNLENBQUM7SUFDaEgsTUFBTSxDQUFDLE1BQU0sQ0FBQztRQUNaLElBQUksRUFBRSxnQkFBZ0I7UUFDdEIsUUFBUSxFQUFFLENBQUM7UUFDWCxjQUFjLEVBQUUsUUFBQSx1Q0FBdUMsQ0FBQyxzQkFBc0I7UUFDOUUsWUFBWSxFQUFFLFFBQUEsdUNBQXVDLENBQUMsWUFBWTtLQUNuRSxDQUFDO0lBQ0YsTUFBTSxDQUFDLE1BQU0sQ0FBQztRQUNaLElBQUksRUFBRSx1Q0FBdUM7UUFDN0MsUUFBUSxFQUFFLENBQUM7UUFDWCxvQkFBb0IsRUFBRSx1Q0FBdUM7UUFDN0QsWUFBWSxFQUFFLHdUQUF3VDtLQUN2VSxDQUFDO0lBQ0YsTUFBTSxDQUFDLE1BQU0sQ0FBQztRQUNaLElBQUksRUFBRSw4QkFBOEI7UUFDcEMsUUFBUSxFQUFFLENBQUM7UUFDWCxvQkFBb0IsRUFBRSw4QkFBOEI7UUFDcEQsWUFBWSxFQUFFLE1BQU0sQ0FBQyxNQUFNLENBQUMsQ0FBQyxvQkFBb0IsQ0FBQyxDQUFzQjtRQUN4RSxZQUFZLEVBQUUseWJBQXliO0tBQ3hjLENBQUM7SUFDRixNQUFNLENBQUMsTUFBTSxDQUFDO1FBQ1osSUFBSSxFQUFFLHNDQUFzQztRQUM1QyxRQUFRLEVBQUUsQ0FBQztRQUNYLG9CQUFvQixFQUFFLHNDQUFzQztRQUM1RCxZQUFZLEVBQUUsMEtBQTBLO0tBQ3pMLENBQUM7SUFDRixNQUFNLENBQUMsTUFBTSxDQUFDO1FBQ1osSUFBSSxFQUFFLGtDQUFrQztRQUN4QyxRQUFRLEVBQUUsQ0FBQztRQUNYLG9CQUFvQixFQUFFLGtDQUFrQztRQUN4RCxZQUFZLEVBQUUsTUFBTSxDQUFDLE1BQU0sQ0FBQztZQUMxQixxQkFBcUI7WUFDckIsdUJBQXVCO1lBQ3ZCLG9CQUFvQjtZQUNwQiwyQkFBMkI7WUFDM0IsWUFBWTtZQUNaLHdCQUF3QjtZQUN4QiwwQkFBMEI7WUFDMUIsMkJBQTJCO1NBQzVCLENBQXNCO1FBQ3ZCLFlBQVksRUFBRSwrVUFBK1U7S0FDOVYsQ0FBQztDQUNILENBQUMsQ0FBQztBQUVIOzs7R0FHRztBQUNIO0lBQ0UsT0FBTyxRQUFBLHNDQUFzQyxDQUFDLE1BQU0sQ0FBQyxDQUFDLE9BQU8sRUFBRSxJQUFJLEVBQUUsRUFBRSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsT0FBTyxFQUFFLElBQUksQ0FBQyxRQUFRLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQztBQUMvRyxDQUFDO0FBRUQ7Ozs7OztHQU1HO0FBQ0gsMkNBQ0UsU0FBbUU7SUFFbkUsTUFBTSxLQUFLLEdBQUcsU0FBUyxJQUFJLEVBQUUsQ0FBQztJQUM5QixNQUFNLFNBQVMsR0FBRyxJQUFJLEdBQUcsQ0FBQyxRQUFBLHNDQUFzQyxDQUFDLEdBQUcsQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDLENBQUM7SUFDM0YsTUFBTSxjQUFjLEdBQUcsSUFBSSxHQUFHLENBQUMsUUFBQSxzQ0FBc0MsQ0FBQyxHQUFHLENBQUMsQ0FBQyxJQUFJLEVBQUUsRUFBRSxDQUFDLElBQUksQ0FBQyxRQUFRLENBQUMsQ0FBQyxDQUFDO0lBQ3BHLE1BQU0sV0FBVyxHQUFHLCtCQUErQixFQUFFLENBQUM7SUFDdEQsTUFBTSxTQUFTLEdBQXdDLEVBQUUsQ0FBQztJQUUxRCxLQUFLLE1BQU0sR0FBRyxJQUFJLEtBQUssRUFBRSxDQUFDO1FBQ3hCLE1BQU0sSUFBSSxHQUFHLE1BQU0sQ0FBQyxHQUFHLEVBQUUsSUFBSSxJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQzVDLElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUNWLE1BQU0sSUFBSSxLQUFLLENBQ2IsZ0lBQWdJLENBQ2pJLENBQUM7UUFDSixDQUFDO1FBQ0QsSUFBSSxTQUFTLENBQUMsR0FBRyxDQUFDLElBQUksQ0FBQyxFQUFFLENBQUM7WUFDeEIsTUFBTSxJQUFJLEtBQUssQ0FDYiwwREFBMEQsSUFBSSxvSUFBb0ksQ0FDbk0sQ0FBQztRQUNKLENBQUM7UUFDRCxNQUFNLFFBQVEsR0FBRyxHQUFHLEVBQUUsUUFBUSxDQUFDO1FBQy9CLElBQUksQ0FBQyxNQUFNLENBQUMsU0FBUyxDQUFDLFFBQVEsQ0FBQyxFQUFFLENBQUM7WUFDaEMsTUFBTSxJQUFJLEtBQUssQ0FDYiwwREFBMEQsSUFBSSw2Q0FBNkMsTUFBTSxDQUFDLFFBQVEsQ0FBQyxHQUFHLENBQy9ILENBQUM7UUFDSixDQUFDO1FBQ0QsSUFBSyxRQUFtQixJQUFJLFdBQVcsRUFBRSxDQUFDO1lBQ3hDLE1BQU0sSUFBSSxLQUFLLENBQ2IsMERBQTBELElBQUksZUFBZSxRQUFRLHdEQUF3RCxXQUFXLG9FQUFvRSxDQUM3TixDQUFDO1FBQ0osQ0FBQztRQUNELElBQUksY0FBYyxDQUFDLEdBQUcsQ0FBQyxRQUFrQixDQUFDLEVBQUUsQ0FBQztZQUMzQyxNQUFNLElBQUksS0FBSyxDQUNiLDBEQUEwRCxJQUFJLGVBQWUsUUFBUSxrQ0FBa0MsQ0FDeEgsQ0FBQztRQUNKLENBQUM7UUFFRCxNQUFNLE9BQU8sR0FBRyxHQUFHLEVBQUUsb0JBQW9CLEtBQUssU0FBUyxDQUFDLENBQUMsQ0FBQyxTQUFTLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxHQUFHLENBQUMsb0JBQW9CLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUM5RyxNQUFNLElBQUksR0FBRyxHQUFHLEVBQUUsY0FBYyxDQUFDO1FBQ2pDLElBQUksQ0FBQyxPQUFPLEtBQUssU0FBUyxDQUFDLEtBQUssQ0FBQyxJQUFJLEtBQUssU0FBUyxDQUFDLEVBQUUsQ0FBQztZQUNyRCxNQUFNLElBQUksS0FBSyxDQUNiLDBEQUEwRCxJQUFJLG1GQUFtRixDQUNsSixDQUFDO1FBQ0osQ0FBQztRQUNELElBQUksT0FBTyxLQUFLLFNBQVMsSUFBSSxDQUFDLE9BQU8sRUFBRSxDQUFDO1lBQ3RDLE1BQU0sSUFBSSxLQUFLLENBQ2IsMERBQTBELElBQUksd0NBQXdDLENBQ3ZHLENBQUM7UUFDSixDQUFDO1FBQ0QsSUFBSSxJQUFJLEtBQUssU0FBUyxFQUFFLENBQUM7WUFDdkIsTUFBTSxLQUFLLEdBQUcsTUFBTSxDQUFDLElBQUksQ0FBQyxDQUFDO1lBQzNCLElBQUksQ0FBQyxNQUFNLENBQUMsU0FBUyxDQUFDLEtBQUssQ0FBQyxJQUFJLEtBQUssSUFBSSxDQUFDLEVBQUUsQ0FBQztnQkFDM0MsTUFBTSxJQUFJLEtBQUssQ0FDYiwwREFBMEQsSUFBSSxvR0FBb0csTUFBTSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQ2xMLENBQUM7WUFDSixDQUFDO1lBQ0QsSUFBSSxLQUFLLEdBQUcsUUFBQSx1Q0FBdUMsQ0FBQyxzQkFBc0IsRUFBRSxDQUFDO2dCQUMzRSxNQUFNLElBQUksS0FBSyxDQUNiLDBEQUEwRCxJQUFJLHNCQUFzQixLQUFLLGlCQUFpQixRQUFBLHVDQUF1QyxDQUFDLGFBQWEsaUVBQWlFLFFBQUEsdUNBQXVDLENBQUMsc0JBQXNCLG1GQUFtRixDQUNsWCxDQUFDO1lBQ0osQ0FBQztRQUNILENBQUM7UUFFRCxTQUFTLENBQUMsR0FBRyxDQUFDLElBQUksQ0FBQyxDQUFDO1FBQ3BCLGNBQWMsQ0FBQyxHQUFHLENBQUMsUUFBa0IsQ0FBQyxDQUFDO1FBQ3ZDLFNBQVMsQ0FBQyxJQUFJLENBQUMsRUFBRSxHQUFHLEdBQUcsRUFBRSxJQUFJLEVBQUUsQ0FBQyxDQUFDO0lBQ25DLENBQUM7SUFFRCxPQUFPLFNBQVMsQ0FBQztBQUNuQixDQUFDO0FBRUQ7OztHQUdHO0FBQ0gsaUNBQ0UsU0FBbUUsRUFDbkUsWUFBb0I7SUFFcEIsTUFBTSxLQUFLLEdBQW1DLEVBQUUsQ0FBQztJQUNqRCxLQUFLLE1BQU0sSUFBSSxJQUFJLFFBQUEsc0NBQXNDLEVBQUUsQ0FBQztRQUMxRCxLQUFLLENBQUMsSUFBSSxDQUNSLElBQUksQ0FBQyxjQUFjLEtBQUssU0FBUztZQUMvQixDQUFDLENBQUMsYUFBYSxDQUFDLElBQUksQ0FBQyxJQUFJLEVBQUUsSUFBSSxDQUFDLFFBQVEsRUFBRSxJQUFJLENBQUMsY0FBYyxFQUFFLCtCQUErQixDQUFDLEtBQUssRUFBRSxZQUFZLENBQUM7WUFDbkgsQ0FBQyxDQUFDLGdCQUFnQixDQUNkLElBQUksQ0FBQyxJQUFJLEVBQ1QsSUFBSSxDQUFDLFFBQVEsRUFDYixJQUFJLENBQUMsb0JBQW9CLElBQUksSUFBSSxDQUFDLElBQUksRUFDdEMsK0JBQStCLENBQUMsS0FBSyxFQUNyQyxJQUFJLENBQUMsWUFBWSxFQUNqQixZQUFZLENBQ2IsQ0FDTixDQUFDO0lBQ0osQ0FBQztJQUNELEtBQUssTUFBTSxRQUFRLElBQUksaUNBQWlDLENBQUMsU0FBUyxDQUFDLEVBQUUsQ0FBQztRQUNwRSxNQUFNLE1BQU0sR0FBRyxRQUFRLENBQUMsTUFBTSxJQUFJLCtCQUErQixDQUFDLEtBQUssQ0FBQztRQUN4RSxLQUFLLENBQUMsSUFBSSxDQUNSLFFBQVEsQ0FBQyxjQUFjLEtBQUssU0FBUztZQUNuQyxDQUFDLENBQUMsYUFBYSxDQUFDLFFBQVEsQ0FBQyxJQUFJLEVBQUUsUUFBUSxDQUFDLFFBQVEsRUFBRSxRQUFRLENBQUMsY0FBYyxFQUFFLE1BQU0sRUFBRSxZQUFZLENBQUM7WUFDaEcsQ0FBQyxDQUFDLGdCQUFnQixDQUNkLFFBQVEsQ0FBQyxJQUFJLEVBQ2IsUUFBUSxDQUFDLFFBQVEsRUFDakIsUUFBUSxDQUFDLG9CQUE4QixFQUN2QyxNQUFNLEVBQ04sUUFBUSxDQUFDLFlBQVksRUFDckIsWUFBWSxDQUNiLENBQ04sQ0FBQztJQUNKLENBQUM7SUFDRCxPQUFPLEtBQUssQ0FBQztBQUNmLENBQUM7QUFFRCxTQUFTLGFBQWEsQ0FDcEIsSUFBWSxFQUNaLFFBQWdCLEVBQ2hCLEtBQWEsRUFDYixNQUF1QyxFQUN2QyxZQUFvQjtJQUVwQixPQUFPO1FBQ0wsSUFBSTtRQUNKLFFBQVE7UUFDUixNQUFNLEVBQUUsVUFBVSxDQUFDLE1BQU0sQ0FBQztRQUMxQixTQUFTLEVBQUU7WUFDVCxrQkFBa0IsRUFBRTtnQkFDbEIsS0FBSztnQkFDTCxnQkFBZ0IsRUFBRSxJQUFJO2dCQUN0QixnRUFBZ0U7Z0JBQ2hFLGtFQUFrRTtnQkFDbEUsb0VBQW9FO2dCQUNwRSxrRUFBa0U7Z0JBQ2xFLHFFQUFxRTtnQkFDckUsb0VBQW9FO2dCQUNwRSxtQkFBbUIsRUFBRSxRQUFBLHVDQUF1QyxDQUFDLGFBQWE7YUFDM0U7U0FDRjtRQUNELGdCQUFnQixFQUFFLFVBQVUsQ0FBQyxHQUFHLFlBQVksSUFBSSxJQUFJLENBQUMsV0FBVyxFQUFFLEVBQUUsQ0FBQztLQUN0RSxDQUFDO0FBQ0osQ0FBQztBQUVELFNBQVMsZ0JBQWdCLENBQ3ZCLElBQVksRUFDWixRQUFnQixFQUNoQixvQkFBNEIsRUFDNUIsTUFBdUMsRUFDdkMsWUFBMkMsRUFDM0MsWUFBb0I7SUFFcEIsd0VBQXdFO0lBQ3hFLDhFQUE4RTtJQUM5RSwrRUFBK0U7SUFDL0UsNEVBQTRFO0lBQzVFLCtFQUErRTtJQUMvRSxlQUFlO0lBQ2YsTUFBTSxjQUFjLEdBQUcsTUFBTSxLQUFLLCtCQUErQixDQUFDLEtBQUssQ0FBQyxDQUFDLENBQUMsRUFBRSxLQUFLLEVBQUUsRUFBRSxFQUFFLENBQUMsQ0FBQyxDQUFDLEVBQUUsSUFBSSxFQUFFLEVBQUUsRUFBRSxDQUFDO0lBQ3ZHLE1BQU0sU0FBUyxHQUFHLENBQUMsWUFBWSxJQUFJLEVBQUUsQ0FBQyxDQUFDLEdBQUcsQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsQ0FBQyxFQUFFLElBQUksRUFBRSxJQUFJLEVBQUUsV0FBVyxFQUFFLEVBQUUsS0FBSyxFQUFFLEVBQUUsRUFBRSxFQUFFLENBQUMsQ0FBQyxDQUFDO0lBQ25HLE9BQU87UUFDTCxJQUFJO1FBQ0osUUFBUTtRQUNSLGNBQWM7UUFDZCxTQUFTLEVBQUU7WUFDVCx5QkFBeUIsRUFBRTtnQkFDekIsVUFBVSxFQUFFLEtBQUs7Z0JBQ2pCLElBQUksRUFBRSxvQkFBb0I7Z0JBQzFCLEdBQUcsQ0FBQyxTQUFTLENBQUMsTUFBTSxHQUFHLENBQUMsQ0FBQyxDQUFDLENBQUMsRUFBRSxtQkFBbUIsRUFBRSxTQUFTLEVBQUUsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO2FBQ3BFO1NBQ0Y7UUFDRCxnQkFBZ0IsRUFBRSxVQUFVLENBQUMsR0FBRyxZQUFZLElBQUksSUFBSSxDQUFDLFdBQVcsRUFBRSxFQUFFLENBQUM7S0FDdEUsQ0FBQztBQUNKLENBQUM7QUFFRCxTQUFTLFVBQVUsQ0FBQyxNQUF1QztJQUN6RCxPQUFPLE1BQU0sS0FBSywrQkFBK0IsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLEVBQUUsS0FBSyxFQUFFLEVBQUUsRUFBRSxDQUFDLENBQUMsQ0FBQyxFQUFFLEtBQUssRUFBRSxFQUFFLEVBQUUsQ0FBQztBQUMxRixDQUFDO0FBRUQsU0FBUyxVQUFVLENBQUMsVUFBa0I7SUFDcEMsT0FBTztRQUNMLHdCQUF3QixFQUFFLElBQUk7UUFDOUIsVUFBVSxFQUFFLHFCQUFxQixDQUFDLFVBQVUsQ0FBQztRQUM3QyxzQkFBc0IsRUFBRSxJQUFJO0tBQzdCLENBQUM7QUFDSixDQUFDO0FBRUQ7OztHQUdHO0FBQ0gsK0JBQXNDLEtBQWE7SUFDakQsTUFBTSxTQUFTLEdBQUcsTUFBTSxDQUFDLEtBQUssSUFBSSxFQUFFLENBQUMsQ0FBQyxPQUFPLENBQUMsaUJBQWlCLEVBQUUsRUFBRSxDQUFDLENBQUM7SUFDckUsT0FBTyxTQUFTLENBQUMsS0FBSyxDQUFDLENBQUMsRUFBRSxHQUFHLENBQUMsSUFBSSw2QkFBNkIsQ0FBQztBQUNsRSxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHR5cGUgKiBhcyB3YWZ2MiBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXdhZnYyXCI7XG5cbi8qKlxuICogVGhlIGFjdGlvbiBhIHByb3RlY3RlZCBwdWJsaWMgQVBJIHJ1bGUgdGFrZXMgd2hlbiBpdHMgc3RhdGVtZW50IG1hdGNoZXMuXG4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBY3Rpb24ge1xuICAvKipcbiAgICogUmVmdXNlIHRoZSByZXF1ZXN0IGF0IHRoZSBlZGdlLlxuICAgKi9cbiAgQkxPQ0sgPSBcIkJMT0NLXCIsXG4gIC8qKlxuICAgKiBDb3VudCB0aGUgcmVxdWVzdCBhbmQgbGV0IGl0IHRocm91Z2gsIHNvIGl0cyBkZWNpc2lvbiBpcyBvYnNlcnZhYmxlIGluIHRoZVxuICAgKiB3ZWIgQUNMJ3Mgc2FtcGxlZCByZXF1ZXN0cyBhbmQgaXRzIG1ldHJpYyBiZWZvcmUgYW55dGhpbmcgYmxvY2tzLlxuICAgKi9cbiAgQ09VTlQgPSBcIkNPVU5UXCIsXG59XG5cbi8qKlxuICogT25lIGFwcGxpY2F0aW9uLXNwZWNpZmljIHJ1bGUgYWRkZWQgb24gdG9wIG9mIHRoZSBzaGlwcGVkIGJhc2VsaW5lLlxuICpcbiAqIEFuIGFkZGl0aW9uIGlzIHN0cmljdGx5IGFkZGl0aXZlOiBpdCBjYW5ub3QgcmVuYW1lLCByZS1wcmlvcml0aXNlLCByZXBsYWNlIG9yXG4gKiByZW1vdmUgYSBiYXNlbGluZSBydWxlLCBhbmQgaXQgY2Fubm90IHRpZ2h0ZW4gdGhlIGJhc2VsaW5lJ3MgcGVyLUlQIGNhcCBiZWxvd1xuICogdGhlIGxlZ2l0aW1hdGUtam91cm5leSBidWRnZXQuIEEgY29uc3VtZXIgdGhhdCBuZWVkcyBhIGRpZmZlcmVudCBiYXNlbGluZVxuICogZ3Jvd3MgdGhlIGNvbnRyYWN0IGluc3RlYWQgb2YgcmVhY2hpbmcgcGFzdCBpdC5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWRkaXRpb24ge1xuICAvKipcbiAgICogUnVsZSBuYW1lLCB1bmlxdWUgd2l0aGluIHRoZSB3ZWIgQUNMIGFuZCBkaXN0aW5jdCBmcm9tIGV2ZXJ5IGJhc2VsaW5lIHJ1bGUuXG4gICAqL1xuICByZWFkb25seSBuYW1lOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFJ1bGUgcHJpb3JpdHkuIE11c3QgYmUgZ3JlYXRlciB0aGFuIHRoZSBoaWdoZXN0IGJhc2VsaW5lIHByaW9yaXR5LCBzbyBub1xuICAgKiBhZGRpdGlvbiBjYW4gYmUgZXZhbHVhdGVkIGFoZWFkIG9mIHRoZSBzaGlwcGVkIGJhc2VsaW5lLlxuICAgKi9cbiAgcmVhZG9ubHkgcHJpb3JpdHk6IG51bWJlcjtcblxuICAvKipcbiAgICogQWN0aW9uIHRha2VuIHdoZW4gdGhpcyBydWxlIG1hdGNoZXMuXG4gICAqIEBkZWZhdWx0IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBY3Rpb24uQkxPQ0tcbiAgICovXG4gIHJlYWRvbmx5IGFjdGlvbj86IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBY3Rpb247XG5cbiAgLyoqXG4gICAqIEFXUyBtYW5hZ2VkIHJ1bGUgZ3JvdXAgbmFtZSAodmVuZG9yIGBBV1NgKSB0byBldmFsdWF0ZS5cbiAgICpcbiAgICogRXhhY3RseSBvbmUgb2YgYG1hbmFnZWRSdWxlR3JvdXBOYW1lYCBhbmQgYHJhdGVMaW1pdFBlcklwYCBpcyByZXF1aXJlZC5cbiAgICovXG4gIHJlYWRvbmx5IG1hbmFnZWRSdWxlR3JvdXBOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBQZXItSVAgcmF0ZSBjYXAgZm9yIHRoZSBydWxlLCBpbiByZXF1ZXN0cyBwZXIgZXZhbHVhdGlvbiB3aW5kb3cg4oCUXG4gICAqIGBKb3VybmV5QnVkZ2V0KCkud2luZG93U2Vjb25kc2AsIHRoZSB3aW5kb3cgdGhlIGNvbnN0cnVjdCBzZXRzIGFzIHRoZVxuICAgKiBzdGF0ZW1lbnQncyBgRXZhbHVhdGlvbldpbmRvd1NlY2AgKGEgV0FGdjIgcmF0ZS1iYXNlZCBzdGF0ZW1lbnQncyB3aW5kb3c7XG4gICAqIHRoZSB3ZWIgQUNMIGNhcnJpZXMgbm9uZSBvZiBpdHMgb3duKS5cbiAgICpcbiAgICogTXVzdCBub3QgYmUgdGlnaHRlciB0aGFuIHRoZSBzaGlwcGVkIGJhc2VsaW5lJ3MgY2FwOiBhIGNhcCBiZWxvdyB0aGVcbiAgICogbGVnaXRpbWF0ZS1qb3VybmV5IGJ1ZGdldCByZWZ1c2VzIHRoZSBhcHBsaWNhdGlvbidzIG93biBjbGllbnRzIChhXG4gICAqIHNlbGYtRG9TKSwgd2hpY2ggaXMgd2hhdCB0aGUgTTIgZXZpZGVuY2UgcmVjb3JkZWQuXG4gICAqXG4gICAqIEV4YWN0bHkgb25lIG9mIGBtYW5hZ2VkUnVsZUdyb3VwTmFtZWAgYW5kIGByYXRlTGltaXRQZXJJcGAgaXMgcmVxdWlyZWQuXG4gICAqL1xuICByZWFkb25seSByYXRlTGltaXRQZXJJcD86IG51bWJlcjtcblxuICAvKipcbiAgICogTWFuYWdlZCBydWxlIGdyb3VwIHJ1bGVzIHRoYXQgY291bnQgaW5zdGVhZCBvZiB0YWtpbmcgdGhlIGdyb3VwJ3Mgb3duXG4gICAqIGFjdGlvbiwgc28gdGhlIGdyb3VwIG9ic2VydmVzIGEgY2xpZW50IHRoaXMgYXBwbGljYXRpb24gbGVnaXRpbWF0ZWx5XG4gICAqIHNlcnZlcyBiZWZvcmUgaXQgcmVmdXNlcyBvbmUuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgY291bnRlZFJ1bGVzPzogc3RyaW5nW107XG59XG5cbi8qKlxuICogT25lIHJ1bGUgb2YgdGhlIHNoaXBwZWQgYmFzZWxpbmUuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UHJvdGVjdGVkQXBpQmFzZWxpbmVSdWxlIHtcbiAgLyoqXG4gICAqIFJ1bGUgbmFtZSBpbnNpZGUgdGhlIHdlYiBBQ0wuXG4gICAqL1xuICByZWFkb25seSBuYW1lOiBzdHJpbmc7XG4gIC8qKlxuICAgKiBFdmFsdWF0aW9uIHByaW9yaXR5LCBhc2NlbmRpbmcgZnJvbSB6ZXJvLlxuICAgKi9cbiAgcmVhZG9ubHkgcHJpb3JpdHk6IG51bWJlcjtcbiAgLyoqXG4gICAqIEFXUyBtYW5hZ2VkIHJ1bGUgZ3JvdXAgbmFtZSwgd2hlbiB0aGUgYmFzZWxpbmUgcnVsZSBpcyBhIG1hbmFnZWQgZ3JvdXAuXG4gICAqL1xuICByZWFkb25seSBtYW5hZ2VkUnVsZUdyb3VwTmFtZT86IHN0cmluZztcbiAgLyoqXG4gICAqIFBlci1JUCBjYXAgaW4gcmVxdWVzdHMgcGVyIGZpdmUtbWludXRlIHdpbmRvdywgd2hlbiB0aGUgcnVsZSBpcyByYXRlLWJhc2VkLlxuICAgKi9cbiAgcmVhZG9ubHkgcmF0ZUxpbWl0UGVySXA/OiBudW1iZXI7XG4gIC8qKlxuICAgKiBNYW5hZ2VkIHJ1bGUgZ3JvdXAgcnVsZXMgb3ZlcnJpZGRlbiB0byBjb3VudC5cbiAgICovXG4gIHJlYWRvbmx5IGNvdW50ZWRSdWxlcz86IHJlYWRvbmx5IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBUaGUgcmVjb3JkIHRoaXMgcnVsZSBjb21lcyBmcm9tOiB0aGUgTTIgZXZpZGVuY2UgdGhhdCBuYW1lcyBvciBvYnNlcnZlcyBpdC5cbiAgICpcbiAgICogRXZlcnkgYmFzZWxpbmUgcnVsZSBjYXJyaWVzIG9uZSwgYW5kIGEgY29udHJvbCBhc3NlcnRzIGl0OiBhIHJ1bGUgd2l0aCBub1xuICAgKiByZWNvcmQgaXMgYSBydWxlIHNvbWVvbmUgaW52ZW50ZWQsIG5vdCBvbmUgdGhlIGV2aWRlbmNlIHJlcXVpcmVzLlxuICAgKi9cbiAgcmVhZG9ubHkgc291cmNlUmVjb3JkOiBzdHJpbmc7XG59XG5cbi8qKlxuICogVGhlIGxlZ2l0aW1hdGUtam91cm5leSBidWRnZXQgdGhlIHNoaXBwZWQgYmFzZWxpbmUgaXMgc2l6ZWQgdG8uXG4gKlxuICogVGhlIGJhc2VsaW5lJ3MgcGVyLUlQIGNhcCBpcyB0aGUgYm91bmQgb24gYSBmbG9vZC4gSXQgaXMgZGVsaWJlcmF0ZWx5IGZhclxuICogYWJvdmUgd2hhdCBhIGxlZ2l0aW1hdGUgam91cm5leSBzcGVuZHMsIGJlY2F1c2UgYSBjYXAgdGlnaHQgZW5vdWdoIHRvIHNoYXBlIGFcbiAqIHNlc3Npb24gcmVmdXNlcyB0aGUgYXBwbGljYXRpb24ncyBvd24gdXNlcnMgYW5kIGRyaXZlcnMg4oCUIHRoZSBzZWxmLURvUyB0aGVcbiAqIE0yIGV2aWRlbmNlIHJlY29yZGVkLiBBbiBhZGRpdGlvbiB0aGVyZWZvcmUgY2Fubm90IHRpZ2h0ZW4gaXQuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UHJvdGVjdGVkQXBpTGVnaXRpbWF0ZUpvdXJuZXlCdWRnZXQge1xuICAvKipcbiAgICogVGhlIGV2YWx1YXRpb24gd2luZG93IG9mIGEgV0FGdjIgcmF0ZS1iYXNlZCBzdGF0ZW1lbnQsIGluIHNlY29uZHMuXG4gICAqL1xuICByZWFkb25seSB3aW5kb3dTZWNvbmRzOiBudW1iZXI7XG4gIC8qKlxuICAgKiBSZXF1ZXN0cyBvbmUgSVAgbWF5IHNlbmQgaW5zaWRlIG9uZSB3aW5kb3cgYmVmb3JlIHRoZSBiYXNlbGluZSByYXRlIHJ1bGVcbiAgICogYmxvY2tzIGl0LlxuICAgKi9cbiAgcmVhZG9ubHkgcmVxdWVzdHNQZXJXaW5kb3dQZXJJcDogbnVtYmVyO1xuICAvKipcbiAgICogVGhlIG90aGVyIGhhbGYgb2YgdGhlIHJlY29yZGVkIGJ1ZGdldDogdGhlIEFQSSBzdGFnZSdzIG93biByZXF1ZXN0LXJhdGVcbiAgICogYm91bmQsIGluIHJlcXVlc3RzIHBlciBzZWNvbmQsIGFzIHRoZSBNMiByZWNvcmQgZW5jb2RlcyBpdC5cbiAgICpcbiAgICogVGhlIE0yIHJlY29yZCBwdXRzIHRoaXMgYm91bmQgb24gdGhlIHN0YWdlIOKAlCBcInRoZSByZXF1ZXN0LXJhdGUgYm91bmQgb24gdGhlXG4gICAqIGNvbnRyb2wgcGxhbmUncyBvd24gZW50cnkgaXMgdGhlIHN0YWdlJ3MgdGhyb3R0bGluZyBzZXR0aW5nIHJhdGhlciB0aGFuIGFcbiAgICogV2ViQUNMIHJ1bGVcIiDigJQgYmVjYXVzZSBBV1MgV0FGdjIgY2Fubm90IGFzc29jaWF0ZSB3aXRoIGFuIEFQSSBHYXRld2F5IHYyXG4gICAqIEhUVFAgQVBJIHN0YWdlLiBUaGUgc3RhZ2UgYmVsb25ncyB0byB0aGUgYXBwbGljYXRpb24sIHNvIHRoZSBjb25zdHJ1Y3QgZG9lc1xuICAgKiBub3QgaW1wb3NlIGl0OyBpdCBpcyByZWNvcmRlZCBoZXJlIHNvIHRoZSBidWRnZXQgaXMgcmVhZCBpbiBvbmUgcGxhY2UgYW5kIGFuXG4gICAqIGFwcGxpY2F0aW9uIHRoYXQgc2V0cyBpdHMgc3RhZ2UgdGhyb3R0bGUgcmVhZHMgdGhlIHNhbWUgZmlndXJlIHRoZSBldmlkZW5jZVxuICAgKiBkb2VzLlxuICAgKi9cbiAgcmVhZG9ubHkgc3RhZ2VUaHJvdHRsaW5nUmF0ZVBlclNlY29uZDogbnVtYmVyO1xuICAvKipcbiAgICogVGhlIHN0YWdlJ3MgYnVyc3QgYm91bmQgYmVzaWRlIGBzdGFnZVRocm90dGxpbmdSYXRlUGVyU2Vjb25kYC5cbiAgICovXG4gIHJlYWRvbmx5IHN0YWdlVGhyb3R0bGluZ0J1cnN0OiBudW1iZXI7XG4gIC8qKlxuICAgKiBUaGUgcmVjb3JkIHRoaXMgYnVkZ2V0IGNvbWVzIGZyb20uXG4gICAqL1xuICByZWFkb25seSBzb3VyY2VSZWNvcmQ6IHN0cmluZztcbn1cblxuLyoqXG4gKiBUaGUgYmFzZWxpbmUncyBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0OiAyMDAwIHJlcXVlc3RzIHBlciBJUCBwZXJcbiAqIGZpdmUtbWludXRlIHdpbmRvdy5cbiAqXG4gKiBTb3VyY2U6IHRoZSBNMiBlZGdlIEFDTCBhcyBidWlsdCBhbmQgb2JzZXJ2ZWQg4oCUIGBjcmVhdGVFZGdlV2ViQWNsYCBpblxuICogdGhlb3J5Y2xvdWQtYWkgYGluZnJhL2xpYi9zZWN1cml0eS1jb250cm9scy5qc2AgKGByYXRlQmFzZWRTdGF0ZW1lbnQubGltaXQgPVxuICogMjAwMGAsIGBhZ2dyZWdhdGVLZXlUeXBlOiBJUGApLCB3aG9zZSBvd24gY29tbWVudCBzdGF0ZXMgdGhlIGludGVudDogYSBjYXBcbiAqIHRpZ2h0IGVub3VnaCB0byBzaGFwZSBhIHBvcnRhbCBzZXNzaW9uIHdvdWxkIGJlIGEgc2VsZi1Eb1MuXG4gKi9cbmV4cG9ydCBjb25zdCBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQ6IEFwcFRoZW9yeVByb3RlY3RlZEFwaUxlZ2l0aW1hdGVKb3VybmV5QnVkZ2V0ID0gT2JqZWN0LmZyZWV6ZSh7XG4gIHdpbmRvd1NlY29uZHM6IDMwMCxcbiAgcmVxdWVzdHNQZXJXaW5kb3dQZXJJcDogMjAwMCxcbiAgc3RhZ2VUaHJvdHRsaW5nUmF0ZVBlclNlY29uZDogMzAwLFxuICBzdGFnZVRocm90dGxpbmdCdXJzdDogNjAwLFxuICBzb3VyY2VSZWNvcmQ6IFwiTTItVENBL1RIRS0zNzU5IE9CUy1CNS9UQ0EtUDMtYWRqYWNlbnQ6IHRoZSBlZGdlIHJhdGUgY2FwIGFuZCB0aGUgc3RhZ2UgdGhyb3R0bGluZyBidWRnZXQsIHRoZW9yeWNsb3VkLWFpIGluZnJhL2xpYi9zZWN1cml0eS1jb250cm9scy5qcyAoY3JlYXRlRWRnZVdlYkFjbCByYXRlQmFzZWRTdGF0ZW1lbnQgbGltaXQgMjAwMCAvIDUtbWludXRlIHdpbmRvdzsgQ09OVFJPTF9QTEFORV9USFJPVFRMSU5HX1JBVEVfTElNSVQgMzAwLCBDT05UUk9MX1BMQU5FX1RIUk9UVExJTkdfQlVSU1RfTElNSVQgNjAwKTsgdGhlIHZhbHVlcyBhcmUgZGVsaWJlcmF0ZWx5IGdlbmVyb3VzIGJlY2F1c2UgYSBjYXAgdGlnaHQgZW5vdWdoIHRvIHNoYXBlIGEgcG9ydGFsIHNlc3Npb24gd291bGQgYmUgYSBzZWxmLURvU1wiLFxufSk7XG5cbi8qKlxuICogVGhlIHJ1bGUgc2V0IGV2ZXJ5IHByb3RlY3RlZCBwdWJsaWMgQVBJIHNoaXBzLCBpbiBldmFsdWF0aW9uIG9yZGVyLlxuICpcbiAqIFNvdXJjZSByZWNvcmQgcGVyIHJ1bGUgKE0yLCB3YXZlIGB3YXZlX3QyX2ZhX2Z3XzIwMjYxMjA2YCwgYFRIRS0zNzU5YCk6XG4gKlxuICogLSBgUmF0ZUxpbWl0UGVySXBgIGFuZCB0aGUgZm91ciBtYW5hZ2VkIGdyb3VwcyBhcmUgdGhlIGVkZ2Ugd2ViIEFDTCBhc1xuICogICB0aGVvcnljbG91ZC1haSBidWlsdCBpdCAoYGNyZWF0ZUVkZ2VXZWJBY2xgLFxuICogICBgaW5mcmEvbGliL3NlY3VyaXR5LWNvbnRyb2xzLmpzYCkg4oCUIHRoZSBjb21wbGV0ZSBzaGFwZSB0aGUgMjAyNi0xMi0xNyBsYWJcbiAqICAgZGVwbG95IGZvdW5kIHRoZSBvdGhlciB0d28gYXBwbGljYXRpb25zIGhhZCBlYWNoIGdvdCBhIGRpZmZlcmVudCBzdWJzZXQgb2ZcbiAqICAgKGBmYWN0b3J5LXJlY2VpcHRzL3dhdmVzLzIwMjYtMTItMDYtcmVtZWRpYXRpb24td2F2ZS9sYWItZGVwbG95LTIwMjYxMjE3L1JFQURNRS5tZGApLlxuICogLSBUaGUgbWFuYWdlZCBydWxlIGdyb3VwcyBjYXJyeSBgb3ZlcnJpZGVBY3Rpb246IG5vbmVgLCB3aGljaCBpbiBXQUZcbiAqICAgc2VtYW50aWNzIG1lYW5zIHRoZSBncm91cCdzIG93biBCbG9jayBhY3Rpb25zIGFwcGx5LiBUaGF0IGlzIHRoZSByZWNvcmRlZFxuICogICBXQUYgZmluZGluZyBvZiB0aGUgc2FtZSBsYWIgcmVjZWlwdDogdGhlIEFDTCdzIGNvbW1lbnQgY2xhaW1lZCBmb3VyIGdyb3Vwc1xuICogICBpbiBDb3VudCwgdGhlIGdyb3VwcyB3ZXJlIGluIEJsb2NrLCBhbmQgdGhlIGZyb250J3MgbGVnaXRpbWF0ZSBhdXRvbWF0aW9uXG4gKiAgIGNsaWVudHMgd2VyZSByZWZ1c2VkLiBUaGUgQ291bnQgb3ZlcnJpZGVzIGJlbG93IGFyZSB0aGUgcmVtZWR5IHRoYXQgcmVjZWlwdFxuICogICBuYW1lcyDigJQgXCJDb3VudCBvdmVycmlkZXMgb24gdGhlIGF1dG9tYXRpb24tYWZmZWN0aW5nIHJ1bGVzLCBvYnNlcnZlZCB0aHJvdWdoXG4gKiAgIHRoZSBXQUYncyBkZWNpc2lvbnMgYmVmb3JlIGFueXRoaW5nIGlzIGZsaXBwZWQgYmFja1wiLiBBdXRoZW9yeSdzIHJ1blxuICogICAoYCM2ODlgLCBcImVpZ2h0IEJvdCBDb250cm9sIGNhdGVnb3JpZXMgY291bnRpbmdcIikgYW5kIFRoZW9yeU1DUCdzIChgIzEyNjlgLFxuICogICBcInRoZSBlaWdodCBDb3VudCBvdmVycmlkZXNcIikgbGFuZGVkIHRoZSBzYW1lIGVpZ2h0IEJvdCBDb250cm9sIGNhdGVnb3JpZXMuXG4gKiAtIGBBV1NNYW5hZ2VkUnVsZXNDb21tb25SdWxlU2V0YCBhbHNvIGNvdW50cyBgTm9Vc2VyQWdlbnRfSEVBREVSYCwgdGhlIHJ1bGVcbiAqICAgdGhlIHNhbWUgcmVjZWlwdCByZWNvcmRzIHRoZSBwcm9vZidzIG93biBgbm9kZWAgY2xpZW50IG1lZXRpbmdcbiAqICAgKFwidGhlIGNvbW1vbiBydWxlIHNldCdzIGBOb1VzZXJBZ2VudF9IRUFERVJgIHdhcyBjb25maXJtZWQgQmxvY2sgaW4gdGhlIHNhbWVcbiAqICAgd2F5LCBhbmQgaXMgdGhlIHJ1bGUgdGhpcyByZXBvc2l0b3J5J3Mgb3duIG5vLXVzZXItYWdlbnQgcmVxdWVzdCBtZXRcIikuXG4gKiAgIFRoYXQgb3ZlcnJpZGUgaXMgaW4gdGhlIGNvbXBsZXRlIHNoYXBlIGFzIGJ1aWx0OyBpdCBpcyBicm9hZGVyIHRoYW4gdGhlXG4gKiAgIGVpZ2h0LWNhdGVnb3J5IHNldCB0aGUgcmVjZWlwdHMgbmFtZSwgYW5kIGl0IGlzIG5hbWVkIGhlcmUgYXMgc3VjaC5cbiAqXG4gKiBBIGJhc2VsaW5lIHJ1bGUgaXMgbm90IGEgY29uc3VtZXIgY2hvaWNlOiB0aGVyZSBpcyBubyBwcm9wIHRoYXQgcmVtb3ZlcyxcbiAqIHJlbmFtZXMgb3IgcmUtcHJpb3JpdGlzZXMgb25lLlxuICovXG5leHBvcnQgY29uc3QgQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX1JVTEVfQkFTRUxJTkU6IHJlYWRvbmx5IEFwcFRoZW9yeVByb3RlY3RlZEFwaUJhc2VsaW5lUnVsZVtdID0gT2JqZWN0LmZyZWV6ZShbXG4gIE9iamVjdC5mcmVlemUoe1xuICAgIG5hbWU6IFwiUmF0ZUxpbWl0UGVySXBcIixcbiAgICBwcmlvcml0eTogMCxcbiAgICByYXRlTGltaXRQZXJJcDogQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VULnJlcXVlc3RzUGVyV2luZG93UGVySXAsXG4gICAgc291cmNlUmVjb3JkOiBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQuc291cmNlUmVjb3JkLFxuICB9KSxcbiAgT2JqZWN0LmZyZWV6ZSh7XG4gICAgbmFtZTogXCJBV1NNYW5hZ2VkUnVsZXNBbWF6b25JcFJlcHV0YXRpb25MaXN0XCIsXG4gICAgcHJpb3JpdHk6IDEsXG4gICAgbWFuYWdlZFJ1bGVHcm91cE5hbWU6IFwiQVdTTWFuYWdlZFJ1bGVzQW1hem9uSXBSZXB1dGF0aW9uTGlzdFwiLFxuICAgIHNvdXJjZVJlY29yZDogXCJNMi1UQ0EvVEhFLTM3NTkgT0JTLUI1OiB0aGUgZWRnZSB3ZWIgQUNMIGFzIGJ1aWx0LCB0aGVvcnljbG91ZC1haSBpbmZyYS9saWIvc2VjdXJpdHktY29udHJvbHMuanMgY3JlYXRlRWRnZVdlYkFjbCBtYW5hZ2VkUnVsZSgnQVdTTWFuYWdlZFJ1bGVzQW1hem9uSXBSZXB1dGF0aW9uTGlzdCcsIDEpOyBvbmUgb2YgdGhlIGZvdXIgbWFuYWdlZCBncm91cHMgb2YgdGhlIGNvbXBsZXRlIHNoYXBlIHRoZSBsYWIgZGVwbG95IG9mIDIwMjYtMTItMTcgZm91bmQgdGhlIG90aGVyIHR3byBhcHBsaWNhdGlvbnMgaGFkIGVhY2ggZ290IGEgc3Vic2V0IG9mXCIsXG4gIH0pLFxuICBPYmplY3QuZnJlZXplKHtcbiAgICBuYW1lOiBcIkFXU01hbmFnZWRSdWxlc0NvbW1vblJ1bGVTZXRcIixcbiAgICBwcmlvcml0eTogMixcbiAgICBtYW5hZ2VkUnVsZUdyb3VwTmFtZTogXCJBV1NNYW5hZ2VkUnVsZXNDb21tb25SdWxlU2V0XCIsXG4gICAgY291bnRlZFJ1bGVzOiBPYmplY3QuZnJlZXplKFtcIk5vVXNlckFnZW50X0hFQURFUlwiXSkgYXMgcmVhZG9ubHkgc3RyaW5nW10sXG4gICAgc291cmNlUmVjb3JkOiBcIk0yLVRDQS9USEUtMzc1OSBPQlMtQjUgZm9yIHRoZSBncm91cCAoY3JlYXRlRWRnZVdlYkFjbCBtYW5hZ2VkUnVsZSgnQVdTTWFuYWdlZFJ1bGVzQ29tbW9uUnVsZVNldCcsIDIpKTsgdGhlIE5vVXNlckFnZW50X0hFQURFUiBjb3VudCBvdmVycmlkZSBpcyB0aGUgcmVjb3JkZWQgV0FGIGZpbmRpbmcgb2YgdGhlIDIwMjYtMTItMTcgbGFiIGRlcGxveSAoZmFjdG9yeS1yZWNlaXB0cyBsYWItZGVwbG95LTIwMjYxMjE3L1JFQURNRS5tZDogdGhlIGNvbW1vbiBydWxlIHNldCdzIE5vVXNlckFnZW50X0hFQURFUiB3YXMgY29uZmlybWVkIEJsb2NrLCBhbmQgaXMgdGhlIHJ1bGUgdGhlIHByb29mJ3Mgb3duIG5vLXVzZXItYWdlbnQgcmVxdWVzdCBtZXQpIGFuZCBpcyBpbiB0aGUgY29tcGxldGUgc2hhcGUgYXMgYnVpbHQgKEVER0VfV0FGX0NPVU5URURfTUFOQUdFRF9SVUxFUylcIixcbiAgfSksXG4gIE9iamVjdC5mcmVlemUoe1xuICAgIG5hbWU6IFwiQVdTTWFuYWdlZFJ1bGVzS25vd25CYWRJbnB1dHNSdWxlU2V0XCIsXG4gICAgcHJpb3JpdHk6IDMsXG4gICAgbWFuYWdlZFJ1bGVHcm91cE5hbWU6IFwiQVdTTWFuYWdlZFJ1bGVzS25vd25CYWRJbnB1dHNSdWxlU2V0XCIsXG4gICAgc291cmNlUmVjb3JkOiBcIk0yLVRDQS9USEUtMzc1OSBPQlMtQjU6IHRoZSBlZGdlIHdlYiBBQ0wgYXMgYnVpbHQsIHRoZW9yeWNsb3VkLWFpIGluZnJhL2xpYi9zZWN1cml0eS1jb250cm9scy5qcyBjcmVhdGVFZGdlV2ViQWNsIG1hbmFnZWRSdWxlKCdBV1NNYW5hZ2VkUnVsZXNLbm93bkJhZElucHV0c1J1bGVTZXQnLCAzKVwiLFxuICB9KSxcbiAgT2JqZWN0LmZyZWV6ZSh7XG4gICAgbmFtZTogXCJBV1NNYW5hZ2VkUnVsZXNCb3RDb250cm9sUnVsZVNldFwiLFxuICAgIHByaW9yaXR5OiA0LFxuICAgIG1hbmFnZWRSdWxlR3JvdXBOYW1lOiBcIkFXU01hbmFnZWRSdWxlc0JvdENvbnRyb2xSdWxlU2V0XCIsXG4gICAgY291bnRlZFJ1bGVzOiBPYmplY3QuZnJlZXplKFtcbiAgICAgIFwiQ2F0ZWdvcnlIdHRwTGlicmFyeVwiLFxuICAgICAgXCJDYXRlZ29yeU1pc2NlbGxhbmVvdXNcIixcbiAgICAgIFwiQ2F0ZWdvcnlNb25pdG9yaW5nXCIsXG4gICAgICBcIkNhdGVnb3J5U2NyYXBpbmdGcmFtZXdvcmtcIixcbiAgICAgIFwiQ2F0ZWdvcnlBSVwiLFxuICAgICAgXCJTaWduYWxBdXRvbWF0ZWRCcm93c2VyXCIsXG4gICAgICBcIlNpZ25hbEtub3duQm90RGF0YUNlbnRlclwiLFxuICAgICAgXCJTaWduYWxOb25Ccm93c2VyVXNlckFnZW50XCIsXG4gICAgXSkgYXMgcmVhZG9ubHkgc3RyaW5nW10sXG4gICAgc291cmNlUmVjb3JkOiBcIk0yLVRDQS9USEUtMzc1OSBPQlMtQjUgZm9yIHRoZSBncm91cCAoY3JlYXRlRWRnZVdlYkFjbCBtYW5hZ2VkUnVsZSgnQVdTTWFuYWdlZFJ1bGVzQm90Q29udHJvbFJ1bGVTZXQnLCA0KSk7IHRoZSBlaWdodCBDb3VudCBjYXRlZ29yaWVzIGFyZSB3aGF0IHRoZSAyMDI2LTEyLTE3IGxhYiByZWNlaXB0IHJlY29yZHMgYXMgdGhlIHJlbWVkeSBmb3IgaXRzIFdBRiBmaW5kaW5nIGFuZCBhcyBsYW5kZWQgYnkgQXV0aGVvcnkgKCM2ODksIGVpZ2h0IEJvdCBDb250cm9sIGNhdGVnb3JpZXMgY291bnRpbmcpIGFuZCBUaGVvcnlNQ1AgKCMxMjY5LCB0aGUgZWlnaHQgQ291bnQgb3ZlcnJpZGVzKVwiLFxuICB9KSxcbl0pO1xuXG4vKipcbiAqIFRoZSBoaWdoZXN0IHByaW9yaXR5IGFueSBiYXNlbGluZSBydWxlIG9jY3VwaWVzLiBBbiBhZGRpdGlvbiBtdXN0IHNvcnQgYWZ0ZXJcbiAqIGl0LlxuICovXG5leHBvcnQgZnVuY3Rpb24gcHJvdGVjdGVkQXBpQmFzZWxpbmVNYXhQcmlvcml0eSgpOiBudW1iZXIge1xuICByZXR1cm4gQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX1JVTEVfQkFTRUxJTkUucmVkdWNlKChoaWdoZXN0LCBydWxlKSA9PiBNYXRoLm1heChoaWdoZXN0LCBydWxlLnByaW9yaXR5KSwgMCk7XG59XG5cbi8qKlxuICogVmFsaWRhdGUgYW4gYXBwbGljYXRpb24ncyBydWxlIGFkZGl0aW9ucyBhZ2FpbnN0IHRoZSBzaGlwcGVkIGJhc2VsaW5lLlxuICpcbiAqIEV2ZXJ5IHJlZnVzYWwgbmFtZXMgdGhlIGFkZGl0aW9uIGFuZCB0aGUgYmFzZWxpbmUgcnVsZSBvciBidWRnZXQgaXQgYnJlYWtzOlxuICogYW4gYWRkaXRpb24gdGhhdCBjb2xsaWRlcyB3aXRoIHRoZSBiYXNlbGluZSBpcyByZWZ1c2VkIGJ5IHN5bnRoZXNpc2luZywgbm90XG4gKiBzaWxlbnRseSByZW9yZGVyZWQuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiB2YWxpZGF0ZVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbnMoXG4gIGFkZGl0aW9uczogcmVhZG9ubHkgQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFkZGl0aW9uW10gfCB1bmRlZmluZWQsXG4pOiByZWFkb25seSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWRkaXRpb25bXSB7XG4gIGNvbnN0IGlucHV0ID0gYWRkaXRpb25zID8/IFtdO1xuICBjb25zdCBzZWVuTmFtZXMgPSBuZXcgU2V0KEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9SVUxFX0JBU0VMSU5FLm1hcCgocnVsZSkgPT4gcnVsZS5uYW1lKSk7XG4gIGNvbnN0IHNlZW5Qcmlvcml0aWVzID0gbmV3IFNldChBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfUlVMRV9CQVNFTElORS5tYXAoKHJ1bGUpID0+IHJ1bGUucHJpb3JpdHkpKTtcbiAgY29uc3QgYmFzZWxpbmVNYXggPSBwcm90ZWN0ZWRBcGlCYXNlbGluZU1heFByaW9yaXR5KCk7XG4gIGNvbnN0IHZhbGlkYXRlZDogQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFkZGl0aW9uW10gPSBbXTtcblxuICBmb3IgKGNvbnN0IHJhdyBvZiBpbnB1dCkge1xuICAgIGNvbnN0IG5hbWUgPSBTdHJpbmcocmF3Py5uYW1lID8/IFwiXCIpLnRyaW0oKTtcbiAgICBpZiAoIW5hbWUpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgXCJBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyBhIHJ1bGUgYWRkaXRpb24gd2l0aG91dCBwcm9wcy5uYW1lOiBhbiB1bm5hbWVkIHJ1bGUgY2Fubm90IGJlIGF0dHJpYnV0ZWQgaW4gYSBXQUYgZGVjaXNpb25cIixcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChzZWVuTmFtZXMuaGFzKG5hbWUpKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyB0aGUgcnVsZSBhZGRpdGlvbiAnJHtuYW1lfSc6IGl0IGNvbGxpZGVzIHdpdGggYSBzaGlwcGVkIGJhc2VsaW5lIHJ1bGUgb2YgdGhlIHNhbWUgbmFtZSwgYW5kIGFuIGFkZGl0aW9uIGNhbm5vdCByZXBsYWNlLCByZW5hbWUgb3IgcmUtcHJpb3JpdGlzZSB0aGUgYmFzZWxpbmVgLFxuICAgICAgKTtcbiAgICB9XG4gICAgY29uc3QgcHJpb3JpdHkgPSByYXc/LnByaW9yaXR5O1xuICAgIGlmICghTnVtYmVyLmlzSW50ZWdlcihwcmlvcml0eSkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHRoZSBydWxlIGFkZGl0aW9uICcke25hbWV9JzogcHJvcHMucHJpb3JpdHkgbXVzdCBiZSBhbiBpbnRlZ2VyIChnb3QgJHtTdHJpbmcocHJpb3JpdHkpfSlgLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKChwcmlvcml0eSBhcyBudW1iZXIpIDw9IGJhc2VsaW5lTWF4KSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyB0aGUgcnVsZSBhZGRpdGlvbiAnJHtuYW1lfSc6IHByaW9yaXR5ICR7cHJpb3JpdHl9IGlzIG5vdCBncmVhdGVyIHRoYW4gdGhlIGJhc2VsaW5lJ3MgaGlnaGVzdCBwcmlvcml0eSAke2Jhc2VsaW5lTWF4fSwgc28gdGhlIGFkZGl0aW9uIHdvdWxkIGJlIGV2YWx1YXRlZCBhaGVhZCBvZiB0aGUgc2hpcHBlZCBiYXNlbGluZWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAoc2VlblByaW9yaXRpZXMuaGFzKHByaW9yaXR5IGFzIG51bWJlcikpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHRoZSBydWxlIGFkZGl0aW9uICcke25hbWV9JzogcHJpb3JpdHkgJHtwcmlvcml0eX0gaXMgYWxyZWFkeSB1c2VkIGluIHRoaXMgd2ViIEFDTGAsXG4gICAgICApO1xuICAgIH1cblxuICAgIGNvbnN0IG1hbmFnZWQgPSByYXc/Lm1hbmFnZWRSdWxlR3JvdXBOYW1lID09PSB1bmRlZmluZWQgPyB1bmRlZmluZWQgOiBTdHJpbmcocmF3Lm1hbmFnZWRSdWxlR3JvdXBOYW1lKS50cmltKCk7XG4gICAgY29uc3QgcmF0ZSA9IHJhdz8ucmF0ZUxpbWl0UGVySXA7XG4gICAgaWYgKChtYW5hZ2VkID09PSB1bmRlZmluZWQpID09PSAocmF0ZSA9PT0gdW5kZWZpbmVkKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgdGhlIHJ1bGUgYWRkaXRpb24gJyR7bmFtZX0nOiBleGFjdGx5IG9uZSBvZiBwcm9wcy5tYW5hZ2VkUnVsZUdyb3VwTmFtZSBhbmQgcHJvcHMucmF0ZUxpbWl0UGVySXAgaXMgcmVxdWlyZWRgLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKG1hbmFnZWQgIT09IHVuZGVmaW5lZCAmJiAhbWFuYWdlZCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgdGhlIHJ1bGUgYWRkaXRpb24gJyR7bmFtZX0nOiBwcm9wcy5tYW5hZ2VkUnVsZUdyb3VwTmFtZSBpcyBlbXB0eWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAocmF0ZSAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICBjb25zdCBsaW1pdCA9IE51bWJlcihyYXRlKTtcbiAgICAgIGlmICghTnVtYmVyLmlzSW50ZWdlcihsaW1pdCkgfHwgbGltaXQgPD0gMCkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHRoZSBydWxlIGFkZGl0aW9uICcke25hbWV9JzogcHJvcHMucmF0ZUxpbWl0UGVySXAgbXVzdCBiZSBhIHBvc2l0aXZlIGludGVnZXIgY291bnQgb2YgcmVxdWVzdHMgcGVyIGZpdmUtbWludXRlIHdpbmRvdyAoZ290ICR7U3RyaW5nKHJhdGUpfSlgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgaWYgKGxpbWl0IDwgQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VULnJlcXVlc3RzUGVyV2luZG93UGVySXApIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyB0aGUgcnVsZSBhZGRpdGlvbiAnJHtuYW1lfSc6IGEgcGVyLUlQIGNhcCBvZiAke2xpbWl0fSByZXF1ZXN0cyBwZXIgJHtBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQud2luZG93U2Vjb25kc31zIGlzIHRpZ2h0ZXIgdGhhbiB0aGUgYmFzZWxpbmUncyBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0IG9mICR7QVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VULnJlcXVlc3RzUGVyV2luZG93UGVySXB9LCB3aGljaCBpcyBhIHNlbGYtRG9TIG9uIHRoZSBhcHBsaWNhdGlvbidzIG93biBjbGllbnRzOyBncm93IHRoZSBiYXNlbGluZSBpbnN0ZWFkYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBzZWVuTmFtZXMuYWRkKG5hbWUpO1xuICAgIHNlZW5Qcmlvcml0aWVzLmFkZChwcmlvcml0eSBhcyBudW1iZXIpO1xuICAgIHZhbGlkYXRlZC5wdXNoKHsgLi4ucmF3LCBuYW1lIH0pO1xuICB9XG5cbiAgcmV0dXJuIHZhbGlkYXRlZDtcbn1cblxuLyoqXG4gKiBCdWlsZCB0aGUgd2ViIEFDTCBydWxlcyBmb3IgYSBwcm90ZWN0ZWQgcHVibGljIEFQSTogdGhlIHNoaXBwZWQgYmFzZWxpbmUsXG4gKiB0aGVuIHRoZSBhcHBsaWNhdGlvbidzIGFkZGl0aW9ucy5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHByb3RlY3RlZEFwaVdlYkFjbFJ1bGVzKFxuICBhZGRpdGlvbnM6IHJlYWRvbmx5IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbltdIHwgdW5kZWZpbmVkLFxuICBtZXRyaWNQcmVmaXg6IHN0cmluZyxcbik6IHdhZnYyLkNmbldlYkFDTC5SdWxlUHJvcGVydHlbXSB7XG4gIGNvbnN0IHJ1bGVzOiB3YWZ2Mi5DZm5XZWJBQ0wuUnVsZVByb3BlcnR5W10gPSBbXTtcbiAgZm9yIChjb25zdCBydWxlIG9mIEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9SVUxFX0JBU0VMSU5FKSB7XG4gICAgcnVsZXMucHVzaChcbiAgICAgIHJ1bGUucmF0ZUxpbWl0UGVySXAgIT09IHVuZGVmaW5lZFxuICAgICAgICA/IHJhdGVCYXNlZFJ1bGUocnVsZS5uYW1lLCBydWxlLnByaW9yaXR5LCBydWxlLnJhdGVMaW1pdFBlcklwLCBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWN0aW9uLkJMT0NLLCBtZXRyaWNQcmVmaXgpXG4gICAgICAgIDogbWFuYWdlZEdyb3VwUnVsZShcbiAgICAgICAgICAgIHJ1bGUubmFtZSxcbiAgICAgICAgICAgIHJ1bGUucHJpb3JpdHksXG4gICAgICAgICAgICBydWxlLm1hbmFnZWRSdWxlR3JvdXBOYW1lID8/IHJ1bGUubmFtZSxcbiAgICAgICAgICAgIEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBY3Rpb24uQkxPQ0ssXG4gICAgICAgICAgICBydWxlLmNvdW50ZWRSdWxlcyxcbiAgICAgICAgICAgIG1ldHJpY1ByZWZpeCxcbiAgICAgICAgICApLFxuICAgICk7XG4gIH1cbiAgZm9yIChjb25zdCBhZGRpdGlvbiBvZiB2YWxpZGF0ZVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbnMoYWRkaXRpb25zKSkge1xuICAgIGNvbnN0IGFjdGlvbiA9IGFkZGl0aW9uLmFjdGlvbiA/PyBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWN0aW9uLkJMT0NLO1xuICAgIHJ1bGVzLnB1c2goXG4gICAgICBhZGRpdGlvbi5yYXRlTGltaXRQZXJJcCAhPT0gdW5kZWZpbmVkXG4gICAgICAgID8gcmF0ZUJhc2VkUnVsZShhZGRpdGlvbi5uYW1lLCBhZGRpdGlvbi5wcmlvcml0eSwgYWRkaXRpb24ucmF0ZUxpbWl0UGVySXAsIGFjdGlvbiwgbWV0cmljUHJlZml4KVxuICAgICAgICA6IG1hbmFnZWRHcm91cFJ1bGUoXG4gICAgICAgICAgICBhZGRpdGlvbi5uYW1lLFxuICAgICAgICAgICAgYWRkaXRpb24ucHJpb3JpdHksXG4gICAgICAgICAgICBhZGRpdGlvbi5tYW5hZ2VkUnVsZUdyb3VwTmFtZSBhcyBzdHJpbmcsXG4gICAgICAgICAgICBhY3Rpb24sXG4gICAgICAgICAgICBhZGRpdGlvbi5jb3VudGVkUnVsZXMsXG4gICAgICAgICAgICBtZXRyaWNQcmVmaXgsXG4gICAgICAgICAgKSxcbiAgICApO1xuICB9XG4gIHJldHVybiBydWxlcztcbn1cblxuZnVuY3Rpb24gcmF0ZUJhc2VkUnVsZShcbiAgbmFtZTogc3RyaW5nLFxuICBwcmlvcml0eTogbnVtYmVyLFxuICBsaW1pdDogbnVtYmVyLFxuICBhY3Rpb246IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBY3Rpb24sXG4gIG1ldHJpY1ByZWZpeDogc3RyaW5nLFxuKTogd2FmdjIuQ2ZuV2ViQUNMLlJ1bGVQcm9wZXJ0eSB7XG4gIHJldHVybiB7XG4gICAgbmFtZSxcbiAgICBwcmlvcml0eSxcbiAgICBhY3Rpb246IHJ1bGVBY3Rpb24oYWN0aW9uKSxcbiAgICBzdGF0ZW1lbnQ6IHtcbiAgICAgIHJhdGVCYXNlZFN0YXRlbWVudDoge1xuICAgICAgICBsaW1pdCxcbiAgICAgICAgYWdncmVnYXRlS2V5VHlwZTogXCJJUFwiLFxuICAgICAgICAvLyBUaGUgY2FwIGlzIGEgY291bnQgcGVyIGV2YWx1YXRpb24gd2luZG93LCBhbmQgdGhlIHdpbmRvdyBpcyBhXG4gICAgICAgIC8vIHByb3BlcnR5IG9mIHRoZSByYXRlLWJhc2VkIHN0YXRlbWVudCDigJQgbm90IG9mIHRoZSB3ZWIgQUNMLiBMZWZ0XG4gICAgICAgIC8vIHVuc2V0IHRoZSBzdGF0ZW1lbnQgdGFrZXMgdGhlIFdBRnYyIGRlZmF1bHQgKDMwMCBzKSwgd2hpY2ggaXMgdGhlXG4gICAgICAgIC8vIHdpbmRvdyBgSm91cm5leUJ1ZGdldCgpYCBwdWJsaXNoZXMgYXMgaXRzIGJ1ZGdldDsgdGhlIGNvbnN0cnVjdFxuICAgICAgICAvLyBzdGF0ZXMgdGhlIHdpbmRvdyBpdCBzaXplZCB0aGUgY2FwIHRvLCBzbyBhIHJlYWRlciBvZiB0aGUgdGVtcGxhdGVcbiAgICAgICAgLy8gKGFuZCBhIGNoYW5nZSBvZiB0aGUgZGVmYXVsdCkgY2Fubm90IHNpbGVudGx5IHJlLXJlYWQgdGhlIGJ1ZGdldC5cbiAgICAgICAgZXZhbHVhdGlvbldpbmRvd1NlYzogQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX0pPVVJORVlfQlVER0VULndpbmRvd1NlY29uZHMsXG4gICAgICB9LFxuICAgIH0sXG4gICAgdmlzaWJpbGl0eUNvbmZpZzogdmlzaWJpbGl0eShgJHttZXRyaWNQcmVmaXh9LSR7bmFtZS50b0xvd2VyQ2FzZSgpfWApLFxuICB9O1xufVxuXG5mdW5jdGlvbiBtYW5hZ2VkR3JvdXBSdWxlKFxuICBuYW1lOiBzdHJpbmcsXG4gIHByaW9yaXR5OiBudW1iZXIsXG4gIG1hbmFnZWRSdWxlR3JvdXBOYW1lOiBzdHJpbmcsXG4gIGFjdGlvbjogQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbixcbiAgY291bnRlZFJ1bGVzOiByZWFkb25seSBzdHJpbmdbXSB8IHVuZGVmaW5lZCxcbiAgbWV0cmljUHJlZml4OiBzdHJpbmcsXG4pOiB3YWZ2Mi5DZm5XZWJBQ0wuUnVsZVByb3BlcnR5IHtcbiAgLy8gQSBtYW5hZ2VkIHJ1bGUgZ3JvdXAgY2FycmllcyBpdHMgb3duIHJ1bGUgYWN0aW9ucywgc28gdGhlIHN0YXRlbWVudCdzXG4gIC8vIG92ZXJyaWRlIGFjdGlvbiBkZWNpZGVzIHdoZXRoZXIgdGhleSBhcHBseSBhdCBhbGwuIGBub25lYCBtZWFucyB0aGUgZ3JvdXAnc1xuICAvLyBvd24gQmxvY2sgYWN0aW9ucyBhcHBseSDigJQgdGhlIFdBRiBmaW5kaW5nIG9mIHRoZSAyMDI2LTEyLTE3IGxhYiByZWNlaXB0LiBUaGVcbiAgLy8gY291bnQgYWN0aW9uIG9uIHRoZSBydWxlIGl0c2VsZiBpcyB0aGUgcmVtZWR5IHRoZSBzYW1lIHJlY2VpcHQgbmFtZXM6IHRoZVxuICAvLyBncm91cCdzIGRlY2lzaW9uIGlzIHN0aWxsIHJlbmRlcmVkLCBhbmQgdGhlIG92ZXJyaWRkZW4gcnVsZXMgb2JzZXJ2ZSBpbnN0ZWFkXG4gIC8vIG9mIHJlZnVzaW5nLlxuICBjb25zdCBvdmVycmlkZUFjdGlvbiA9IGFjdGlvbiA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbi5DT1VOVCA/IHsgY291bnQ6IHt9IH0gOiB7IG5vbmU6IHt9IH07XG4gIGNvbnN0IG92ZXJyaWRlcyA9IChjb3VudGVkUnVsZXMgPz8gW10pLm1hcCgocnVsZSkgPT4gKHsgbmFtZTogcnVsZSwgYWN0aW9uVG9Vc2U6IHsgY291bnQ6IHt9IH0gfSkpO1xuICByZXR1cm4ge1xuICAgIG5hbWUsXG4gICAgcHJpb3JpdHksXG4gICAgb3ZlcnJpZGVBY3Rpb24sXG4gICAgc3RhdGVtZW50OiB7XG4gICAgICBtYW5hZ2VkUnVsZUdyb3VwU3RhdGVtZW50OiB7XG4gICAgICAgIHZlbmRvck5hbWU6IFwiQVdTXCIsXG4gICAgICAgIG5hbWU6IG1hbmFnZWRSdWxlR3JvdXBOYW1lLFxuICAgICAgICAuLi4ob3ZlcnJpZGVzLmxlbmd0aCA+IDAgPyB7IHJ1bGVBY3Rpb25PdmVycmlkZXM6IG92ZXJyaWRlcyB9IDoge30pLFxuICAgICAgfSxcbiAgICB9LFxuICAgIHZpc2liaWxpdHlDb25maWc6IHZpc2liaWxpdHkoYCR7bWV0cmljUHJlZml4fS0ke25hbWUudG9Mb3dlckNhc2UoKX1gKSxcbiAgfTtcbn1cblxuZnVuY3Rpb24gcnVsZUFjdGlvbihhY3Rpb246IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBY3Rpb24pOiB7IGJsb2NrPzogUmVjb3JkPHN0cmluZywgbmV2ZXI+OyBjb3VudD86IFJlY29yZDxzdHJpbmcsIG5ldmVyPiB9IHtcbiAgcmV0dXJuIGFjdGlvbiA9PT0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbi5DT1VOVCA/IHsgY291bnQ6IHt9IH0gOiB7IGJsb2NrOiB7fSB9O1xufVxuXG5mdW5jdGlvbiB2aXNpYmlsaXR5KG1ldHJpY05hbWU6IHN0cmluZyk6IHdhZnYyLkNmbldlYkFDTC5WaXNpYmlsaXR5Q29uZmlnUHJvcGVydHkge1xuICByZXR1cm4ge1xuICAgIGNsb3VkV2F0Y2hNZXRyaWNzRW5hYmxlZDogdHJ1ZSxcbiAgICBtZXRyaWNOYW1lOiBzYW5pdGl6ZVdhZk1ldHJpY05hbWUobWV0cmljTmFtZSksXG4gICAgc2FtcGxlZFJlcXVlc3RzRW5hYmxlZDogdHJ1ZSxcbiAgfTtcbn1cblxuLyoqXG4gKiBXQUZ2MiBtZXRyaWMgbmFtZXMgYWRtaXQgbGV0dGVycywgZGlnaXRzIGFuZCBgLV9gLCBhbmQgbXVzdCBiZSB1bmRlciAxMjhcbiAqIGNoYXJhY3RlcnMuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBzYW5pdGl6ZVdhZk1ldHJpY05hbWUoaW5wdXQ6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNvbnN0IHNhbml0aXplZCA9IFN0cmluZyhpbnB1dCA/PyBcIlwiKS5yZXBsYWNlKC9bXkEtWmEtejAtOV8tXS9nLCBcIlwiKTtcbiAgcmV0dXJuIHNhbml0aXplZC5zbGljZSgwLCAxMjcpIHx8IFwiQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpXCI7XG59XG4iXX0=