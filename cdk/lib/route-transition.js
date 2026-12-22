"use strict";
/**
 * API Gateway v2 route-key transition check.
 *
 * This is the reusable helper behind the construct's migration test and behind
 * any consumer that swaps a hand-rolled route inventory for a construct-owned
 * one. It compares ONE before-template and ONE after-template of the SAME stack
 * and fails closed on the one thing API Gateway cannot tolerate: a route key
 * that is held by two logical ids in the same API across a single stack update.
 *
 * The two failure shapes it reports are:
 *
 * 1. a route key that survives the transition but changes the logical id that
 *    holds it, and
 * 2. a route resource created by this transition that takes a route key another
 *    logical id held in the same API before.
 *
 * CloudFormation applies an update as create-then-delete, so either shape lets
 * the new route be created while the old route with the same key still exists,
 * and API Gateway rejects the update with a duplicate route-key error.
 *
 * An API that exists in only one of the two templates is not a transition
 * hazard: deleting the old API and creating the consolidated replacement in the
 * same stack moves every route key to a logically different API, which is the
 * documented new-API swap.
 *
 * Internal to the package: it is not part of the exported jsii surface.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppTheoryRouteTransitionProblemKind = void 0;
exports.indexRouteKeys = indexRouteKeys;
exports.checkRouteKeyTransitions = checkRouteKeyTransitions;
exports.describeRouteTransitionProblems = describeRouteTransitionProblems;
/** Failure shapes reported by {@link checkRouteKeyTransitions}. */
var AppTheoryRouteTransitionProblemKind;
(function (AppTheoryRouteTransitionProblemKind) {
    /** A surviving route key is now held by a different logical id in the same API. */
    AppTheoryRouteTransitionProblemKind["OWNERSHIP_CHANGED"] = "ownership-changed";
    /** A route created by this transition took a route key already held in the same API. */
    AppTheoryRouteTransitionProblemKind["CREATED_ROUTE_TAKES_EXISTING_KEY"] = "created-route-takes-existing-key";
})(AppTheoryRouteTransitionProblemKind || (exports.AppTheoryRouteTransitionProblemKind = AppTheoryRouteTransitionProblemKind = {}));
function normalizeApiRef(apiId) {
    if (typeof apiId === "string") {
        return `literal:${apiId}`;
    }
    const ref = apiId?.Ref;
    if (typeof ref === "string") {
        return `ref:${ref}`;
    }
    if (apiId === undefined || apiId === null) {
        return undefined;
    }
    return `json:${JSON.stringify(apiId)}`;
}
/**
 * Index every HTTP API v2 route in a CloudFormation template by API and route
 * key.
 *
 * Throws when one API holds the same route key on two logical ids: that
 * template is not deployable at all, let alone as a transition.
 */
function indexRouteKeys(template) {
    const resources = (template?.Resources ?? {});
    const byApi = new Map();
    for (const [logicalId, resource] of Object.entries(resources)) {
        const typed = resource;
        if (typed?.Type !== "AWS::ApiGatewayV2::Route")
            continue;
        const apiRef = normalizeApiRef(typed.Properties?.ApiId);
        if (apiRef === undefined) {
            throw new Error(`route ${logicalId} must reference its API`);
        }
        const routeKey = typed.Properties?.RouteKey;
        if (typeof routeKey !== "string" || routeKey === "") {
            throw new Error(`route ${logicalId} must declare a route key`);
        }
        let entry = byApi.get(apiRef);
        if (entry === undefined) {
            entry = { keys: new Map(), logicalIds: [] };
            byApi.set(apiRef, entry);
        }
        const existing = entry.keys.get(routeKey);
        if (existing !== undefined) {
            throw new Error(`route key ${routeKey} must be held by exactly one logical id on API ${apiRef}, found ${existing}, ${logicalId}`);
        }
        entry.keys.set(routeKey, logicalId);
        entry.logicalIds.push(logicalId);
    }
    const index = new Map();
    for (const [apiRef, entry] of byApi) {
        index.set(apiRef, { apiRef, keys: entry.keys, logicalIds: entry.logicalIds });
    }
    return index;
}
/**
 * Compare a before-template and an after-template of the same stack and return
 * every route key that would be held by two logical ids in the same API across
 * the transition. An empty array means the transition is safe.
 */
function checkRouteKeyTransitions(before, after) {
    const beforeIndex = indexRouteKeys(before);
    const afterIndex = indexRouteKeys(after);
    const problems = [];
    for (const [apiRef, beforeApi] of beforeIndex) {
        const afterApi = afterIndex.get(apiRef);
        if (afterApi === undefined)
            continue;
        const beforeIds = new Set(beforeApi.logicalIds);
        for (const [routeKey, beforeLogicalId] of beforeApi.keys) {
            const afterLogicalId = afterApi.keys.get(routeKey);
            if (afterLogicalId === undefined || afterLogicalId === beforeLogicalId)
                continue;
            problems.push({
                kind: AppTheoryRouteTransitionProblemKind.OWNERSHIP_CHANGED,
                apiRef,
                routeKey,
                beforeLogicalId,
                afterLogicalId,
            });
            if (!beforeIds.has(afterLogicalId)) {
                problems.push({
                    kind: AppTheoryRouteTransitionProblemKind.CREATED_ROUTE_TAKES_EXISTING_KEY,
                    apiRef,
                    routeKey,
                    beforeLogicalId,
                    afterLogicalId,
                });
            }
        }
    }
    return problems;
}
/** Render transition problems as one human-readable line per hazard. */
function describeRouteTransitionProblems(problems) {
    return problems.map((problem) => {
        const kind = problem.kind === AppTheoryRouteTransitionProblemKind.OWNERSHIP_CHANGED
            ? "route key changes logical id"
            : "created route takes an existing route key";
        return `${kind}: ${problem.routeKey} on ${problem.apiRef} moved from ${problem.beforeLogicalId} to ${problem.afterLogicalId}`;
    });
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicm91dGUtdHJhbnNpdGlvbi5qcyIsInNvdXJjZXMiOlsicm91dGUtdHJhbnNpdGlvbi50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiO0FBQUE7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0dBMEJHOzs7Ozs7QUFFSCxtRUFBbUU7QUFDbkUsSUFBWSxtQ0FLWDtBQUxELFdBQVksbUNBQW1DO0lBQzdDLG1GQUFtRjtJQUNuRiw4RUFBdUMsQ0FBQTtJQUN2Qyx3RkFBd0Y7SUFDeEYsNEdBQXFFLENBQUE7QUFDdkUsQ0FBQyxFQUxXLG1DQUFtQyxhQUFuQyxtQ0FBbUMsR0FBbkMsbUNBQW1DLFFBSzlDO0FBOEJELFNBQVMsZUFBZSxDQUFDLEtBQWM7SUFDckMsSUFBSSxPQUFPLEtBQUssS0FBSyxRQUFRLEVBQUUsQ0FBQztRQUM5QixPQUFPLFdBQVcsS0FBSyxFQUFFLENBQUM7SUFDNUIsQ0FBQztJQUNELE1BQU0sR0FBRyxHQUFJLEtBQXVDLEVBQUUsR0FBRyxDQUFDO0lBQzFELElBQUksT0FBTyxHQUFHLEtBQUssUUFBUSxFQUFFLENBQUM7UUFDNUIsT0FBTyxPQUFPLEdBQUcsRUFBRSxDQUFDO0lBQ3RCLENBQUM7SUFDRCxJQUFJLEtBQUssS0FBSyxTQUFTLElBQUksS0FBSyxLQUFLLElBQUksRUFBRSxDQUFDO1FBQzFDLE9BQU8sU0FBUyxDQUFDO0lBQ25CLENBQUM7SUFDRCxPQUFPLFFBQVEsSUFBSSxDQUFDLFNBQVMsQ0FBQyxLQUFLLENBQUMsRUFBRSxDQUFDO0FBQ3pDLENBQUM7QUFFRDs7Ozs7O0dBTUc7QUFDSCx3QkFBK0IsUUFBaUI7SUFDOUMsTUFBTSxTQUFTLEdBQUcsQ0FBRSxRQUFxQyxFQUFFLFNBQVMsSUFBSSxFQUFFLENBQUMsQ0FBQztJQUM1RSxNQUFNLEtBQUssR0FBRyxJQUFJLEdBQUcsRUFBK0QsQ0FBQztJQUNyRixLQUFLLE1BQU0sQ0FBQyxTQUFTLEVBQUUsUUFBUSxDQUFDLElBQUksTUFBTSxDQUFDLE9BQU8sQ0FBQyxTQUFTLENBQUMsRUFBRSxDQUFDO1FBQzlELE1BQU0sS0FBSyxHQUFHLFFBR2IsQ0FBQztRQUNGLElBQUksS0FBSyxFQUFFLElBQUksS0FBSywwQkFBMEI7WUFBRSxTQUFTO1FBQ3pELE1BQU0sTUFBTSxHQUFHLGVBQWUsQ0FBQyxLQUFLLENBQUMsVUFBVSxFQUFFLEtBQUssQ0FBQyxDQUFDO1FBQ3hELElBQUksTUFBTSxLQUFLLFNBQVMsRUFBRSxDQUFDO1lBQ3pCLE1BQU0sSUFBSSxLQUFLLENBQUMsU0FBUyxTQUFTLHlCQUF5QixDQUFDLENBQUM7UUFDL0QsQ0FBQztRQUNELE1BQU0sUUFBUSxHQUFHLEtBQUssQ0FBQyxVQUFVLEVBQUUsUUFBUSxDQUFDO1FBQzVDLElBQUksT0FBTyxRQUFRLEtBQUssUUFBUSxJQUFJLFFBQVEsS0FBSyxFQUFFLEVBQUUsQ0FBQztZQUNwRCxNQUFNLElBQUksS0FBSyxDQUFDLFNBQVMsU0FBUywyQkFBMkIsQ0FBQyxDQUFDO1FBQ2pFLENBQUM7UUFDRCxJQUFJLEtBQUssR0FBRyxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU0sQ0FBQyxDQUFDO1FBQzlCLElBQUksS0FBSyxLQUFLLFNBQVMsRUFBRSxDQUFDO1lBQ3hCLEtBQUssR0FBRyxFQUFFLElBQUksRUFBRSxJQUFJLEdBQUcsRUFBRSxFQUFFLFVBQVUsRUFBRSxFQUFFLEVBQUUsQ0FBQztZQUM1QyxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU0sRUFBRSxLQUFLLENBQUMsQ0FBQztRQUMzQixDQUFDO1FBQ0QsTUFBTSxRQUFRLEdBQUcsS0FBSyxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsUUFBUSxDQUFDLENBQUM7UUFDMUMsSUFBSSxRQUFRLEtBQUssU0FBUyxFQUFFLENBQUM7WUFDM0IsTUFBTSxJQUFJLEtBQUssQ0FDYixhQUFhLFFBQVEsa0RBQWtELE1BQU0sV0FBVyxRQUFRLEtBQUssU0FBUyxFQUFFLENBQ2pILENBQUM7UUFDSixDQUFDO1FBQ0QsS0FBSyxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsUUFBUSxFQUFFLFNBQVMsQ0FBQyxDQUFDO1FBQ3BDLEtBQUssQ0FBQyxVQUFVLENBQUMsSUFBSSxDQUFDLFNBQVMsQ0FBQyxDQUFDO0lBQ25DLENBQUM7SUFDRCxNQUFNLEtBQUssR0FBRyxJQUFJLEdBQUcsRUFBa0MsQ0FBQztJQUN4RCxLQUFLLE1BQU0sQ0FBQyxNQUFNLEVBQUUsS0FBSyxDQUFDLElBQUksS0FBSyxFQUFFLENBQUM7UUFDcEMsS0FBSyxDQUFDLEdBQUcsQ0FBQyxNQUFNLEVBQUUsRUFBRSxNQUFNLEVBQUUsSUFBSSxFQUFFLEtBQUssQ0FBQyxJQUFJLEVBQUUsVUFBVSxFQUFFLEtBQUssQ0FBQyxVQUFVLEVBQUUsQ0FBQyxDQUFDO0lBQ2hGLENBQUM7SUFDRCxPQUFPLEtBQUssQ0FBQztBQUNmLENBQUM7QUFFRDs7OztHQUlHO0FBQ0gsa0NBQ0UsTUFBZSxFQUNmLEtBQWM7SUFFZCxNQUFNLFdBQVcsR0FBRyxjQUFjLENBQUMsTUFBTSxDQUFDLENBQUM7SUFDM0MsTUFBTSxVQUFVLEdBQUcsY0FBYyxDQUFDLEtBQUssQ0FBQyxDQUFDO0lBQ3pDLE1BQU0sUUFBUSxHQUFzQyxFQUFFLENBQUM7SUFDdkQsS0FBSyxNQUFNLENBQUMsTUFBTSxFQUFFLFNBQVMsQ0FBQyxJQUFJLFdBQVcsRUFBRSxDQUFDO1FBQzlDLE1BQU0sUUFBUSxHQUFHLFVBQVUsQ0FBQyxHQUFHLENBQUMsTUFBTSxDQUFDLENBQUM7UUFDeEMsSUFBSSxRQUFRLEtBQUssU0FBUztZQUFFLFNBQVM7UUFDckMsTUFBTSxTQUFTLEdBQUcsSUFBSSxHQUFHLENBQUMsU0FBUyxDQUFDLFVBQVUsQ0FBQyxDQUFDO1FBQ2hELEtBQUssTUFBTSxDQUFDLFFBQVEsRUFBRSxlQUFlLENBQUMsSUFBSSxTQUFTLENBQUMsSUFBSSxFQUFFLENBQUM7WUFDekQsTUFBTSxjQUFjLEdBQUcsUUFBUSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsUUFBUSxDQUFDLENBQUM7WUFDbkQsSUFBSSxjQUFjLEtBQUssU0FBUyxJQUFJLGNBQWMsS0FBSyxlQUFlO2dCQUFFLFNBQVM7WUFDakYsUUFBUSxDQUFDLElBQUksQ0FBQztnQkFDWixJQUFJLEVBQUUsbUNBQW1DLENBQUMsaUJBQWlCO2dCQUMzRCxNQUFNO2dCQUNOLFFBQVE7Z0JBQ1IsZUFBZTtnQkFDZixjQUFjO2FBQ2YsQ0FBQyxDQUFDO1lBQ0gsSUFBSSxDQUFDLFNBQVMsQ0FBQyxHQUFHLENBQUMsY0FBYyxDQUFDLEVBQUUsQ0FBQztnQkFDbkMsUUFBUSxDQUFDLElBQUksQ0FBQztvQkFDWixJQUFJLEVBQUUsbUNBQW1DLENBQUMsZ0NBQWdDO29CQUMxRSxNQUFNO29CQUNOLFFBQVE7b0JBQ1IsZUFBZTtvQkFDZixjQUFjO2lCQUNmLENBQUMsQ0FBQztZQUNMLENBQUM7UUFDSCxDQUFDO0lBQ0gsQ0FBQztJQUNELE9BQU8sUUFBUSxDQUFDO0FBQ2xCLENBQUM7QUFFRCx3RUFBd0U7QUFDeEUseUNBQ0UsUUFBMkM7SUFFM0MsT0FBTyxRQUFRLENBQUMsR0FBRyxDQUFDLENBQUMsT0FBTyxFQUFFLEVBQUU7UUFDOUIsTUFBTSxJQUFJLEdBQUcsT0FBTyxDQUFDLElBQUksS0FBSyxtQ0FBbUMsQ0FBQyxpQkFBaUI7WUFDakYsQ0FBQyxDQUFDLDhCQUE4QjtZQUNoQyxDQUFDLENBQUMsMkNBQTJDLENBQUM7UUFDaEQsT0FBTyxHQUFHLElBQUksS0FBSyxPQUFPLENBQUMsUUFBUSxPQUFPLE9BQU8sQ0FBQyxNQUFNLGVBQWUsT0FBTyxDQUFDLGVBQWUsT0FBTyxPQUFPLENBQUMsY0FBYyxFQUFFLENBQUM7SUFDaEksQ0FBQyxDQUFDLENBQUM7QUFDTCxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiLyoqXG4gKiBBUEkgR2F0ZXdheSB2MiByb3V0ZS1rZXkgdHJhbnNpdGlvbiBjaGVjay5cbiAqXG4gKiBUaGlzIGlzIHRoZSByZXVzYWJsZSBoZWxwZXIgYmVoaW5kIHRoZSBjb25zdHJ1Y3QncyBtaWdyYXRpb24gdGVzdCBhbmQgYmVoaW5kXG4gKiBhbnkgY29uc3VtZXIgdGhhdCBzd2FwcyBhIGhhbmQtcm9sbGVkIHJvdXRlIGludmVudG9yeSBmb3IgYSBjb25zdHJ1Y3Qtb3duZWRcbiAqIG9uZS4gSXQgY29tcGFyZXMgT05FIGJlZm9yZS10ZW1wbGF0ZSBhbmQgT05FIGFmdGVyLXRlbXBsYXRlIG9mIHRoZSBTQU1FIHN0YWNrXG4gKiBhbmQgZmFpbHMgY2xvc2VkIG9uIHRoZSBvbmUgdGhpbmcgQVBJIEdhdGV3YXkgY2Fubm90IHRvbGVyYXRlOiBhIHJvdXRlIGtleVxuICogdGhhdCBpcyBoZWxkIGJ5IHR3byBsb2dpY2FsIGlkcyBpbiB0aGUgc2FtZSBBUEkgYWNyb3NzIGEgc2luZ2xlIHN0YWNrIHVwZGF0ZS5cbiAqXG4gKiBUaGUgdHdvIGZhaWx1cmUgc2hhcGVzIGl0IHJlcG9ydHMgYXJlOlxuICpcbiAqIDEuIGEgcm91dGUga2V5IHRoYXQgc3Vydml2ZXMgdGhlIHRyYW5zaXRpb24gYnV0IGNoYW5nZXMgdGhlIGxvZ2ljYWwgaWQgdGhhdFxuICogICAgaG9sZHMgaXQsIGFuZFxuICogMi4gYSByb3V0ZSByZXNvdXJjZSBjcmVhdGVkIGJ5IHRoaXMgdHJhbnNpdGlvbiB0aGF0IHRha2VzIGEgcm91dGUga2V5IGFub3RoZXJcbiAqICAgIGxvZ2ljYWwgaWQgaGVsZCBpbiB0aGUgc2FtZSBBUEkgYmVmb3JlLlxuICpcbiAqIENsb3VkRm9ybWF0aW9uIGFwcGxpZXMgYW4gdXBkYXRlIGFzIGNyZWF0ZS10aGVuLWRlbGV0ZSwgc28gZWl0aGVyIHNoYXBlIGxldHNcbiAqIHRoZSBuZXcgcm91dGUgYmUgY3JlYXRlZCB3aGlsZSB0aGUgb2xkIHJvdXRlIHdpdGggdGhlIHNhbWUga2V5IHN0aWxsIGV4aXN0cyxcbiAqIGFuZCBBUEkgR2F0ZXdheSByZWplY3RzIHRoZSB1cGRhdGUgd2l0aCBhIGR1cGxpY2F0ZSByb3V0ZS1rZXkgZXJyb3IuXG4gKlxuICogQW4gQVBJIHRoYXQgZXhpc3RzIGluIG9ubHkgb25lIG9mIHRoZSB0d28gdGVtcGxhdGVzIGlzIG5vdCBhIHRyYW5zaXRpb25cbiAqIGhhemFyZDogZGVsZXRpbmcgdGhlIG9sZCBBUEkgYW5kIGNyZWF0aW5nIHRoZSBjb25zb2xpZGF0ZWQgcmVwbGFjZW1lbnQgaW4gdGhlXG4gKiBzYW1lIHN0YWNrIG1vdmVzIGV2ZXJ5IHJvdXRlIGtleSB0byBhIGxvZ2ljYWxseSBkaWZmZXJlbnQgQVBJLCB3aGljaCBpcyB0aGVcbiAqIGRvY3VtZW50ZWQgbmV3LUFQSSBzd2FwLlxuICpcbiAqIEludGVybmFsIHRvIHRoZSBwYWNrYWdlOiBpdCBpcyBub3QgcGFydCBvZiB0aGUgZXhwb3J0ZWQganNpaSBzdXJmYWNlLlxuICovXG5cbi8qKiBGYWlsdXJlIHNoYXBlcyByZXBvcnRlZCBieSB7QGxpbmsgY2hlY2tSb3V0ZUtleVRyYW5zaXRpb25zfS4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeVJvdXRlVHJhbnNpdGlvblByb2JsZW1LaW5kIHtcbiAgLyoqIEEgc3Vydml2aW5nIHJvdXRlIGtleSBpcyBub3cgaGVsZCBieSBhIGRpZmZlcmVudCBsb2dpY2FsIGlkIGluIHRoZSBzYW1lIEFQSS4gKi9cbiAgT1dORVJTSElQX0NIQU5HRUQgPSBcIm93bmVyc2hpcC1jaGFuZ2VkXCIsXG4gIC8qKiBBIHJvdXRlIGNyZWF0ZWQgYnkgdGhpcyB0cmFuc2l0aW9uIHRvb2sgYSByb3V0ZSBrZXkgYWxyZWFkeSBoZWxkIGluIHRoZSBzYW1lIEFQSS4gKi9cbiAgQ1JFQVRFRF9ST1VURV9UQUtFU19FWElTVElOR19LRVkgPSBcImNyZWF0ZWQtcm91dGUtdGFrZXMtZXhpc3Rpbmcta2V5XCIsXG59XG5cbi8qKiBPbmUgdHJhbnNpdGlvbiBoYXphcmQuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVJvdXRlVHJhbnNpdGlvblByb2JsZW0ge1xuICAvKiogV2hpY2ggZmFpbHVyZSBzaGFwZSB3YXMgZGV0ZWN0ZWQuICovXG4gIHJlYWRvbmx5IGtpbmQ6IEFwcFRoZW9yeVJvdXRlVHJhbnNpdGlvblByb2JsZW1LaW5kO1xuICAvKiogTm9ybWFsaXplZCBgQVdTOjpBcGlHYXRld2F5VjI6OlJvdXRlLlByb3BlcnRpZXMuQXBpSWRgIG9mIHRoZSBhZmZlY3RlZCBBUEkuICovXG4gIHJlYWRvbmx5IGFwaVJlZjogc3RyaW5nO1xuICAvKiogVGhlIEFQSSBHYXRld2F5IHJvdXRlIGtleSB0aGF0IGlzIGhlbGQgdHdpY2UgYWNyb3NzIHRoZSB0cmFuc2l0aW9uLiAqL1xuICByZWFkb25seSByb3V0ZUtleTogc3RyaW5nO1xuICAvKiogTG9naWNhbCBpZCBob2xkaW5nIHRoZSBrZXkgYmVmb3JlIHRoZSB0cmFuc2l0aW9uLCB3aGVuIGl0IGV4aXN0ZWQuICovXG4gIHJlYWRvbmx5IGJlZm9yZUxvZ2ljYWxJZD86IHN0cmluZztcbiAgLyoqIExvZ2ljYWwgaWQgaG9sZGluZyB0aGUga2V5IGFmdGVyIHRoZSB0cmFuc2l0aW9uLiAqL1xuICByZWFkb25seSBhZnRlckxvZ2ljYWxJZD86IHN0cmluZztcbn1cblxuLyoqIFJvdXRlIGludmVudG9yeSBvZiBvbmUgQVBJIGluIG9uZSB0ZW1wbGF0ZS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5Um91dGVLZXlJbmRleCB7XG4gIC8qKiBOb3JtYWxpemVkIGBBcGlJZGAgb2YgdGhlIEFQSS4gKi9cbiAgcmVhZG9ubHkgYXBpUmVmOiBzdHJpbmc7XG4gIC8qKiBSb3V0ZSBrZXkgdG8gdGhlIHNpbmdsZSBsb2dpY2FsIGlkIHRoYXQgaG9sZHMgaXQuICovXG4gIHJlYWRvbmx5IGtleXM6IE1hcDxzdHJpbmcsIHN0cmluZz47XG4gIC8qKiBFdmVyeSBsb2dpY2FsIGlkIHRoYXQgaG9sZHMgYSByb3V0ZSBvbiB0aGlzIEFQSS4gKi9cbiAgcmVhZG9ubHkgbG9naWNhbElkczogc3RyaW5nW107XG59XG5cbmludGVyZmFjZSBKc29uVGVtcGxhdGUge1xuICByZWFkb25seSBSZXNvdXJjZXM/OiB7IFtsb2dpY2FsSWQ6IHN0cmluZ106IHVua25vd24gfTtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplQXBpUmVmKGFwaUlkOiB1bmtub3duKTogc3RyaW5nIHwgdW5kZWZpbmVkIHtcbiAgaWYgKHR5cGVvZiBhcGlJZCA9PT0gXCJzdHJpbmdcIikge1xuICAgIHJldHVybiBgbGl0ZXJhbDoke2FwaUlkfWA7XG4gIH1cbiAgY29uc3QgcmVmID0gKGFwaUlkIGFzIHsgUmVmPzogdW5rbm93biB9IHwgdW5kZWZpbmVkKT8uUmVmO1xuICBpZiAodHlwZW9mIHJlZiA9PT0gXCJzdHJpbmdcIikge1xuICAgIHJldHVybiBgcmVmOiR7cmVmfWA7XG4gIH1cbiAgaWYgKGFwaUlkID09PSB1bmRlZmluZWQgfHwgYXBpSWQgPT09IG51bGwpIHtcbiAgICByZXR1cm4gdW5kZWZpbmVkO1xuICB9XG4gIHJldHVybiBganNvbjoke0pTT04uc3RyaW5naWZ5KGFwaUlkKX1gO1xufVxuXG4vKipcbiAqIEluZGV4IGV2ZXJ5IEhUVFAgQVBJIHYyIHJvdXRlIGluIGEgQ2xvdWRGb3JtYXRpb24gdGVtcGxhdGUgYnkgQVBJIGFuZCByb3V0ZVxuICoga2V5LlxuICpcbiAqIFRocm93cyB3aGVuIG9uZSBBUEkgaG9sZHMgdGhlIHNhbWUgcm91dGUga2V5IG9uIHR3byBsb2dpY2FsIGlkczogdGhhdFxuICogdGVtcGxhdGUgaXMgbm90IGRlcGxveWFibGUgYXQgYWxsLCBsZXQgYWxvbmUgYXMgYSB0cmFuc2l0aW9uLlxuICovXG5leHBvcnQgZnVuY3Rpb24gaW5kZXhSb3V0ZUtleXModGVtcGxhdGU6IHVua25vd24pOiBNYXA8c3RyaW5nLCBBcHBUaGVvcnlSb3V0ZUtleUluZGV4PiB7XG4gIGNvbnN0IHJlc291cmNlcyA9ICgodGVtcGxhdGUgYXMgSnNvblRlbXBsYXRlIHwgdW5kZWZpbmVkKT8uUmVzb3VyY2VzID8/IHt9KTtcbiAgY29uc3QgYnlBcGkgPSBuZXcgTWFwPHN0cmluZywgeyBrZXlzOiBNYXA8c3RyaW5nLCBzdHJpbmc+OyBsb2dpY2FsSWRzOiBzdHJpbmdbXSB9PigpO1xuICBmb3IgKGNvbnN0IFtsb2dpY2FsSWQsIHJlc291cmNlXSBvZiBPYmplY3QuZW50cmllcyhyZXNvdXJjZXMpKSB7XG4gICAgY29uc3QgdHlwZWQgPSByZXNvdXJjZSBhcyB7XG4gICAgICBUeXBlPzogc3RyaW5nO1xuICAgICAgUHJvcGVydGllcz86IHsgQXBpSWQ/OiB1bmtub3duOyBSb3V0ZUtleT86IHVua25vd24gfTtcbiAgICB9O1xuICAgIGlmICh0eXBlZD8uVHlwZSAhPT0gXCJBV1M6OkFwaUdhdGV3YXlWMjo6Um91dGVcIikgY29udGludWU7XG4gICAgY29uc3QgYXBpUmVmID0gbm9ybWFsaXplQXBpUmVmKHR5cGVkLlByb3BlcnRpZXM/LkFwaUlkKTtcbiAgICBpZiAoYXBpUmVmID09PSB1bmRlZmluZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgcm91dGUgJHtsb2dpY2FsSWR9IG11c3QgcmVmZXJlbmNlIGl0cyBBUElgKTtcbiAgICB9XG4gICAgY29uc3Qgcm91dGVLZXkgPSB0eXBlZC5Qcm9wZXJ0aWVzPy5Sb3V0ZUtleTtcbiAgICBpZiAodHlwZW9mIHJvdXRlS2V5ICE9PSBcInN0cmluZ1wiIHx8IHJvdXRlS2V5ID09PSBcIlwiKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoYHJvdXRlICR7bG9naWNhbElkfSBtdXN0IGRlY2xhcmUgYSByb3V0ZSBrZXlgKTtcbiAgICB9XG4gICAgbGV0IGVudHJ5ID0gYnlBcGkuZ2V0KGFwaVJlZik7XG4gICAgaWYgKGVudHJ5ID09PSB1bmRlZmluZWQpIHtcbiAgICAgIGVudHJ5ID0geyBrZXlzOiBuZXcgTWFwKCksIGxvZ2ljYWxJZHM6IFtdIH07XG4gICAgICBieUFwaS5zZXQoYXBpUmVmLCBlbnRyeSk7XG4gICAgfVxuICAgIGNvbnN0IGV4aXN0aW5nID0gZW50cnkua2V5cy5nZXQocm91dGVLZXkpO1xuICAgIGlmIChleGlzdGluZyAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGByb3V0ZSBrZXkgJHtyb3V0ZUtleX0gbXVzdCBiZSBoZWxkIGJ5IGV4YWN0bHkgb25lIGxvZ2ljYWwgaWQgb24gQVBJICR7YXBpUmVmfSwgZm91bmQgJHtleGlzdGluZ30sICR7bG9naWNhbElkfWAsXG4gICAgICApO1xuICAgIH1cbiAgICBlbnRyeS5rZXlzLnNldChyb3V0ZUtleSwgbG9naWNhbElkKTtcbiAgICBlbnRyeS5sb2dpY2FsSWRzLnB1c2gobG9naWNhbElkKTtcbiAgfVxuICBjb25zdCBpbmRleCA9IG5ldyBNYXA8c3RyaW5nLCBBcHBUaGVvcnlSb3V0ZUtleUluZGV4PigpO1xuICBmb3IgKGNvbnN0IFthcGlSZWYsIGVudHJ5XSBvZiBieUFwaSkge1xuICAgIGluZGV4LnNldChhcGlSZWYsIHsgYXBpUmVmLCBrZXlzOiBlbnRyeS5rZXlzLCBsb2dpY2FsSWRzOiBlbnRyeS5sb2dpY2FsSWRzIH0pO1xuICB9XG4gIHJldHVybiBpbmRleDtcbn1cblxuLyoqXG4gKiBDb21wYXJlIGEgYmVmb3JlLXRlbXBsYXRlIGFuZCBhbiBhZnRlci10ZW1wbGF0ZSBvZiB0aGUgc2FtZSBzdGFjayBhbmQgcmV0dXJuXG4gKiBldmVyeSByb3V0ZSBrZXkgdGhhdCB3b3VsZCBiZSBoZWxkIGJ5IHR3byBsb2dpY2FsIGlkcyBpbiB0aGUgc2FtZSBBUEkgYWNyb3NzXG4gKiB0aGUgdHJhbnNpdGlvbi4gQW4gZW1wdHkgYXJyYXkgbWVhbnMgdGhlIHRyYW5zaXRpb24gaXMgc2FmZS5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNoZWNrUm91dGVLZXlUcmFuc2l0aW9ucyhcbiAgYmVmb3JlOiB1bmtub3duLFxuICBhZnRlcjogdW5rbm93bixcbik6IEFwcFRoZW9yeVJvdXRlVHJhbnNpdGlvblByb2JsZW1bXSB7XG4gIGNvbnN0IGJlZm9yZUluZGV4ID0gaW5kZXhSb3V0ZUtleXMoYmVmb3JlKTtcbiAgY29uc3QgYWZ0ZXJJbmRleCA9IGluZGV4Um91dGVLZXlzKGFmdGVyKTtcbiAgY29uc3QgcHJvYmxlbXM6IEFwcFRoZW9yeVJvdXRlVHJhbnNpdGlvblByb2JsZW1bXSA9IFtdO1xuICBmb3IgKGNvbnN0IFthcGlSZWYsIGJlZm9yZUFwaV0gb2YgYmVmb3JlSW5kZXgpIHtcbiAgICBjb25zdCBhZnRlckFwaSA9IGFmdGVySW5kZXguZ2V0KGFwaVJlZik7XG4gICAgaWYgKGFmdGVyQXBpID09PSB1bmRlZmluZWQpIGNvbnRpbnVlO1xuICAgIGNvbnN0IGJlZm9yZUlkcyA9IG5ldyBTZXQoYmVmb3JlQXBpLmxvZ2ljYWxJZHMpO1xuICAgIGZvciAoY29uc3QgW3JvdXRlS2V5LCBiZWZvcmVMb2dpY2FsSWRdIG9mIGJlZm9yZUFwaS5rZXlzKSB7XG4gICAgICBjb25zdCBhZnRlckxvZ2ljYWxJZCA9IGFmdGVyQXBpLmtleXMuZ2V0KHJvdXRlS2V5KTtcbiAgICAgIGlmIChhZnRlckxvZ2ljYWxJZCA9PT0gdW5kZWZpbmVkIHx8IGFmdGVyTG9naWNhbElkID09PSBiZWZvcmVMb2dpY2FsSWQpIGNvbnRpbnVlO1xuICAgICAgcHJvYmxlbXMucHVzaCh7XG4gICAgICAgIGtpbmQ6IEFwcFRoZW9yeVJvdXRlVHJhbnNpdGlvblByb2JsZW1LaW5kLk9XTkVSU0hJUF9DSEFOR0VELFxuICAgICAgICBhcGlSZWYsXG4gICAgICAgIHJvdXRlS2V5LFxuICAgICAgICBiZWZvcmVMb2dpY2FsSWQsXG4gICAgICAgIGFmdGVyTG9naWNhbElkLFxuICAgICAgfSk7XG4gICAgICBpZiAoIWJlZm9yZUlkcy5oYXMoYWZ0ZXJMb2dpY2FsSWQpKSB7XG4gICAgICAgIHByb2JsZW1zLnB1c2goe1xuICAgICAgICAgIGtpbmQ6IEFwcFRoZW9yeVJvdXRlVHJhbnNpdGlvblByb2JsZW1LaW5kLkNSRUFURURfUk9VVEVfVEFLRVNfRVhJU1RJTkdfS0VZLFxuICAgICAgICAgIGFwaVJlZixcbiAgICAgICAgICByb3V0ZUtleSxcbiAgICAgICAgICBiZWZvcmVMb2dpY2FsSWQsXG4gICAgICAgICAgYWZ0ZXJMb2dpY2FsSWQsXG4gICAgICAgIH0pO1xuICAgICAgfVxuICAgIH1cbiAgfVxuICByZXR1cm4gcHJvYmxlbXM7XG59XG5cbi8qKiBSZW5kZXIgdHJhbnNpdGlvbiBwcm9ibGVtcyBhcyBvbmUgaHVtYW4tcmVhZGFibGUgbGluZSBwZXIgaGF6YXJkLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGRlc2NyaWJlUm91dGVUcmFuc2l0aW9uUHJvYmxlbXMoXG4gIHByb2JsZW1zOiBBcHBUaGVvcnlSb3V0ZVRyYW5zaXRpb25Qcm9ibGVtW10sXG4pOiBzdHJpbmdbXSB7XG4gIHJldHVybiBwcm9ibGVtcy5tYXAoKHByb2JsZW0pID0+IHtcbiAgICBjb25zdCBraW5kID0gcHJvYmxlbS5raW5kID09PSBBcHBUaGVvcnlSb3V0ZVRyYW5zaXRpb25Qcm9ibGVtS2luZC5PV05FUlNISVBfQ0hBTkdFRFxuICAgICAgPyBcInJvdXRlIGtleSBjaGFuZ2VzIGxvZ2ljYWwgaWRcIlxuICAgICAgOiBcImNyZWF0ZWQgcm91dGUgdGFrZXMgYW4gZXhpc3Rpbmcgcm91dGUga2V5XCI7XG4gICAgcmV0dXJuIGAke2tpbmR9OiAke3Byb2JsZW0ucm91dGVLZXl9IG9uICR7cHJvYmxlbS5hcGlSZWZ9IG1vdmVkIGZyb20gJHtwcm9ibGVtLmJlZm9yZUxvZ2ljYWxJZH0gdG8gJHtwcm9ibGVtLmFmdGVyTG9naWNhbElkfWA7XG4gIH0pO1xufVxuIl19