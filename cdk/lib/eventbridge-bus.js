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
exports.AppTheoryEventBridgeBus = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const events = __importStar(require("aws-cdk-lib/aws-events"));
const constructs_1 = require("constructs");
const secure_defaults_1 = require("./private/secure-defaults");
/**
 * Opinionated custom EventBridge bus with explicit cross-account publish allowlist.
 */
class AppTheoryEventBridgeBus extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryEventBridgeBus", version: "7.12.0-rc.1" };
    eventBus;
    policies = [];
    /**
     * The owning-account resource policy attached under a derived naming context.
     */
    owningAccountPolicy;
    allowedAccounts = new Set();
    constructor(scope, id, props = {}) {
        super(scope, id);
        this.eventBus = new events.EventBus(this, "Bus", {
            eventBusName: props.eventBusName,
            description: props.description,
        });
        const attachOwningAccountPolicy = props.owningAccountResourcePolicy ?? ((0, secure_defaults_1.secureDefaults)(props.namingContext) ? true : undefined);
        if (attachOwningAccountPolicy === true) {
            this.allowOwningAccount();
        }
        for (const accountId of props.allowedAccountIds ?? []) {
            this.allowAccount(accountId);
        }
    }
    /**
     * Attaches the owning-account resource policy.
     *
     * Security Hub EventBridge.3 requires a custom bus to carry a resource-based
     * policy. The policy grants the owning account `events:*` on this bus, so every
     * same-account principal keeps exactly the access IAM already gives it, and no
     * other account is admitted.
     *
     * Call this at most once. Under a derived naming context the constructor
     * already attaches it, so pass `owningAccountResourcePolicy: false` when you
     * want to choose the moment yourself.
     *
     * @see https://docs.aws.amazon.com/securityhub/latest/userguide/eventbridge-controls.html
     */
    allowOwningAccount() {
        if (this.owningAccountPolicy !== undefined) {
            throw new Error("AppTheoryEventBridgeBus already attaches its owning-account resource policy; pass owningAccountResourcePolicy: false to attach it yourself");
        }
        const stack = aws_cdk_lib_1.Stack.of(this);
        const policy = new events.CfnEventBusPolicy(this, "OwningAccountPolicy", {
            eventBusName: this.eventBus.eventBusName,
            statementId: "AllowOwningAccount",
            statement: {
                Effect: "Allow",
                Action: "events:*",
                Principal: {
                    AWS: stack.formatArn({ service: "iam", region: "", account: stack.account, resource: "root" }),
                },
                Resource: this.eventBus.eventBusArn,
            },
        });
        this.owningAccountPolicy = policy;
        return policy;
    }
    /**
     * Adds a single account ID to the cross-account publish allowlist.
     */
    allowAccount(accountId) {
        const normalized = normalizeAccountId(accountId);
        validateAccountId(normalized);
        if (this.allowedAccounts.has(normalized)) {
            throw new Error(`AppTheoryEventBridgeBus: duplicate allowed account ID ${normalized}`);
        }
        const index = this.policies.length + 1;
        const policy = new events.CfnEventBusPolicy(this, `AllowAccount${index}`, {
            eventBusName: this.eventBus.eventBusName,
            statementId: `AllowPutEvents${index}`,
            statement: {
                Effect: "Allow",
                Action: "events:PutEvents",
                Principal: { AWS: normalized },
                Resource: this.eventBus.eventBusArn,
            },
        });
        this.allowedAccounts.add(normalized);
        this.policies.push(policy);
        return policy;
    }
}
exports.AppTheoryEventBridgeBus = AppTheoryEventBridgeBus;
function normalizeAccountId(raw) {
    return String(raw ?? "").trim();
}
function validateAccountId(accountId) {
    if (!accountId) {
        throw new Error("AppTheoryEventBridgeBus: allowedAccountIds cannot contain empty values");
    }
    if (aws_cdk_lib_1.Token.isUnresolved(accountId)) {
        return;
    }
    if (!/^\d{12}$/.test(accountId)) {
        throw new Error("AppTheoryEventBridgeBus: allowedAccountIds must be 12-digit AWS account IDs");
    }
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZXZlbnRicmlkZ2UtYnVzLmpzIiwic291cmNlcyI6WyJldmVudGJyaWRnZS1idXMudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUEyQztBQUMzQyxNQUFZLE1BQU0sbURBQStCO0FBQ2pELDJDQUF1QztBQUd2QywrREFBMkQ7QUE2QzNEOztHQUVHO0FBQ0gsNkJBQXFDLFNBQVEsc0JBQVM7O0lBQ3BDLFFBQVEsQ0FBa0I7SUFDMUIsUUFBUSxHQUErQixFQUFFLENBQUM7SUFFMUQ7O09BRUc7SUFDYSxtQkFBbUIsQ0FBNEI7SUFFOUMsZUFBZSxHQUFHLElBQUksR0FBRyxFQUFVLENBQUM7SUFFckQsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUFLLEdBQWlDLEVBQUU7UUFDaEYsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixJQUFJLENBQUMsUUFBUSxHQUFHLElBQUksTUFBTSxDQUFDLFFBQVEsQ0FBQyxJQUFJLEVBQUUsS0FBSyxFQUFFO1lBQy9DLFlBQVksRUFBRSxLQUFLLENBQUMsWUFBWTtZQUNoQyxXQUFXLEVBQUUsS0FBSyxDQUFDLFdBQVc7U0FDL0IsQ0FBQyxDQUFDO1FBRUgsTUFBTSx5QkFBeUIsR0FDN0IsS0FBSyxDQUFDLDJCQUEyQixJQUFJLENBQUMsSUFBQSxnQ0FBYyxFQUFDLEtBQUssQ0FBQyxhQUFhLENBQUMsQ0FBQyxDQUFDLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQyxTQUFTLENBQUMsQ0FBQztRQUNoRyxJQUFJLHlCQUF5QixLQUFLLElBQUksRUFBRSxDQUFDO1lBQ3ZDLElBQUksQ0FBQyxrQkFBa0IsRUFBRSxDQUFDO1FBQzVCLENBQUM7UUFFRCxLQUFLLE1BQU0sU0FBUyxJQUFJLEtBQUssQ0FBQyxpQkFBaUIsSUFBSSxFQUFFLEVBQUUsQ0FBQztZQUN0RCxJQUFJLENBQUMsWUFBWSxDQUFDLFNBQVMsQ0FBQyxDQUFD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LElBQUksS0FBSyxDQUFDLDZFQUE2RSxDQUFDLENBQUM7SUFDakcsQ0FBQztBQUNILENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBTdGFjaywgVG9rZW4gfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGV2ZW50cyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWV2ZW50c1wiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHR5cGUgeyBBcHBUaGVvcnlOYW1pbmdDb250ZXh0IH0gZnJvbSBcIi4vbmFtaW5nLWNvbnRleHRcIjtcbmltcG9ydCB7IHNlY3VyZURlZmF1bHRzIH0gZnJvbSBcIi4vcHJpdmF0ZS9zZWN1cmUtZGVmYXVsdHNcIjtcblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlFdmVudEJyaWRnZUJ1c1Byb3BzIHtcbiAgLyoqXG4gICAqIE9wdGlvbmFsIGN1c3RvbSBldmVudCBidXMgbmFtZS5cbiAgICogQGRlZmF1bHQgLSBDbG91ZEZvcm1hdGlvbi1nZW5lcmF0ZWQgbmFtZVxuICAgKi9cbiAgcmVhZG9ubHkgZXZlbnRCdXNOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBldmVudCBidXMgZGVzY3JpcHRpb24uXG4gICAqIEBkZWZhdWx0IC0gbm8gZGVzY3JpcHRpb25cbiAgICovXG4gIHJlYWRvbmx5IGRlc2NyaXB0aW9uPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBFeHBsaWNpdCBjcm9zcy1hY2NvdW50IGFsbG93bGlzdCBmb3IgYGV2ZW50czpQdXRFdmVudHNgLlxuICAgKiBQYXJ0bmVycyBjYW4gYmUgb25ib2FyZGVkIG9uZSBhY2NvdW50IGF0IGEgdGltZSBieSBhZGRpbmcgSURzIGhlcmUuXG4gICAqIEBkZWZhdWx0IFtdXG4gICAqL1xuICByZWFkb25seSBhbGxvd2VkQWNjb3VudElkcz86IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBuYW1pbmcgY29udGV4dC4gVW5kZXIgYSBkZXJpdmVkIGNvbnRleHQgdGhlIGJ1cyB0YWtlcyBhXG4gICAqIHJlc291cmNlLWJhc2VkIHBvbGljeSB0aGF0IGFkbWl0cyBvbmx5IHRoZSBvd25pbmcgYWNjb3VudCwgd2hpY2ggaXMgd2hhdFxuICAgKiBTZWN1cml0eSBIdWIgRXZlbnRCcmlkZ2UuMyBhc2tzIGZvci5cbiAgICpcbiAgICogV2l0aCBubyBjb250ZXh0IHRoZSBjb25zdHJ1Y3Qgc3ludGhlc2l6ZXMgZXhhY3RseSBhcyBiZWZvcmUuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgbmFtaW5nQ29udGV4dD86IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQ7XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgdG8gYXR0YWNoIHRoZSBvd25pbmctYWNjb3VudCByZXNvdXJjZSBwb2xpY3kuXG4gICAqXG4gICAqIEF0dGFjaGluZyBpdCBjbG9zZXMgdGhlIGJ1cyB0byBldmVyeSBwcmluY2lwYWwgZXhjZXB0IHRoZSBvd25pbmcgYWNjb3VudCxcbiAgICogd2hpY2ggcHJlc2VydmVzIHRvZGF5J3Mgc2FtZS1hY2NvdW50IGJlaGF2aW91ciB3aGlsZSBzYXRpc2Z5aW5nXG4gICAqIEV2ZW50QnJpZGdlLjMuIFNldCBmYWxzZSB0byBhdHRhY2ggb25seSB5b3VyIG93biBzdGF0ZW1lbnRzLlxuICAgKlxuICAgKiBAZGVmYXVsdCB0cnVlIHVuZGVyIGEgZGVyaXZlZCBuYW1pbmcgY29udGV4dCwgb3RoZXJ3aXNlIHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgb3duaW5nQWNjb3VudFJlc291cmNlUG9saWN5PzogYm9vbGVhbjtcbn1cblxuLyoqXG4gKiBPcGluaW9uYXRlZCBjdXN0b20gRXZlbnRCcmlkZ2UgYnVzIHdpdGggZXhwbGljaXQgY3Jvc3MtYWNjb3VudCBwdWJsaXNoIGFsbG93bGlzdC5cbiAqL1xuZXhwb3J0IGNsYXNzIEFwcFRoZW9yeUV2ZW50QnJpZGdlQnVzIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgcHVibGljIHJlYWRvbmx5IGV2ZW50QnVzOiBldmVudHMuRXZlbnRCdXM7XG4gIHB1YmxpYyByZWFkb25seSBwb2xpY2llczogZXZlbnRzLkNmbkV2ZW50QnVzUG9saWN5W10gPSBbXTtcblxuICAvKipcbiAgICogVGhlIG93bmluZy1hY2NvdW50IHJlc291cmNlIHBvbGljeSBhdHRhY2hlZCB1bmRlciBhIGRlcml2ZWQgbmFtaW5nIGNvbnRleHQuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgb3duaW5nQWNjb3VudFBvbGljeT86IGV2ZW50cy5DZm5FdmVudEJ1c1BvbGljeTtcblxuICBwcml2YXRlIHJlYWRvbmx5IGFsbG93ZWRBY2NvdW50cyA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlFdmVudEJyaWRnZUJ1c1Byb3BzID0ge30pIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgdGhpcy5ldmVudEJ1cyA9IG5ldyBldmVudHMuRXZlbnRCdXModGhpcywgXCJCdXNcIiwge1xuICAgICAgZXZlbnRCdXNOYW1lOiBwcm9wcy5ldmVudEJ1c05hbWUsXG4gICAgICBkZXNjcmlwdGlvbjogcHJvcHMuZGVzY3JpcHRpb24sXG4gICAgfSk7XG5cbiAgICBjb25zdCBhdHRhY2hPd25pbmdBY2NvdW50UG9saWN5ID1cbiAgICAgIHByb3BzLm93bmluZ0FjY291bnRSZXNvdXJjZVBvbGljeSA/PyAoc2VjdXJlRGVmYXVsdHMocHJvcHMubmFtaW5nQ29udGV4dCkgPyB0cnVlIDogdW5kZWZpbmVkKTtcbiAgICBpZiAoYXR0YWNoT3duaW5nQWNjb3VudFBvbGljeSA9PT0gdHJ1ZSkge1xuICAgICAgdGhpcy5hbGxvd093bmluZ0FjY291bnQoKTtcbiAgICB9XG5cbiAgICBmb3IgKGNvbnN0IGFjY291bnRJZCBvZiBwcm9wcy5hbGxvd2VkQWNjb3VudElkcyA/PyBbXSkge1xuICAgICAgdGhpcy5hbGxvd0FjY291bnQoYWNjb3VudElkKTtcbiAgICB9XG4gIH1cblxuICAvKipcbiAgICogQXR0YWNoZXMgdGhlIG93bmluZy1hY2NvdW50IHJlc291cmNlIHBvbGljeS5cbiAgICpcbiAgICogU2VjdXJpdHkgSHViIEV2ZW50QnJpZGdlLjMgcmVxdWlyZXMgYSBjdXN0b20gYnVzIHRvIGNhcnJ5IGEgcmVzb3VyY2UtYmFzZWRcbiAgICogcG9saWN5LiBUaGUgcG9saWN5IGdyYW50cyB0aGUgb3duaW5nIGFjY291bnQgYGV2ZW50czoqYCBvbiB0aGlzIGJ1cywgc28gZXZlcnlcbiAgICogc2FtZS1hY2NvdW50IHByaW5jaXBhbCBrZWVwcyBleGFjdGx5IHRoZSBhY2Nlc3MgSUFNIGFscmVhZHkgZ2l2ZXMgaXQsIGFuZCBub1xuICAgKiBvdGhlciBhY2NvdW50IGlzIGFkbWl0dGVkLlxuICAgKlxuICAgKiBDYWxsIHRoaXMgYXQgbW9zdCBvbmNlLiBVbmRlciBhIGRlcml2ZWQgbmFtaW5nIGNvbnRleHQgdGhlIGNvbnN0cnVjdG9yXG4gICAqIGFscmVhZHkgYXR0YWNoZXMgaXQsIHNvIHBhc3MgYG93bmluZ0FjY291bnRSZXNvdXJjZVBvbGljeTogZmFsc2VgIHdoZW4geW91XG4gICAqIHdhbnQgdG8gY2hvb3NlIHRoZSBtb21lbnQgeW91cnNlbGYuXG4gICAqXG4gICAqIEBzZWUgaHR0cHM6Ly9kb2NzLmF3cy5hbWF6b24uY29tL3NlY3VyaXR5aHViL2xhdGVzdC91c2VyZ3VpZGUvZXZlbnRicmlkZ2UtY29udHJvbHMuaHRtbFxuICAgKi9cbiAgcHVibGljIGFsbG93T3duaW5nQWNjb3VudCgpOiBldmVudHMuQ2ZuRXZlbnRCdXNQb2xpY3kge1xuICAgIGlmICh0aGlzLm93bmluZ0FjY291bnRQb2xpY3kgIT09IHVuZGVmaW5lZCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBcIkFwcFRoZW9yeUV2ZW50QnJpZGdlQnVzIGFscmVhZHkgYXR0YWNoZXMgaXRzIG93bmluZy1hY2NvdW50IHJlc291cmNlIHBvbGljeTsgcGFzcyBvd25pbmdBY2NvdW50UmVzb3VyY2VQb2xpY3k6IGZhbHNlIHRvIGF0dGFjaCBpdCB5b3Vyc2VsZlwiLFxuICAgICAgKTtcbiAgICB9XG4gICAgY29uc3Qgc3RhY2sgPSBTdGFjay5vZih0aGlzKTtcbiAgICBjb25zdCBwb2xpY3kgPSBuZXcgZXZlbnRzLkNmbkV2ZW50QnVzUG9saWN5KHRoaXMsIFwiT3duaW5nQWNjb3VudFBvbGljeVwiLCB7XG4gICAgICBldmVudEJ1c05hbWU6IHRoaXMuZXZlbnRCdXMuZXZlbnRCdXNOYW1lLFxuICAgICAgc3RhdGVtZW50SWQ6IFwiQWxsb3dPd25pbmdBY2NvdW50XCIsXG4gICAgICBzdGF0ZW1lbnQ6IHtcbiAgICAgICAgRWZmZWN0OiBcIkFsbG93XCIsXG4gICAgICAgIEFjdGlvbjogXCJldmVudHM6KlwiLFxuICAgICAgICBQcmluY2lwYWw6IHtcbiAgICAgICAgICBBV1M6IHN0YWNrLmZvcm1hdEFybih7IHNlcnZpY2U6IFwiaWFtXCIsIHJlZ2lvbjogXCJcIiwgYWNjb3VudDogc3RhY2suYWNjb3VudCwgcmVzb3VyY2U6IFwicm9vdFwiIH0pLFxuICAgICAgICB9LFxuICAgICAgICBSZXNvdXJjZTogdGhpcy5ldmVudEJ1cy5ldmVudEJ1c0FybixcbiAgICAgIH0sXG4gICAgfSk7XG4gICAgKHRoaXMgYXMgeyBvd25pbmdBY2NvdW50UG9saWN5PzogZXZlbnRzLkNmbkV2ZW50QnVzUG9saWN5IH0pLm93bmluZ0FjY291bnRQb2xpY3kgPSBwb2xpY3k7XG4gICAgcmV0dXJuIHBvbGljeTtcbiAgfVxuXG4gIC8qKlxuICAgKiBBZGRzIGEgc2luZ2xlIGFjY291bnQgSUQgdG8gdGhlIGNyb3NzLWFjY291bnQgcHVibGlzaCBhbGxvd2xpc3QuXG4gICAqL1xuICBwdWJsaWMgYWxsb3dBY2NvdW50KGFjY291bnRJZDogc3RyaW5nKTogZXZlbnRzLkNmbkV2ZW50QnVzUG9saWN5IHtcbiAgICBjb25zdCBub3JtYWxpemVkID0gbm9ybWFsaXplQWNjb3VudElkKGFjY291bnRJZCk7XG4gICAgdmFsaWRhdGVBY2NvdW50SWQobm9ybWFsaXplZCk7XG5cbiAgICBpZiAodGhpcy5hbGxvd2VkQWNjb3VudHMuaGFzKG5vcm1hbGl6ZWQpKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeUV2ZW50QnJpZGdlQnVzOiBkdXBsaWNhdGUgYWxsb3dlZCBhY2NvdW50IElEICR7bm9ybWFsaXplZH1gKTtcbiAgICB9XG5cbiAgICBjb25zdCBpbmRleCA9IHRoaXMucG9saWNpZXMubGVuZ3RoICsgMTtcbiAgICBjb25zdCBwb2xpY3kgPSBuZXcgZXZlbnRzLkNmbkV2ZW50QnVzUG9saWN5KHRoaXMsIGBBbGxvd0FjY291bnQke2luZGV4fWAsIHtcbiAgICAgIGV2ZW50QnVzTmFtZTogdGhpcy5ldmVudEJ1cy5ldmVudEJ1c05hbWUsXG4gICAgICBzdGF0ZW1lbnRJZDogYEFsbG93UHV0RXZlbnRzJHtpbmRleH1gLFxuICAgICAgc3RhdGVtZW50OiB7XG4gICAgICAgIEVmZmVjdDogXCJBbGxvd1wiLFxuICAgICAgICBBY3Rpb246IFwiZXZlbnRzOlB1dEV2ZW50c1wiLFxuICAgICAgICBQcmluY2lwYWw6IHsgQVdTOiBub3JtYWxpemVkIH0sXG4gICAgICAgIFJlc291cmNlOiB0aGlzLmV2ZW50QnVzLmV2ZW50QnVzQXJuLFxuICAgICAgfSxcbiAgICB9KTtcblxuICAgIHRoaXMuYWxsb3dlZEFjY291bnRzLmFkZChub3JtYWxpemVkKTtcbiAgICB0aGlzLnBvbGljaWVzLnB1c2gocG9saWN5KTtcbiAgICByZXR1cm4gcG9saWN5O1xuICB9XG59XG5cbmZ1bmN0aW9uIG5vcm1hbGl6ZUFjY291bnRJZChyYXc6IHN0cmluZyk6IHN0cmluZyB7XG4gIHJldHVybiBTdHJpbmcocmF3ID8/IFwiXCIpLnRyaW0oKTtcbn1cblxuZnVuY3Rpb24gdmFsaWRhdGVBY2NvdW50SWQoYWNjb3VudElkOiBzdHJpbmcpOiB2b2lkIHtcbiAgaWYgKCFhY2NvdW50SWQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlFdmVudEJyaWRnZUJ1czogYWxsb3dlZEFjY291bnRJZHMgY2Fubm90IGNvbnRhaW4gZW1wdHkgdmFsdWVzXCIpO1xuICB9XG4gIGlmIChUb2tlbi5pc1VucmVzb2x2ZWQoYWNjb3VudElkKSkge1xuICAgIHJldHVybjtcbiAgfVxuICBpZiAoIS9eXFxkezEyfSQvLnRlc3QoYWNjb3VudElkKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeUV2ZW50QnJpZGdlQnVzOiBhbGxvd2VkQWNjb3VudElkcyBtdXN0IGJlIDEyLWRpZ2l0IEFXUyBhY2NvdW50IElEc1wiKTtcbiAgfVxufVxuIl19