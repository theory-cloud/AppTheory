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
 *   secret's ARN, so no other account's Secrets Manager and no other secret can
 *   invoke the function.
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
 * Returns the Lambda permission construct so the schedule can depend on it.
 */
function grantRotationAccess(scope, props) {
    const secret = props.secret;
    const rotationFunction = props.rotationFunction;
    const region = aws_cdk_lib_1.Stack.of(scope).region;
    // A customer-managed key is used twice during a rotation: Secrets Manager
    // decrypts the stored value so the Lambda can read it, and encrypts the value
    // the Lambda staged. AWS grants both through the service principal, not to the
    // Lambda directly, so the key policy allows only calls made on Secrets
    // Manager's behalf — the same grant `aws-cdk-lib`'s `RotationSchedule` makes
    // (`aws-secretsmanager/lib/rotation-schedule.js`).
    const encryptionKey = secret.encryptionKey;
    if (encryptionKey !== undefined) {
        encryptionKey.grantEncryptDecrypt(new kms.ViaServicePrincipal(`secretsmanager.${region}.amazonaws.com`, rotationFunction.grantPrincipal));
    }
    rotationFunction.addToRolePolicy(new iam.PolicyStatement({
        actions: [...ROTATION_ACTIONS],
        resources: [secretScopedArn(secret)],
    }));
    rotationFunction.addToRolePolicy(new iam.PolicyStatement({
        actions: [RANDOM_PASSWORD_ACTION],
        resources: ["*"],
    }));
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
        sourceArn: secret.secretArn,
        // The permission belongs to this construct, not to the function, so two
        // rotations sharing one rotation function cannot collide on the statement id.
        scope,
    });
    const permission = scope.node.tryFindChild(permissionId);
    if (permission === undefined) {
        throw new Error(`${CONSTRUCT_NAME}: ${rotationFunction.node.path} cannot carry a Lambda resource policy ` +
            `(its region or account differs from ${aws_cdk_lib_1.Stack.of(scope).stackName}, or it is an imported ` +
            "function), so Secrets Manager cannot be allowed to invoke it; pass a rotation function " +
            "defined in this stack");
    }
    return permission;
}
/**
 * The ARN the rotation actions are scoped to.
 *
 * A secret created in this stack knows its complete ARN. A secret imported by
 * name or by partial ARN does not carry the six random characters AWS appends,
 * so the statement names that one secret's ARN prefix with the suffix wildcarded
 * — the same narrowing `aws-cdk-lib`'s `RotationSchedule` applies. It never
 * widens to `*`.
 */
function secretScopedArn(secret) {
    const fullArn = secret.secretFullArn;
    if (fullArn !== undefined) {
        return fullArn;
    }
    return `${secret.secretArn}-??????`;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic2VjcmV0LXJvdGF0aW9uLmpzIiwic291cmNlcyI6WyJzZWNyZXQtcm90YXRpb24udHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUFvQztBQUNwQyxNQUFZLEdBQUcsZ0RBQTRCO0FBQzNDLE1BQVksR0FBRyxnREFBNEI7QUFFM0MsTUFBWSxjQUFjLDJEQUF1QztBQUNqRSwyQ0FBdUM7QUFFdkM7OztHQUdHO0FBQ0gsTUFBTSxjQUFjLEdBQUcseUJBQXlCLENBQUM7QUFFakQ7Ozs7Ozs7OztHQVNHO0FBQ0gsTUFBTSxnQkFBZ0IsR0FBRztJQUN2QiwrQkFBK0I7SUFDL0IsK0JBQStCO0lBQy9CLCtCQUErQjtJQUMvQix5Q0FBeUM7Q0FDMUMsQ0FBQztBQUVGOzs7Ozs7R0FNRztBQUNILE1BQU0sc0JBQXNCLEdBQUcsa0NBQWtDLENBQUM7QUFFbEU7O0dBRUc7QUFDSCxNQUFNLHlCQUF5QixHQUFHLDhCQUE4QixDQUFDO0FBRWpFOzs7Ozs7OztHQVFHO0FBQ0gsTUFBTSx3QkFBd0IsR0FBRyxDQUFDLENBQUM7QUFDbkMsTUFBTSx3QkFBd0IsR0FBRyxJQUFJLENBQUM7QUFFdEM7Ozs7R0FJRztBQUNILE1BQU0sMkJBQTJCLEdBQUcsMEJBQTBCLENBQUM7QUFFL0Q7Ozs7R0FJRztBQUNILE1BQU0sdUJBQXVCLEdBQUcsY0FBYyxDQUFDO0FBQy9DLE1BQU0seUJBQXlCLEdBQUcsRUFBRSxDQUFDO0FBaUdyQzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztHQXFDRztBQUNILDZCQUFxQyxTQUFRLHNCQUFTOztJQUNwRDs7O09BR0c7SUFDYSxPQUFPLENBQVU7SUFFakM7O09BRUc7SUFDYSxRQUFRLENBQXNDO0lBRTlELFlBQVksS0FBZ0IsRUFBRSxFQUFVLEVBQUUsS0FBbUM7UUFDM0UsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQiwyRUFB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QUFHLEtBQUssQ0FBQyxJQUFJLENBQUMsWUFBWSxDQUFDLFlBQVksQ0FBQyxDQUFDO0lBQ3pELElBQUksVUFBVSxLQUFLLFNBQVMsRUFBRSxDQUFDO1FBQzdCLE1BQU0sSUFBSSxLQUFLLENBQ2IsR0FBRyxjQUFjLEtBQUssZ0JBQWdCLENBQUMsSUFBSSxDQUFDLElBQUkseUNBQXlDO1lBQ3ZGLHVDQUF1QyxtQkFBSyxDQUFDLEVBQUUsQ0FBQyxLQUFLLENBQUMsQ0FBQyxTQUFTLHlCQUF5QjtZQUN6Rix5RkFBeUY7WUFDekYsdUJBQXVCLENBQzFCLENBQUM7SUFDSixDQUFDO0lBRUQsT0FBTyxVQUFVLENBQUM7QUFDcEIsQ0FBQztBQUVEOzs7Ozs7OztHQVFHO0FBQ0gsU0FBUyxlQUFlLENBQUMsTUFBOEI7SUFDckQsTUFBTSxPQUFPLEdBQUcsTUFBTSxDQUFDLGFBQWEsQ0FBQztJQUNyQyxJQUFJLE9BQU8sS0FBSyxTQUFTLEVBQUUsQ0FBQztRQUMxQixPQUFPLE9BQU8sQ0FBQztJQUNqQixDQUFDO0lBQ0QsT0FBTyxHQUFHLE1BQU0sQ0FBQyxTQUFTLFNBQVMsQ0FBQztBQUN0QyxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgU3RhY2sgfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0ICogYXMga21zIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mta21zXCI7XG5pbXBvcnQgKiBhcyBsYW1iZGEgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sYW1iZGFcIjtcbmltcG9ydCAqIGFzIHNlY3JldHNtYW5hZ2VyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtc2VjcmV0c21hbmFnZXJcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbi8qKlxuICogVGhlIGNvbnN0cnVjdCBuYW1lIGV2ZXJ5IHJlZnVzYWwgYW5kIGV2ZXJ5IGdyYW50IG5hbWVzLCBzbyBhIHN5bnRoZXNpcyBlcnJvclxuICogcmVhZHMgYXMgdGhpcyBjb25zdHJ1Y3QgcmVmdXNpbmcgaXRzIG93biBzaGFwZS5cbiAqL1xuY29uc3QgQ09OU1RSVUNUX05BTUUgPSBcIkFwcFRoZW9yeVNlY3JldFJvdGF0aW9uXCI7XG5cbi8qKlxuICogVGhlIHJvdGF0aW9uIGFjdGlvbnMgYSBTZWNyZXRzIE1hbmFnZXIgcm90YXRpb24gTGFtYmRhIG5lZWRzIHRvIHJ1biB0aGVcbiAqIGZvdXItc3RlcCByb3RhdGlvbiBwcm90b2NvbCAoYGNyZWF0ZVNlY3JldGAsIGBzZXRTZWNyZXRgLCBgdGVzdFNlY3JldGAsXG4gKiBgZmluaXNoU2VjcmV0YCkgYWdhaW5zdCBvbmUgc2VjcmV0OiByZWFkIHRoZSBjdXJyZW50IHZlcnNpb24sIHN0YWdlIGFcbiAqIHBlbmRpbmcgdmVyc2lvbiwgYW5kIG1vdmUgdGhlIGBBV1NDVVJSRU5UYCBsYWJlbCB3aGVuIHRoZSByb3RhdGlvbiBmaW5pc2hlcy5cbiAqXG4gKiBNaXJyb3JzIHRoZSBsZWFzdC1wcml2aWxlZ2Ugc3RhdGVtZW50IGBhd3MtY2RrLWxpYmAncyBvd25cbiAqIGBTZWNyZXRSb3RhdGlvbmAvYFJvdGF0aW9uU2NoZWR1bGVgIGFkZHNcbiAqIChgYXdzLXNlY3JldHNtYW5hZ2VyL2xpYi9yb3RhdGlvbi1zY2hlZHVsZS5qc2AsIHBpbm5lZCBgYXdzLWNkay1saWJAMi4yNzkuMGApLlxuICovXG5jb25zdCBST1RBVElPTl9BQ1RJT05TID0gW1xuICBcInNlY3JldHNtYW5hZ2VyOkRlc2NyaWJlU2VjcmV0XCIsXG4gIFwic2VjcmV0c21hbmFnZXI6R2V0U2VjcmV0VmFsdWVcIixcbiAgXCJzZWNyZXRzbWFuYWdlcjpQdXRTZWNyZXRWYWx1ZVwiLFxuICBcInNlY3JldHNtYW5hZ2VyOlVwZGF0ZVNlY3JldFZlcnNpb25TdGFnZVwiLFxuXTtcblxuLyoqXG4gKiBgc2VjcmV0c21hbmFnZXI6R2V0UmFuZG9tUGFzc3dvcmRgIGlzIHRoZSBvbmUgYWN0aW9uIGEgcm90YXRpb24gTGFtYmRhIG5lZWRzXG4gKiB0aGF0IGhhcyBubyByZXNvdXJjZS1sZXZlbCBwZXJtaXNzaW9uIGluIElBTTogdGhlIEFQSSBnZW5lcmF0ZXMgYSBwYXNzd29yZFxuICogYW5kIHRvdWNoZXMgbm8gc2VjcmV0LCBzbyBJQU0gcmVxdWlyZXMgYFJlc291cmNlOiBcIipcImAuIEl0IGlzIGdyYW50ZWQgYWxvbmUsXG4gKiBvbiBpdHMgb3duIHN0YXRlbWVudCwgYW5kIGl0IGlzIHRoZSBvbmx5IGBzZWNyZXRzbWFuYWdlcjoqYCBhY3Rpb24gdGhpc1xuICogY29uc3RydWN0IGFsbG93cyBvbiBgKmAuXG4gKi9cbmNvbnN0IFJBTkRPTV9QQVNTV09SRF9BQ1RJT04gPSBcInNlY3JldHNtYW5hZ2VyOkdldFJhbmRvbVBhc3N3b3JkXCI7XG5cbi8qKlxuICogU2VjcmV0cyBNYW5hZ2VyIHNlcnZpY2UgcHJpbmNpcGFsIHRoYXQgaW52b2tlcyB0aGUgcm90YXRpb24gZnVuY3Rpb24uXG4gKi9cbmNvbnN0IFNFQ1JFVFNfTUFOQUdFUl9QUklOQ0lQQUwgPSBcInNlY3JldHNtYW5hZ2VyLmFtYXpvbmF3cy5jb21cIjtcblxuLyoqXG4gKiBUaGUgcm90YXRpb24gaW50ZXJ2YWwgYm91bmRzIEFXUyBhY2NlcHRzIGZvciBgQXV0b21hdGljYWxseUFmdGVyRGF5c2AuXG4gKlxuICogYGF3cy1jZGstbGliYCdzIGBSb3RhdGlvblNjaGVkdWxlYCByZWZ1c2VzIGFuIGludGVydmFsIG92ZXIgMTAwMCBkYXlzXG4gKiAoYER1cmF0aW9uLmRheXMoMTAwMClgLCBgYXdzLXNlY3JldHNtYW5hZ2VyL2xpYi9yb3RhdGlvbi1zY2hlZHVsZS5qc2ApLCBhbmRcbiAqIHRoZSBTZWNyZXRzIE1hbmFnZXIgYFJvdGF0aW9uUnVsZXNUeXBlYCBBUEkgZG9jdW1lbnRzIHRoZSBzYW1lIHJhbmdlOiBtaW5pbXVtXG4gKiAxLCBtYXhpbXVtIDEwMDAgZGF5cy4gQSBzbWFsbGVyIGludGVydmFsIGNhbiBhbHdheXMgYmUgZXhwcmVzc2VkOyBhIGxhcmdlciBvbmVcbiAqIGNhbm5vdCBiZSBkZXBsb3llZCwgc28gaXQgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMgaGVyZSBpbnN0ZWFkIG9mIGF0IGRlcGxveS5cbiAqL1xuY29uc3QgTUlOX0FVVE9NQVRJQ19BRlRFUl9EQVlTID0gMTtcbmNvbnN0IE1BWF9BVVRPTUFUSUNfQUZURVJfREFZUyA9IDEwMDA7XG5cbi8qKlxuICogU2VjcmV0cyBNYW5hZ2VyIHNjaGVkdWxlIGV4cHJlc3Npb25zIGFyZSBgcmF0ZSguLi4pYCBvciBgY3JvbiguLi4pYCBpbiBVVENcbiAqIChgUm90YXRpb25SdWxlc1R5cGUuU2NoZWR1bGVFeHByZXNzaW9uYCkuIEFueXRoaW5nIGVsc2UgaXMgcmVmdXNlZCBhdFxuICogc3ludGhlc2lzIHJhdGhlciB0aGFuIGJ5IHRoZSBzZXJ2aWNlIGR1cmluZyBhIHN0YWNrIHVwZGF0ZS5cbiAqL1xuY29uc3QgU0NIRURVTEVfRVhQUkVTU0lPTl9QQVRURVJOID0gL14ocmF0ZXxjcm9uKVxcKFxccypcXFMuKlxcKSQvO1xuXG4vKipcbiAqIEEgcm90YXRpb24gd2luZG93IGlzIHdyaXR0ZW4gaW4gaG91cnMg4oCUIGAzaGAgZm9yIGEgdGhyZWUgaG91ciB3aW5kb3cg4oCUIGFuZFxuICogY2Fubm90IGV4dGVuZCBpbnRvIHRoZSBuZXh0IFVUQyBkYXkgKGBSb3RhdGlvblJ1bGVzVHlwZS5EdXJhdGlvbmApLCBzbyB0aGVcbiAqIG9ubHkgcmFuZ2Ugd29ydGggYWNjZXB0aW5nIGlzIG9uZSBob3VyIHVwIHRvIHR3ZW50eS1mb3VyLlxuICovXG5jb25zdCBST1RBVElPTl9XSU5ET1dfUEFUVEVSTiA9IC9eKFxcZHsxLDJ9KWgkLztcbmNvbnN0IE1BWF9ST1RBVElPTl9XSU5ET1dfSE9VUlMgPSAyNDtcblxuLyoqXG4gKiBQcm9wZXJ0aWVzIGZvciBgQXBwVGhlb3J5U2VjcmV0Um90YXRpb25gLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVNlY3JldFJvdGF0aW9uUHJvcHMge1xuICAvKipcbiAgICogVGhlIHNlY3JldCB0byByb3RhdGUuXG4gICAqXG4gICAqIFRoZSBzZWNyZXQgaXMgZ3JhbnRlZCB0byB0aGUgcm90YXRpb24gTGFtYmRhIGFuZCBuYW1lZCBpbiB0aGUgcm90YXRpb25cbiAgICogc2NoZWR1bGU7IGl0IGlzIG5vdCBtdXRhdGVkLiBUaGlzIGNvbnN0cnVjdCBkZWxpYmVyYXRlbHkgZG9lcyBub3QgdG91Y2ggdGhlXG4gICAqIHNlY3JldCdzIHJlc291cmNlIHBvbGljeSAodW5saWtlIGBhd3MtY2RrLWxpYmAncyBgUm90YXRpb25TY2hlZHVsZWAsIHdoaWNoXG4gICAqIGNhbGxzIGBkZW55QWNjb3VudFJvb3REZWxldGUoKWAgb24gaXQpOiB0aGUgcG9saWN5IG9uIHRoZSBzZWNyZXQgaXMgdGhlXG4gICAqIGNvbnN1bWVyJ3Mgc2VjdXJpdHkgcG9zdHVyZSwgbm90IHJvdGF0aW9uIHdpcmluZy5cbiAgICovXG4gIHJlYWRvbmx5IHNlY3JldDogc2VjcmV0c21hbmFnZXIuSVNlY3JldDtcblxuICAvKipcbiAgICogVGhlIGNvbnN1bWVyJ3Mgcm90YXRpb24gTGFtYmRhLCBpbXBsZW1lbnRpbmcgdGhlIFNlY3JldHMgTWFuYWdlciBmb3VyLXN0ZXBcbiAgICogcm90YXRpb24gcHJvdG9jb2wgKGBjcmVhdGVTZWNyZXRgIC8gYHNldFNlY3JldGAgLyBgdGVzdFNlY3JldGAgL1xuICAgKiBgZmluaXNoU2VjcmV0YCkgZm9yIHRoaXMgc2VjcmV0J3Mgb3duIGVudmVsb3BlIGZvcm1hdC5cbiAgICpcbiAgICogVGhlIGZ1bmN0aW9uIG11c3QgYmUgZGVmaW5lZCBpbiB0aGlzIHN0YWNrOiB0aGUgY29uc3RydWN0IGF0dGFjaGVzIHRoZVxuICAgKiBMYW1iZGEgcmVzb3VyY2UgcG9saWN5IHRoYXQgbGV0cyBgc2VjcmV0c21hbmFnZXIuYW1hem9uYXdzLmNvbWAgaW52b2tlIGl0LFxuICAgKiBhbmQgYSBmdW5jdGlvbiB3aG9zZSBzdGFjayBvd25zIGl0cyBvd24gcmVzb3VyY2UgcG9saWN5IGNhbm5vdCBiZSBoYW5kZWRcbiAgICogb25lIGZyb20gaGVyZS4gVGhlIGZ1bmN0aW9uJ3Mgcm9sZSByZWNlaXZlcyBleGFjdGx5IHRoZSBzZWNyZXQtc2NvcGVkXG4gICAqIHJvdGF0aW9uIGFjdGlvbnMsIHRoZSBzZWNyZXQncyBjdXN0b21lci1tYW5hZ2VkIGtleSAod2hlbiBpdCBoYXMgb25lKSwgYW5kXG4gICAqIGBzZWNyZXRzbWFuYWdlcjpHZXRSYW5kb21QYXNzd29yZGAuXG4gICAqL1xuICByZWFkb25seSByb3RhdGlvbkZ1bmN0aW9uOiBsYW1iZGEuSUZ1bmN0aW9uO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIHRoaXMgY29uc3RydWN0IGNyZWF0ZXMgdGhlIGBBV1M6OlNlY3JldHNNYW5hZ2VyOjpSb3RhdGlvblNjaGVkdWxlYFxuICAgKiB0aGF0IHR1cm5zIHJvdGF0aW9uIG9uLlxuICAgKlxuICAgKiAqKlRoaXMgaXMgYSBzYWZldHkgZ2F0ZSBhbmQgaXQgZGVmYXVsdHMgdG8gYGZhbHNlYC4qKiBTZWNyZXRzIE1hbmFnZXIgc3RhcnRzXG4gICAqIHJvdGF0aW5nIHRoZSBtb21lbnQgYSByb3RhdGlvbiBzY2hlZHVsZSBleGlzdHMsIGFuZCBgUm90YXRlSW1tZWRpYXRlbHlPblVwZGF0ZWBcbiAgICogZGVmYXVsdHMgdG8gYHRydWVgLCBzbyBjcmVhdGluZyB0aGUgc2NoZWR1bGUgY2FuIHJvdGF0ZSB0aGUgc2VjcmV0IHdpdGhpblxuICAgKiBtaW51dGVzIG9mIHRoZSBzdGFjayB1cGRhdGUuIERlcGxveSB0aGUgcm90YXRpb24gTGFtYmRhLCBhbmQgZXZlcnkgcmVhZGVyXG4gICAqIHRoYXQgbXVzdCBzdGlsbCBhY2NlcHQgdGhlIG91dGdvaW5nIGFuZCBpbmNvbWluZyB2YWx1ZSBhdCB0aGUgc2FtZSB0aW1lXG4gICAqIChhbiBvdmVybGFwLWNhcGFibGUgcmVhZGVyKSwgdG8gdGhlIGxhYiBmaXJzdCwgcHJvdmUgdGhlIHJvdGF0aW9uIHRoZXJlLCBhbmRcbiAgICogb25seSB0aGVuIHNldCBgZW5hYmxlZDogdHJ1ZWAuXG4gICAqXG4gICAqIFRoZSBJQU0gZ3JhbnRzIGFuZCB0aGUgTGFtYmRhIGludm9rZSBwZXJtaXNzaW9uIGFyZSBjcmVhdGVkIGVpdGhlciB3YXksIHNvXG4gICAqIHR1cm5pbmcgcm90YXRpb24gb24gaXMgZXhhY3RseSBvbmUgYWRkaXRpdmUgY2hhbmdlOiB0aGUgc2NoZWR1bGUgaXRzZWxmLlxuICAgKlxuICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgKi9cbiAgcmVhZG9ubHkgZW5hYmxlZD86IGJvb2xlYW47XG5cbiAgLyoqXG4gICAqIFRoZSBudW1iZXIgb2YgZGF5cyBiZXR3ZWVuIGF1dG9tYXRpYyByb3RhdGlvbnMuXG4gICAqXG4gICAqIEV4YWN0bHkgb25lIG9mIGBhdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzYCBhbmQgYHNjaGVkdWxlRXhwcmVzc2lvbmAgaXMgcmVxdWlyZWQuXG4gICAqIE11c3QgYmUgYW4gaW50ZWdlciBmcm9tIDEgdG8gMTAwMDogQVdTIGFjY2VwdHMgYXQgbW9zdCAxMDAwIGRheXMsIHNvIGEgbG9uZ2VyXG4gICAqIGludGVydmFsIGNhbm5vdCBiZSBkZXBsb3llZCBhbmQgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMuXG4gICAqL1xuICByZWFkb25seSBhdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzPzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBBIFNlY3JldHMgTWFuYWdlciBgcmF0ZSguLi4pYCBvciBgY3JvbiguLi4pYCBleHByZXNzaW9uIChVVEMpIHRoYXQgZGVmaW5lc1xuICAgKiB0aGUgcm90YXRpb24gc2NoZWR1bGUsIGZvciBleGFtcGxlIGByYXRlKDcgZGF5cylgIG9yIGBjcm9uKDAgMiA/ICogTU9OICopYC5cbiAgICpcbiAgICogRXhhY3RseSBvbmUgb2YgYGF1dG9tYXRpY2FsbHlBZnRlckRheXNgIGFuZCBgc2NoZWR1bGVFeHByZXNzaW9uYCBpcyByZXF1aXJlZC5cbiAgICogQSBgcmF0ZSgpYCBpbnRlcnZhbCBtYXkgYmUgYXMgc2hvcnQgYXMgZm91ciBob3Vycy4gVGhlIGV4cHJlc3Npb24gaXMgdmFsaWRhdGVkXG4gICAqIGFzIGEgYHJhdGUoLi4uKWAvYGNyb24oLi4uKWAgc2hhcGUgYXQgc3ludGhlc2lzOyB0aGUgd2luZG93IGl0IG5hbWVzIGlzXG4gICAqIGVuZm9yY2VkIGJ5IFNlY3JldHMgTWFuYWdlci5cbiAgICovXG4gIHJlYWRvbmx5IHNjaGVkdWxlRXhwcmVzc2lvbj86IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIGxlbmd0aCBvZiB0aGUgcm90YXRpb24gd2luZG93LCB3cml0dGVuIGluIGhvdXJzLCBmb3IgZXhhbXBsZSBgM2hgLlxuICAgKlxuICAgKiBPbmx5IHZhbGlkIHdpdGggYHNjaGVkdWxlRXhwcmVzc2lvbmA6IENsb3VkRm9ybWF0aW9uJ3MgYER1cmF0aW9uYCBkZXNjcmliZXNcbiAgICogdGhlIHdpbmRvdyBhIGBTY2hlZHVsZUV4cHJlc3Npb25gIG9wZW5zLCBhbmQgYSB3aW5kb3cgb24gYW5cbiAgICogYGF1dG9tYXRpY2FsbHlBZnRlckRheXNgIHNjaGVkdWxlIGlzIG5vdCBhIHNoYXBlIEFXUyBob25vdXJzIOKAlCByZWZ1c2luZyBpdFxuICAgKiBoZXJlIGlzIGJldHRlciB0aGFuIHN5bnRoZXNpemluZyBhIHByb3BlcnR5IHRoZSBzZXJ2aWNlIGlnbm9yZXMuIFRoZSB3aW5kb3dcbiAgICogbXVzdCBub3QgZXh0ZW5kIGludG8gdGhlIG5leHQgVVRDIGRheSwgc28gdGhlIGFjY2VwdGVkIHJhbmdlIGlzIGAxaGAgdG8gYDI0aGAuXG4gICAqL1xuICByZWFkb25seSByb3RhdGlvbldpbmRvd0R1cmF0aW9uPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIFNlY3JldHMgTWFuYWdlciByb3RhdGVzIHRoZSBzZWNyZXQgaW1tZWRpYXRlbHkgd2hlbiB0aGUgcm90YXRpb25cbiAgICogc2NoZWR1bGUgaXMgY3JlYXRlZCBvciB1cGRhdGVkLCBvciB3YWl0cyBmb3IgdGhlIG5leHQgc2NoZWR1bGVkIHdpbmRvdy5cbiAgICpcbiAgICogTGVmdCB1bnNldCwgd2hpY2ggaXMgQ2xvdWRGb3JtYXRpb24ncyBkZWZhdWx0IG9mIGB0cnVlYDogdGhlIHN0YWNrIHRoYXQgdHVybnNcbiAgICogcm90YXRpb24gb24gcm90YXRlcyB0aGUgc2VjcmV0IGF0IHRoYXQgbW9tZW50LiBUaGF0IGRlZmF1bHQgaXMgd2h5IGBlbmFibGVkYFxuICAgKiBkZWZhdWx0cyB0byBgZmFsc2VgIOKAlCBzZXQgYGVuYWJsZWQ6IHRydWVgIG9ubHkgb25jZSB0aGUgcm90YXRpb24gTGFtYmRhIGFuZFxuICAgKiB0aGUgb3ZlcmxhcC1jYXBhYmxlIHJlYWRlcnMgYXJlIGRlcGxveWVkIGFuZCBwcm92ZW4uIFNldCB0aGlzIHRvIGBmYWxzZWAgdG9cbiAgICogaGF2ZSBTZWNyZXRzIE1hbmFnZXIgcnVuIG9ubHkgdGhlIGB0ZXN0U2VjcmV0YCBzdGVwIHdoZW4gdGhlIHNjaGVkdWxlIGlzXG4gICAqIHVwZGF0ZWQuXG4gICAqXG4gICAqIEBkZWZhdWx0IC0gQ2xvdWRGb3JtYXRpb24ncyBkZWZhdWx0LCBgdHJ1ZWBcbiAgICovXG4gIHJlYWRvbmx5IHJvdGF0ZUltbWVkaWF0ZWx5T25VcGRhdGU/OiBib29sZWFuO1xufVxuXG4vKipcbiAqIFJ1bnMgb25lIEFXUyBTZWNyZXRzIE1hbmFnZXIgcm90YXRpb24gZm9yIGEgc2VjcmV0LCB3aXRoIHRoZSBsZWFzdC1wcml2aWxlZ2VcbiAqIHdpcmluZyBpdCBuZWVkcyBhbmQgYSBzY2hlZHVsZSB0aGF0IHN0YXlzIG9mZiB1bnRpbCB0aGUgY29uc3VtZXIgYXNrcyBmb3IgaXQuXG4gKlxuICogQXBwVGhlb3J5IG93bnMgdGhlIGV4ZWN1dGlvbiBhbmQgc2NoZWR1bGUgd2lyaW5nOyB0aGUgY29uc3VtZXIgb3ducyB0aGVcbiAqIGVudmVsb3BlLiBUaGUgcm90YXRpb24gTGFtYmRhIGlzIHRoZSBjb25zdW1lcidzIG93biBmdW5jdGlvbiDigJQgaXQgaXMgdGhlIG9ubHlcbiAqIGNvZGUgdGhhdCBrbm93cyB3aGV0aGVyIHRoZSBzZWNyZXQgaG9sZHMgYSBwYXNzd29yZCwgYSB0b2tlbiwgb3IgYSBrZXkgcGFpcixcbiAqIGFuZCB3aGVyZSB0aGUgb3V0Z29pbmcgYW5kIGluY29taW5nIHZhbHVlIGFyZSB1c2VkLiBUaGlzIGNvbnN0cnVjdFxuICogZGVsaWJlcmF0ZWx5IGNhcnJpZXMgbm8gZW52ZWxvcGUgbG9naWMgYW5kIG5vIHNlY3JldC1mb3JtYXQga25vd2xlZGdlOiBpdFxuICogd2lyZXMgdGhlIExhbWJkYSdzIHJvbGUsIHRoZSBMYW1iZGEncyByZXNvdXJjZSBwb2xpY3ksIHRoZSBzZWNyZXQnc1xuICogY3VzdG9tZXItbWFuYWdlZCBrZXksIGFuZCB0aGUgYEFXUzo6U2VjcmV0c01hbmFnZXI6OlJvdGF0aW9uU2NoZWR1bGVgLlxuICpcbiAqIFdoYXQgdGhlIGNvbnN0cnVjdCBjcmVhdGVzOlxuICpcbiAqIC0gVGhlIHJvdGF0aW9uIExhbWJkYSdzIHJvbGUgcG9saWN5OiBleGFjdGx5IGBEZXNjcmliZVNlY3JldGAsXG4gKiAgIGBHZXRTZWNyZXRWYWx1ZWAsIGBQdXRTZWNyZXRWYWx1ZWAgYW5kIGBVcGRhdGVTZWNyZXRWZXJzaW9uU3RhZ2VgIG9uIHRoaXNcbiAqICAgc2VjcmV0J3MgQVJOLCBwbHVzIGBHZXRSYW5kb21QYXNzd29yZGAgb24gYCpgICh0aGUgb25lIFNlY3JldHMgTWFuYWdlciBhY3Rpb25cbiAqICAgSUFNIGdpdmVzIG5vIHJlc291cmNlLWxldmVsIHBlcm1pc3Npb24gdG8pLlxuICogLSBUaGUgc2VjcmV0J3MgY3VzdG9tZXItbWFuYWdlZCBLTVMga2V5LCB3aGVuIHRoZSBzZWNyZXQgaGFzIG9uZTogZW5jcnlwdCBhbmRcbiAqICAgZGVjcnlwdCBncmFudGVkIHRvIHRoZSByb3RhdGlvbiBMYW1iZGEncyByb2xlIHRocm91Z2hcbiAqICAgYHNlY3JldHNtYW5hZ2VyLjxyZWdpb24+LmFtYXpvbmF3cy5jb21gLCB3aGljaCBpcyBob3cgU2VjcmV0cyBNYW5hZ2VyXG4gKiAgIHJlLWVuY3J5cHRzIHRoZSB2YWx1ZSBhbmQgaG93IHRoZSByb3RhdGlvbiBMYW1iZGEgcmVhZHMgaXQuXG4gKiAtIFRoZSBMYW1iZGEgcmVzb3VyY2UgcG9saWN5OiBgbGFtYmRhOkludm9rZUZ1bmN0aW9uYCBmb3JcbiAqICAgYHNlY3JldHNtYW5hZ2VyLmFtYXpvbmF3cy5jb21gLCBjb25kaXRpb25lZCBvbiB0aGlzIGFjY291bnQgYW5kIG9uIHRoaXNcbiAqICAgc2VjcmV0J3MgQVJOLCBzbyBubyBvdGhlciBhY2NvdW50J3MgU2VjcmV0cyBNYW5hZ2VyIGFuZCBubyBvdGhlciBzZWNyZXQgY2FuXG4gKiAgIGludm9rZSB0aGUgZnVuY3Rpb24uXG4gKiAtIFRoZSByb3RhdGlvbiBzY2hlZHVsZSDigJQgb25seSB3aGVuIGBlbmFibGVkYCBpcyBgdHJ1ZWAg4oCUIGRlcGVuZGluZyBvbiB0aGF0XG4gKiAgIHJlc291cmNlIHBvbGljeSBzbyB0aGUgcGVybWlzc2lvbiBleGlzdHMgYmVmb3JlIFNlY3JldHMgTWFuYWdlciBjYW4gY2FsbC5cbiAqXG4gKiBAZXhhbXBsZVxuICogY29uc3Qgcm90YXRpb24gPSBuZXcgQXBwVGhlb3J5U2VjcmV0Um90YXRpb24odGhpcywgXCJTZWNyZXRSb3RhdGlvblwiLCB7XG4gKiAgIHNlY3JldCxcbiAqICAgcm90YXRpb25GdW5jdGlvbjogcm90YXRpb25MYW1iZGEsXG4gKiAgIGF1dG9tYXRpY2FsbHlBZnRlckRheXM6IDMwLFxuICogfSk7XG4gKiAvLyAuLi4gZGVwbG95LCBwcm92ZSB0aGUgcm90YXRpb24gaW4gdGhlIGxhYiwgdGhlbiBmbGlwIHRoZSBnYXRlOlxuICogLy8gZW5hYmxlZDogdHJ1ZVxuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5U2VjcmV0Um90YXRpb24gZXh0ZW5kcyBDb25zdHJ1Y3Qge1xuICAvKipcbiAgICogV2hldGhlciB0aGlzIGNvbnN0cnVjdCBjcmVhdGVkIGEgcm90YXRpb24gc2NoZWR1bGUuIEFsd2F5cyB0aGUgZWZmZWN0aXZlXG4gICAqIHZhbHVlIG9mIGBwcm9wcy5lbmFibGVkYCwgd2hpY2ggZGVmYXVsdHMgdG8gYGZhbHNlYC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBlbmFibGVkOiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBUaGUgcm90YXRpb24gc2NoZWR1bGUsIG9yIGB1bmRlZmluZWRgIHdoZW4gYGVuYWJsZWRgIGlzIGBmYWxzZWAuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgc2NoZWR1bGU/OiBzZWNyZXRzbWFuYWdlci5DZm5Sb3RhdGlvblNjaGVkdWxlO1xuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlTZWNyZXRSb3RhdGlvblByb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIC8vIFRoZSBzY2hlZHVsZSdzIHJ1bGVzIGFyZSB2YWxpZGF0ZWQgd2hldGhlciBvciBub3Qgcm90YXRpb24gaXMgZW5hYmxlZDogYVxuICAgIC8vIGhhbGYtY29uZmlndXJlZCByb3RhdGlvbiBpcyByZWZ1c2VkIHdoaWxlIHRoZSBnYXRlIGlzIHN0aWxsIGNsb3NlZCwgbm90XG4gICAgLy8gb24gdGhlIHN0YWNrIHVwZGF0ZSB0aGF0IHR1cm5zIHJvdGF0aW9uIG9uLlxuICAgIGNvbnN0IHJvdGF0aW9uUnVsZXMgPSByZXNvbHZlUm90YXRpb25SdWxlcyhwcm9wcyk7XG4gICAgY29uc3QgaW52b2tlUGVybWlzc2lvbiA9IGdyYW50Um90YXRpb25BY2Nlc3ModGhpcywgcHJvcHMpO1xuXG4gICAgY29uc3QgZW5hYmxlZCA9IHByb3BzLmVuYWJsZWQgPT09IHRydWU7XG4gICAgdGhpcy5lbmFibGVkID0gZW5hYmxlZDtcbiAgICBpZiAoIWVuYWJsZWQpIHtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCBzY2hlZHVsZSA9IG5ldyBzZWNyZXRzbWFuYWdlci5DZm5Sb3RhdGlvblNjaGVkdWxlKHRoaXMsIFwiU2NoZWR1bGVcIiwge1xuICAgICAgc2VjcmV0SWQ6IHByb3BzLnNlY3JldC5zZWNyZXRBcm4sXG4gICAgICByb3RhdGlvbkxhbWJkYUFybjogcHJvcHMucm90YXRpb25GdW5jdGlvbi5mdW5jdGlvbkFybixcbiAgICAgIHJvdGF0aW9uUnVsZXMsXG4gICAgICByb3RhdGVJbW1lZGlhdGVseU9uVXBkYXRlOiBwcm9wcy5yb3RhdGVJbW1lZGlhdGVseU9uVXBkYXRlLFxuICAgIH0pO1xuICAgIC8vIFRoZSBMYW1iZGEgcmVzb3VyY2UgcG9saWN5IGlzIGEgc2VwYXJhdGUgQ2xvdWRGb3JtYXRpb24gcmVzb3VyY2U6IHdpdGhvdXRcbiAgICAvLyB0aGlzIGRlcGVuZGVuY3kgdGhlIHNjaGVkdWxlIGNhbiBiZSBjcmVhdGVkIGZpcnN0LCBhbmQgdGhlIHJvdGF0aW9uXG4gICAgLy8gU2VjcmV0cyBNYW5hZ2VyIHN0YXJ0cyBvbiBjcmVhdGlvbiBpcyByZWZ1c2VkIGJ5IHRoZSBmdW5jdGlvbi5cbiAgICBzY2hlZHVsZS5ub2RlLmFkZERlcGVuZGVuY3koaW52b2tlUGVybWlzc2lvbik7XG4gICAgdGhpcy5zY2hlZHVsZSA9IHNjaGVkdWxlO1xuICB9XG59XG5cbi8qKlxuICogUmVzb2x2ZXMgdGhlIENsb3VkRm9ybWF0aW9uIGBSb3RhdGlvblJ1bGVzYCBmcm9tIHRoZSBtdXR1YWxseSBleGNsdXNpdmVcbiAqIHJvdGF0aW9uIGludGVydmFsIHByb3BzLCByZWZ1c2luZyBldmVyeSBzaGFwZSBBV1Mgd291bGQgcmVmdXNlIG9yIGlnbm9yZS5cbiAqL1xuZnVuY3Rpb24gcmVzb2x2ZVJvdGF0aW9uUnVsZXMoXG4gIHByb3BzOiBBcHBUaGVvcnlTZWNyZXRSb3RhdGlvblByb3BzLFxuKTogc2VjcmV0c21hbmFnZXIuQ2ZuUm90YXRpb25TY2hlZHVsZS5Sb3RhdGlvblJ1bGVzUHJvcGVydHkge1xuICBjb25zdCBkYXlzID0gcHJvcHMuYXV0b21hdGljYWxseUFmdGVyRGF5cztcbiAgY29uc3QgZXhwcmVzc2lvbiA9IHByb3BzLnNjaGVkdWxlRXhwcmVzc2lvbjtcbiAgY29uc3Qgd2luZG93ID0gcHJvcHMucm90YXRpb25XaW5kb3dEdXJhdGlvbjtcblxuICBpZiAoZGF5cyA9PT0gdW5kZWZpbmVkICYmIGV4cHJlc3Npb24gPT09IHVuZGVmaW5lZCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGAke0NPTlNUUlVDVF9OQU1FfTogZXhhY3RseSBvbmUgb2YgYXV0b21hdGljYWxseUFmdGVyRGF5cyBvciBzY2hlZHVsZUV4cHJlc3Npb24gaXMgcmVxdWlyZWQ7IGAgK1xuICAgICAgICBcIm5laXRoZXIgd2FzIHByb3ZpZGVkLCBzbyB0aGUgcm90YXRpb24gd291bGQgaGF2ZSBubyBzY2hlZHVsZVwiLFxuICAgICk7XG4gIH1cbiAgaWYgKGRheXMgIT09IHVuZGVmaW5lZCAmJiBleHByZXNzaW9uICE9PSB1bmRlZmluZWQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgJHtDT05TVFJVQ1RfTkFNRX06IGF1dG9tYXRpY2FsbHlBZnRlckRheXMgYW5kIHNjaGVkdWxlRXhwcmVzc2lvbiBhcmUgbXV0dWFsbHkgZXhjbHVzaXZlIGAgK1xuICAgICAgICBgKHJlY2VpdmVkIGF1dG9tYXRpY2FsbHlBZnRlckRheXM9JHtkYXlzfSBhbmQgc2NoZWR1bGVFeHByZXNzaW9uPSR7SlNPTi5zdHJpbmdpZnkoZXhwcmVzc2lvbil9KTsgYCArXG4gICAgICAgIFwiU2VjcmV0cyBNYW5hZ2VyIGFjY2VwdHMgb25lIHJvdGF0aW9uIGludGVydmFsIHBlciBzZWNyZXRcIixcbiAgICApO1xuICB9XG5cbiAgaWYgKGRheXMgIT09IHVuZGVmaW5lZCkge1xuICAgIGlmICghTnVtYmVyLmlzSW50ZWdlcihkYXlzKSB8fCBkYXlzIDwgTUlOX0FVVE9NQVRJQ19BRlRFUl9EQVlTIHx8IGRheXMgPiBNQVhfQVVUT01BVElDX0FGVEVSX0RBWVMpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYCR7Q09OU1RSVUNUX05BTUV9OiBhdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzIG11c3QgYmUgYW4gaW50ZWdlciBmcm9tICR7TUlOX0FVVE9NQVRJQ19BRlRFUl9EQVlTfSB0byBgICtcbiAgICAgICAgICBgJHtNQVhfQVVUT01BVElDX0FGVEVSX0RBWVN9IGRheXMgKEFXUyBhY2NlcHRzIG5vIGludGVydmFsIGxvbmdlciB0aGFuIGAgK1xuICAgICAgICAgIGAke01BWF9BVVRPTUFUSUNfQUZURVJfREFZU30gZGF5cyk7IHJlY2VpdmVkICR7U3RyaW5nKGRheXMpfWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAod2luZG93ICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYCR7Q09OU1RSVUNUX05BTUV9OiByb3RhdGlvbldpbmRvd0R1cmF0aW9uIGlzIG9ubHkgdmFsaWQgd2l0aCBzY2hlZHVsZUV4cHJlc3Npb247IGAgK1xuICAgICAgICAgIGByZWNlaXZlZCByb3RhdGlvbldpbmRvd0R1cmF0aW9uPSR7SlNPTi5zdHJpbmdpZnkod2luZG93KX0gd2l0aCBhdXRvbWF0aWNhbGx5QWZ0ZXJEYXlzPSR7ZGF5c31gLFxuICAgICAgKTtcbiAgICB9XG4gICAgcmV0dXJuIHsgYXV0b21hdGljYWxseUFmdGVyRGF5czogZGF5cyB9O1xuICB9XG5cbiAgY29uc3Qgc2NoZWR1bGVFeHByZXNzaW9uID0gZXhwcmVzc2lvbiBhcyBzdHJpbmc7XG4gIGlmICh0eXBlb2Ygc2NoZWR1bGVFeHByZXNzaW9uICE9PSBcInN0cmluZ1wiIHx8ICFTQ0hFRFVMRV9FWFBSRVNTSU9OX1BBVFRFUk4udGVzdChzY2hlZHVsZUV4cHJlc3Npb24pKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYCR7Q09OU1RSVUNUX05BTUV9OiBzY2hlZHVsZUV4cHJlc3Npb24gbXVzdCBiZSBhIFNlY3JldHMgTWFuYWdlciByYXRlKC4uLikgb3IgY3JvbiguLi4pIGV4cHJlc3Npb24gYCArXG4gICAgICAgIGAoVVRDKSwgZm9yIGV4YW1wbGUgXCJyYXRlKDcgZGF5cylcIiBvciBcImNyb24oMCAyID8gKiBNT04gKilcIjsgcmVjZWl2ZWQgJHtKU09OLnN0cmluZ2lmeShleHByZXNzaW9uKX1gLFxuICAgICk7XG4gIH1cblxuICBpZiAod2luZG93ID09PSB1bmRlZmluZWQpIHtcbiAgICByZXR1cm4geyBzY2hlZHVsZUV4cHJlc3Npb24gfTtcbiAgfVxuXG4gIGNvbnN0IGhvdXJzID0gUk9UQVRJT05fV0lORE9XX1BBVFRFUk4uZXhlYyh3aW5kb3cpO1xuICBjb25zdCB3aW5kb3dIb3VycyA9IGhvdXJzID09PSBudWxsID8gTnVtYmVyLk5hTiA6IE51bWJlci5wYXJzZUludChob3Vyc1sxXSwgMTApO1xuICBpZiAoIU51bWJlci5pc0ludGVnZXIod2luZG93SG91cnMpIHx8IHdpbmRvd0hvdXJzIDwgMSB8fCB3aW5kb3dIb3VycyA+IE1BWF9ST1RBVElPTl9XSU5ET1dfSE9VUlMpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgJHtDT05TVFJVQ1RfTkFNRX06IHJvdGF0aW9uV2luZG93RHVyYXRpb24gbXVzdCBiZSAxIHRvICR7TUFYX1JPVEFUSU9OX1dJTkRPV19IT1VSU30gaG91cnMgd3JpdHRlbiBgICtcbiAgICAgICAgYGFzIFwiPGhvdXJzPmhcIiwgZm9yIGV4YW1wbGUgXCIzaFwiIChhIHJvdGF0aW9uIHdpbmRvdyBjYW5ub3QgZXh0ZW5kIGludG8gdGhlIG5leHQgVVRDIGRheSk7IGAgK1xuICAgICAgICBgcmVjZWl2ZWQgJHtKU09OLnN0cmluZ2lmeSh3aW5kb3cpfWAsXG4gICAgKTtcbiAgfVxuXG4gIHJldHVybiB7IHNjaGVkdWxlRXhwcmVzc2lvbiwgZHVyYXRpb246IHdpbmRvdyB9O1xufVxuXG4vKipcbiAqIEdyYW50cyB0aGUgcm90YXRpb24gTGFtYmRhIGV4YWN0bHkgd2hhdCByb3RhdGluZyB0aGlzIG9uZSBzZWNyZXQgbmVlZHMsIGFuZFxuICogYXR0YWNoZXMgdGhlIHJlc291cmNlIHBvbGljeSBTZWNyZXRzIE1hbmFnZXIgaW52b2tlcyBpdCB0aHJvdWdoLlxuICpcbiAqIFJldHVybnMgdGhlIExhbWJkYSBwZXJtaXNzaW9uIGNvbnN0cnVjdCBzbyB0aGUgc2NoZWR1bGUgY2FuIGRlcGVuZCBvbiBpdC5cbiAqL1xuZnVuY3Rpb24gZ3JhbnRSb3RhdGlvbkFjY2VzcyhzY29wZTogQ29uc3RydWN0LCBwcm9wczogQXBwVGhlb3J5U2VjcmV0Um90YXRpb25Qcm9wcyk6IENvbnN0cnVjdCB7XG4gIGNvbnN0IHNlY3JldCA9IHByb3BzLnNlY3JldDtcbiAgY29uc3Qgcm90YXRpb25GdW5jdGlvbiA9IHByb3BzLnJvdGF0aW9uRnVuY3Rpb247XG4gIGNvbnN0IHJlZ2lvbiA9IFN0YWNrLm9mKHNjb3BlKS5yZWdpb247XG5cbiAgLy8gQSBjdXN0b21lci1tYW5hZ2VkIGtleSBpcyB1c2VkIHR3aWNlIGR1cmluZyBhIHJvdGF0aW9uOiBTZWNyZXRzIE1hbmFnZXJcbiAgLy8gZGVjcnlwdHMgdGhlIHN0b3JlZCB2YWx1ZSBzbyB0aGUgTGFtYmRhIGNhbiByZWFkIGl0LCBhbmQgZW5jcnlwdHMgdGhlIHZhbHVlXG4gIC8vIHRoZSBMYW1iZGEgc3RhZ2VkLiBBV1MgZ3JhbnRzIGJvdGggdGhyb3VnaCB0aGUgc2VydmljZSBwcmluY2lwYWwsIG5vdCB0byB0aGVcbiAgLy8gTGFtYmRhIGRpcmVjdGx5LCBzbyB0aGUga2V5IHBvbGljeSBhbGxvd3Mgb25seSBjYWxscyBtYWRlIG9uIFNlY3JldHNcbiAgLy8gTWFuYWdlcidzIGJlaGFsZiDigJQgdGhlIHNhbWUgZ3JhbnQgYGF3cy1jZGstbGliYCdzIGBSb3RhdGlvblNjaGVkdWxlYCBtYWtlc1xuICAvLyAoYGF3cy1zZWNyZXRzbWFuYWdlci9saWIvcm90YXRpb24tc2NoZWR1bGUuanNgKS5cbiAgY29uc3QgZW5jcnlwdGlvbktleSA9IHNlY3JldC5lbmNyeXB0aW9uS2V5O1xuICBpZiAoZW5jcnlwdGlvbktleSAhPT0gdW5kZWZpbmVkKSB7XG4gICAgZW5jcnlwdGlvbktleS5ncmFudEVuY3J5cHREZWNyeXB0KFxuICAgICAgbmV3IGttcy5WaWFTZXJ2aWNlUHJpbmNpcGFsKFxuICAgICAgICBgc2VjcmV0c21hbmFnZXIuJHtyZWdpb259LmFtYXpvbmF3cy5jb21gLFxuICAgICAgICByb3RhdGlvbkZ1bmN0aW9uLmdyYW50UHJpbmNpcGFsLFxuICAgICAgKSxcbiAgICApO1xuICB9XG5cbiAgcm90YXRpb25GdW5jdGlvbi5hZGRUb1JvbGVQb2xpY3koXG4gICAgbmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgYWN0aW9uczogWy4uLlJPVEFUSU9OX0FDVElPTlNdLFxuICAgICAgcmVzb3VyY2VzOiBbc2VjcmV0U2NvcGVkQXJuKHNlY3JldCldLFxuICAgIH0pLFxuICApO1xuICByb3RhdGlvbkZ1bmN0aW9uLmFkZFRvUm9sZVBvbGljeShcbiAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICBhY3Rpb25zOiBbUkFORE9NX1BBU1NXT1JEX0FDVElPTl0sXG4gICAgICByZXNvdXJjZXM6IFtcIipcIl0sXG4gICAgfSksXG4gICk7XG5cbiAgY29uc3QgcGVybWlzc2lvbklkID0gXCJTZWNyZXRzTWFuYWdlckludm9rZVBlcm1pc3Npb25cIjtcbiAgcm90YXRpb25GdW5jdGlvbi5hZGRQZXJtaXNzaW9uKHBlcm1pc3Npb25JZCwge1xuICAgIHByaW5jaXBhbDogbmV3IGlhbS5TZXJ2aWNlUHJpbmNpcGFsKFNFQ1JFVFNfTUFOQUdFUl9QUklOQ0lQQUwpLFxuICAgIGFjdGlvbjogXCJsYW1iZGE6SW52b2tlRnVuY3Rpb25cIixcbiAgICAvLyBUaGUgc2VydmljZSBwcmluY2lwYWwgaXMgdGhlIHNhbWUgaW4gZXZlcnkgYWNjb3VudCBhbmQgZXZlcnkgc2VjcmV0LCBzb1xuICAgIC8vIHdpdGhvdXQgdGhlc2UgY29uZGl0aW9ucyBhbnkgYWNjb3VudCdzIFNlY3JldHMgTWFuYWdlciBjb3VsZCBpbnZva2UgdGhpc1xuICAgIC8vIGZ1bmN0aW9uIGdpdmVuIGl0cyBBUk4gKGEgY29uZnVzZWQgZGVwdXR5KS4gYGF3czpTb3VyY2VBY2NvdW50YCBhbmRcbiAgICAvLyBgYXdzOlNvdXJjZUFybmAgYXJlIHRoZSBrZXlzIFNlY3JldHMgTWFuYWdlciBzZW5kcyB3aGVuIGl0IGNhbGxzIHRoZVxuICAgIC8vIHJvdGF0aW9uIGZ1bmN0aW9uLCBzbyBwaW5uaW5nIGJvdGgga2VlcHMgZXhhY3RseSB0aGlzIGFjY291bnQncyBTZWNyZXRzXG4gICAgLy8gTWFuYWdlciByb3RhdGluZyBleGFjdGx5IHRoaXMgc2VjcmV0LlxuICAgIHNvdXJjZUFjY291bnQ6IFN0YWNrLm9mKHNjb3BlKS5hY2NvdW50LFxuICAgIHNvdXJjZUFybjogc2VjcmV0LnNlY3JldEFybixcbiAgICAvLyBUaGUgcGVybWlzc2lvbiBiZWxvbmdzIHRvIHRoaXMgY29uc3RydWN0LCBub3QgdG8gdGhlIGZ1bmN0aW9uLCBzbyB0d29cbiAgICAvLyByb3RhdGlvbnMgc2hhcmluZyBvbmUgcm90YXRpb24gZnVuY3Rpb24gY2Fubm90IGNvbGxpZGUgb24gdGhlIHN0YXRlbWVudCBpZC5cbiAgICBzY29wZSxcbiAgfSk7XG5cbiAgY29uc3QgcGVybWlzc2lvbiA9IHNjb3BlLm5vZGUudHJ5RmluZENoaWxkKHBlcm1pc3Npb25JZCk7XG4gIGlmIChwZXJtaXNzaW9uID09PSB1bmRlZmluZWQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgJHtDT05TVFJVQ1RfTkFNRX06ICR7cm90YXRpb25GdW5jdGlvbi5ub2RlLnBhdGh9IGNhbm5vdCBjYXJyeSBhIExhbWJkYSByZXNvdXJjZSBwb2xpY3kgYCArXG4gICAgICAgIGAoaXRzIHJlZ2lvbiBvciBhY2NvdW50IGRpZmZlcnMgZnJvbSAke1N0YWNrLm9mKHNjb3BlKS5zdGFja05hbWV9LCBvciBpdCBpcyBhbiBpbXBvcnRlZCBgICtcbiAgICAgICAgXCJmdW5jdGlvbiksIHNvIFNlY3JldHMgTWFuYWdlciBjYW5ub3QgYmUgYWxsb3dlZCB0byBpbnZva2UgaXQ7IHBhc3MgYSByb3RhdGlvbiBmdW5jdGlvbiBcIiArXG4gICAgICAgIFwiZGVmaW5lZCBpbiB0aGlzIHN0YWNrXCIsXG4gICAgKTtcbiAgfVxuXG4gIHJldHVybiBwZXJtaXNzaW9uO1xufVxuXG4vKipcbiAqIFRoZSBBUk4gdGhlIHJvdGF0aW9uIGFjdGlvbnMgYXJlIHNjb3BlZCB0by5cbiAqXG4gKiBBIHNlY3JldCBjcmVhdGVkIGluIHRoaXMgc3RhY2sga25vd3MgaXRzIGNvbXBsZXRlIEFSTi4gQSBzZWNyZXQgaW1wb3J0ZWQgYnlcbiAqIG5hbWUgb3IgYnkgcGFydGlhbCBBUk4gZG9lcyBub3QgY2FycnkgdGhlIHNpeCByYW5kb20gY2hhcmFjdGVycyBBV1MgYXBwZW5kcyxcbiAqIHNvIHRoZSBzdGF0ZW1lbnQgbmFtZXMgdGhhdCBvbmUgc2VjcmV0J3MgQVJOIHByZWZpeCB3aXRoIHRoZSBzdWZmaXggd2lsZGNhcmRlZFxuICog4oCUIHRoZSBzYW1lIG5hcnJvd2luZyBgYXdzLWNkay1saWJgJ3MgYFJvdGF0aW9uU2NoZWR1bGVgIGFwcGxpZXMuIEl0IG5ldmVyXG4gKiB3aWRlbnMgdG8gYCpgLlxuICovXG5mdW5jdGlvbiBzZWNyZXRTY29wZWRBcm4oc2VjcmV0OiBzZWNyZXRzbWFuYWdlci5JU2VjcmV0KTogc3RyaW5nIHtcbiAgY29uc3QgZnVsbEFybiA9IHNlY3JldC5zZWNyZXRGdWxsQXJuO1xuICBpZiAoZnVsbEFybiAhPT0gdW5kZWZpbmVkKSB7XG4gICAgcmV0dXJuIGZ1bGxBcm47XG4gIH1cbiAgcmV0dXJuIGAke3NlY3JldC5zZWNyZXRBcm59LT8/Pz8/P2A7XG59XG4iXX0=