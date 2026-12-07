/**
 * Inventory handler - demonstrates inventory-driven multi-Lambda routing.
 *
 * Two rules this handler exists to demonstrate, because deployments copy it:
 *
 * 1. The record's identity is the PATH's. A client that sends `{"id": "..."}`
 *    either agrees with the path or is refused; it can never move the record it
 *    just wrote. Spreading a request body over a server-derived key hands the
 *    caller the key.
 * 2. A malformed body is a deliberate 4xx. An unhandled `JSON.parse` throws out
 *    of the handler, API Gateway turns that into a 502, and the caller cannot
 *    tell it from an outage.
 *
 * AUTHORIZATION POSTURE. This stack deploys every route with API Gateway's open
 * default (`AuthorizationType.NONE`) so the example's rows can probe it without
 * an authorizer. That is a property of this example, NOT of the pattern: these
 * routes are anonymous mutations. A copy must pass the router's `authorizer`
 * prop (or `authorizationType`) before the inventory routes are reachable by
 * anyone, and must derive the record's key from the authenticated principal as
 * well as the path when records belong to callers.
 *
 * examples-lint: allow unauthenticated-route the example demonstrates routing, not authorization: every route is deployed with AuthorizationType.NONE so the rows can probe it anonymously, the README states the authorizer a copy must attach, and the handler never trusts a client-supplied key
 */

// In-memory inventory store (for demo purposes). A deployment reads and writes a
// durable store with a conditional write on the derived key.
const inventory = new Map([
    ["item-1", { id: "item-1", name: "Widget A", quantity: 100 }],
    ["item-2", { id: "item-2", name: "Widget B", quantity: 50 }],
    ["item-3", { id: "item-3", name: "Gadget C", quantity: 25 }],
]);

const JSON_HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
};

function respond(statusCode, payload) {
    return {
        statusCode,
        headers: JSON_HEADERS,
        body: payload === undefined ? "" : JSON.stringify(payload),
    };
}

function refuse(statusCode, error, extra) {
    return respond(statusCode, { error, ...(extra ?? {}) });
}

/**
 * The path's record id, or null when the route matched without one. The value is
 * the only identity this handler will store.
 */
function pathIdentity(event) {
    const candidate = event.pathParameters?.id;
    if (typeof candidate !== "string") {
        return null;
    }
    const trimmed = candidate.trim();
    return trimmed === "" ? null : trimmed;
}

/**
 * A JSON object body, or a refusal reason. Every failure here is the caller's,
 * so every failure is a 400 — never a thrown exception the platform turns into a
 * 502.
 */
function parseObjectBody(event) {
    const raw = event.isBase64Encoded
        ? Buffer.from(String(event.body ?? ""), "base64").toString("utf8")
        : event.body;
    if (raw === null || raw === undefined || String(raw).trim() === "") {
        return { ok: true, value: {} };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { ok: false, error: "the request body is not valid JSON" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "the request body must be a JSON object" };
    }
    return { ok: true, value: parsed };
}

export async function handler(event) {
    const { httpMethod } = event;
    const itemId = pathIdentity(event);

    if (itemId === null) {
        return refuse(400, "the record id is required in the path");
    }

    switch (httpMethod) {
        case "GET": {
            const item = inventory.get(itemId);
            if (!item) {
                return refuse(404, "Item not found", { id: itemId });
            }
            return respond(200, item);
        }

        case "PUT": {
            const parsed = parseObjectBody(event);
            if (!parsed.ok) {
                return refuse(400, parsed.error);
            }
            const body = parsed.value;
            if (body.id !== undefined && body.id !== itemId) {
                // The caller is naming a different record than the one it
                // addressed. Refusing is the only answer that keeps the stored
                // identity server-derived.
                return refuse(400, "the record identity is derived from the path", {
                    id: itemId,
                });
            }
            const { id: _ignored, ...attributes } = body;
            // The derived id is applied last, so no attribute in the body can
            // override it even if the check above is ever relaxed.
            const updated = { ...attributes, id: itemId };
            inventory.set(itemId, updated);
            return respond(200, updated);
        }

        case "DELETE": {
            const existed = inventory.delete(itemId);
            return existed
                ? { statusCode: 204, headers: JSON_HEADERS, body: "" }
                : refuse(404, "Item not found", { id: itemId });
        }

        default:
            return refuse(405, "Method not allowed", { method: httpMethod });
    }
}
