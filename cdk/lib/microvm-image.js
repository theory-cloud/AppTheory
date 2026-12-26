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
exports.AppTheoryMicrovmImage = exports.AppTheoryMicrovmHookMode = exports.AppTheoryMicrovmImageCpuArchitecture = exports.AppTheoryMicrovmImageOsCapability = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const lambda = __importStar(require("aws-cdk-lib/aws-lambda"));
const custom_resources_1 = require("aws-cdk-lib/custom-resources");
const constructs_1 = require("constructs");
const microvm_image_prune_handler_1 = require("./private/microvm-image-prune-handler");
/**
 * Additional OS capabilities supported by Lambda MicroVM images.
 */
var AppTheoryMicrovmImageOsCapability;
(function (AppTheoryMicrovmImageOsCapability) {
    /**
     * Grants all currently supported MicroVM OS capabilities.
     */
    AppTheoryMicrovmImageOsCapability["ALL"] = "ALL";
})(AppTheoryMicrovmImageOsCapability || (exports.AppTheoryMicrovmImageOsCapability = AppTheoryMicrovmImageOsCapability = {}));
/**
 * CPU architectures supported by Lambda MicroVM images.
 */
var AppTheoryMicrovmImageCpuArchitecture;
(function (AppTheoryMicrovmImageCpuArchitecture) {
    /**
     * ARM64 MicroVM image architecture.
     */
    AppTheoryMicrovmImageCpuArchitecture["ARM_64"] = "ARM_64";
})(AppTheoryMicrovmImageCpuArchitecture || (exports.AppTheoryMicrovmImageCpuArchitecture = AppTheoryMicrovmImageCpuArchitecture = {}));
/**
 * Lifecycle hook mode for Lambda MicroVM image hooks.
 */
var AppTheoryMicrovmHookMode;
(function (AppTheoryMicrovmHookMode) {
    /**
     * Disable the lifecycle hook.
     */
    AppTheoryMicrovmHookMode["DISABLED"] = "DISABLED";
    /**
     * Enable the lifecycle hook.
     */
    AppTheoryMicrovmHookMode["ENABLED"] = "ENABLED";
})(AppTheoryMicrovmHookMode || (exports.AppTheoryMicrovmHookMode = AppTheoryMicrovmHookMode = {}));
/**
 * AppTheory CDK construct for AWS Lambda MicroVM images.
 *
 * This construct is intentionally deployment-only: it creates the CloudFormation
 * `AWS::Lambda::MicrovmImage` resource from caller-provided code artifact, base image,
 * build role, lifecycle hooks, logging configuration, resource requirements, and
 * AppTheory MicroVM network-connector references. Runtime controller behavior stays in
 * the AppTheory runtime contract.
 */
class AppTheoryMicrovmImage extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryMicrovmImage", version: "7.13.0-rc" };
    /**
     * The underlying CloudFormation MicroVM image resource.
     */
    microvmImage;
    /**
     * The MicroVM image name returned by Ref.
     */
    microvmImageName;
    /**
     * The ARN of the MicroVM image.
     */
    microvmImageArn;
    /**
     * The normalized deployment-owned runtime logging posture for this image.
     */
    logging;
    /**
     * The current image state.
     */
    microvmImageState;
    /**
     * The latest active image version.
     */
    latestActiveImageVersion;
    /**
     * The latest failed image version, if any.
     */
    latestFailedImageVersion;
    /**
     * The timestamp when the image was created.
     */
    createdAt;
    /**
     * The timestamp when the image was last updated.
     */
    updatedAt;
    constructor(scope, id, props) {
        super(scope, id);
        if (props === undefined || props === null) {
            throw new Error("AppTheoryMicrovmImage requires props");
        }
        const name = normalizeName(props.name);
        const description = normalizeRequiredString(props.description, "description");
        const baseImageArn = normalizeNoWhitespaceString(props.baseImageArn, "baseImageArn", 2048);
        const baseImageVersion = normalizeNoWhitespaceString(props.baseImageVersion, "baseImageVersion", 2048);
        const buildRoleArn = normalizeBuildRoleArn(props.buildRoleArn);
        const codeArtifact = renderCodeArtifact(props.codeArtifact);
        const egressNetworkConnectors = normalizeConnectorReferences(props.egressNetworkConnectors);
        const hooks = renderHooks(props.hooks);
        const logging = normalizeLogging(props.logging);
        const resources = renderResources(props.resources);
        const additionalOsCapabilities = normalizeAdditionalOsCapabilities(props.additionalOsCapabilities);
        const cpuConfigurations = renderCpuConfigurations(props.cpuConfigurations);
        const environmentVariables = renderEnvironmentVariables(props.environmentVariables);
        const renderedImageProperties = {
            AdditionalOsCapabilities: additionalOsCapabilities,
            BaseImageArn: baseImageArn,
            BaseImageVersion: baseImageVersion,
            BuildRoleArn: buildRoleArn,
            CodeArtifact: codeArtifact,
            CpuConfigurations: cpuConfigurations,
            Description: description,
            EgressNetworkConnectors: egressNetworkConnectors,
            EnvironmentVariables: environmentVariables,
            Hooks: hooks,
            Logging: renderLogging(logging),
            Name: name,
            Resources: resources,
            Tags: renderTags(props.tags),
        };
        this.microvmImage = new aws_cdk_lib_1.CfnResource(this, "MicrovmImage", {
            type: "AWS::Lambda::MicrovmImage",
            properties: renderedImageProperties,
        });
        this.microvmImageName = this.microvmImage.ref;
        this.microvmImageArn = this.microvmImage.getAtt("ImageArn").toString();
        this.logging = logging;
        this.microvmImageState = this.microvmImage.getAtt("State").toString();
        this.latestActiveImageVersion = this.microvmImage.getAtt("LatestActiveImageVersion").toString();
        this.latestFailedImageVersion = this.microvmImage.getAtt("LatestFailedImageVersion").toString();
        this.createdAt = this.microvmImage.getAtt("CreatedAt").toString();
        this.updatedAt = this.microvmImage.getAtt("UpdatedAt").toString();
        this.wireVersionPruning(renderedImageProperties, name);
    }
    /**
     * Wires the always-on version-pruning custom resource.
     *
     * Every CloudFormation create/update that touches the image — signaled by a
     * change to the mirrored image properties — runs the prune handler BEFORE the
     * `AWS::Lambda::MicrovmImage` update creates a new version: the image resource
     * carries an explicit `DependsOn` on the prune custom resource so CloudFormation
     * orders the prune first. The handler deletes obsolete versions and then waits
     * for the PARENT image to reach a terminal updatable state before it returns,
     * because `DeleteMicrovmImageVersion` is asynchronous with respect to the
     * parent image state: the image leaves its stable state for several seconds
     * after a delete call returns, and an update issued in that window is refused
     * by the control plane ("Cannot update MicroVM Image in its current state").
     * `DependsOn` only orders custom resource completion, not the downstream image
     * state settling, so the wait is what makes the edge sufficient. That wait is
     * bounded: the handler polls the image state every 2.5 seconds and fails closed
     * after 4 minutes, and it fails immediately on a terminal non-updatable image
     * state (`CREATE_FAILED`, `UPDATE_FAILED`, `DELETE_FAILED`, `DELETED`) or on a
     * non-404 client error such as a missing permission.
     *
     * A list/describe failure fails the deployment loudly, except a 404 on the
     * version list (the image does not exist yet on a fresh stack CREATE), which is
     * treated as nothing to prune; a per-version delete refusal is logged and
     * skipped. On stack DELETE the handler returns success without pruning because
     * CloudFormation deletes the whole image. There are no deploy-time knobs:
     * pruning and the settle wait are always-on encoded behavior.
     *
     * The handler env and IAM policy reference the image ARN constructed from
     * pseudo-parameters (`Stack.formatArn`) rather than from `ImageArn` GetAtt:
     * the handler function is downstream of the prune custom resource, so a
     * GetAtt-based reference would make the handler depend on the image and close
     * a CloudFormation dependency cycle (image → prune → handler → image). The
     * ARN is built in the canonical colon form: the Lambda MicroVMs control plane
     * authorizes `arn:aws:lambda:<region>:<account>:microvm-image:<name>` only,
     * and rejects the slash form (`...:microvm-image/<name>`) with HTTP 403
     * AccessDenied regardless of IAM (live-verified).
     */
    wireVersionPruning(renderedImageProperties, imageName) {
        const pruneImageArn = aws_cdk_lib_1.Stack.of(this).formatArn({
            service: "lambda",
            resource: "microvm-image",
            resourceName: imageName,
            arnFormat: aws_cdk_lib_1.ArnFormat.COLON_RESOURCE_NAME,
        });
        const pruneHandler = new lambda.Function(this, "MicrovmImagePruneHandler", {
            runtime: lambda.Runtime.NODEJS_24_X,
            handler: "index.handler",
            code: lambda.Code.fromInline(microvm_image_prune_handler_1.MICROVM_IMAGE_PRUNE_HANDLER_SOURCE),
            // 5 minutes: the handler lists versions, deletes obsolete ones and then
            // waits up to 4 minutes for the parent image to reach a terminal
            // updatable state. The custom resource's own ceiling is larger (the
            // provider framework's synchronous on-event function runs with CDK's
            // 15-minute framework timeout and the custom resource keeps
            // CloudFormation's default service timeout), so this Lambda is the bound.
            timeout: aws_cdk_lib_1.Duration.minutes(5),
            memorySize: 128,
            environment: {
                APPTHEORY_MICROVM_IMAGE_ARN: pruneImageArn,
                APPTHEORY_MICROVM_IMAGE_REGION: aws_cdk_lib_1.Stack.of(this).region,
            },
        });
        // Exactly the three microvm read/delete actions on "*": list the versions,
        // delete obsolete ones, and read the parent image state the handler waits
        // on after a delete. The Lambda MicroVMs control plane authorizes the
        // canonical colon-form image ARN (`...:microvm-image:<name>`); the slash
        // form (`...:microvm-image/<name>`) is rejected with HTTP 403 AccessDenied
        // regardless of IAM (live-verified, byte-identical message to the deploy
        // failures this fix addresses). Resource-level IAM scoping support remains
        // untested, so the grant stays on "*"; the handler binary itself only ever
        // targets the single image ARN from its APPTHEORY_MICROVM_IMAGE_ARN env,
        // which is the actual constraint.
        pruneHandler.addToRolePolicy(new iam.PolicyStatement({
            actions: ["lambda:ListMicrovmImageVersions", "lambda:DeleteMicrovmImageVersion", "lambda:GetMicrovmImage"],
            resources: ["*"],
        }));
        const pruneProvider = new custom_resources_1.Provider(this, "MicrovmImagePruneProvider", {
            onEventHandler: pruneHandler,
        });
        const prune = new aws_cdk_lib_1.CustomResource(this, "MicrovmImagePrune", {
            serviceToken: pruneProvider.serviceToken,
            properties: {
                // Mirrors the image's rendered properties so the prune custom resource
                // is re-invoked exactly when the image resource itself would be updated
                // by CloudFormation. The prune handler reads the image ARN from its own
                // environment rather than from these properties, so the custom resource
                // never creates an implicit dependency that would reverse the ordering.
                MicrovmImageProperties: renderedImageProperties,
            },
        });
        this.microvmImage.node.addDependency(prune);
    }
}
exports.AppTheoryMicrovmImage = AppTheoryMicrovmImage;
function normalizeName(value) {
    const name = normalizeRequiredString(value, "name");
    if (!aws_cdk_lib_1.Token.isUnresolved(value) && !/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
        throw new Error("AppTheoryMicrovmImage: name must be 1-64 characters using letters, numbers, hyphens, or underscores");
    }
    return name;
}
function normalizeRequiredString(value, propName) {
    if (value === undefined || value === null) {
        throw new Error(`AppTheoryMicrovmImage requires props.${propName}`);
    }
    const normalized = String(value).trim();
    if (!normalized) {
        throw new Error(`AppTheoryMicrovmImage requires props.${propName}`);
    }
    return normalized;
}
function normalizeNoWhitespaceString(value, propName, maxLength) {
    const normalized = normalizeRequiredString(value, propName);
    if (!aws_cdk_lib_1.Token.isUnresolved(value) && /\s/.test(normalized)) {
        throw new Error(`AppTheoryMicrovmImage: ${propName} must not contain whitespace`);
    }
    if (!aws_cdk_lib_1.Token.isUnresolved(value) && normalized.length > maxLength) {
        throw new Error(`AppTheoryMicrovmImage: ${propName} must be at most ${maxLength} characters`);
    }
    return normalized;
}
function normalizeBuildRoleArn(value) {
    const arn = normalizeNoWhitespaceString(value, "buildRoleArn", 2048);
    if (!aws_cdk_lib_1.Token.isUnresolved(value) &&
        !/^arn:aws[a-zA-Z-]*:iam::\d{12}:role\/?[a-zA-Z_0-9+=,.@\-_/]+$/.test(arn)) {
        throw new Error("AppTheoryMicrovmImage: buildRoleArn must be an IAM role ARN");
    }
    return arn;
}
function renderCodeArtifact(codeArtifact) {
    if (codeArtifact === undefined || codeArtifact === null) {
        throw new Error("AppTheoryMicrovmImage requires props.codeArtifact");
    }
    return {
        Uri: normalizeNoWhitespaceString(codeArtifact.uri, "codeArtifact.uri", 2048),
    };
}
function normalizeConnectorReferences(connectors) {
    if (!connectors || connectors.length === 0) {
        throw new Error("AppTheoryMicrovmImage requires at least 1 egressNetworkConnectors entry");
    }
    if (connectors.length > 10) {
        throw new Error("AppTheoryMicrovmImage supports at most 10 egressNetworkConnectors entries");
    }
    const arns = connectors.map((connector, index) => {
        if (connector === undefined || connector === null) {
            throw new Error(`AppTheoryMicrovmImage requires props.egressNetworkConnectors[${index}]`);
        }
        const arn = normalizeRequiredString(connector.networkConnectorArn, `egressNetworkConnectors[${index}].networkConnectorArn`);
        if (!aws_cdk_lib_1.Token.isUnresolved(arn) && /\s/.test(arn)) {
            throw new Error(`AppTheoryMicrovmImage: egressNetworkConnectors[${index}].networkConnectorArn must not contain whitespace`);
        }
        return arn;
    });
    assertNoDuplicates(arns, "egressNetworkConnectors networkConnectorArn");
    return arns;
}
function normalizeAdditionalOsCapabilities(values) {
    const capabilities = values ?? [AppTheoryMicrovmImageOsCapability.ALL];
    if (capabilities.length === 0) {
        throw new Error("AppTheoryMicrovmImage requires at least 1 additionalOsCapabilities entry");
    }
    const normalized = capabilities.map((capability, index) => {
        if (String(capability).trim().toUpperCase() !== AppTheoryMicrovmImageOsCapability.ALL) {
            throw new Error(`AppTheoryMicrovmImage: additionalOsCapabilities[${index}] must be ALL`);
        }
        return AppTheoryMicrovmImageOsCapability.ALL;
    });
    assertNoDuplicates(normalized, "additionalOsCapabilities");
    return normalized;
}
function renderCpuConfigurations(values) {
    const cpuConfigurations = values ?? [{ architecture: AppTheoryMicrovmImageCpuArchitecture.ARM_64 }];
    if (cpuConfigurations.length === 0) {
        throw new Error("AppTheoryMicrovmImage requires at least 1 cpuConfigurations entry");
    }
    return cpuConfigurations.map((cpu, index) => {
        if (cpu === undefined || cpu === null) {
            throw new Error(`AppTheoryMicrovmImage requires props.cpuConfigurations[${index}]`);
        }
        const architecture = String(cpu.architecture ?? AppTheoryMicrovmImageCpuArchitecture.ARM_64)
            .trim()
            .toUpperCase();
        if (architecture !== AppTheoryMicrovmImageCpuArchitecture.ARM_64) {
            throw new Error(`AppTheoryMicrovmImage: cpuConfigurations[${index}].architecture must be ARM_64`);
        }
        return { Architecture: AppTheoryMicrovmImageCpuArchitecture.ARM_64 };
    });
}
function renderEnvironmentVariables(values) {
    if ((values?.length ?? 0) > 50) {
        throw new Error("AppTheoryMicrovmImage supports at most 50 environmentVariables entries");
    }
    const rendered = (values ?? []).map((entry, index) => {
        if (entry === undefined || entry === null) {
            throw new Error(`AppTheoryMicrovmImage requires props.environmentVariables[${index}]`);
        }
        const key = normalizeNoWhitespaceString(entry.key, `environmentVariables[${index}].key`, 256);
        const value = entry.value === undefined || entry.value === null ? undefined : String(entry.value);
        if (value === undefined) {
            throw new Error(`AppTheoryMicrovmImage requires props.environmentVariables[${index}].value`);
        }
        if (!aws_cdk_lib_1.Token.isUnresolved(value) && value.length > 4096) {
            throw new Error(`AppTheoryMicrovmImage: environmentVariables[${index}].value must be at most 4096 characters`);
        }
        return { Key: key, Value: value };
    });
    assertNoDuplicates(rendered.map((entry) => entry.Key), "environmentVariables key");
    return rendered;
}
function renderHooks(hooks) {
    if (hooks === undefined || hooks === null) {
        throw new Error("AppTheoryMicrovmImage requires props.hooks");
    }
    const rendered = {};
    const microvmHooks = renderRuntimeHooks(hooks.microvmHooks);
    if (microvmHooks) {
        rendered.MicrovmHooks = microvmHooks;
    }
    const microvmImageHooks = renderImageHooks(hooks.microvmImageHooks);
    if (microvmImageHooks) {
        rendered.MicrovmImageHooks = microvmImageHooks;
    }
    const hasHookGroup = Boolean(rendered.MicrovmHooks || rendered.MicrovmImageHooks);
    if (hasHookGroup && hooks.port === undefined) {
        throw new Error("AppTheoryMicrovmImage: hooks.port is required when props.hooks.microvmHooks or props.hooks.microvmImageHooks is configured");
    }
    if (hooks.port !== undefined) {
        if (!hasHookGroup) {
            throw new Error("AppTheoryMicrovmImage: hooks.port requires props.hooks.microvmHooks or props.hooks.microvmImageHooks");
        }
        rendered.Port = normalizeIntegerInRange(hooks.port, "hooks.port", 1, 65535);
    }
    return rendered;
}
function renderRuntimeHooks(hooks) {
    if (hooks === undefined) {
        return undefined;
    }
    if (hooks === null) {
        throw new Error("AppTheoryMicrovmImage requires props.hooks.microvmHooks");
    }
    const rendered = {};
    setHookMode(rendered, "Resume", hooks.resume, "hooks.microvmHooks.resume");
    setOptionalInteger(rendered, "ResumeTimeoutInSeconds", hooks.resumeTimeoutInSeconds, "hooks.microvmHooks.resumeTimeoutInSeconds", 1, 60);
    setHookMode(rendered, "Run", hooks.run, "hooks.microvmHooks.run");
    setOptionalInteger(rendered, "RunTimeoutInSeconds", hooks.runTimeoutInSeconds, "hooks.microvmHooks.runTimeoutInSeconds", 1, 60);
    setHookMode(rendered, "Suspend", hooks.suspend, "hooks.microvmHooks.suspend");
    setOptionalInteger(rendered, "SuspendTimeoutInSeconds", hooks.suspendTimeoutInSeconds, "hooks.microvmHooks.suspendTimeoutInSeconds", 1, 60);
    setHookMode(rendered, "Terminate", hooks.terminate, "hooks.microvmHooks.terminate");
    setOptionalInteger(rendered, "TerminateTimeoutInSeconds", hooks.terminateTimeoutInSeconds, "hooks.microvmHooks.terminateTimeoutInSeconds", 1, 60);
    if (Object.keys(rendered).length === 0) {
        throw new Error("AppTheoryMicrovmImage requires at least 1 hooks.microvmHooks setting");
    }
    return rendered;
}
function renderImageHooks(hooks) {
    if (hooks === undefined) {
        return undefined;
    }
    if (hooks === null) {
        throw new Error("AppTheoryMicrovmImage requires props.hooks.microvmImageHooks");
    }
    const rendered = {};
    setHookMode(rendered, "Ready", hooks.ready, "hooks.microvmImageHooks.ready");
    setOptionalInteger(rendered, "ReadyTimeoutInSeconds", hooks.readyTimeoutInSeconds, "hooks.microvmImageHooks.readyTimeoutInSeconds", 1, 3600);
    setHookMode(rendered, "Validate", hooks.validate, "hooks.microvmImageHooks.validate");
    setOptionalInteger(rendered, "ValidateTimeoutInSeconds", hooks.validateTimeoutInSeconds, "hooks.microvmImageHooks.validateTimeoutInSeconds", 1, 3600);
    if (Object.keys(rendered).length === 0) {
        throw new Error("AppTheoryMicrovmImage requires at least 1 hooks.microvmImageHooks setting");
    }
    return rendered;
}
function setHookMode(target, key, mode, propName) {
    if (mode === undefined) {
        return;
    }
    const normalized = String(mode).trim().toUpperCase();
    if (normalized !== AppTheoryMicrovmHookMode.ENABLED && normalized !== AppTheoryMicrovmHookMode.DISABLED) {
        throw new Error(`AppTheoryMicrovmImage: ${propName} must be ENABLED or DISABLED`);
    }
    target[key] = normalized;
}
function setOptionalInteger(target, key, value, propName, min, max) {
    if (value === undefined) {
        return;
    }
    target[key] = normalizeIntegerInRange(value, propName, min, max);
}
function normalizeLogging(logging) {
    if (logging === undefined || logging === null) {
        throw new Error("AppTheoryMicrovmImage requires props.logging");
    }
    const hasCloudWatch = logging.cloudWatch !== undefined && logging.cloudWatch !== null;
    const hasDisabled = logging.disabled !== undefined;
    if (hasCloudWatch === hasDisabled) {
        throw new Error("AppTheoryMicrovmImage: logging must specify exactly one of cloudWatch or disabled");
    }
    if (hasDisabled) {
        if (logging.disabled !== true) {
            throw new Error("AppTheoryMicrovmImage: logging.disabled must be true when provided");
        }
        return { disabled: true };
    }
    return { cloudWatch: normalizeCloudWatchLogging(logging.cloudWatch) };
}
function normalizeCloudWatchLogging(logging) {
    if (logging === undefined || logging === null) {
        throw new Error("AppTheoryMicrovmImage requires props.logging.cloudWatch");
    }
    return {
        ...(logging.logGroup !== undefined ? { logGroup: normalizeLogGroup(logging.logGroup) } : {}),
        ...(logging.logStream !== undefined ? { logStream: normalizeLogStream(logging.logStream) } : {}),
    };
}
function renderLogging(logging) {
    if (logging.cloudWatch) {
        return {
            CloudWatch: {
                ...(logging.cloudWatch.logGroup !== undefined ? { LogGroup: logging.cloudWatch.logGroup } : {}),
                ...(logging.cloudWatch.logStream !== undefined ? { LogStream: logging.cloudWatch.logStream } : {}),
            },
        };
    }
    return { Disabled: true };
}
function normalizeLogGroup(value) {
    const normalized = normalizeRequiredString(value, "logging.cloudWatch.logGroup");
    if (!aws_cdk_lib_1.Token.isUnresolved(value) && !/^[a-zA-Z0-9_\-/.#]{1,512}$/.test(normalized)) {
        throw new Error("AppTheoryMicrovmImage: logging.cloudWatch.logGroup is outside the CloudWatch Logs pattern");
    }
    return normalized;
}
function normalizeLogStream(value) {
    const normalized = normalizeRequiredString(value, "logging.cloudWatch.logStream");
    if (!aws_cdk_lib_1.Token.isUnresolved(value) && (!/^[^:*]*$/.test(normalized) || normalized.length > 512)) {
        throw new Error("AppTheoryMicrovmImage: logging.cloudWatch.logStream is outside the CloudWatch Logs pattern");
    }
    return normalized;
}
function renderResources(resources) {
    if (!resources || resources.length === 0) {
        throw new Error("AppTheoryMicrovmImage requires exactly 1 resources entry");
    }
    if (resources.length > 1) {
        throw new Error("AppTheoryMicrovmImage supports exactly 1 resources entry");
    }
    const resource = resources[0];
    if (resource === undefined || resource === null) {
        throw new Error("AppTheoryMicrovmImage requires props.resources[0]");
    }
    return [
        {
            MinimumMemoryInMiB: normalizePositiveInteger(resource.minimumMemoryInMiB, "resources[0].minimumMemoryInMiB"),
        },
    ];
}
function normalizePositiveInteger(value, propName) {
    if (value === undefined || value === null) {
        throw new Error(`AppTheoryMicrovmImage requires props.${propName}`);
    }
    if (aws_cdk_lib_1.Token.isUnresolved(value)) {
        return value;
    }
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(`AppTheoryMicrovmImage: ${propName} must be a positive integer`);
    }
    return value;
}
function normalizeIntegerInRange(value, propName, min, max) {
    if (aws_cdk_lib_1.Token.isUnresolved(value)) {
        return value;
    }
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`AppTheoryMicrovmImage: ${propName} must be an integer from ${min} to ${max}`);
    }
    return value;
}
function assertNoDuplicates(values, label) {
    const seen = new Set();
    for (const value of values) {
        if (aws_cdk_lib_1.Token.isUnresolved(value)) {
            continue;
        }
        if (seen.has(value)) {
            throw new Error(`AppTheoryMicrovmImage does not allow duplicate ${label} values`);
        }
        seen.add(value);
    }
}
function renderTags(tags) {
    const rendered = [
        { Key: "Framework", Value: "AppTheory" },
        { Key: "Component", Value: "MicrovmImage" },
    ];
    for (const [key, value] of Object.entries(tags ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        const normalizedKey = key.trim();
        if (!normalizedKey) {
            throw new Error("AppTheoryMicrovmImage: tag keys cannot be empty");
        }
        rendered.push({ Key: normalizedKey, Value: value });
    }
    return rendered;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWljcm92bS1pbWFnZS5qcyIsInNvdXJjZXMiOlsibWljcm92bS1pbWFnZS50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEsNkNBQTZGO0FBQzdGLE1BQVksR0FBRyxnREFBNEI7QUFDM0MsTUFBWSxNQUFNLG1EQUErQjtBQUNqRCxtRUFBd0Q7QUFDeEQsMkNBQXVDO0FBR3ZDLHVGQUEyRjtBQW9CM0Y7O0dBRUc7QUFDSCxJQUFZLGlDQUtYO0FBTEQsV0FBWSxpQ0FBaUM7SUFDM0M7O09BRUc7SUFDSCxnREFBVyxDQUFBO0FBQ2IsQ0FBQyxFQUxXLGlDQUFpQyxhQUFqQyxpQ0FBaUMsR0FBakMsaUNBQWlDLFFBSzVDO0FBRUQ7O0dBRUc7QUFDSCxJQUFZLG9DQUtYO0FBTEQsV0FBWSxvQ0FBb0M7SUFDOUM7O09BRUc7SUFDSCx5REFBaUIsQ0FBQTtBQUNuQixDQUFDLEVBTFcsb0NBQW9DLGFBQXBDLG9DQUFvQyxHQUFwQyxvQ0FBb0MsUUFLL0M7QUFFRDs7R0FFRztBQUNILElBQVksd0JBVVg7QUFWRCxXQUFZLHdCQUF3QjtJQUNsQzs7T0FFRztJQUNILGlEQUFxQixDQUFBO0lBRXJCOztPQUVHO0lBQ0gsK0NBQW1CLENBQUE7QUFDckIsQ0FBQyxFQVZXLHdCQUF3QixhQUF4Qix3QkFBd0IsR0FBeEIsd0JBQXdCLFFBVW5DO0FBdVFEOzs7Ozs7OztHQVFHO0FBQ0gsMkJBQW1DLFNBQVEsc0JBQVM7O0lBQ2xEOztPQUVHO0lBQ2EsWUFBWSxDQUFjO0lBRTFDOztPQUVHO0lBQ2EsZ0JBQWdCLENBQVM7SUFFekM7O09BRUc7SUFDYSxlQUFlLENBQVM7SUFFeEM7O09BRUc7SUFDYSxPQUFPLENBQStCO0lBRXREOztPQUVHO0lBQ2EsaUJBQWlCLENBQVM7SUFFMUM7O09BRUc7SUFDYSx3QkFBd0IsQ0FBUztJQUVqRDs7T0FFRztJQUNhLHdCQUF3QixDQUFTO0lBRWpEOztPQUVHO0lBQ2EsU0FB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LEtBQUssQ0FBQyxDQUFDO0lBQ2xCLENBQUM7QUFDSCxDQUFDO0FBRUQsU0FBUyxVQUFVLENBQUMsSUFBNkI7SUFDL0MsTUFBTSxRQUFRLEdBQTBDO1FBQ3RELEVBQUUsR0FBRyxFQUFFLFdBQVcsRUFBRSxLQUFLLEVBQUUsV0FBVyxFQUFFO1FBQ3hDLEVBQUUsR0FBRyxFQUFFLFdBQVcsRUFBRSxLQUFLLEVBQUUsY0FBYyxFQUFFO0tBQzVDLENBQUM7SUFFRixLQUFLLE1BQU0sQ0FBQyxHQUFHLEVBQUUsS0FBSyxDQUFDLElBQUksTUFBTSxDQUFDLE9BQU8sQ0FBQyxJQUFJLElBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQyxFQUFFLEVBQUUsQ0FBQyxDQUFDLENBQUMsYUFBYSxDQUFDLENBQUMsQ0FBQyxDQUFDLEVBQUUsQ0FBQztRQUM3RixNQUFNLGFBQWEsR0FBRyxHQUFHLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDakMsSUFBSSxDQUFDLGFBQWEsRUFBRSxDQUFDO1lBQ25CLE1BQU0sSUFBSSxLQUFLLENBQUMsaURBQWlELENBQUMsQ0FBQztRQUNyRSxDQUFDO1FBQ0QsUUFBUSxDQUFDLElBQUksQ0FBQyxFQUFFLEdBQUcsRUFBRSxhQUFhLEVBQUUsS0FBSyxFQUFFLEtBQUssRUFBRSxDQUFDLENBQUM7SUFDdEQsQ0FBQztJQUVELE9BQU8sUUFBUSxDQUFDO0FBQ2xCLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBBcm5Gb3JtYXQsIENmblJlc291cmNlLCBDdXN0b21SZXNvdXJjZSwgRHVyYXRpb24sIFN0YWNrLCBUb2tlbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgaWFtIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtaWFtXCI7XG5pbXBvcnQgKiBhcyBsYW1iZGEgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sYW1iZGFcIjtcbmltcG9ydCB7IFByb3ZpZGVyIH0gZnJvbSBcImF3cy1jZGstbGliL2N1c3RvbS1yZXNvdXJjZXNcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbmltcG9ydCB0eXBlIHsgSUFwcFRoZW9yeU1pY3Jvdm1OZXR3b3JrQ29ubmVjdG9yIH0gZnJvbSBcIi4vbWljcm92bS1uZXR3b3JrLWNvbm5lY3RvclwiO1xuaW1wb3J0IHsgTUlDUk9WTV9JTUFHRV9QUlVORV9IQU5ETEVSX1NPVVJDRSB9IGZyb20gXCIuL3ByaXZhdGUvbWljcm92bS1pbWFnZS1wcnVuZS1oYW5kbGVyXCI7XG5cbi8qKlxuICogUmVmZXJlbmNlIHRvIGEgTGFtYmRhIE1pY3JvVk0gaW1hZ2UgdXNhYmxlIGJ5IE1pY3JvVk0gY29udHJvbGxlciBjb25zdHJ1Y3RzLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIElBcHBUaGVvcnlNaWNyb3ZtSW1hZ2Uge1xuICAvKipcbiAgICogVGhlIEFSTiBvZiB0aGUgTWljcm9WTSBpbWFnZS5cbiAgICovXG4gIHJlYWRvbmx5IG1pY3Jvdm1JbWFnZUFybjogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgbm9ybWFsaXplZCBkZXBsb3ltZW50LW93bmVkIHJ1bnRpbWUgbG9nZ2luZyBwb3N0dXJlIGZvciB0aGlzIGltYWdlLlxuICAgKlxuICAgKiBDb250cm9sbGVycyBwcm9wYWdhdGUgdGhpcyBleGFjdCBDbG91ZFdhdGNoLW9yLWRpc2FibGVkIGNob2ljZSB0byBldmVyeVxuICAgKiBgUnVuTWljcm92bWAgcmVxdWVzdC5cbiAgICovXG4gIHJlYWRvbmx5IGxvZ2dpbmc6IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUxvZ2dpbmc7XG59XG5cbi8qKlxuICogQWRkaXRpb25hbCBPUyBjYXBhYmlsaXRpZXMgc3VwcG9ydGVkIGJ5IExhbWJkYSBNaWNyb1ZNIGltYWdlcy5cbiAqL1xuZXhwb3J0IGVudW0gQXBwVGhlb3J5TWljcm92bUltYWdlT3NDYXBhYmlsaXR5IHtcbiAgLyoqXG4gICAqIEdyYW50cyBhbGwgY3VycmVudGx5IHN1cHBvcnRlZCBNaWNyb1ZNIE9TIGNhcGFiaWxpdGllcy5cbiAgICovXG4gIEFMTCA9IFwiQUxMXCIsXG59XG5cbi8qKlxuICogQ1BVIGFyY2hpdGVjdHVyZXMgc3VwcG9ydGVkIGJ5IExhbWJkYSBNaWNyb1ZNIGltYWdlcy5cbiAqL1xuZXhwb3J0IGVudW0gQXBwVGhlb3J5TWljcm92bUltYWdlQ3B1QXJjaGl0ZWN0dXJlIHtcbiAgLyoqXG4gICAqIEFSTTY0IE1pY3JvVk0gaW1hZ2UgYXJjaGl0ZWN0dXJlLlxuICAgKi9cbiAgQVJNXzY0ID0gXCJBUk1fNjRcIixcbn1cblxuLyoqXG4gKiBMaWZlY3ljbGUgaG9vayBtb2RlIGZvciBMYW1iZGEgTWljcm9WTSBpbWFnZSBob29rcy5cbiAqL1xuZXhwb3J0IGVudW0gQXBwVGhlb3J5TWljcm92bUhvb2tNb2RlIHtcbiAgLyoqXG4gICAqIERpc2FibGUgdGhlIGxpZmVjeWNsZSBob29rLlxuICAgKi9cbiAgRElTQUJMRUQgPSBcIkRJU0FCTEVEXCIsXG5cbiAgLyoqXG4gICAqIEVuYWJsZSB0aGUgbGlmZWN5Y2xlIGhvb2suXG4gICAqL1xuICBFTkFCTEVEID0gXCJFTkFCTEVEXCIsXG59XG5cbi8qKlxuICogQ29kZSBhcnRpZmFjdCBsb2NhdGlvbiBmb3IgQVdTOjpMYW1iZGE6Ok1pY3Jvdm1JbWFnZS5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VDb2RlQXJ0aWZhY3Qge1xuICAvKipcbiAgICogVGhlIFVSSSBvZiB0aGUgY29kZSBhcnRpZmFjdCwgc3VjaCBhcyBhbiBBbWF6b24gUzMgcGF0aCBvciBBbWF6b24gRUNSIGltYWdlIFVSSS5cbiAgICovXG4gIHJlYWRvbmx5IHVyaTogc3RyaW5nO1xufVxuXG4vKipcbiAqIENQVSBjb25maWd1cmF0aW9uIGZvciBBV1M6OkxhbWJkYTo6TWljcm92bUltYWdlLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNwdUNvbmZpZ3VyYXRpb24ge1xuICAvKipcbiAgICogVGhlIENQVSBhcmNoaXRlY3R1cmUuXG4gICAqXG4gICAqIEBkZWZhdWx0IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNwdUFyY2hpdGVjdHVyZS5BUk1fNjRcbiAgICovXG4gIHJlYWRvbmx5IGFyY2hpdGVjdHVyZT86IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNwdUFyY2hpdGVjdHVyZTtcbn1cblxuLyoqXG4gKiBFbnZpcm9ubWVudCB2YXJpYWJsZSBmb3IgQVdTOjpMYW1iZGE6Ok1pY3Jvdm1JbWFnZS5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VFbnZpcm9ubWVudFZhcmlhYmxlIHtcbiAgLyoqXG4gICAqIEVudmlyb25tZW50IHZhcmlhYmxlIGtleS5cbiAgICovXG4gIHJlYWRvbmx5IGtleTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBFbnZpcm9ubWVudCB2YXJpYWJsZSB2YWx1ZS5cbiAgICovXG4gIHJlYWRvbmx5IHZhbHVlOiBzdHJpbmc7XG59XG5cbi8qKlxuICogTGlmZWN5Y2xlIGhvb2tzIGludm9rZWQgZHVyaW5nIE1pY3JvVk0gaW1hZ2UgYnVpbGQgZXZlbnRzLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUJ1aWxkSG9va3Mge1xuICAvKipcbiAgICogV2hldGhlciB0aGUgcmVhZHkgaG9vayBpcyBlbmFibGVkLlxuICAgKi9cbiAgcmVhZG9ubHkgcmVhZHk/OiBBcHBUaGVvcnlNaWNyb3ZtSG9va01vZGU7XG5cbiAgLyoqXG4gICAqIFRoZSBtYXhpbXVtIHRpbWUgaW4gc2Vjb25kcyBmb3IgdGhlIHJlYWR5IGhvb2sgdG8gY29tcGxldGUuXG4gICAqL1xuICByZWFkb25seSByZWFkeVRpbWVvdXRJblNlY29uZHM/OiBudW1iZXI7XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgdGhlIHZhbGlkYXRlIGhvb2sgaXMgZW5hYmxlZC5cbiAgICovXG4gIHJlYWRvbmx5IHZhbGlkYXRlPzogQXBwVGhlb3J5TWljcm92bUhvb2tNb2RlO1xuXG4gIC8qKlxuICAgKiBUaGUgbWF4aW11bSB0aW1lIGluIHNlY29uZHMgZm9yIHRoZSB2YWxpZGF0ZSBob29rIHRvIGNvbXBsZXRlLlxuICAgKi9cbiAgcmVhZG9ubHkgdmFsaWRhdGVUaW1lb3V0SW5TZWNvbmRzPzogbnVtYmVyO1xufVxuXG4vKipcbiAqIExpZmVjeWNsZSBob29rcyBpbnZva2VkIGR1cmluZyBNaWNyb1ZNIGV2ZW50cy5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlNaWNyb3ZtUnVudGltZUhvb2tzIHtcbiAgLyoqXG4gICAqIFdoZXRoZXIgdGhlIHJlc3VtZSBob29rIGlzIGVuYWJsZWQuXG4gICAqL1xuICByZWFkb25seSByZXN1bWU/OiBBcHBUaGVvcnlNaWNyb3ZtSG9va01vZGU7XG5cbiAgLyoqXG4gICAqIFRoZSBtYXhpbXVtIHRpbWUgaW4gc2Vjb25kcyBmb3IgdGhlIHJlc3VtZSBob29rIHRvIGNvbXBsZXRlLlxuICAgKi9cbiAgcmVhZG9ubHkgcmVzdW1lVGltZW91dEluU2Vjb25kcz86IG51bWJlcjtcblxuICAvKipcbiAgICogV2hldGhlciB0aGUgcnVuIGhvb2sgaXMgZW5hYmxlZC5cbiAgICovXG4gIHJlYWRvbmx5IHJ1bj86IEFwcFRoZW9yeU1pY3Jvdm1Ib29rTW9kZTtcblxuICAvKipcbiAgICogVGhlIG1heGltdW0gdGltZSBpbiBzZWNvbmRzIGZvciB0aGUgcnVuIGhvb2sgdG8gY29tcGxldGUuXG4gICAqL1xuICByZWFkb25seSBydW5UaW1lb3V0SW5TZWNvbmRzPzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIHRoZSBzdXNwZW5kIGhvb2sgaXMgZW5hYmxlZC5cbiAgICovXG4gIHJlYWRvbmx5IHN1c3BlbmQ/OiBBcHBUaGVvcnlNaWNyb3ZtSG9va01vZGU7XG5cbiAgLyoqXG4gICAqIFRoZSBtYXhpbXVtIHRpbWUgaW4gc2Vjb25kcyBmb3IgdGhlIHN1c3BlbmQgaG9vayB0byBjb21wbGV0ZS5cbiAgICovXG4gIHJlYWRvbmx5IHN1c3BlbmRUaW1lb3V0SW5TZWNvbmRzPzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIHRoZSB0ZXJtaW5hdGUgaG9vayBpcyBlbmFibGVkLlxuICAgKi9cbiAgcmVhZG9ubHkgdGVybWluYXRlPzogQXBwVGhlb3J5TWljcm92bUhvb2tNb2RlO1xuXG4gIC8qKlxuICAgKiBUaGUgbWF4aW11bSB0aW1lIGluIHNlY29uZHMgZm9yIHRoZSB0ZXJtaW5hdGUgaG9vayB0byBjb21wbGV0ZS5cbiAgICovXG4gIHJlYWRvbmx5IHRlcm1pbmF0ZVRpbWVvdXRJblNlY29uZHM/OiBudW1iZXI7XG59XG5cbi8qKlxuICogSG9vayBjb25maWd1cmF0aW9uIGZvciBBV1M6OkxhbWJkYTo6TWljcm92bUltYWdlLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUhvb2tzIHtcbiAgLyoqXG4gICAqIExpZmVjeWNsZSBob29rcyBmb3IgTWljcm9WTSBldmVudHMuXG4gICAqL1xuICByZWFkb25seSBtaWNyb3ZtSG9va3M/OiBBcHBUaGVvcnlNaWNyb3ZtUnVudGltZUhvb2tzO1xuXG4gIC8qKlxuICAgKiBMaWZlY3ljbGUgaG9va3MgZm9yIE1pY3JvVk0gaW1hZ2UgYnVpbGQgZXZlbnRzLlxuICAgKi9cbiAgcmVhZG9ubHkgbWljcm92bUltYWdlSG9va3M/OiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VCdWlsZEhvb2tzO1xuXG4gIC8qKlxuICAgKiBUaGUgcG9ydCBudW1iZXIgb24gd2hpY2ggdGhlIGhvb2tzIGxpc3RlbmVyIHJ1bnMuXG4gICAqL1xuICByZWFkb25seSBwb3J0PzogbnVtYmVyO1xufVxuXG4vKipcbiAqIENsb3VkV2F0Y2ggTG9ncyBjb25maWd1cmF0aW9uIGZvciBBV1M6OkxhbWJkYTo6TWljcm92bUltYWdlIGxvZ2dpbmcuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5TWljcm92bUltYWdlQ2xvdWRXYXRjaExvZ2dpbmcge1xuICAvKipcbiAgICogVGhlIG5hbWUgb2YgdGhlIENsb3VkV2F0Y2ggTG9ncyBsb2cgZ3JvdXAgdG8gc2VuZCBsb2dzIHRvLlxuICAgKi9cbiAgcmVhZG9ubHkgbG9nR3JvdXA/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBuYW1lIG9mIHRoZSBDbG91ZFdhdGNoIExvZ3MgbG9nIHN0cmVhbSB3aXRoaW4gdGhlIGxvZyBncm91cC5cbiAgICovXG4gIHJlYWRvbmx5IGxvZ1N0cmVhbT86IHN0cmluZztcbn1cblxuLyoqXG4gKiBMb2dnaW5nIGNvbmZpZ3VyYXRpb24gZm9yIEFXUzo6TGFtYmRhOjpNaWNyb3ZtSW1hZ2UuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5TWljcm92bUltYWdlTG9nZ2luZyB7XG4gIC8qKlxuICAgKiBDb25maWd1cmF0aW9uIGZvciBzZW5kaW5nIGxvZ3MgdG8gQW1hem9uIENsb3VkV2F0Y2ggTG9ncy5cbiAgICovXG4gIHJlYWRvbmx5IGNsb3VkV2F0Y2g/OiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VDbG91ZFdhdGNoTG9nZ2luZztcblxuICAvKipcbiAgICogU2V0IHRvIHRydWUgdG8gZGlzYWJsZSBNaWNyb1ZNIGxvZ2dpbmcuXG4gICAqL1xuICByZWFkb25seSBkaXNhYmxlZD86IGJvb2xlYW47XG59XG5cbi8qKlxuICogUmVzb3VyY2UgcmVxdWlyZW1lbnRzIGZvciBBV1M6OkxhbWJkYTo6TWljcm92bUltYWdlLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeU1pY3Jvdm1JbWFnZVJlc291cmNlcyB7XG4gIC8qKlxuICAgKiBUaGUgbWluaW11bSBhbW91bnQgb2YgbWVtb3J5IGluIE1pQiB0byBhbGxvY2F0ZSB0byB0aGUgTWljcm9WTS5cbiAgICovXG4gIHJlYWRvbmx5IG1pbmltdW1NZW1vcnlJbk1pQjogbnVtYmVyO1xufVxuXG4vKipcbiAqIFByb3BlcnRpZXMgZm9yIEFwcFRoZW9yeU1pY3Jvdm1JbWFnZS5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VQcm9wcyB7XG4gIC8qKlxuICAgKiBUaGUgbmFtZSBvZiB0aGUgTWljcm9WTSBpbWFnZS5cbiAgICovXG4gIHJlYWRvbmx5IG5hbWU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIGRlc2NyaXB0aW9uIG9mIHRoZSB2ZXJzaW9uLlxuICAgKi9cbiAgcmVhZG9ubHkgZGVzY3JpcHRpb246IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIEFSTiBvZiB0aGUgYmFzZSBNaWNyb1ZNIGltYWdlIHVzZWQuXG4gICAqL1xuICByZWFkb25seSBiYXNlSW1hZ2VBcm46IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIHNwZWNpZmljIHZlcnNpb24gb2YgdGhlIGJhc2UgTWljcm9WTSBpbWFnZS5cbiAgICovXG4gIHJlYWRvbmx5IGJhc2VJbWFnZVZlcnNpb246IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIEFSTiBvZiB0aGUgSUFNIGJ1aWxkIHJvbGUuXG4gICAqL1xuICByZWFkb25seSBidWlsZFJvbGVBcm46IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIGNvZGUgYXJ0aWZhY3QgZm9yIHRoaXMgdmVyc2lvbi5cbiAgICovXG4gIHJlYWRvbmx5IGNvZGVBcnRpZmFjdDogQXBwVGhlb3J5TWljcm92bUltYWdlQ29kZUFydGlmYWN0O1xuXG4gIC8qKlxuICAgKiBUaGUgbGlzdCBvZiBlZ3Jlc3MgbmV0d29yayBjb25uZWN0b3JzIGF2YWlsYWJsZSB0byB0aGUgTWljcm9WTSBhdCBydW50aW1lLlxuICAgKlxuICAgKiBQYXNzIGBBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvcmAgaW5zdGFuY2VzIG9yIGNvbXBhdGlibGUgY29ubmVjdG9yIHJlZmVyZW5jZXMuXG4gICAqIEF0IGxlYXN0IG9uZSBjb25uZWN0b3IgcmVmZXJlbmNlIGlzIHJlcXVpcmVkIGFuZCBubyBtb3JlIHRoYW4gMTAgbWF5IGJlIHN1cHBsaWVkLlxuICAgKi9cbiAgcmVhZG9ubHkgZWdyZXNzTmV0d29ya0Nvbm5lY3RvcnM6IElBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvcltdO1xuXG4gIC8qKlxuICAgKiBMaWZlY3ljbGUgaG9vayBjb25maWd1cmF0aW9uIGZvciBNaWNyb1ZNcyBhbmQgTWljcm9WTSBpbWFnZXMuXG4gICAqXG4gICAqIFBhc3MgYW4gZW1wdHkgb2JqZWN0IChge31gKSBmb3IgQXBwVGhlb3J5IGVuZHBvaW50LWRpc3BhdGNoZWQgTWljcm9WTSBpbWFnZXMuXG4gICAqIEFwcFRoZW9yeSB0aGVuIHN5bnRoZXNpemVzIGBIb29rczoge31gIHNvIExhbWJkYSBidWlsZHMgdGhlIGltYWdlIHdpdGhvdXRcbiAgICogQVdTLWludm9rZWQgbGlmZWN5Y2xlIGhvb2tzIGFuZCBydW50aW1lIHRyYWZmaWMgaXMgZGVsaXZlcmVkIHRocm91Z2ggdGhlXG4gICAqIE1pY3JvVk0gZW5kcG9pbnQgb24gdGhlIGRlZmF1bHQgcG9ydCA4MDgwLiBJZiBhbnkgaG9vayBpcyBjb25maWd1cmVkLCBgcG9ydGBcbiAgICogaXMgcmVxdWlyZWQgYnkgQVdTIGFuZCBBcHBUaGVvcnkgdmFsaWRhdGVzIGl0IGZhaWwtY2xvc2VkLlxuICAgKi9cbiAgcmVhZG9ubHkgaG9va3M6IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUhvb2tzO1xuXG4gIC8qKlxuICAgKiBDb25maWd1cmF0aW9uIGZvciBNaWNyb1ZNIGxvZ2dpbmcgb3V0cHV0LlxuICAgKlxuICAgKiBTcGVjaWZ5IGV4YWN0bHkgb25lIG9mIGBjbG91ZFdhdGNoYCBvciBgZGlzYWJsZWQ6IHRydWVgLlxuICAgKi9cbiAgcmVhZG9ubHkgbG9nZ2luZzogQXBwVGhlb3J5TWljcm92bUltYWdlTG9nZ2luZztcblxuICAvKipcbiAgICogVGhlIHJlc291cmNlIHJlcXVpcmVtZW50cyBmb3IgdGhlIE1pY3JvVk0uXG4gICAqXG4gICAqIEFXUzo6TGFtYmRhOjpNaWNyb3ZtSW1hZ2UgY3VycmVudGx5IGFjY2VwdHMgZXhhY3RseSBvbmUgUmVzb3VyY2VzIGVudHJ5LlxuICAgKi9cbiAgcmVhZG9ubHkgcmVzb3VyY2VzOiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VSZXNvdXJjZXNbXTtcblxuICAvKipcbiAgICogQWRkaXRpb25hbCBPUyBjYXBhYmlsaXRpZXMgZ3JhbnRlZCB0byB0aGUgTWljcm9WTSBydW50aW1lIGVudmlyb25tZW50LlxuICAgKlxuICAgKiBAZGVmYXVsdCBbQXBwVGhlb3J5TWljcm92bUltYWdlT3NDYXBhYmlsaXR5LkFMTF1cbiAgICovXG4gIHJlYWRvbmx5IGFkZGl0aW9uYWxPc0NhcGFiaWxpdGllcz86IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZU9zQ2FwYWJpbGl0eVtdO1xuXG4gIC8qKlxuICAgKiBUaGUgbGlzdCBvZiBzdXBwb3J0ZWQgQ1BVIGNvbmZpZ3VyYXRpb25zIGZvciB0aGUgTWljcm9WTS5cbiAgICpcbiAgICogQGRlZmF1bHQgW3sgYXJjaGl0ZWN0dXJlOiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VDcHVBcmNoaXRlY3R1cmUuQVJNXzY0IH1dXG4gICAqL1xuICByZWFkb25seSBjcHVDb25maWd1cmF0aW9ucz86IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNwdUNvbmZpZ3VyYXRpb25bXTtcblxuICAvKipcbiAgICogRW52aXJvbm1lbnQgdmFyaWFibGVzIHNldCBpbiB0aGUgTWljcm9WTSBydW50aW1lIGVudmlyb25tZW50LlxuICAgKlxuICAgKiBAZGVmYXVsdCBbXVxuICAgKi9cbiAgcmVhZG9ubHkgZW52aXJvbm1lbnRWYXJpYWJsZXM/OiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VFbnZpcm9ubWVudFZhcmlhYmxlW107XG5cbiAgLyoqXG4gICAqIEFkZGl0aW9uYWwgQ2xvdWRGb3JtYXRpb24gdGFncyB0byBhcHBseSB0byB0aGUgTWljcm9WTSBpbWFnZS5cbiAgICovXG4gIHJlYWRvbmx5IHRhZ3M/OiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmc+O1xufVxuXG4vKipcbiAqIEFwcFRoZW9yeSBDREsgY29uc3RydWN0IGZvciBBV1MgTGFtYmRhIE1pY3JvVk0gaW1hZ2VzLlxuICpcbiAqIFRoaXMgY29uc3RydWN0IGlzIGludGVudGlvbmFsbHkgZGVwbG95bWVudC1vbmx5OiBpdCBjcmVhdGVzIHRoZSBDbG91ZEZvcm1hdGlvblxuICogYEFXUzo6TGFtYmRhOjpNaWNyb3ZtSW1hZ2VgIHJlc291cmNlIGZyb20gY2FsbGVyLXByb3ZpZGVkIGNvZGUgYXJ0aWZhY3QsIGJhc2UgaW1hZ2UsXG4gKiBidWlsZCByb2xlLCBsaWZlY3ljbGUgaG9va3MsIGxvZ2dpbmcgY29uZmlndXJhdGlvbiwgcmVzb3VyY2UgcmVxdWlyZW1lbnRzLCBhbmRcbiAqIEFwcFRoZW9yeSBNaWNyb1ZNIG5ldHdvcmstY29ubmVjdG9yIHJlZmVyZW5jZXMuIFJ1bnRpbWUgY29udHJvbGxlciBiZWhhdmlvciBzdGF5cyBpblxuICogdGhlIEFwcFRoZW9yeSBydW50aW1lIGNvbnRyYWN0LlxuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5TWljcm92bUltYWdlIGV4dGVuZHMgQ29uc3RydWN0IGltcGxlbWVudHMgSUFwcFRoZW9yeU1pY3Jvdm1JbWFnZSB7XG4gIC8qKlxuICAgKiBUaGUgdW5kZXJseWluZyBDbG91ZEZvcm1hdGlvbiBNaWNyb1ZNIGltYWdlIHJlc291cmNlLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IG1pY3Jvdm1JbWFnZTogQ2ZuUmVzb3VyY2U7XG5cbiAgLyoqXG4gICAqIFRoZSBNaWNyb1ZNIGltYWdlIG5hbWUgcmV0dXJuZWQgYnkgUmVmLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IG1pY3Jvdm1JbWFnZU5hbWU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIEFSTiBvZiB0aGUgTWljcm9WTSBpbWFnZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBtaWNyb3ZtSW1hZ2VBcm46IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIG5vcm1hbGl6ZWQgZGVwbG95bWVudC1vd25lZCBydW50aW1lIGxvZ2dpbmcgcG9zdHVyZSBmb3IgdGhpcyBpbWFnZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBsb2dnaW5nOiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VMb2dnaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgY3VycmVudCBpbWFnZSBzdGF0ZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBtaWNyb3ZtSW1hZ2VTdGF0ZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgbGF0ZXN0IGFjdGl2ZSBpbWFnZSB2ZXJzaW9uLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGxhdGVzdEFjdGl2ZUltYWdlVmVyc2lvbjogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgbGF0ZXN0IGZhaWxlZCBpbWFnZSB2ZXJzaW9uLCBpZiBhbnkuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgbGF0ZXN0RmFpbGVkSW1hZ2VWZXJzaW9uOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSB0aW1lc3RhbXAgd2hlbiB0aGUgaW1hZ2Ugd2FzIGNyZWF0ZWQuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgY3JlYXRlZEF0OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSB0aW1lc3RhbXAgd2hlbiB0aGUgaW1hZ2Ugd2FzIGxhc3QgdXBkYXRlZC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSB1cGRhdGVkQXQ6IHN0cmluZztcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5TWljcm92bUltYWdlUHJvcHMpIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgaWYgKHByb3BzID09PSB1bmRlZmluZWQgfHwgcHJvcHMgPT09IG51bGwpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBwcm9wc1wiKTtcbiAgICB9XG5cbiAgICBjb25zdCBuYW1lID0gbm9ybWFsaXplTmFtZShwcm9wcy5uYW1lKTtcbiAgICBjb25zdCBkZXNjcmlwdGlvbiA9IG5vcm1hbGl6ZVJlcXVpcmVkU3RyaW5nKHByb3BzLmRlc2NyaXB0aW9uLCBcImRlc2NyaXB0aW9uXCIpO1xuICAgIGNvbnN0IGJhc2VJbWFnZUFybiA9IG5vcm1hbGl6ZU5vV2hpdGVzcGFjZVN0cmluZyhwcm9wcy5iYXNlSW1hZ2VBcm4sIFwiYmFzZUltYWdlQXJuXCIsIDIwNDgpO1xuICAgIGNvbnN0IGJhc2VJbWFnZVZlcnNpb24gPSBub3JtYWxpemVOb1doaXRlc3BhY2VTdHJpbmcocHJvcHMuYmFzZUltYWdlVmVyc2lvbiwgXCJiYXNlSW1hZ2VWZXJzaW9uXCIsIDIwNDgpO1xuICAgIGNvbnN0IGJ1aWxkUm9sZUFybiA9IG5vcm1hbGl6ZUJ1aWxkUm9sZUFybihwcm9wcy5idWlsZFJvbGVBcm4pO1xuICAgIGNvbnN0IGNvZGVBcnRpZmFjdCA9IHJlbmRlckNvZGVBcnRpZmFjdChwcm9wcy5jb2RlQXJ0aWZhY3QpO1xuICAgIGNvbnN0IGVncmVzc05ldHdvcmtDb25uZWN0b3JzID0gbm9ybWFsaXplQ29ubmVjdG9yUmVmZXJlbmNlcyhwcm9wcy5lZ3Jlc3NOZXR3b3JrQ29ubmVjdG9ycyk7XG4gICAgY29uc3QgaG9va3MgPSByZW5kZXJIb29rcyhwcm9wcy5ob29rcyk7XG4gICAgY29uc3QgbG9nZ2luZyA9IG5vcm1hbGl6ZUxvZ2dpbmcocHJvcHMubG9nZ2luZyk7XG4gICAgY29uc3QgcmVzb3VyY2VzID0gcmVuZGVyUmVzb3VyY2VzKHByb3BzLnJlc291cmNlcyk7XG4gICAgY29uc3QgYWRkaXRpb25hbE9zQ2FwYWJpbGl0aWVzID0gbm9ybWFsaXplQWRkaXRpb25hbE9zQ2FwYWJpbGl0aWVzKHByb3BzLmFkZGl0aW9uYWxPc0NhcGFiaWxpdGllcyk7XG4gICAgY29uc3QgY3B1Q29uZmlndXJhdGlvbnMgPSByZW5kZXJDcHVDb25maWd1cmF0aW9ucyhwcm9wcy5jcHVDb25maWd1cmF0aW9ucyk7XG4gICAgY29uc3QgZW52aXJvbm1lbnRWYXJpYWJsZXMgPSByZW5kZXJFbnZpcm9ubWVudFZhcmlhYmxlcyhwcm9wcy5lbnZpcm9ubWVudFZhcmlhYmxlcyk7XG5cbiAgICBjb25zdCByZW5kZXJlZEltYWdlUHJvcGVydGllcyA9IHtcbiAgICAgIEFkZGl0aW9uYWxPc0NhcGFiaWxpdGllczogYWRkaXRpb25hbE9zQ2FwYWJpbGl0aWVzLFxuICAgICAgQmFzZUltYWdlQXJuOiBiYXNlSW1hZ2VBcm4sXG4gICAgICBCYXNlSW1hZ2VWZXJzaW9uOiBiYXNlSW1hZ2VWZXJzaW9uLFxuICAgICAgQnVpbGRSb2xlQXJuOiBidWlsZFJvbGVBcm4sXG4gICAgICBDb2RlQXJ0aWZhY3Q6IGNvZGVBcnRpZmFjdCxcbiAgICAgIENwdUNvbmZpZ3VyYXRpb25zOiBjcHVDb25maWd1cmF0aW9ucyxcbiAgICAgIERlc2NyaXB0aW9uOiBkZXNjcmlwdGlvbixcbiAgICAgIEVncmVzc05ldHdvcmtDb25uZWN0b3JzOiBlZ3Jlc3NOZXR3b3JrQ29ubmVjdG9ycyxcbiAgICAgIEVudmlyb25tZW50VmFyaWFibGVzOiBlbnZpcm9ubWVudFZhcmlhYmxlcyxcbiAgICAgIEhvb2tzOiBob29rcyxcbiAgICAgIExvZ2dpbmc6IHJlbmRlckxvZ2dpbmcobG9nZ2luZyksXG4gICAgICBOYW1lOiBuYW1lLFxuICAgICAgUmVzb3VyY2VzOiByZXNvdXJjZXMsXG4gICAgICBUYWdzOiByZW5kZXJUYWdzKHByb3BzLnRhZ3MpLFxuICAgIH07XG5cbiAgICB0aGlzLm1pY3Jvdm1JbWFnZSA9IG5ldyBDZm5SZXNvdXJjZSh0aGlzLCBcIk1pY3Jvdm1JbWFnZVwiLCB7XG4gICAgICB0eXBlOiBcIkFXUzo6TGFtYmRhOjpNaWNyb3ZtSW1hZ2VcIixcbiAgICAgIHByb3BlcnRpZXM6IHJlbmRlcmVkSW1hZ2VQcm9wZXJ0aWVzLFxuICAgIH0pO1xuXG4gICAgdGhpcy5taWNyb3ZtSW1hZ2VOYW1lID0gdGhpcy5taWNyb3ZtSW1hZ2UucmVmO1xuICAgIHRoaXMubWljcm92bUltYWdlQXJuID0gdGhpcy5taWNyb3ZtSW1hZ2UuZ2V0QXR0KFwiSW1hZ2VBcm5cIikudG9TdHJpbmcoKTtcbiAgICB0aGlzLmxvZ2dpbmcgPSBsb2dnaW5nO1xuICAgIHRoaXMubWljcm92bUltYWdlU3RhdGUgPSB0aGlzLm1pY3Jvdm1JbWFnZS5nZXRBdHQoXCJTdGF0ZVwiKS50b1N0cmluZygpO1xuICAgIHRoaXMubGF0ZXN0QWN0aXZlSW1hZ2VWZXJzaW9uID0gdGhpcy5taWNyb3ZtSW1hZ2UuZ2V0QXR0KFwiTGF0ZXN0QWN0aXZlSW1hZ2VWZXJzaW9uXCIpLnRvU3RyaW5nKCk7XG4gICAgdGhpcy5sYXRlc3RGYWlsZWRJbWFnZVZlcnNpb24gPSB0aGlzLm1pY3Jvdm1JbWFnZS5nZXRBdHQoXCJMYXRlc3RGYWlsZWRJbWFnZVZlcnNpb25cIikudG9TdHJpbmcoKTtcbiAgICB0aGlzLmNyZWF0ZWRBdCA9IHRoaXMubWljcm92bUltYWdlLmdldEF0dChcIkNyZWF0ZWRBdFwiKS50b1N0cmluZygpO1xuICAgIHRoaXMudXBkYXRlZEF0ID0gdGhpcy5taWNyb3ZtSW1hZ2UuZ2V0QXR0KFwiVXBkYXRlZEF0XCIpLnRvU3RyaW5nKCk7XG5cbiAgICB0aGlzLndpcmVWZXJzaW9uUHJ1bmluZyhyZW5kZXJlZEltYWdlUHJvcGVydGllcywgbmFtZSk7XG4gIH1cblxuICAvKipcbiAgICogV2lyZXMgdGhlIGFsd2F5cy1vbiB2ZXJzaW9uLXBydW5pbmcgY3VzdG9tIHJlc291cmNlLlxuICAgKlxuICAgKiBFdmVyeSBDbG91ZEZvcm1hdGlvbiBjcmVhdGUvdXBkYXRlIHRoYXQgdG91Y2hlcyB0aGUgaW1hZ2Ug4oCUIHNpZ25hbGVkIGJ5IGFcbiAgICogY2hhbmdlIHRvIHRoZSBtaXJyb3JlZCBpbWFnZSBwcm9wZXJ0aWVzIOKAlCBydW5zIHRoZSBwcnVuZSBoYW5kbGVyIEJFRk9SRSB0aGVcbiAgICogYEFXUzo6TGFtYmRhOjpNaWNyb3ZtSW1hZ2VgIHVwZGF0ZSBjcmVhdGVzIGEgbmV3IHZlcnNpb246IHRoZSBpbWFnZSByZXNvdXJjZVxuICAgKiBjYXJyaWVzIGFuIGV4cGxpY2l0IGBEZXBlbmRzT25gIG9uIHRoZSBwcnVuZSBjdXN0b20gcmVzb3VyY2Ugc28gQ2xvdWRGb3JtYXRpb25cbiAgICogb3JkZXJzIHRoZSBwcnVuZSBmaXJzdC4gVGhlIGhhbmRsZXIgZGVsZXRlcyBvYnNvbGV0ZSB2ZXJzaW9ucyBhbmQgdGhlbiB3YWl0c1xuICAgKiBmb3IgdGhlIFBBUkVOVCBpbWFnZSB0byByZWFjaCBhIHRlcm1pbmFsIHVwZGF0YWJsZSBzdGF0ZSBiZWZvcmUgaXQgcmV0dXJucyxcbiAgICogYmVjYXVzZSBgRGVsZXRlTWljcm92bUltYWdlVmVyc2lvbmAgaXMgYXN5bmNocm9ub3VzIHdpdGggcmVzcGVjdCB0byB0aGVcbiAgICogcGFyZW50IGltYWdlIHN0YXRlOiB0aGUgaW1hZ2UgbGVhdmVzIGl0cyBzdGFibGUgc3RhdGUgZm9yIHNldmVyYWwgc2Vjb25kc1xuICAgKiBhZnRlciBhIGRlbGV0ZSBjYWxsIHJldHVybnMsIGFuZCBhbiB1cGRhdGUgaXNzdWVkIGluIHRoYXQgd2luZG93IGlzIHJlZnVzZWRcbiAgICogYnkgdGhlIGNvbnRyb2wgcGxhbmUgKFwiQ2Fubm90IHVwZGF0ZSBNaWNyb1ZNIEltYWdlIGluIGl0cyBjdXJyZW50IHN0YXRlXCIpLlxuICAgKiBgRGVwZW5kc09uYCBvbmx5IG9yZGVycyBjdXN0b20gcmVzb3VyY2UgY29tcGxldGlvbiwgbm90IHRoZSBkb3duc3RyZWFtIGltYWdlXG4gICAqIHN0YXRlIHNldHRsaW5nLCBzbyB0aGUgd2FpdCBpcyB3aGF0IG1ha2VzIHRoZSBlZGdlIHN1ZmZpY2llbnQuIFRoYXQgd2FpdCBpc1xuICAgKiBib3VuZGVkOiB0aGUgaGFuZGxlciBwb2xscyB0aGUgaW1hZ2Ugc3RhdGUgZXZlcnkgMi41IHNlY29uZHMgYW5kIGZhaWxzIGNsb3NlZFxuICAgKiBhZnRlciA0IG1pbnV0ZXMsIGFuZCBpdCBmYWlscyBpbW1lZGlhdGVseSBvbiBhIHRlcm1pbmFsIG5vbi11cGRhdGFibGUgaW1hZ2VcbiAgICogc3RhdGUgKGBDUkVBVEVfRkFJTEVEYCwgYFVQREFURV9GQUlMRURgLCBgREVMRVRFX0ZBSUxFRGAsIGBERUxFVEVEYCkgb3Igb24gYVxuICAgKiBub24tNDA0IGNsaWVudCBlcnJvciBzdWNoIGFzIGEgbWlzc2luZyBwZXJtaXNzaW9uLlxuICAgKlxuICAgKiBBIGxpc3QvZGVzY3JpYmUgZmFpbHVyZSBmYWlscyB0aGUgZGVwbG95bWVudCBsb3VkbHksIGV4Y2VwdCBhIDQwNCBvbiB0aGVcbiAgICogdmVyc2lvbiBsaXN0ICh0aGUgaW1hZ2UgZG9lcyBub3QgZXhpc3QgeWV0IG9uIGEgZnJlc2ggc3RhY2sgQ1JFQVRFKSwgd2hpY2ggaXNcbiAgICogdHJlYXRlZCBhcyBub3RoaW5nIHRvIHBydW5lOyBhIHBlci12ZXJzaW9uIGRlbGV0ZSByZWZ1c2FsIGlzIGxvZ2dlZCBhbmRcbiAgICogc2tpcHBlZC4gT24gc3RhY2sgREVMRVRFIHRoZSBoYW5kbGVyIHJldHVybnMgc3VjY2VzcyB3aXRob3V0IHBydW5pbmcgYmVjYXVzZVxuICAgKiBDbG91ZEZvcm1hdGlvbiBkZWxldGVzIHRoZSB3aG9sZSBpbWFnZS4gVGhlcmUgYXJlIG5vIGRlcGxveS10aW1lIGtub2JzOlxuICAgKiBwcnVuaW5nIGFuZCB0aGUgc2V0dGxlIHdhaXQgYXJlIGFsd2F5cy1vbiBlbmNvZGVkIGJlaGF2aW9yLlxuICAgKlxuICAgKiBUaGUgaGFuZGxlciBlbnYgYW5kIElBTSBwb2xpY3kgcmVmZXJlbmNlIHRoZSBpbWFnZSBBUk4gY29uc3RydWN0ZWQgZnJvbVxuICAgKiBwc2V1ZG8tcGFyYW1ldGVycyAoYFN0YWNrLmZvcm1hdEFybmApIHJhdGhlciB0aGFuIGZyb20gYEltYWdlQXJuYCBHZXRBdHQ6XG4gICAqIHRoZSBoYW5kbGVyIGZ1bmN0aW9uIGlzIGRvd25zdHJlYW0gb2YgdGhlIHBydW5lIGN1c3RvbSByZXNvdXJjZSwgc28gYVxuICAgKiBHZXRBdHQtYmFzZWQgcmVmZXJlbmNlIHdvdWxkIG1ha2UgdGhlIGhhbmRsZXIgZGVwZW5kIG9uIHRoZSBpbWFnZSBhbmQgY2xvc2VcbiAgICogYSBDbG91ZEZvcm1hdGlvbiBkZXBlbmRlbmN5IGN5Y2xlIChpbWFnZSDihpIgcHJ1bmUg4oaSIGhhbmRsZXIg4oaSIGltYWdlKS4gVGhlXG4gICAqIEFSTiBpcyBidWlsdCBpbiB0aGUgY2Fub25pY2FsIGNvbG9uIGZvcm06IHRoZSBMYW1iZGEgTWljcm9WTXMgY29udHJvbCBwbGFuZVxuICAgKiBhdXRob3JpemVzIGBhcm46YXdzOmxhbWJkYTo8cmVnaW9uPjo8YWNjb3VudD46bWljcm92bS1pbWFnZTo8bmFtZT5gIG9ubHksXG4gICAqIGFuZCByZWplY3RzIHRoZSBzbGFzaCBmb3JtIChgLi4uOm1pY3Jvdm0taW1hZ2UvPG5hbWU+YCkgd2l0aCBIVFRQIDQwM1xuICAgKiBBY2Nlc3NEZW5pZWQgcmVnYXJkbGVzcyBvZiBJQU0gKGxpdmUtdmVyaWZpZWQpLlxuICAgKi9cbiAgcHJpdmF0ZSB3aXJlVmVyc2lvblBydW5pbmcocmVuZGVyZWRJbWFnZVByb3BlcnRpZXM6IFJlY29yZDxzdHJpbmcsIHVua25vd24+LCBpbWFnZU5hbWU6IHN0cmluZyk6IHZvaWQge1xuICAgIGNvbnN0IHBydW5lSW1hZ2VBcm4gPSBTdGFjay5vZih0aGlzKS5mb3JtYXRBcm4oe1xuICAgICAgc2VydmljZTogXCJsYW1iZGFcIixcbiAgICAgIHJlc291cmNlOiBcIm1pY3Jvdm0taW1hZ2VcIixcbiAgICAgIHJlc291cmNlTmFtZTogaW1hZ2VOYW1lLFxuICAgICAgYXJuRm9ybWF0OiBBcm5Gb3JtYXQuQ09MT05fUkVTT1VSQ0VfTkFNRSxcbiAgICB9KTtcblxuICAgIGNvbnN0IHBydW5lSGFuZGxlciA9IG5ldyBsYW1iZGEuRnVuY3Rpb24odGhpcywgXCJNaWNyb3ZtSW1hZ2VQcnVuZUhhbmRsZXJcIiwge1xuICAgICAgcnVudGltZTogbGFtYmRhLlJ1bnRpbWUuTk9ERUpTXzI0X1gsXG4gICAgICBoYW5kbGVyOiBcImluZGV4LmhhbmRsZXJcIixcbiAgICAgIGNvZGU6IGxhbWJkYS5Db2RlLmZyb21JbmxpbmUoTUlDUk9WTV9JTUFHRV9QUlVORV9IQU5ETEVSX1NPVVJDRSksXG4gICAgICAvLyA1IG1pbnV0ZXM6IHRoZSBoYW5kbGVyIGxpc3RzIHZlcnNpb25zLCBkZWxldGVzIG9ic29sZXRlIG9uZXMgYW5kIHRoZW5cbiAgICAgIC8vIHdhaXRzIHVwIHRvIDQgbWludXRlcyBmb3IgdGhlIHBhcmVudCBpbWFnZSB0byByZWFjaCBhIHRlcm1pbmFsXG4gICAgICAvLyB1cGRhdGFibGUgc3RhdGUuIFRoZSBjdXN0b20gcmVzb3VyY2UncyBvd24gY2VpbGluZyBpcyBsYXJnZXIgKHRoZVxuICAgICAgLy8gcHJvdmlkZXIgZnJhbWV3b3JrJ3Mgc3luY2hyb25vdXMgb24tZXZlbnQgZnVuY3Rpb24gcnVucyB3aXRoIENESydzXG4gICAgICAvLyAxNS1taW51dGUgZnJhbWV3b3JrIHRpbWVvdXQgYW5kIHRoZSBjdXN0b20gcmVzb3VyY2Uga2VlcHNcbiAgICAgIC8vIENsb3VkRm9ybWF0aW9uJ3MgZGVmYXVsdCBzZXJ2aWNlIHRpbWVvdXQpLCBzbyB0aGlzIExhbWJkYSBpcyB0aGUgYm91bmQuXG4gICAgICB0aW1lb3V0OiBEdXJhdGlvbi5taW51dGVzKDUpLFxuICAgICAgbWVtb3J5U2l6ZTogMTI4LFxuICAgICAgZW52aXJvbm1lbnQ6IHtcbiAgICAgICAgQVBQVEhFT1JZX01JQ1JPVk1fSU1BR0VfQVJOOiBwcnVuZUltYWdlQXJuLFxuICAgICAgICBBUFBUSEVPUllfTUlDUk9WTV9JTUFHRV9SRUdJT046IFN0YWNrLm9mKHRoaXMpLnJlZ2lvbixcbiAgICAgIH0sXG4gICAgfSk7XG5cbiAgICAvLyBFeGFjdGx5IHRoZSB0aHJlZSBtaWNyb3ZtIHJlYWQvZGVsZXRlIGFjdGlvbnMgb24gXCIqXCI6IGxpc3QgdGhlIHZlcnNpb25zLFxuICAgIC8vIGRlbGV0ZSBvYnNvbGV0ZSBvbmVzLCBhbmQgcmVhZCB0aGUgcGFyZW50IGltYWdlIHN0YXRlIHRoZSBoYW5kbGVyIHdhaXRzXG4gICAgLy8gb24gYWZ0ZXIgYSBkZWxldGUuIFRoZSBMYW1iZGEgTWljcm9WTXMgY29udHJvbCBwbGFuZSBhdXRob3JpemVzIHRoZVxuICAgIC8vIGNhbm9uaWNhbCBjb2xvbi1mb3JtIGltYWdlIEFSTiAoYC4uLjptaWNyb3ZtLWltYWdlOjxuYW1lPmApOyB0aGUgc2xhc2hcbiAgICAvLyBmb3JtIChgLi4uOm1pY3Jvdm0taW1hZ2UvPG5hbWU+YCkgaXMgcmVqZWN0ZWQgd2l0aCBIVFRQIDQwMyBBY2Nlc3NEZW5pZWRcbiAgICAvLyByZWdhcmRsZXNzIG9mIElBTSAobGl2ZS12ZXJpZmllZCwgYnl0ZS1pZGVudGljYWwgbWVzc2FnZSB0byB0aGUgZGVwbG95XG4gICAgLy8gZmFpbHVyZXMgdGhpcyBmaXggYWRkcmVzc2VzKS4gUmVzb3VyY2UtbGV2ZWwgSUFNIHNjb3Bpbmcgc3VwcG9ydCByZW1haW5zXG4gICAgLy8gdW50ZXN0ZWQsIHNvIHRoZSBncmFudCBzdGF5cyBvbiBcIipcIjsgdGhlIGhhbmRsZXIgYmluYXJ5IGl0c2VsZiBvbmx5IGV2ZXJcbiAgICAvLyB0YXJnZXRzIHRoZSBzaW5nbGUgaW1hZ2UgQVJOIGZyb20gaXRzIEFQUFRIRU9SWV9NSUNST1ZNX0lNQUdFX0FSTiBlbnYsXG4gICAgLy8gd2hpY2ggaXMgdGhlIGFjdHVhbCBjb25zdHJhaW50LlxuICAgIHBydW5lSGFuZGxlci5hZGRUb1JvbGVQb2xpY3koXG4gICAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgIGFjdGlvbnM6IFtcImxhbWJkYTpMaXN0TWljcm92bUltYWdlVmVyc2lvbnNcIiwgXCJsYW1iZGE6RGVsZXRlTWljcm92bUltYWdlVmVyc2lvblwiLCBcImxhbWJkYTpHZXRNaWNyb3ZtSW1hZ2VcIl0sXG4gICAgICAgIHJlc291cmNlczogW1wiKlwiXSxcbiAgICAgIH0pLFxuICAgICk7XG5cbiAgICBjb25zdCBwcnVuZVByb3ZpZGVyID0gbmV3IFByb3ZpZGVyKHRoaXMsIFwiTWljcm92bUltYWdlUHJ1bmVQcm92aWRlclwiLCB7XG4gICAgICBvbkV2ZW50SGFuZGxlcjogcHJ1bmVIYW5kbGVyLFxuICAgIH0pO1xuXG4gICAgY29uc3QgcHJ1bmUgPSBuZXcgQ3VzdG9tUmVzb3VyY2UodGhpcywgXCJNaWNyb3ZtSW1hZ2VQcnVuZVwiLCB7XG4gICAgICBzZXJ2aWNlVG9rZW46IHBydW5lUHJvdmlkZXIuc2VydmljZVRva2VuLFxuICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAvLyBNaXJyb3JzIHRoZSBpbWFnZSdzIHJlbmRlcmVkIHByb3BlcnRpZXMgc28gdGhlIHBydW5lIGN1c3RvbSByZXNvdXJjZVxuICAgICAgICAvLyBpcyByZS1pbnZva2VkIGV4YWN0bHkgd2hlbiB0aGUgaW1hZ2UgcmVzb3VyY2UgaXRzZWxmIHdvdWxkIGJlIHVwZGF0ZWRcbiAgICAgICAgLy8gYnkgQ2xvdWRGb3JtYXRpb24uIFRoZSBwcnVuZSBoYW5kbGVyIHJlYWRzIHRoZSBpbWFnZSBBUk4gZnJvbSBpdHMgb3duXG4gICAgICAgIC8vIGVudmlyb25tZW50IHJhdGhlciB0aGFuIGZyb20gdGhlc2UgcHJvcGVydGllcywgc28gdGhlIGN1c3RvbSByZXNvdXJjZVxuICAgICAgICAvLyBuZXZlciBjcmVhdGVzIGFuIGltcGxpY2l0IGRlcGVuZGVuY3kgdGhhdCB3b3VsZCByZXZlcnNlIHRoZSBvcmRlcmluZy5cbiAgICAgICAgTWljcm92bUltYWdlUHJvcGVydGllczogcmVuZGVyZWRJbWFnZVByb3BlcnRpZXMsXG4gICAgICB9LFxuICAgIH0pO1xuXG4gICAgdGhpcy5taWNyb3ZtSW1hZ2Uubm9kZS5hZGREZXBlbmRlbmN5KHBydW5lKTtcbiAgfVxufVxuXG5mdW5jdGlvbiBub3JtYWxpemVOYW1lKHZhbHVlOiBzdHJpbmcpOiBzdHJpbmcge1xuICBjb25zdCBuYW1lID0gbm9ybWFsaXplUmVxdWlyZWRTdHJpbmcodmFsdWUsIFwibmFtZVwiKTtcbiAgaWYgKCFUb2tlbi5pc1VucmVzb2x2ZWQodmFsdWUpICYmICEvXltBLVphLXowLTlfLV17MSw2NH0kLy50ZXN0KG5hbWUpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2U6IG5hbWUgbXVzdCBiZSAxLTY0IGNoYXJhY3RlcnMgdXNpbmcgbGV0dGVycywgbnVtYmVycywgaHlwaGVucywgb3IgdW5kZXJzY29yZXNcIixcbiAgICApO1xuICB9XG4gIHJldHVybiBuYW1lO1xufVxuXG5mdW5jdGlvbiBub3JtYWxpemVSZXF1aXJlZFN0cmluZyh2YWx1ZTogc3RyaW5nIHwgdW5kZWZpbmVkLCBwcm9wTmFtZTogc3RyaW5nKTogc3RyaW5nIHtcbiAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQgfHwgdmFsdWUgPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBwcm9wcy4ke3Byb3BOYW1lfWApO1xuICB9XG4gIGNvbnN0IG5vcm1hbGl6ZWQgPSBTdHJpbmcodmFsdWUpLnRyaW0oKTtcbiAgaWYgKCFub3JtYWxpemVkKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgcHJvcHMuJHtwcm9wTmFtZX1gKTtcbiAgfVxuICByZXR1cm4gbm9ybWFsaXplZDtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplTm9XaGl0ZXNwYWNlU3RyaW5nKHZhbHVlOiBzdHJpbmcgfCB1bmRlZmluZWQsIHByb3BOYW1lOiBzdHJpbmcsIG1heExlbmd0aDogbnVtYmVyKTogc3RyaW5nIHtcbiAgY29uc3Qgbm9ybWFsaXplZCA9IG5vcm1hbGl6ZVJlcXVpcmVkU3RyaW5nKHZhbHVlLCBwcm9wTmFtZSk7XG4gIGlmICghVG9rZW4uaXNVbnJlc29sdmVkKHZhbHVlKSAmJiAvXFxzLy50ZXN0KG5vcm1hbGl6ZWQpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2U6ICR7cHJvcE5hbWV9IG11c3Qgbm90IGNvbnRhaW4gd2hpdGVzcGFjZWApO1xuICB9XG4gIGlmICghVG9rZW4uaXNVbnJlc29sdmVkKHZhbHVlKSAmJiBub3JtYWxpemVkLmxlbmd0aCA+IG1heExlbmd0aCkge1xuICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bUltYWdlOiAke3Byb3BOYW1lfSBtdXN0IGJlIGF0IG1vc3QgJHttYXhMZW5ndGh9IGNoYXJhY3RlcnNgKTtcbiAgfVxuICByZXR1cm4gbm9ybWFsaXplZDtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplQnVpbGRSb2xlQXJuKHZhbHVlOiBzdHJpbmcgfCB1bmRlZmluZWQpOiBzdHJpbmcge1xuICBjb25zdCBhcm4gPSBub3JtYWxpemVOb1doaXRlc3BhY2VTdHJpbmcodmFsdWUsIFwiYnVpbGRSb2xlQXJuXCIsIDIwNDgpO1xuICBpZiAoXG4gICAgIVRva2VuLmlzVW5yZXNvbHZlZCh2YWx1ZSkgJiZcbiAgICAhL15hcm46YXdzW2EtekEtWi1dKjppYW06OlxcZHsxMn06cm9sZVxcLz9bYS16QS1aXzAtOSs9LC5AXFwtXy9dKyQvLnRlc3QoYXJuKVxuICApIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2U6IGJ1aWxkUm9sZUFybiBtdXN0IGJlIGFuIElBTSByb2xlIEFSTlwiKTtcbiAgfVxuICByZXR1cm4gYXJuO1xufVxuXG5mdW5jdGlvbiByZW5kZXJDb2RlQXJ0aWZhY3QoXG4gIGNvZGVBcnRpZmFjdDogQXBwVGhlb3J5TWljcm92bUltYWdlQ29kZUFydGlmYWN0IHwgdW5kZWZpbmVkLFxuKTogeyBVcmk6IHN0cmluZyB9IHtcbiAgaWYgKGNvZGVBcnRpZmFjdCA9PT0gdW5kZWZpbmVkIHx8IGNvZGVBcnRpZmFjdCA9PT0gbnVsbCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBwcm9wcy5jb2RlQXJ0aWZhY3RcIik7XG4gIH1cbiAgcmV0dXJuIHtcbiAgICBVcmk6IG5vcm1hbGl6ZU5vV2hpdGVzcGFjZVN0cmluZyhjb2RlQXJ0aWZhY3QudXJpLCBcImNvZGVBcnRpZmFjdC51cmlcIiwgMjA0OCksXG4gIH07XG59XG5cbmZ1bmN0aW9uIG5vcm1hbGl6ZUNvbm5lY3RvclJlZmVyZW5jZXMoXG4gIGNvbm5lY3RvcnM6IHJlYWRvbmx5IElBcHBUaGVvcnlNaWNyb3ZtTmV0d29ya0Nvbm5lY3RvcltdIHwgdW5kZWZpbmVkLFxuKTogc3RyaW5nW10ge1xuICBpZiAoIWNvbm5lY3RvcnMgfHwgY29ubmVjdG9ycy5sZW5ndGggPT09IDApIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgYXQgbGVhc3QgMSBlZ3Jlc3NOZXR3b3JrQ29ubmVjdG9ycyBlbnRyeVwiKTtcbiAgfVxuICBpZiAoY29ubmVjdG9ycy5sZW5ndGggPiAxMCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZSBzdXBwb3J0cyBhdCBtb3N0IDEwIGVncmVzc05ldHdvcmtDb25uZWN0b3JzIGVudHJpZXNcIik7XG4gIH1cblxuICBjb25zdCBhcm5zID0gY29ubmVjdG9ycy5tYXAoKGNvbm5lY3RvciwgaW5kZXgpID0+IHtcbiAgICBpZiAoY29ubmVjdG9yID09PSB1bmRlZmluZWQgfHwgY29ubmVjdG9yID09PSBudWxsKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBwcm9wcy5lZ3Jlc3NOZXR3b3JrQ29ubmVjdG9yc1ske2luZGV4fV1gKTtcbiAgICB9XG4gICAgY29uc3QgYXJuID0gbm9ybWFsaXplUmVxdWlyZWRTdHJpbmcoXG4gICAgICBjb25uZWN0b3IubmV0d29ya0Nvbm5lY3RvckFybixcbiAgICAgIGBlZ3Jlc3NOZXR3b3JrQ29ubmVjdG9yc1ske2luZGV4fV0ubmV0d29ya0Nvbm5lY3RvckFybmAsXG4gICAgKTtcbiAgICBpZiAoIVRva2VuLmlzVW5yZXNvbHZlZChhcm4pICYmIC9cXHMvLnRlc3QoYXJuKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5TWljcm92bUltYWdlOiBlZ3Jlc3NOZXR3b3JrQ29ubmVjdG9yc1ske2luZGV4fV0ubmV0d29ya0Nvbm5lY3RvckFybiBtdXN0IG5vdCBjb250YWluIHdoaXRlc3BhY2VgLFxuICAgICAgKTtcbiAgICB9XG4gICAgcmV0dXJuIGFybjtcbiAgfSk7XG5cbiAgYXNzZXJ0Tm9EdXBsaWNhdGVzKGFybnMsIFwiZWdyZXNzTmV0d29ya0Nvbm5lY3RvcnMgbmV0d29ya0Nvbm5lY3RvckFyblwiKTtcbiAgcmV0dXJuIGFybnM7XG59XG5cbmZ1bmN0aW9uIG5vcm1hbGl6ZUFkZGl0aW9uYWxPc0NhcGFiaWxpdGllcyhcbiAgdmFsdWVzPzogcmVhZG9ubHkgQXBwVGhlb3J5TWljcm92bUltYWdlT3NDYXBhYmlsaXR5W10sXG4pOiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VPc0NhcGFiaWxpdHlbXSB7XG4gIGNvbnN0IGNhcGFiaWxpdGllcyA9IHZhbHVlcyA/PyBbQXBwVGhlb3J5TWljcm92bUltYWdlT3NDYXBhYmlsaXR5LkFMTF07XG4gIGlmIChjYXBhYmlsaXRpZXMubGVuZ3RoID09PSAwKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bUltYWdlIHJlcXVpcmVzIGF0IGxlYXN0IDEgYWRkaXRpb25hbE9zQ2FwYWJpbGl0aWVzIGVudHJ5XCIpO1xuICB9XG4gIGNvbnN0IG5vcm1hbGl6ZWQgPSBjYXBhYmlsaXRpZXMubWFwKChjYXBhYmlsaXR5LCBpbmRleCkgPT4ge1xuICAgIGlmIChTdHJpbmcoY2FwYWJpbGl0eSkudHJpbSgpLnRvVXBwZXJDYXNlKCkgIT09IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZU9zQ2FwYWJpbGl0eS5BTEwpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bUltYWdlOiBhZGRpdGlvbmFsT3NDYXBhYmlsaXRpZXNbJHtpbmRleH1dIG11c3QgYmUgQUxMYCk7XG4gICAgfVxuICAgIHJldHVybiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VPc0NhcGFiaWxpdHkuQUxMO1xuICB9KTtcbiAgYXNzZXJ0Tm9EdXBsaWNhdGVzKG5vcm1hbGl6ZWQsIFwiYWRkaXRpb25hbE9zQ2FwYWJpbGl0aWVzXCIpO1xuICByZXR1cm4gbm9ybWFsaXplZDtcbn1cblxuZnVuY3Rpb24gcmVuZGVyQ3B1Q29uZmlndXJhdGlvbnMoXG4gIHZhbHVlcz86IHJlYWRvbmx5IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNwdUNvbmZpZ3VyYXRpb25bXSxcbik6IEFycmF5PHsgQXJjaGl0ZWN0dXJlOiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VDcHVBcmNoaXRlY3R1cmUgfT4ge1xuICBjb25zdCBjcHVDb25maWd1cmF0aW9ucyA9IHZhbHVlcyA/PyBbeyBhcmNoaXRlY3R1cmU6IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNwdUFyY2hpdGVjdHVyZS5BUk1fNjQgfV07XG4gIGlmIChjcHVDb25maWd1cmF0aW9ucy5sZW5ndGggPT09IDApIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgYXQgbGVhc3QgMSBjcHVDb25maWd1cmF0aW9ucyBlbnRyeVwiKTtcbiAgfVxuICByZXR1cm4gY3B1Q29uZmlndXJhdGlvbnMubWFwKChjcHUsIGluZGV4KSA9PiB7XG4gICAgaWYgKGNwdSA9PT0gdW5kZWZpbmVkIHx8IGNwdSA9PT0gbnVsbCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgcHJvcHMuY3B1Q29uZmlndXJhdGlvbnNbJHtpbmRleH1dYCk7XG4gICAgfVxuICAgIGNvbnN0IGFyY2hpdGVjdHVyZSA9IFN0cmluZyhjcHUuYXJjaGl0ZWN0dXJlID8/IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNwdUFyY2hpdGVjdHVyZS5BUk1fNjQpXG4gICAgICAudHJpbSgpXG4gICAgICAudG9VcHBlckNhc2UoKTtcbiAgICBpZiAoYXJjaGl0ZWN0dXJlICE9PSBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VDcHVBcmNoaXRlY3R1cmUuQVJNXzY0KSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeU1pY3Jvdm1JbWFnZTogY3B1Q29uZmlndXJhdGlvbnNbJHtpbmRleH1dLmFyY2hpdGVjdHVyZSBtdXN0IGJlIEFSTV82NGApO1xuICAgIH1cbiAgICByZXR1cm4geyBBcmNoaXRlY3R1cmU6IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNwdUFyY2hpdGVjdHVyZS5BUk1fNjQgfTtcbiAgfSk7XG59XG5cbmZ1bmN0aW9uIHJlbmRlckVudmlyb25tZW50VmFyaWFibGVzKFxuICB2YWx1ZXM/OiByZWFkb25seSBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VFbnZpcm9ubWVudFZhcmlhYmxlW10sXG4pOiBBcnJheTx7IEtleTogc3RyaW5nOyBWYWx1ZTogc3RyaW5nIH0+IHtcbiAgaWYgKCh2YWx1ZXM/Lmxlbmd0aCA/PyAwKSA+IDUwKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bUltYWdlIHN1cHBvcnRzIGF0IG1vc3QgNTAgZW52aXJvbm1lbnRWYXJpYWJsZXMgZW50cmllc1wiKTtcbiAgfVxuXG4gIGNvbnN0IHJlbmRlcmVkID0gKHZhbHVlcyA/PyBbXSkubWFwKChlbnRyeSwgaW5kZXgpID0+IHtcbiAgICBpZiAoZW50cnkgPT09IHVuZGVmaW5lZCB8fCBlbnRyeSA9PT0gbnVsbCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgcHJvcHMuZW52aXJvbm1lbnRWYXJpYWJsZXNbJHtpbmRleH1dYCk7XG4gICAgfVxuICAgIGNvbnN0IGtleSA9IG5vcm1hbGl6ZU5vV2hpdGVzcGFjZVN0cmluZyhlbnRyeS5rZXksIGBlbnZpcm9ubWVudFZhcmlhYmxlc1ske2luZGV4fV0ua2V5YCwgMjU2KTtcbiAgICBjb25zdCB2YWx1ZSA9IGVudHJ5LnZhbHVlID09PSB1bmRlZmluZWQgfHwgZW50cnkudmFsdWUgPT09IG51bGwgPyB1bmRlZmluZWQgOiBTdHJpbmcoZW50cnkudmFsdWUpO1xuICAgIGlmICh2YWx1ZSA9PT0gdW5kZWZpbmVkKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBwcm9wcy5lbnZpcm9ubWVudFZhcmlhYmxlc1ske2luZGV4fV0udmFsdWVgKTtcbiAgICB9XG4gICAgaWYgKCFUb2tlbi5pc1VucmVzb2x2ZWQodmFsdWUpICYmIHZhbHVlLmxlbmd0aCA+IDQwOTYpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bUltYWdlOiBlbnZpcm9ubWVudFZhcmlhYmxlc1ske2luZGV4fV0udmFsdWUgbXVzdCBiZSBhdCBtb3N0IDQwOTYgY2hhcmFjdGVyc2ApO1xuICAgIH1cbiAgICByZXR1cm4geyBLZXk6IGtleSwgVmFsdWU6IHZhbHVlIH07XG4gIH0pO1xuXG4gIGFzc2VydE5vRHVwbGljYXRlcyhcbiAgICByZW5kZXJlZC5tYXAoKGVudHJ5KSA9PiBlbnRyeS5LZXkpLFxuICAgIFwiZW52aXJvbm1lbnRWYXJpYWJsZXMga2V5XCIsXG4gICk7XG4gIHJldHVybiByZW5kZXJlZDtcbn1cblxuZnVuY3Rpb24gcmVuZGVySG9va3MoaG9va3M6IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUhvb2tzIHwgdW5kZWZpbmVkKTogUmVjb3JkPHN0cmluZywgdW5rbm93bj4ge1xuICBpZiAoaG9va3MgPT09IHVuZGVmaW5lZCB8fCBob29rcyA9PT0gbnVsbCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBwcm9wcy5ob29rc1wiKTtcbiAgfVxuXG4gIGNvbnN0IHJlbmRlcmVkOiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiA9IHt9O1xuICBjb25zdCBtaWNyb3ZtSG9va3MgPSByZW5kZXJSdW50aW1lSG9va3MoaG9va3MubWljcm92bUhvb2tzKTtcbiAgaWYgKG1pY3Jvdm1Ib29rcykge1xuICAgIHJlbmRlcmVkLk1pY3Jvdm1Ib29rcyA9IG1pY3Jvdm1Ib29rcztcbiAgfVxuICBjb25zdCBtaWNyb3ZtSW1hZ2VIb29rcyA9IHJlbmRlckltYWdlSG9va3MoaG9va3MubWljcm92bUltYWdlSG9va3MpO1xuICBpZiAobWljcm92bUltYWdlSG9va3MpIHtcbiAgICByZW5kZXJlZC5NaWNyb3ZtSW1hZ2VIb29rcyA9IG1pY3Jvdm1JbWFnZUhvb2tzO1xuICB9XG4gIGNvbnN0IGhhc0hvb2tHcm91cCA9IEJvb2xlYW4ocmVuZGVyZWQuTWljcm92bUhvb2tzIHx8IHJlbmRlcmVkLk1pY3Jvdm1JbWFnZUhvb2tzKTtcbiAgaWYgKGhhc0hvb2tHcm91cCAmJiBob29rcy5wb3J0ID09PSB1bmRlZmluZWQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZTogaG9va3MucG9ydCBpcyByZXF1aXJlZCB3aGVuIHByb3BzLmhvb2tzLm1pY3Jvdm1Ib29rcyBvciBwcm9wcy5ob29rcy5taWNyb3ZtSW1hZ2VIb29rcyBpcyBjb25maWd1cmVkXCIsXG4gICAgKTtcbiAgfVxuICBpZiAoaG9va3MucG9ydCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgaWYgKCFoYXNIb29rR3JvdXApIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2U6IGhvb2tzLnBvcnQgcmVxdWlyZXMgcHJvcHMuaG9va3MubWljcm92bUhvb2tzIG9yIHByb3BzLmhvb2tzLm1pY3Jvdm1JbWFnZUhvb2tzXCIsXG4gICAgICApO1xuICAgIH1cbiAgICByZW5kZXJlZC5Qb3J0ID0gbm9ybWFsaXplSW50ZWdlckluUmFuZ2UoaG9va3MucG9ydCwgXCJob29rcy5wb3J0XCIsIDEsIDY1NTM1KTtcbiAgfVxuICByZXR1cm4gcmVuZGVyZWQ7XG59XG5cbmZ1bmN0aW9uIHJlbmRlclJ1bnRpbWVIb29rcyhob29rcz86IEFwcFRoZW9yeU1pY3Jvdm1SdW50aW1lSG9va3MpOiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiB8IHVuZGVmaW5lZCB7XG4gIGlmIChob29rcyA9PT0gdW5kZWZpbmVkKSB7XG4gICAgcmV0dXJuIHVuZGVmaW5lZDtcbiAgfVxuICBpZiAoaG9va3MgPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgcHJvcHMuaG9va3MubWljcm92bUhvb2tzXCIpO1xuICB9XG4gIGNvbnN0IHJlbmRlcmVkOiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiA9IHt9O1xuICBzZXRIb29rTW9kZShyZW5kZXJlZCwgXCJSZXN1bWVcIiwgaG9va3MucmVzdW1lLCBcImhvb2tzLm1pY3Jvdm1Ib29rcy5yZXN1bWVcIik7XG4gIHNldE9wdGlvbmFsSW50ZWdlcihcbiAgICByZW5kZXJlZCxcbiAgICBcIlJlc3VtZVRpbWVvdXRJblNlY29uZHNcIixcbiAgICBob29rcy5yZXN1bWVUaW1lb3V0SW5TZWNvbmRzLFxuICAgIFwiaG9va3MubWljcm92bUhvb2tzLnJlc3VtZVRpbWVvdXRJblNlY29uZHNcIixcbiAgICAxLFxuICAgIDYwLFxuICApO1xuICBzZXRIb29rTW9kZShyZW5kZXJlZCwgXCJSdW5cIiwgaG9va3MucnVuLCBcImhvb2tzLm1pY3Jvdm1Ib29rcy5ydW5cIik7XG4gIHNldE9wdGlvbmFsSW50ZWdlcihcbiAgICByZW5kZXJlZCxcbiAgICBcIlJ1blRpbWVvdXRJblNlY29uZHNcIixcbiAgICBob29rcy5ydW5UaW1lb3V0SW5TZWNvbmRzLFxuICAgIFwiaG9va3MubWljcm92bUhvb2tzLnJ1blRpbWVvdXRJblNlY29uZHNcIixcbiAgICAxLFxuICAgIDYwLFxuICApO1xuICBzZXRIb29rTW9kZShyZW5kZXJlZCwgXCJTdXNwZW5kXCIsIGhvb2tzLnN1c3BlbmQsIFwiaG9va3MubWljcm92bUhvb2tzLnN1c3BlbmRcIik7XG4gIHNldE9wdGlvbmFsSW50ZWdlcihcbiAgICByZW5kZXJlZCxcbiAgICBcIlN1c3BlbmRUaW1lb3V0SW5TZWNvbmRzXCIsXG4gICAgaG9va3Muc3VzcGVuZFRpbWVvdXRJblNlY29uZHMsXG4gICAgXCJob29rcy5taWNyb3ZtSG9va3Muc3VzcGVuZFRpbWVvdXRJblNlY29uZHNcIixcbiAgICAxLFxuICAgIDYwLFxuICApO1xuICBzZXRIb29rTW9kZShyZW5kZXJlZCwgXCJUZXJtaW5hdGVcIiwgaG9va3MudGVybWluYXRlLCBcImhvb2tzLm1pY3Jvdm1Ib29rcy50ZXJtaW5hdGVcIik7XG4gIHNldE9wdGlvbmFsSW50ZWdlcihcbiAgICByZW5kZXJlZCxcbiAgICBcIlRlcm1pbmF0ZVRpbWVvdXRJblNlY29uZHNcIixcbiAgICBob29rcy50ZXJtaW5hdGVUaW1lb3V0SW5TZWNvbmRzLFxuICAgIFwiaG9va3MubWljcm92bUhvb2tzLnRlcm1pbmF0ZVRpbWVvdXRJblNlY29uZHNcIixcbiAgICAxLFxuICAgIDYwLFxuICApO1xuICBpZiAoT2JqZWN0LmtleXMocmVuZGVyZWQpLmxlbmd0aCA9PT0gMCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBhdCBsZWFzdCAxIGhvb2tzLm1pY3Jvdm1Ib29rcyBzZXR0aW5nXCIpO1xuICB9XG4gIHJldHVybiByZW5kZXJlZDtcbn1cblxuZnVuY3Rpb24gcmVuZGVySW1hZ2VIb29rcyhob29rcz86IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUJ1aWxkSG9va3MpOiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiB8IHVuZGVmaW5lZCB7XG4gIGlmIChob29rcyA9PT0gdW5kZWZpbmVkKSB7XG4gICAgcmV0dXJuIHVuZGVmaW5lZDtcbiAgfVxuICBpZiAoaG9va3MgPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgcHJvcHMuaG9va3MubWljcm92bUltYWdlSG9va3NcIik7XG4gIH1cbiAgY29uc3QgcmVuZGVyZWQ6IFJlY29yZDxzdHJpbmcsIHVua25vd24+ID0ge307XG4gIHNldEhvb2tNb2RlKHJlbmRlcmVkLCBcIlJlYWR5XCIsIGhvb2tzLnJlYWR5LCBcImhvb2tzLm1pY3Jvdm1JbWFnZUhvb2tzLnJlYWR5XCIpO1xuICBzZXRPcHRpb25hbEludGVnZXIoXG4gICAgcmVuZGVyZWQsXG4gICAgXCJSZWFkeVRpbWVvdXRJblNlY29uZHNcIixcbiAgICBob29rcy5yZWFkeVRpbWVvdXRJblNlY29uZHMsXG4gICAgXCJob29rcy5taWNyb3ZtSW1hZ2VIb29rcy5yZWFkeVRpbWVvdXRJblNlY29uZHNcIixcbiAgICAxLFxuICAgIDM2MDAsXG4gICk7XG4gIHNldEhvb2tNb2RlKHJlbmRlcmVkLCBcIlZhbGlkYXRlXCIsIGhvb2tzLnZhbGlkYXRlLCBcImhvb2tzLm1pY3Jvdm1JbWFnZUhvb2tzLnZhbGlkYXRlXCIpO1xuICBzZXRPcHRpb25hbEludGVnZXIoXG4gICAgcmVuZGVyZWQsXG4gICAgXCJWYWxpZGF0ZVRpbWVvdXRJblNlY29uZHNcIixcbiAgICBob29rcy52YWxpZGF0ZVRpbWVvdXRJblNlY29uZHMsXG4gICAgXCJob29rcy5taWNyb3ZtSW1hZ2VIb29rcy52YWxpZGF0ZVRpbWVvdXRJblNlY29uZHNcIixcbiAgICAxLFxuICAgIDM2MDAsXG4gICk7XG4gIGlmIChPYmplY3Qua2V5cyhyZW5kZXJlZCkubGVuZ3RoID09PSAwKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bUltYWdlIHJlcXVpcmVzIGF0IGxlYXN0IDEgaG9va3MubWljcm92bUltYWdlSG9va3Mgc2V0dGluZ1wiKTtcbiAgfVxuICByZXR1cm4gcmVuZGVyZWQ7XG59XG5cbmZ1bmN0aW9uIHNldEhvb2tNb2RlKFxuICB0YXJnZXQ6IFJlY29yZDxzdHJpbmcsIHVua25vd24+LFxuICBrZXk6IHN0cmluZyxcbiAgbW9kZTogQXBwVGhlb3J5TWljcm92bUhvb2tNb2RlIHwgdW5kZWZpbmVkLFxuICBwcm9wTmFtZTogc3RyaW5nLFxuKTogdm9pZCB7XG4gIGlmIChtb2RlID09PSB1bmRlZmluZWQpIHtcbiAgICByZXR1cm47XG4gIH1cbiAgY29uc3Qgbm9ybWFsaXplZCA9IFN0cmluZyhtb2RlKS50cmltKCkudG9VcHBlckNhc2UoKTtcbiAgaWYgKG5vcm1hbGl6ZWQgIT09IEFwcFRoZW9yeU1pY3Jvdm1Ib29rTW9kZS5FTkFCTEVEICYmIG5vcm1hbGl6ZWQgIT09IEFwcFRoZW9yeU1pY3Jvdm1Ib29rTW9kZS5ESVNBQkxFRCkge1xuICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bUltYWdlOiAke3Byb3BOYW1lfSBtdXN0IGJlIEVOQUJMRUQgb3IgRElTQUJMRURgKTtcbiAgfVxuICB0YXJnZXRba2V5XSA9IG5vcm1hbGl6ZWQ7XG59XG5cbmZ1bmN0aW9uIHNldE9wdGlvbmFsSW50ZWdlcihcbiAgdGFyZ2V0OiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPixcbiAga2V5OiBzdHJpbmcsXG4gIHZhbHVlOiBudW1iZXIgfCB1bmRlZmluZWQsXG4gIHByb3BOYW1lOiBzdHJpbmcsXG4gIG1pbjogbnVtYmVyLFxuICBtYXg6IG51bWJlcixcbik6IHZvaWQge1xuICBpZiAodmFsdWUgPT09IHVuZGVmaW5lZCkge1xuICAgIHJldHVybjtcbiAgfVxuICB0YXJnZXRba2V5XSA9IG5vcm1hbGl6ZUludGVnZXJJblJhbmdlKHZhbHVlLCBwcm9wTmFtZSwgbWluLCBtYXgpO1xufVxuXG5mdW5jdGlvbiBub3JtYWxpemVMb2dnaW5nKGxvZ2dpbmc6IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUxvZ2dpbmcgfCB1bmRlZmluZWQpOiBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VMb2dnaW5nIHtcbiAgaWYgKGxvZ2dpbmcgPT09IHVuZGVmaW5lZCB8fCBsb2dnaW5nID09PSBudWxsKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bUltYWdlIHJlcXVpcmVzIHByb3BzLmxvZ2dpbmdcIik7XG4gIH1cbiAgY29uc3QgaGFzQ2xvdWRXYXRjaCA9IGxvZ2dpbmcuY2xvdWRXYXRjaCAhPT0gdW5kZWZpbmVkICYmIGxvZ2dpbmcuY2xvdWRXYXRjaCAhPT0gbnVsbDtcbiAgY29uc3QgaGFzRGlzYWJsZWQgPSBsb2dnaW5nLmRpc2FibGVkICE9PSB1bmRlZmluZWQ7XG4gIGlmIChoYXNDbG91ZFdhdGNoID09PSBoYXNEaXNhYmxlZCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZTogbG9nZ2luZyBtdXN0IHNwZWNpZnkgZXhhY3RseSBvbmUgb2YgY2xvdWRXYXRjaCBvciBkaXNhYmxlZFwiKTtcbiAgfVxuICBpZiAoaGFzRGlzYWJsZWQpIHtcbiAgICBpZiAobG9nZ2luZy5kaXNhYmxlZCAhPT0gdHJ1ZSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bUltYWdlOiBsb2dnaW5nLmRpc2FibGVkIG11c3QgYmUgdHJ1ZSB3aGVuIHByb3ZpZGVkXCIpO1xuICAgIH1cbiAgICByZXR1cm4geyBkaXNhYmxlZDogdHJ1ZSB9O1xuICB9XG4gIHJldHVybiB7IGNsb3VkV2F0Y2g6IG5vcm1hbGl6ZUNsb3VkV2F0Y2hMb2dnaW5nKGxvZ2dpbmcuY2xvdWRXYXRjaCkgfTtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplQ2xvdWRXYXRjaExvZ2dpbmcoXG4gIGxvZ2dpbmc6IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUNsb3VkV2F0Y2hMb2dnaW5nIHwgdW5kZWZpbmVkLFxuKTogQXBwVGhlb3J5TWljcm92bUltYWdlQ2xvdWRXYXRjaExvZ2dpbmcge1xuICBpZiAobG9nZ2luZyA9PT0gdW5kZWZpbmVkIHx8IGxvZ2dpbmcgPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgcHJvcHMubG9nZ2luZy5jbG91ZFdhdGNoXCIpO1xuICB9XG4gIHJldHVybiB7XG4gICAgLi4uKGxvZ2dpbmcubG9nR3JvdXAgIT09IHVuZGVmaW5lZCA/IHsgbG9nR3JvdXA6IG5vcm1hbGl6ZUxvZ0dyb3VwKGxvZ2dpbmcubG9nR3JvdXApIH0gOiB7fSksXG4gICAgLi4uKGxvZ2dpbmcubG9nU3RyZWFtICE9PSB1bmRlZmluZWQgPyB7IGxvZ1N0cmVhbTogbm9ybWFsaXplTG9nU3RyZWFtKGxvZ2dpbmcubG9nU3RyZWFtKSB9IDoge30pLFxuICB9O1xufVxuXG5mdW5jdGlvbiByZW5kZXJMb2dnaW5nKGxvZ2dpbmc6IEFwcFRoZW9yeU1pY3Jvdm1JbWFnZUxvZ2dpbmcpOiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiB7XG4gIGlmIChsb2dnaW5nLmNsb3VkV2F0Y2gpIHtcbiAgICByZXR1cm4ge1xuICAgICAgQ2xvdWRXYXRjaDoge1xuICAgICAgICAuLi4obG9nZ2luZy5jbG91ZFdhdGNoLmxvZ0dyb3VwICE9PSB1bmRlZmluZWQgPyB7IExvZ0dyb3VwOiBsb2dnaW5nLmNsb3VkV2F0Y2gubG9nR3JvdXAgfSA6IHt9KSxcbiAgICAgICAgLi4uKGxvZ2dpbmcuY2xvdWRXYXRjaC5sb2dTdHJlYW0gIT09IHVuZGVmaW5lZCA/IHsgTG9nU3RyZWFtOiBsb2dnaW5nLmNsb3VkV2F0Y2gubG9nU3RyZWFtIH0gOiB7fSksXG4gICAgICB9LFxuICAgIH07XG4gIH1cbiAgcmV0dXJuIHsgRGlzYWJsZWQ6IHRydWUgfTtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplTG9nR3JvdXAodmFsdWU6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNvbnN0IG5vcm1hbGl6ZWQgPSBub3JtYWxpemVSZXF1aXJlZFN0cmluZyh2YWx1ZSwgXCJsb2dnaW5nLmNsb3VkV2F0Y2gubG9nR3JvdXBcIik7XG4gIGlmICghVG9rZW4uaXNVbnJlc29sdmVkKHZhbHVlKSAmJiAhL15bYS16QS1aMC05X1xcLS8uI117MSw1MTJ9JC8udGVzdChub3JtYWxpemVkKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZTogbG9nZ2luZy5jbG91ZFdhdGNoLmxvZ0dyb3VwIGlzIG91dHNpZGUgdGhlIENsb3VkV2F0Y2ggTG9ncyBwYXR0ZXJuXCIpO1xuICB9XG4gIHJldHVybiBub3JtYWxpemVkO1xufVxuXG5mdW5jdGlvbiBub3JtYWxpemVMb2dTdHJlYW0odmFsdWU6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNvbnN0IG5vcm1hbGl6ZWQgPSBub3JtYWxpemVSZXF1aXJlZFN0cmluZyh2YWx1ZSwgXCJsb2dnaW5nLmNsb3VkV2F0Y2gubG9nU3RyZWFtXCIpO1xuICBpZiAoIVRva2VuLmlzVW5yZXNvbHZlZCh2YWx1ZSkgJiYgKCEvXlteOipdKiQvLnRlc3Qobm9ybWFsaXplZCkgfHwgbm9ybWFsaXplZC5sZW5ndGggPiA1MTIpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TWljcm92bUltYWdlOiBsb2dnaW5nLmNsb3VkV2F0Y2gubG9nU3RyZWFtIGlzIG91dHNpZGUgdGhlIENsb3VkV2F0Y2ggTG9ncyBwYXR0ZXJuXCIpO1xuICB9XG4gIHJldHVybiBub3JtYWxpemVkO1xufVxuXG5mdW5jdGlvbiByZW5kZXJSZXNvdXJjZXMoXG4gIHJlc291cmNlczogcmVhZG9ubHkgQXBwVGhlb3J5TWljcm92bUltYWdlUmVzb3VyY2VzW10gfCB1bmRlZmluZWQsXG4pOiBBcnJheTx7IE1pbmltdW1NZW1vcnlJbk1pQjogbnVtYmVyIH0+IHtcbiAgaWYgKCFyZXNvdXJjZXMgfHwgcmVzb3VyY2VzLmxlbmd0aCA9PT0gMCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBleGFjdGx5IDEgcmVzb3VyY2VzIGVudHJ5XCIpO1xuICB9XG4gIGlmIChyZXNvdXJjZXMubGVuZ3RoID4gMSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZSBzdXBwb3J0cyBleGFjdGx5IDEgcmVzb3VyY2VzIGVudHJ5XCIpO1xuICB9XG4gIGNvbnN0IHJlc291cmNlID0gcmVzb3VyY2VzWzBdO1xuICBpZiAocmVzb3VyY2UgPT09IHVuZGVmaW5lZCB8fCByZXNvdXJjZSA9PT0gbnVsbCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeU1pY3Jvdm1JbWFnZSByZXF1aXJlcyBwcm9wcy5yZXNvdXJjZXNbMF1cIik7XG4gIH1cbiAgcmV0dXJuIFtcbiAgICB7XG4gICAgICBNaW5pbXVtTWVtb3J5SW5NaUI6IG5vcm1hbGl6ZVBvc2l0aXZlSW50ZWdlcihyZXNvdXJjZS5taW5pbXVtTWVtb3J5SW5NaUIsIFwicmVzb3VyY2VzWzBdLm1pbmltdW1NZW1vcnlJbk1pQlwiKSxcbiAgICB9LFxuICBdO1xufVxuXG5mdW5jdGlvbiBub3JtYWxpemVQb3NpdGl2ZUludGVnZXIodmFsdWU6IG51bWJlciB8IHVuZGVmaW5lZCwgcHJvcE5hbWU6IHN0cmluZyk6IG51bWJlciB7XG4gIGlmICh2YWx1ZSA9PT0gdW5kZWZpbmVkIHx8IHZhbHVlID09PSBudWxsKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKGBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2UgcmVxdWlyZXMgcHJvcHMuJHtwcm9wTmFtZX1gKTtcbiAgfVxuICBpZiAoVG9rZW4uaXNVbnJlc29sdmVkKHZhbHVlKSkge1xuICAgIHJldHVybiB2YWx1ZTtcbiAgfVxuICBpZiAoIU51bWJlci5pc0ludGVnZXIodmFsdWUpIHx8IHZhbHVlIDwgMSkge1xuICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bUltYWdlOiAke3Byb3BOYW1lfSBtdXN0IGJlIGEgcG9zaXRpdmUgaW50ZWdlcmApO1xuICB9XG4gIHJldHVybiB2YWx1ZTtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplSW50ZWdlckluUmFuZ2UodmFsdWU6IG51bWJlciwgcHJvcE5hbWU6IHN0cmluZywgbWluOiBudW1iZXIsIG1heDogbnVtYmVyKTogbnVtYmVyIHtcbiAgaWYgKFRva2VuLmlzVW5yZXNvbHZlZCh2YWx1ZSkpIHtcbiAgICByZXR1cm4gdmFsdWU7XG4gIH1cbiAgaWYgKCFOdW1iZXIuaXNJbnRlZ2VyKHZhbHVlKSB8fCB2YWx1ZSA8IG1pbiB8fCB2YWx1ZSA+IG1heCkge1xuICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5TWljcm92bUltYWdlOiAke3Byb3BOYW1lfSBtdXN0IGJlIGFuIGludGVnZXIgZnJvbSAke21pbn0gdG8gJHttYXh9YCk7XG4gIH1cbiAgcmV0dXJuIHZhbHVlO1xufVxuXG5mdW5jdGlvbiBhc3NlcnROb0R1cGxpY2F0ZXModmFsdWVzOiByZWFkb25seSBzdHJpbmdbXSwgbGFiZWw6IHN0cmluZyk6IHZvaWQge1xuICBjb25zdCBzZWVuID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIGZvciAoY29uc3QgdmFsdWUgb2YgdmFsdWVzKSB7XG4gICAgaWYgKFRva2VuLmlzVW5yZXNvbHZlZCh2YWx1ZSkpIHtcbiAgICAgIGNvbnRpbnVlO1xuICAgIH1cbiAgICBpZiAoc2Vlbi5oYXModmFsdWUpKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeU1pY3Jvdm1JbWFnZSBkb2VzIG5vdCBhbGxvdyBkdXBsaWNhdGUgJHtsYWJlbH0gdmFsdWVzYCk7XG4gICAgfVxuICAgIHNlZW4uYWRkKHZhbHVlKTtcbiAgfVxufVxuXG5mdW5jdGlvbiByZW5kZXJUYWdzKHRhZ3M/OiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmc+KTogQXJyYXk8eyBLZXk6IHN0cmluZzsgVmFsdWU6IHN0cmluZyB9PiB7XG4gIGNvbnN0IHJlbmRlcmVkOiBBcnJheTx7IEtleTogc3RyaW5nOyBWYWx1ZTogc3RyaW5nIH0+ID0gW1xuICAgIHsgS2V5OiBcIkZyYW1ld29ya1wiLCBWYWx1ZTogXCJBcHBUaGVvcnlcIiB9LFxuICAgIHsgS2V5OiBcIkNvbXBvbmVudFwiLCBWYWx1ZTogXCJNaWNyb3ZtSW1hZ2VcIiB9LFxuICBdO1xuXG4gIGZvciAoY29uc3QgW2tleSwgdmFsdWVdIG9mIE9iamVjdC5lbnRyaWVzKHRhZ3MgPz8ge30pLnNvcnQoKFthXSwgW2JdKSA9PiBhLmxvY2FsZUNvbXBhcmUoYikpKSB7XG4gICAgY29uc3Qgbm9ybWFsaXplZEtleSA9IGtleS50cmltKCk7XG4gICAgaWYgKCFub3JtYWxpemVkS2V5KSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlNaWNyb3ZtSW1hZ2U6IHRhZyBrZXlzIGNhbm5vdCBiZSBlbXB0eVwiKTtcbiAgICB9XG4gICAgcmVuZGVyZWQucHVzaCh7IEtleTogbm9ybWFsaXplZEtleSwgVmFsdWU6IHZhbHVlIH0pO1xuICB9XG5cbiAgcmV0dXJuIHJlbmRlcmVkO1xufVxuIl19