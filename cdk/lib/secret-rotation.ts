import { Stack } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

/**
 * The construct name every refusal and every grant names, so a synthesis error
 * reads as this construct refusing its own shape.
 */
const CONSTRUCT_NAME = "AppTheorySecretRotation";

/**
 * The rotation actions a Secrets Manager rotation Lambda needs to run the
 * four-step rotation protocol (`createSecret`, `setSecret`, `testSecret`,
 * `finishSecret`) against one secret: read the current version, stage a
 * pending version, and move the `AWSCURRENT` label when the rotation finishes.
 *
 * Mirrors the least-privilege statement `aws-cdk-lib`'s own
 * `SecretRotation`/`RotationSchedule` adds
 * (`aws-secretsmanager/lib/rotation-schedule.js`, pinned `aws-cdk-lib@2.279.0`).
 */
const ROTATION_ACTIONS = [
  "secretsmanager:DescribeSecret",
  "secretsmanager:GetSecretValue",
  "secretsmanager:PutSecretValue",
  "secretsmanager:UpdateSecretVersionStage",
];

/**
 * `secretsmanager:GetRandomPassword` is the one action a rotation Lambda needs
 * that has no resource-level permission in IAM: the API generates a password
 * and touches no secret, so IAM requires `Resource: "*"`. It is granted alone,
 * on its own statement, and it is the only `secretsmanager:*` action this
 * construct allows on `*`.
 */
const RANDOM_PASSWORD_ACTION = "secretsmanager:GetRandomPassword";

/**
 * Secrets Manager service principal that invokes the rotation function.
 */
const SECRETS_MANAGER_PRINCIPAL = "secretsmanager.amazonaws.com";

/**
 * The rotation interval bounds AWS accepts for `AutomaticallyAfterDays`.
 *
 * `aws-cdk-lib`'s `RotationSchedule` refuses an interval over 1000 days
 * (`Duration.days(1000)`, `aws-secretsmanager/lib/rotation-schedule.js`), and
 * the Secrets Manager `RotationRulesType` API documents the same range: minimum
 * 1, maximum 1000 days. A smaller interval can always be expressed; a larger one
 * cannot be deployed, so it is refused at synthesis here instead of at deploy.
 */
const MIN_AUTOMATIC_AFTER_DAYS = 1;
const MAX_AUTOMATIC_AFTER_DAYS = 1000;

/**
 * Secrets Manager schedule expressions are `rate(...)` or `cron(...)` in UTC
 * (`RotationRulesType.ScheduleExpression`). Anything else is refused at
 * synthesis rather than by the service during a stack update.
 */
const SCHEDULE_EXPRESSION_PATTERN = /^(rate|cron)\(\s*\S.*\)$/;

/**
 * A rotation window is written in hours — `3h` for a three hour window — and
 * cannot extend into the next UTC day (`RotationRulesType.Duration`), so the
 * only range worth accepting is one hour up to twenty-four.
 */
const ROTATION_WINDOW_PATTERN = /^(\d{1,2})h$/;
const MAX_ROTATION_WINDOW_HOURS = 24;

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
   */
  readonly secret: secretsmanager.ISecret;

  /**
   * The consumer's rotation Lambda, implementing the Secrets Manager four-step
   * rotation protocol (`createSecret` / `setSecret` / `testSecret` /
   * `finishSecret`) for this secret's own envelope format.
   *
   * The function must be one this stack can attach a resource policy to: a
   * function created in this app (this stack, or another stack of the same app),
   * or an imported function declared with `sameEnvironment: true`. The construct
   * attaches the Lambda resource policy that lets
   * `secretsmanager.amazonaws.com` invoke it; an imported function that does not
   * claim the same environment drops that policy instead of creating it, which
   * would leave every rotation invocation denied at the first scheduled window,
   * so the construct refuses it by name at synthesis. The function's role
   * receives exactly the secret-scoped rotation actions, the secret's
   * customer-managed key (when it has one), and
   * `secretsmanager:GetRandomPassword`.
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
 * @example
 * const rotation = new AppTheorySecretRotation(this, "SecretRotation", {
 *   secret,
 *   rotationFunction: rotationLambda,
 *   automaticallyAfterDays: 30,
 * });
 * // ... deploy, prove the rotation in the lab, then flip the gate:
 * // enabled: true
 */
export class AppTheorySecretRotation extends Construct {
  /**
   * Whether this construct created a rotation schedule. Always the effective
   * value of `props.enabled`, which defaults to `false`.
   */
  public readonly enabled: boolean;

  /**
   * The rotation schedule, or `undefined` when `enabled` is `false`.
   */
  public readonly schedule?: secretsmanager.CfnRotationSchedule;

  constructor(scope: Construct, id: string, props: AppTheorySecretRotationProps) {
    super(scope, id);

    // The schedule's rules are validated whether or not rotation is enabled: a
    // half-configured rotation is refused while the gate is still closed, not
    // on the stack update that turns rotation on.
    const rotationRules = resolveRotationRules(props);
    const invokePermission = grantRotationAccess(this, props);

    const enabled = props.enabled === true;
    this.enabled = enabled;
    if (!enabled) {
      return;
    }

    const schedule = new secretsmanager.CfnRotationSchedule(this, "Schedule", {
      secretId: props.secret.secretArn,
      rotationLambdaArn: props.rotationFunction.functionArn,
      rotationRules,
      rotateImmediatelyOnUpdate: props.rotateImmediatelyOnUpdate,
    });
    // The Lambda resource policy is a separate CloudFormation resource: without
    // this dependency the schedule can be created first, and the rotation
    // Secrets Manager starts on creation is refused by the function.
    schedule.node.addDependency(invokePermission);
    this.schedule = schedule;
  }
}

/**
 * Resolves the CloudFormation `RotationRules` from the mutually exclusive
 * rotation interval props, refusing every shape AWS would refuse or ignore.
 */
function resolveRotationRules(
  props: AppTheorySecretRotationProps,
): secretsmanager.CfnRotationSchedule.RotationRulesProperty {
  const days = props.automaticallyAfterDays;
  const expression = props.scheduleExpression;
  const window = props.rotationWindowDuration;

  if (days === undefined && expression === undefined) {
    throw new Error(
      `${CONSTRUCT_NAME}: exactly one of automaticallyAfterDays or scheduleExpression is required; ` +
        "neither was provided, so the rotation would have no schedule",
    );
  }
  if (days !== undefined && expression !== undefined) {
    throw new Error(
      `${CONSTRUCT_NAME}: automaticallyAfterDays and scheduleExpression are mutually exclusive ` +
        `(received automaticallyAfterDays=${days} and scheduleExpression=${JSON.stringify(expression)}); ` +
        "Secrets Manager accepts one rotation interval per secret",
    );
  }

  if (days !== undefined) {
    if (!Number.isInteger(days) || days < MIN_AUTOMATIC_AFTER_DAYS || days > MAX_AUTOMATIC_AFTER_DAYS) {
      throw new Error(
        `${CONSTRUCT_NAME}: automaticallyAfterDays must be an integer from ${MIN_AUTOMATIC_AFTER_DAYS} to ` +
          `${MAX_AUTOMATIC_AFTER_DAYS} days (AWS accepts no interval longer than ` +
          `${MAX_AUTOMATIC_AFTER_DAYS} days); received ${String(days)}`,
      );
    }
    if (window !== undefined) {
      throw new Error(
        `${CONSTRUCT_NAME}: rotationWindowDuration is only valid with scheduleExpression; ` +
          `received rotationWindowDuration=${JSON.stringify(window)} with automaticallyAfterDays=${days}`,
      );
    }
    return { automaticallyAfterDays: days };
  }

  const scheduleExpression = expression as string;
  if (typeof scheduleExpression !== "string" || !SCHEDULE_EXPRESSION_PATTERN.test(scheduleExpression)) {
    throw new Error(
      `${CONSTRUCT_NAME}: scheduleExpression must be a Secrets Manager rate(...) or cron(...) expression ` +
        `(UTC), for example "rate(7 days)" or "cron(0 2 ? * MON *)"; received ${JSON.stringify(expression)}`,
    );
  }

  if (window === undefined) {
    return { scheduleExpression };
  }

  const hours = ROTATION_WINDOW_PATTERN.exec(window);
  const windowHours = hours === null ? Number.NaN : Number.parseInt(hours[1], 10);
  if (!Number.isInteger(windowHours) || windowHours < 1 || windowHours > MAX_ROTATION_WINDOW_HOURS) {
    throw new Error(
      `${CONSTRUCT_NAME}: rotationWindowDuration must be 1 to ${MAX_ROTATION_WINDOW_HOURS} hours written ` +
        `as "<hours>h", for example "3h" (a rotation window cannot extend into the next UTC day); ` +
        `received ${JSON.stringify(window)}`,
    );
  }

  return { scheduleExpression, duration: window };
}

/**
 * Grants the rotation Lambda exactly what rotating this one secret needs, and
 * attaches the resource policy Secrets Manager invokes it through.
 *
 * Returns the Lambda permission construct so the schedule can depend on it.
 */
function grantRotationAccess(scope: Construct, props: AppTheorySecretRotationProps): Construct {
  const secret = props.secret;
  const rotationFunction = props.rotationFunction;
  const region = Stack.of(scope).region;

  // A customer-managed key is used twice during a rotation: Secrets Manager
  // decrypts the stored value so the Lambda can read it, and encrypts the value
  // the Lambda staged. AWS grants both through the service principal, not to the
  // Lambda directly, so the key policy allows only calls made on Secrets
  // Manager's behalf — the same grant `aws-cdk-lib`'s `RotationSchedule` makes
  // (`aws-secretsmanager/lib/rotation-schedule.js`).
  const encryptionKey = secret.encryptionKey;
  if (encryptionKey !== undefined) {
    encryptionKey.grantEncryptDecrypt(
      new kms.ViaServicePrincipal(
        `secretsmanager.${region}.amazonaws.com`,
        rotationFunction.grantPrincipal,
      ),
    );
  }

  rotationFunction.addToRolePolicy(
    new iam.PolicyStatement({
      actions: [...ROTATION_ACTIONS],
      resources: [secretScopedArn(secret)],
    }),
  );
  rotationFunction.addToRolePolicy(
    new iam.PolicyStatement({
      actions: [RANDOM_PASSWORD_ACTION],
      resources: ["*"],
    }),
  );

  const permissionId = "SecretsManagerInvokePermission";
  rotationFunction.addPermission(permissionId, {
    principal: new iam.ServicePrincipal(SECRETS_MANAGER_PRINCIPAL),
    action: "lambda:InvokeFunction",
    // The service principal is the same in every account and every secret, so
    // without these conditions any account's Secrets Manager could invoke this
    // function given its ARN (a confused deputy). `aws:SourceAccount` and
    // `aws:SourceArn` are the keys Secrets Manager sends when it calls the
    // rotation function, so pinning both keeps exactly this account's Secrets
    // Manager rotating exactly this secret.
    sourceAccount: Stack.of(scope).account,
    // The pin is the same suffix-aware ARN the role policy is scoped to, not
    // `secret.secretArn`: the value Secrets Manager sends as `aws:SourceArn` is
    // the secret's complete ARN, name plus the six random characters AWS
    // appends, and the Lambda resource policy evaluates that condition with
    // `ArnLike`. A secret imported by name carries only the ARN prefix, so
    // pinning it directly names an ARN no invocation ever presents and every
    // rotation would be denied.
    sourceArn: secretScopedArn(secret),
    // The permission belongs to this construct, not to the function, so two
    // rotations sharing one rotation function cannot collide on the statement id.
    scope,
  });

  const permission = scope.node.tryFindChild(permissionId);
  if (permission === undefined) {
    throw new Error(
      `${CONSTRUCT_NAME}: ${rotationFunction.node.path} cannot carry a Lambda resource policy ` +
        "(it is an imported function that does not declare sameEnvironment: true, so it drops the " +
        "permission instead of creating it), so Secrets Manager cannot be allowed to invoke it; " +
        "pass a rotation function created in this app, or one imported with sameEnvironment: true",
    );
  }

  return permission;
}

/**
 * The ARN this one secret is named by, both in the rotation role's policy and
 * in the invoke permission's `aws:SourceArn` condition.
 *
 * A secret created in this app, or imported by its complete ARN, knows its
 * complete ARN, which is returned unchanged. A secret imported by name or by
 * partial ARN does not carry the six random characters AWS appends, so the
 * statement names that one secret's ARN prefix with the suffix wildcarded —
 * the same narrowing `aws-cdk-lib`'s `RotationSchedule` applies. It never
 * widens to `*`.
 */
function secretScopedArn(secret: secretsmanager.ISecret): string {
  const fullArn = secret.secretFullArn;
  if (fullArn !== undefined) {
    return fullArn;
  }
  return `${secret.secretArn}-??????`;
}
