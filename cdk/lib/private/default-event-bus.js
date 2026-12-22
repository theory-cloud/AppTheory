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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZGVmYXVsdC1ldmVudC1idXMuanMiLCJzb3VyY2VzIjpbImRlZmF1bHQtZXZlbnQtYnVzLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7OztBQUFBLDZDQUFvQztBQUdwQzs7Ozs7Ozs7R0FRRztBQUNILDRCQUFtQyxLQUFnQjtJQUNqRCxPQUFPLG1CQUFLLENBQUMsRUFBRSxDQUFDLEtBQUssQ0FBQyxDQUFDLFNBQVMsQ0FBQztRQUMvQixPQUFPLEVBQUUsUUFBUTtRQUNqQixRQUFRLEVBQUUsV0FBVztRQUNyQixZQUFZLEVBQUUsU0FBUztLQUN4QixDQUFDLENBQUM7QUFDTCxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgU3RhY2sgfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCB0eXBlIHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuLyoqXG4gKiBUaGUgQVJOIG9mIHRoZSBhY2NvdW50J3MgZGVmYXVsdCBFdmVudEJyaWRnZSBidXMgaW4gdGhpcyBzdGFjaydzIGFjY291bnQgYW5kXG4gKiBSZWdpb24uXG4gKlxuICogYGV2ZW50cy5SdWxlYCBwbGFjZXMgYSBydWxlIHdpdGggbm8gZXhwbGljaXQgYnVzIG9uIHRoZSBkZWZhdWx0IGJ1cywgYW5kIHRoZVxuICogZGVmYXVsdCBidXMgaGFzIG5vIGNvbnN0cnVjdCB0byBhc2sgZm9yIGl0cyBBUk4sIHNvIGl0IGlzIGNvbXBvc2VkIGhlcmUgZnJvbVxuICogdGhlIHN0YWNrJ3Mgb3duIGFjY291bnQgYW5kIFJlZ2lvbi4gQSBncmFudCBvbiBpdCBpcyBhcyBuYXJyb3cgYXMgdGhlXG4gKiByZXNvdXJjZSBnZXRzOiBvbmUgYnVzLCBpbiBvbmUgYWNjb3VudCwgaW4gb25lIFJlZ2lvbi5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGRlZmF1bHRFdmVudEJ1c0FybihzY29wZTogQ29uc3RydWN0KTogc3RyaW5nIHtcbiAgcmV0dXJuIFN0YWNrLm9mKHNjb3BlKS5mb3JtYXRBcm4oe1xuICAgIHNlcnZpY2U6IFwiZXZlbnRzXCIsXG4gICAgcmVzb3VyY2U6IFwiZXZlbnQtYnVzXCIsXG4gICAgcmVzb3VyY2VOYW1lOiBcImRlZmF1bHRcIixcbiAgfSk7XG59XG4iXX0=