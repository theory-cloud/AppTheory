import { Duration } from "aws-cdk-lib";
import type * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";

import type { AppTheoryHttpApiCorsOptions } from "./http-api";

/**
 * The methods the API Gateway v2 CORS preflight declares when the caller names
 * no `cors.allowMethods`. It is an exact declared set — the gateway answers
 * preflights with exactly this list — and it is mirrored by the runtime's
 * documented fail-closed rule: a stage that names no method answers none, so a
 * set that normalizes to nothing is refused at synthesis rather than deployed.
 */
export const DEFAULT_CORS_ALLOW_METHODS = [
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
];

/**
 * Normalize a declared CORS method set and fail closed on an empty one.
 *
 * Shared by `AppTheoryHttpApi` (through `buildCorsPreflight`) and
 * `AppTheoryRestApiRouter`: both answer preflights with an exact declared set,
 * and both refuse a set that declares no method at all.
 */
export function normalizeCorsAllowMethods(
  construct: string,
  methods: string[] | undefined,
  fallback: string[],
): string[] {
  const raw = methods ?? fallback;
  const normalized = raw
    .map((method) => String(method).trim().toUpperCase())
    .filter((method) => method !== "");
  if (normalized.length === 0) {
    throw new Error(
      `${construct} cors.allowMethods must declare at least one HTTP method; a CORS preflight answer is the declared method set and an empty set admits no method, so it is refused at synthesis instead of deployed`,
    );
  }
  return Array.from(new Set(normalized));
}

/**
 * Build the API Gateway v2 CORS preflight configuration shared by
 * `AppTheoryHttpApi` and the construct-owned `AppTheoryMcpServer` API.
 *
 * Internal to the package: it is not part of the exported jsii surface.
 */
export function buildCorsPreflight(
  input?: boolean | AppTheoryHttpApiCorsOptions,
): apigwv2.CorsPreflightOptions | undefined {
  if (!input) {
    return undefined;
  }
  const options = input === true ? {} : input;
  return {
    allowOrigins: options.allowOrigins ?? ["*"],
    allowMethods: normalizeCorsAllowMethods(
      "AppTheoryHttpApi",
      options.allowMethods,
      DEFAULT_CORS_ALLOW_METHODS,
    ) as apigwv2.CorsHttpMethod[],
    allowHeaders: options.allowHeaders ?? ["content-type", "authorization", "x-request-id", "x-tenant-id"],
    exposeHeaders: options.exposeHeaders ?? ["x-request-id"],
    allowCredentials: options.allowCredentials ?? false,
    maxAge: options.maxAge ?? Duration.minutes(10),
  };
}
