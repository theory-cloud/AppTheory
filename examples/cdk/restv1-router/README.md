# REST API v1 Router Example

This example demonstrates the `AppTheoryRestApiRouter` construct for multi-Lambda routing with SSE streaming support.

## Features Demonstrated

- **Multi-Lambda routing**: Different Lambda functions handling different routes
- **SSE streaming**: Response streaming with proper URI/timeout configuration
- **Stage controls**: Access logging, metrics, and throttling
- **Path-based routing**: GraphQL, SSE, inventory, and catch-all proxy routes

## Authorization posture (read this before copying)

This example demonstrates routing, so `AppTheoryRestApiRouter` is constructed
**without an authorizer** and every method is deployed with API Gateway's open
default, `AuthorizationType.NONE`. The inventory routes are therefore anonymous
`GET`/`PUT`/`DELETE` — including a mutation — and the example's rows probe them
that way on purpose.

That is a property of the example, not of the pattern. A copy must:

- pass `authorizer` (or `authorizationType`) to `AppTheoryRestApiRouter`, which
  applies the authorizer to every Lambda integration method (CORS preflight
  `OPTIONS` stays unauthenticated by design);
- keep the record's identity server-derived, as `handlers/inventory.mjs` does: it
  takes the identity from the path, refuses a body that names a different record,
  and applies the derived id last so no attribute can override it;
- scope the key to the authenticated principal when records belong to callers.

The `examples-lint` annotation on the route declaration in `lib/restv1-stack.ts`
is what keeps the posture explicit rather than accidental: a mutating route
without an authorization guard has to carry a reviewed annotation with its
reason, or `make examples-lint` fails.

## Structure

```
restv1-router/
├── bin/
│   └── app.ts           # CDK app entry point
├── lib/
│   └── restv1-stack.ts  # Stack definition
├── handlers/
│   ├── sse.mjs          # SSE streaming handler
│   ├── graphql.mjs      # GraphQL handler
│   ├── api.mjs          # General API handler
│   └── inventory.mjs    # Inventory handler
├── cdk.json
├── package.json
└── tsconfig.json
```

## Request handling the handler insists on

`PUT /inventory/{id}` answers `400` — never `502` — for a body that is not valid
JSON, is not a JSON object, or names a different record than the path. A client
supplied `id` is never stored, and a refused write changes nothing.
`handlers/inventory.test.mjs` runs those cases with `node --test`.

## Deploy

```bash
npm install
npx cdk deploy
```

## Test SSE Endpoint

```bash
curl -N https://<api-id>.execute-api.<region>.amazonaws.com/prod/sse
```

## Acceptance Criteria

This example proves:

1. ✅ SSE paths → `sse` Lambda with streaming enabled
2. ✅ `/api/graphql` → `graphql` Lambda
3. ✅ `/{proxy+}` → `api` Lambda (catch-all)
4. ✅ `/inventory/{id}` → `inventory` Lambda (inventory-driven path)
5. ✅ Streaming routes synthesize with `STREAM` + `/response-streaming-invocations` + `900000`
