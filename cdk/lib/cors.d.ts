import type * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import type { AppTheoryHttpApiCorsOptions } from "./http-api";
/**
 * The methods the API Gateway v2 CORS preflight declares when the caller names
 * no `cors.allowMethods`. It is an exact declared set — the gateway answers
 * preflights with exactly this list — and it is mirrored by the runtime's
 * documented fail-closed rule: a stage that names no method answers none, so a
 * set that normalizes to nothing is refused at synthesis rather than deployed.
 */
export declare const DEFAULT_CORS_ALLOW_METHODS: string[];
/**
 * Normalize a declared CORS method set and fail closed on an empty one.
 *
 * Shared by `AppTheoryHttpApi` (through `buildCorsPreflight`) and
 * `AppTheoryRestApiRouter`: both answer preflights with an exact declared set,
 * and both refuse a set that declares no method at all.
 */
export declare function normalizeCorsAllowMethods(construct: string, methods: string[] | undefined, fallback: string[]): string[];
/**
 * Build the API Gateway v2 CORS preflight configuration shared by
 * `AppTheoryHttpApi` and the construct-owned `AppTheoryMcpServer` API.
 *
 * Internal to the package: it is not part of the exported jsii surface.
 */
export declare function buildCorsPreflight(input?: boolean | AppTheoryHttpApiCorsOptions): apigwv2.CorsPreflightOptions | undefined;
