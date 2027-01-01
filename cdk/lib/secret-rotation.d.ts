import * as lambda from "aws-cdk-lib/aws-lambda";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";
/**
 * Properties for `AppTheorySecretRotation`.
 */
export interface AppTheorySecretRotationProps {
    /**
     * The secret to rotate.
     *
     * The secret is granted to the rotation Lambda and named in the rotation
     * schedule; it is not mutated. This construct deliberately does not touch the
     * secret's resource policy (unlike `aws-cdk-lib`'s `RotationSchedule`, which
     * calls `denyAccountRootDelete()` on it): the policy on the secret is the
     * consumer's security posture, not rotation wiring.
     *
     * A customer-managed key (`encryptionKey`) is granted in the key's own key
     * policy, through the Secrets Manager service principal, so the key must be
     * one this stack can write a key policy for — a `kms.Key` created in this
     * app. An imported key (`Key.fromKeyArn`, `Key.fromLookup`,
     * `Alias.fromAliasName`) carries no key policy, so `aws-cdk-lib` adds nothing
     * and the rotation would be denied the decrypt and encrypt on the secret's
     * value; the construct refuses that shape at synthesis instead.
     */
    readonly secret: secretsmanager.ISecret;
    /**
     * The consumer's rotation Lambda, implementing the Secrets Manager four-step
     * rotation protocol (`createSecret` / `setSecret` / `testSecret` /
     * `finishSecret`) for this secret's own envelope format.
     *
     * The function's role receives exactly the secret-scoped rotation actions, the
     * secret's customer-managed key (when it has one), and
     * `secretsmanager:GetRandomPassword`, and the construct attaches the Lambda
     * resource policy that lets `secretsmanager.amazonaws.com` invoke it. Exactly
     * two shapes carry both:
     *
     * - A function created in this app — this stack, or another stack of the same
     *   app. This is the shape the construct is built for.
     * - An imported function declared with `sameEnvironment: true` **and** a role
     *   (for example `iam.Role.fromRoleArn(...)`): the grants land on that role,
     *   and the invoke permission lands on the function.
     *
     * Every other imported shape is refused at synthesis, by name, rather than
     * synthesized without one of the two. `aws-cdk-lib` drops the invoke
     * permission for an imported function that does not declare
     * `sameEnvironment: true`, and it drops the role grants for any function with
     * no role (`FunctionBase.addToRolePolicy` returns without adding a statement).
     * Either way the stack would deploy and then be denied at the first scheduled
     * rotation, so the construct checks that the permission and the grants landed
     * and refuses the shape that leaves one of them out.
     */
    readonly rotationFunction: lambda.IFunction;
    /**
     * Whether this construct creates the `AWS::SecretsManager::RotationSchedule`
     * that turns rotation on.
     *
     * **This is a safety gate and it defaults to `false`.** Secrets Manager starts
     * rotating the moment a rotation schedule exists, and `RotateImmediatelyOnUpdate`
     * defaults to `true`, so creating the schedule can rotate the secret within
     * minutes of the stack update. Deploy the rotation Lambda, and every reader
     * that must still accept the outgoing and incoming value at the same time
     * (an overlap-capable reader), to the lab first, prove the rotation there, and
     * only then set `enabled: true`.
     *
     * The IAM grants and the Lambda invoke permission are created either way, so
     * turning rotation on is exactly one additive change: the schedule itself.
     *
     * @default false
     */
    readonly enabled?: boolean;
    /**
     * The number of days between automatic rotations.
     *
     * Exactly one of `automaticallyAfterDays` and `scheduleExpression` is required.
     * Must be an integer from 1 to 1000: AWS accepts at most 1000 days, so a longer
     * interval cannot be deployed and is refused at synthesis.
     */
    readonly automaticallyAfterDays?: number;
    /**
     * A Secrets Manager `rate(...)` or `cron(...)` expression (UTC) that defines
     * the rotation schedule, for example `rate(7 days)` or `cron(0 2 ? * MON *)`.
     *
     * Exactly one of `automaticallyAfterDays` and `scheduleExpression` is required.
     * A `rate()` interval may be as short as four hours. The expression is validated
     * as a `rate(...)`/`cron(...)` shape at synthesis; the window it names is
     * enforced by Secrets Manager.
     */
    readonly scheduleExpression?: string;
    /**
     * The length of the rotation window, written in hours, for example `3h`.
     *
     * Only valid with `scheduleExpression`: CloudFormation's `Duration` describes
     * the window a `ScheduleExpression` opens, and a window on an
     * `automaticallyAfterDays` schedule is not a shape AWS honours — refusing it
     * here is better than synthesizing a property the service ignores. The window
     * must not extend into the next UTC day, so the accepted range is `1h` to `24h`.
     */
    readonly rotationWindowDuration?: string;
    /**
     * Whether Secrets Manager rotates the secret immediately when the rotation
     * schedule is created or updated, or waits for the next scheduled window.
     *
     * Left unset, which is CloudFormation's default of `true`: the stack that turns
     * rotation on rotates the secret at that moment. That default is why `enabled`
     * defaults to `false` — set `enabled: true` only once the rotation Lambda and
     * the overlap-capable readers are deployed and proven. Set this to `false` to
     * have Secrets Manager run only the `testSecret` step when the schedule is
     * updated.
     *
     * @default - CloudFormation's default, `true`
     */
    readonly rotateImmediatelyOnUpdate?: boolean;
}
/**
 * Runs one AWS Secrets Manager rotation for a secret, with the least-privilege
 * wiring it needs and a schedule that stays off until the consumer asks for it.
 *
 * AppTheory owns the execution and schedule wiring; the consumer owns the
 * envelope. The rotation Lambda is the consumer's own function — it is the only
 * code that knows whether the secret holds a password, a token, or a key pair,
 * and where the outgoing and incoming value are used. This construct
 * deliberately carries no envelope logic and no secret-format knowledge: it
 * wires the Lambda's role, the Lambda's resource policy, the secret's
 * customer-managed key, and the `AWS::SecretsManager::RotationSchedule`.
 *
 * What the construct creates:
 *
 * - The rotation Lambda's role policy: exactly `DescribeSecret`,
 *   `GetSecretValue`, `PutSecretValue` and `UpdateSecretVersionStage` on this
 *   secret's ARN, plus `GetRandomPassword` on `*` (the one Secrets Manager action
 *   IAM gives no resource-level permission to).
 * - The secret's customer-managed KMS key, when the secret has one: encrypt and
 *   decrypt granted to the rotation Lambda's role through
 *   `secretsmanager.<region>.amazonaws.com`, which is how Secrets Manager
 *   re-encrypts the value and how the rotation Lambda reads it.
 * - The Lambda resource policy: `lambda:InvokeFunction` for
 *   `secretsmanager.amazonaws.com`, conditioned on this account and on this
 *   secret's ARN — suffix-wildcarded when the secret is known only by name — so
 *   no other account's Secrets Manager and no other secret can invoke the
 *   function.
 * - The rotation schedule — only when `enabled` is `true` — depending on that
 *   resource policy so the permission exists before Secrets Manager can call.
 *
 * What the construct refuses at synthesis, by name, is every shape in which one
 * of those would be dropped in silence: a rotation function that cannot carry
 * the invoke permission (an imported function without `sameEnvironment: true`),
 * a rotation function with no role for the grants to land on (an imported
 * function declared without `role`), and a secret whose customer-managed key
 * carries no key policy to write (an imported key). Each one would otherwise
 * synthesize without a grant and be denied at the first scheduled rotation.
 *
 * @example
 * const rotation = new AppTheorySecretRotation(this, "SecretRotation", {
 *   secret,
 *   rotationFunction: rotationLambda,
 *   automaticallyAfterDays: 30,
 * });
 * // ... deploy, prove the rotation in the lab, then flip the gate:
 * // enabled: true
 */
export declare class AppTheorySecretRotation extends Construct {
    /**
     * Whether this construct created a rotation schedule. Always the effective
     * value of `props.enabled`, which defaults to `false`.
     */
    readonly enabled: boolean;
    /**
     * The rotation schedule, or `undefined` when `enabled` is `false`.
     */
    readonly schedule?: secretsmanager.CfnRotationSchedule;
    constructor(scope: Construct, id: string, props: AppTheorySecretRotationProps);
}
