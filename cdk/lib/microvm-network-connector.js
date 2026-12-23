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
exports.AppTheoryMicrovmNetworkConnectorReference = exports.AppTheoryMicrovmNetworkConnector = exports.AppTheoryMicrovmManagedNetworkConnector = exports.AppTheoryMicrovmNetworkConnectorKind = exports.AppTheoryMicrovmNetworkProtocol = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const constructs_1 = require("constructs");
/**
 * Network protocols supported by Lambda MicroVM VPC egress connectors.
 */
var AppTheoryMicrovmNetworkProtocol;
(function (AppTheoryMicrovmNetworkProtocol) {
    /**
     * IPv4-only VPC egress.
     */
    AppTheoryMicrovmNetworkProtocol["IPV4"] = "IPv4";
    /**
     * Dual-stack IPv4/IPv6 VPC egress.
     */
    AppTheoryMicrovmNetworkProtocol["DUAL_STACK"] = "DualStack";
})(AppTheoryMicrovmNetworkProtocol || (exports.AppTheoryMicrovmNetworkProtocol = AppTheoryMicrovmNetworkProtocol = {}));
/**
 * Direction/type for a Lambda MicroVM network connector reference.
 */
var AppTheoryMicrovmNetworkConnectorKind;
(function (AppTheoryMicrovmNetworkConnectorKind) {
    /**
     * Inbound HTTPS connector reference passed to RunMicrovm.
     */
    AppTheoryMicrovmNetworkConnectorKind["INGRESS"] = "ingress";
    /**
     * Outbound connector reference passed to RunMicrovm.
     */
    AppTheoryMicrovmNetworkConnectorKind["EGRESS"] = "egress";
    /**
     * AWS-managed shell ingress connector required for shell-auth-token support.
     */
    AppTheoryMicrovmNetworkConnectorKind["SHELL_INGRESS"] = "shell-ingress";
})(AppTheoryMicrovmNetworkConnectorKind || (exports.AppTheoryMicrovmNetworkConnectorKind = AppTheoryMicrovmNetworkConnectorKind = {}));
/**
 * AWS-managed Lambda MicroVM network connector references.
 */
var AppTheoryMicrovmManagedNetworkConnector;
(function (AppTheoryMicrovmManagedNetworkConnector) {
    /**
     * Enable all inbound HTTPS connectivity for a MicroVM.
     */
    AppTheoryMicrovmManagedNetworkConnector["ALL_INGRESS"] = "ALL_INGRESS";
    /**
     * Explicitly disable inbound HTTPS connectivity for a MicroVM.
     */
    AppTheoryMicrovmManagedNetworkConnector["NO_INGRESS"] = "NO_INGRESS";
    /**
     * Enable AWS-managed HTTP ingress without broad ALL_INGRESS.
     */
    AppTheoryMicrovmManagedNetworkConnector["HTTP_INGRESS"] = "HTTP_INGRESS";
    /**
     * Enable AWS-managed public internet egress for a MicroVM.
     */
    AppTheoryMicrovmManagedNetworkConnector["INTERNET_EGRESS"] = "INTERNET_EGRESS";
    /**
     * Enable shell ingress required by CreateMicrovmShellAuthToken.
     */
    AppTheoryMicrovmManagedNetworkConnector["SHELL_INGRESS"] = "SHELL_INGRESS";
})(AppTheoryMicrovmManagedNetworkConnector || (exports.AppTheoryMicrovmManagedNetworkConnector = AppTheoryMicrovmManagedNetworkConnector = {}));
/**
 * AppTheory CDK construct for AWS Lambda MicroVM VPC egress network connectors.
 *
 * This construct is intentionally deployment-only: it creates the CloudFormation
 * `AWS::Lambda::NetworkConnector` resource and, unless an operator role is supplied,
 * the IAM role Lambda uses to manage connector ENIs. Runtime MicroVM lifecycle and
 * controller behavior stays in the AppTheory runtime contract.
 */
class AppTheoryMicrovmNetworkConnector extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryMicrovmNetworkConnector", version: "7.12.0-rc.1" };
    /**
     * Import an existing Lambda MicroVM network connector ARN into the AppTheory CDK surface.
     */
    static fromNetworkConnectorArn(scope, id, networkConnectorArn, networkConnectorKind) {
        return new AppTheoryMicrovmNetworkConnectorReference(scope, id, {
            networkConnectorArn,
            networkConnectorKind,
        });
    }
    /**
     * Reference an AWS-managed Lambda MicroVM connector by name.
     */
    static awsManaged(scope, id, connector) {
        return AppTheoryMicrovmNetworkConnectorReference.awsManaged(scope, id, connector);
    }
    /**
     * Reference the AWS-managed ALL_INGRESS connector.
     */
    static allIngress(scope, id) {
        return AppTheoryMicrovmNetworkConnectorReference.awsManaged(scope, id, AppTheoryMicrovmManagedNetworkConnector.ALL_INGRESS);
    }
    /**
     * Reference the AWS-managed NO_INGRESS connector.
     */
    static noIngress(scope, id) {
        return AppTheoryMicrovmNetworkConnectorReference.awsManaged(scope, id, AppTheoryMicrovmManagedNetworkConnector.NO_INGRESS);
    }
    /**
     * Reference the AWS-managed HTTP_INGRESS connector.
     */
    static httpIngress(scope, id) {
        return AppTheoryMicrovmNetworkConnectorReference.awsManaged(scope, id, AppTheoryMicrovmManagedNetworkConnector.HTTP_INGRESS);
    }
    /**
     * Reference the AWS-managed INTERNET_EGRESS connector.
     */
    static internetEgress(scope, id) {
        return AppTheoryMicrovmNetworkConnectorReference.awsManaged(scope, id, AppTheoryMicrovmManagedNetworkConnector.INTERNET_EGRESS);
    }
    /**
     * Reference the AWS-managed SHELL_INGRESS connector required for shell auth-token support.
     */
    static shellIngress(scope, id) {
        return AppTheoryMicrovmNetworkConnectorReference.awsManaged(scope, id, AppTheoryMicrovmManagedNetworkConnector.SHELL_INGRESS);
    }
    /**
     * The caller-provided VPC boundary for this connector.
     */
    vpc;
    /**
     * The caller-provided subnet IDs used by the connector.
     */
    subnetIds;
    /**
     * The caller-provided security group IDs used by the connector.
     */
    securityGroupIds;
    /**
     * The IAM role passed to AWS::Lambda::NetworkConnector as OperatorRole.
     */
    operatorRole;
    /**
     * The underlying CloudFormation network connector resource.
     */
    networkConnector;
    /**
     * The network connector ARN.
     */
    networkConnectorArn;
    /**
     * Created connectors are VPC egress connectors.
     */
    networkConnectorKind = AppTheoryMicrovmNetworkConnectorKind.EGRESS;
    /**
     * The CloudFormation state attribute for the network connector.
     */
    networkConnectorState;
    constructor(scope, id, props) {
        super(scope, id);
        if (props === undefined || props === null) {
            throw new Error("AppTheoryMicrovmNetworkConnector requires props");
        }
        validateRequired(props.vpc, "vpc");
        if (props.operatorRole && props.operatorRoleName) {
            throw new Error("AppTheoryMicrovmNetworkConnector: operatorRoleName cannot be used with operatorRole");
        }
        this.vpc = props.vpc;
        this.subnetIds = normalizeResourceIds(props.subnets, "subnets", (subnet) => subnet.subnetId, 1, 16);
        this.securityGroupIds = normalizeResourceIds(props.securityGroups, "securityGroups", (securityGroup) => securityGroup.securityGroupId, 1, 5);
        const connectorName = normalizeOptionalConnectorName(props.connectorName);
        const protocol = normalizeNetworkProtocol(props.networkProtocol);
        const createdOperatorRole = props.operatorRole
            ? undefined
            : new iam.Role(this, "OperatorRole", {
                roleName: props.operatorRoleName,
                description: "AppTheory Lambda MicroVM network connector operator role",
                assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
            });
        if (createdOperatorRole) {
            addOperatorRolePolicy(createdOperatorRole, this.subnetIds, this.securityGroupIds);
        }
        this.operatorRole = props.operatorRole ?? createdOperatorRole;
        this.networkConnector = new aws_cdk_lib_1.CfnResource(this, "NetworkConnector", {
            type: "AWS::Lambda::NetworkConnector",
            properties: {
                ...(connectorName ? { Name: connectorName } : {}),
                OperatorRole: this.operatorRole.roleArn,
                Configuration: {
                    VpcEgressConfiguration: {
                        AssociatedComputeResourceTypes: ["MicroVm"],
                        NetworkProtocol: protocol,
                        SecurityGroupIds: this.securityGroupIds,
                        SubnetIds: this.subnetIds,
                    },
                },
                Tags: renderTags(props.tags),
            },
        });
        if (createdOperatorRole) {
            this.networkConnector.node.addDependency(createdOperatorRole);
        }
        this.networkConnectorArn = this.networkConnector.ref;
        this.networkConnectorState = this.networkConnector.getAtt("State").toString();
    }
}
exports.AppTheoryMicrovmNetworkConnector = AppTheoryMicrovmNetworkConnector;
/**
 * AppTheory CDK reference to an existing or AWS-managed Lambda MicroVM network connector.
 *
 * This construct intentionally synthesizes no resources. It gives controller/image constructs a
 * typed connector reference without requiring callers to pass raw strings through deployment code.
 */
class AppTheoryMicrovmNetworkConnectorReference extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryMicrovmNetworkConnectorReference", version: "7.12.0-rc.1" };
    /**
     * Import an existing Lambda MicroVM network connector ARN into the AppTheory CDK surface.
     */
    static fromNetworkConnectorArn(scope, id, networkConnectorArn, networkConnectorKind) {
        return new AppTheoryMicrovmNetworkConnectorReference(scope, id, {
            networkConnectorArn,
            networkConnectorKind,
        });
    }
    /**
     * Reference an AWS-managed Lambda MicroVM connector by name.
     */
    static awsManaged(scope, id, connector) {
        const managed = normalizeManagedConnector(connector);
        return new AppTheoryMicrovmNetworkConnectorReference(scope, id, {
            networkConnectorArn: managedConnectorArn(scope, managed),
            networkConnectorKind: managedConnectorKind(managed),
        });
    }
    /**
     * The network connector ARN.
     */
    networkConnectorArn;
    /**
     * Optional connector direction/type.
     */
    networkConnectorKind;
    constructor(scope, id, props) {
        super(scope, id);
        if (props === undefined || props === null) {
            throw new Error("AppTheoryMicrovmNetworkConnectorReference requires props");
        }
        this.networkConnectorArn = normalizeNetworkConnectorArn(props.networkConnectorArn);
        this.networkConnectorKind = normalizeNetworkConnectorKind(props.networkConnectorKind);
    }
}
exports.AppTheoryMicrovmNetworkConnectorReference = AppTheoryMicrovmNetworkConnectorReference;
function validateRequired(value, propName) {
    if (value === undefined || value === null) {
        throw new Error(`AppTheoryMicrovmNetworkConnector requires props.${propName}`);
    }
}
function normalizeResourceIds(resources, propName, idOf, min, max) {
    if (!resources || resources.length < min) {
        throw new Error(`AppTheoryMicrovmNetworkConnector requires at least ${min} ${propName} entry`);
    }
    if (resources.length > max) {
        throw new Error(`AppTheoryMicrovmNetworkConnector supports at most ${max} ${propName} entries`);
    }
    const ids = resources.map((resource, index) => {
        validateRequired(resource, `${propName}[${index}]`);
        const raw = idOf(resource);
        validateRequired(raw, `${propName}[${index}].id`);
        const normalized = String(raw).trim();
        if (!normalized) {
            throw new Error(`AppTheoryMicrovmNetworkConnector requires ${propName}[${index}] to have an id`);
        }
        return normalized;
    });
    const seen = new Set();
    for (const id of ids) {
        if (aws_cdk_lib_1.Token.isUnresolved(id)) {
            continue;
        }
        if (seen.has(id)) {
            throw new Error(`AppTheoryMicrovmNetworkConnector does not allow duplicate ${propName} ids`);
        }
        seen.add(id);
    }
    return ids;
}
function normalizeOptionalConnectorName(name) {
    if (name === undefined) {
        return undefined;
    }
    const normalized = name.trim();
    if (!normalized) {
        throw new Error("AppTheoryMicrovmNetworkConnector: connectorName cannot be empty");
    }
    if (!aws_cdk_lib_1.Token.isUnresolved(normalized) && !/^[A-Za-z0-9_-]{1,64}$/.test(normalized)) {
        throw new Error("AppTheoryMicrovmNetworkConnector: connectorName must be 1-64 characters using letters, numbers, hyphens, or underscores");
    }
    return normalized;
}
function normalizeNetworkProtocol(protocol) {
    const normalized = String(protocol ?? AppTheoryMicrovmNetworkProtocol.IPV4)
        .trim()
        .toLowerCase()
        .replace(/[_-]/g, "");
    if (normalized === "ipv4") {
        return AppTheoryMicrovmNetworkProtocol.IPV4;
    }
    if (normalized === "dualstack") {
        return AppTheoryMicrovmNetworkProtocol.DUAL_STACK;
    }
    throw new Error("AppTheoryMicrovmNetworkConnector: networkProtocol must be IPv4 or DualStack");
}
function normalizeNetworkConnectorArn(arn) {
    if (arn === undefined || arn === null) {
        throw new Error("AppTheoryMicrovmNetworkConnectorReference requires props.networkConnectorArn");
    }
    const normalized = String(arn).trim();
    if (!normalized) {
        throw new Error("AppTheoryMicrovmNetworkConnectorReference requires props.networkConnectorArn");
    }
    if (!aws_cdk_lib_1.Token.isUnresolved(arn) && /\s/.test(normalized)) {
        throw new Error("AppTheoryMicrovmNetworkConnectorReference: networkConnectorArn must not contain whitespace");
    }
    if (!aws_cdk_lib_1.Token.isUnresolved(arn) && normalized.length > 2048) {
        throw new Error("AppTheoryMicrovmNetworkConnectorReference: networkConnectorArn must be at most 2048 characters");
    }
    return normalized;
}
function normalizeNetworkConnectorKind(kind) {
    if (kind === undefined) {
        return undefined;
    }
    const normalized = String(kind).trim().toLowerCase().replace(/[_-]/g, "");
    if (normalized === "ingress") {
        return AppTheoryMicrovmNetworkConnectorKind.INGRESS;
    }
    if (normalized === "egress") {
        return AppTheoryMicrovmNetworkConnectorKind.EGRESS;
    }
    if (normalized === "shellingress") {
        return AppTheoryMicrovmNetworkConnectorKind.SHELL_INGRESS;
    }
    throw new Error("AppTheoryMicrovmNetworkConnectorReference: networkConnectorKind must be ingress, egress, or shell-ingress");
}
function normalizeManagedConnector(connector) {
    if (connector === undefined || connector === null) {
        throw new Error("AppTheoryMicrovmNetworkConnectorReference requires a managed connector name");
    }
    const normalized = String(connector).trim().toUpperCase().replace(/[-\s]/g, "_");
    switch (normalized) {
        case AppTheoryMicrovmManagedNetworkConnector.ALL_INGRESS:
            return AppTheoryMicrovmManagedNetworkConnector.ALL_INGRESS;
        case AppTheoryMicrovmManagedNetworkConnector.NO_INGRESS:
            return AppTheoryMicrovmManagedNetworkConnector.NO_INGRESS;
        case AppTheoryMicrovmManagedNetworkConnector.HTTP_INGRESS:
            return AppTheoryMicrovmManagedNetworkConnector.HTTP_INGRESS;
        case AppTheoryMicrovmManagedNetworkConnector.INTERNET_EGRESS:
            return AppTheoryMicrovmManagedNetworkConnector.INTERNET_EGRESS;
        case AppTheoryMicrovmManagedNetworkConnector.SHELL_INGRESS:
            return AppTheoryMicrovmManagedNetworkConnector.SHELL_INGRESS;
        default:
            throw new Error("AppTheoryMicrovmNetworkConnectorReference: managed connector must be ALL_INGRESS, NO_INGRESS, HTTP_INGRESS, INTERNET_EGRESS, or SHELL_INGRESS");
    }
}
function managedConnectorKind(connector) {
    if (connector === AppTheoryMicrovmManagedNetworkConnector.INTERNET_EGRESS) {
        return AppTheoryMicrovmNetworkConnectorKind.EGRESS;
    }
    if (connector === AppTheoryMicrovmManagedNetworkConnector.SHELL_INGRESS) {
        return AppTheoryMicrovmNetworkConnectorKind.SHELL_INGRESS;
    }
    return AppTheoryMicrovmNetworkConnectorKind.INGRESS;
}
function managedConnectorArn(scope, connector) {
    const stack = aws_cdk_lib_1.Stack.of(scope);
    return stack.formatArn({
        service: "lambda",
        account: "aws",
        resource: "network-connector",
        resourceName: `aws-network-connector:${connector}`,
        arnFormat: aws_cdk_lib_1.ArnFormat.COLON_RESOURCE_NAME,
    });
}
function addOperatorRolePolicy(role, subnetIds, securityGroupIds) {
    const stack = aws_cdk_lib_1.Stack.of(role);
    const networkInterfaceArn = ec2Arn(stack, "network-interface", "*");
    const subnetArns = subnetIds.map((subnetId) => ec2Arn(stack, "subnet", subnetId));
    const securityGroupArns = securityGroupIds.map((securityGroupId) => ec2Arn(stack, "security-group", securityGroupId));
    role.addToPolicy(new iam.PolicyStatement({
        sid: "CreateConnectorNetworkInterfaces",
        actions: ["ec2:CreateNetworkInterface"],
        resources: [networkInterfaceArn, ...subnetArns, ...securityGroupArns],
    }));
    role.addToPolicy(new iam.PolicyStatement({
        sid: "TagConnectorNetworkInterfaces",
        actions: ["ec2:CreateTags"],
        resources: [networkInterfaceArn],
        conditions: {
            StringEquals: {
                "ec2:ManagedResourceOperator": "network-connectors.lambda.amazonaws.com",
            },
        },
    }));
    role.addToPolicy(new iam.PolicyStatement({
        sid: "DescribeConnectorNetworkContext",
        actions: [
            "ec2:DescribeNetworkInterfaces",
            "ec2:DescribeSecurityGroups",
            "ec2:DescribeSubnets",
            "ec2:DescribeVpcs",
        ],
        resources: ["*"],
    }));
}
function ec2Arn(stack, resource, resourceName) {
    return stack.formatArn({
        service: "ec2",
        resource,
        resourceName,
        arnFormat: aws_cdk_lib_1.ArnFormat.SLASH_RESOURCE_NAME,
    });
}
function renderTags(tags) {
    const rendered = [
        { Key: "Framework", Value: "AppTheory" },
        { Key: "Component", Value: "MicrovmNetworkConnector" },
    ];
    for (const [key, value] of Object.entries(tags ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        const normalizedKey = key.trim();
        if (!normalizedKey) {
            throw new Error("AppTheoryMicrovmNetworkConnector: tag keys cannot be empty");
        }
        rendered.push({ Key: normalizedKey, Value: value });
    }
    return rendered;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWljcm92bS1uZXR3b3JrLWNvbm5lY3Rvci5qcyIsInNvdXJjZXMiOlsibWljcm92bS1uZXR3b3JrLWNvbm5lY3Rvci50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEsNkNBQW1FO0FBRW5FLE1BQVksR0FBRyxnREFBNEI7QUFDM0MsMkNBQXVDO0FBRXZDOztHQUVHO0FBQ0gsSUFBWSwrQkFVWDtBQVZELFdBQVksK0JBQStCO0lBQ3pDOztPQUVHO0lBQ0gsZ0RBQWEsQ0FBQTtJQUViOztPQUVHO0lBQ0gsMkRBQXdCLENBQUE7QUFDMUIsQ0FBQyxFQVZXLCtCQUErQixhQUEvQiwrQkFBK0IsR0FBL0IsK0JBQStCLFFBVTFDO0FBRUQ7O0dBRUc7QUFDSCxJQUFZLG9DQWVYO0FBZkQsV0FBWSxvQ0FBb0M7SUFDOUM7O09BRUc7SUFDSCwyREFBbUIsQ0FBQTtJQUVuQjs7T0FFRztJQUNILHlEQUFpQixDQUFBO0lBRWpCOztPQUVHO0lBQ0gsdUVBQStCLENBQUE7QUFDakMsQ0FBQyxFQWZXLG9DQUFvQyxhQUFwQyxvQ0FBb0MsR0FBcEMsb0NBQW9DLFFBZS9DO0FBRUQ7O0dBRUc7QUFDSCxJQUFZLHVDQXlCWDtBQXpCRCxXQUFZLHVDQUF1QztJQUNqRDs7T0FFRztJQUNILHNFQUEyQixDQUFBO0lBRTNCOztPQUVHO0lBQ0gsb0VBQXlCLENBQUE7SUFFekI7O09BRUc7SUFDSCx3RUFBNkIsQ0FBQTtJQUU3Qjs7T0FFRztJQUNILDhFQUFtQyxDQUFBO0lBRW5DOztPQUVHO0lBQ0gsMEVBQStCLENBQUE7QUFDakMsQ0FBQyxFQXpCVyx1Q0FBdUMsYUFBdkMsdUNBQXVDLEdBQXZDLHVDQUF1QyxRQXlCbEQ7QUFrR0Q7Ozs7Ozs7R0FPRztBQUNILHNDQUE4QyxTQUFRLHNCQUFTOztJQUM3RDs7T0FFRztJQUNJLE1BQU0sQ0FBQyx1QkFBdUIsQ0FDbkMsS0FBZ0IsRUFDaEIsRUFBVSxFQUNWLG1CQUEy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QUFFLENBQUMsQ0FBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUMsQ0FBQyxDQUFDLEVBQUUsRUFBRSxDQUFDLENBQUMsQ0FBQyxhQUFhLENBQUMsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO1FBQzdGLE1BQU0sYUFBYSxHQUFHLEdBQUcsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUNqQyxJQUFJLENBQUMsYUFBYSxFQUFFLENBQUM7WUFDbkIsTUFBTSxJQUFJLEtBQUssQ0FBQyw0REFBNEQsQ0FBQyxDQUFDO1FBQ2hGLENBQUM7UUFDRCxRQUFRLENBQUMsSUFBSSxDQUFDLEVBQUUsR0FBRyxFQUFFLGFBQWEsRUFBRSxLQUFLLEVBQUUsS0FBSyxFQUFFLENBQUMsQ0FBQztJQUN0RCxDQUFDO0lBRUQsT0FBTyxRQUFRLENBQUM7QUFDbEIsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IEFybkZvcm1hdCwgQ2ZuUmVzb3VyY2UsIFN0YWNrLCBUb2tlbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0IHR5cGUgKiBhcyBlYzIgZnJvbSBcImF3cy1jZGstbGliL2F3cy1lYzJcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuLyoqXG4gKiBOZXR3b3JrIHByb3RvY29scyBzdXBwb3J0ZWQgYnkgTGFtYmRhIE1pY3JvVk0gVlBDIGVncmVzcyBjb25uZWN0b3JzLlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya1Byb3RvY29sIHtcbiAgLyoqXG4gICAqIElQdjQtb25seSBWUEMgZWdyZXNzLlxuICAgKi9cbiAgSVBWNCA9IFwiSVB2NFwiLFxuXG4gIC8qKlxuICAgKiBEdWFsLXN0YWNrIElQdjQvSVB2NiBWUEMgZWdyZXNzLlxuICAgKi9cbiAgRFVBTF9TVEFDSyA9IFwiRHVhbFN0YWNrXCIsXG59XG5cbi8qKlxuICogRGlyZWN0aW9uL3R5cGUgZm9yIGEgTGFtYmRhIE1pY3JvVk0gbmV0d29yayBjb25uZWN0b3IgcmVmZXJlbmNlLlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvcktpbmQge1xuICAvKipcbiAgICogSW5ib3VuZCBIVFRQUyBjb25uZWN0b3IgcmVmZXJlbmNlIHBhc3NlZCB0byBSdW5NaWNyb3ZtLlxuICAgKi9cbiAgSU5HUkVTUyA9IFwiaW5ncmVzc1wiLFxuXG4gIC8qKlxuICAgKiBPdXRib3VuZCBjb25uZWN0b3IgcmVmZXJlbmNlIHBhc3NlZCB0byBSdW5NaWNyb3ZtLlxuICAgKi9cbiAgRUdSRVNTID0gXCJlZ3Jlc3NcIixcblxuICAvKipcbiAgICogQVdTLW1hbmFnZWQgc2hlbGwgaW5ncmVzcyBjb25uZWN0b3IgcmVxdWlyZWQgZm9yIHNoZWxsLWF1dGgtdG9rZW4gc3VwcG9ydC5cbiAgICovXG4gIFNIRUxMX0lOR1JFU1MgPSBcInNoZWxsLWluZ3Jlc3NcIixcbn1cblxuLyoqXG4gKiBBV1MtbWFuYWdlZCBMYW1iZGEgTWljcm9WTSBuZXR3b3JrIGNvbm5lY3RvciByZWZlcmVuY2VzLlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlNaWNyb3ZtTWFuYWdlZE5ldHdvcmtDb25uZWN0b3Ige1xuICAvKipcbiAgICogRW5hYmxlIGFsbCBpbmJvdW5kIEhUVFBTIGNvbm5lY3Rpdml0eSBmb3IgYSBNaWNyb1ZNLlxuICAgKi9cbiAgQUxMX0lOR1JFU1MgPSBcIkFMTF9JTkdSRVNTXCIsXG5cbiAgLyoqXG4gICAqIEV4cGxpY2l0bHkgZGlzYWJsZSBpbmJvdW5kIEhUVFBTIGNvbm5lY3Rpdml0eSBmb3IgYSBNaWNyb1ZNLlxuICAgKi9cbiAgTk9fSU5HUkVTUyA9IFwiTk9fSU5HUkVTU1wiLFxuXG4gIC8qKlxuICAgKiBFbmFibGUgQVdTLW1hbmFnZWQgSFRUUCBpbmdyZXNzIHdpdGhvdXQgYnJvYWQgQUxMX0lOR1JFU1MuXG4gICAqL1xuICBIVFRQX0lOR1JFU1MgPSBcIkhUVFBfSU5HUkVTU1wiLFxuXG4gIC8qKlxuICAgKiBFbmFibGUgQVdTLW1hbmFnZWQgcHVibGljIGludGVybmV0IGVncmVzcyBmb3IgYSBNaWNyb1ZNLlxuICAgKi9cbiAgSU5URVJORVRfRUdSRVNTID0gXCJJTlRFUk5FVF9FR1JFU1NcIixcblxuICAvKipcbiAgICogRW5hYmxlIHNoZWxsIGluZ3Jlc3MgcmVxdWlyZWQgYnkgQ3JlYXRlTWljcm92bVNoZWxsQXV0aFRva2VuLlxuICAgKi9cbiAgU0hFTExfSU5HUkVTUyA9IFwiU0hFTExfSU5HUkVTU1wiLFxufVxuXG4vKipcbiAqIFJlZmVyZW5jZSB0byBhIExhbWJkYSBNaWNyb1ZNIG5ldHdvcmsgY29ubmVjdG9yIHVzYWJsZSBieSBNaWNyb1ZNIGltYWdlIGNvbnN0cnVjdHMuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgSUFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yIHtcbiAgLyoqXG4gICAqIFRoZSBuZXR3b3JrIGNvbm5lY3RvciBBUk4uXG4gICAqL1xuICByZWFkb25seSBuZXR3b3JrQ29ubmVjdG9yQXJuOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIE9wdGlvbmFsIGNvbm5lY3RvciBkaXJlY3Rpb24vdHlwZSB1c2VkIGJ5IEFwcFRoZW9yeSBjb25zdHJ1Y3RzIHRvIGZhaWwgY2xvc2VkIHdoZW5cbiAgICogaW5ncmVzcywgZWdyZXNzLCBvciBzaGVsbCBjb25uZWN0b3IgcmVmZXJlbmNlcyBhcmUgd2lyZWQgaW50byB0aGUgd3Jvbmcgc2xvdC5cbiAgICovXG4gIHJlYWRvbmx5IG5ldHdvcmtDb25uZWN0b3JLaW5kPzogQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JLaW5kO1xufVxuXG4vKipcbiAqIFByb3BlcnRpZXMgZm9yIGFuIGltcG9ydGVkIG9yIEFXUy1tYW5hZ2VkIE1pY3JvVk0gbmV0d29yayBjb25uZWN0b3IgcmVmZXJlbmNlLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUmVmZXJlbmNlUHJvcHMge1xuICAvKipcbiAgICogVGhlIG5ldHdvcmsgY29ubmVjdG9yIEFSTi5cbiAgICovXG4gIHJlYWRvbmx5IG5ldHdvcmtDb25uZWN0b3JBcm46IHN0cmluZztcblxuICAvKipcbiAgICogQ29ubmVjdG9yIGRpcmVjdGlvbi90eXBlLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IG5ldHdvcmtDb25uZWN0b3JLaW5kPzogQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JLaW5kO1xufVxuXG4vKipcbiAqIFByb3BlcnRpZXMgZm9yIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUHJvcHMge1xuICAvKipcbiAgICogQ2FsbGVyLXByb3ZpZGVkIFZQQyB0aGF0IG93bnMgdGhlIHN1Ym5ldHMgYW5kIHNlY3VyaXR5IGdyb3VwcyB1c2VkIGJ5IHRoZSBjb25uZWN0b3IuXG4gICAqXG4gICAqIEFwcFRoZW9yeSBkb2VzIG5vdCBzeW50aGVzaXplIGEgVlBDIGZvciBNaWNyb1ZNIGVncmVzcy4gVGhlIFZQQyBib3VuZGFyeSBpcyBwYXJ0IG9mXG4gICAqIHRoZSBhcHBsaWNhdGlvbidzIGRlcGxveW1lbnQgY29udHJhY3QuXG4gICAqL1xuICByZWFkb25seSB2cGM6IGVjMi5JVnBjO1xuXG4gIC8qKlxuICAgKiBDYWxsZXItcHJvdmlkZWQgc3VibmV0cyB3aGVyZSBMYW1iZGEgcHJvdmlzaW9ucyBjb25uZWN0b3IgRU5Jcy5cbiAgICpcbiAgICogQXQgbGVhc3Qgb25lIHN1Ym5ldCBpcyByZXF1aXJlZCBhbmQgbm8gbW9yZSB0aGFuIDE2IG1heSBiZSBzdXBwbGllZC5cbiAgICovXG4gIHJlYWRvbmx5IHN1Ym5ldHM6IGVjMi5JU3VibmV0W107XG5cbiAgLyoqXG4gICAqIENhbGxlci1wcm92aWRlZCBzZWN1cml0eSBncm91cHMgYXR0YWNoZWQgdG8gY29ubmVjdG9yIEVOSXMuXG4gICAqXG4gICAqIEFwcFRoZW9yeSByZXF1aXJlcyBleHBsaWNpdCBzZWN1cml0eSBncm91cCBjb250ZXh0IGluc3RlYWQgb2YgZmFsbGluZyBiYWNrIHRvIGEgVlBDXG4gICAqIGRlZmF1bHQgc2VjdXJpdHkgZ3JvdXAuIEF0IGxlYXN0IG9uZSBzZWN1cml0eSBncm91cCBpcyByZXF1aXJlZCBhbmQgbm8gbW9yZSB0aGFuIGZpdmVcbiAgICogbWF5IGJlIHN1cHBsaWVkLlxuICAgKi9cbiAgcmVhZG9ubHkgc2VjdXJpdHlHcm91cHM6IGVjMi5JU2VjdXJpdHlHcm91cFtdO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBwaHlzaWNhbCBuZXR3b3JrIGNvbm5lY3RvciBuYW1lLlxuICAgKlxuICAgKiBXaGVuIG9taXR0ZWQsIENsb3VkRm9ybWF0aW9uIGFzc2lnbnMgdGhlIHBoeXNpY2FsIG5hbWUuXG4gICAqL1xuICByZWFkb25seSBjb25uZWN0b3JOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBOZXR3b3JrIHByb3RvY29sIGZvciBWUEMgZWdyZXNzLlxuICAgKlxuICAgKiBAZGVmYXVsdCBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya1Byb3RvY29sLklQVjRcbiAgICovXG4gIHJlYWRvbmx5IG5ldHdvcmtQcm90b2NvbD86IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrUHJvdG9jb2w7XG5cbiAgLyoqXG4gICAqIEV4aXN0aW5nIG9wZXJhdG9yIHJvbGUgZm9yIExhbWJkYSB0byBhc3N1bWUgd2hpbGUgbWFuYWdpbmcgY29ubmVjdG9yIEVOSXMuXG4gICAqXG4gICAqIFdoZW4gb21pdHRlZCwgQXBwVGhlb3J5IGNyZWF0ZXMgYSByb2xlIHdpdGggdGhlIE1pY3JvVk0gbmV0d29yay1jb25uZWN0b3IgRU5JIHBvbGljeS5cbiAgICogQ2FsbGVyLXByb3ZpZGVkIHJvbGVzIG11c3QgYWxyZWFkeSB0cnVzdCBMYW1iZGEgYW5kIGluY2x1ZGUgdGhlIHJlcXVpcmVkIEVDMiBwZXJtaXNzaW9ucy5cbiAgICovXG4gIHJlYWRvbmx5IG9wZXJhdG9yUm9sZT86IGlhbS5JUm9sZTtcblxuICAvKipcbiAgICogT3B0aW9uYWwgbmFtZSBmb3IgdGhlIG9wZXJhdG9yIHJvbGUgd2hlbiBBcHBUaGVvcnkgY3JlYXRlcyBpdC5cbiAgICpcbiAgICogQ2Fubm90IGJlIHVzZWQgd2l0aCBvcGVyYXRvclJvbGUuXG4gICAqL1xuICByZWFkb25seSBvcGVyYXRvclJvbGVOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBZGRpdGlvbmFsIENsb3VkRm9ybWF0aW9uIHRhZ3MgdG8gYXBwbHkgdG8gdGhlIGNvbm5lY3Rvci5cbiAgICovXG4gIHJlYWRvbmx5IHRhZ3M/OiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmc+O1xufVxuXG4vKipcbiAqIEFwcFRoZW9yeSBDREsgY29uc3RydWN0IGZvciBBV1MgTGFtYmRhIE1pY3JvVk0gVlBDIGVncmVzcyBuZXR3b3JrIGNvbm5lY3RvcnMuXG4gKlxuICogVGhpcyBjb25zdHJ1Y3QgaXMgaW50ZW50aW9uYWxseSBkZXBsb3ltZW50LW9ubHk6IGl0IGNyZWF0ZXMgdGhlIENsb3VkRm9ybWF0aW9uXG4gKiBgQVdTOjpMYW1iZGE6Ok5ldHdvcmtDb25uZWN0b3JgIHJlc291cmNlIGFuZCwgdW5sZXNzIGFuIG9wZXJhdG9yIHJvbGUgaXMgc3VwcGxpZWQsXG4gKiB0aGUgSUFNIHJvbGUgTGFtYmRhIHVzZXMgdG8gbWFuYWdlIGNvbm5lY3RvciBFTklzLiBSdW50aW1lIE1pY3JvVk0gbGlmZWN5Y2xlIGFuZFxuICogY29udHJvbGxlciBiZWhhdmlvciBzdGF5cyBpbiB0aGUgQXBwVGhlb3J5IHJ1bnRpbWUgY29udHJhY3QuXG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvciBleHRlbmRzIENvbnN0cnVjdCBpbXBsZW1lbnRzIElBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvciB7XG4gIC8qKlxuICAgKiBJbXBvcnQgYW4gZXhpc3RpbmcgTGFtYmRhIE1pY3JvVk0gbmV0d29yayBjb25uZWN0b3IgQVJOIGludG8gdGhlIEFwcFRoZW9yeSBDREsgc3VyZmFjZS5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgZnJvbU5ldHdvcmtDb25uZWN0b3JBcm4oXG4gICAgc2NvcGU6IENvbnN0cnVjdCxcbiAgICBpZDogc3RyaW5nLFxuICAgIG5ldHdvcmtDb25uZWN0b3JBcm46IHN0cmluZyxcbiAgICBuZXR3b3JrQ29ubmVjdG9yS2luZD86IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZCxcbiAgKTogSUFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yIHtcbiAgICByZXR1cm4gbmV3IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUmVmZXJlbmNlKHNjb3BlLCBpZCwge1xuICAgICAgbmV0d29ya0Nvbm5lY3RvckFybixcbiAgICAgIG5ldHdvcmtDb25uZWN0b3JLaW5kLFxuICAgIH0pO1xuICB9XG5cbiAgLyoqXG4gICAqIFJlZmVyZW5jZSBhbiBBV1MtbWFuYWdlZCBMYW1iZGEgTWljcm9WTSBjb25uZWN0b3IgYnkgbmFtZS5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgYXdzTWFuYWdlZChcbiAgICBzY29wZTogQ29uc3RydWN0LFxuICAgIGlkOiBzdHJpbmcsXG4gICAgY29ubmVjdG9yOiBBcHBUaGVvcnlNaWNyb3ZtTWFuYWdlZE5ldHdvcmtDb25uZWN0b3IsXG4gICk6IElBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvciB7XG4gICAgcmV0dXJuIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUmVmZXJlbmNlLmF3c01hbmFnZWQoc2NvcGUsIGlkLCBjb25uZWN0b3IpO1xuICB9XG5cbiAgLyoqXG4gICAqIFJlZmVyZW5jZSB0aGUgQVdTLW1hbmFnZWQgQUxMX0lOR1JFU1MgY29ubmVjdG9yLlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBhbGxJbmdyZXNzKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcpOiBJQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3Ige1xuICAgIHJldHVybiBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvclJlZmVyZW5jZS5hd3NNYW5hZ2VkKFxuICAgICAgc2NvcGUsXG4gICAgICBpZCxcbiAgICAgIEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3Rvci5BTExfSU5HUkVTUyxcbiAgICApO1xuICB9XG5cbiAgLyoqXG4gICAqIFJlZmVyZW5jZSB0aGUgQVdTLW1hbmFnZWQgTk9fSU5HUkVTUyBjb25uZWN0b3IuXG4gICAqL1xuICBwdWJsaWMgc3RhdGljIG5vSW5ncmVzcyhzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nKTogSUFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yIHtcbiAgICByZXR1cm4gQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JSZWZlcmVuY2UuYXdzTWFuYWdlZChcbiAgICAgIHNjb3BlLFxuICAgICAgaWQsXG4gICAgICBBcHBUaGVvcnlNaWNyb3ZtTWFuYWdlZE5ldHdvcmtDb25uZWN0b3IuTk9fSU5HUkVTUyxcbiAgICApO1xuICB9XG5cbiAgLyoqXG4gICAqIFJlZmVyZW5jZSB0aGUgQVdTLW1hbmFnZWQgSFRUUF9JTkdSRVNTIGNvbm5lY3Rvci5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgaHR0cEluZ3Jlc3Moc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZyk6IElBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvciB7XG4gICAgcmV0dXJuIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUmVmZXJlbmNlLmF3c01hbmFnZWQoXG4gICAgICBzY29wZSxcbiAgICAgIGlkLFxuICAgICAgQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLkhUVFBfSU5HUkVTUyxcbiAgICApO1xuICB9XG5cbiAgLyoqXG4gICAqIFJlZmVyZW5jZSB0aGUgQVdTLW1hbmFnZWQgSU5URVJORVRfRUdSRVNTIGNvbm5lY3Rvci5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgaW50ZXJuZXRFZ3Jlc3Moc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZyk6IElBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvciB7XG4gICAgcmV0dXJuIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUmVmZXJlbmNlLmF3c01hbmFnZWQoXG4gICAgICBzY29wZSxcbiAgICAgIGlkLFxuICAgICAgQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLklOVEVSTkVUX0VHUkVTUyxcbiAgICApO1xuICB9XG5cbiAgLyoqXG4gICAqIFJlZmVyZW5jZSB0aGUgQVdTLW1hbmFnZWQgU0hFTExfSU5HUkVTUyBjb25uZWN0b3IgcmVxdWlyZWQgZm9yIHNoZWxsIGF1dGgtdG9rZW4gc3VwcG9ydC5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgc2hlbGxJbmdyZXNzKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcpOiBJQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3Ige1xuICAgIHJldHVybiBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvclJlZmVyZW5jZS5hd3NNYW5hZ2VkKFxuICAgICAgc2NvcGUsXG4gICAgICBpZCxcbiAgICAgIEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3Rvci5TSEVMTF9JTkdSRVNTLFxuICAgICk7XG4gIH1cblxuICAvKipcbiAgICogVGhlIGNhbGxlci1wcm92aWRlZCBWUEMgYm91bmRhcnkgZm9yIHRoaXMgY29ubmVjdG9yLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHZwYzogZWMyLklWcGM7XG5cbiAgLyoqXG4gICAqIFRoZSBjYWxsZXItcHJvdmlkZWQgc3VibmV0IElEcyB1c2VkIGJ5IHRoZSBjb25uZWN0b3IuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgc3VibmV0SWRzOiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogVGhlIGNhbGxlci1wcm92aWRlZCBzZWN1cml0eSBncm91cCBJRHMgdXNlZCBieSB0aGUgY29ubmVjdG9yLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHNlY3VyaXR5R3JvdXBJZHM6IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBUaGUgSUFNIHJvbGUgcGFzc2VkIHRvIEFXUzo6TGFtYmRhOjpOZXR3b3JrQ29ubmVjdG9yIGFzIE9wZXJhdG9yUm9sZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBvcGVyYXRvclJvbGU6IGlhbS5JUm9sZTtcblxuICAvKipcbiAgICogVGhlIHVuZGVybHlpbmcgQ2xvdWRGb3JtYXRpb24gbmV0d29yayBjb25uZWN0b3IgcmVzb3VyY2UuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgbmV0d29ya0Nvbm5lY3RvcjogQ2ZuUmVzb3VyY2U7XG5cbiAgLyoqXG4gICAqIFRoZSBuZXR3b3JrIGNvbm5lY3RvciBBUk4uXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgbmV0d29ya0Nvbm5lY3RvckFybjogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBDcmVhdGVkIGNvbm5lY3RvcnMgYXJlIFZQQyBlZ3Jlc3MgY29ubmVjdG9ycy5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBuZXR3b3JrQ29ubmVjdG9yS2luZD86IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZCA9IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZC5FR1JFU1M7XG5cbiAgLyoqXG4gICAqIFRoZSBDbG91ZEZvcm1hdGlvbiBzdGF0ZSBhdHRyaWJ1dGUgZm9yIHRoZSBuZXR3b3JrIGNvbm5lY3Rvci5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBuZXR3b3JrQ29ubmVjdG9yU3RhdGU6IHN0cmluZztcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBpZiAocHJvcHMgPT09IHVuZGVmaW5lZCB8fCBwcm9wcyA9PT0gbnVsbCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3IgcmVxdWlyZXMgcHJvcHNcIik7XG4gICAgfVxuICAgIHZhbGlkYXRlUmVxdWlyZWQocHJvcHMudnBjLCBcInZwY1wiKTtcbiAgICBpZiAocHJvcHMub3BlcmF0b3JSb2xlICYmIHByb3BzLm9wZXJhdG9yUm9sZU5hbWUpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yOiBvcGVyYXRvclJvbGVOYW1lIGNhbm5vdCBiZSB1c2VkIHdpdGggb3BlcmF0b3JSb2xlXCIpO1xuICAgIH1cblxuICAgIHRoaXMudnBjID0gcHJvcHMudnBjO1xuICAgIHRoaXMuc3VibmV0SWRzID0gbm9ybWFsaXplUmVzb3VyY2VJZHMocHJvcHMuc3VibmV0cywgXCJzdWJuZXRzXCIsIChzdWJuZXQpID0+IHN1Ym5ldC5zdWJuZXRJZCwgMSwgMTYpO1xuICAgIHRoaXMuc2VjdXJpdHlHcm91cElkcyA9IG5vcm1hbGl6ZVJlc291cmNlSWRzKFxuICAgICAgcHJvcHMuc2VjdXJpdHlHcm91cHMsXG4gICAgICBcInNlY3VyaXR5R3JvdXBzXCIsXG4gICAgICAoc2VjdXJpdHlHcm91cCkgPT4gc2VjdXJpdHlHcm91cC5zZWN1cml0eUdyb3VwSWQsXG4gICAgICAxLFxuICAgICAgNSxcbiAgICApO1xuXG4gICAgY29uc3QgY29ubmVjdG9yTmFtZSA9IG5vcm1hbGl6ZU9wdGlvbmFsQ29ubmVjdG9yTmFtZShwcm9wcy5jb25uZWN0b3JOYW1lKTtcbiAgICBjb25zdCBwcm90b2NvbCA9IG5vcm1hbGl6ZU5ldHdvcmtQcm90b2NvbChwcm9wcy5uZXR3b3JrUHJvdG9jb2wpO1xuXG4gICAgY29uc3QgY3JlYXRlZE9wZXJhdG9yUm9sZSA9IHByb3BzLm9wZXJhdG9yUm9sZVxuICAgICAgPyB1bmRlZmluZWRcbiAgICAgIDogbmV3IGlhbS5Sb2xlKHRoaXMsIFwiT3BlcmF0b3JSb2xlXCIsIHtcbiAgICAgICAgICByb2xlTmFtZTogcHJvcHMub3BlcmF0b3JSb2xlTmFtZSxcbiAgICAgICAgICBkZXNjcmlwdGlvbjogXCJBcHBUaGVvcnkgTGFtYmRhIE1pY3JvVk0gbmV0d29yayBjb25uZWN0b3Igb3BlcmF0b3Igcm9sZVwiLFxuICAgICAgICAgIGFzc3VtZWRCeTogbmV3IGlhbS5TZXJ2aWNlUHJpbmNpcGFsKFwibGFtYmRhLmFtYXpvbmF3cy5jb21cIiksXG4gICAgICAgIH0pO1xuICAgIGlmIChjcmVhdGVkT3BlcmF0b3JSb2xlKSB7XG4gICAgICBhZGRPcGVyYXRvclJvbGVQb2xpY3koY3JlYXRlZE9wZXJhdG9yUm9sZSwgdGhpcy5zdWJuZXRJZHMsIHRoaXMuc2VjdXJpdHlHcm91cElkcyk7XG4gICAgfVxuICAgIHRoaXMub3BlcmF0b3JSb2xlID0gcHJvcHMub3BlcmF0b3JSb2xlID8/IGNyZWF0ZWRPcGVyYXRvclJvbGUhO1xuXG4gICAgdGhpcy5uZXR3b3JrQ29ubmVjdG9yID0gbmV3IENmblJlc291cmNlKHRoaXMsIFwiTmV0d29ya0Nvbm5lY3RvclwiLCB7XG4gICAgICB0eXBlOiBcIkFXUzo6TGFtYmRhOjpOZXR3b3JrQ29ubmVjdG9yXCIsXG4gICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgIC4uLihjb25uZWN0b3JOYW1lID8geyBOYW1lOiBjb25uZWN0b3JOYW1lIH0gOiB7fSksXG4gICAgICAgIE9wZXJhdG9yUm9sZTogdGhpcy5vcGVyYXRvclJvbGUucm9sZUFybixcbiAgICAgICAgQ29uZmlndXJhdGlvbjoge1xuICAgICAgICAgIFZwY0VncmVzc0NvbmZpZ3VyYXRpb246IHtcbiAgICAgICAgICAgIEFzc29jaWF0ZWRDb21wdXRlUmVzb3VyY2VUeXBlczogW1wiTWljcm9WbVwiXSxcbiAgICAgICAgICAgIE5ldHdvcmtQcm90b2NvbDogcHJvdG9jb2wsXG4gICAgICAgICAgICBTZWN1cml0eUdyb3VwSWRzOiB0aGlzLnNlY3VyaXR5R3JvdXBJZHMsXG4gICAgICAgICAgICBTdWJuZXRJZHM6IHRoaXMuc3VibmV0SWRzLFxuICAgICAgICAgIH0sXG4gICAgICAgIH0sXG4gICAgICAgIFRhZ3M6IHJlbmRlclRhZ3MocHJvcHMudGFncyksXG4gICAgICB9LFxuICAgIH0pO1xuICAgIGlmIChjcmVhdGVkT3BlcmF0b3JSb2xlKSB7XG4gICAgICB0aGlzLm5ldHdvcmtDb25uZWN0b3Iubm9kZS5hZGREZXBlbmRlbmN5KGNyZWF0ZWRPcGVyYXRvclJvbGUpO1xuICAgIH1cblxuICAgIHRoaXMubmV0d29ya0Nvbm5lY3RvckFybiA9IHRoaXMubmV0d29ya0Nvbm5lY3Rvci5yZWY7XG4gICAgdGhpcy5uZXR3b3JrQ29ubmVjdG9yU3RhdGUgPSB0aGlzLm5ldHdvcmtDb25uZWN0b3IuZ2V0QXR0KFwiU3RhdGVcIikudG9TdHJpbmcoKTtcbiAgfVxufVxuXG4vKipcbiAqIEFwcFRoZW9yeSBDREsgcmVmZXJlbmNlIHRvIGFuIGV4aXN0aW5nIG9yIEFXUy1tYW5hZ2VkIExhbWJkYSBNaWNyb1ZNIG5ldHdvcmsgY29ubmVjdG9yLlxuICpcbiAqIFRoaXMgY29uc3RydWN0IGludGVudGlvbmFsbHkgc3ludGhlc2l6ZXMgbm8gcmVzb3VyY2VzLiBJdCBnaXZlcyBjb250cm9sbGVyL2ltYWdlIGNvbnN0cnVjdHMgYVxuICogdHlwZWQgY29ubmVjdG9yIHJlZmVyZW5jZSB3aXRob3V0IHJlcXVpcmluZyBjYWxsZXJzIHRvIHBhc3MgcmF3IHN0cmluZ3MgdGhyb3VnaCBkZXBsb3ltZW50IGNvZGUuXG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvclJlZmVyZW5jZSBleHRlbmRzIENvbnN0cnVjdCBpbXBsZW1lbnRzIElBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvciB7XG4gIC8qKlxuICAgKiBJbXBvcnQgYW4gZXhpc3RpbmcgTGFtYmRhIE1pY3JvVk0gbmV0d29yayBjb25uZWN0b3IgQVJOIGludG8gdGhlIEFwcFRoZW9yeSBDREsgc3VyZmFjZS5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgZnJvbU5ldHdvcmtDb25uZWN0b3JBcm4oXG4gICAgc2NvcGU6IENvbnN0cnVjdCxcbiAgICBpZDogc3RyaW5nLFxuICAgIG5ldHdvcmtDb25uZWN0b3JBcm46IHN0cmluZyxcbiAgICBuZXR3b3JrQ29ubmVjdG9yS2luZD86IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZCxcbiAgKTogSUFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yIHtcbiAgICByZXR1cm4gbmV3IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUmVmZXJlbmNlKHNjb3BlLCBpZCwge1xuICAgICAgbmV0d29ya0Nvbm5lY3RvckFybixcbiAgICAgIG5ldHdvcmtDb25uZWN0b3JLaW5kLFxuICAgIH0pO1xuICB9XG5cbiAgLyoqXG4gICAqIFJlZmVyZW5jZSBhbiBBV1MtbWFuYWdlZCBMYW1iZGEgTWljcm9WTSBjb25uZWN0b3IgYnkgbmFtZS5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgYXdzTWFuYWdlZChcbiAgICBzY29wZTogQ29uc3RydWN0LFxuICAgIGlkOiBzdHJpbmcsXG4gICAgY29ubmVjdG9yOiBBcHBUaGVvcnlNaWNyb3ZtTWFuYWdlZE5ldHdvcmtDb25uZWN0b3IsXG4gICk6IElBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvciB7XG4gICAgY29uc3QgbWFuYWdlZCA9IG5vcm1hbGl6ZU1hbmFnZWRDb25uZWN0b3IoY29ubmVjdG9yKTtcbiAgICByZXR1cm4gbmV3IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUmVmZXJlbmNlKHNjb3BlLCBpZCwge1xuICAgICAgbmV0d29ya0Nvbm5lY3RvckFybjogbWFuYWdlZENvbm5lY3RvckFybihzY29wZSwgbWFuYWdlZCksXG4gICAgICBuZXR3b3JrQ29ubmVjdG9yS2luZDogbWFuYWdlZENvbm5lY3RvcktpbmQobWFuYWdlZCksXG4gICAgfSk7XG4gIH1cblxuICAvKipcbiAgICogVGhlIG5ldHdvcmsgY29ubmVjdG9yIEFSTi5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBuZXR3b3JrQ29ubmVjdG9yQXJuOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIE9wdGlvbmFsIGNvbm5lY3RvciBkaXJlY3Rpb24vdHlwZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBuZXR3b3JrQ29ubmVjdG9yS2luZD86IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZDtcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JSZWZlcmVuY2VQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBpZiAocHJvcHMgPT09IHVuZGVmaW5lZCB8fCBwcm9wcyA9PT0gbnVsbCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JSZWZlcmVuY2UgcmVxdWlyZXMgcHJvcHNcIik7XG4gICAgfVxuXG4gICAgdGhpcy5uZXR3b3JrQ29ubmVjdG9yQXJuID0gbm9ybWFsaXplTmV0d29ya0Nvbm5lY3RvckFybihwcm9wcy5uZXR3b3JrQ29ubmVjdG9yQXJuKTtcbiAgICB0aGlzLm5ldHdvcmtDb25uZWN0b3JLaW5kID0gbm9ybWFsaXplTmV0d29ya0Nvbm5lY3RvcktpbmQocHJvcHMubmV0d29ya0Nvbm5lY3RvcktpbmQpO1xuICB9XG59XG5cbmZ1bmN0aW9uIHZhbGlkYXRlUmVxdWlyZWQodmFsdWU6IHVua25vd24sIHByb3BOYW1lOiBzdHJpbmcpOiB2b2lkIHtcbiAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQgfHwgdmFsdWUgPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yIHJlcXVpcmVzIHByb3BzLiR7cHJvcE5hbWV9YCk7XG4gIH1cbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplUmVzb3VyY2VJZHM8VD4oXG4gIHJlc291cmNlczogcmVhZG9ubHkgVFtdIHwgdW5kZWZpbmVkLFxuICBwcm9wTmFtZTogc3RyaW5nLFxuICBpZE9mOiAocmVzb3VyY2U6IFQpID0+IHN0cmluZyxcbiAgbWluOiBudW1iZXIsXG4gIG1heDogbnVtYmVyLFxuKTogc3RyaW5nW10ge1xuICBpZiAoIXJlc291cmNlcyB8fCByZXNvdXJjZXMubGVuZ3RoIDwgbWluKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvciByZXF1aXJlcyBhdCBsZWFzdCAke21pbn0gJHtwcm9wTmFtZX0gZW50cnlgKTtcbiAgfVxuICBpZiAocmVzb3VyY2VzLmxlbmd0aCA+IG1heCkge1xuICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3Igc3VwcG9ydHMgYXQgbW9zdCAke21heH0gJHtwcm9wTmFtZX0gZW50cmllc2ApO1xuICB9XG5cbiAgY29uc3QgaWRzID0gcmVzb3VyY2VzLm1hcCgocmVzb3VyY2UsIGluZGV4KSA9PiB7XG4gICAgdmFsaWRhdGVSZXF1aXJlZChyZXNvdXJjZSwgYCR7cHJvcE5hbWV9WyR7aW5kZXh9XWApO1xuICAgIGNvbnN0IHJhdyA9IGlkT2YocmVzb3VyY2UpO1xuICAgIHZhbGlkYXRlUmVxdWlyZWQocmF3LCBgJHtwcm9wTmFtZX1bJHtpbmRleH1dLmlkYCk7XG4gICAgY29uc3Qgbm9ybWFsaXplZCA9IFN0cmluZyhyYXcpLnRyaW0oKTtcbiAgICBpZiAoIW5vcm1hbGl6ZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3IgcmVxdWlyZXMgJHtwcm9wTmFtZX1bJHtpbmRleH1dIHRvIGhhdmUgYW4gaWRgKTtcbiAgICB9XG4gICAgcmV0dXJuIG5vcm1hbGl6ZWQ7XG4gIH0pO1xuXG4gIGNvbnN0IHNlZW4gPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgZm9yIChjb25zdCBpZCBvZiBpZHMpIHtcbiAgICBpZiAoVG9rZW4uaXNVbnJlc29sdmVkKGlkKSkge1xuICAgICAgY29udGludWU7XG4gICAgfVxuICAgIGlmIChzZWVuLmhhcyhpZCkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3IgZG9lcyBub3QgYWxsb3cgZHVwbGljYXRlICR7cHJvcE5hbWV9IGlkc2ApO1xuICAgIH1cbiAgICBzZWVuLmFkZChpZCk7XG4gIH1cblxuICByZXR1cm4gaWRzO1xufVxuXG5mdW5jdGlvbiBub3JtYWxpemVPcHRpb25hbENvbm5lY3Rvck5hbWUobmFtZT86IHN0cmluZyk6IHN0cmluZyB8IHVuZGVmaW5lZCB7XG4gIGlmIChuYW1lID09PSB1bmRlZmluZWQpIHtcbiAgICByZXR1cm4gdW5kZWZpbmVkO1xuICB9XG4gIGNvbnN0IG5vcm1hbGl6ZWQgPSBuYW1lLnRyaW0oKTtcbiAgaWYgKCFub3JtYWxpemVkKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3I6IGNvbm5lY3Rvck5hbWUgY2Fubm90IGJlIGVtcHR5XCIpO1xuICB9XG4gIGlmICghVG9rZW4uaXNVbnJlc29sdmVkKG5vcm1hbGl6ZWQpICYmICEvXltBLVphLXowLTlfLV17MSw2NH0kLy50ZXN0KG5vcm1hbGl6ZWQpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgXCJBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvcjogY29ubmVjdG9yTmFtZSBtdXN0IGJlIDEtNjQgY2hhcmFjdGVycyB1c2luZyBsZXR0ZXJzLCBudW1iZXJzLCBoeXBoZW5zLCBvciB1bmRlcnNjb3Jlc1wiLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIG5vcm1hbGl6ZWQ7XG59XG5cbmZ1bmN0aW9uIG5vcm1hbGl6ZU5ldHdvcmtQcm90b2NvbChcbiAgcHJvdG9jb2w6IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrUHJvdG9jb2wgfCBzdHJpbmcgfCB1bmRlZmluZWQsXG4pOiBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya1Byb3RvY29sIHtcbiAgY29uc3Qgbm9ybWFsaXplZCA9IFN0cmluZyhwcm90b2NvbCA/PyBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya1Byb3RvY29sLklQVjQpXG4gICAgLnRyaW0oKVxuICAgIC50b0xvd2VyQ2FzZSgpXG4gICAgLnJlcGxhY2UoL1tfLV0vZywgXCJcIik7XG4gIGlmIChub3JtYWxpemVkID09PSBcImlwdjRcIikge1xuICAgIHJldHVybiBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya1Byb3RvY29sLklQVjQ7XG4gIH1cbiAgaWYgKG5vcm1hbGl6ZWQgPT09IFwiZHVhbHN0YWNrXCIpIHtcbiAgICByZXR1cm4gQXBwVGhlb3J5TWljcm92bU5ldHdvcmtQcm90b2NvbC5EVUFMX1NUQUNLO1xuICB9XG4gIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yOiBuZXR3b3JrUHJvdG9jb2wgbXVzdCBiZSBJUHY0IG9yIER1YWxTdGFja1wiKTtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplTmV0d29ya0Nvbm5lY3RvckFybihhcm46IHN0cmluZyB8IHVuZGVmaW5lZCk6IHN0cmluZyB7XG4gIGlmIChhcm4gPT09IHVuZGVmaW5lZCB8fCBhcm4gPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvclJlZmVyZW5jZSByZXF1aXJlcyBwcm9wcy5uZXR3b3JrQ29ubmVjdG9yQXJuXCIpO1xuICB9XG4gIGNvbnN0IG5vcm1hbGl6ZWQgPSBTdHJpbmcoYXJuKS50cmltKCk7XG4gIGlmICghbm9ybWFsaXplZCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yUmVmZXJlbmNlIHJlcXVpcmVzIHByb3BzLm5ldHdvcmtDb25uZWN0b3JBcm5cIik7XG4gIH1cbiAgaWYgKCFUb2tlbi5pc1VucmVzb2x2ZWQoYXJuKSAmJiAvXFxzLy50ZXN0KG5vcm1hbGl6ZWQpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JSZWZlcmVuY2U6IG5ldHdvcmtDb25uZWN0b3JBcm4gbXVzdCBub3QgY29udGFpbiB3aGl0ZXNwYWNlXCIpO1xuICB9XG4gIGlmICghVG9rZW4uaXNVbnJlc29sdmVkKGFybikgJiYgbm9ybWFsaXplZC5sZW5ndGggPiAyMDQ4KSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JSZWZlcmVuY2U6IG5ldHdvcmtDb25uZWN0b3JBcm4gbXVzdCBiZSBhdCBtb3N0IDIwNDggY2hhcmFjdGVyc1wiKTtcbiAgfVxuICByZXR1cm4gbm9ybWFsaXplZDtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplTmV0d29ya0Nvbm5lY3RvcktpbmQoXG4gIGtpbmQ6IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZCB8IHN0cmluZyB8IHVuZGVmaW5lZCxcbik6IEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZCB8IHVuZGVmaW5lZCB7XG4gIGlmIChraW5kID09PSB1bmRlZmluZWQpIHtcbiAgICByZXR1cm4gdW5kZWZpbmVkO1xuICB9XG4gIGNvbnN0IG5vcm1hbGl6ZWQgPSBTdHJpbmcoa2luZCkudHJpbSgpLnRvTG93ZXJDYXNlKCkucmVwbGFjZSgvW18tXS9nLCBcIlwiKTtcbiAgaWYgKG5vcm1hbGl6ZWQgPT09IFwiaW5ncmVzc1wiKSB7XG4gICAgcmV0dXJuIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZC5JTkdSRVNTO1xuICB9XG4gIGlmIChub3JtYWxpemVkID09PSBcImVncmVzc1wiKSB7XG4gICAgcmV0dXJuIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZC5FR1JFU1M7XG4gIH1cbiAgaWYgKG5vcm1hbGl6ZWQgPT09IFwic2hlbGxpbmdyZXNzXCIpIHtcbiAgICByZXR1cm4gQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JLaW5kLlNIRUxMX0lOR1JFU1M7XG4gIH1cbiAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JSZWZlcmVuY2U6IG5ldHdvcmtDb25uZWN0b3JLaW5kIG11c3QgYmUgaW5ncmVzcywgZWdyZXNzLCBvciBzaGVsbC1pbmdyZXNzXCIpO1xufVxuXG5mdW5jdGlvbiBub3JtYWxpemVNYW5hZ2VkQ29ubmVjdG9yKFxuICBjb25uZWN0b3I6IEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3RvciB8IHN0cmluZyB8IHVuZGVmaW5lZCxcbik6IEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3RvciB7XG4gIGlmIChjb25uZWN0b3IgPT09IHVuZGVmaW5lZCB8fCBjb25uZWN0b3IgPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvclJlZmVyZW5jZSByZXF1aXJlcyBhIG1hbmFnZWQgY29ubmVjdG9yIG5hbWVcIik7XG4gIH1cbiAgY29uc3Qgbm9ybWFsaXplZCA9IFN0cmluZyhjb25uZWN0b3IpLnRyaW0oKS50b1VwcGVyQ2FzZSgpLnJlcGxhY2UoL1stXFxzXS9nLCBcIl9cIik7XG4gIHN3aXRjaCAobm9ybWFsaXplZCkge1xuICAgIGNhc2UgQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLkFMTF9JTkdSRVNTOlxuICAgICAgcmV0dXJuIEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3Rvci5BTExfSU5HUkVTUztcbiAgICBjYXNlIEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3Rvci5OT19JTkdSRVNTOlxuICAgICAgcmV0dXJuIEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3Rvci5OT19JTkdSRVNTO1xuICAgIGNhc2UgQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLkhUVFBfSU5HUkVTUzpcbiAgICAgIHJldHVybiBBcHBUaGVvcnlNaWNyb3ZtTWFuYWdlZE5ldHdvcmtDb25uZWN0b3IuSFRUUF9JTkdSRVNTO1xuICAgIGNhc2UgQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLklOVEVSTkVUX0VHUkVTUzpcbiAgICAgIHJldHVybiBBcHBUaGVvcnlNaWNyb3ZtTWFuYWdlZE5ldHdvcmtDb25uZWN0b3IuSU5URVJORVRfRUdSRVNTO1xuICAgIGNhc2UgQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLlNIRUxMX0lOR1JFU1M6XG4gICAgICByZXR1cm4gQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLlNIRUxMX0lOR1JFU1M7XG4gICAgZGVmYXVsdDpcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgXCJBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvclJlZmVyZW5jZTogbWFuYWdlZCBjb25uZWN0b3IgbXVzdCBiZSBBTExfSU5HUkVTUywgTk9fSU5HUkVTUywgSFRUUF9JTkdSRVNTLCBJTlRFUk5FVF9FR1JFU1MsIG9yIFNIRUxMX0lOR1JFU1NcIixcbiAgICAgICk7XG4gIH1cbn1cblxuZnVuY3Rpb24gbWFuYWdlZENvbm5lY3RvcktpbmQoXG4gIGNvbm5lY3RvcjogQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLFxuKTogQXBwVGhlb3J5TWljcm92bU5ldHdvcmtDb25uZWN0b3JLaW5kIHtcbiAgaWYgKGNvbm5lY3RvciA9PT0gQXBwVGhlb3J5TWljcm92bU1hbmFnZWROZXR3b3JrQ29ubmVjdG9yLklOVEVSTkVUX0VHUkVTUykge1xuICAgIHJldHVybiBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvcktpbmQuRUdSRVNTO1xuICB9XG4gIGlmIChjb25uZWN0b3IgPT09IEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3Rvci5TSEVMTF9JTkdSRVNTKSB7XG4gICAgcmV0dXJuIEFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yS2luZC5TSEVMTF9JTkdSRVNTO1xuICB9XG4gIHJldHVybiBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvcktpbmQuSU5HUkVTUztcbn1cblxuZnVuY3Rpb24gbWFuYWdlZENvbm5lY3RvckFybihzY29wZTogQ29uc3RydWN0LCBjb25uZWN0b3I6IEFwcFRoZW9yeU1pY3Jvdm1NYW5hZ2VkTmV0d29ya0Nvbm5lY3Rvcik6IHN0cmluZyB7XG4gIGNvbnN0IHN0YWNrID0gU3RhY2sub2Yoc2NvcGUpO1xuICByZXR1cm4gc3RhY2suZm9ybWF0QXJuKHtcbiAgICBzZXJ2aWNlOiBcImxhbWJkYVwiLFxuICAgIGFjY291bnQ6IFwiYXdzXCIsXG4gICAgcmVzb3VyY2U6IFwibmV0d29yay1jb25uZWN0b3JcIixcbiAgICByZXNvdXJjZU5hbWU6IGBhd3MtbmV0d29yay1jb25uZWN0b3I6JHtjb25uZWN0b3J9YCxcbiAgICBhcm5Gb3JtYXQ6IEFybkZvcm1hdC5DT0xPTl9SRVNPVVJDRV9OQU1FLFxuICB9KTtcbn1cblxuZnVuY3Rpb24gYWRkT3BlcmF0b3JSb2xlUG9saWN5KHJvbGU6IGlhbS5Sb2xlLCBzdWJuZXRJZHM6IHN0cmluZ1tdLCBzZWN1cml0eUdyb3VwSWRzOiBzdHJpbmdbXSk6IHZvaWQge1xuICBjb25zdCBzdGFjayA9IFN0YWNrLm9mKHJvbGUpO1xuICBjb25zdCBuZXR3b3JrSW50ZXJmYWNlQXJuID0gZWMyQXJuKHN0YWNrLCBcIm5ldHdvcmstaW50ZXJmYWNlXCIsIFwiKlwiKTtcbiAgY29uc3Qgc3VibmV0QXJucyA9IHN1Ym5ldElkcy5tYXAoKHN1Ym5ldElkKSA9PiBlYzJBcm4oc3RhY2ssIFwic3VibmV0XCIsIHN1Ym5ldElkKSk7XG4gIGNvbnN0IHNlY3VyaXR5R3JvdXBBcm5zID0gc2VjdXJpdHlHcm91cElkcy5tYXAoKHNlY3VyaXR5R3JvdXBJZCkgPT4gZWMyQXJuKHN0YWNrLCBcInNlY3VyaXR5LWdyb3VwXCIsIHNlY3VyaXR5R3JvdXBJZCkpO1xuXG4gIHJvbGUuYWRkVG9Qb2xpY3koXG4gICAgbmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgc2lkOiBcIkNyZWF0ZUNvbm5lY3Rvck5ldHdvcmtJbnRlcmZhY2VzXCIsXG4gICAgICBhY3Rpb25zOiBbXCJlYzI6Q3JlYXRlTmV0d29ya0ludGVyZmFjZVwiXSxcbiAgICAgIHJlc291cmNlczogW25ldHdvcmtJbnRlcmZhY2VBcm4sIC4uLnN1Ym5ldEFybnMsIC4uLnNlY3VyaXR5R3JvdXBBcm5zXSxcbiAgICB9KSxcbiAgKTtcbiAgcm9sZS5hZGRUb1BvbGljeShcbiAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICBzaWQ6IFwiVGFnQ29ubmVjdG9yTmV0d29ya0ludGVyZmFjZXNcIixcbiAgICAgIGFjdGlvbnM6IFtcImVjMjpDcmVhdGVUYWdzXCJdLFxuICAgICAgcmVzb3VyY2VzOiBbbmV0d29ya0ludGVyZmFjZUFybl0sXG4gICAgICBjb25kaXRpb25zOiB7XG4gICAgICAgIFN0cmluZ0VxdWFsczoge1xuICAgICAgICAgIFwiZWMyOk1hbmFnZWRSZXNvdXJjZU9wZXJhdG9yXCI6IFwibmV0d29yay1jb25uZWN0b3JzLmxhbWJkYS5hbWF6b25hd3MuY29tXCIsXG4gICAgICAgIH0sXG4gICAgICB9LFxuICAgIH0pLFxuICApO1xuICByb2xlLmFkZFRvUG9saWN5KFxuICAgIG5ldyBpYW0uUG9saWN5U3RhdGVtZW50KHtcbiAgICAgIHNpZDogXCJEZXNjcmliZUNvbm5lY3Rvck5ldHdvcmtDb250ZXh0XCIsXG4gICAgICBhY3Rpb25zOiBbXG4gICAgICAgIFwiZWMyOkRlc2NyaWJlTmV0d29ya0ludGVyZmFjZXNcIixcbiAgICAgICAgXCJlYzI6RGVzY3JpYmVTZWN1cml0eUdyb3Vwc1wiLFxuICAgICAgICBcImVjMjpEZXNjcmliZVN1Ym5ldHNcIixcbiAgICAgICAgXCJlYzI6RGVzY3JpYmVWcGNzXCIsXG4gICAgICBdLFxuICAgICAgcmVzb3VyY2VzOiBbXCIqXCJdLFxuICAgIH0pLFxuICApO1xufVxuXG5mdW5jdGlvbiBlYzJBcm4oc3RhY2s6IFN0YWNrLCByZXNvdXJjZTogc3RyaW5nLCByZXNvdXJjZU5hbWU6IHN0cmluZyk6IHN0cmluZyB7XG4gIHJldHVybiBzdGFjay5mb3JtYXRBcm4oe1xuICAgIHNlcnZpY2U6IFwiZWMyXCIsXG4gICAgcmVzb3VyY2UsXG4gICAgcmVzb3VyY2VOYW1lLFxuICAgIGFybkZvcm1hdDogQXJuRm9ybWF0LlNMQVNIX1JFU09VUkNFX05BTUUsXG4gIH0pO1xufVxuXG5mdW5jdGlvbiByZW5kZXJUYWdzKHRhZ3M/OiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmc+KTogQXJyYXk8eyBLZXk6IHN0cmluZzsgVmFsdWU6IHN0cmluZyB9PiB7XG4gIGNvbnN0IHJlbmRlcmVkOiBBcnJheTx7IEtleTogc3RyaW5nOyBWYWx1ZTogc3RyaW5nIH0+ID0gW1xuICAgIHsgS2V5OiBcIkZyYW1ld29ya1wiLCBWYWx1ZTogXCJBcHBUaGVvcnlcIiB9LFxuICAgIHsgS2V5OiBcIkNvbXBvbmVudFwiLCBWYWx1ZTogXCJNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvclwiIH0sXG4gIF07XG5cbiAgZm9yIChjb25zdCBba2V5LCB2YWx1ZV0gb2YgT2JqZWN0LmVudHJpZXModGFncyA/PyB7fSkuc29ydCgoW2FdLCBbYl0pID0+IGEubG9jYWxlQ29tcGFyZShiKSkpIHtcbiAgICBjb25zdCBub3JtYWxpemVkS2V5ID0ga2V5LnRyaW0oKTtcbiAgICBpZiAoIW5vcm1hbGl6ZWRLZXkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yOiB0YWcga2V5cyBjYW5ub3QgYmUgZW1wdHlcIik7XG4gICAgfVxuICAgIHJlbmRlcmVkLnB1c2goeyBLZXk6IG5vcm1hbGl6ZWRLZXksIFZhbHVlOiB2YWx1ZSB9KTtcbiAgfVxuXG4gIHJldHVybiByZW5kZXJlZDtcbn1cbiJdfQ==