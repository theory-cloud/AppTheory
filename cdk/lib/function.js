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
exports.AppTheoryFunction = exports.AppTheoryLambdaTrafficShiftType = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const codedeploy = __importStar(require("aws-cdk-lib/aws-codedeploy"));
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const lambda = __importStar(require("aws-cdk-lib/aws-lambda"));
const logs = __importStar(require("aws-cdk-lib/aws-logs"));
const constructs_1 = require("constructs");
const logical_name_1 = require("./private/logical-name");
const refuse_explicit_name_1 = require("./private/refuse-explicit-name");
/**
 * Traffic shifting mode for AppTheory-managed Lambda aliases.
 */
var AppTheoryLambdaTrafficShiftType;
(function (AppTheoryLambdaTrafficShiftType) {
    /**
     * Shift all traffic to the new version at once.
     */
    AppTheoryLambdaTrafficShiftType["ALL_AT_ONCE"] = "ALL_AT_ONCE";
    /**
     * Shift one canary increment, wait, then shift the remaining traffic.
     */
    AppTheoryLambdaTrafficShiftType["CANARY"] = "CANARY";
    /**
     * Shift traffic in equal linear increments.
     */
    AppTheoryLambdaTrafficShiftType["LINEAR"] = "LINEAR";
})(AppTheoryLambdaTrafficShiftType || (exports.AppTheoryLambdaTrafficShiftType = AppTheoryLambdaTrafficShiftType = {}));
class AppTheoryFunction extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryFunction", version: "7.12.0-rc.1" };
    fn;
    logGroup;
    alias;
    deploymentGroup;
    constructor(scope, id, props) {
        super(scope, id);
        const { alias, roleName, namingContext, logicalName, ...inputLambdaProps } = props;
        const lambdaProps = { ...inputLambdaProps };
        const logical = logicalName ?? (namingContext ? (0, logical_name_1.defaultLogicalName)(this) : undefined);
        if (lambdaProps.role && roleName !== undefined) {
            throw new Error("AppTheoryFunction cannot honor props.roleName when props.role supplies the execution role; omit props.role or configure its name where that role is created");
        }
        (0, refuse_explicit_name_1.refuseExplicitName)(namingContext, "AppTheoryFunction", "functionName", "lambda_function", logical, lambdaProps.functionName !== undefined);
        (0, refuse_explicit_name_1.refuseExplicitName)(namingContext, "AppTheoryFunction", "roleName", "iam_role", logical, roleName !== undefined);
        const logRetention = lambdaProps.logRetention ?? logs.RetentionDays.ONE_MONTH;
        const requestedLogRemovalPolicy = lambdaProps.logRemovalPolicy;
        if (lambdaProps.logGroup && requestedLogRemovalPolicy !== undefined) {
            throw new Error("AppTheoryFunction cannot honor props.logRemovalPolicy when props.logGroup supplies the log group; omit props.logRemovalPolicy or configure the removal policy where that log group is created");
        }
        delete lambdaProps.logRetention;
        delete lambdaProps.logRemovalPolicy;
        delete lambdaProps.logRetentionRetryOptions;
        delete lambdaProps.logRetentionRole;
        let effectiveRoleName = roleName;
        if (namingContext && logical) {
            const composed = namingContext.physicalName("lambda_function", logical);
            if (!composed.generated) {
                lambdaProps.functionName = composed.name;
            }
            if (!lambdaProps.role) {
                const role = namingContext.physicalName("iam_role", logical);
                effectiveRoleName = role.generated ? undefined : role.name;
            }
        }
        let boundLogGroup = lambdaProps.logGroup;
        // The `/aws/lambda/{name}` group AppTheory creates under the legacy logging
        // profile carries a name the context derives from the function name.
        let managedServiceLogGroup;
        let serviceLogGroupName;
        const standardLogging = namingContext?.standardLogging === true;
        if (standardLogging) {
            if (lambdaProps.logGroup) {
                throw new Error("AppTheoryFunction cannot combine props.logGroup with a standard logging profile; the profile owns the runtime log group");
            }
            if (!namingContext || !logical) {
                throw new Error("AppTheoryFunction standard logging requires a naming context and a logical name");
            }
            boundLogGroup = new logs.LogGroup(this, "RuntimeLogGroup", {
                logGroupName: namingContext.logGroupName(`logs/runtime/${logical}`),
                retention: namingContext.retentionDays,
                removalPolicy: aws_cdk_lib_1.RemovalPolicy.RETAIN,
            });
        }
        if (!boundLogGroup && !standardLogging && lambdaProps.functionName) {
            const serviceLogGroup = createManagedFunctionLogGroup(this, `/aws/lambda/${lambdaProps.functionName}`, logRetention, requestedLogRemovalPolicy ?? aws_cdk_lib_1.RemovalPolicy.RETAIN);
            boundLogGroup = serviceLogGroup;
            // The Lambda service keeps the runtime log group at `/aws/lambda/{function
            // name}`. The name is the context's, so contract section 11.4 makes the
            // group a declared resource: it is reserved like any other log group, and
            // two functions deriving one name collide on it too.
            managedServiceLogGroup = serviceLogGroup;
            serviceLogGroupName = `/aws/lambda/${String(lambdaProps.functionName)}`;
        }
        this.fn = new lambda.Function(this, "Function", {
            ...lambdaProps,
            logGroup: boundLogGroup,
            architecture: lambdaProps.architecture ?? lambda.Architecture.ARM_64,
            tracing: lambdaProps.tracing ?? lambda.Tracing.ACTIVE,
            memorySize: lambdaProps.memorySize ?? 256,
            timeout: lambdaProps.timeout ?? aws_cdk_lib_1.Duration.seconds(10),
        });
        if (effectiveRoleName !== undefined) {
            if (!aws_cdk_lib_1.Token.isUnresolved(effectiveRoleName)) {
                if (!effectiveRoleName.trim()) {
                    throw new Error("AppTheoryFunction roleName must not be empty");
                }
                if (effectiveRoleName.length > 64) {
                    throw new Error("AppTheoryFunction roleName must not exceed 64 characters");
                }
                if (!/^[\w+=,.@-]+$/.test(effectiveRoleName)) {
                    throw new Error("AppTheoryFunction roleName must match [\\w+=,.@-]+");
                }
            }
            const roleResource = this.fn.role?.node.defaultChild;
            if (!(roleResource instanceof iam.CfnRole)) {
                throw new Error(`AppTheoryFunction cannot apply the required stable roleName ${JSON.stringify(effectiveRoleName)} because the Lambda execution role's default child is not an AWS::IAM::Role`);
            }
            roleResource.addPropertyOverride("RoleName", effectiveRoleName);
        }
        if (boundLogGroup) {
            this.logGroup = boundLogGroup;
            if (standardLogging) {
                boundLogGroup.grantWrite(this.fn);
            }
        }
        else {
            // Anonymous Lambda physical names are generated by CloudFormation. Keep
            // the finite-retention log group, but require callers that need a
            // fail-safe existing-stack upgrade/adoption path to pass logGroup or a
            // concrete functionName so the Lambda L2 can bind the group up front.
            const logGroup = createManagedFunctionLogGroup(this, `/aws/lambda/${this.fn.functionName}`, logRetention, requestedLogRemovalPolicy ?? aws_cdk_lib_1.RemovalPolicy.RETAIN);
            this.logGroup = logGroup;
        }
        if (namingContext && logical) {
            // Contract section 11.4: every composed name is declared with the
            // CloudFormation resource that carries it, so synthesis refuses a
            // collision and emits the derived-name artifact.
            namingContext.declareName("lambda_function", logical, this.fn);
            if (!lambdaProps.role && this.fn.role) {
                namingContext.declareName("iam_role", logical, this.fn.role);
            }
            if (standardLogging && boundLogGroup) {
                namingContext.declareName("log_group", `logs/runtime/${logical}`, boundLogGroup);
            }
            if (managedServiceLogGroup !== undefined && serviceLogGroupName !== undefined) {
                namingContext.declareFixedName("log_group", serviceLogGroupName, managedServiceLogGroup);
            }
        }
        if (alias) {
            this.configureAlias(alias);
        }
    }
    configureAlias(options) {
        const aliasName = String(options.name ?? "live").trim();
        if (!aliasName) {
            throw new Error("AppTheoryFunction alias.name must not be empty");
        }
        const alias = new lambda.Alias(this, "Alias", {
            aliasName,
            version: this.fn.currentVersion,
            description: options.description,
            provisionedConcurrentExecutions: options.provisionedConcurrentExecutions,
        });
        this.alias = alias;
        if (options.deployment) {
            const deploymentGroup = new codedeploy.LambdaDeploymentGroup(this, "DeploymentGroup", {
                alias,
                deploymentConfig: deploymentConfigFor(this, options.deployment),
                alarms: options.deployment.alarms,
                preHook: options.deployment.preHook,
                postHook: options.deployment.postHook,
                autoRollback: options.deployment.autoRollback,
            });
            this.deploymentGroup = deploymentGroup;
        }
    }
}
exports.AppTheoryFunction = AppTheoryFunction;
function createManagedFunctionLogGroup(scope, logGroupName, retention, removalPolicy) {
    if (removalPolicy === aws_cdk_lib_1.RemovalPolicy.SNAPSHOT) {
        throw new Error("AppTheoryFunction cannot apply RemovalPolicy.SNAPSHOT because AWS::Logs::LogGroup does not support snapshot removal policies");
    }
    const logGroup = new logs.LogGroup(scope, "LogGroup", {
        logGroupName,
        retention,
    });
    const logGroupResource = logGroup.node.defaultChild;
    if (!(logGroupResource instanceof logs.CfnLogGroup)) {
        throw new Error(`AppTheoryFunction cannot apply logRemovalPolicy ${JSON.stringify(removalPolicy)} because the AppTheory-managed log group's default child is not an AWS::Logs::LogGroup`);
    }
    logGroupResource.applyRemovalPolicy(removalPolicy);
    return logGroup;
}
function deploymentConfigFor(scope, options) {
    const type = options.trafficShiftType ?? AppTheoryLambdaTrafficShiftType.CANARY;
    switch (type) {
        case AppTheoryLambdaTrafficShiftType.ALL_AT_ONCE:
            return codedeploy.LambdaDeploymentConfig.ALL_AT_ONCE;
        case AppTheoryLambdaTrafficShiftType.LINEAR:
            return new codedeploy.LambdaDeploymentConfig(scope, "LinearDeploymentConfig", {
                trafficRouting: codedeploy.TrafficRouting.timeBasedLinear({
                    percentage: normalizedPercentage(options.percentage),
                    interval: options.interval ?? aws_cdk_lib_1.Duration.minutes(1),
                }),
            });
        case AppTheoryLambdaTrafficShiftType.CANARY:
            return new codedeploy.LambdaDeploymentConfig(scope, "CanaryDeploymentConfig", {
                trafficRouting: codedeploy.TrafficRouting.timeBasedCanary({
                    percentage: normalizedPercentage(options.percentage),
                    interval: options.interval ?? aws_cdk_lib_1.Duration.minutes(5),
                }),
            });
        default:
            throw new Error(`AppTheoryFunction unsupported deployment type: ${String(type)}`);
    }
}
function normalizedPercentage(input) {
    const value = input ?? 10;
    if (!Number.isFinite(value) || value <= 0 || value >= 100) {
        throw new Error("AppTheoryFunction deployment percentage must be greater than 0 and less than 100");
    }
    return value;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZnVuY3Rpb24uanMiLCJzb3VyY2VzIjpbImZ1bmN0aW9uLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBNkQ7QUFFN0QsTUFBWSxVQUFVLHVEQUFtQztBQUN6RCxNQUFZLEdBQUcsZ0RBQTRCO0FBQzNDLE1BQVksTUFBTSxtREFBK0I7QUFDakQsTUFBWSxJQUFJLGlEQUE2QjtBQUM3QywyQ0FBdUM7QUFFdkMseURBQTREO0FBQzVELHlFQUFvRTtBQUdwRTs7R0FFRztBQUNILElBQVksK0JBZVg7QUFmRCxXQUFZLCtCQUErQjtJQUN6Qzs7T0FFRztJQUNILDhEQUEyQixDQUFBO0lBRTNCOztPQUVHO0lBQ0gsb0RBQWlCLENBQUE7SUFFakI7O09BRUc7SUFDSCxvREFBaUIsQ0FBQTtBQUNuQixDQUFDLEVBZlcsK0JBQStCLGFBQS9CLCtCQUErQixHQUEvQiwrQkFBK0IsUUFlMUM7QUFnSkQsdUJBQStCLFNBQVEsc0JBQVM7O0lBQzlCLEVBQUUsQ0FBa0I7SUFDcEIsUUFBUSxDQUFxQjtJQUM3QixLQUFLLENBQWdCO0lBQ3JCLGVBQWUsQ0FBb0M7SUFFbkUsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUE2QjtRQUNyRSxLQUFLLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBRWpCLE1BQU0sRUFBRSxLQUFLLEVBQUUsUUFBUSxFQUFFLGFBQWEsRUFBRSxXQUFXLEVBQUUsR0FBRyxnQkFBZ0IsRUFBRSxHQUFHLEtBQUssQ0FBQztRQUNuRixNQUFNLFdBQVcsR0FBeUIsRUFBRSxHQUFHLGdCQUFnQixFQUFFLENBQUM7UUFDbEUsTUFBTSxPQUFPLEdBQUcsV0FBVyxJQUFJLENBQUMsYUFBYSxDQUFDLENBQUMsQ0FBQyxJQUFBLGlDQUFrQixFQUFDLElBQUksQ0FBQyxDQUFDLENBQUMsQ0FBQyxTQUFTLENBQUMsQ0FBQztRQUN0RixJQUFJLFdBQVcsQ0FBQyxJQUFJLElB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SSxzQkFBUSxDQUFDLE9BQU8sQ0FBQyxDQUFDLENBQUM7aUJBQ2xELENBQUM7YUFDSCxDQUFDLENBQUM7UUFDTDtZQUNFLE1BQU0sSUFBSSxLQUFLLENBQUMsa0RBQWtELE1BQU0sQ0FBQyxJQUFJLENBQUMsRUFBRSxDQUFDLENBQUM7SUFDdEYsQ0FBQztBQUNILENBQUM7QUFFRCxTQUFTLG9CQUFvQixDQUFDLEtBQWM7SUFDMUMsTUFBTSxLQUFLLEdBQUcsS0FBSyxJQUFJLEVBQUUsQ0FBQztJQUMxQixJQUFJLENBQUMsTUFBTSxDQUFDLFFBQVEsQ0FBQyxLQUFLLENBQUMsSUFBSSxLQUFLLElBQUksQ0FBQyxJQUFJLEtBQUssSUFBSSxHQUFHLEVBQUUsQ0FBQztRQUMxRCxNQUFNLElBQUksS0FBSyxDQUFDLGtGQUFrRixDQUFDLENBQUM7SUFDdEcsQ0FBQztJQUNELE9BQU8sS0FBSyxDQUFDO0FBQ2YsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IER1cmF0aW9uLCBSZW1vdmFsUG9saWN5LCBUb2tlbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgY2xvdWR3YXRjaCBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWNsb3Vkd2F0Y2hcIjtcbmltcG9ydCAqIGFzIGNvZGVkZXBsb3kgZnJvbSBcImF3cy1jZGstbGliL2F3cy1jb2RlZGVwbG95XCI7XG5pbXBvcnQgKiBhcyBpYW0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1pYW1cIjtcbmltcG9ydCAqIGFzIGxhbWJkYSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxhbWJkYVwiO1xuaW1wb3J0ICogYXMgbG9ncyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxvZ3NcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbmltcG9ydCB7IGRlZmF1bHRMb2dpY2FsTmFtZSB9IGZyb20gXCIuL3ByaXZhdGUvbG9naWNhbC1uYW1lXCI7XG5pbXBvcnQgeyByZWZ1c2VFeHBsaWNpdE5hbWUgfSBmcm9tIFwiLi9wcml2YXRlL3JlZnVzZS1leHBsaWNpdC1uYW1lXCI7XG5pbXBvcnQgdHlwZSB7IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgfSBmcm9tIFwiLi9uYW1pbmctY29udGV4dFwiO1xuXG4vKipcbiAqIFRyYWZmaWMgc2hpZnRpbmcgbW9kZSBmb3IgQXBwVGhlb3J5LW1hbmFnZWQgTGFtYmRhIGFsaWFzZXMuXG4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeUxhbWJkYVRyYWZmaWNTaGlmdFR5cGUge1xuICAvKipcbiAgICogU2hpZnQgYWxsIHRyYWZmaWMgdG8gdGhlIG5ldyB2ZXJzaW9uIGF0IG9uY2UuXG4gICAqL1xuICBBTExfQVRfT05DRSA9IFwiQUxMX0FUX09OQ0VcIixcblxuICAvKipcbiAgICogU2hpZnQgb25lIGNhbmFyeSBpbmNyZW1lbnQsIHdhaXQsIHRoZW4gc2hpZnQgdGhlIHJlbWFpbmluZyB0cmFmZmljLlxuICAgKi9cbiAgQ0FOQVJZID0gXCJDQU5BUllcIixcblxuICAvKipcbiAgICogU2hpZnQgdHJhZmZpYyBpbiBlcXVhbCBsaW5lYXIgaW5jcmVtZW50cy5cbiAgICovXG4gIExJTkVBUiA9IFwiTElORUFSXCIsXG59XG5cbi8qKlxuICogQ29kZURlcGxveSBkZXBsb3ltZW50IHByZWZlcmVuY2VzIGZvciBhbiBBcHBUaGVvcnkgTGFtYmRhIGFsaWFzLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeUZ1bmN0aW9uRGVwbG95bWVudE9wdGlvbnMge1xuICAvKipcbiAgICogVHJhZmZpYyBzaGlmdGluZyBtb2RlLlxuICAgKiBAZGVmYXVsdCBBcHBUaGVvcnlMYW1iZGFUcmFmZmljU2hpZnRUeXBlLkNBTkFSWVxuICAgKi9cbiAgcmVhZG9ubHkgdHJhZmZpY1NoaWZ0VHlwZT86IEFwcFRoZW9yeUxhbWJkYVRyYWZmaWNTaGlmdFR5cGU7XG5cbiAgLyoqXG4gICAqIFBlcmNlbnRhZ2Ugc2hpZnRlZCBhdCBlYWNoIGNhbmFyeSBvciBsaW5lYXIgaW5jcmVtZW50LlxuICAgKiBAZGVmYXVsdCAxMFxuICAgKi9cbiAgcmVhZG9ubHkgcGVyY2VudGFnZT86IG51bWJlcjtcblxuICAvKipcbiAgICogVGltZSBiZXR3ZWVuIHRyYWZmaWMgc2hpZnRzLlxuICAgKiBAZGVmYXVsdCBEdXJhdGlvbi5taW51dGVzKDUpIGZvciBjYW5hcnksIER1cmF0aW9uLm1pbnV0ZXMoMSkgZm9yIGxpbmVhclxuICAgKi9cbiAgcmVhZG9ubHkgaW50ZXJ2YWw/OiBEdXJhdGlvbjtcblxuICAvKipcbiAgICogQ2xvdWRXYXRjaCBhbGFybXMgdGhhdCBzdG9wIGFuZCByb2xsIGJhY2sgZGVwbG95bWVudHMuXG4gICAqIEBkZWZhdWx0IFtdXG4gICAqL1xuICByZWFkb25seSBhbGFybXM/OiBjbG91ZHdhdGNoLklBbGFybVtdO1xuXG4gIC8qKlxuICAgKiBMYW1iZGEgcHJlLXRyYWZmaWMgaG9vay5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBwcmVIb29rPzogbGFtYmRhLklGdW5jdGlvbjtcblxuICAvKipcbiAgICogTGFtYmRhIHBvc3QtdHJhZmZpYyBob29rLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IHBvc3RIb29rPzogbGFtYmRhLklGdW5jdGlvbjtcblxuICAvKipcbiAgICogQ29kZURlcGxveSBhdXRvLXJvbGxiYWNrIGNvbmZpZ3VyYXRpb24uXG4gICAqIEBkZWZhdWx0IENvZGVEZXBsb3kgZGVmYXVsdHNcbiAgICovXG4gIHJlYWRvbmx5IGF1dG9Sb2xsYmFjaz86IGNvZGVkZXBsb3kuQXV0b1JvbGxiYWNrQ29uZmlnO1xufVxuXG4vKipcbiAqIEFsaWFzIGFuZCBwcm92aXNpb25lZC1jb25jdXJyZW5jeSBvcHRpb25zIGZvciBhbiBBcHBUaGVvcnkgZnVuY3Rpb24uXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5RnVuY3Rpb25BbGlhc09wdGlvbnMge1xuICAvKipcbiAgICogTGFtYmRhIGFsaWFzIG5hbWUuXG4gICAqIEBkZWZhdWx0IFwibGl2ZVwiXG4gICAqL1xuICByZWFkb25seSBuYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBbGlhcyBkZXNjcmlwdGlvbi5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBkZXNjcmlwdGlvbj86IHN0cmluZztcblxuICAvKipcbiAgICogUHJvdmlzaW9uZWQgY29uY3VycmVuY3kgY29uZmlndXJlZCBvbiB0aGUgYWxpYXMuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgcHJvdmlzaW9uZWRDb25jdXJyZW50RXhlY3V0aW9ucz86IG51bWJlcjtcblxuICAvKipcbiAgICogT3B0aW9uYWwgQ29kZURlcGxveSB0cmFmZmljIHNoaWZ0aW5nIGZvciB0aGlzIGFsaWFzLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IGRlcGxveW1lbnQ/OiBBcHBUaGVvcnlGdW5jdGlvbkRlcGxveW1lbnRPcHRpb25zO1xufVxuXG4vKipcbiAqIFByb3BlcnRpZXMgZm9yIGFuIEFwcFRoZW9yeS1tYW5hZ2VkIExhbWJkYSBmdW5jdGlvbi5cbiAqXG4gKiBBcHBUaGVvcnkgb3ZlcnJpZGVzIHRoZSBpbmhlcml0ZWQgYGxvZ1JlbW92YWxQb2xpY3lgIGRlZmF1bHQgZm9yIGxvZyBncm91cHNcbiAqIGl0IGNyZWF0ZXM6IHRoZXkgdXNlIGBSZW1vdmFsUG9saWN5LlJFVEFJTmAsIHNvIGRlbGV0aW5nIGEgc3RhY2sgcHJlc2VydmVzXG4gKiB0aGUgZXhlY3V0aW9uIGxvZ3MuIFBhc3MgYFJlbW92YWxQb2xpY3kuREVTVFJPWWAgZXhwbGljaXRseSB0byBvcHQgYmFjayBpbnRvXG4gKiB0aGUgZGVzdHJ1Y3RpdmUgYmVoYXZpb3IuIENvbWJpbmluZyBhbiBleHBsaWNpdCBgbG9nUmVtb3ZhbFBvbGljeWAgd2l0aCBhXG4gKiBjYWxsZXItcHJvdmlkZWQgYGxvZ0dyb3VwYCBmYWlscyBzeW50aGVzaXMgYmVjYXVzZSBjYWxsZXItcHJvdmlkZWQgcmVzb3VyY2VzXG4gKiBvd24gdGhlaXIgcmVtb3ZhbCBwb2xpY3kuXG4gKlxuICogQm90aCBgbG9nUmV0ZW50aW9uYCBhbmQgYGxvZ1JlbW92YWxQb2xpY3lgIGFyZSBkZXByZWNhdGVkIHVwc3RyZWFtIGluIGZhdm9yXG4gKiBvZiBgbG9nR3JvdXBgIChgQGRlcHJlY2F0ZWQgdXNlIGxvZ0dyb3VwIGluc3RlYWRgIG9uIHRoZSBpbmhlcml0ZWQgTGFtYmRhIEwyXG4gKiBwcm9wcykuIFRoZSBtaWdyYXRpb24gaXMgdG8gY3JlYXRlIGEgYGxvZ3MuTG9nR3JvdXBgIHdpdGggdGhlIGRlc2lyZWRcbiAqIGByZXRlbnRpb25gIGFuZCBgcmVtb3ZhbFBvbGljeWAgYW5kIHBhc3MgaXQgYXMgYGxvZ0dyb3VwYDsgQXBwVGhlb3J5IHRoZW5cbiAqIHVzZXMgdGhhdCBncm91cCB1bmNoYW5nZWQuIEFuIGV4cGxpY2l0IGBsb2dHcm91cGAgd2lucyBvdmVyIGBsb2dSZXRlbnRpb25gLFxuICogYW5kIGNvbWJpbmluZyBpdCB3aXRoIGBsb2dSZW1vdmFsUG9saWN5YCBmYWlscyBzeW50aGVzaXMuXG4gKlxuICoganNpaSBmb3JiaWRzIHJlLWRlY2xhcmluZyB0aGUgaW5oZXJpdGVkIHByb3BzLCBzbyB0aGUgZGVwcmVjYXRpb24gbm90aWNlIGlzXG4gKiBjYXJyaWVkIGJ5IHRoZSBiYXNlIExhbWJkYSBMMiBpbnRlcmZhY2UgcmF0aGVyIHRoYW4gcmVzdGF0ZWQgaGVyZS5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlGdW5jdGlvblByb3BzIGV4dGVuZHMgbGFtYmRhLkZ1bmN0aW9uUHJvcHMge1xuICAvKipcbiAgICogU3RhYmxlIHBoeXNpY2FsIG5hbWUgZm9yIHRoZSBBcHBUaGVvcnktbWFuYWdlZCBMYW1iZGEgZXhlY3V0aW9uIHJvbGUuXG4gICAqXG4gICAqIEFwcFRoZW9yeSBwcmVzZXJ2ZXMgdGhlIExhbWJkYSBMMidzIHBvbGljaWVzLiBDb25jcmV0ZSBuYW1lcyBhcmUgc3ludGhlc2lzLXZhbGlkYXRlZCBhZ2FpbnN0IElBTSdzIGBbXFx3Kz0sLkAtXStgIGNoYXJhY3RlciBzZXQgYW5kIDY0LWNoYXJhY3RlciBsaW1pdC5cbiAgICogVG9rZW4tdmFsdWVkIG5hbWVzIGFyZSBhY2NlcHRlZCBhbmQgSUFNIHZhbGlkYXRlcyB0aGUgcmVzb2x2ZWQgdmFsdWUgYXQgZGVwbG95IHRpbWUsIHNvIGFuIGludmFsaWQgcmVzb2x2ZWQgbmFtZSBmYWlscyBkZXBsb3ltZW50IHJhdGhlciB0aGFuIHN5bnRoZXNpcy5cbiAgICogVGhpcyBleGVtcHRpb24ga2VlcHMgYWNjb3VudC1hZ25vc3RpYyBzeW50aGVzaXMgcmVwcmVzZW50YWJsZSBmb3IgdGhlIFRIRS0yODYxIHRva2VuLXZhbHVlZC1pbnB1dCBmYWlsdXJlIGNsYXNzLiBEbyBub3QgY29tYmluZSB0aGlzIHdpdGggdGhlIGluaGVyaXRlZCBgcm9sZWBcbiAgICogcHJvcDsgY2FsbGVyLXByb3ZpZGVkIHJvbGVzIG93biB0aGVpciBwaHlzaWNhbCBuYW1lLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IHJvbGVOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBBcHBUaGVvcnktbWFuYWdlZCBMYW1iZGEgYWxpYXMuXG4gICAqXG4gICAqIFdoZW4gc2V0LCB0aGUgYWxpYXMgcG9pbnRzIGF0IHRoZSBmdW5jdGlvbidzIGN1cnJlbnQgdmVyc2lvbiBhbmQgY2FuIGFsc29cbiAgICogY2FycnkgcHJvdmlzaW9uZWQgY29uY3VycmVuY3kgYW5kIENvZGVEZXBsb3kgdHJhZmZpYyBzaGlmdGluZy5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBhbGlhcz86IEFwcFRoZW9yeUZ1bmN0aW9uQWxpYXNPcHRpb25zO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBuYW1pbmcgYW5kIGxvZ2dpbmcgY29udGV4dC5cbiAgICpcbiAgICogV2l0aCBhIGRlcml2ZWQgbmFtaW5nIHByb2ZpbGUgdGhlIGNvbnN0cnVjdCBuYW1lcyB0aGUgZnVuY3Rpb24gZnJvbSB0aGVcbiAgICogY29udHJhY3Qgd2hlbiBgZnVuY3Rpb25OYW1lYCBpcyBvbWl0dGVkLiBXaXRoIHRoZSBzdGFuZGFyZCBsb2dnaW5nIHByb2ZpbGVcbiAgICogQXBwVGhlb3J5IGNyZWF0ZXMgYSBsb2cgZ3JvdXAgbmFtZWQgYGxvZ3MvcnVudGltZS97bG9naWNhbE5hbWV9YCB3aXRoIHRoZVxuICAgKiBjb250ZXh0J3MgcmV0ZW50aW9uIGFuZCBwb2ludHMgTGFtYmRhJ3MgYExvZ2dpbmdDb25maWdgIGF0IGl0LlxuICAgKlxuICAgKiBXaXRoIG5vIGNvbnRleHQgdGhlIGNvbnN0cnVjdCBzeW50aGVzaXplcyBleGFjdGx5IGFzIGJlZm9yZS5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBuYW1pbmdDb250ZXh0PzogQXBwVGhlb3J5TmFtaW5nQ29udGV4dDtcblxuICAvKipcbiAgICogVGhlIGNvbXBvbmVudCdzIGxvZ2ljYWwgbmFtZSwgdXNlZCBmb3IgdGhlIGZ1bmN0aW9uIGFuZCBydW50aW1lIGxvZyBzb3VyY2UuXG4gICAqIERlZmF1bHRzIHRvIHRoZSBrZWJhYi1jYXNlZCBjb25zdHJ1Y3QgaWQgd2hlbiBhIG5hbWluZyBjb250ZXh0IGlzIHByZXNlbnQuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgbG9naWNhbE5hbWU/OiBzdHJpbmc7XG59XG5cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlGdW5jdGlvbiBleHRlbmRzIENvbnN0cnVjdCB7XG4gIHB1YmxpYyByZWFkb25seSBmbjogbGFtYmRhLkZ1bmN0aW9uO1xuICBwdWJsaWMgcmVhZG9ubHkgbG9nR3JvdXA/OiBsb2dzLklMb2dHcm91cFJlZjtcbiAgcHVibGljIHJlYWRvbmx5IGFsaWFzPzogbGFtYmRhLkFsaWFzO1xuICBwdWJsaWMgcmVhZG9ubHkgZGVwbG95bWVudEdyb3VwPzogY29kZWRlcGxveS5MYW1iZGFEZXBsb3ltZW50R3JvdXA7XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUZ1bmN0aW9uUHJvcHMpIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgY29uc3QgeyBhbGlhcywgcm9sZU5hbWUsIG5hbWluZ0NvbnRleHQsIGxvZ2ljYWxOYW1lLCAuLi5pbnB1dExhbWJkYVByb3BzIH0gPSBwcm9wcztcbiAgICBjb25zdCBsYW1iZGFQcm9wczogbGFtYmRhLkZ1bmN0aW9uUHJvcHMgPSB7IC4uLmlucHV0TGFtYmRhUHJvcHMgfTtcbiAgICBjb25zdCBsb2dpY2FsID0gbG9naWNhbE5hbWUgPz8gKG5hbWluZ0NvbnRleHQgPyBkZWZhdWx0TG9naWNhbE5hbWUodGhpcykgOiB1bmRlZmluZWQpO1xuICAgIGlmIChsYW1iZGFQcm9wcy5yb2xlICYmIHJvbGVOYW1lICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgXCJBcHBUaGVvcnlGdW5jdGlvbiBjYW5ub3QgaG9ub3IgcHJvcHMucm9sZU5hbWUgd2hlbiBwcm9wcy5yb2xlIHN1cHBsaWVzIHRoZSBleGVjdXRpb24gcm9sZTsgb21pdCBwcm9wcy5yb2xlIG9yIGNvbmZpZ3VyZSBpdHMgbmFtZSB3aGVyZSB0aGF0IHJvbGUgaXMgY3JlYXRlZFwiLFxuICAgICAgKTtcbiAgICB9XG4gICAgcmVmdXNlRXhwbGljaXROYW1lKG5hbWluZ0NvbnRleHQsIFwiQXBwVGhlb3J5RnVuY3Rpb25cIiwgXCJmdW5jdGlvbk5hbWVcIiwgXCJsYW1iZGFfZnVuY3Rpb25cIiwgbG9naWNhbCwgbGFtYmRhUHJvcHMuZnVuY3Rpb25OYW1lICE9PSB1bmRlZmluZWQpO1xuICAgIHJlZnVzZUV4cGxpY2l0TmFtZShuYW1pbmdDb250ZXh0LCBcIkFwcFRoZW9yeUZ1bmN0aW9uXCIsIFwicm9sZU5hbWVcIiwgXCJpYW1fcm9sZVwiLCBsb2dpY2FsLCByb2xlTmFtZSAhPT0gdW5kZWZpbmVkKTtcbiAgICBjb25zdCBsb2dSZXRlbnRpb24gPSBsYW1iZGFQcm9wcy5sb2dSZXRlbnRpb24gPz8gbG9ncy5SZXRlbnRpb25EYXlzLk9ORV9NT05USDtcbiAgICBjb25zdCByZXF1ZXN0ZWRMb2dSZW1vdmFsUG9saWN5ID0gbGFtYmRhUHJvcHMubG9nUmVtb3ZhbFBvbGljeTtcbiAgICBpZiAobGFtYmRhUHJvcHMubG9nR3JvdXAgJiYgcmVxdWVzdGVkTG9nUmVtb3ZhbFBvbGljeSAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIFwiQXBwVGhlb3J5RnVuY3Rpb24gY2Fubm90IGhvbm9yIHByb3BzLmxvZ1JlbW92YWxQb2xpY3kgd2hlbiBwcm9wcy5sb2dHcm91cCBzdXBwbGllcyB0aGUgbG9nIGdyb3VwOyBvbWl0IHByb3BzLmxvZ1JlbW92YWxQb2xpY3kgb3IgY29uZmlndXJlIHRoZSByZW1vdmFsIHBvbGljeSB3aGVyZSB0aGF0IGxvZyBncm91cCBpcyBjcmVhdGVkXCIsXG4gICAgICApO1xuICAgIH1cbiAgICBkZWxldGUgKGxhbWJkYVByb3BzIGFzIHsgbG9nUmV0ZW50aW9uPzogbG9ncy5SZXRlbnRpb25EYXlzIH0pLmxvZ1JldGVudGlvbjtcbiAgICBkZWxldGUgKGxhbWJkYVByb3BzIGFzIHsgbG9nUmVtb3ZhbFBvbGljeT86IHVua25vd24gfSkubG9nUmVtb3ZhbFBvbGljeTtcbiAgICBkZWxldGUgKGxhbWJkYVByb3BzIGFzIHsgbG9nUmV0ZW50aW9uUmV0cnlPcHRpb25zPzogdW5rbm93biB9KS5sb2dSZXRlbnRpb25SZXRyeU9wdGlvbnM7XG4gICAgZGVsZXRlIChsYW1iZGFQcm9wcyBhcyB7IGxvZ1JldGVudGlvblJvbGU/OiB1bmtub3duIH0pLmxvZ1JldGVudGlvblJvbGU7XG5cbiAgICBsZXQgZWZmZWN0aXZlUm9sZU5hbWUgPSByb2xlTmFtZTtcbiAgICBpZiAobmFtaW5nQ29udGV4dCAmJiBsb2dpY2FsKSB7XG4gICAgICBjb25zdCBjb21wb3NlZCA9IG5hbWluZ0NvbnRleHQucGh5c2ljYWxOYW1lKFwibGFtYmRhX2Z1bmN0aW9uXCIsIGxvZ2ljYWwpO1xuICAgICAgaWYgKCFjb21wb3NlZC5nZW5lcmF0ZWQpIHtcbiAgICAgICAgKGxhbWJkYVByb3BzIGFzIHsgZnVuY3Rpb25OYW1lPzogc3RyaW5nIH0pLmZ1bmN0aW9uTmFtZSA9IGNvbXBvc2VkLm5hbWU7XG4gICAgICB9XG4gICAgICBpZiAoIWxhbWJkYVByb3BzLnJvbGUpIHtcbiAgICAgICAgY29uc3Qgcm9sZSA9IG5hbWluZ0NvbnRleHQucGh5c2ljYWxOYW1lKFwiaWFtX3JvbGVcIiwgbG9naWNhbCk7XG4gICAgICAgIGVmZmVjdGl2ZVJvbGVOYW1lID0gcm9sZS5nZW5lcmF0ZWQgPyB1bmRlZmluZWQgOiByb2xlLm5hbWU7XG4gICAgICB9XG4gICAgfVxuXG4gICAgbGV0IGJvdW5kTG9nR3JvdXAgPSBsYW1iZGFQcm9wcy5sb2dHcm91cDtcbiAgICAvLyBUaGUgYC9hd3MvbGFtYmRhL3tuYW1lfWAgZ3JvdXAgQXBwVGhlb3J5IGNyZWF0ZXMgdW5kZXIgdGhlIGxlZ2FjeSBsb2dnaW5nXG4gICAgLy8gcHJvZmlsZSBjYXJyaWVzIGEgbmFtZSB0aGUgY29udGV4dCBkZXJpdmVzIGZyb20gdGhlIGZ1bmN0aW9uIG5hbWUuXG4gICAgbGV0IG1hbmFnZWRTZXJ2aWNlTG9nR3JvdXA6IGxvZ3MuTG9nR3JvdXAgfCB1bmRlZmluZWQ7XG4gICAgbGV0IHNlcnZpY2VMb2dHcm91cE5hbWU6IHN0cmluZyB8IHVuZGVmaW5lZDtcbiAgICBjb25zdCBzdGFuZGFyZExvZ2dpbmcgPSBuYW1pbmdDb250ZXh0Py5zdGFuZGFyZExvZ2dpbmcgPT09IHRydWU7XG4gICAgaWYgKHN0YW5kYXJkTG9nZ2luZykge1xuICAgICAgaWYgKGxhbWJkYVByb3BzLmxvZ0dyb3VwKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBcIkFwcFRoZW9yeUZ1bmN0aW9uIGNhbm5vdCBjb21iaW5lIHByb3BzLmxvZ0dyb3VwIHdpdGggYSBzdGFuZGFyZCBsb2dnaW5nIHByb2ZpbGU7IHRoZSBwcm9maWxlIG93bnMgdGhlIHJ1bnRpbWUgbG9nIGdyb3VwXCIsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBpZiAoIW5hbWluZ0NvbnRleHQgfHwgIWxvZ2ljYWwpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5RnVuY3Rpb24gc3RhbmRhcmQgbG9nZ2luZyByZXF1aXJlcyBhIG5hbWluZyBjb250ZXh0IGFuZCBhIGxvZ2ljYWwgbmFtZVwiKTtcbiAgICAgIH1cbiAgICAgIGJvdW5kTG9nR3JvdXAgPSBuZXcgbG9ncy5Mb2dHcm91cCh0aGlzLCBcIlJ1bnRpbWVMb2dHcm91cFwiLCB7XG4gICAgICAgIGxvZ0dyb3VwTmFtZTogbmFtaW5nQ29udGV4dC5sb2dHcm91cE5hbWUoYGxvZ3MvcnVudGltZS8ke2xvZ2ljYWx9YCksXG4gICAgICAgIHJldGVudGlvbjogbmFtaW5nQ29udGV4dC5yZXRlbnRpb25EYXlzIGFzIGxvZ3MuUmV0ZW50aW9uRGF5cyxcbiAgICAgICAgcmVtb3ZhbFBvbGljeTogUmVtb3ZhbFBvbGljeS5SRVRBSU4sXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICBpZiAoIWJvdW5kTG9nR3JvdXAgJiYgIXN0YW5kYXJkTG9nZ2luZyAmJiBsYW1iZGFQcm9wcy5mdW5jdGlvbk5hbWUpIHtcbiAgICAgIGNvbnN0IHNlcnZpY2VMb2dHcm91cCA9IGNyZWF0ZU1hbmFnZWRGdW5jdGlvbkxvZ0dyb3VwKFxuICAgICAgICB0aGlzLFxuICAgICAgICBgL2F3cy9sYW1iZGEvJHtsYW1iZGFQcm9wcy5mdW5jdGlvbk5hbWV9YCxcbiAgICAgICAgbG9nUmV0ZW50aW9uLFxuICAgICAgICByZXF1ZXN0ZWRMb2dSZW1vdmFsUG9saWN5ID8/IFJlbW92YWxQb2xpY3kuUkVUQUlOLFxuICAgICAgKTtcbiAgICAgIGJvdW5kTG9nR3JvdXAgPSBzZXJ2aWNlTG9nR3JvdXA7XG4gICAgICAvLyBUaGUgTGFtYmRhIHNlcnZpY2Uga2VlcHMgdGhlIHJ1bnRpbWUgbG9nIGdyb3VwIGF0IGAvYXdzL2xhbWJkYS97ZnVuY3Rpb25cbiAgICAgIC8vIG5hbWV9YC4gVGhlIG5hbWUgaXMgdGhlIGNvbnRleHQncywgc28gY29udHJhY3Qgc2VjdGlvbiAxMS40IG1ha2VzIHRoZVxuICAgICAgLy8gZ3JvdXAgYSBkZWNsYXJlZCByZXNvdXJjZTogaXQgaXMgcmVzZXJ2ZWQgbGlrZSBhbnkgb3RoZXIgbG9nIGdyb3VwLCBhbmRcbiAgICAgIC8vIHR3byBmdW5jdGlvbnMgZGVyaXZpbmcgb25lIG5hbWUgY29sbGlkZSBvbiBpdCB0b28uXG4gICAgICBtYW5hZ2VkU2VydmljZUxvZ0dyb3VwID0gc2VydmljZUxvZ0dyb3VwO1xuICAgICAgc2VydmljZUxvZ0dyb3VwTmFtZSA9IGAvYXdzL2xhbWJkYS8ke1N0cmluZyhsYW1iZGFQcm9wcy5mdW5jdGlvbk5hbWUpfWA7XG4gICAgfVxuXG4gICAgdGhpcy5mbiA9IG5ldyBsYW1iZGEuRnVuY3Rpb24odGhpcywgXCJGdW5jdGlvblwiLCB7XG4gICAgICAuLi5sYW1iZGFQcm9wcyxcbiAgICAgIGxvZ0dyb3VwOiBib3VuZExvZ0dyb3VwLFxuICAgICAgYXJjaGl0ZWN0dXJlOiBsYW1iZGFQcm9wcy5hcmNoaXRlY3R1cmUgPz8gbGFtYmRhLkFyY2hpdGVjdHVyZS5BUk1fNjQsXG4gICAgICB0cmFjaW5nOiBsYW1iZGFQcm9wcy50cmFjaW5nID8/IGxhbWJkYS5UcmFjaW5nLkFDVElWRSxcbiAgICAgIG1lbW9yeVNpemU6IGxhbWJkYVByb3BzLm1lbW9yeVNpemUgPz8gMjU2LFxuICAgICAgdGltZW91dDogbGFtYmRhUHJvcHMudGltZW91dCA/PyBEdXJhdGlvbi5zZWNvbmRzKDEwKSxcbiAgICB9KTtcblxuICAgIGlmIChlZmZlY3RpdmVSb2xlTmFtZSAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICBpZiAoIVRva2VuLmlzVW5yZXNvbHZlZChlZmZlY3RpdmVSb2xlTmFtZSkpIHtcbiAgICAgICAgaWYgKCFlZmZlY3RpdmVSb2xlTmFtZS50cmltKCkpIHtcbiAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlGdW5jdGlvbiByb2xlTmFtZSBtdXN0IG5vdCBiZSBlbXB0eVwiKTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoZWZmZWN0aXZlUm9sZU5hbWUubGVuZ3RoID4gNjQpIHtcbiAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlGdW5jdGlvbiByb2xlTmFtZSBtdXN0IG5vdCBleGNlZWQgNjQgY2hhcmFjdGVyc1wiKTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoIS9eW1xcdys9LC5ALV0rJC8udGVzdChlZmZlY3RpdmVSb2xlTmFtZSkpIHtcbiAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlGdW5jdGlvbiByb2xlTmFtZSBtdXN0IG1hdGNoIFtcXFxcdys9LC5ALV0rXCIpO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBjb25zdCByb2xlUmVzb3VyY2UgPSB0aGlzLmZuLnJvbGU/Lm5vZGUuZGVmYXVsdENoaWxkO1xuICAgICAgaWYgKCEocm9sZVJlc291cmNlIGluc3RhbmNlb2YgaWFtLkNmblJvbGUpKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5RnVuY3Rpb24gY2Fubm90IGFwcGx5IHRoZSByZXF1aXJlZCBzdGFibGUgcm9sZU5hbWUgJHtKU09OLnN0cmluZ2lmeShlZmZlY3RpdmVSb2xlTmFtZSl9IGJlY2F1c2UgdGhlIExhbWJkYSBleGVjdXRpb24gcm9sZSdzIGRlZmF1bHQgY2hpbGQgaXMgbm90IGFuIEFXUzo6SUFNOjpSb2xlYCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIHJvbGVSZXNvdXJjZS5hZGRQcm9wZXJ0eU92ZXJyaWRlKFwiUm9sZU5hbWVcIiwgZWZmZWN0aXZlUm9sZU5hbWUpO1xuICAgIH1cblxuICAgIGlmIChib3VuZExvZ0dyb3VwKSB7XG4gICAgICAodGhpcyBhcyB7IGxvZ0dyb3VwPzogbG9ncy5JTG9nR3JvdXBSZWYgfSkubG9nR3JvdXAgPSBib3VuZExvZ0dyb3VwO1xuICAgICAgaWYgKHN0YW5kYXJkTG9nZ2luZykge1xuICAgICAgICAoYm91bmRMb2dHcm91cCBhcyBsb2dzLklMb2dHcm91cCkuZ3JhbnRXcml0ZSh0aGlzLmZuKTtcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgLy8gQW5vbnltb3VzIExhbWJkYSBwaHlzaWNhbCBuYW1lcyBhcmUgZ2VuZXJhdGVkIGJ5IENsb3VkRm9ybWF0aW9uLiBLZWVwXG4gICAgICAvLyB0aGUgZmluaXRlLXJldGVudGlvbiBsb2cgZ3JvdXAsIGJ1dCByZXF1aXJlIGNhbGxlcnMgdGhhdCBuZWVkIGFcbiAgICAgIC8vIGZhaWwtc2FmZSBleGlzdGluZy1zdGFjayB1cGdyYWRlL2Fkb3B0aW9uIHBhdGggdG8gcGFzcyBsb2dHcm91cCBvciBhXG4gICAgICAvLyBjb25jcmV0ZSBmdW5jdGlvbk5hbWUgc28gdGhlIExhbWJkYSBMMiBjYW4gYmluZCB0aGUgZ3JvdXAgdXAgZnJvbnQuXG4gICAgICBjb25zdCBsb2dHcm91cCA9IGNyZWF0ZU1hbmFnZWRGdW5jdGlvbkxvZ0dyb3VwKFxuICAgICAgICB0aGlzLFxuICAgICAgICBgL2F3cy9sYW1iZGEvJHt0aGlzLmZuLmZ1bmN0aW9uTmFtZX1gLFxuICAgICAgICBsb2dSZXRlbnRpb24sXG4gICAgICAgIHJlcXVlc3RlZExvZ1JlbW92YWxQb2xpY3kgPz8gUmVtb3ZhbFBvbGljeS5SRVRBSU4sXG4gICAgICApO1xuICAgICAgKHRoaXMgYXMgeyBsb2dHcm91cD86IGxvZ3MuSUxvZ0dyb3VwUmVmIH0pLmxvZ0dyb3VwID0gbG9nR3JvdXA7XG4gICAgfVxuXG4gICAgaWYgKG5hbWluZ0NvbnRleHQgJiYgbG9naWNhbCkge1xuICAgICAgLy8gQ29udHJhY3Qgc2VjdGlvbiAxMS40OiBldmVyeSBjb21wb3NlZCBuYW1lIGlzIGRlY2xhcmVkIHdpdGggdGhlXG4gICAgICAvLyBDbG91ZEZvcm1hdGlvbiByZXNvdXJjZSB0aGF0IGNhcnJpZXMgaXQsIHNvIHN5bnRoZXNpcyByZWZ1c2VzIGFcbiAgICAgIC8vIGNvbGxpc2lvbiBhbmQgZW1pdHMgdGhlIGRlcml2ZWQtbmFtZSBhcnRpZmFjdC5cbiAgICAgIG5hbWluZ0NvbnRleHQuZGVjbGFyZU5hbWUoXCJsYW1iZGFfZnVuY3Rpb25cIiwgbG9naWNhbCwgdGhpcy5mbik7XG4gICAgICBpZiAoIWxhbWJkYVByb3BzLnJvbGUgJiYgdGhpcy5mbi5yb2xlKSB7XG4gICAgICAgIG5hbWluZ0NvbnRleHQuZGVjbGFyZU5hbWUoXCJpYW1fcm9sZVwiLCBsb2dpY2FsLCB0aGlzLmZuLnJvbGUpO1xuICAgICAgfVxuICAgICAgaWYgKHN0YW5kYXJkTG9nZ2luZyAmJiBib3VuZExvZ0dyb3VwKSB7XG4gICAgICAgIG5hbWluZ0NvbnRleHQuZGVjbGFyZU5hbWUoXCJsb2dfZ3JvdXBcIiwgYGxvZ3MvcnVudGltZS8ke2xvZ2ljYWx9YCwgYm91bmRMb2dHcm91cCk7XG4gICAgICB9XG4gICAgICBpZiAobWFuYWdlZFNlcnZpY2VMb2dHcm91cCAhPT0gdW5kZWZpbmVkICYmIHNlcnZpY2VMb2dHcm91cE5hbWUgIT09IHVuZGVmaW5lZCkge1xuICAgICAgICBuYW1pbmdDb250ZXh0LmRlY2xhcmVGaXhlZE5hbWUoXCJsb2dfZ3JvdXBcIiwgc2VydmljZUxvZ0dyb3VwTmFtZSwgbWFuYWdlZFNlcnZpY2VMb2dHcm91cCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgaWYgKGFsaWFzKSB7XG4gICAgICB0aGlzLmNvbmZpZ3VyZUFsaWFzKGFsaWFzKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGNvbmZpZ3VyZUFsaWFzKG9wdGlvbnM6IEFwcFRoZW9yeUZ1bmN0aW9uQWxpYXNPcHRpb25zKTogdm9pZCB7XG4gICAgY29uc3QgYWxpYXNOYW1lID0gU3RyaW5nKG9wdGlvbnMubmFtZSA/PyBcImxpdmVcIikudHJpbSgpO1xuICAgIGlmICghYWxpYXNOYW1lKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlGdW5jdGlvbiBhbGlhcy5uYW1lIG11c3Qgbm90IGJlIGVtcHR5XCIpO1xuICAgIH1cblxuICAgIGNvbnN0IGFsaWFzID0gbmV3IGxhbWJkYS5BbGlhcyh0aGlzLCBcIkFsaWFzXCIsIHtcbiAgICAgIGFsaWFzTmFtZSxcbiAgICAgIHZlcnNpb246IHRoaXMuZm4uY3VycmVudFZlcnNpb24sXG4gICAgICBkZXNjcmlwdGlvbjogb3B0aW9ucy5kZXNjcmlwdGlvbixcbiAgICAgIHByb3Zpc2lvbmVkQ29uY3VycmVudEV4ZWN1dGlvbnM6IG9wdGlvbnMucHJvdmlzaW9uZWRDb25jdXJyZW50RXhlY3V0aW9ucyxcbiAgICB9KTtcbiAgICAodGhpcyBhcyB7IGFsaWFzPzogbGFtYmRhLkFsaWFzIH0pLmFsaWFzID0gYWxpYXM7XG5cbiAgICBpZiAob3B0aW9ucy5kZXBsb3ltZW50KSB7XG4gICAgICBjb25zdCBkZXBsb3ltZW50R3JvdXAgPSBuZXcgY29kZWRlcGxveS5MYW1iZGFEZXBsb3ltZW50R3JvdXAodGhpcywgXCJEZXBsb3ltZW50R3JvdXBcIiwge1xuICAgICAgICBhbGlhcyxcbiAgICAgICAgZGVwbG95bWVudENvbmZpZzogZGVwbG95bWVudENvbmZpZ0Zvcih0aGlzLCBvcHRpb25zLmRlcGxveW1lbnQpLFxuICAgICAgICBhbGFybXM6IG9wdGlvbnMuZGVwbG95bWVudC5hbGFybXMsXG4gICAgICAgIHByZUhvb2s6IG9wdGlvbnMuZGVwbG95bWVudC5wcmVIb29rLFxuICAgICAgICBwb3N0SG9vazogb3B0aW9ucy5kZXBsb3ltZW50LnBvc3RIb29rLFxuICAgICAgICBhdXRvUm9sbGJhY2s6IG9wdGlvbnMuZGVwbG95bWVudC5hdXRvUm9sbGJhY2ssXG4gICAgICB9KTtcbiAgICAgICh0aGlzIGFzIHsgZGVwbG95bWVudEdyb3VwPzogY29kZWRlcGxveS5MYW1iZGFEZXBsb3ltZW50R3JvdXAgfSkuZGVwbG95bWVudEdyb3VwID0gZGVwbG95bWVudEdyb3VwO1xuICAgIH1cbiAgfVxufVxuXG5mdW5jdGlvbiBjcmVhdGVNYW5hZ2VkRnVuY3Rpb25Mb2dHcm91cChcbiAgc2NvcGU6IENvbnN0cnVjdCxcbiAgbG9nR3JvdXBOYW1lOiBzdHJpbmcsXG4gIHJldGVudGlvbjogbG9ncy5SZXRlbnRpb25EYXlzLFxuICByZW1vdmFsUG9saWN5OiBSZW1vdmFsUG9saWN5LFxuKTogbG9ncy5Mb2dHcm91cCB7XG4gIGlmIChyZW1vdmFsUG9saWN5ID09PSBSZW1vdmFsUG9saWN5LlNOQVBTSE9UKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgXCJBcHBUaGVvcnlGdW5jdGlvbiBjYW5ub3QgYXBwbHkgUmVtb3ZhbFBvbGljeS5TTkFQU0hPVCBiZWNhdXNlIEFXUzo6TG9nczo6TG9nR3JvdXAgZG9lcyBub3Qgc3VwcG9ydCBzbmFwc2hvdCByZW1vdmFsIHBvbGljaWVzXCIsXG4gICAgKTtcbiAgfVxuXG4gIGNvbnN0IGxvZ0dyb3VwID0gbmV3IGxvZ3MuTG9nR3JvdXAoc2NvcGUsIFwiTG9nR3JvdXBcIiwge1xuICAgIGxvZ0dyb3VwTmFtZSxcbiAgICByZXRlbnRpb24sXG4gIH0pO1xuXG4gIGNvbnN0IGxvZ0dyb3VwUmVzb3VyY2UgPSBsb2dHcm91cC5ub2RlLmRlZmF1bHRDaGlsZDtcbiAgaWYgKCEobG9nR3JvdXBSZXNvdXJjZSBpbnN0YW5jZW9mIGxvZ3MuQ2ZuTG9nR3JvdXApKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeUZ1bmN0aW9uIGNhbm5vdCBhcHBseSBsb2dSZW1vdmFsUG9saWN5ICR7SlNPTi5zdHJpbmdpZnkocmVtb3ZhbFBvbGljeSl9IGJlY2F1c2UgdGhlIEFwcFRoZW9yeS1tYW5hZ2VkIGxvZyBncm91cCdzIGRlZmF1bHQgY2hpbGQgaXMgbm90IGFuIEFXUzo6TG9nczo6TG9nR3JvdXBgLFxuICAgICk7XG4gIH1cbiAgbG9nR3JvdXBSZXNvdXJjZS5hcHBseVJlbW92YWxQb2xpY3kocmVtb3ZhbFBvbGljeSk7XG5cbiAgcmV0dXJuIGxvZ0dyb3VwO1xufVxuXG5mdW5jdGlvbiBkZXBsb3ltZW50Q29uZmlnRm9yKHNjb3BlOiBDb25zdHJ1Y3QsIG9wdGlvbnM6IEFwcFRoZW9yeUZ1bmN0aW9uRGVwbG95bWVudE9wdGlvbnMpOiBjb2RlZGVwbG95LklMYW1iZGFEZXBsb3ltZW50Q29uZmlnIHtcbiAgY29uc3QgdHlwZSA9IG9wdGlvbnMudHJhZmZpY1NoaWZ0VHlwZSA/PyBBcHBUaGVvcnlMYW1iZGFUcmFmZmljU2hpZnRUeXBlLkNBTkFSWTtcbiAgc3dpdGNoICh0eXBlKSB7XG4gICAgY2FzZSBBcHBUaGVvcnlMYW1iZGFUcmFmZmljU2hpZnRUeXBlLkFMTF9BVF9PTkNFOlxuICAgICAgcmV0dXJuIGNvZGVkZXBsb3kuTGFtYmRhRGVwbG95bWVudENvbmZpZy5BTExfQVRfT05DRTtcbiAgICBjYXNlIEFwcFRoZW9yeUxhbWJkYVRyYWZmaWNTaGlmdFR5cGUuTElORUFSOlxuICAgICAgcmV0dXJuIG5ldyBjb2RlZGVwbG95LkxhbWJkYURlcGxveW1lbnRDb25maWcoc2NvcGUsIFwiTGluZWFyRGVwbG95bWVudENvbmZpZ1wiLCB7XG4gICAgICAgIHRyYWZmaWNSb3V0aW5nOiBjb2RlZGVwbG95LlRyYWZmaWNSb3V0aW5nLnRpbWVCYXNlZExpbmVhcih7XG4gICAgICAgICAgcGVyY2VudGFnZTogbm9ybWFsaXplZFBlcmNlbnRhZ2Uob3B0aW9ucy5wZXJjZW50YWdlKSxcbiAgICAgICAgICBpbnRlcnZhbDogb3B0aW9ucy5pbnRlcnZhbCA/PyBEdXJhdGlvbi5taW51dGVzKDEpLFxuICAgICAgICB9KSxcbiAgICAgIH0pO1xuICAgIGNhc2UgQXBwVGhlb3J5TGFtYmRhVHJhZmZpY1NoaWZ0VHlwZS5DQU5BUlk6XG4gICAgICByZXR1cm4gbmV3IGNvZGVkZXBsb3kuTGFtYmRhRGVwbG95bWVudENvbmZpZyhzY29wZSwgXCJDYW5hcnlEZXBsb3ltZW50Q29uZmlnXCIsIHtcbiAgICAgICAgdHJhZmZpY1JvdXRpbmc6IGNvZGVkZXBsb3kuVHJhZmZpY1JvdXRpbmcudGltZUJhc2VkQ2FuYXJ5KHtcbiAgICAgICAgICBwZXJjZW50YWdlOiBub3JtYWxpemVkUGVyY2VudGFnZShvcHRpb25zLnBlcmNlbnRhZ2UpLFxuICAgICAgICAgIGludGVydmFsOiBvcHRpb25zLmludGVydmFsID8/IER1cmF0aW9uLm1pbnV0ZXMoNSksXG4gICAgICAgIH0pLFxuICAgICAgfSk7XG4gICAgZGVmYXVsdDpcbiAgICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5RnVuY3Rpb24gdW5zdXBwb3J0ZWQgZGVwbG95bWVudCB0eXBlOiAke1N0cmluZyh0eXBlKX1gKTtcbiAgfVxufVxuXG5mdW5jdGlvbiBub3JtYWxpemVkUGVyY2VudGFnZShpbnB1dD86IG51bWJlcik6IG51bWJlciB7XG4gIGNvbnN0IHZhbHVlID0gaW5wdXQgPz8gMTA7XG4gIGlmICghTnVtYmVyLmlzRmluaXRlKHZhbHVlKSB8fCB2YWx1ZSA8PSAwIHx8IHZhbHVlID49IDEwMCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeUZ1bmN0aW9uIGRlcGxveW1lbnQgcGVyY2VudGFnZSBtdXN0IGJlIGdyZWF0ZXIgdGhhbiAwIGFuZCBsZXNzIHRoYW4gMTAwXCIpO1xuICB9XG4gIHJldHVybiB2YWx1ZTtcbn1cbiJdfQ==