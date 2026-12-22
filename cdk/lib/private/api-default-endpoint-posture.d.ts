import type { CfnResource } from "aws-cdk-lib";
import type { Construct } from "constructs";
/**
 * One reader for the API Gateway "default endpoint is off" posture.
 *
 * The posture is one CloudFormation property — `DisableExecuteApiEndpoint` on
 * an `AWS::ApiGatewayV2::Api` or an `AWS::ApiGateway::RestApi` — and there are
 * two ways a construct can set it:
 *
 * 1. the typed L1 property (`cfnApi.disableExecuteApiEndpoint = true`), which
 *    is what `AppTheoryMcpServer` writes on the API it owns; or
 * 2. a raw property override (`cfnApi.addPropertyOverride(
 *    "DisableExecuteApiEndpoint", true)`), which is the only write that can
 *    reach an API somebody else already constructed — an API handed to
 *    `AppTheoryProtectedPublicApi` through `props.httpApi`/`props.restApi` was
 *    built (and its L1 properties captured or set) before the construct ran, so
 *    the typed setter is not reliably reachable there. `addPropertyOverride` is
 *    the documented way to set a property after construction and it reaches the
 *    emitted template on every CDK v2.
 *
 * The two writes are the same template property, so a proof that reads only one
 * of them proves a writing path rather than the posture: it refuses a stack
 * whose template is right (the 2026-12-21 `AppTheoryMcpServer` +
 * `AppTheoryProtectedPublicApi` composition) and it accepts a stack whose
 * template is wrong (a typed `true` undone by a later override). This reader
 * resolves the property the emitted template will carry, with CDK's own
 * precedence: a raw `Properties.DisableExecuteApiEndpoint` override is
 * deep-merged over the typed value, so it wins — and an override that resolves
 * to `undefined` (a deletion override) deletes the property instead of falling
 * back to the typed value.
 *
 * Every construct that asserts or establishes the posture consults this one
 * reader, so two proofs of the same posture cannot disagree.
 */
/**
 * Where the effective `DisableExecuteApiEndpoint` value comes from.
 */
export type ApiDefaultEndpointPostureSource = "typed" | "override" | "unset";
/**
 * The effective default-endpoint posture of one API Gateway resource.
 */
export interface ApiDefaultEndpointPosture {
    /**
     * The value the emitted template's `DisableExecuteApiEndpoint` resolves to,
     * or `undefined` when the template carries no such property.
     */
    readonly value: unknown;
    /**
     * The write the value comes from.
     */
    readonly source: ApiDefaultEndpointPostureSource;
    /**
     * True only when the emitted property resolves to the literal `true`.
     *
     * A token (a parameter, a `Ref`, an `Fn::If`) is never literal `true`: an
     * unresolvable posture is refused rather than assumed.
     */
    readonly disabled: boolean;
}
/**
 * The CloudFormation property that carries the default-endpoint posture.
 */
export declare const API_DEFAULT_ENDPOINT_PROPERTY = "DisableExecuteApiEndpoint";
/**
 * The CDK-resolved `DisableExecuteApiEndpoint` of one API Gateway resource, as
 * the emitted template will carry it.
 */
export declare function apiDefaultEndpointPosture(scope: Construct, resource: CfnResource): ApiDefaultEndpointPosture;
/**
 * The verdict for one resource in the words the proofs use, so a refusal names
 * what the stack actually says instead of restating a message.
 */
export declare function describeApiDefaultEndpointPosture(posture: ApiDefaultEndpointPosture): string;
