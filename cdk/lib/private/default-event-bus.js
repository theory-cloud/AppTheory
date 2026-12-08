"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.defaultEventBusArn = defaultEventBusArn;
const aws_cdk_lib_1 = require("aws-cdk-lib");
/**
 * The ARN of the account's default EventBridge bus in this stack's account and
 * Region.
 *
 * `events.Rule` places a rule with no explicit bus on the default bus, and the
 * default bus has no construct to ask for its ARN, so it is composed here from
 * the stack's own account and Region. A grant on it is as narrow as the
 * resource gets: one bus, in one account, in one Region.
 */
function defaultEventBusArn(scope) {
    return aws_cdk_lib_1.Stack.of(scope).formatArn({
        service: "events",
        resource: "event-bus",
        resourceName: "default",
    });
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZGVmYXVsdC1ldmVudC1idXMuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJkZWZhdWx0LWV2ZW50LWJ1cy50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOztBQVlBLGdEQU1DO0FBbEJELDZDQUFvQztBQUdwQzs7Ozs7Ozs7R0FRRztBQUNILFNBQWdCLGtCQUFrQixDQUFDLEtBQWdCO0lBQ2pELE9BQU8sbUJBQUssQ0FBQyxFQUFFLENBQUMsS0FBSyxDQUFDLENBQUMsU0FBUyxDQUFDO1FBQy9CLE9BQU8sRUFBRSxRQUFRO1FBQ2pCLFFBQVEsRUFBRSxXQUFXO1FBQ3JCLFlBQVksRUFBRSxTQUFTO0tBQ3hCLENBQUMsQ0FBQztBQUNMLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBTdGFjayB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0IHR5cGUgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG4vKipcbiAqIFRoZSBBUk4gb2YgdGhlIGFjY291bnQncyBkZWZhdWx0IEV2ZW50QnJpZGdlIGJ1cyBpbiB0aGlzIHN0YWNrJ3MgYWNjb3VudCBhbmRcbiAqIFJlZ2lvbi5cbiAqXG4gKiBgZXZlbnRzLlJ1bGVgIHBsYWNlcyBhIHJ1bGUgd2l0aCBubyBleHBsaWNpdCBidXMgb24gdGhlIGRlZmF1bHQgYnVzLCBhbmQgdGhlXG4gKiBkZWZhdWx0IGJ1cyBoYXMgbm8gY29uc3RydWN0IHRvIGFzayBmb3IgaXRzIEFSTiwgc28gaXQgaXMgY29tcG9zZWQgaGVyZSBmcm9tXG4gKiB0aGUgc3RhY2sncyBvd24gYWNjb3VudCBhbmQgUmVnaW9uLiBBIGdyYW50IG9uIGl0IGlzIGFzIG5hcnJvdyBhcyB0aGVcbiAqIHJlc291cmNlIGdldHM6IG9uZSBidXMsIGluIG9uZSBhY2NvdW50LCBpbiBvbmUgUmVnaW9uLlxuICovXG5leHBvcnQgZnVuY3Rpb24gZGVmYXVsdEV2ZW50QnVzQXJuKHNjb3BlOiBDb25zdHJ1Y3QpOiBzdHJpbmcge1xuICByZXR1cm4gU3RhY2sub2Yoc2NvcGUpLmZvcm1hdEFybih7XG4gICAgc2VydmljZTogXCJldmVudHNcIixcbiAgICByZXNvdXJjZTogXCJldmVudC1idXNcIixcbiAgICByZXNvdXJjZU5hbWU6IFwiZGVmYXVsdFwiLFxuICB9KTtcbn1cbiJdfQ==