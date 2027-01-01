"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppTheorySecretRotation = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const kms = __importStar(require("aws-cdk-lib/aws-kms"));
const secretsmanager = __importStar(require("aws-cdk-lib/aws-secretsmanager"));
const constructs_1 = require("constructs");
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
class AppTheorySecretRotation extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheorySecretRotation", version: "7.13.0" };
    /**
     * Whether this construct created a rotation schedule. Always the effective
     * value of `props.enabled`, which defaults to `false`.
     */
    enabled;
    /**
     * The rotation schedule, or `undefined` when `enabled` is `false`.
     */
    schedule;
    constructor(scope, id, props) {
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
exports.AppTheorySecretRotation = AppTheorySecretRotation;
/**
 * Resolves the CloudFormation `RotationRules` from the mutually exclusive
 * rotation interval props, refusing every shape AWS would refuse or ignore.
 */
function resolveRotationRules(props) {
    const days = props.automaticallyAfterDays;
    const expression = props.scheduleExpression;
    const window = props.rotationWindowDuration;
    if (days === undefined && expression === undefined) {
        throw new Error(`${CONSTRUCT_NAME}: exactly one of automaticallyAfterDays or scheduleExpression is required; ` +
            "neither was provided, so the rotation would have no schedule");
    }
    if (days !== undefined && expression !== undefined) {
        throw new Error(`${CONSTRUCT_NAME}: automaticallyAfterDays and scheduleExpression are mutually exclusive ` +
            `(received automaticallyAfterDays=${days} and scheduleExpression=${JSON.stringify(expression)}); ` +
            "Secrets Manager accepts one rotation interval per secret");
    }
    if (days !== undefined) {
        if (!Number.isInteger(days) || days < MIN_AUTOMATIC_AFTER_DAYS || days > MAX_AUTOMATIC_AFTER_DAYS) {
            throw new Error(`${CONSTRUCT_NAME}: automaticallyAfterDays must be an integer from ${MIN_AUTOMATIC_AFTER_DAYS} to ` +
                `${MAX_AUTOMATIC_AFTER_DAYS} days (AWS accepts no interval longer than ` +
                `${MAX_AUTOMATIC_AFTER_DAYS} days); received ${String(days)}`);
        }
        if (window !== undefined) {
            throw new Error(`${CONSTRUCT_NAME}: rotationWindowDuration is only valid with scheduleExpression; ` +
                `received rotationWindowDuration=${JSON.stringify(window)} with automaticallyAfterDays=${days}`);
        }
        return { automaticallyAfterDays: days };
    }
    const scheduleExpression = expression;
    if (typeof scheduleExpression !== "string" || !SCHEDULE_EXPRESSION_PATTERN.test(scheduleExpression)) {
        throw new Error(`${CONSTRUCT_NAME}: scheduleExpression must be a Secrets Manager rate(...) or cron(...) expression ` +
            `(UTC), for example "rate(7 days)" or "cron(0 2 ? * MON *)"; received ${JSON.stringify(expression)}`);
    }
    if (window === undefined) {
        return { scheduleExpression };
    }
    const hours = ROTATION_WINDOW_PATTERN.exec(window);
    const windowHours = hours === null ? Number.NaN : Number.parseInt(hours[1], 10);
    if (!Number.isInteger(windowHours) || windowHours < 1 || windowHours > MAX_ROTATION_WINDOW_HOURS) {
        throw new Error(`${CONSTRUCT_NAME}: rotationWindowDuration must be 1 to ${MAX_ROTATION_WINDOW_HOURS} hours written ` +
            `as "<hours>h", for example "3h" (a rotation window cannot extend into the next UTC day); ` +
            `received ${JSON.stringify(window)}`);
    }
    return { scheduleExpression, duration: window };
}
/**
 * Grants the rotation Lambda exactly what rotating this one secret needs, and
 * attaches the resource policy Secrets Manager invokes it through.
 *
 * The invoke permission is created first, because a function that cannot carry
 * one is the shape refusal that names `sameEnvironment`. The key grant and the
 * two role statements are verified to have landed, not assumed: every one of
 * them is a silent no-op in `aws-cdk-lib` when the shape cannot take it, and a
 * stack that deployed without them would fail at its first scheduled rotation.
 *
 * Returns the Lambda permission construct so the schedule can depend on it.
 */
function grantRotationAccess(scope, props) {
    const secret = props.secret;
    const rotationFunction = props.rotationFunction;
    const region = aws_cdk_lib_1.Stack.of(scope).region;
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
        sourceAccount: aws_cdk_lib_1.Stack.of(scope).account,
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
        throw new Error(`${CONSTRUCT_NAME}: ${rotationFunction.node.path} cannot carry a Lambda resource policy ` +
            "(it is an imported function that does not declare sameEnvironment: true, so it drops the " +
            "permission instead of creating it), so Secrets Manager cannot be allowed to invoke it; " +
            "pass a rotation function created in this app, or one imported with sameEnvironment: true");
    }
    // A customer-managed key is used twice during a rotation: Secrets Manager
    // decrypts the stored value so the Lambda can read it, and encrypts the value
    // the Lambda staged. AWS grants both through the service principal, not to the
    // Lambda directly, so the key policy allows only calls made on Secrets
    // Manager's behalf — the same grant `aws-cdk-lib`'s `RotationSchedule` makes
    // (`aws-secretsmanager/lib/rotation-schedule.js`).
    const encryptionKey = secret.encryptionKey;
    if (encryptionKey !== undefined) {
        const keyStatementsBefore = keyPolicyStatementCount(encryptionKey);
        encryptionKey.grantEncryptDecrypt(new kms.ViaServicePrincipal(`secretsmanager.${region}.amazonaws.com`, rotationFunction.grantPrincipal));
        // `kms.Key.grantEncryptDecrypt` is the second silent no-op in this wiring:
        // `KeyBase.addToResourcePolicy` answers `{ statementAdded: false }` and
        // returns when the key holds no key policy at all, and `Grant` throws that
        // answer away. An imported key carries none, so the grant would grant
        // nothing and the secret's customer-managed key would name no Secrets
        // Manager. Counting the key policy before and after is how the construct
        // tells a grant that landed from one that was dropped.
        if (keyPolicyStatementCount(encryptionKey) <= keyStatementsBefore) {
            throw new Error(`${CONSTRUCT_NAME}: ${encryptionKey.node.path} dropped the key grant: it carries no key policy, ` +
                "so aws-cdk-lib's addToResourcePolicy returns without adding a statement and Secrets Manager " +
                "would have no permission to encrypt or decrypt the secret's customer-managed key; pass a " +
                "secret whose encryptionKey is a kms.Key created in this app (an imported key carries no key " +
                "policy for this stack to write)");
        }
    }
    grantRotationStatement(rotationFunction, new iam.PolicyStatement({
        actions: [...ROTATION_ACTIONS],
        resources: [secretScopedArn(secret)],
    }));
    grantRotationStatement(rotationFunction, new iam.PolicyStatement({
        actions: [RANDOM_PASSWORD_ACTION],
        resources: ["*"],
    }));
    return permission;
}
/**
 * Adds one rotation statement to the rotation function's role and refuses when
 * the statement did not land.
 *
 * `aws-cdk-lib`'s `FunctionBase.addToRolePolicy` begins with
 * `if (!this.role) return;` (`aws-lambda/lib/function-base.js`), so an imported
 * function declared without a role takes both rotation statements and drops
 * them in silence — the template carries the invoke permission and the schedule
 * and not one Secrets Manager statement, and every rotation is denied at the
 * first scheduled window. The count around the call is what turns that silent
 * no-op into a refusal that names the shape and the remedy.
 */
function grantRotationStatement(rotationFunction, statement) {
    const grantedBefore = grantedRotationStatements(rotationFunction);
    rotationFunction.addToRolePolicy(statement);
    if (grantedRotationStatements(rotationFunction) <= grantedBefore) {
        throw new Error(`${CONSTRUCT_NAME}: ${rotationFunction.node.path} dropped the rotation grants: the function has ` +
            "no role for this stack to add a policy statement to, so aws-cdk-lib's addToRolePolicy returns " +
            "without adding anything and Secrets Manager's rotation would be denied the secret actions at " +
            "the first scheduled window; pass a rotation function created in this app, or an imported " +
            "function declared with sameEnvironment: true and a role (for example iam.Role.fromRoleArn)");
    }
}
/**
 * How many policy statements the rotation function's role carries right now.
 *
 * Counted across the `AWS::IAM::Policy` constructs `aws-cdk-lib` attaches to the
 * function and to its role, because that is where `addToRolePolicy` puts a
 * statement: on the role's default policy for a role this app owns, on a policy
 * naming the role for an imported one, and on a policy of the function itself
 * when the `@aws-cdk/aws-lambda:createNewPoliciesWithAddToRolePolicy` feature
 * flag is on. A function with no role at all carries none, which is the no-op
 * the count has to see.
 */
function grantedRotationStatements(rotationFunction) {
    const counted = new Set();
    let total = 0;
    const scopes = [rotationFunction];
    const role = rotationFunction.role;
    if (role !== undefined) {
        scopes.push(role);
    }
    for (const scope of scopes) {
        for (const child of scope.node.findAll()) {
            if (child instanceof iam.Policy && !counted.has(child)) {
                counted.add(child);
                total += child.document.statementCount;
            }
        }
    }
    return total;
}
/**
 * The number of statements the customer-managed key's own policy carries.
 *
 * `aws-cdk-lib`'s `KeyBase.addToResourcePolicy` returns
 * `{ statementAdded: false }` and adds nothing when the key holds no policy —
 * which is exactly an imported key: `Key.fromKeyArn`, `Key.fromLookup` and
 * `Alias.fromAliasName` all carry none. `grantEncryptDecrypt` discards that
 * answer, so the construct reads the key policy back and compares
 * `PolicyDocument.statementCount` around the grant. `policy` is protected on
 * `KeyBase`; whether it is set is the only signal of whether a statement can be
 * added at all.
 */
function keyPolicyStatementCount(encryptionKey) {
    const policy = encryptionKey.policy;
    return policy?.statementCount ?? 0;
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
function secretScopedArn(secret) {
    const fullArn = secret.secretFullArn;
    if (fullArn !== undefined) {
        return fullArn;
    }
    return `${secret.secretArn}-??????`;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic2VjcmV0LXJvdGF0aW9uLmpzIiwic291cmNlcyI6WyJzZWNyZXQtcm90YXRpb24udHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUFvQztBQUNwQyxNQUFZLEdBQUcsZ0RBQTRCO0FBQzNDLE1BQVksR0FBRyxnREFBNEI7QUFFM0MsTUFBWSxjQUFjLDJEQUF1QztBQUNqRSwyQ0FBbUQ7QUFFbkQ7OztHQUdHO0FBQ0gsTUFBTSxjQUFjLEdBQUcseUJBQXlCLENBQUM7QUFFakQ7Ozs7Ozs7OztHQVNHO0FBQ0gsTUFBTSxnQkFBZ0IsR0FBRztJQUN2QiwrQkFBK0I7SUFDL0IsK0JBQStCO0lBQy9CLCtCQUErQjtJQUMvQix5Q0FBeUM7Q0FDMUMsQ0FBQztBQUVGOzs7Ozs7R0FNRztBQUNILE1BQU0sc0JBQXNCLEdBQUcsa0NBQWtDLENBQUM7QUFFbEU7O0dBRUc7QUFDSCxNQUFNLHlCQUF5QixHQUFHLDhCQUE4QixDQUFDO0FBRWpFOzs7Ozs7OztHQVFHO0FBQ0gsTUFBTSx3QkFBd0IsR0FBRyxDQUFDLENBQUM7QUFDbkMsTUFBTSx3QkFBd0IsR0FBRyxJQUFJLENBQUM7QUFFdEM7Ozs7R0FJRztBQUNILE1BQU0sMkJBQTJCLEdBQUcsMEJBQTBCLENBQUM7QUFFL0Q7Ozs7R0FJRztBQUNILE1BQU0sdUJBQXVCLEdBQUcsY0FBYyxDQUFDO0FBQy9DLE1BQU0seUJBQXlCLEdBQUcsRUFBRSxDQUFDO0FBdUhyQzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztHQThDRztBQUNILDZCQUFxQyxTQUFRLHNCQUFTOztJQUNwRDs7O09BR0c7SUFDYSxPQUFPLENBQVU7SUFFakM7O09BRUc7SUFDYSxRQUFRLENBQXNDO0lBRTlELFlBQVksS0FBZ0IsRUFBRSxFQUFVLEVBQUUsS0FBbUM7UUFDM0UsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztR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TSxDQUFDO0lBQ3BGLE9BQU8sTUFBTSxFQUFFLGNBQWMsSUFBSSxDQUFDLENBQUM7QUFDckMsQ0FBQztBQUVEOzs7Ozs7Ozs7O0dBVUc7QUFDSCxTQUFTLGVBQWUsQ0FBQyxNQUE4QjtJQUNyRCxNQUFNLE9BQU8sR0FBRyxNQUFNLENBQUMsYUFBYSxDQUFDO0lBQ3JDLElBQUksT0FBTyxLQUFLLFNBQVMsRUFBRSxDQUFDO1FBQzFCLE9BQU8sT0FBTyxDQUFDO0lBQ2pCLENBQUM7SUFDRCxPQUFPLEdBQUcsTUFBTSxDQUFDLFNBQVMsU0FBUyxDQUFDO0FBQ3RDLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBTdGFjayB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgaWFtIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtaWFtXCI7XG5pbXBvcnQgKiBhcyBrbXMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1rbXNcIjtcbmltcG9ydCAqIGFzIGxhbWJkYSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxhbWJkYVwiO1xuaW1wb3J0ICogYXMgc2VjcmV0c21hbmFnZXIgZnJvbSBcImF3cy1jZGstbGliL2F3cy1zZWNyZXRzbWFuYWdlclwiO1xuaW1wb3J0IHsgQ29uc3RydWN0LCBJQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuLyoqXG4gKiBUaGUgY29uc3RydWN0IG5hbWUgZXZlcnkgcmVmdXNhbCBhbmQgZXZlcnkgZ3JhbnQgbmFtZXMsIHNvIGEgc3ludGhlc2lzIGVycm9yXG4gKiByZWFkcyBhcyB0aGlzIGNvbnN0cnVjdCByZWZ1c2luZyBpdHMgb3duIHNoYXBlLlxuICovXG5jb25zdCBDT05TVFJVQ1RfTkFNRSA9IFwiQXBwVGhlb3J5U2VjcmV0Um90YXRpb25cIjtcblxuLyoqXG4gKiBUaGUgcm90YXRpb24gYWN0aW9ucyBhIFNlY3JldHMgTWFuYWdlciByb3RhdGlvbiBMYW1iZGEgbmVlZHMgdG8gcnVuIHRoZVxuICogZm91ci1zdGVwIHJvdGF0aW9uIHByb3RvY29sIChgY3JlYXRlU2VjcmV0YCwgYHNldFNlY3JldGAsIGB0ZXN0U2VjcmV0YCxcbiAqIGBmaW5pc2hTZWNyZXRgKSBhZ2FpbnN0IG9uZSBzZWNyZXQ6IHJlYWQgdGhlIGN1cnJlbnQgdmVyc2lvbiwgc3RhZ2UgYVxuICogcGVuZGluZyB2ZXJzaW9uLCBhbmQgbW92ZSB0aGUgYEFXU0NVUlJFTlRgIGxhYmVsIHdoZW4gdGhlIHJvdGF0aW9uIGZpbmlzaGVzLlxuICpcbiAqIE1pcnJvcnMgdGhlIGxlYXN0LXByaXZpbGVnZSBzdGF0ZW1lbnQgYGF3cy1jZGstbGliYCdzIG93blxuICogYFNlY3JldFJvdGF0aW9uYC9gUm90YXRpb25TY2hlZHVsZWAgYWRkc1xuICogKGBhd3Mtc2VjcmV0c21hbmFnZXIvbGliL3JvdGF0aW9uLXNjaGVkdWxlLmpzYCwgcGlubmVkIGBhd3MtY2RrLWxpYkAyLjI3OS4wYCkuXG4gKi9cbmNvbnN0IFJPVEFUSU9OX0FDVElPTlMgPSBbXG4gIFwic2VjcmV0c21hbmFnZXI6RGVzY3JpYmVTZWNyZXRcIixcbiAgXCJzZWNyZXRzbWFuYWdlcjpHZXRTZWNyZXRWYWx1ZVwiLFxuICBcInNlY3JldHNtYW5hZ2VyOlB1dFNlY3JldFZhbHVlXCIsXG4gIFwic2VjcmV0c21hbmFnZXI6VXBkYXRlU2VjcmV0VmVyc2lvblN0YWdlXCIsXG5dO1xuXG4vKipcbiAqIGBzZWNyZXRzbWFuYWdlcjpHZXRSYW5kb21QYXNzd29yZGAgaXMgdGhlIG9uZSBhY3Rpb24gYSByb3RhdGlvbiBMYW1iZGEgbmVlZHNcbiAqIHRoYXQgaGFzIG5vIHJlc291cmNlLWxldmVsIHBlcm1pc3Npb24gaW4gSUFNOiB0aGUgQVBJIGdlbmVyYXRlcyBhIHBhc3N3b3JkXG4gKiBhbmQgdG91Y2hlcyBubyBzZWNyZXQsIHNvIElBTSByZXF1aXJlcyBgUmVzb3VyY2U6IFwiKlwiYC4gSXQgaXMgZ3JhbnRlZCBhbG9uZSxcbiAqIG9uIGl0cyBvd24gc3RhdGVtZW50LCBhbmQgaXQgaXMgdGhlIG9ubHkgYHNlY3JldHNtYW5hZ2VyOipgIGFjdGlvbiB0aGlzXG4gKiBjb25zdHJ1Y3QgYWxsb3dzIG9uIGAqYC5cbiAqL1xuY29uc3QgUkFORE9NX1BBU1NXT1JEX0FDVElPTiA9IFwic2VjcmV0c21hbmFnZXI6R2V0UmFuZG9tUGFzc3dvcmRcIjtcblxuLyoqXG4gKiBTZWNyZXRzIE1hbmFnZXIgc2VydmljZSBwcmluY2lwYWwgdGhhdCBpbnZva2VzIHRoZSByb3RhdGlvbiBmdW5jdGlvbi5cbiAqL1xuY29uc3QgU0VDUkVUU19NQU5BR0VSX1BSSU5DSVBBTCA9IFwic2VjcmV0c21hbmFnZXIuYW1hem9uYXdzLmNvbVwiO1xuXG4vKipcbiAqIFRoZSByb3RhdGlvbiBpbnRlcnZhbCBib3VuZHMgQVdTIGFjY2VwdHMgZm9yIGBBdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzYC5cbiAqXG4gKiBgYXdzLWNkay1saWJgJ3MgYFJvdGF0aW9uU2NoZWR1bGVgIHJlZnVzZXMgYW4gaW50ZXJ2YWwgb3ZlciAxMDAwIGRheXNcbiAqIChgRHVyYXRpb24uZGF5cygxMDAwKWAsIGBhd3Mtc2VjcmV0c21hbmFnZXIvbGliL3JvdGF0aW9uLXNjaGVkdWxlLmpzYCksIGFuZFxuICogdGhlIFNlY3JldHMgTWFuYWdlciBgUm90YXRpb25SdWxlc1R5cGVgIEFQSSBkb2N1bWVudHMgdGhlIHNhbWUgcmFuZ2U6IG1pbmltdW1cbiAqIDEsIG1heGltdW0gMTAwMCBkYXlzLiBBIHNtYWxsZXIgaW50ZXJ2YWwgY2FuIGFsd2F5cyBiZSBleHByZXNzZWQ7IGEgbGFyZ2VyIG9uZVxuICogY2Fubm90IGJlIGRlcGxveWVkLCBzbyBpdCBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpcyBoZXJlIGluc3RlYWQgb2YgYXQgZGVwbG95LlxuICovXG5jb25zdCBNSU5fQVVUT01BVElDX0FGVEVSX0RBWVMgPSAxO1xuY29uc3QgTUFYX0FVVE9NQVRJQ19BRlRFUl9EQVlTID0gMTAwMDtcblxuLyoqXG4gKiBTZWNyZXRzIE1hbmFnZXIgc2NoZWR1bGUgZXhwcmVzc2lvbnMgYXJlIGByYXRlKC4uLilgIG9yIGBjcm9uKC4uLilgIGluIFVUQ1xuICogKGBSb3RhdGlvblJ1bGVzVHlwZS5TY2hlZHVsZUV4cHJlc3Npb25gKS4gQW55dGhpbmcgZWxzZSBpcyByZWZ1c2VkIGF0XG4gKiBzeW50aGVzaXMgcmF0aGVyIHRoYW4gYnkgdGhlIHNlcnZpY2UgZHVyaW5nIGEgc3RhY2sgdXBkYXRlLlxuICovXG5jb25zdCBTQ0hFRFVMRV9FWFBSRVNTSU9OX1BBVFRFUk4gPSAvXihyYXRlfGNyb24pXFwoXFxzKlxcUy4qXFwpJC87XG5cbi8qKlxuICogQSByb3RhdGlvbiB3aW5kb3cgaXMgd3JpdHRlbiBpbiBob3VycyDigJQgYDNoYCBmb3IgYSB0aHJlZSBob3VyIHdpbmRvdyDigJQgYW5kXG4gKiBjYW5ub3QgZXh0ZW5kIGludG8gdGhlIG5leHQgVVRDIGRheSAoYFJvdGF0aW9uUnVsZXNUeXBlLkR1cmF0aW9uYCksIHNvIHRoZVxuICogb25seSByYW5nZSB3b3J0aCBhY2NlcHRpbmcgaXMgb25lIGhvdXIgdXAgdG8gdHdlbnR5LWZvdXIuXG4gKi9cbmNvbnN0IFJPVEFUSU9OX1dJTkRPV19QQVRURVJOID0gL14oXFxkezEsMn0paCQvO1xuY29uc3QgTUFYX1JPVEFUSU9OX1dJTkRPV19IT1VSUyA9IDI0O1xuXG4vKipcbiAqIFByb3BlcnRpZXMgZm9yIGBBcHBUaGVvcnlTZWNyZXRSb3RhdGlvbmAuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5U2VjcmV0Um90YXRpb25Qcm9wcyB7XG4gIC8qKlxuICAgKiBUaGUgc2VjcmV0IHRvIHJvdGF0ZS5cbiAgICpcbiAgICogVGhlIHNlY3JldCBpcyBncmFudGVkIHRvIHRoZSByb3RhdGlvbiBMYW1iZGEgYW5kIG5hbWVkIGluIHRoZSByb3RhdGlvblxuICAgKiBzY2hlZHVsZTsgaXQgaXMgbm90IG11dGF0ZWQuIFRoaXMgY29uc3RydWN0IGRlbGliZXJhdGVseSBkb2VzIG5vdCB0b3VjaCB0aGVcbiAgICogc2VjcmV0J3MgcmVzb3VyY2UgcG9saWN5ICh1bmxpa2UgYGF3cy1jZGstbGliYCdzIGBSb3RhdGlvblNjaGVkdWxlYCwgd2hpY2hcbiAgICogY2FsbHMgYGRlbnlBY2NvdW50Um9vdERlbGV0ZSgpYCBvbiBpdCk6IHRoZSBwb2xpY3kgb24gdGhlIHNlY3JldCBpcyB0aGVcbiAgICogY29uc3VtZXIncyBzZWN1cml0eSBwb3N0dXJlLCBub3Qgcm90YXRpb24gd2lyaW5nLlxuICAgKlxuICAgKiBBIGN1c3RvbWVyLW1hbmFnZWQga2V5IChgZW5jcnlwdGlvbktleWApIGlzIGdyYW50ZWQgaW4gdGhlIGtleSdzIG93biBrZXlcbiAgICogcG9saWN5LCB0aHJvdWdoIHRoZSBTZWNyZXRzIE1hbmFnZXIgc2VydmljZSBwcmluY2lwYWwsIHNvIHRoZSBrZXkgbXVzdCBiZVxuICAgKiBvbmUgdGhpcyBzdGFjayBjYW4gd3JpdGUgYSBrZXkgcG9saWN5IGZvciDigJQgYSBga21zLktleWAgY3JlYXRlZCBpbiB0aGlzXG4gICAqIGFwcC4gQW4gaW1wb3J0ZWQga2V5IChgS2V5LmZyb21LZXlBcm5gLCBgS2V5LmZyb21Mb29rdXBgLFxuICAgKiBgQWxpYXMuZnJvbUFsaWFzTmFtZWApIGNhcnJpZXMgbm8ga2V5IHBvbGljeSwgc28gYGF3cy1jZGstbGliYCBhZGRzIG5vdGhpbmdcbiAgICogYW5kIHRoZSByb3RhdGlvbiB3b3VsZCBiZSBkZW5pZWQgdGhlIGRlY3J5cHQgYW5kIGVuY3J5cHQgb24gdGhlIHNlY3JldCdzXG4gICAqIHZhbHVlOyB0aGUgY29uc3RydWN0IHJlZnVzZXMgdGhhdCBzaGFwZSBhdCBzeW50aGVzaXMgaW5zdGVhZC5cbiAgICovXG4gIHJlYWRvbmx5IHNlY3JldDogc2VjcmV0c21hbmFnZXIuSVNlY3JldDtcblxuICAvKipcbiAgICogVGhlIGNvbnN1bWVyJ3Mgcm90YXRpb24gTGFtYmRhLCBpbXBsZW1lbnRpbmcgdGhlIFNlY3JldHMgTWFuYWdlciBmb3VyLXN0ZXBcbiAgICogcm90YXRpb24gcHJvdG9jb2wgKGBjcmVhdGVTZWNyZXRgIC8gYHNldFNlY3JldGAgLyBgdGVzdFNlY3JldGAgL1xuICAgKiBgZmluaXNoU2VjcmV0YCkgZm9yIHRoaXMgc2VjcmV0J3Mgb3duIGVudmVsb3BlIGZvcm1hdC5cbiAgICpcbiAgICogVGhlIGZ1bmN0aW9uJ3Mgcm9sZSByZWNlaXZlcyBleGFjdGx5IHRoZSBzZWNyZXQtc2NvcGVkIHJvdGF0aW9uIGFjdGlvbnMsIHRoZVxuICAgKiBzZWNyZXQncyBjdXN0b21lci1tYW5hZ2VkIGtleSAod2hlbiBpdCBoYXMgb25lKSwgYW5kXG4gICAqIGBzZWNyZXRzbWFuYWdlcjpHZXRSYW5kb21QYXNzd29yZGAsIGFuZCB0aGUgY29uc3RydWN0IGF0dGFjaGVzIHRoZSBMYW1iZGFcbiAgICogcmVzb3VyY2UgcG9saWN5IHRoYXQgbGV0cyBgc2VjcmV0c21hbmFnZXIuYW1hem9uYXdzLmNvbWAgaW52b2tlIGl0LiBFeGFjdGx5XG4gICAqIHR3byBzaGFwZXMgY2FycnkgYm90aDpcbiAgICpcbiAgICogLSBBIGZ1bmN0aW9uIGNyZWF0ZWQgaW4gdGhpcyBhcHAg4oCUIHRoaXMgc3RhY2ssIG9yIGFub3RoZXIgc3RhY2sgb2YgdGhlIHNhbWVcbiAgICogICBhcHAuIFRoaXMgaXMgdGhlIHNoYXBlIHRoZSBjb25zdHJ1Y3QgaXMgYnVpbHQgZm9yLlxuICAgKiAtIEFuIGltcG9ydGVkIGZ1bmN0aW9uIGRlY2xhcmVkIHdpdGggYHNhbWVFbnZpcm9ubWVudDogdHJ1ZWAgKiphbmQqKiBhIHJvbGVcbiAgICogICAoZm9yIGV4YW1wbGUgYGlhbS5Sb2xlLmZyb21Sb2xlQXJuKC4uLilgKTogdGhlIGdyYW50cyBsYW5kIG9uIHRoYXQgcm9sZSxcbiAgICogICBhbmQgdGhlIGludm9rZSBwZXJtaXNzaW9uIGxhbmRzIG9uIHRoZSBmdW5jdGlvbi5cbiAgICpcbiAgICogRXZlcnkgb3RoZXIgaW1wb3J0ZWQgc2hhcGUgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMsIGJ5IG5hbWUsIHJhdGhlciB0aGFuXG4gICAqIHN5bnRoZXNpemVkIHdpdGhvdXQgb25lIG9mIHRoZSB0d28uIGBhd3MtY2RrLWxpYmAgZHJvcHMgdGhlIGludm9rZVxuICAgKiBwZXJtaXNzaW9uIGZvciBhbiBpbXBvcnRlZCBmdW5jdGlvbiB0aGF0IGRvZXMgbm90IGRlY2xhcmVcbiAgICogYHNhbWVFbnZpcm9ubWVudDogdHJ1ZWAsIGFuZCBpdCBkcm9wcyB0aGUgcm9sZSBncmFudHMgZm9yIGFueSBmdW5jdGlvbiB3aXRoXG4gICAqIG5vIHJvbGUgKGBGdW5jdGlvbkJhc2UuYWRkVG9Sb2xlUG9saWN5YCByZXR1cm5zIHdpdGhvdXQgYWRkaW5nIGEgc3RhdGVtZW50KS5cbiAgICogRWl0aGVyIHdheSB0aGUgc3RhY2sgd291bGQgZGVwbG95IGFuZCB0aGVuIGJlIGRlbmllZCBhdCB0aGUgZmlyc3Qgc2NoZWR1bGVkXG4gICAqIHJvdGF0aW9uLCBzbyB0aGUgY29uc3RydWN0IGNoZWNrcyB0aGF0IHRoZSBwZXJtaXNzaW9uIGFuZCB0aGUgZ3JhbnRzIGxhbmRlZFxuICAgKiBhbmQgcmVmdXNlcyB0aGUgc2hhcGUgdGhhdCBsZWF2ZXMgb25lIG9mIHRoZW0gb3V0LlxuICAgKi9cbiAgcmVhZG9ubHkgcm90YXRpb25GdW5jdGlvbjogbGFtYmRhLklGdW5jdGlvbjtcblxuICAvKipcbiAgICogV2hldGhlciB0aGlzIGNvbnN0cnVjdCBjcmVhdGVzIHRoZSBgQVdTOjpTZWNyZXRzTWFuYWdlcjo6Um90YXRpb25TY2hlZHVsZWBcbiAgICogdGhhdCB0dXJucyByb3RhdGlvbiBvbi5cbiAgICpcbiAgICogKipUaGlzIGlzIGEgc2FmZXR5IGdhdGUgYW5kIGl0IGRlZmF1bHRzIHRvIGBmYWxzZWAuKiogU2VjcmV0cyBNYW5hZ2VyIHN0YXJ0c1xuICAgKiByb3RhdGluZyB0aGUgbW9tZW50IGEgcm90YXRpb24gc2NoZWR1bGUgZXhpc3RzLCBhbmQgYFJvdGF0ZUltbWVkaWF0ZWx5T25VcGRhdGVgXG4gICAqIGRlZmF1bHRzIHRvIGB0cnVlYCwgc28gY3JlYXRpbmcgdGhlIHNjaGVkdWxlIGNhbiByb3RhdGUgdGhlIHNlY3JldCB3aXRoaW5cbiAgICogbWludXRlcyBvZiB0aGUgc3RhY2sgdXBkYXRlLiBEZXBsb3kgdGhlIHJvdGF0aW9uIExhbWJkYSwgYW5kIGV2ZXJ5IHJlYWRlclxuICAgKiB0aGF0IG11c3Qgc3RpbGwgYWNjZXB0IHRoZSBvdXRnb2luZyBhbmQgaW5jb21pbmcgdmFsdWUgYXQgdGhlIHNhbWUgdGltZVxuICAgKiAoYW4gb3ZlcmxhcC1jYXBhYmxlIHJlYWRlciksIHRvIHRoZSBsYWIgZmlyc3QsIHByb3ZlIHRoZSByb3RhdGlvbiB0aGVyZSwgYW5kXG4gICAqIG9ubHkgdGhlbiBzZXQgYGVuYWJsZWQ6IHRydWVgLlxuICAgKlxuICAgKiBUaGUgSUFNIGdyYW50cyBhbmQgdGhlIExhbWJkYSBpbnZva2UgcGVybWlzc2lvbiBhcmUgY3JlYXRlZCBlaXRoZXIgd2F5LCBzb1xuICAgKiB0dXJuaW5nIHJvdGF0aW9uIG9uIGlzIGV4YWN0bHkgb25lIGFkZGl0aXZlIGNoYW5nZTogdGhlIHNjaGVkdWxlIGl0c2VsZi5cbiAgICpcbiAgICogQGRlZmF1bHQgZmFsc2VcbiAgICovXG4gIHJlYWRvbmx5IGVuYWJsZWQ/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBUaGUgbnVtYmVyIG9mIGRheXMgYmV0d2VlbiBhdXRvbWF0aWMgcm90YXRpb25zLlxuICAgKlxuICAgKiBFeGFjdGx5IG9uZSBvZiBgYXV0b21hdGljYWxseUFmdGVyRGF5c2AgYW5kIGBzY2hlZHVsZUV4cHJlc3Npb25gIGlzIHJlcXVpcmVkLlxuICAgKiBNdXN0IGJlIGFuIGludGVnZXIgZnJvbSAxIHRvIDEwMDA6IEFXUyBhY2NlcHRzIGF0IG1vc3QgMTAwMCBkYXlzLCBzbyBhIGxvbmdlclxuICAgKiBpbnRlcnZhbCBjYW5ub3QgYmUgZGVwbG95ZWQgYW5kIGlzIHJlZnVzZWQgYXQgc3ludGhlc2lzLlxuICAgKi9cbiAgcmVhZG9ubHkgYXV0b21hdGljYWxseUFmdGVyRGF5cz86IG51bWJlcjtcblxuICAvKipcbiAgICogQSBTZWNyZXRzIE1hbmFnZXIgYHJhdGUoLi4uKWAgb3IgYGNyb24oLi4uKWAgZXhwcmVzc2lvbiAoVVRDKSB0aGF0IGRlZmluZXNcbiAgICogdGhlIHJvdGF0aW9uIHNjaGVkdWxlLCBmb3IgZXhhbXBsZSBgcmF0ZSg3IGRheXMpYCBvciBgY3JvbigwIDIgPyAqIE1PTiAqKWAuXG4gICAqXG4gICAqIEV4YWN0bHkgb25lIG9mIGBhdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzYCBhbmQgYHNjaGVkdWxlRXhwcmVzc2lvbmAgaXMgcmVxdWlyZWQuXG4gICAqIEEgYHJhdGUoKWAgaW50ZXJ2YWwgbWF5IGJlIGFzIHNob3J0IGFzIGZvdXIgaG91cnMuIFRoZSBleHByZXNzaW9uIGlzIHZhbGlkYXRlZFxuICAgKiBhcyBhIGByYXRlKC4uLilgL2Bjcm9uKC4uLilgIHNoYXBlIGF0IHN5bnRoZXNpczsgdGhlIHdpbmRvdyBpdCBuYW1lcyBpc1xuICAgKiBlbmZvcmNlZCBieSBTZWNyZXRzIE1hbmFnZXIuXG4gICAqL1xuICByZWFkb25seSBzY2hlZHVsZUV4cHJlc3Npb24/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBsZW5ndGggb2YgdGhlIHJvdGF0aW9uIHdpbmRvdywgd3JpdHRlbiBpbiBob3VycywgZm9yIGV4YW1wbGUgYDNoYC5cbiAgICpcbiAgICogT25seSB2YWxpZCB3aXRoIGBzY2hlZHVsZUV4cHJlc3Npb25gOiBDbG91ZEZvcm1hdGlvbidzIGBEdXJhdGlvbmAgZGVzY3JpYmVzXG4gICAqIHRoZSB3aW5kb3cgYSBgU2NoZWR1bGVFeHByZXNzaW9uYCBvcGVucywgYW5kIGEgd2luZG93IG9uIGFuXG4gICAqIGBhdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzYCBzY2hlZHVsZSBpcyBub3QgYSBzaGFwZSBBV1MgaG9ub3VycyDigJQgcmVmdXNpbmcgaXRcbiAgICogaGVyZSBpcyBiZXR0ZXIgdGhhbiBzeW50aGVzaXppbmcgYSBwcm9wZXJ0eSB0aGUgc2VydmljZSBpZ25vcmVzLiBUaGUgd2luZG93XG4gICAqIG11c3Qgbm90IGV4dGVuZCBpbnRvIHRoZSBuZXh0IFVUQyBkYXksIHNvIHRoZSBhY2NlcHRlZCByYW5nZSBpcyBgMWhgIHRvIGAyNGhgLlxuICAgKi9cbiAgcmVhZG9ubHkgcm90YXRpb25XaW5kb3dEdXJhdGlvbj86IHN0cmluZztcblxuICAvKipcbiAgICogV2hldGhlciBTZWNyZXRzIE1hbmFnZXIgcm90YXRlcyB0aGUgc2VjcmV0IGltbWVkaWF0ZWx5IHdoZW4gdGhlIHJvdGF0aW9uXG4gICAqIHNjaGVkdWxlIGlzIGNyZWF0ZWQgb3IgdXBkYXRlZCwgb3Igd2FpdHMgZm9yIHRoZSBuZXh0IHNjaGVkdWxlZCB3aW5kb3cuXG4gICAqXG4gICAqIExlZnQgdW5zZXQsIHdoaWNoIGlzIENsb3VkRm9ybWF0aW9uJ3MgZGVmYXVsdCBvZiBgdHJ1ZWA6IHRoZSBzdGFjayB0aGF0IHR1cm5zXG4gICAqIHJvdGF0aW9uIG9uIHJvdGF0ZXMgdGhlIHNlY3JldCBhdCB0aGF0IG1vbWVudC4gVGhhdCBkZWZhdWx0IGlzIHdoeSBgZW5hYmxlZGBcbiAgICogZGVmYXVsdHMgdG8gYGZhbHNlYCDigJQgc2V0IGBlbmFibGVkOiB0cnVlYCBvbmx5IG9uY2UgdGhlIHJvdGF0aW9uIExhbWJkYSBhbmRcbiAgICogdGhlIG92ZXJsYXAtY2FwYWJsZSByZWFkZXJzIGFyZSBkZXBsb3llZCBhbmQgcHJvdmVuLiBTZXQgdGhpcyB0byBgZmFsc2VgIHRvXG4gICAqIGhhdmUgU2VjcmV0cyBNYW5hZ2VyIHJ1biBvbmx5IHRoZSBgdGVzdFNlY3JldGAgc3RlcCB3aGVuIHRoZSBzY2hlZHVsZSBpc1xuICAgKiB1cGRhdGVkLlxuICAgKlxuICAgKiBAZGVmYXVsdCAtIENsb3VkRm9ybWF0aW9uJ3MgZGVmYXVsdCwgYHRydWVgXG4gICAqL1xuICByZWFkb25seSByb3RhdGVJbW1lZGlhdGVseU9uVXBkYXRlPzogYm9vbGVhbjtcbn1cblxuLyoqXG4gKiBSdW5zIG9uZSBBV1MgU2VjcmV0cyBNYW5hZ2VyIHJvdGF0aW9uIGZvciBhIHNlY3JldCwgd2l0aCB0aGUgbGVhc3QtcHJpdmlsZWdlXG4gKiB3aXJpbmcgaXQgbmVlZHMgYW5kIGEgc2NoZWR1bGUgdGhhdCBzdGF5cyBvZmYgdW50aWwgdGhlIGNvbnN1bWVyIGFza3MgZm9yIGl0LlxuICpcbiAqIEFwcFRoZW9yeSBvd25zIHRoZSBleGVjdXRpb24gYW5kIHNjaGVkdWxlIHdpcmluZzsgdGhlIGNvbnN1bWVyIG93bnMgdGhlXG4gKiBlbnZlbG9wZS4gVGhlIHJvdGF0aW9uIExhbWJkYSBpcyB0aGUgY29uc3VtZXIncyBvd24gZnVuY3Rpb24g4oCUIGl0IGlzIHRoZSBvbmx5XG4gKiBjb2RlIHRoYXQga25vd3Mgd2hldGhlciB0aGUgc2VjcmV0IGhvbGRzIGEgcGFzc3dvcmQsIGEgdG9rZW4sIG9yIGEga2V5IHBhaXIsXG4gKiBhbmQgd2hlcmUgdGhlIG91dGdvaW5nIGFuZCBpbmNvbWluZyB2YWx1ZSBhcmUgdXNlZC4gVGhpcyBjb25zdHJ1Y3RcbiAqIGRlbGliZXJhdGVseSBjYXJyaWVzIG5vIGVudmVsb3BlIGxvZ2ljIGFuZCBubyBzZWNyZXQtZm9ybWF0IGtub3dsZWRnZTogaXRcbiAqIHdpcmVzIHRoZSBMYW1iZGEncyByb2xlLCB0aGUgTGFtYmRhJ3MgcmVzb3VyY2UgcG9saWN5LCB0aGUgc2VjcmV0J3NcbiAqIGN1c3RvbWVyLW1hbmFnZWQga2V5LCBhbmQgdGhlIGBBV1M6OlNlY3JldHNNYW5hZ2VyOjpSb3RhdGlvblNjaGVkdWxlYC5cbiAqXG4gKiBXaGF0IHRoZSBjb25zdHJ1Y3QgY3JlYXRlczpcbiAqXG4gKiAtIFRoZSByb3RhdGlvbiBMYW1iZGEncyByb2xlIHBvbGljeTogZXhhY3RseSBgRGVzY3JpYmVTZWNyZXRgLFxuICogICBgR2V0U2VjcmV0VmFsdWVgLCBgUHV0U2VjcmV0VmFsdWVgIGFuZCBgVXBkYXRlU2VjcmV0VmVyc2lvblN0YWdlYCBvbiB0aGlzXG4gKiAgIHNlY3JldCdzIEFSTiwgcGx1cyBgR2V0UmFuZG9tUGFzc3dvcmRgIG9uIGAqYCAodGhlIG9uZSBTZWNyZXRzIE1hbmFnZXIgYWN0aW9uXG4gKiAgIElBTSBnaXZlcyBubyByZXNvdXJjZS1sZXZlbCBwZXJtaXNzaW9uIHRvKS5cbiAqIC0gVGhlIHNlY3JldCdzIGN1c3RvbWVyLW1hbmFnZWQgS01TIGtleSwgd2hlbiB0aGUgc2VjcmV0IGhhcyBvbmU6IGVuY3J5cHQgYW5kXG4gKiAgIGRlY3J5cHQgZ3JhbnRlZCB0byB0aGUgcm90YXRpb24gTGFtYmRhJ3Mgcm9sZSB0aHJvdWdoXG4gKiAgIGBzZWNyZXRzbWFuYWdlci48cmVnaW9uPi5hbWF6b25hd3MuY29tYCwgd2hpY2ggaXMgaG93IFNlY3JldHMgTWFuYWdlclxuICogICByZS1lbmNyeXB0cyB0aGUgdmFsdWUgYW5kIGhvdyB0aGUgcm90YXRpb24gTGFtYmRhIHJlYWRzIGl0LlxuICogLSBUaGUgTGFtYmRhIHJlc291cmNlIHBvbGljeTogYGxhbWJkYTpJbnZva2VGdW5jdGlvbmAgZm9yXG4gKiAgIGBzZWNyZXRzbWFuYWdlci5hbWF6b25hd3MuY29tYCwgY29uZGl0aW9uZWQgb24gdGhpcyBhY2NvdW50IGFuZCBvbiB0aGlzXG4gKiAgIHNlY3JldCdzIEFSTiDigJQgc3VmZml4LXdpbGRjYXJkZWQgd2hlbiB0aGUgc2VjcmV0IGlzIGtub3duIG9ubHkgYnkgbmFtZSDigJQgc29cbiAqICAgbm8gb3RoZXIgYWNjb3VudCdzIFNlY3JldHMgTWFuYWdlciBhbmQgbm8gb3RoZXIgc2VjcmV0IGNhbiBpbnZva2UgdGhlXG4gKiAgIGZ1bmN0aW9uLlxuICogLSBUaGUgcm90YXRpb24gc2NoZWR1bGUg4oCUIG9ubHkgd2hlbiBgZW5hYmxlZGAgaXMgYHRydWVgIOKAlCBkZXBlbmRpbmcgb24gdGhhdFxuICogICByZXNvdXJjZSBwb2xpY3kgc28gdGhlIHBlcm1pc3Npb24gZXhpc3RzIGJlZm9yZSBTZWNyZXRzIE1hbmFnZXIgY2FuIGNhbGwuXG4gKlxuICogV2hhdCB0aGUgY29uc3RydWN0IHJlZnVzZXMgYXQgc3ludGhlc2lzLCBieSBuYW1lLCBpcyBldmVyeSBzaGFwZSBpbiB3aGljaCBvbmVcbiAqIG9mIHRob3NlIHdvdWxkIGJlIGRyb3BwZWQgaW4gc2lsZW5jZTogYSByb3RhdGlvbiBmdW5jdGlvbiB0aGF0IGNhbm5vdCBjYXJyeVxuICogdGhlIGludm9rZSBwZXJtaXNzaW9uIChhbiBpbXBvcnRlZCBmdW5jdGlvbiB3aXRob3V0IGBzYW1lRW52aXJvbm1lbnQ6IHRydWVgKSxcbiAqIGEgcm90YXRpb24gZnVuY3Rpb24gd2l0aCBubyByb2xlIGZvciB0aGUgZ3JhbnRzIHRvIGxhbmQgb24gKGFuIGltcG9ydGVkXG4gKiBmdW5jdGlvbiBkZWNsYXJlZCB3aXRob3V0IGByb2xlYCksIGFuZCBhIHNlY3JldCB3aG9zZSBjdXN0b21lci1tYW5hZ2VkIGtleVxuICogY2FycmllcyBubyBrZXkgcG9saWN5IHRvIHdyaXRlIChhbiBpbXBvcnRlZCBrZXkpLiBFYWNoIG9uZSB3b3VsZCBvdGhlcndpc2VcbiAqIHN5bnRoZXNpemUgd2l0aG91dCBhIGdyYW50IGFuZCBiZSBkZW5pZWQgYXQgdGhlIGZpcnN0IHNjaGVkdWxlZCByb3RhdGlvbi5cbiAqXG4gKiBAZXhhbXBsZVxuICogY29uc3Qgcm90YXRpb24gPSBuZXcgQXBwVGhlb3J5U2VjcmV0Um90YXRpb24odGhpcywgXCJTZWNyZXRSb3RhdGlvblwiLCB7XG4gKiAgIHNlY3JldCxcbiAqICAgcm90YXRpb25GdW5jdGlvbjogcm90YXRpb25MYW1iZGEsXG4gKiAgIGF1dG9tYXRpY2FsbHlBZnRlckRheXM6IDMwLFxuICogfSk7XG4gKiAvLyAuLi4gZGVwbG95LCBwcm92ZSB0aGUgcm90YXRpb24gaW4gdGhlIGxhYiwgdGhlbiBmbGlwIHRoZSBnYXRlOlxuICogLy8gZW5hYmxlZDogdHJ1ZVxuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5U2VjcmV0Um90YXRpb24gZXh0ZW5kcyBDb25zdHJ1Y3Qge1xuICAvKipcbiAgICogV2hldGhlciB0aGlzIGNvbnN0cnVjdCBjcmVhdGVkIGEgcm90YXRpb24gc2NoZWR1bGUuIEFsd2F5cyB0aGUgZWZmZWN0aXZlXG4gICAqIHZhbHVlIG9mIGBwcm9wcy5lbmFibGVkYCwgd2hpY2ggZGVmYXVsdHMgdG8gYGZhbHNlYC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBlbmFibGVkOiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBUaGUgcm90YXRpb24gc2NoZWR1bGUsIG9yIGB1bmRlZmluZWRgIHdoZW4gYGVuYWJsZWRgIGlzIGBmYWxzZWAuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgc2NoZWR1bGU/OiBzZWNyZXRzbWFuYWdlci5DZm5Sb3RhdGlvblNjaGVkdWxlO1xuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlTZWNyZXRSb3RhdGlvblByb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIC8vIFRoZSBzY2hlZHVsZSdzIHJ1bGVzIGFyZSB2YWxpZGF0ZWQgd2hldGhlciBvciBub3Qgcm90YXRpb24gaXMgZW5hYmxlZDogYVxuICAgIC8vIGhhbGYtY29uZmlndXJlZCByb3RhdGlvbiBpcyByZWZ1c2VkIHdoaWxlIHRoZSBnYXRlIGlzIHN0aWxsIGNsb3NlZCwgbm90XG4gICAgLy8gb24gdGhlIHN0YWNrIHVwZGF0ZSB0aGF0IHR1cm5zIHJvdGF0aW9uIG9uLlxuICAgIGNvbnN0IHJvdGF0aW9uUnVsZXMgPSByZXNvbHZlUm90YXRpb25SdWxlcyhwcm9wcyk7XG4gICAgY29uc3QgaW52b2tlUGVybWlzc2lvbiA9IGdyYW50Um90YXRpb25BY2Nlc3ModGhpcywgcHJvcHMpO1xuXG4gICAgY29uc3QgZW5hYmxlZCA9IHByb3BzLmVuYWJsZWQgPT09IHRydWU7XG4gICAgdGhpcy5lbmFibGVkID0gZW5hYmxlZDtcbiAgICBpZiAoIWVuYWJsZWQpIHtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCBzY2hlZHVsZSA9IG5ldyBzZWNyZXRzbWFuYWdlci5DZm5Sb3RhdGlvblNjaGVkdWxlKHRoaXMsIFwiU2NoZWR1bGVcIiwge1xuICAgICAgc2VjcmV0SWQ6IHByb3BzLnNlY3JldC5zZWNyZXRBcm4sXG4gICAgICByb3RhdGlvbkxhbWJkYUFybjogcHJvcHMucm90YXRpb25GdW5jdGlvbi5mdW5jdGlvbkFybixcbiAgICAgIHJvdGF0aW9uUnVsZXMsXG4gICAgICByb3RhdGVJbW1lZGlhdGVseU9uVXBkYXRlOiBwcm9wcy5yb3RhdGVJbW1lZGlhdGVseU9uVXBkYXRlLFxuICAgIH0pO1xuICAgIC8vIFRoZSBMYW1iZGEgcmVzb3VyY2UgcG9saWN5IGlzIGEgc2VwYXJhdGUgQ2xvdWRGb3JtYXRpb24gcmVzb3VyY2U6IHdpdGhvdXRcbiAgICAvLyB0aGlzIGRlcGVuZGVuY3kgdGhlIHNjaGVkdWxlIGNhbiBiZSBjcmVhdGVkIGZpcnN0LCBhbmQgdGhlIHJvdGF0aW9uXG4gICAgLy8gU2VjcmV0cyBNYW5hZ2VyIHN0YXJ0cyBvbiBjcmVhdGlvbiBpcyByZWZ1c2VkIGJ5IHRoZSBmdW5jdGlvbi5cbiAgICBzY2hlZHVsZS5ub2RlLmFkZERlcGVuZGVuY3koaW52b2tlUGVybWlzc2lvbik7XG4gICAgdGhpcy5zY2hlZHVsZSA9IHNjaGVkdWxlO1xuICB9XG59XG5cbi8qKlxuICogUmVzb2x2ZXMgdGhlIENsb3VkRm9ybWF0aW9uIGBSb3RhdGlvblJ1bGVzYCBmcm9tIHRoZSBtdXR1YWxseSBleGNsdXNpdmVcbiAqIHJvdGF0aW9uIGludGVydmFsIHByb3BzLCByZWZ1c2luZyBldmVyeSBzaGFwZSBBV1Mgd291bGQgcmVmdXNlIG9yIGlnbm9yZS5cbiAqL1xuZnVuY3Rpb24gcmVzb2x2ZVJvdGF0aW9uUnVsZXMoXG4gIHByb3BzOiBBcHBUaGVvcnlTZWNyZXRSb3RhdGlvblByb3BzLFxuKTogc2VjcmV0c21hbmFnZXIuQ2ZuUm90YXRpb25TY2hlZHVsZS5Sb3RhdGlvblJ1bGVzUHJvcGVydHkge1xuICBjb25zdCBkYXlzID0gcHJvcHMuYXV0b21hdGljYWxseUFmdGVyRGF5cztcbiAgY29uc3QgZXhwcmVzc2lvbiA9IHByb3BzLnNjaGVkdWxlRXhwcmVzc2lvbjtcbiAgY29uc3Qgd2luZG93ID0gcHJvcHMucm90YXRpb25XaW5kb3dEdXJhdGlvbjtcblxuICBpZiAoZGF5cyA9PT0gdW5kZWZpbmVkICYmIGV4cHJlc3Npb24gPT09IHVuZGVmaW5lZCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGAke0NPTlNUUlVDVF9OQU1FfTogZXhhY3RseSBvbmUgb2YgYXV0b21hdGljYWxseUFmdGVyRGF5cyBvciBzY2hlZHVsZUV4cHJlc3Npb24gaXMgcmVxdWlyZWQ7IGAgK1xuICAgICAgICBcIm5laXRoZXIgd2FzIHByb3ZpZGVkLCBzbyB0aGUgcm90YXRpb24gd291bGQgaGF2ZSBubyBzY2hlZHVsZVwiLFxuICAgICk7XG4gIH1cbiAgaWYgKGRheXMgIT09IHVuZGVmaW5lZCAmJiBleHByZXNzaW9uICE9PSB1bmRlZmluZWQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgJHtDT05TVFJVQ1RfTkFNRX06IGF1dG9tYXRpY2FsbHlBZnRlckRheXMgYW5kIHNjaGVkdWxlRXhwcmVzc2lvbiBhcmUgbXV0dWFsbHkgZXhjbHVzaXZlIGAgK1xuICAgICAgICBgKHJlY2VpdmVkIGF1dG9tYXRpY2FsbHlBZnRlckRheXM9JHtkYXlzfSBhbmQgc2NoZWR1bGVFeHByZXNzaW9uPSR7SlNPTi5zdHJpbmdpZnkoZXhwcmVzc2lvbil9KTsgYCArXG4gICAgICAgIFwiU2VjcmV0cyBNYW5hZ2VyIGFjY2VwdHMgb25lIHJvdGF0aW9uIGludGVydmFsIHBlciBzZWNyZXRcIixcbiAgICApO1xuICB9XG5cbiAgaWYgKGRheXMgIT09IHVuZGVmaW5lZCkge1xuICAgIGlmICghTnVtYmVyLmlzSW50ZWdlcihkYXlzKSB8fCBkYXlzIDwgTUlOX0FVVE9NQVRJQ19BRlRFUl9EQVlTIHx8IGRheXMgPiBNQVhfQVVUT01BVElDX0FGVEVSX0RBWVMpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYCR7Q09OU1RSVUNUX05BTUV9OiBhdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzIG11c3QgYmUgYW4gaW50ZWdlciBmcm9tICR7TUlOX0FVVE9NQVRJQ19BRlRFUl9EQVlTfSB0byBgICtcbiAgICAgICAgICBgJHtNQVhfQVVUT01BVElDX0FGVEVSX0RBWVN9IGRheXMgKEFXUyBhY2NlcHRzIG5vIGludGVydmFsIGxvbmdlciB0aGFuIGAgK1xuICAgICAgICAgIGAke01BWF9BVVRPTUFUSUNfQUZURVJfREFZU30gZGF5cyk7IHJlY2VpdmVkICR7U3RyaW5nKGRheXMpfWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAod2luZG93ICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYCR7Q09OU1RSVUNUX05BTUV9OiByb3RhdGlvbldpbmRvd0R1cmF0aW9uIGlzIG9ubHkgdmFsaWQgd2l0aCBzY2hlZHVsZUV4cHJlc3Npb247IGAgK1xuICAgICAgICAgIGByZWNlaXZlZCByb3RhdGlvbldpbmRvd0R1cmF0aW9uPSR7SlNPTi5zdHJpbmdpZnkod2luZG93KX0gd2l0aCBhdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzPSR7ZGF5c31gLFxuICAgICAgKTtcbiAgICB9XG4gICAgcmV0dXJuIHsgYXV0b21hdGljYWxseUFmdGVyRGF5czogZGF5cyB9O1xuICB9XG5cbiAgY29uc3Qgc2NoZWR1bGVFeHByZXNzaW9uID0gZXhwcmVzc2lvbiBhcyBzdHJpbmc7XG4gIGlmICh0eXBlb2Ygc2NoZWR1bGVFeHByZXNzaW9uICE9PSBcInN0cmluZ1wiIHx8ICFTQ0hFRFVMRV9FWFBSRVNTSU9OX1BBVFRFUk4udGVzdChzY2hlZHVsZUV4cHJlc3Npb24pKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYCR7Q09OU1RSVUNUX05BTUV9OiBzY2hlZHVsZUV4cHJlc3Npb24gbXVzdCBiZSBhIFNlY3JldHMgTWFuYWdlciByYXRlKC4uLikgb3IgY3JvbiguLi4pIGV4cHJlc3Npb24gYCArXG4gICAgICAgIGAoVVRDKSwgZm9yIGV4YW1wbGUgXCJyYXRlKDcgZGF5cylcIiBvciBcImNyb24oMCAyID8gKiBNT04gKilcIjsgcmVjZWl2ZWQgJHtKU09OLnN0cmluZ2lmeShleHByZXNzaW9uKX1gLFxuICAgICk7XG4gIH1cblxuICBpZiAod2luZG93ID09PSB1bmRlZmluZWQpIHtcbiAgICByZXR1cm4geyBzY2hlZHVsZUV4cHJlc3Npb24gfTtcbiAgfVxuXG4gIGNvbnN0IGhvdXJzID0gUk9UQVRJT05fV0lORE9XX1BBVFRFUk4uZXhlYyh3aW5kb3cpO1xuICBjb25zdCB3aW5kb3dIb3VycyA9IGhvdXJzID09PSBudWxsID8gTnVtYmVyLk5hTiA6IE51bWJlci5wYXJzZUludChob3Vyc1sxXSwgMTApO1xuICBpZiAoIU51bWJlci5pc0ludGVnZXIod2luZG93SG91cnMpIHx8IHdpbmRvd0hvdXJzIDwgMSB8fCB3aW5kb3dIb3VycyA+IE1BWF9ST1RBVElPTl9XSU5ET1dfSE9VUlMpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgJHtDT05TVFJVQ1RfTkFNRX06IHJvdGF0aW9uV2luZG93RHVyYXRpb24gbXVzdCBiZSAxIHRvICR7TUFYX1JPVEFUSU9OX1dJTkRPV19IT1VSU30gaG91cnMgd3JpdHRlbiBgICtcbiAgICAgICAgYGFzIFwiPGhvdXJzPmhcIiwgZm9yIGV4YW1wbGUgXCIzaFwiIChhIHJvdGF0aW9uIHdpbmRvdyBjYW5ub3QgZXh0ZW5kIGludG8gdGhlIG5leHQgVVRDIGRheSk7IGAgK1xuICAgICAgICBgcmVjZWl2ZWQgJHtKU09OLnN0cmluZ2lmeSh3aW5kb3cpfWAsXG4gICAgKTtcbiAgfVxuXG4gIHJldHVybiB7IHNjaGVkdWxlRXhwcmVzc2lvbiwgZHVyYXRpb246IHdpbmRvdyB9O1xufVxuXG4vKipcbiAqIEdyYW50cyB0aGUgcm90YXRpb24gTGFtYmRhIGV4YWN0bHkgd2hhdCByb3RhdGluZyB0aGlzIG9uZSBzZWNyZXQgbmVlZHMsIGFuZFxuICogYXR0YWNoZXMgdGhlIHJlc291cmNlIHBvbGljeSBTZWNyZXRzIE1hbmFnZXIgaW52b2tlcyBpdCB0aHJvdWdoLlxuICpcbiAqIFRoZSBpbnZva2UgcGVybWlzc2lvbiBpcyBjcmVhdGVkIGZpcnN0LCBiZWNhdXNlIGEgZnVuY3Rpb24gdGhhdCBjYW5ub3QgY2FycnlcbiAqIG9uZSBpcyB0aGUgc2hhcGUgcmVmdXNhbCB0aGF0IG5hbWVzIGBzYW1lRW52aXJvbm1lbnRgLiBUaGUga2V5IGdyYW50IGFuZCB0aGVcbiAqIHR3byByb2xlIHN0YXRlbWVudHMgYXJlIHZlcmlmaWVkIHRvIGhhdmUgbGFuZGVkLCBub3QgYXNzdW1lZDogZXZlcnkgb25lIG9mXG4gKiB0aGVtIGlzIGEgc2lsZW50IG5vLW9wIGluIGBhd3MtY2RrLWxpYmAgd2hlbiB0aGUgc2hhcGUgY2Fubm90IHRha2UgaXQsIGFuZCBhXG4gKiBzdGFjayB0aGF0IGRlcGxveWVkIHdpdGhvdXQgdGhlbSB3b3VsZCBmYWlsIGF0IGl0cyBmaXJzdCBzY2hlZHVsZWQgcm90YXRpb24uXG4gKlxuICogUmV0dXJucyB0aGUgTGFtYmRhIHBlcm1pc3Npb24gY29uc3RydWN0IHNvIHRoZSBzY2hlZHVsZSBjYW4gZGVwZW5kIG9uIGl0LlxuICovXG5mdW5jdGlvbiBncmFudFJvdGF0aW9uQWNjZXNzKHNjb3BlOiBDb25zdHJ1Y3QsIHByb3BzOiBBcHBUaGVvcnlTZWNyZXRSb3RhdGlvblByb3BzKTogQ29uc3RydWN0IHtcbiAgY29uc3Qgc2VjcmV0ID0gcHJvcHMuc2VjcmV0O1xuICBjb25zdCByb3RhdGlvbkZ1bmN0aW9uID0gcHJvcHMucm90YXRpb25GdW5jdGlvbjtcbiAgY29uc3QgcmVnaW9uID0gU3RhY2sub2Yoc2NvcGUpLnJlZ2lvbjtcblxuICBjb25zdCBwZXJtaXNzaW9uSWQgPSBcIlNlY3JldHNNYW5hZ2VySW52b2tlUGVybWlzc2lvblwiO1xuICByb3RhdGlvbkZ1bmN0aW9uLmFkZFBlcm1pc3Npb24ocGVybWlzc2lvbklkLCB7XG4gICAgcHJpbmNpcGFsOiBuZXcgaWFtLlNlcnZpY2VQcmluY2lwYWwoU0VDUkVUU19NQU5BR0VSX1BSSU5DSVBBTCksXG4gICAgYWN0aW9uOiBcImxhbWJkYTpJbnZva2VGdW5jdGlvblwiLFxuICAgIC8vIFRoZSBzZXJ2aWNlIHByaW5jaXBhbCBpcyB0aGUgc2FtZSBpbiBldmVyeSBhY2NvdW50IGFuZCBldmVyeSBzZWNyZXQsIHNvXG4gICAgLy8gd2l0aG91dCB0aGVzZSBjb25kaXRpb25zIGFueSBhY2NvdW50J3MgU2VjcmV0cyBNYW5hZ2VyIGNvdWxkIGludm9rZSB0aGlzXG4gICAgLy8gZnVuY3Rpb24gZ2l2ZW4gaXRzIEFSTiAoYSBjb25mdXNlZCBkZXB1dHkpLiBgYXdzOlNvdXJjZUFjY291bnRgIGFuZFxuICAgIC8vIGBhd3M6U291cmNlQXJuYCBhcmUgdGhlIGtleXMgU2VjcmV0cyBNYW5hZ2VyIHNlbmRzIHdoZW4gaXQgY2FsbHMgdGhlXG4gICAgLy8gcm90YXRpb24gZnVuY3Rpb24sIHNvIHBpbm5pbmcgYm90aCBrZWVwcyBleGFjdGx5IHRoaXMgYWNjb3VudCdzIFNlY3JldHNcbiAgICAvLyBNYW5hZ2VyIHJvdGF0aW5nIGV4YWN0bHkgdGhpcyBzZWNyZXQuXG4gICAgc291cmNlQWNjb3VudDogU3RhY2sub2Yoc2NvcGUpLmFjY291bnQsXG4gICAgLy8gVGhlIHBpbiBpcyB0aGUgc2FtZSBzdWZmaXgtYXdhcmUgQVJOIHRoZSByb2xlIHBvbGljeSBpcyBzY29wZWQgdG8sIG5vdFxuICAgIC8vIGBzZWNyZXQuc2VjcmV0QXJuYDogdGhlIHZhbHVlIFNlY3JldHMgTWFuYWdlciBzZW5kcyBhcyBgYXdzOlNvdXJjZUFybmAgaXNcbiAgICAvLyB0aGUgc2VjcmV0J3MgY29tcGxldGUgQVJOLCBuYW1lIHBsdXMgdGhlIHNpeCByYW5kb20gY2hhcmFjdGVycyBBV1NcbiAgICAvLyBhcHBlbmRzLCBhbmQgdGhlIExhbWJkYSByZXNvdXJjZSBwb2xpY3kgZXZhbHVhdGVzIHRoYXQgY29uZGl0aW9uIHdpdGhcbiAgICAvLyBgQXJuTGlrZWAuIEEgc2VjcmV0IGltcG9ydGVkIGJ5IG5hbWUgY2FycmllcyBvbmx5IHRoZSBBUk4gcHJlZml4LCBzb1xuICAgIC8vIHBpbm5pbmcgaXQgZGlyZWN0bHkgbmFtZXMgYW4gQVJOIG5vIGludm9jYXRpb24gZXZlciBwcmVzZW50cyBhbmQgZXZlcnlcbiAgICAvLyByb3RhdGlvbiB3b3VsZCBiZSBkZW5pZWQuXG4gICAgc291cmNlQXJuOiBzZWNyZXRTY29wZWRBcm4oc2VjcmV0KSxcbiAgICAvLyBUaGUgcGVybWlzc2lvbiBiZWxvbmdzIHRvIHRoaXMgY29uc3RydWN0LCBub3QgdG8gdGhlIGZ1bmN0aW9uLCBzbyB0d29cbiAgICAvLyByb3RhdGlvbnMgc2hhcmluZyBvbmUgcm90YXRpb24gZnVuY3Rpb24gY2Fubm90IGNvbGxpZGUgb24gdGhlIHN0YXRlbWVudCBpZC5cbiAgICBzY29wZSxcbiAgfSk7XG5cbiAgY29uc3QgcGVybWlzc2lvbiA9IHNjb3BlLm5vZGUudHJ5RmluZENoaWxkKHBlcm1pc3Npb25JZCk7XG4gIGlmIChwZXJtaXNzaW9uID09PSB1bmRlZmluZWQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgJHtDT05TVFJVQ1RfTkFNRX06ICR7cm90YXRpb25GdW5jdGlvbi5ub2RlLnBhdGh9IGNhbm5vdCBjYXJyeSBhIExhbWJkYSByZXNvdXJjZSBwb2xpY3kgYCArXG4gICAgICAgIFwiKGl0IGlzIGFuIGltcG9ydGVkIGZ1bmN0aW9uIHRoYXQgZG9lcyBub3QgZGVjbGFyZSBzYW1lRW52aXJvbm1lbnQ6IHRydWUsIHNvIGl0IGRyb3BzIHRoZSBcIiArXG4gICAgICAgIFwicGVybWlzc2lvbiBpbnN0ZWFkIG9mIGNyZWF0aW5nIGl0KSwgc28gU2VjcmV0cyBNYW5hZ2VyIGNhbm5vdCBiZSBhbGxvd2VkIHRvIGludm9rZSBpdDsgXCIgK1xuICAgICAgICBcInBhc3MgYSByb3RhdGlvbiBmdW5jdGlvbiBjcmVhdGVkIGluIHRoaXMgYXBwLCBvciBvbmUgaW1wb3J0ZWQgd2l0aCBzYW1lRW52aXJvbm1lbnQ6IHRydWVcIixcbiAgICApO1xuICB9XG5cbiAgLy8gQSBjdXN0b21lci1tYW5hZ2VkIGtleSBpcyB1c2VkIHR3aWNlIGR1cmluZyBhIHJvdGF0aW9uOiBTZWNyZXRzIE1hbmFnZXJcbiAgLy8gZGVjcnlwdHMgdGhlIHN0b3JlZCB2YWx1ZSBzbyB0aGUgTGFtYmRhIGNhbiByZWFkIGl0LCBhbmQgZW5jcnlwdHMgdGhlIHZhbHVlXG4gIC8vIHRoZSBMYW1iZGEgc3RhZ2VkLiBBV1MgZ3JhbnRzIGJvdGggdGhyb3VnaCB0aGUgc2VydmljZSBwcmluY2lwYWwsIG5vdCB0byB0aGVcbiAgLy8gTGFtYmRhIGRpcmVjdGx5LCBzbyB0aGUga2V5IHBvbGljeSBhbGxvd3Mgb25seSBjYWxscyBtYWRlIG9uIFNlY3JldHNcbiAgLy8gTWFuYWdlcidzIGJlaGFsZiDigJQgdGhlIHNhbWUgZ3JhbnQgYGF3cy1jZGstbGliYCdzIGBSb3RhdGlvblNjaGVkdWxlYCBtYWtlc1xuICAvLyAoYGF3cy1zZWNyZXRzbWFuYWdlci9saWIvcm90YXRpb24tc2NoZWR1bGUuanNgKS5cbiAgY29uc3QgZW5jcnlwdGlvbktleSA9IHNlY3JldC5lbmNyeXB0aW9uS2V5O1xuICBpZiAoZW5jcnlwdGlvbktleSAhPT0gdW5kZWZpbmVkKSB7XG4gICAgY29uc3Qga2V5U3RhdGVtZW50c0JlZm9yZSA9IGtleVBvbGljeVN0YXRlbWVudENvdW50KGVuY3J5cHRpb25LZXkpO1xuICAgIGVuY3J5cHRpb25LZXkuZ3JhbnRFbmNyeXB0RGVjcnlwdChcbiAgICAgIG5ldyBrbXMuVmlhU2VydmljZVByaW5jaXBhbChcbiAgICAgICAgYHNlY3JldHNtYW5hZ2VyLiR7cmVnaW9ufS5hbWF6b25hd3MuY29tYCxcbiAgICAgICAgcm90YXRpb25GdW5jdGlvbi5ncmFudFByaW5jaXBhbCxcbiAgICAgICksXG4gICAgKTtcbiAgICAvLyBga21zLktleS5ncmFudEVuY3J5cHREZWNyeXB0YCBpcyB0aGUgc2Vjb25kIHNpbGVudCBuby1vcCBpbiB0aGlzIHdpcmluZzpcbiAgICAvLyBgS2V5QmFzZS5hZGRUb1Jlc291cmNlUG9saWN5YCBhbnN3ZXJzIGB7IHN0YXRlbWVudEFkZGVkOiBmYWxzZSB9YCBhbmRcbiAgICAvLyByZXR1cm5zIHdoZW4gdGhlIGtleSBob2xkcyBubyBrZXkgcG9saWN5IGF0IGFsbCwgYW5kIGBHcmFudGAgdGhyb3dzIHRoYXRcbiAgICAvLyBhbnN3ZXIgYXdheS4gQW4gaW1wb3J0ZWQga2V5IGNhcnJpZXMgbm9uZSwgc28gdGhlIGdyYW50IHdvdWxkIGdyYW50XG4gICAgLy8gbm90aGluZyBhbmQgdGhlIHNlY3JldCdzIGN1c3RvbWVyLW1hbmFnZWQga2V5IHdvdWxkIG5hbWUgbm8gU2VjcmV0c1xuICAgIC8vIE1hbmFnZXIuIENvdW50aW5nIHRoZSBrZXkgcG9saWN5IGJlZm9yZSBhbmQgYWZ0ZXIgaXMgaG93IHRoZSBjb25zdHJ1Y3RcbiAgICAvLyB0ZWxscyBhIGdyYW50IHRoYXQgbGFuZGVkIGZyb20gb25lIHRoYXQgd2FzIGRyb3BwZWQuXG4gICAgaWYgKGtleVBvbGljeVN0YXRlbWVudENvdW50KGVuY3J5cHRpb25LZXkpIDw9IGtleVN0YXRlbWVudHNCZWZvcmUpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYCR7Q09OU1RSVUNUX05BTUV9OiAke2VuY3J5cHRpb25LZXkubm9kZS5wYXRofSBkcm9wcGVkIHRoZSBrZXkgZ3JhbnQ6IGl0IGNhcnJpZXMgbm8ga2V5IHBvbGljeSwgYCArXG4gICAgICAgICAgXCJzbyBhd3MtY2RrLWxpYidzIGFkZFRvUmVzb3VyY2VQb2xpY3kgcmV0dXJucyB3aXRob3V0IGFkZGluZyBhIHN0YXRlbWVudCBhbmQgU2VjcmV0cyBNYW5hZ2VyIFwiICtcbiAgICAgICAgICBcIndvdWxkIGhhdmUgbm8gcGVybWlzc2lvbiB0byBlbmNyeXB0IG9yIGRlY3J5cHQgdGhlIHNlY3JldCdzIGN1c3RvbWVyLW1hbmFnZWQga2V5OyBwYXNzIGEgXCIgK1xuICAgICAgICAgIFwic2VjcmV0IHdob3NlIGVuY3J5cHRpb25LZXkgaXMgYSBrbXMuS2V5IGNyZWF0ZWQgaW4gdGhpcyBhcHAgKGFuIGltcG9ydGVkIGtleSBjYXJyaWVzIG5vIGtleSBcIiArXG4gICAgICAgICAgXCJwb2xpY3kgZm9yIHRoaXMgc3RhY2sgdG8gd3JpdGUpXCIsXG4gICAgICApO1xuICAgIH1cbiAgfVxuXG4gIGdyYW50Um90YXRpb25TdGF0ZW1lbnQoXG4gICAgcm90YXRpb25GdW5jdGlvbixcbiAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICBhY3Rpb25zOiBbLi4uUk9UQVRJT05fQUNUSU9OU10sXG4gICAgICByZXNvdXJjZXM6IFtzZWNyZXRTY29wZWRBcm4oc2VjcmV0KV0sXG4gICAgfSksXG4gICk7XG4gIGdyYW50Um90YXRpb25TdGF0ZW1lbnQoXG4gICAgcm90YXRpb25GdW5jdGlvbixcbiAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICBhY3Rpb25zOiBbUkFORE9NX1BBU1NXT1JEX0FDVElPTl0sXG4gICAgICByZXNvdXJjZXM6IFtcIipcIl0sXG4gICAgfSksXG4gICk7XG5cbiAgcmV0dXJuIHBlcm1pc3Npb247XG59XG5cbi8qKlxuICogQWRkcyBvbmUgcm90YXRpb24gc3RhdGVtZW50IHRvIHRoZSByb3RhdGlvbiBmdW5jdGlvbidzIHJvbGUgYW5kIHJlZnVzZXMgd2hlblxuICogdGhlIHN0YXRlbWVudCBkaWQgbm90IGxhbmQuXG4gKlxuICogYGF3cy1jZGstbGliYCdzIGBGdW5jdGlvbkJhc2UuYWRkVG9Sb2xlUG9saWN5YCBiZWdpbnMgd2l0aFxuICogYGlmICghdGhpcy5yb2xlKSByZXR1cm47YCAoYGF3cy1sYW1iZGEvbGliL2Z1bmN0aW9uLWJhc2UuanNgKSwgc28gYW4gaW1wb3J0ZWRcbiAqIGZ1bmN0aW9uIGRlY2xhcmVkIHdpdGhvdXQgYSByb2xlIHRha2VzIGJvdGggcm90YXRpb24gc3RhdGVtZW50cyBhbmQgZHJvcHNcbiAqIHRoZW0gaW4gc2lsZW5jZSDigJQgdGhlIHRlbXBsYXRlIGNhcnJpZXMgdGhlIGludm9rZSBwZXJtaXNzaW9uIGFuZCB0aGUgc2NoZWR1bGVcbiAqIGFuZCBub3Qgb25lIFNlY3JldHMgTWFuYWdlciBzdGF0ZW1lbnQsIGFuZCBldmVyeSByb3RhdGlvbiBpcyBkZW5pZWQgYXQgdGhlXG4gKiBmaXJzdCBzY2hlZHVsZWQgd2luZG93LiBUaGUgY291bnQgYXJvdW5kIHRoZSBjYWxsIGlzIHdoYXQgdHVybnMgdGhhdCBzaWxlbnRcbiAqIG5vLW9wIGludG8gYSByZWZ1c2FsIHRoYXQgbmFtZXMgdGhlIHNoYXBlIGFuZCB0aGUgcmVtZWR5LlxuICovXG5mdW5jdGlvbiBncmFudFJvdGF0aW9uU3RhdGVtZW50KFxuICByb3RhdGlvbkZ1bmN0aW9uOiBsYW1iZGEuSUZ1bmN0aW9uLFxuICBzdGF0ZW1lbnQ6IGlhbS5Qb2xpY3lTdGF0ZW1lbnQsXG4pOiB2b2lkIHtcbiAgY29uc3QgZ3JhbnRlZEJlZm9yZSA9IGdyYW50ZWRSb3RhdGlvblN0YXRlbWVudHMocm90YXRpb25GdW5jdGlvbik7XG4gIHJvdGF0aW9uRnVuY3Rpb24uYWRkVG9Sb2xlUG9saWN5KHN0YXRlbWVudCk7XG4gIGlmIChncmFudGVkUm90YXRpb25TdGF0ZW1lbnRzKHJvdGF0aW9uRnVuY3Rpb24pIDw9IGdyYW50ZWRCZWZvcmUpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgJHtDT05TVFJVQ1RfTkFNRX06ICR7cm90YXRpb25GdW5jdGlvbi5ub2RlLnBhdGh9IGRyb3BwZWQgdGhlIHJvdGF0aW9uIGdyYW50czogdGhlIGZ1bmN0aW9uIGhhcyBgICtcbiAgICAgICAgXCJubyByb2xlIGZvciB0aGlzIHN0YWNrIHRvIGFkZCBhIHBvbGljeSBzdGF0ZW1lbnQgdG8sIHNvIGF3cy1jZGstbGliJ3MgYWRkVG9Sb2xlUG9saWN5IHJldHVybnMgXCIgK1xuICAgICAgICBcIndpdGhvdXQgYWRkaW5nIGFueXRoaW5nIGFuZCBTZWNyZXRzIE1hbmFnZXIncyByb3RhdGlvbiB3b3VsZCBiZSBkZW5pZWQgdGhlIHNlY3JldCBhY3Rpb25zIGF0IFwiICtcbiAgICAgICAgXCJ0aGUgZmlyc3Qgc2NoZWR1bGVkIHdpbmRvdzsgcGFzcyBhIHJvdGF0aW9uIGZ1bmN0aW9uIGNyZWF0ZWQgaW4gdGhpcyBhcHAsIG9yIGFuIGltcG9ydGVkIFwiICtcbiAgICAgICAgXCJmdW5jdGlvbiBkZWNsYXJlZCB3aXRoIHNhbWVFbnZpcm9ubWVudDogdHJ1ZSBhbmQgYSByb2xlIChmb3IgZXhhbXBsZSBpYW0uUm9sZS5mcm9tUm9sZUFybilcIixcbiAgICApO1xuICB9XG59XG5cbi8qKlxuICogSG93IG1hbnkgcG9saWN5IHN0YXRlbWVudHMgdGhlIHJvdGF0aW9uIGZ1bmN0aW9uJ3Mgcm9sZSBjYXJyaWVzIHJpZ2h0IG5vdy5cbiAqXG4gKiBDb3VudGVkIGFjcm9zcyB0aGUgYEFXUzo6SUFNOjpQb2xpY3lgIGNvbnN0cnVjdHMgYGF3cy1jZGstbGliYCBhdHRhY2hlcyB0byB0aGVcbiAqIGZ1bmN0aW9uIGFuZCB0byBpdHMgcm9sZSwgYmVjYXVzZSB0aGF0IGlzIHdoZXJlIGBhZGRUb1JvbGVQb2xpY3lgIHB1dHMgYVxuICogc3RhdGVtZW50OiBvbiB0aGUgcm9sZSdzIGRlZmF1bHQgcG9saWN5IGZvciBhIHJvbGUgdGhpcyBhcHAgb3ducywgb24gYSBwb2xpY3lcbiAqIG5hbWluZyB0aGUgcm9sZSBmb3IgYW4gaW1wb3J0ZWQgb25lLCBhbmQgb24gYSBwb2xpY3kgb2YgdGhlIGZ1bmN0aW9uIGl0c2VsZlxuICogd2hlbiB0aGUgYEBhd3MtY2RrL2F3cy1sYW1iZGE6Y3JlYXRlTmV3UG9saWNpZXNXaXRoQWRkVG9Sb2xlUG9saWN5YCBmZWF0dXJlXG4gKiBmbGFnIGlzIG9uLiBBIGZ1bmN0aW9uIHdpdGggbm8gcm9sZSBhdCBhbGwgY2FycmllcyBub25lLCB3aGljaCBpcyB0aGUgbm8tb3BcbiAqIHRoZSBjb3VudCBoYXMgdG8gc2VlLlxuICovXG5mdW5jdGlvbiBncmFudGVkUm90YXRpb25TdGF0ZW1lbnRzKHJvdGF0aW9uRnVuY3Rpb246IGxhbWJkYS5JRnVuY3Rpb24pOiBudW1iZXIge1xuICBjb25zdCBjb3VudGVkID0gbmV3IFNldDxDb25zdHJ1Y3Q+KCk7XG4gIGxldCB0b3RhbCA9IDA7XG4gIGNvbnN0IHNjb3BlczogSUNvbnN0cnVjdFtdID0gW3JvdGF0aW9uRnVuY3Rpb25dO1xuICBjb25zdCByb2xlID0gcm90YXRpb25GdW5jdGlvbi5yb2xlO1xuICBpZiAocm9sZSAhPT0gdW5kZWZpbmVkKSB7XG4gICAgc2NvcGVzLnB1c2gocm9sZSk7XG4gIH1cbiAgZm9yIChjb25zdCBzY29wZSBvZiBzY29wZXMpIHtcbiAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIHNjb3BlLm5vZGUuZmluZEFsbCgpKSB7XG4gICAgICBpZiAoY2hpbGQgaW5zdGFuY2VvZiBpYW0uUG9saWN5ICYmICFjb3VudGVkLmhhcyhjaGlsZCkpIHtcbiAgICAgICAgY291bnRlZC5hZGQoY2hpbGQpO1xuICAgICAgICB0b3RhbCArPSBjaGlsZC5kb2N1bWVudC5zdGF0ZW1lbnRDb3VudDtcbiAgICAgIH1cbiAgICB9XG4gIH1cbiAgcmV0dXJuIHRvdGFsO1xufVxuXG4vKipcbiAqIFRoZSBudW1iZXIgb2Ygc3RhdGVtZW50cyB0aGUgY3VzdG9tZXItbWFuYWdlZCBrZXkncyBvd24gcG9saWN5IGNhcnJpZXMuXG4gKlxuICogYGF3cy1jZGstbGliYCdzIGBLZXlCYXNlLmFkZFRvUmVzb3VyY2VQb2xpY3lgIHJldHVybnNcbiAqIGB7IHN0YXRlbWVudEFkZGVkOiBmYWxzZSB9YCBhbmQgYWRkcyBub3RoaW5nIHdoZW4gdGhlIGtleSBob2xkcyBubyBwb2xpY3kg4oCUXG4gKiB3aGljaCBpcyBleGFjdGx5IGFuIGltcG9ydGVkIGtleTogYEtleS5mcm9tS2V5QXJuYCwgYEtleS5mcm9tTG9va3VwYCBhbmRcbiAqIGBBbGlhcy5mcm9tQWxpYXNOYW1lYCBhbGwgY2Fycnkgbm9uZS4gYGdyYW50RW5jcnlwdERlY3J5cHRgIGRpc2NhcmRzIHRoYXRcbiAqIGFuc3dlciwgc28gdGhlIGNvbnN0cnVjdCByZWFkcyB0aGUga2V5IHBvbGljeSBiYWNrIGFuZCBjb21wYXJlc1xuICogYFBvbGljeURvY3VtZW50LnN0YXRlbWVudENvdW50YCBhcm91bmQgdGhlIGdyYW50LiBgcG9saWN5YCBpcyBwcm90ZWN0ZWQgb25cbiAqIGBLZXlCYXNlYDsgd2hldGhlciBpdCBpcyBzZXQgaXMgdGhlIG9ubHkgc2lnbmFsIG9mIHdoZXRoZXIgYSBzdGF0ZW1lbnQgY2FuIGJlXG4gKiBhZGRlZCBhdCBhbGwuXG4gKi9cbmZ1bmN0aW9uIGtleVBvbGljeVN0YXRlbWVudENvdW50KGVuY3J5cHRpb25LZXk6IGttcy5JS2V5KTogbnVtYmVyIHtcbiAgY29uc3QgcG9saWN5ID0gKGVuY3J5cHRpb25LZXkgYXMgdW5rbm93biBhcyB7IHBvbGljeT86IGlhbS5Qb2xpY3lEb2N1bWVudCB9KS5wb2xpY3k7XG4gIHJldHVybiBwb2xpY3k/LnN0YXRlbWVudENvdW50ID8/IDA7XG59XG5cbi8qKlxuICogVGhlIEFSTiB0aGlzIG9uZSBzZWNyZXQgaXMgbmFtZWQgYnksIGJvdGggaW4gdGhlIHJvdGF0aW9uIHJvbGUncyBwb2xpY3kgYW5kXG4gKiBpbiB0aGUgaW52b2tlIHBlcm1pc3Npb24ncyBgYXdzOlNvdXJjZUFybmAgY29uZGl0aW9uLlxuICpcbiAqIEEgc2VjcmV0IGNyZWF0ZWQgaW4gdGhpcyBhcHAsIG9yIGltcG9ydGVkIGJ5IGl0cyBjb21wbGV0ZSBBUk4sIGtub3dzIGl0c1xuICogY29tcGxldGUgQVJOLCB3aGljaCBpcyByZXR1cm5lZCB1bmNoYW5nZWQuIEEgc2VjcmV0IGltcG9ydGVkIGJ5IG5hbWUgb3IgYnlcbiAqIHBhcnRpYWwgQVJOIGRvZXMgbm90IGNhcnJ5IHRoZSBzaXggcmFuZG9tIGNoYXJhY3RlcnMgQVdTIGFwcGVuZHMsIHNvIHRoZVxuICogc3RhdGVtZW50IG5hbWVzIHRoYXQgb25lIHNlY3JldCdzIEFSTiBwcmVmaXggd2l0aCB0aGUgc3VmZml4IHdpbGRjYXJkZWQg4oCUXG4gKiB0aGUgc2FtZSBuYXJyb3dpbmcgYGF3cy1jZGstbGliYCdzIGBSb3RhdGlvblNjaGVkdWxlYCBhcHBsaWVzLiBJdCBuZXZlclxuICogd2lkZW5zIHRvIGAqYC5cbiAqL1xuZnVuY3Rpb24gc2VjcmV0U2NvcGVkQXJuKHNlY3JldDogc2VjcmV0c21hbmFnZXIuSVNlY3JldCk6IHN0cmluZyB7XG4gIGNvbnN0IGZ1bGxBcm4gPSBzZWNyZXQuc2VjcmV0RnVsbEFybjtcbiAgaWYgKGZ1bGxBcm4gIT09IHVuZGVmaW5lZCkge1xuICAgIHJldHVybiBmdWxsQXJuO1xuICB9XG4gIHJldHVybiBgJHtzZWNyZXQuc2VjcmV0QXJufS0/Pz8/Pz9gO1xufVxuIl19