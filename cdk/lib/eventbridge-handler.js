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
exports.AppTheoryEventBridgeHandler = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const events = __importStar(require("aws-cdk-lib/aws-events"));
const targets = __importStar(require("aws-cdk-lib/aws-events-targets"));
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const constructs_1 = require("constructs");
const default_event_bus_1 = require("./private/default-event-bus");
class AppTheoryEventBridgeHandler extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryEventBridgeHandler", version: "7.10.0-rc.1" };
    rule;
    constructor(scope, id, props) {
        super(scope, id);
        this.rule = new events.Rule(this, "Rule", {
            ruleName: props.ruleName,
            description: props.description,
            schedule: props.schedule,
            enabled: props.enabled,
        });
        this.rule.addTarget(new targets.LambdaFunction(props.handler, props.targetProps));
        // Residual row 75: the target was wired and nothing else was granted, so the
        // handler had no permission to publish the event its own rule delivers.
        if (props.grantPutEvents ?? true) {
            props.handler.addToRolePolicy(new iam.PolicyStatement({
                actions: ["events:PutEvents"],
                resources: [(0, default_event_bus_1.defaultEventBusArn)(this)],
            }));
        }
    }
}
exports.AppTheoryEventBridgeHandler = AppTheoryEventBridgeHandler;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZXZlbnRicmlkZ2UtaGFuZGxlci5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbImV2ZW50YnJpZGdlLWhhbmRsZXIudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLCtEQUFpRDtBQUNqRCx3RUFBMEQ7QUFDMUQseURBQTJDO0FBRTNDLDJDQUF1QztBQUV2QyxtRUFBaUU7QUErQmpFLE1BQWEsMkJBQTRCLFNBQVEsc0JBQVM7O0lBQ3hDLElBQUksQ0FBYztJQUVsQyxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLEtBQXVDO1FBQy9FLEtBQUssQ0FBQyxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUM7UUFFakIsSUFBSSxDQUFDLElBQUksR0FBRyxJQUFJLE1BQU0sQ0FBQyxJQUFJLENBQUMsSUFBSSxFQUFFLE1BQU0sRUFBRTtZQUN4QyxRQUFRLEVBQUUsS0FBSyxDQUFDLFFBQVE7WUFDeEIsV0FBVyxFQUFFLEtBQUssQ0FBQyxXQUFXO1lBQzlCLFFBQVEsRUFBRSxLQUFLLENBQUMsUUFBUTtZQUN4QixPQUFPLEVBQUUsS0FBSyxDQUFDLE9BQU87U0FDdkIsQ0FBQyxDQUFDO1FBRUgsSUFBSSxDQUFDLElBQUksQ0FBQyxTQUFTLENBQUMsSUFBSSxPQUFPLENBQUMsY0FBYyxDQUFDLEtBQUssQ0FBQyxPQUFPLEVBQUUsS0FBSyxDQUFDLFdBQVcsQ0FBQyxDQUFDLENBQUM7UUFFbEYsNkVBQTZFO1FBQzdFLHdFQUF3RTtRQUN4RSxJQUFJLEtBQUssQ0FBQyxjQUFjLElBQUksSUFBSSxFQUFFLENBQUM7WUFDakMsS0FBSyxDQUFDLE9BQU8sQ0FBQyxlQUFlLENBQzNCLElBQUksR0FBRyxDQUFDLGVBQWUsQ0FBQztnQkFDdEIsT0FBTyxFQUFFLENBQUMsa0JBQWtCLENBQUM7Z0JBQzdCLFNBQVMsRUFBRSxDQUFDLElBQUEsc0NBQWtCLEVBQUMsSUFBSSxDQUFDLENBQUM7YUFDdEMsQ0FBQyxDQUNILENBQUM7UUFDSixDQUFDO0lBQ0gsQ0FBQzs7QUF6Qkgsa0VBMEJDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0ICogYXMgZXZlbnRzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtZXZlbnRzXCI7XG5pbXBvcnQgKiBhcyB0YXJnZXRzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtZXZlbnRzLXRhcmdldHNcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0IHR5cGUgKiBhcyBsYW1iZGEgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sYW1iZGFcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbmltcG9ydCB7IGRlZmF1bHRFdmVudEJ1c0FybiB9IGZyb20gXCIuL3ByaXZhdGUvZGVmYXVsdC1ldmVudC1idXNcIjtcblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlFdmVudEJyaWRnZUhhbmRsZXJQcm9wcyB7XG4gIHJlYWRvbmx5IGhhbmRsZXI6IGxhbWJkYS5JRnVuY3Rpb247XG4gIHJlYWRvbmx5IHNjaGVkdWxlOiBldmVudHMuU2NoZWR1bGU7XG4gIHJlYWRvbmx5IHJ1bGVOYW1lPzogc3RyaW5nO1xuICByZWFkb25seSBlbmFibGVkPzogYm9vbGVhbjtcbiAgcmVhZG9ubHkgZGVzY3JpcHRpb24/OiBzdHJpbmc7XG4gIC8qKlxuICAgKiBPcHRpb25hbCBjb25maWd1cmF0aW9uIGZvciB0aGUgTGFtYmRhIHRhcmdldCAoRExRLCBpbnB1dCwgcmV0cmllcywgbWF4IGV2ZW50IGFnZSwgZXRjKS5cbiAgICogUGFzc2VkIHRocm91Z2ggdG8gYGF3cy1ldmVudHMtdGFyZ2V0cy5MYW1iZGFGdW5jdGlvbmAuXG4gICAqL1xuICByZWFkb25seSB0YXJnZXRQcm9wcz86IHRhcmdldHMuTGFtYmRhRnVuY3Rpb25Qcm9wcztcblxuICAvKipcbiAgICogV2hldGhlciB0byBncmFudCB0aGUgdGFyZ2V0IGBldmVudHM6UHV0RXZlbnRzYCBvbiB0aGUgYnVzIHRoZSBydWxlIHJ1bnMgb24uXG4gICAqXG4gICAqIEEgc2NoZWR1bGUtZHJpdmVuIGhhbmRsZXIgcHVibGlzaGVzIGJhY2sgdG8gdGhhdCBidXM7IHdpdGhvdXQgdGhlIGdyYW50IHRoZVxuICAgKiBwdWJsaXNoIGZhaWxzIGF0IHJ1biB0aW1lIHdpdGggQWNjZXNzRGVuaWVkIHdoaWxlIHN5bnRoZXNpcyBzYXlzIG5vdGhpbmcuXG4gICAqIFRoZSBncmFudCBpcyBleGFjdGx5IGBldmVudHM6UHV0RXZlbnRzYCBvbiBleGFjdGx5IHRoZSBkZWZhdWx0IGJ1cyBBUk4g4oCUIHRoZVxuICAgKiBidXMgdGhpcyBjb25zdHJ1Y3QncyBydWxlIGlzIGF0dGFjaGVkIHRvIOKAlCBuZXZlciBhIHdpbGRjYXJkIGFuZCBuZXZlclxuICAgKiBgZXZlbnRzOipgLlxuICAgKlxuICAgKiBTZXQgZmFsc2UgZm9yIGEgaGFuZGxlciB0aGlzIGNvbnN0cnVjdCBjYW5ub3QgbW9kaWZ5IChhbiBpbXBvcnRlZCBmdW5jdGlvblxuICAgKiB3aXRoIG5vIGxvY2FsIHJvbGUpIG9yIGZvciBvbmUgdGhhdCBnZW51aW5lbHkgbmV2ZXIgcHVibGlzaGVzLlxuICAgKlxuICAgKiBAZGVmYXVsdCB0cnVlXG4gICAqL1xuICByZWFkb25seSBncmFudFB1dEV2ZW50cz86IGJvb2xlYW47XG59XG5cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlFdmVudEJyaWRnZUhhbmRsZXIgZXh0ZW5kcyBDb25zdHJ1Y3Qge1xuICBwdWJsaWMgcmVhZG9ubHkgcnVsZTogZXZlbnRzLlJ1bGU7XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUV2ZW50QnJpZGdlSGFuZGxlclByb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIHRoaXMucnVsZSA9IG5ldyBldmVudHMuUnVsZSh0aGlzLCBcIlJ1bGVcIiwge1xuICAgICAgcnVsZU5hbWU6IHByb3BzLnJ1bGVOYW1lLFxuICAgICAgZGVzY3JpcHRpb246IHByb3BzLmRlc2NyaXB0aW9uLFxuICAgICAgc2NoZWR1bGU6IHByb3BzLnNjaGVkdWxlLFxuICAgICAgZW5hYmxlZDogcHJvcHMuZW5hYmxlZCxcbiAgICB9KTtcblxuICAgIHRoaXMucnVsZS5hZGRUYXJnZXQobmV3IHRhcmdldHMuTGFtYmRhRnVuY3Rpb24ocHJvcHMuaGFuZGxlciwgcHJvcHMudGFyZ2V0UHJvcHMpKTtcblxuICAgIC8vIFJlc2lkdWFsIHJvdyA3NTogdGhlIHRhcmdldCB3YXMgd2lyZWQgYW5kIG5vdGhpbmcgZWxzZSB3YXMgZ3JhbnRlZCwgc28gdGhlXG4gICAgLy8gaGFuZGxlciBoYWQgbm8gcGVybWlzc2lvbiB0byBwdWJsaXNoIHRoZSBldmVudCBpdHMgb3duIHJ1bGUgZGVsaXZlcnMuXG4gICAgaWYgKHByb3BzLmdyYW50UHV0RXZlbnRzID8/IHRydWUpIHtcbiAgICAgIHByb3BzLmhhbmRsZXIuYWRkVG9Sb2xlUG9saWN5KFxuICAgICAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgICAgYWN0aW9uczogW1wiZXZlbnRzOlB1dEV2ZW50c1wiXSxcbiAgICAgICAgICByZXNvdXJjZXM6IFtkZWZhdWx0RXZlbnRCdXNBcm4odGhpcyldLFxuICAgICAgICB9KSxcbiAgICAgICk7XG4gICAgfVxuICB9XG59XG4iXX0=