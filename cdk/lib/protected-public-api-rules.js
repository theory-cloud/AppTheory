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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJvdGVjdGVkLXB1YmxpYy1hcGktcnVsZXMuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJwcm90ZWN0ZWQtcHVibGljLWFwaS1ydWxlcy50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7QUFrUEEsMEVBRUM7QUFTRCw4RUFzRUM7QUFNRCwwREFtQ0M7QUE2RUQsc0RBR0M7QUExYkQ7O0dBRUc7QUFDSCxJQUFZLCtCQVVYO0FBVkQsV0FBWSwrQkFBK0I7SUFDekM7O09BRUc7SUFDSCxrREFBZSxDQUFBO0lBQ2Y7OztPQUdHO0lBQ0gsa0RBQWUsQ0FBQTtBQUNqQixDQUFDLEVBVlcsK0JBQStCLCtDQUEvQiwrQkFBK0IsUUFVMUM7QUFxSUQ7Ozs7Ozs7O0dBUUc7QUFDVSxRQUFBLHVDQUF1QyxHQUFpRCxNQUFNLENBQUMsTUFBTSxDQUFDO0lBQ2pILGFBQWEsRUFBRSxHQUFHO0lBQ2xCLHNCQUFzQixFQUFFLElBQUk7SUFDNUIsNEJBQTRCLEVBQUUsR0FBRztJQUNqQyxvQkFBb0IsRUFBRSxHQUFHO0lBQ3pCLFlBQVksRUFBRSwrWUFBK1k7Q0FDOVosQ0FBQyxDQUFDO0FBRUg7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0E0Qkc7QUFDVSxRQUFBLHNDQUFzQyxHQUFpRCxNQUFNLENBQUMsTUFBTSxDQUFDO0lBQ2hILE1BQU0sQ0FBQyxNQUFNLENBQUM7UUFDWixJQUFJLEVBQUUsZ0JBQWdCO1FBQ3RCLFFBQVEsRUFBRSxDQUFDO1FBQ1gsY0FBYyxFQUFFLCtDQUF1QyxDQUFDLHNCQUFzQjtRQUM5RSxZQUFZLEVBQUUsK0NBQXVDLENBQUMsWUFBWTtLQUNuRSxDQUFDO0lBQ0YsTUFBTSxDQUFDLE1BQU0sQ0FBQztRQUNaLElBQUksRUFBRSx1Q0FBdUM7UUFDN0MsUUFBUSxFQUFFLENBQUM7UUFDWCxvQkFBb0IsRUFBRSx1Q0FBdUM7UUFDN0QsWUFBWSxFQUFFLHdUQUF3VDtLQUN2VSxDQUFDO0lBQ0YsTUFBTSxDQUFDLE1BQU0sQ0FBQztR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RSxJQUFJO0tBQzdCLENBQUM7QUFDSixDQUFDO0FBRUQ7OztHQUdHO0FBQ0gsU0FBZ0IscUJBQXFCLENBQUMsS0FBYTtJQUNqRCxNQUFNLFNBQVMsR0FBRyxNQUFNLENBQUMsS0FBSyxJQUFJLEVBQUUsQ0FBQyxDQUFDLE9BQU8sQ0FBQyxpQkFBaUIsRUFBRSxFQUFFLENBQUMsQ0FBQztJQUNyRSxPQUFPLFNBQVMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxFQUFFLEdBQUcsQ0FBQyxJQUFJLDZCQUE2QixDQUFDO0FBQ2xFLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgdHlwZSAqIGFzIHdhZnYyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtd2FmdjJcIjtcblxuLyoqXG4gKiBUaGUgYWN0aW9uIGEgcHJvdGVjdGVkIHB1YmxpYyBBUEkgcnVsZSB0YWtlcyB3aGVuIGl0cyBzdGF0ZW1lbnQgbWF0Y2hlcy5cbiAqL1xuZXhwb3J0IGVudW0gQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbiB7XG4gIC8qKlxuICAgKiBSZWZ1c2UgdGhlIHJlcXVlc3QgYXQgdGhlIGVkZ2UuXG4gICAqL1xuICBCTE9DSyA9IFwiQkxPQ0tcIixcbiAgLyoqXG4gICAqIENvdW50IHRoZSByZXF1ZXN0IGFuZCBsZXQgaXQgdGhyb3VnaCwgc28gaXRzIGRlY2lzaW9uIGlzIG9ic2VydmFibGUgaW4gdGhlXG4gICAqIHdlYiBBQ0wncyBzYW1wbGVkIHJlcXVlc3RzIGFuZCBpdHMgbWV0cmljIGJlZm9yZSBhbnl0aGluZyBibG9ja3MuXG4gICAqL1xuICBDT1VOVCA9IFwiQ09VTlRcIixcbn1cblxuLyoqXG4gKiBPbmUgYXBwbGljYXRpb24tc3BlY2lmaWMgcnVsZSBhZGRlZCBvbiB0b3Agb2YgdGhlIHNoaXBwZWQgYmFzZWxpbmUuXG4gKlxuICogQW4gYWRkaXRpb24gaXMgc3RyaWN0bHkgYWRkaXRpdmU6IGl0IGNhbm5vdCByZW5hbWUsIHJlLXByaW9yaXRpc2UsIHJlcGxhY2Ugb3JcbiAqIHJlbW92ZSBhIGJhc2VsaW5lIHJ1bGUsIGFuZCBpdCBjYW5ub3QgdGlnaHRlbiB0aGUgYmFzZWxpbmUncyBwZXItSVAgY2FwIGJlbG93XG4gKiB0aGUgbGVnaXRpbWF0ZS1qb3VybmV5IGJ1ZGdldC4gQSBjb25zdW1lciB0aGF0IG5lZWRzIGEgZGlmZmVyZW50IGJhc2VsaW5lXG4gKiBncm93cyB0aGUgY29udHJhY3QgaW5zdGVhZCBvZiByZWFjaGluZyBwYXN0IGl0LlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbiB7XG4gIC8qKlxuICAgKiBSdWxlIG5hbWUsIHVuaXF1ZSB3aXRoaW4gdGhlIHdlYiBBQ0wgYW5kIGRpc3RpbmN0IGZyb20gZXZlcnkgYmFzZWxpbmUgcnVsZS5cbiAgICovXG4gIHJlYWRvbmx5IG5hbWU6IHN0cmluZztcblxuICAvKipcbiAgICogUnVsZSBwcmlvcml0eS4gTXVzdCBiZSBncmVhdGVyIHRoYW4gdGhlIGhpZ2hlc3QgYmFzZWxpbmUgcHJpb3JpdHksIHNvIG5vXG4gICAqIGFkZGl0aW9uIGNhbiBiZSBldmFsdWF0ZWQgYWhlYWQgb2YgdGhlIHNoaXBwZWQgYmFzZWxpbmUuXG4gICAqL1xuICByZWFkb25seSBwcmlvcml0eTogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBBY3Rpb24gdGFrZW4gd2hlbiB0aGlzIHJ1bGUgbWF0Y2hlcy5cbiAgICogQGRlZmF1bHQgQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbi5CTE9DS1xuICAgKi9cbiAgcmVhZG9ubHkgYWN0aW9uPzogQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbjtcblxuICAvKipcbiAgICogQVdTIG1hbmFnZWQgcnVsZSBncm91cCBuYW1lICh2ZW5kb3IgYEFXU2ApIHRvIGV2YWx1YXRlLlxuICAgKlxuICAgKiBFeGFjdGx5IG9uZSBvZiBgbWFuYWdlZFJ1bGVHcm91cE5hbWVgIGFuZCBgcmF0ZUxpbWl0UGVySXBgIGlzIHJlcXVpcmVkLlxuICAgKi9cbiAgcmVhZG9ubHkgbWFuYWdlZFJ1bGVHcm91cE5hbWU/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFBlci1JUCByYXRlIGNhcCBmb3IgdGhlIHJ1bGUsIGluIHJlcXVlc3RzIHBlciBldmFsdWF0aW9uIHdpbmRvdyDigJRcbiAgICogYEpvdXJuZXlCdWRnZXQoKS53aW5kb3dTZWNvbmRzYCwgdGhlIHdpbmRvdyB0aGUgY29uc3RydWN0IHNldHMgYXMgdGhlXG4gICAqIHN0YXRlbWVudCdzIGBFdmFsdWF0aW9uV2luZG93U2VjYCAoYSBXQUZ2MiByYXRlLWJhc2VkIHN0YXRlbWVudCdzIHdpbmRvdztcbiAgICogdGhlIHdlYiBBQ0wgY2FycmllcyBub25lIG9mIGl0cyBvd24pLlxuICAgKlxuICAgKiBNdXN0IG5vdCBiZSB0aWdodGVyIHRoYW4gdGhlIHNoaXBwZWQgYmFzZWxpbmUncyBjYXA6IGEgY2FwIGJlbG93IHRoZVxuICAgKiBsZWdpdGltYXRlLWpvdXJuZXkgYnVkZ2V0IHJlZnVzZXMgdGhlIGFwcGxpY2F0aW9uJ3Mgb3duIGNsaWVudHMgKGFcbiAgICogc2VsZi1Eb1MpLCB3aGljaCBpcyB3aGF0IHRoZSBNMiBldmlkZW5jZSByZWNvcmRlZC5cbiAgICpcbiAgICogRXhhY3RseSBvbmUgb2YgYG1hbmFnZWRSdWxlR3JvdXBOYW1lYCBhbmQgYHJhdGVMaW1pdFBlcklwYCBpcyByZXF1aXJlZC5cbiAgICovXG4gIHJlYWRvbmx5IHJhdGVMaW1pdFBlcklwPzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBNYW5hZ2VkIHJ1bGUgZ3JvdXAgcnVsZXMgdGhhdCBjb3VudCBpbnN0ZWFkIG9mIHRha2luZyB0aGUgZ3JvdXAncyBvd25cbiAgICogYWN0aW9uLCBzbyB0aGUgZ3JvdXAgb2JzZXJ2ZXMgYSBjbGllbnQgdGhpcyBhcHBsaWNhdGlvbiBsZWdpdGltYXRlbHlcbiAgICogc2VydmVzIGJlZm9yZSBpdCByZWZ1c2VzIG9uZS5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBjb3VudGVkUnVsZXM/OiBzdHJpbmdbXTtcbn1cblxuLyoqXG4gKiBPbmUgcnVsZSBvZiB0aGUgc2hpcHBlZCBiYXNlbGluZS5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlCYXNlbGluZVJ1bGUge1xuICAvKipcbiAgICogUnVsZSBuYW1lIGluc2lkZSB0aGUgd2ViIEFDTC5cbiAgICovXG4gIHJlYWRvbmx5IG5hbWU6IHN0cmluZztcbiAgLyoqXG4gICAqIEV2YWx1YXRpb24gcHJpb3JpdHksIGFzY2VuZGluZyBmcm9tIHplcm8uXG4gICAqL1xuICByZWFkb25seSBwcmlvcml0eTogbnVtYmVyO1xuICAvKipcbiAgICogQVdTIG1hbmFnZWQgcnVsZSBncm91cCBuYW1lLCB3aGVuIHRoZSBiYXNlbGluZSBydWxlIGlzIGEgbWFuYWdlZCBncm91cC5cbiAgICovXG4gIHJlYWRvbmx5IG1hbmFnZWRSdWxlR3JvdXBOYW1lPzogc3RyaW5nO1xuICAvKipcbiAgICogUGVyLUlQIGNhcCBpbiByZXF1ZXN0cyBwZXIgZml2ZS1taW51dGUgd2luZG93LCB3aGVuIHRoZSBydWxlIGlzIHJhdGUtYmFzZWQuXG4gICAqL1xuICByZWFkb25seSByYXRlTGltaXRQZXJJcD86IG51bWJlcjtcbiAgLyoqXG4gICAqIE1hbmFnZWQgcnVsZSBncm91cCBydWxlcyBvdmVycmlkZGVuIHRvIGNvdW50LlxuICAgKi9cbiAgcmVhZG9ubHkgY291bnRlZFJ1bGVzPzogcmVhZG9ubHkgc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFRoZSByZWNvcmQgdGhpcyBydWxlIGNvbWVzIGZyb206IHRoZSBNMiBldmlkZW5jZSB0aGF0IG5hbWVzIG9yIG9ic2VydmVzIGl0LlxuICAgKlxuICAgKiBFdmVyeSBiYXNlbGluZSBydWxlIGNhcnJpZXMgb25lLCBhbmQgYSBjb250cm9sIGFzc2VydHMgaXQ6IGEgcnVsZSB3aXRoIG5vXG4gICAqIHJlY29yZCBpcyBhIHJ1bGUgc29tZW9uZSBpbnZlbnRlZCwgbm90IG9uZSB0aGUgZXZpZGVuY2UgcmVxdWlyZXMuXG4gICAqL1xuICByZWFkb25seSBzb3VyY2VSZWNvcmQ6IHN0cmluZztcbn1cblxuLyoqXG4gKiBUaGUgbGVnaXRpbWF0ZS1qb3VybmV5IGJ1ZGdldCB0aGUgc2hpcHBlZCBiYXNlbGluZSBpcyBzaXplZCB0by5cbiAqXG4gKiBUaGUgYmFzZWxpbmUncyBwZXItSVAgY2FwIGlzIHRoZSBib3VuZCBvbiBhIGZsb29kLiBJdCBpcyBkZWxpYmVyYXRlbHkgZmFyXG4gKiBhYm92ZSB3aGF0IGEgbGVnaXRpbWF0ZSBqb3VybmV5IHNwZW5kcywgYmVjYXVzZSBhIGNhcCB0aWdodCBlbm91Z2ggdG8gc2hhcGUgYVxuICogc2Vzc2lvbiByZWZ1c2VzIHRoZSBhcHBsaWNhdGlvbidzIG93biB1c2VycyBhbmQgZHJpdmVycyDigJQgdGhlIHNlbGYtRG9TIHRoZVxuICogTTIgZXZpZGVuY2UgcmVjb3JkZWQuIEFuIGFkZGl0aW9uIHRoZXJlZm9yZSBjYW5ub3QgdGlnaHRlbiBpdC5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlMZWdpdGltYXRlSm91cm5leUJ1ZGdldCB7XG4gIC8qKlxuICAgKiBUaGUgZXZhbHVhdGlvbiB3aW5kb3cgb2YgYSBXQUZ2MiByYXRlLWJhc2VkIHN0YXRlbWVudCwgaW4gc2Vjb25kcy5cbiAgICovXG4gIHJlYWRvbmx5IHdpbmRvd1NlY29uZHM6IG51bWJlcjtcbiAgLyoqXG4gICAqIFJlcXVlc3RzIG9uZSBJUCBtYXkgc2VuZCBpbnNpZGUgb25lIHdpbmRvdyBiZWZvcmUgdGhlIGJhc2VsaW5lIHJhdGUgcnVsZVxuICAgKiBibG9ja3MgaXQuXG4gICAqL1xuICByZWFkb25seSByZXF1ZXN0c1BlcldpbmRvd1BlcklwOiBudW1iZXI7XG4gIC8qKlxuICAgKiBUaGUgb3RoZXIgaGFsZiBvZiB0aGUgcmVjb3JkZWQgYnVkZ2V0OiB0aGUgQVBJIHN0YWdlJ3Mgb3duIHJlcXVlc3QtcmF0ZVxuICAgKiBib3VuZCwgaW4gcmVxdWVzdHMgcGVyIHNlY29uZCwgYXMgdGhlIE0yIHJlY29yZCBlbmNvZGVzIGl0LlxuICAgKlxuICAgKiBUaGUgTTIgcmVjb3JkIHB1dHMgdGhpcyBib3VuZCBvbiB0aGUgc3RhZ2Ug4oCUIFwidGhlIHJlcXVlc3QtcmF0ZSBib3VuZCBvbiB0aGVcbiAgICogY29udHJvbCBwbGFuZSdzIG93biBlbnRyeSBpcyB0aGUgc3RhZ2UncyB0aHJvdHRsaW5nIHNldHRpbmcgcmF0aGVyIHRoYW4gYVxuICAgKiBXZWJBQ0wgcnVsZVwiIOKAlCBiZWNhdXNlIEFXUyBXQUZ2MiBjYW5ub3QgYXNzb2NpYXRlIHdpdGggYW4gQVBJIEdhdGV3YXkgdjJcbiAgICogSFRUUCBBUEkgc3RhZ2UuIFRoZSBzdGFnZSBiZWxvbmdzIHRvIHRoZSBhcHBsaWNhdGlvbiwgc28gdGhlIGNvbnN0cnVjdCBkb2VzXG4gICAqIG5vdCBpbXBvc2UgaXQ7IGl0IGlzIHJlY29yZGVkIGhlcmUgc28gdGhlIGJ1ZGdldCBpcyByZWFkIGluIG9uZSBwbGFjZSBhbmQgYW5cbiAgICogYXBwbGljYXRpb24gdGhhdCBzZXRzIGl0cyBzdGFnZSB0aHJvdHRsZSByZWFkcyB0aGUgc2FtZSBmaWd1cmUgdGhlIGV2aWRlbmNlXG4gICAqIGRvZXMuXG4gICAqL1xuICByZWFkb25seSBzdGFnZVRocm90dGxpbmdSYXRlUGVyU2Vjb25kOiBudW1iZXI7XG4gIC8qKlxuICAgKiBUaGUgc3RhZ2UncyBidXJzdCBib3VuZCBiZXNpZGUgYHN0YWdlVGhyb3R0bGluZ1JhdGVQZXJTZWNvbmRgLlxuICAgKi9cbiAgcmVhZG9ubHkgc3RhZ2VUaHJvdHRsaW5nQnVyc3Q6IG51bWJlcjtcbiAgLyoqXG4gICAqIFRoZSByZWNvcmQgdGhpcyBidWRnZXQgY29tZXMgZnJvbS5cbiAgICovXG4gIHJlYWRvbmx5IHNvdXJjZVJlY29yZDogc3RyaW5nO1xufVxuXG4vKipcbiAqIFRoZSBiYXNlbGluZSdzIGxlZ2l0aW1hdGUtam91cm5leSBidWRnZXQ6IDIwMDAgcmVxdWVzdHMgcGVyIElQIHBlclxuICogZml2ZS1taW51dGUgd2luZG93LlxuICpcbiAqIFNvdXJjZTogdGhlIE0yIGVkZ2UgQUNMIGFzIGJ1aWx0IGFuZCBvYnNlcnZlZCDigJQgYGNyZWF0ZUVkZ2VXZWJBY2xgIGluXG4gKiB0aGVvcnljbG91ZC1haSBgaW5mcmEvbGliL3NlY3VyaXR5LWNvbnRyb2xzLmpzYCAoYHJhdGVCYXNlZFN0YXRlbWVudC5saW1pdCA9XG4gKiAyMDAwYCwgYGFnZ3JlZ2F0ZUtleVR5cGU6IElQYCksIHdob3NlIG93biBjb21tZW50IHN0YXRlcyB0aGUgaW50ZW50OiBhIGNhcFxuICogdGlnaHQgZW5vdWdoIHRvIHNoYXBlIGEgcG9ydGFsIHNlc3Npb24gd291bGQgYmUgYSBzZWxmLURvUy5cbiAqL1xuZXhwb3J0IGNvbnN0IEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9KT1VSTkVZX0JVREdFVDogQXBwVGhlb3J5UHJvdGVjdGVkQXBpTGVnaXRpbWF0ZUpvdXJuZXlCdWRnZXQgPSBPYmplY3QuZnJlZXplKHtcbiAgd2luZG93U2Vjb25kczogMzAwLFxuICByZXF1ZXN0c1BlcldpbmRvd1BlcklwOiAyMDAwLFxuICBzdGFnZVRocm90dGxpbmdSYXRlUGVyU2Vjb25kOiAzMDAsXG4gIHN0YWdlVGhyb3R0bGluZ0J1cnN0OiA2MDAsXG4gIHNvdXJjZVJlY29yZDogXCJNMi1UQ0EvVEhFLTM3NTkgT0JTLUI1L1RDQS1QMy1hZGphY2VudDogdGhlIGVkZ2UgcmF0ZSBjYXAgYW5kIHRoZSBzdGFnZSB0aHJvdHRsaW5nIGJ1ZGdldCwgdGhlb3J5Y2xvdWQtYWkgaW5mcmEvbGliL3NlY3VyaXR5LWNvbnRyb2xzLmpzIChjcmVhdGVFZGdlV2ViQWNsIHJhdGVCYXNlZFN0YXRlbWVudCBsaW1pdCAyMDAwIC8gNS1taW51dGUgd2luZG93OyBDT05UUk9MX1BMQU5FX1RIUk9UVExJTkdfUkFURV9MSU1JVCAzMDAsIENPTlRST0xfUExBTkVfVEhST1RUTElOR19CVVJTVF9MSU1JVCA2MDApOyB0aGUgdmFsdWVzIGFyZSBkZWxpYmVyYXRlbHkgZ2VuZXJvdXMgYmVjYXVzZSBhIGNhcCB0aWdodCBlbm91Z2ggdG8gc2hhcGUgYSBwb3J0YWwgc2Vzc2lvbiB3b3VsZCBiZSBhIHNlbGYtRG9TXCIsXG59KTtcblxuLyoqXG4gKiBUaGUgcnVsZSBzZXQgZXZlcnkgcHJvdGVjdGVkIHB1YmxpYyBBUEkgc2hpcHMsIGluIGV2YWx1YXRpb24gb3JkZXIuXG4gKlxuICogU291cmNlIHJlY29yZCBwZXIgcnVsZSAoTTIsIHdhdmUgYHdhdmVfdDJfZmFfZndfMjAyNjEyMDZgLCBgVEhFLTM3NTlgKTpcbiAqXG4gKiAtIGBSYXRlTGltaXRQZXJJcGAgYW5kIHRoZSBmb3VyIG1hbmFnZWQgZ3JvdXBzIGFyZSB0aGUgZWRnZSB3ZWIgQUNMIGFzXG4gKiAgIHRoZW9yeWNsb3VkLWFpIGJ1aWx0IGl0IChgY3JlYXRlRWRnZVdlYkFjbGAsXG4gKiAgIGBpbmZyYS9saWIvc2VjdXJpdHktY29udHJvbHMuanNgKSDigJQgdGhlIGNvbXBsZXRlIHNoYXBlIHRoZSAyMDI2LTEyLTE3IGxhYlxuICogICBkZXBsb3kgZm91bmQgdGhlIG90aGVyIHR3byBhcHBsaWNhdGlvbnMgaGFkIGVhY2ggZ290IGEgZGlmZmVyZW50IHN1YnNldCBvZlxuICogICAoYGZhY3RvcnktcmVjZWlwdHMvd2F2ZXMvMjAyNi0xMi0wNi1yZW1lZGlhdGlvbi13YXZlL2xhYi1kZXBsb3ktMjAyNjEyMTcvUkVBRE1FLm1kYCkuXG4gKiAtIFRoZSBtYW5hZ2VkIHJ1bGUgZ3JvdXBzIGNhcnJ5IGBvdmVycmlkZUFjdGlvbjogbm9uZWAsIHdoaWNoIGluIFdBRlxuICogICBzZW1hbnRpY3MgbWVhbnMgdGhlIGdyb3VwJ3Mgb3duIEJsb2NrIGFjdGlvbnMgYXBwbHkuIFRoYXQgaXMgdGhlIHJlY29yZGVkXG4gKiAgIFdBRiBmaW5kaW5nIG9mIHRoZSBzYW1lIGxhYiByZWNlaXB0OiB0aGUgQUNMJ3MgY29tbWVudCBjbGFpbWVkIGZvdXIgZ3JvdXBzXG4gKiAgIGluIENvdW50LCB0aGUgZ3JvdXBzIHdlcmUgaW4gQmxvY2ssIGFuZCB0aGUgZnJvbnQncyBsZWdpdGltYXRlIGF1dG9tYXRpb25cbiAqICAgY2xpZW50cyB3ZXJlIHJlZnVzZWQuIFRoZSBDb3VudCBvdmVycmlkZXMgYmVsb3cgYXJlIHRoZSByZW1lZHkgdGhhdCByZWNlaXB0XG4gKiAgIG5hbWVzIOKAlCBcIkNvdW50IG92ZXJyaWRlcyBvbiB0aGUgYXV0b21hdGlvbi1hZmZlY3RpbmcgcnVsZXMsIG9ic2VydmVkIHRocm91Z2hcbiAqICAgdGhlIFdBRidzIGRlY2lzaW9ucyBiZWZvcmUgYW55dGhpbmcgaXMgZmxpcHBlZCBiYWNrXCIuIEF1dGhlb3J5J3MgcnVuXG4gKiAgIChgIzY4OWAsIFwiZWlnaHQgQm90IENvbnRyb2wgY2F0ZWdvcmllcyBjb3VudGluZ1wiKSBhbmQgVGhlb3J5TUNQJ3MgKGAjMTI2OWAsXG4gKiAgIFwidGhlIGVpZ2h0IENvdW50IG92ZXJyaWRlc1wiKSBsYW5kZWQgdGhlIHNhbWUgZWlnaHQgQm90IENvbnRyb2wgY2F0ZWdvcmllcy5cbiAqIC0gYEFXU01hbmFnZWRSdWxlc0NvbW1vblJ1bGVTZXRgIGFsc28gY291bnRzIGBOb1VzZXJBZ2VudF9IRUFERVJgLCB0aGUgcnVsZVxuICogICB0aGUgc2FtZSByZWNlaXB0IHJlY29yZHMgdGhlIHByb29mJ3Mgb3duIGBub2RlYCBjbGllbnQgbWVldGluZ1xuICogICAoXCJ0aGUgY29tbW9uIHJ1bGUgc2V0J3MgYE5vVXNlckFnZW50X0hFQURFUmAgd2FzIGNvbmZpcm1lZCBCbG9jayBpbiB0aGUgc2FtZVxuICogICB3YXksIGFuZCBpcyB0aGUgcnVsZSB0aGlzIHJlcG9zaXRvcnkncyBvd24gbm8tdXNlci1hZ2VudCByZXF1ZXN0IG1ldFwiKS5cbiAqICAgVGhhdCBvdmVycmlkZSBpcyBpbiB0aGUgY29tcGxldGUgc2hhcGUgYXMgYnVpbHQ7IGl0IGlzIGJyb2FkZXIgdGhhbiB0aGVcbiAqICAgZWlnaHQtY2F0ZWdvcnkgc2V0IHRoZSByZWNlaXB0cyBuYW1lLCBhbmQgaXQgaXMgbmFtZWQgaGVyZSBhcyBzdWNoLlxuICpcbiAqIEEgYmFzZWxpbmUgcnVsZSBpcyBub3QgYSBjb25zdW1lciBjaG9pY2U6IHRoZXJlIGlzIG5vIHByb3AgdGhhdCByZW1vdmVzLFxuICogcmVuYW1lcyBvciByZS1wcmlvcml0aXNlcyBvbmUuXG4gKi9cbmV4cG9ydCBjb25zdCBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfUlVMRV9CQVNFTElORTogcmVhZG9ubHkgQXBwVGhlb3J5UHJvdGVjdGVkQXBpQmFzZWxpbmVSdWxlW10gPSBPYmplY3QuZnJlZXplKFtcbiAgT2JqZWN0LmZyZWV6ZSh7XG4gICAgbmFtZTogXCJSYXRlTGltaXRQZXJJcFwiLFxuICAgIHByaW9yaXR5OiAwLFxuICAgIHJhdGVMaW1pdFBlcklwOiBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQucmVxdWVzdHNQZXJXaW5kb3dQZXJJcCxcbiAgICBzb3VyY2VSZWNvcmQ6IEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9KT1VSTkVZX0JVREdFVC5zb3VyY2VSZWNvcmQsXG4gIH0pLFxuICBPYmplY3QuZnJlZXplKHtcbiAgICBuYW1lOiBcIkFXU01hbmFnZWRSdWxlc0FtYXpvbklwUmVwdXRhdGlvbkxpc3RcIixcbiAgICBwcmlvcml0eTogMSxcbiAgICBtYW5hZ2VkUnVsZUdyb3VwTmFtZTogXCJBV1NNYW5hZ2VkUnVsZXNBbWF6b25JcFJlcHV0YXRpb25MaXN0XCIsXG4gICAgc291cmNlUmVjb3JkOiBcIk0yLVRDQS9USEUtMzc1OSBPQlMtQjU6IHRoZSBlZGdlIHdlYiBBQ0wgYXMgYnVpbHQsIHRoZW9yeWNsb3VkLWFpIGluZnJhL2xpYi9zZWN1cml0eS1jb250cm9scy5qcyBjcmVhdGVFZGdlV2ViQWNsIG1hbmFnZWRSdWxlKCdBV1NNYW5hZ2VkUnVsZXNBbWF6b25JcFJlcHV0YXRpb25MaXN0JywgMSk7IG9uZSBvZiB0aGUgZm91ciBtYW5hZ2VkIGdyb3VwcyBvZiB0aGUgY29tcGxldGUgc2hhcGUgdGhlIGxhYiBkZXBsb3kgb2YgMjAyNi0xMi0xNyBmb3VuZCB0aGUgb3RoZXIgdHdvIGFwcGxpY2F0aW9ucyBoYWQgZWFjaCBnb3QgYSBzdWJzZXQgb2ZcIixcbiAgfSksXG4gIE9iamVjdC5mcmVlemUoe1xuICAgIG5hbWU6IFwiQVdTTWFuYWdlZFJ1bGVzQ29tbW9uUnVsZVNldFwiLFxuICAgIHByaW9yaXR5OiAyLFxuICAgIG1hbmFnZWRSdWxlR3JvdXBOYW1lOiBcIkFXU01hbmFnZWRSdWxlc0NvbW1vblJ1bGVTZXRcIixcbiAgICBjb3VudGVkUnVsZXM6IE9iamVjdC5mcmVlemUoW1wiTm9Vc2VyQWdlbnRfSEVBREVSXCJdKSBhcyByZWFkb25seSBzdHJpbmdbXSxcbiAgICBzb3VyY2VSZWNvcmQ6IFwiTTItVENBL1RIRS0zNzU5IE9CUy1CNSBmb3IgdGhlIGdyb3VwIChjcmVhdGVFZGdlV2ViQWNsIG1hbmFnZWRSdWxlKCdBV1NNYW5hZ2VkUnVsZXNDb21tb25SdWxlU2V0JywgMikpOyB0aGUgTm9Vc2VyQWdlbnRfSEVBREVSIGNvdW50IG92ZXJyaWRlIGlzIHRoZSByZWNvcmRlZCBXQUYgZmluZGluZyBvZiB0aGUgMjAyNi0xMi0xNyBsYWIgZGVwbG95IChmYWN0b3J5LXJlY2VpcHRzIGxhYi1kZXBsb3ktMjAyNjEyMTcvUkVBRE1FLm1kOiB0aGUgY29tbW9uIHJ1bGUgc2V0J3MgTm9Vc2VyQWdlbnRfSEVBREVSIHdhcyBjb25maXJtZWQgQmxvY2ssIGFuZCBpcyB0aGUgcnVsZSB0aGUgcHJvb2YncyBvd24gbm8tdXNlci1hZ2VudCByZXF1ZXN0IG1ldCkgYW5kIGlzIGluIHRoZSBjb21wbGV0ZSBzaGFwZSBhcyBidWlsdCAoRURHRV9XQUZfQ09VTlRFRF9NQU5BR0VEX1JVTEVTKVwiLFxuICB9KSxcbiAgT2JqZWN0LmZyZWV6ZSh7XG4gICAgbmFtZTogXCJBV1NNYW5hZ2VkUnVsZXNLbm93bkJhZElucHV0c1J1bGVTZXRcIixcbiAgICBwcmlvcml0eTogMyxcbiAgICBtYW5hZ2VkUnVsZUdyb3VwTmFtZTogXCJBV1NNYW5hZ2VkUnVsZXNLbm93bkJhZElucHV0c1J1bGVTZXRcIixcbiAgICBzb3VyY2VSZWNvcmQ6IFwiTTItVENBL1RIRS0zNzU5IE9CUy1CNTogdGhlIGVkZ2Ugd2ViIEFDTCBhcyBidWlsdCwgdGhlb3J5Y2xvdWQtYWkgaW5mcmEvbGliL3NlY3VyaXR5LWNvbnRyb2xzLmpzIGNyZWF0ZUVkZ2VXZWJBY2wgbWFuYWdlZFJ1bGUoJ0FXU01hbmFnZWRSdWxlc0tub3duQmFkSW5wdXRzUnVsZVNldCcsIDMpXCIsXG4gIH0pLFxuICBPYmplY3QuZnJlZXplKHtcbiAgICBuYW1lOiBcIkFXU01hbmFnZWRSdWxlc0JvdENvbnRyb2xSdWxlU2V0XCIsXG4gICAgcHJpb3JpdHk6IDQsXG4gICAgbWFuYWdlZFJ1bGVHcm91cE5hbWU6IFwiQVdTTWFuYWdlZFJ1bGVzQm90Q29udHJvbFJ1bGVTZXRcIixcbiAgICBjb3VudGVkUnVsZXM6IE9iamVjdC5mcmVlemUoW1xuICAgICAgXCJDYXRlZ29yeUh0dHBMaWJyYXJ5XCIsXG4gICAgICBcIkNhdGVnb3J5TWlzY2VsbGFuZW91c1wiLFxuICAgICAgXCJDYXRlZ29yeU1vbml0b3JpbmdcIixcbiAgICAgIFwiQ2F0ZWdvcnlTY3JhcGluZ0ZyYW1ld29ya1wiLFxuICAgICAgXCJDYXRlZ29yeUFJXCIsXG4gICAgICBcIlNpZ25hbEF1dG9tYXRlZEJyb3dzZXJcIixcbiAgICAgIFwiU2lnbmFsS25vd25Cb3REYXRhQ2VudGVyXCIsXG4gICAgICBcIlNpZ25hbE5vbkJyb3dzZXJVc2VyQWdlbnRcIixcbiAgICBdKSBhcyByZWFkb25seSBzdHJpbmdbXSxcbiAgICBzb3VyY2VSZWNvcmQ6IFwiTTItVENBL1RIRS0zNzU5IE9CUy1CNSBmb3IgdGhlIGdyb3VwIChjcmVhdGVFZGdlV2ViQWNsIG1hbmFnZWRSdWxlKCdBV1NNYW5hZ2VkUnVsZXNCb3RDb250cm9sUnVsZVNldCcsIDQpKTsgdGhlIGVpZ2h0IENvdW50IGNhdGVnb3JpZXMgYXJlIHdoYXQgdGhlIDIwMjYtMTItMTcgbGFiIHJlY2VpcHQgcmVjb3JkcyBhcyB0aGUgcmVtZWR5IGZvciBpdHMgV0FGIGZpbmRpbmcgYW5kIGFzIGxhbmRlZCBieSBBdXRoZW9yeSAoIzY4OSwgZWlnaHQgQm90IENvbnRyb2wgY2F0ZWdvcmllcyBjb3VudGluZykgYW5kIFRoZW9yeU1DUCAoIzEyNjksIHRoZSBlaWdodCBDb3VudCBvdmVycmlkZXMpXCIsXG4gIH0pLFxuXSk7XG5cbi8qKlxuICogVGhlIGhpZ2hlc3QgcHJpb3JpdHkgYW55IGJhc2VsaW5lIHJ1bGUgb2NjdXBpZXMuIEFuIGFkZGl0aW9uIG11c3Qgc29ydCBhZnRlclxuICogaXQuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBwcm90ZWN0ZWRBcGlCYXNlbGluZU1heFByaW9yaXR5KCk6IG51bWJlciB7XG4gIHJldHVybiBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfUlVMRV9CQVNFTElORS5yZWR1Y2UoKGhpZ2hlc3QsIHJ1bGUpID0+IE1hdGgubWF4KGhpZ2hlc3QsIHJ1bGUucHJpb3JpdHkpLCAwKTtcbn1cblxuLyoqXG4gKiBWYWxpZGF0ZSBhbiBhcHBsaWNhdGlvbidzIHJ1bGUgYWRkaXRpb25zIGFnYWluc3QgdGhlIHNoaXBwZWQgYmFzZWxpbmUuXG4gKlxuICogRXZlcnkgcmVmdXNhbCBuYW1lcyB0aGUgYWRkaXRpb24gYW5kIHRoZSBiYXNlbGluZSBydWxlIG9yIGJ1ZGdldCBpdCBicmVha3M6XG4gKiBhbiBhZGRpdGlvbiB0aGF0IGNvbGxpZGVzIHdpdGggdGhlIGJhc2VsaW5lIGlzIHJlZnVzZWQgYnkgc3ludGhlc2lzaW5nLCBub3RcbiAqIHNpbGVudGx5IHJlb3JkZXJlZC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHZhbGlkYXRlUHJvdGVjdGVkQXBpUnVsZUFkZGl0aW9ucyhcbiAgYWRkaXRpb25zOiByZWFkb25seSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWRkaXRpb25bXSB8IHVuZGVmaW5lZCxcbik6IHJlYWRvbmx5IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBZGRpdGlvbltdIHtcbiAgY29uc3QgaW5wdXQgPSBhZGRpdGlvbnMgPz8gW107XG4gIGNvbnN0IHNlZW5OYW1lcyA9IG5ldyBTZXQoQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX1JVTEVfQkFTRUxJTkUubWFwKChydWxlKSA9PiBydWxlLm5hbWUpKTtcbiAgY29uc3Qgc2VlblByaW9yaXRpZXMgPSBuZXcgU2V0KEFQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9SVUxFX0JBU0VMSU5FLm1hcCgocnVsZSkgPT4gcnVsZS5wcmlvcml0eSkpO1xuICBjb25zdCBiYXNlbGluZU1heCA9IHByb3RlY3RlZEFwaUJhc2VsaW5lTWF4UHJpb3JpdHkoKTtcbiAgY29uc3QgdmFsaWRhdGVkOiBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWRkaXRpb25bXSA9IFtdO1xuXG4gIGZvciAoY29uc3QgcmF3IG9mIGlucHV0KSB7XG4gICAgY29uc3QgbmFtZSA9IFN0cmluZyhyYXc/Lm5hbWUgPz8gXCJcIikudHJpbSgpO1xuICAgIGlmICghbmFtZSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBcIkFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIGEgcnVsZSBhZGRpdGlvbiB3aXRob3V0IHByb3BzLm5hbWU6IGFuIHVubmFtZWQgcnVsZSBjYW5ub3QgYmUgYXR0cmlidXRlZCBpbiBhIFdBRiBkZWNpc2lvblwiLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKHNlZW5OYW1lcy5oYXMobmFtZSkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHRoZSBydWxlIGFkZGl0aW9uICcke25hbWV9JzogaXQgY29sbGlkZXMgd2l0aCBhIHNoaXBwZWQgYmFzZWxpbmUgcnVsZSBvZiB0aGUgc2FtZSBuYW1lLCBhbmQgYW4gYWRkaXRpb24gY2Fubm90IHJlcGxhY2UsIHJlbmFtZSBvciByZS1wcmlvcml0aXNlIHRoZSBiYXNlbGluZWAsXG4gICAgICApO1xuICAgIH1cbiAgICBjb25zdCBwcmlvcml0eSA9IHJhdz8ucHJpb3JpdHk7XG4gICAgaWYgKCFOdW1iZXIuaXNJbnRlZ2VyKHByaW9yaXR5KSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgdGhlIHJ1bGUgYWRkaXRpb24gJyR7bmFtZX0nOiBwcm9wcy5wcmlvcml0eSBtdXN0IGJlIGFuIGludGVnZXIgKGdvdCAke1N0cmluZyhwcmlvcml0eSl9KWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAoKHByaW9yaXR5IGFzIG51bWJlcikgPD0gYmFzZWxpbmVNYXgpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHRoZSBydWxlIGFkZGl0aW9uICcke25hbWV9JzogcHJpb3JpdHkgJHtwcmlvcml0eX0gaXMgbm90IGdyZWF0ZXIgdGhhbiB0aGUgYmFzZWxpbmUncyBoaWdoZXN0IHByaW9yaXR5ICR7YmFzZWxpbmVNYXh9LCBzbyB0aGUgYWRkaXRpb24gd291bGQgYmUgZXZhbHVhdGVkIGFoZWFkIG9mIHRoZSBzaGlwcGVkIGJhc2VsaW5lYCxcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChzZWVuUHJpb3JpdGllcy5oYXMocHJpb3JpdHkgYXMgbnVtYmVyKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgdGhlIHJ1bGUgYWRkaXRpb24gJyR7bmFtZX0nOiBwcmlvcml0eSAke3ByaW9yaXR5fSBpcyBhbHJlYWR5IHVzZWQgaW4gdGhpcyB3ZWIgQUNMYCxcbiAgICAgICk7XG4gICAgfVxuXG4gICAgY29uc3QgbWFuYWdlZCA9IHJhdz8ubWFuYWdlZFJ1bGVHcm91cE5hbWUgPT09IHVuZGVmaW5lZCA/IHVuZGVmaW5lZCA6IFN0cmluZyhyYXcubWFuYWdlZFJ1bGVHcm91cE5hbWUpLnRyaW0oKTtcbiAgICBjb25zdCByYXRlID0gcmF3Py5yYXRlTGltaXRQZXJJcDtcbiAgICBpZiAoKG1hbmFnZWQgPT09IHVuZGVmaW5lZCkgPT09IChyYXRlID09PSB1bmRlZmluZWQpKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyB0aGUgcnVsZSBhZGRpdGlvbiAnJHtuYW1lfSc6IGV4YWN0bHkgb25lIG9mIHByb3BzLm1hbmFnZWRSdWxlR3JvdXBOYW1lIGFuZCBwcm9wcy5yYXRlTGltaXRQZXJJcCBpcyByZXF1aXJlZGAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAobWFuYWdlZCAhPT0gdW5kZWZpbmVkICYmICFtYW5hZ2VkKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGkgcmVmdXNlcyB0aGUgcnVsZSBhZGRpdGlvbiAnJHtuYW1lfSc6IHByb3BzLm1hbmFnZWRSdWxlR3JvdXBOYW1lIGlzIGVtcHR5YCxcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChyYXRlICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIGNvbnN0IGxpbWl0ID0gTnVtYmVyKHJhdGUpO1xuICAgICAgaWYgKCFOdW1iZXIuaXNJbnRlZ2VyKGxpbWl0KSB8fCBsaW1pdCA8PSAwKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5UHJvdGVjdGVkUHVibGljQXBpIHJlZnVzZXMgdGhlIHJ1bGUgYWRkaXRpb24gJyR7bmFtZX0nOiBwcm9wcy5yYXRlTGltaXRQZXJJcCBtdXN0IGJlIGEgcG9zaXRpdmUgaW50ZWdlciBjb3VudCBvZiByZXF1ZXN0cyBwZXIgZml2ZS1taW51dGUgd2luZG93IChnb3QgJHtTdHJpbmcocmF0ZSl9KWAsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBpZiAobGltaXQgPCBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQucmVxdWVzdHNQZXJXaW5kb3dQZXJJcCkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVByb3RlY3RlZFB1YmxpY0FwaSByZWZ1c2VzIHRoZSBydWxlIGFkZGl0aW9uICcke25hbWV9JzogYSBwZXItSVAgY2FwIG9mICR7bGltaXR9IHJlcXVlc3RzIHBlciAke0FQUF9USEVPUllfUFJPVEVDVEVEX0FQSV9KT1VSTkVZX0JVREdFVC53aW5kb3dTZWNvbmRzfXMgaXMgdGlnaHRlciB0aGFuIHRoZSBiYXNlbGluZSdzIGxlZ2l0aW1hdGUtam91cm5leSBidWRnZXQgb2YgJHtBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQucmVxdWVzdHNQZXJXaW5kb3dQZXJJcH0sIHdoaWNoIGlzIGEgc2VsZi1Eb1Mgb24gdGhlIGFwcGxpY2F0aW9uJ3Mgb3duIGNsaWVudHM7IGdyb3cgdGhlIGJhc2VsaW5lIGluc3RlYWRgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgIH1cblxuICAgIHNlZW5OYW1lcy5hZGQobmFtZSk7XG4gICAgc2VlblByaW9yaXRpZXMuYWRkKHByaW9yaXR5IGFzIG51bWJlcik7XG4gICAgdmFsaWRhdGVkLnB1c2goeyAuLi5yYXcsIG5hbWUgfSk7XG4gIH1cblxuICByZXR1cm4gdmFsaWRhdGVkO1xufVxuXG4vKipcbiAqIEJ1aWxkIHRoZSB3ZWIgQUNMIHJ1bGVzIGZvciBhIHByb3RlY3RlZCBwdWJsaWMgQVBJOiB0aGUgc2hpcHBlZCBiYXNlbGluZSxcbiAqIHRoZW4gdGhlIGFwcGxpY2F0aW9uJ3MgYWRkaXRpb25zLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcHJvdGVjdGVkQXBpV2ViQWNsUnVsZXMoXG4gIGFkZGl0aW9uczogcmVhZG9ubHkgQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFkZGl0aW9uW10gfCB1bmRlZmluZWQsXG4gIG1ldHJpY1ByZWZpeDogc3RyaW5nLFxuKTogd2FmdjIuQ2ZuV2ViQUNMLlJ1bGVQcm9wZXJ0eVtdIHtcbiAgY29uc3QgcnVsZXM6IHdhZnYyLkNmbldlYkFDTC5SdWxlUHJvcGVydHlbXSA9IFtdO1xuICBmb3IgKGNvbnN0IHJ1bGUgb2YgQVBQX1RIRU9SWV9QUk9URUNURURfQVBJX1JVTEVfQkFTRUxJTkUpIHtcbiAgICBydWxlcy5wdXNoKFxuICAgICAgcnVsZS5yYXRlTGltaXRQZXJJcCAhPT0gdW5kZWZpbmVkXG4gICAgICAgID8gcmF0ZUJhc2VkUnVsZShydWxlLm5hbWUsIHJ1bGUucHJpb3JpdHksIHJ1bGUucmF0ZUxpbWl0UGVySXAsIEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBY3Rpb24uQkxPQ0ssIG1ldHJpY1ByZWZpeClcbiAgICAgICAgOiBtYW5hZ2VkR3JvdXBSdWxlKFxuICAgICAgICAgICAgcnVsZS5uYW1lLFxuICAgICAgICAgICAgcnVsZS5wcmlvcml0eSxcbiAgICAgICAgICAgIHJ1bGUubWFuYWdlZFJ1bGVHcm91cE5hbWUgPz8gcnVsZS5uYW1lLFxuICAgICAgICAgICAgQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbi5CTE9DSyxcbiAgICAgICAgICAgIHJ1bGUuY291bnRlZFJ1bGVzLFxuICAgICAgICAgICAgbWV0cmljUHJlZml4LFxuICAgICAgICAgICksXG4gICAgKTtcbiAgfVxuICBmb3IgKGNvbnN0IGFkZGl0aW9uIG9mIHZhbGlkYXRlUHJvdGVjdGVkQXBpUnVsZUFkZGl0aW9ucyhhZGRpdGlvbnMpKSB7XG4gICAgY29uc3QgYWN0aW9uID0gYWRkaXRpb24uYWN0aW9uID8/IEFwcFRoZW9yeVByb3RlY3RlZEFwaVJ1bGVBY3Rpb24uQkxPQ0s7XG4gICAgcnVsZXMucHVzaChcbiAgICAgIGFkZGl0aW9uLnJhdGVMaW1pdFBlcklwICE9PSB1bmRlZmluZWRcbiAgICAgICAgPyByYXRlQmFzZWRSdWxlKGFkZGl0aW9uLm5hbWUsIGFkZGl0aW9uLnByaW9yaXR5LCBhZGRpdGlvbi5yYXRlTGltaXRQZXJJcCwgYWN0aW9uLCBtZXRyaWNQcmVmaXgpXG4gICAgICAgIDogbWFuYWdlZEdyb3VwUnVsZShcbiAgICAgICAgICAgIGFkZGl0aW9uLm5hbWUsXG4gICAgICAgICAgICBhZGRpdGlvbi5wcmlvcml0eSxcbiAgICAgICAgICAgIGFkZGl0aW9uLm1hbmFnZWRSdWxlR3JvdXBOYW1lIGFzIHN0cmluZyxcbiAgICAgICAgICAgIGFjdGlvbixcbiAgICAgICAgICAgIGFkZGl0aW9uLmNvdW50ZWRSdWxlcyxcbiAgICAgICAgICAgIG1ldHJpY1ByZWZpeCxcbiAgICAgICAgICApLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIHJ1bGVzO1xufVxuXG5mdW5jdGlvbiByYXRlQmFzZWRSdWxlKFxuICBuYW1lOiBzdHJpbmcsXG4gIHByaW9yaXR5OiBudW1iZXIsXG4gIGxpbWl0OiBudW1iZXIsXG4gIGFjdGlvbjogQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbixcbiAgbWV0cmljUHJlZml4OiBzdHJpbmcsXG4pOiB3YWZ2Mi5DZm5XZWJBQ0wuUnVsZVByb3BlcnR5IHtcbiAgcmV0dXJuIHtcbiAgICBuYW1lLFxuICAgIHByaW9yaXR5LFxuICAgIGFjdGlvbjogcnVsZUFjdGlvbihhY3Rpb24pLFxuICAgIHN0YXRlbWVudDoge1xuICAgICAgcmF0ZUJhc2VkU3RhdGVtZW50OiB7XG4gICAgICAgIGxpbWl0LFxuICAgICAgICBhZ2dyZWdhdGVLZXlUeXBlOiBcIklQXCIsXG4gICAgICAgIC8vIFRoZSBjYXAgaXMgYSBjb3VudCBwZXIgZXZhbHVhdGlvbiB3aW5kb3csIGFuZCB0aGUgd2luZG93IGlzIGFcbiAgICAgICAgLy8gcHJvcGVydHkgb2YgdGhlIHJhdGUtYmFzZWQgc3RhdGVtZW50IOKAlCBub3Qgb2YgdGhlIHdlYiBBQ0wuIExlZnRcbiAgICAgICAgLy8gdW5zZXQgdGhlIHN0YXRlbWVudCB0YWtlcyB0aGUgV0FGdjIgZGVmYXVsdCAoMzAwIHMpLCB3aGljaCBpcyB0aGVcbiAgICAgICAgLy8gd2luZG93IGBKb3VybmV5QnVkZ2V0KClgIHB1Ymxpc2hlcyBhcyBpdHMgYnVkZ2V0OyB0aGUgY29uc3RydWN0XG4gICAgICAgIC8vIHN0YXRlcyB0aGUgd2luZG93IGl0IHNpemVkIHRoZSBjYXAgdG8sIHNvIGEgcmVhZGVyIG9mIHRoZSB0ZW1wbGF0ZVxuICAgICAgICAvLyAoYW5kIGEgY2hhbmdlIG9mIHRoZSBkZWZhdWx0KSBjYW5ub3Qgc2lsZW50bHkgcmUtcmVhZCB0aGUgYnVkZ2V0LlxuICAgICAgICBldmFsdWF0aW9uV2luZG93U2VjOiBBUFBfVEhFT1JZX1BST1RFQ1RFRF9BUElfSk9VUk5FWV9CVURHRVQud2luZG93U2Vjb25kcyxcbiAgICAgIH0sXG4gICAgfSxcbiAgICB2aXNpYmlsaXR5Q29uZmlnOiB2aXNpYmlsaXR5KGAke21ldHJpY1ByZWZpeH0tJHtuYW1lLnRvTG93ZXJDYXNlKCl9YCksXG4gIH07XG59XG5cbmZ1bmN0aW9uIG1hbmFnZWRHcm91cFJ1bGUoXG4gIG5hbWU6IHN0cmluZyxcbiAgcHJpb3JpdHk6IG51bWJlcixcbiAgbWFuYWdlZFJ1bGVHcm91cE5hbWU6IHN0cmluZyxcbiAgYWN0aW9uOiBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWN0aW9uLFxuICBjb3VudGVkUnVsZXM6IHJlYWRvbmx5IHN0cmluZ1tdIHwgdW5kZWZpbmVkLFxuICBtZXRyaWNQcmVmaXg6IHN0cmluZyxcbik6IHdhZnYyLkNmbldlYkFDTC5SdWxlUHJvcGVydHkge1xuICAvLyBBIG1hbmFnZWQgcnVsZSBncm91cCBjYXJyaWVzIGl0cyBvd24gcnVsZSBhY3Rpb25zLCBzbyB0aGUgc3RhdGVtZW50J3NcbiAgLy8gb3ZlcnJpZGUgYWN0aW9uIGRlY2lkZXMgd2hldGhlciB0aGV5IGFwcGx5IGF0IGFsbC4gYG5vbmVgIG1lYW5zIHRoZSBncm91cCdzXG4gIC8vIG93biBCbG9jayBhY3Rpb25zIGFwcGx5IOKAlCB0aGUgV0FGIGZpbmRpbmcgb2YgdGhlIDIwMjYtMTItMTcgbGFiIHJlY2VpcHQuIFRoZVxuICAvLyBjb3VudCBhY3Rpb24gb24gdGhlIHJ1bGUgaXRzZWxmIGlzIHRoZSByZW1lZHkgdGhlIHNhbWUgcmVjZWlwdCBuYW1lczogdGhlXG4gIC8vIGdyb3VwJ3MgZGVjaXNpb24gaXMgc3RpbGwgcmVuZGVyZWQsIGFuZCB0aGUgb3ZlcnJpZGRlbiBydWxlcyBvYnNlcnZlIGluc3RlYWRcbiAgLy8gb2YgcmVmdXNpbmcuXG4gIGNvbnN0IG92ZXJyaWRlQWN0aW9uID0gYWN0aW9uID09PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWN0aW9uLkNPVU5UID8geyBjb3VudDoge30gfSA6IHsgbm9uZToge30gfTtcbiAgY29uc3Qgb3ZlcnJpZGVzID0gKGNvdW50ZWRSdWxlcyA/PyBbXSkubWFwKChydWxlKSA9PiAoeyBuYW1lOiBydWxlLCBhY3Rpb25Ub1VzZTogeyBjb3VudDoge30gfSB9KSk7XG4gIHJldHVybiB7XG4gICAgbmFtZSxcbiAgICBwcmlvcml0eSxcbiAgICBvdmVycmlkZUFjdGlvbixcbiAgICBzdGF0ZW1lbnQ6IHtcbiAgICAgIG1hbmFnZWRSdWxlR3JvdXBTdGF0ZW1lbnQ6IHtcbiAgICAgICAgdmVuZG9yTmFtZTogXCJBV1NcIixcbiAgICAgICAgbmFtZTogbWFuYWdlZFJ1bGVHcm91cE5hbWUsXG4gICAgICAgIC4uLihvdmVycmlkZXMubGVuZ3RoID4gMCA/IHsgcnVsZUFjdGlvbk92ZXJyaWRlczogb3ZlcnJpZGVzIH0gOiB7fSksXG4gICAgICB9LFxuICAgIH0sXG4gICAgdmlzaWJpbGl0eUNvbmZpZzogdmlzaWJpbGl0eShgJHttZXRyaWNQcmVmaXh9LSR7bmFtZS50b0xvd2VyQ2FzZSgpfWApLFxuICB9O1xufVxuXG5mdW5jdGlvbiBydWxlQWN0aW9uKGFjdGlvbjogQXBwVGhlb3J5UHJvdGVjdGVkQXBpUnVsZUFjdGlvbik6IHsgYmxvY2s/OiBSZWNvcmQ8c3RyaW5nLCBuZXZlcj47IGNvdW50PzogUmVjb3JkPHN0cmluZywgbmV2ZXI+IH0ge1xuICByZXR1cm4gYWN0aW9uID09PSBBcHBUaGVvcnlQcm90ZWN0ZWRBcGlSdWxlQWN0aW9uLkNPVU5UID8geyBjb3VudDoge30gfSA6IHsgYmxvY2s6IHt9IH07XG59XG5cbmZ1bmN0aW9uIHZpc2liaWxpdHkobWV0cmljTmFtZTogc3RyaW5nKTogd2FmdjIuQ2ZuV2ViQUNMLlZpc2liaWxpdHlDb25maWdQcm9wZXJ0eSB7XG4gIHJldHVybiB7XG4gICAgY2xvdWRXYXRjaE1ldHJpY3NFbmFibGVkOiB0cnVlLFxuICAgIG1ldHJpY05hbWU6IHNhbml0aXplV2FmTWV0cmljTmFtZShtZXRyaWNOYW1lKSxcbiAgICBzYW1wbGVkUmVxdWVzdHNFbmFibGVkOiB0cnVlLFxuICB9O1xufVxuXG4vKipcbiAqIFdBRnYyIG1ldHJpYyBuYW1lcyBhZG1pdCBsZXR0ZXJzLCBkaWdpdHMgYW5kIGAtX2AsIGFuZCBtdXN0IGJlIHVuZGVyIDEyOFxuICogY2hhcmFjdGVycy5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHNhbml0aXplV2FmTWV0cmljTmFtZShpbnB1dDogc3RyaW5nKTogc3RyaW5nIHtcbiAgY29uc3Qgc2FuaXRpemVkID0gU3RyaW5nKGlucHV0ID8/IFwiXCIpLnJlcGxhY2UoL1teQS1aYS16MC05Xy1dL2csIFwiXCIpO1xuICByZXR1cm4gc2FuaXRpemVkLnNsaWNlKDAsIDEyNykgfHwgXCJBcHBUaGVvcnlQcm90ZWN0ZWRQdWJsaWNBcGlcIjtcbn1cbiJdfQ==