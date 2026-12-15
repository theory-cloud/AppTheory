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
exports.AppTheoryEventBridgeRuleTarget = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const events = __importStar(require("aws-cdk-lib/aws-events"));
const targets = __importStar(require("aws-cdk-lib/aws-events-targets"));
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const constructs_1 = require("constructs");
const default_event_bus_1 = require("./private/default-event-bus");
/**
 * Opinionated wiring for an EventBridge rule with a Lambda target.
 *
 * This construct intentionally enforces `eventPattern` XOR `schedule` (fail closed).
 * For schedule-only back-compat, see `AppTheoryEventBridgeHandler`.
 */
class AppTheoryEventBridgeRuleTarget extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryEventBridgeRuleTarget", version: "7.10.0-rc.1" };
    rule;
    constructor(scope, id, props) {
        super(scope, id);
        const hasEventPattern = props.eventPattern !== undefined;
        const hasSchedule = props.schedule !== undefined;
        if (hasEventPattern === hasSchedule) {
            throw new Error("AppTheoryEventBridgeRuleTarget requires exactly one of eventPattern or schedule");
        }
        this.rule = new events.Rule(this, "Rule", {
            ruleName: props.ruleName,
            description: props.description,
            enabled: props.enabled,
            eventBus: props.eventBus,
            eventPattern: props.eventPattern,
            schedule: props.schedule,
        });
        this.rule.addTarget(new targets.LambdaFunction(props.handler, props.targetProps));
        // Residual row 75: the target was wired and nothing else was granted, so a
        // handler that publishes to the bus its own rule matched had no permission
        // to do it. One action, one resource: the bus this rule is attached to.
        if (props.grantPutEvents ?? true) {
            props.handler.addToRolePolicy(new iam.PolicyStatement({
                actions: ["events:PutEvents"],
                resources: [props.eventBus ? props.eventBus.eventBusArn : (0, default_event_bus_1.defaultEventBusArn)(this)],
            }));
        }
    }
}
exports.AppTheoryEventBridgeRuleTarget = AppTheoryEventBridgeRuleTarget;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZXZlbnRicmlkZ2UtcnVsZS10YXJnZXQuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJldmVudGJyaWRnZS1ydWxlLXRhcmdldC50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEsK0RBQWlEO0FBQ2pELHdFQUEwRDtBQUMxRCx5REFBMkM7QUFFM0MsMkNBQXVDO0FBRXZDLG1FQUFpRTtBQW9FakU7Ozs7O0dBS0c7QUFDSCxNQUFhLDhCQUErQixTQUFRLHNCQUFTOztJQUMzQyxJQUFJLENBQWM7SUFFbEMsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUEwQztRQUNsRixLQUFLLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBRWpCLE1BQU0sZUFBZSxHQUFHLEtBQUssQ0FBQyxZQUFZLEtBQUssU0FBUyxDQUFDO1FBQ3pELE1BQU0sV0FBVyxHQUFHLEtBQUssQ0FBQyxRQUFRLEtBQUssU0FBUyxDQUFDO1FBRWpELElBQUksZUFBZSxLQUFLLFdBQVcsRUFBRSxDQUFDO1lBQ3BDLE1BQU0sSUFBSSxLQUFLLENBQUMsaUZBQWlGLENBQUMsQ0FBQztRQUNyRyxDQUFDO1FBRUQsSUFBSSxDQUFDLElBQUksR0FBRyxJQUFJLE1BQU0sQ0FBQyxJQUFJLENBQUMsSUFBSSxFQUFFLE1BQU0sRUFBRTtZQUN4QyxRQUFRLEVBQUUsS0FBSyxDQUFDLFFBQVE7WUFDeEIsV0FBVyxFQUFFLEtBQUssQ0FBQyxXQUFXO1lBQzlCLE9BQU8sRUFBRSxLQUFLLENBQUMsT0FBTztZQUN0QixRQUFRLEVBQUUsS0FBSyxDQUFDLFFBQVE7WUFDeEIsWUFBWSxFQUFFLEtBQUssQ0FBQyxZQUFZO1lBQ2hDLFFBQVEsRUFBRSxLQUFLLENBQUMsUUFBUTtTQUN6QixDQUFDLENBQUM7UUFFSCxJQUFJLENBQUMsSUFBSSxDQUFDLFNBQVMsQ0FBQyxJQUFJLE9BQU8sQ0FBQyxjQUFjLENBQUMsS0FBSyxDQUFDLE9BQU8sRUFBRSxLQUFLLENBQUMsV0FBVyxDQUFDLENBQUMsQ0FBQztRQUVsRiwyRUFBMkU7UUFDM0UsMkVBQTJFO1FBQzNFLHdFQUF3RTtRQUN4RSxJQUFJLEtBQUssQ0FBQyxjQUFjLElBQUksSUFBSSxFQUFFLENBQUM7WUFDakMsS0FBSyxDQUFDLE9BQU8sQ0FBQyxlQUFlLENBQzNCLElBQUksR0FBRyxDQUFDLGVBQWUsQ0FBQztnQkFDdEIsT0FBTyxFQUFFLENBQUMsa0JBQWtCLENBQUM7Z0JBQzdCLFNBQVMsRUFBRSxDQUFDLEtBQUssQ0FBQyxRQUFRLENBQUMsQ0FBQyxDQUFDLEtBQUssQ0FBQyxRQUFRLENBQUMsV0FBVyxDQUFDLENBQUMsQ0FBQyxJQUFBLHNDQUFrQixFQUFDLElBQUksQ0FBQyxDQUFDO2FBQ3BGLENBQUMsQ0FDSCxDQUFDO1FBQ0osQ0FBQztJQUNILENBQUM7O0FBbkNILHdFQW9DQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCAqIGFzIGV2ZW50cyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWV2ZW50c1wiO1xuaW1wb3J0ICogYXMgdGFyZ2V0cyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWV2ZW50cy10YXJnZXRzXCI7XG5pbXBvcnQgKiBhcyBpYW0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1pYW1cIjtcbmltcG9ydCB0eXBlICogYXMgbGFtYmRhIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbGFtYmRhXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG5pbXBvcnQgeyBkZWZhdWx0RXZlbnRCdXNBcm4gfSBmcm9tIFwiLi9wcml2YXRlL2RlZmF1bHQtZXZlbnQtYnVzXCI7XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5RXZlbnRCcmlkZ2VSdWxlVGFyZ2V0UHJvcHMge1xuICAvKipcbiAgICogVGhlIExhbWJkYSBmdW5jdGlvbiB0byBpbnZva2Ugd2hlbiB0aGUgcnVsZSBtYXRjaGVzLlxuICAgKi9cbiAgcmVhZG9ubHkgaGFuZGxlcjogbGFtYmRhLklGdW5jdGlvbjtcblxuICAvKipcbiAgICogRXZlbnRCcmlkZ2UgZXZlbnQgcGF0dGVybiBmb3IgcnVsZSBtYXRjaGluZy5cbiAgICpcbiAgICogTXV0dWFsbHkgZXhjbHVzaXZlIHdpdGggYHNjaGVkdWxlYC5cbiAgICovXG4gIHJlYWRvbmx5IGV2ZW50UGF0dGVybj86IGV2ZW50cy5FdmVudFBhdHRlcm47XG5cbiAgLyoqXG4gICAqIFNjaGVkdWxlIGZvciBydWxlIHRyaWdnZXJpbmcuXG4gICAqXG4gICAqIE11dHVhbGx5IGV4Y2x1c2l2ZSB3aXRoIGBldmVudFBhdHRlcm5gLlxuICAgKi9cbiAgcmVhZG9ubHkgc2NoZWR1bGU/OiBldmVudHMuU2NoZWR1bGU7XG5cbiAgLyoqXG4gICAqIE9wdGlvbmFsIGV2ZW50IGJ1cyB0byBhdHRhY2ggdGhlIHJ1bGUgdG8uXG4gICAqIEBkZWZhdWx0IC0gdGhlIGFjY291bnQgZGVmYXVsdCBldmVudCBidXNcbiAgICovXG4gIHJlYWRvbmx5IGV2ZW50QnVzPzogZXZlbnRzLklFdmVudEJ1cztcblxuICAvKipcbiAgICogT3B0aW9uYWwgcnVsZSBuYW1lLlxuICAgKiBAZGVmYXVsdCAtIENsb3VkRm9ybWF0aW9uLWdlbmVyYXRlZCBuYW1lXG4gICAqL1xuICByZWFkb25seSBydWxlTmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogV2hldGhlciB0aGUgcnVsZSBpcyBlbmFibGVkLlxuICAgKiBAZGVmYXVsdCB0cnVlXG4gICAqL1xuICByZWFkb25seSBlbmFibGVkPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogT3B0aW9uYWwgcnVsZSBkZXNjcmlwdGlvbi5cbiAgICovXG4gIHJlYWRvbmx5IGRlc2NyaXB0aW9uPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBjb25maWd1cmF0aW9uIGZvciB0aGUgTGFtYmRhIHRhcmdldCAoRExRLCBpbnB1dCwgcmV0cmllcywgbWF4IGV2ZW50IGFnZSwgZXRjKS5cbiAgICogUGFzc2VkIHRocm91Z2ggdG8gYGF3cy1ldmVudHMtdGFyZ2V0cy5MYW1iZGFGdW5jdGlvbmAuXG4gICAqL1xuICByZWFkb25seSB0YXJnZXRQcm9wcz86IHRhcmdldHMuTGFtYmRhRnVuY3Rpb25Qcm9wcztcblxuICAvKipcbiAgICogV2hldGhlciB0byBncmFudCB0aGUgdGFyZ2V0IGBldmVudHM6UHV0RXZlbnRzYCBvbiB0aGUgYnVzIHRoZSBydWxlIHJ1bnMgb24uXG4gICAqXG4gICAqIEFuIGV2ZW50LXBhdHRlcm4gcm91dGUgcHVibGlzaGVzIGJhY2sgdG8gdGhlIGJ1cyBpdHMgcnVsZSBtYXRjaGVkOyB3aXRob3V0XG4gICAqIHRoZSBncmFudCB0aGUgcHVibGlzaCBmYWlscyBhdCBydW4gdGltZSB3aXRoIEFjY2Vzc0RlbmllZCB3aGlsZSBzeW50aGVzaXNcbiAgICogc2F5cyBub3RoaW5nLiBUaGUgZ3JhbnQgaXMgZXhhY3RseSBgZXZlbnRzOlB1dEV2ZW50c2Agb24gZXhhY3RseSB0aGUgcnVsZSdzXG4gICAqIGJ1cyBBUk4g4oCUIHRoZSBleHBsaWNpdCBgZXZlbnRCdXNgIHdoZW4gb25lIGlzIHBhc3NlZCwgdGhlIGFjY291bnQgZGVmYXVsdFxuICAgKiBidXMgb3RoZXJ3aXNlIOKAlCBuZXZlciBhIHdpbGRjYXJkIGFuZCBuZXZlciBgZXZlbnRzOipgLlxuICAgKlxuICAgKiBTZXQgZmFsc2UgZm9yIGEgaGFuZGxlciB0aGlzIGNvbnN0cnVjdCBjYW5ub3QgbW9kaWZ5IChhbiBpbXBvcnRlZCBmdW5jdGlvblxuICAgKiB3aXRoIG5vIGxvY2FsIHJvbGUpIG9yIGZvciBvbmUgdGhhdCBnZW51aW5lbHkgbmV2ZXIgcHVibGlzaGVzLlxuICAgKlxuICAgKiBAZGVmYXVsdCB0cnVlXG4gICAqL1xuICByZWFkb25seSBncmFudFB1dEV2ZW50cz86IGJvb2xlYW47XG59XG5cbi8qKlxuICogT3BpbmlvbmF0ZWQgd2lyaW5nIGZvciBhbiBFdmVudEJyaWRnZSBydWxlIHdpdGggYSBMYW1iZGEgdGFyZ2V0LlxuICpcbiAqIFRoaXMgY29uc3RydWN0IGludGVudGlvbmFsbHkgZW5mb3JjZXMgYGV2ZW50UGF0dGVybmAgWE9SIGBzY2hlZHVsZWAgKGZhaWwgY2xvc2VkKS5cbiAqIEZvciBzY2hlZHVsZS1vbmx5IGJhY2stY29tcGF0LCBzZWUgYEFwcFRoZW9yeUV2ZW50QnJpZGdlSGFuZGxlcmAuXG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlFdmVudEJyaWRnZVJ1bGVUYXJnZXQgZXh0ZW5kcyBDb25zdHJ1Y3Qge1xuICBwdWJsaWMgcmVhZG9ubHkgcnVsZTogZXZlbnRzLlJ1bGU7XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUV2ZW50QnJpZGdlUnVsZVRhcmdldFByb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIGNvbnN0IGhhc0V2ZW50UGF0dGVybiA9IHByb3BzLmV2ZW50UGF0dGVybiAhPT0gdW5kZWZpbmVkO1xuICAgIGNvbnN0IGhhc1NjaGVkdWxlID0gcHJvcHMuc2NoZWR1bGUgIT09IHVuZGVmaW5lZDtcblxuICAgIGlmIChoYXNFdmVudFBhdHRlcm4gPT09IGhhc1NjaGVkdWxlKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlFdmVudEJyaWRnZVJ1bGVUYXJnZXQgcmVxdWlyZXMgZXhhY3RseSBvbmUgb2YgZXZlbnRQYXR0ZXJuIG9yIHNjaGVkdWxlXCIpO1xuICAgIH1cblxuICAgIHRoaXMucnVsZSA9IG5ldyBldmVudHMuUnVsZSh0aGlzLCBcIlJ1bGVcIiwge1xuICAgICAgcnVsZU5hbWU6IHByb3BzLnJ1bGVOYW1lLFxuICAgICAgZGVzY3JpcHRpb246IHByb3BzLmRlc2NyaXB0aW9uLFxuICAgICAgZW5hYmxlZDogcHJvcHMuZW5hYmxlZCxcbiAgICAgIGV2ZW50QnVzOiBwcm9wcy5ldmVudEJ1cyxcbiAgICAgIGV2ZW50UGF0dGVybjogcHJvcHMuZXZlbnRQYXR0ZXJuLFxuICAgICAgc2NoZWR1bGU6IHByb3BzLnNjaGVkdWxlLFxuICAgIH0pO1xuXG4gICAgdGhpcy5ydWxlLmFkZFRhcmdldChuZXcgdGFyZ2V0cy5MYW1iZGFGdW5jdGlvbihwcm9wcy5oYW5kbGVyLCBwcm9wcy50YXJnZXRQcm9wcykpO1xuXG4gICAgLy8gUmVzaWR1YWwgcm93IDc1OiB0aGUgdGFyZ2V0IHdhcyB3aXJlZCBhbmQgbm90aGluZyBlbHNlIHdhcyBncmFudGVkLCBzbyBhXG4gICAgLy8gaGFuZGxlciB0aGF0IHB1Ymxpc2hlcyB0byB0aGUgYnVzIGl0cyBvd24gcnVsZSBtYXRjaGVkIGhhZCBubyBwZXJtaXNzaW9uXG4gICAgLy8gdG8gZG8gaXQuIE9uZSBhY3Rpb24sIG9uZSByZXNvdXJjZTogdGhlIGJ1cyB0aGlzIHJ1bGUgaXMgYXR0YWNoZWQgdG8uXG4gICAgaWYgKHByb3BzLmdyYW50UHV0RXZlbnRzID8/IHRydWUpIHtcbiAgICAgIHByb3BzLmhhbmRsZXIuYWRkVG9Sb2xlUG9saWN5KFxuICAgICAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgICAgYWN0aW9uczogW1wiZXZlbnRzOlB1dEV2ZW50c1wiXSxcbiAgICAgICAgICByZXNvdXJjZXM6IFtwcm9wcy5ldmVudEJ1cyA/IHByb3BzLmV2ZW50QnVzLmV2ZW50QnVzQXJuIDogZGVmYXVsdEV2ZW50QnVzQXJuKHRoaXMpXSxcbiAgICAgICAgfSksXG4gICAgICApO1xuICAgIH1cbiAgfVxufVxuXG4iXX0=