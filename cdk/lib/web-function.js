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
exports.AppTheoryWebFunction = exports.AppTheoryPythonInterface = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const lambda = __importStar(require("aws-cdk-lib/aws-lambda"));
const constructs_1 = require("constructs");
/**
 * Runtimes an AppTheory Web Function deploys on.
 *
 * These are the Lambda Web Function managed runtimes: `nodejs24.x` and `nodejs26.x`, where the
 * application starts an HTTP server and reads `AWS_LAMBDA_HTTP_ENDPOINT` for the address to listen
 * on, and `python3.15`, where Lambda manages the HTTP server and passes each request to an ASGI or
 * WSGI application (see {@link AppTheoryPythonAppProps}). `python3.15` is an upstream public
 * preview: it carries no SLA, no Technical Support, and is not for production.
 *
 * The set is closed on purpose: a runtime outside it is refused at synthesis rather than deployed
 * into a function that cannot start.
 */
const SUPPORTED_RUNTIMES = {
    "nodejs24.x": "Node.js 24",
    "nodejs26.x": "Node.js 26",
    "python3.15": "Python 3.15 (upstream public preview)",
};
/**
 * The reserved environment variables the Lambda service or this construct owns.
 *
 * The service publishes the listen address, and the entry point is deployment configuration this
 * construct writes. Accepting either through `environment` would let a second, silent source of
 * truth decide how the function starts, so both are refused with the alternative to use instead.
 */
const RESERVED_ENVIRONMENT = {
    AWS_LAMBDA_HTTP_ENDPOINT: "the Lambda service sets it and the application reads it",
    AWS_LAMBDA_NODEJS_ENTRYPOINT: "set entryPoint instead",
    AWS_LAMBDA_PYTHON_ENTRYPOINT: "set pythonApp instead",
};
/**
 * The Python application a Python Web Function serves.
 *
 * A Python Web Function is not a request/response handler: Lambda manages the HTTP server and
 * passes each request to this application through the interface named here. The interface is part
 * of the stack, so it is deployment configuration rather than a runtime knob.
 */
var AppTheoryPythonInterface;
(function (AppTheoryPythonInterface) {
    /**
     * An ASGI 3.0 application. Concurrent requests run on the application's single event loop.
     */
    AppTheoryPythonInterface["ASGI"] = "asgi";
    /**
     * A WSGI application. Concurrent requests run in the server's pool of worker threads.
     */
    AppTheoryPythonInterface["WSGI"] = "wsgi";
})(AppTheoryPythonInterface || (exports.AppTheoryPythonInterface = AppTheoryPythonInterface = {}));
/**
 * The value a Python Web Function's entry point takes: `interface:module:callable`.
 *
 * The interface prefix is always written, so the runtime serves the declared interface instead of
 * detecting one. Every field is checked here because the runtime only reports a bad entry point
 * when the function starts, which is after the deployment.
 */
function pythonEntryPoint(app) {
    const module = String(app.module ?? "").trim();
    const callable = String(app.callable ?? "app").trim();
    if (!module) {
        throw new Error("AppTheoryWebFunction requires pythonApp.module; it is the module that holds the callable");
    }
    if (module.includes(":")) {
        throw new Error(`AppTheoryWebFunction does not accept "${app.module}" as pythonApp.module; give the module name only, ` +
            "without the callable or an interface prefix");
    }
    if (!callable || callable.includes(":")) {
        throw new Error(`AppTheoryWebFunction does not accept "${app.callable}" as pythonApp.callable; ` +
            "give the callable name only, without the module or an interface prefix");
    }
    const iface = app.interface;
    if (iface !== AppTheoryPythonInterface.ASGI && iface !== AppTheoryPythonInterface.WSGI) {
        throw new Error(`AppTheoryWebFunction does not accept "${String(iface)}" as pythonApp.interface; ` +
            `use ${AppTheoryPythonInterface.ASGI} or ${AppTheoryPythonInterface.WSGI}`);
    }
    return `${iface}:${module}:${callable}`;
}
/**
 * A Lambda Web Function: a function that serves HTTP through its own endpoint.
 *
 * One composition creates the function, its first revision, and the endpoint it answers on, with
 * an endpoint that defaults to `IamAuth` so a function is never public by accident. How the
 * application serves HTTP is decided by its runtime:
 *
 * - **Node.js** (`nodejs24.x`, `nodejs26.x`) — the application starts its own HTTP server and reads
 *   `AWS_LAMBDA_HTTP_ENDPOINT` for the address to listen on. `entryPoint` names the entry file.
 * - **Python** (`python3.15`, upstream public preview) — Lambda manages the HTTP server and passes
 *   each request to an ASGI or WSGI application. `pythonApp` names the module, the callable and the
 *   interface; the construct writes the entry point, and no environment variable decides it.
 *
 * There is no adapter and no second entry point either way: `runtime/` serves request/response
 * Lambda events, and this construct composes the function that serves HTTP directly.
 *
 * A superseded revision is kept: a code or configuration change replaces the revision resource, and
 * a replaced revision the endpoint still routes weight to cannot be deleted, so the construct
 * retains it instead of scheduling its deletion. `Retain` means CloudFormation stops managing the
 * revision — it is not deleted, and it stays available for a weighted split or a rollback — so a
 * superseded revision is not a stack-managed resource afterwards. Deleting the function is this
 * construct's removal path, and the service removes all of its revisions with it.
 *
 * Retaining revisions retains the managed code bucket with them: with
 * `WebFunctionCode.fromAssetToManagedBucket()` the bucket, its bucket policy and the code of every
 * retained revision carry `DeletionPolicy: Retain`, so `cdk destroy` leaves them in place and
 * emptying and deleting them is yours to do. `aws-cdk-lib` warns about it at synthesis.
 * `revisionId` documents the split and rollback workflow.
 *
 * @example
 * // A Node.js application: a page and a streamed response, on an IAM-authorized endpoint
 * const app = new AppTheoryWebFunction(stack, 'Web', {
 *   code: lambda.WebFunctionCode.fromAssetToManagedBucket('app'),
 *   runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
 *   entryPoint: 'server.mjs',
 * });
 * // app.domainName is the endpoint to request, and app.endpoint.grants authorizes callers.
 *
 * @example
 * // A Python ASGI application (`apptheory.ASGIApp` in main.py), on an IAM-authorized endpoint
 * const pythonApp = new AppTheoryWebFunction(stack, 'PythonWeb', {
 *   code: lambda.WebFunctionCode.fromAssetToManagedBucket('app'),
 *   runtime: lambda.WebFunctionRuntime.of('python3.15'),
 *   pythonApp: { module: 'main', interface: AppTheoryPythonInterface.ASGI },
 * });
 */
class AppTheoryWebFunction extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryWebFunction", version: "7.12.0-rc.1" };
    /**
     * The Web Function, its revision, and the endpoint it creates.
     */
    webFunction;
    /**
     * The endpoint requests reach, and the grants that authorize them.
     */
    endpoint;
    /**
     * The domain name to send requests to.
     */
    domainName;
    /**
     * The ARN of the function.
     */
    webFunctionArn;
    /**
     * The ID of the revision this construct created.
     *
     * This is the revision the endpoint sends all of its traffic to. The value is resolved by
     * CloudFormation at deploy time, so a weighted split or a later rollback addresses a revision by
     * the ID an earlier deploy produced. Publish this one as an output and read it back after the
     * deploy, naming the output after the function because a stack with more than one Web Function
     * has more than one revision ID:
     *
     * ```ts
     * new CfnOutput(this, 'PrivateRevisionId', { value: privateFunction.revisionId });
     * new CfnOutput(this, 'PublicRevisionId', { value: publicFunction.revisionId });
     * ```
     *
     * `examples/cdk/web-function` does exactly that (`PrivateRevisionId`, `PublicRevisionId`), and the
     * deployed value is what `endpoint.resource.revisionWeights` takes as the prior revision's ID. To
     * shift traffic, set that L1 property: the `WebFunctionTraffic` helper only expresses
     * `single(revisionId)`, so a weighted split is the documented L1 escape hatch.
     *
     * Record the ID before the next deploy, not after it: the deploy that supersedes a revision writes
     * the new revision's ID into the output, so the ID it replaced is afterwards in no output at all.
     *
     * A revision this construct supersedes is kept rather than deleted, because the endpoint may
     * still route weight to it: the revision resource is retained when a code or configuration change
     * replaces it, so a split or rollback target stays alive through the deploy that superseded it.
     * Retained means CloudFormation no longer manages it — the revision is not deleted, but it is not
     * a stack-managed resource either. Deleting the function is this construct's removal path, and the
     * service removes all of its revisions with it.
     */
    revisionId;
    constructor(scope, id, props) {
        super(scope, id);
        const runtimeName = props.runtime.name;
        if (!Object.hasOwn(SUPPORTED_RUNTIMES, runtimeName)) {
            throw new Error(`AppTheoryWebFunction does not support runtime "${runtimeName}"; ` +
                `supported runtimes are ${Object.keys(SUPPORTED_RUNTIMES).join(", ")}`);
        }
        if (runtimeName.startsWith("python") && props.entryPoint !== undefined) {
            throw new Error(`AppTheoryWebFunction does not accept entryPoint with "${runtimeName}": a Python Web Function ` +
                "serves an ASGI or WSGI application named by pythonApp, not an entry file");
        }
        if (runtimeName.startsWith("python") && props.pythonApp === undefined) {
            throw new Error(`AppTheoryWebFunction requires pythonApp with "${runtimeName}": a Python Web Function serves an ` +
                "ASGI or WSGI application, and pythonApp names its module, callable and interface");
        }
        if (!runtimeName.startsWith("python") && props.pythonApp !== undefined) {
            throw new Error(`AppTheoryWebFunction does not accept pythonApp with "${runtimeName}": only a Python Web ` +
                "Function serves an ASGI or WSGI application; a Node.js one starts its own HTTP server and " +
                "names it with entryPoint");
        }
        const environment = props.environment ?? {};
        for (const [name, reason] of Object.entries(RESERVED_ENVIRONMENT)) {
            if (Object.hasOwn(environment, name)) {
                throw new Error(`AppTheoryWebFunction does not accept ${name} in props.environment; ${reason}`);
            }
        }
        const endpointProps = props.endpoint ?? {};
        const composedEnvironment = { ...environment };
        if (props.pythonApp !== undefined) {
            composedEnvironment.AWS_LAMBDA_PYTHON_ENTRYPOINT = pythonEntryPoint(props.pythonApp);
        }
        this.webFunction = new lambda.WebFunction(this, "Function", {
            code: props.code,
            runtime: props.runtime,
            entryPoint: props.entryPoint,
            environment: Object.keys(composedEnvironment).length === 0 ? undefined : composedEnvironment,
            timeout: props.timeout,
            maxConcurrencyPerEnvironment: props.maxConcurrencyPerEnvironment,
            revisionDescription: props.description,
            defaultEndpointAuth: props.authType ?? lambda.WebFunctionAuthType.IAM_AUTH,
            defaultEndpoint: {
                endpointName: endpointProps.endpointName,
                endpointDescription: endpointProps.description,
                maxEnvironments: endpointProps.maxEnvironments,
                rateLimit: endpointProps.rateLimit,
            },
            role: props.role,
            logGroup: props.logGroup,
            applicationLogLevel: props.applicationLogLevel,
            systemLogLevel: props.systemLogLevel,
        });
        // A code or configuration change replaces the revision resource, and CloudFormation's cleanup
        // would then delete the revision it replaced. Deleting a revision the endpoint still routes
        // weight to fails, so the update stalls in retries and then leaves that revision serving
        // traffic outside the stack. Retain it instead: the superseded revision stays alive for as long
        // as any weight can address it, the deploy cleans up in one pass, and the stack's deletion of
        // the function remains the removal path, because the service removes a function's revisions
        // with the function itself.
        //
        // This is deliberately not a property. A `removalPolicy` that could be set to `DESTROY` would
        // reintroduce the failure it exists to prevent, and the construct cannot see which revisions an
        // endpoint's weights address, because those are assigned on the L1 after composition. There is
        // no second route to deleting a single revision.
        //
        // It is also not free: a retained revision pins the managed code bucket, its policy and the
        // code of every retained revision, so `cdk destroy` leaves them behind for the developer to
        // empty and delete. aws-cdk-lib warns about that at synthesis
        // (`@aws-cdk/aws-lambda:webFunctionManagedBucketRetained`); the warning is left unacknowledged
        // on purpose, because silencing it would not remove the bucket.
        this.webFunction.resourceRevision.applyRemovalPolicy(aws_cdk_lib_1.RemovalPolicy.RETAIN);
        this.endpoint = this.webFunction.endpoint;
        this.domainName = this.endpoint.domainName;
        this.webFunctionArn = this.webFunction.webFunctionArn;
        this.revisionId = this.webFunction.revisionId;
    }
}
exports.AppTheoryWebFunction = AppTheoryWebFunction;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoid2ViLWZ1bmN0aW9uLmpzIiwic291cmNlcyI6WyJ3ZWItZnVuY3Rpb24udHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUFzRDtBQUV0RCxNQUFZLE1BQU0sbURBQStCO0FBRWpELDJDQUF1QztBQUV2Qzs7Ozs7Ozs7Ozs7R0FXRztBQUNILE1BQU0sa0JBQWtCLEdBQStCO0lBQ3JELFlBQVksRUFBRSxZQUFZO0lBQzFCLFlBQVksRUFBRSxZQUFZO0lBQzFCLFlBQVksRUFBRSx1Q0FBdUM7Q0FDdEQsQ0FBQztBQUVGOzs7Ozs7R0FNRztBQUNILE1BQU0sb0JBQW9CLEdBQStCO0lBQ3ZELHdCQUF3QixFQUN0Qix5REFBeUQ7SUFDM0QsNEJBQTRCLEVBQUUsd0JBQXdCO0lBQ3RELDRCQUE0QixFQUFFLHVCQUF1QjtDQUN0RCxDQUFDO0FBRUY7Ozs7OztHQU1HO0FBQ0gsSUFBWSx3QkFVWDtBQVZELFdBQVksd0JBQXdCO0lBQ2xDOztPQUVHO0lBQ0gseUNBQWEsQ0FBQTtJQUViOztPQUVHO0lBQ0gseUNBQWEsQ0FBQTtBQUNmLENBQUMsRUFWVyx3QkFBd0IsYUFBeEIsd0JBQXdCLEdBQXhCLHdCQUF3QixRQVVuQztBQXlNRDs7Ozs7O0dBTUc7QUFDSCxTQUFTLGdCQUFnQixDQUFDLEdBQTRCO0lBQ3BELE1BQU0sTUFBTSxHQUFHLE1BQU0sQ0FBQyxHQUFHLENBQUMsTUFBTSxJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQy9DLE1BQU0sUUFBUSxHQUFHLE1BQU0sQ0FBQyxHQUFHLENBQUMsUUFBUSxJQUFJLEtBQUssQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQ3RELElBQUksQ0FBQyxNQUFNLEVBQUUsQ0FBQztRQUNaLE1BQU0sSUFBSSxLQUFLLENBQUMsMEZBQTBGLENBQUMsQ0FBQztJQUM5RyxDQUFDO0lBQ0QsSUFBSSxNQUFNLENBQUMsUUFBUSxDQUFDLEdBQUcsQ0FBQyxFQUFFLENBQUM7UUFDekIsTUFBTSxJQUFJLEtBQUssQ0FDYix5Q0FBeUMsR0FBRyxDQUFDLE1BQU0sb0RBQW9EO1lBQ3JHLDZDQUE2QyxDQUNoRCxDQUFDO0lBQ0osQ0FBQztJQUNELElBQUksQ0FBQyxRQUFRLElBQUksUUFBUSxDQUFDLFFBQVEsQ0FBQyxHQUFHLENBQUMsRUFBRSxDQUFDO1FBQ3hDLE1BQU0sSUFBSSxLQUFLLENBQ2IseUNBQXlDLEdBQUcsQ0FBQyxRQUFRLDJCQUEyQjtZQUM5RSx3RUFBd0UsQ0FDM0UsQ0FBQztJQUNKLENBQUM7SUFDRCxNQUFNLEtBQUssR0FBRyxHQUFHLENBQUMsU0FBUyxDQUFDO0lBQzVCLElBQUksS0FBSyxLQUFLLHdCQUF3QixDQUFDLElBQUksSUFBSSxLQUFLLEtBQUssd0JBQXdCLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDdkYsTUFBTSxJQUFJLEtBQUssQ0FDYix5Q0FBeUMsTUFBTSxDQUFDLEtBQUssQ0FBQyw0QkFBNEI7WUFDaEYsT0FBTyx3QkFBd0IsQ0FBQyxJQUFJLE9BQU8sd0JBQXdCLENBQUMsSUFBSSxFQUFFLENBQzdFLENBQUM7SUFDSixDQUFDO0lBQ0QsT0FBTyxHQUFHLEtBQUssSUFBSSxNQUFNLElBQUksUUFBUSxFQUFFLENBQUM7QUFDMUMsQ0FBQztBQUVEOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0E2Q0c7QUFDSCwwQkFBa0MsU0FBUSxzQkFBUzs7SUFDakQ7O09BRUc7SUFDYSxXQUFXLENBQXFCO0lBRWhEOztPQUVHO0lBQ2EsUUFBUSxDQUE2QjtJQUVyRDs7T0FFRztJQUNhLFVBQVUsQ0FBUztJQUVuQzs7T0FFRztJQUNhLGNBQWMsQ0FBUztJQUV2Qzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztPQTRCRztJQUNhLFVBQVUsQ0FBUztJQUVuQyxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLEtBQWdDO1FBQ3hFLEtBQUssQ0FBQyxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUM7UUFFakIsTUFBTSxXQUFXLEdBQUcsS0FBSyxDQUFDLE9BQU8sQ0FBQyxJQUFJLENBQUM7UUFDdkMsSUFBSSxDQUFDLE1BQU0sQ0FBQyxNQUFNLENBQUMsa0JBQWtCLEVBQUUsV0FBVyxDQUFDLEVBQUUsQ0FBQztZQUNwRCxNQUFNLElBQUksS0FBSyxDQUNiLGtEQUFrRCxXQUFXLEtBQUs7Z0JBQ2hFLDBCQUEwQixNQUFNLENBQUMsSUFBSSxDQUFDLGtCQUFrQixDQUFDLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxFQUFFLENBQ3pFLENBQUM7UUFDSixDQUFDO1FBQ0QsSUFBSSxXQUFXLENBQUMsVUFBVSxDQUFDLFFBQVEsQ0FBQyxJQUFJLEtBQUssQ0FBQyxVQUFVLEtBQUssU0FBUyxFQUFFLENBQUM7WUFDdkUsTUFBTSxJQUFJLEtBQUssQ0FDYix5REFBeUQsV0FBVywyQkFBMkI7Z0JBQzdGLDBFQUEwRSxDQUM3RSxDQUFDO1FBQ0osQ0FBQztRQUNELElBQUksV0FBVyxDQUFDLFVBQVUsQ0FBQyxRQUFRLENBQUMsSUFBSSxLQUFLLENBQUMsU0FBUyxLQUFLLFNBQVMsRUFBRSxDQUFDO1lBQ3RFLE1BQU0sSUFBSSxLQUFLLENBQ2IsaURBQWlELFdBQVcscUNBQXFDO2dCQUMvRixrRkFBa0YsQ0FDckYsQ0FBQztRQUNKLENBQUM7UUFDRCxJQUFJLENBQUMsV0FBVyxDQUFDLFVBQVUsQ0FBQyxRQUFRLENBQUMsSUFBSSxLQUFLLENBQUMsU0FBUyxLQUFLLFNBQVMsRUFBRSxDQUFDO1lBQ3ZFLE1BQU0sSUFBSSxLQUFLLENBQ2Isd0RBQXdELFdBQVcsdUJBQXVCO2dCQUN4Riw0RkFBNEY7Z0JBQzVGLDBCQUEwQixDQUM3QixDQUFDO1FBQ0osQ0FBQztRQUVELE1BQU0sV0FBVyxHQUFHLEtBQUssQ0FBQyxXQUFXLElBQUksRUFBRSxDQUFDO1FBQzVDLEtBQUssTUFBTSxDQUFDLElBQUksRUFBRSxNQUFNLENBQUMsSUFBSSxNQUFNLENBQUMsT0FBTyxDQUFDLG9CQUFvQixDQUFDLEVBQUUsQ0FBQztZQUNsRSxJQUFJLE1BQU0sQ0FBQyxNQUFNLENBQUMsV0FBVyxFQUFFLElBQUksQ0FBQyxFQUFFLENBQUM7Z0JBQ3JDLE1BQU0sSUFBSSxLQUFLLENBQ2Isd0NBQXdDLElBQUksMEJBQTBCLE1BQU0sRUFBRSxDQUMvRSxDQUFDO1lBQ0osQ0FBQztRQUNILENBQUM7UUFFRCxNQUFNLGFBQWEsR0FBRyxLQUFLLENBQUMsUUFBUSxJQUFJLEVBQUUsQ0FBQztRQUUzQyxNQUFNLG1CQUFtQixHQUFHLEVBQUUsR0FBRyxXQUFXLEVBQUUsQ0FBQztRQUMvQyxJQUFJLEtBQUssQ0FBQyxTQUFTLEtBQUssU0FBUyxFQUFFLENBQUM7WUFDbEMsbUJBQW1CLENBQUMsNEJBQTRCLEdBQUcsZ0JBQWdCLENBQUMsS0FBSyxDQUFDLFNBQVMsQ0FBQyxDQUFDO1FBQ3ZGLENBQUM7UUFFRCxJQUFJLENBQUMsV0FBVyxHQUFHLElBQUksTUFBTSxDQUFDLFdBQVcsQ0FBQyxJQUFJLEVBQUUsVUFBVSxFQUFFO1lBQzFELElBQUksRUFBRSxLQUFLLENBQUMsSUFBSTtZQUNoQixPQUFPLEVBQUUsS0FBSyxDQUFDLE9BQU87WUFDdEIsVUFBVSxFQUFFLEtBQUssQ0FBQyxVQUFVO1lBQzVCLFdBQVcsRUFBRSxNQUFNLENBQUMsSUFBSSxDQUFDLG1CQUFtQixDQUFDLENBQUMsTUFBTSxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUMsU0FBUyxDQUFDLENBQUMsQ0FBQyxtQkFBbUI7WUFDNUYsT0FBTyxFQUFFLEtBQUssQ0FBQyxPQUFPO1lBQ3RCLDRCQUE0QixFQUFFLEtBQUssQ0FBQyw0QkFBNEI7WUFDaEUsbUJBQW1CLEVBQUUsS0FBSyxDQUFDLFdBQVc7WUFDdEMsbUJBQW1CLEVBQUUsS0FBSyxDQUFDLFFBQVEsSUFBSSxNQUFNLENBQUMsbUJBQW1CLENBQUMsUUFBUTtZQUMxRSxlQUFlLEVBQUU7Z0JBQ2YsWUFBWSxFQUFFLGFBQWEsQ0FBQyxZQUFZO2dCQUN4QyxtQkFBbUIsRUFBRSxhQUFhLENBQUMsV0FBVztnQkFDOUMsZUFBZSxFQUFFLGFBQWEsQ0FBQyxlQUFlO2dCQUM5QyxTQUFTLEVBQUUsYUFBYSxDQUFDLFNBQVM7YUFDbkM7WUFDRCxJQUFJLEVBQUUsS0FBSyxDQUFDLElBQUk7WUFDaEIsUUFBUSxFQUFFLEtBQUssQ0FBQyxRQUFRO1lBQ3hCLG1CQUFtQixFQUFFLEtBQUssQ0FBQyxtQkFBbUI7WUFDOUMsY0FBYyxFQUFFLEtBQUssQ0FBQyxjQUFjO1NBQ3JDLENBQUMsQ0FBQztRQUVILDhGQUE4RjtRQUM5Riw0RkFBNEY7UUFDNUYseUZBQXlGO1FBQ3pGLGdHQUFnRztRQUNoRyw4RkFBOEY7UUFDOUYsNEZBQTRGO1FBQzVGLDRCQUE0QjtRQUM1QixFQUFFO1FBQ0YsOEZBQThGO1FBQzlGLGdHQUFnRztRQUNoRywrRkFBK0Y7UUFDL0YsaURBQWlEO1FBQ2pELEVBQUU7UUFDRiw0RkFBNEY7UUFDNUYsNEZBQTRGO1FBQzVGLDhEQUE4RDtRQUM5RCwrRkFBK0Y7UUFDL0YsZ0VBQWdFO1FBQ2hFLElBQUksQ0FBQyxXQUFXLENBQUMsZ0JBQWdCLENBQUMsa0JBQWtCLENBQUMsMkJBQWEsQ0FBQyxNQUFNLENBQUMsQ0FBQztRQUUzRSxJQUFJLENBQUMsUUFBUSxHQUFHLElBQUksQ0FBQyxXQUFXLENBQUMsUUFBUSxDQUFDO1FBQzFDLElBQUksQ0FBQyxVQUFVLEdBQUcsSUFBSSxDQUFDLFFBQVEsQ0FBQyxVQUFVLENBQUM7UUFDM0MsSUFBSSxDQUFDLGNBQWMsR0FBRyxJQUFJLENBQUMsV0FBVyxDQUFDLGNBQWMsQ0FBQztRQUN0RCxJQUFJLENBQUMsVUFBVSxHQUFHLElBQUksQ0FBQyxXQUFXLENBQUMsVUFBVSxDQUFDO0lBQ2hELENBQUM7Q0FDRiIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IER1cmF0aW9uLCBSZW1vdmFsUG9saWN5IH0gZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgKiBhcyBpYW0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1pYW1cIjtcbmltcG9ydCAqIGFzIGxhbWJkYSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxhbWJkYVwiO1xuaW1wb3J0ICogYXMgbG9ncyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxvZ3NcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbi8qKlxuICogUnVudGltZXMgYW4gQXBwVGhlb3J5IFdlYiBGdW5jdGlvbiBkZXBsb3lzIG9uLlxuICpcbiAqIFRoZXNlIGFyZSB0aGUgTGFtYmRhIFdlYiBGdW5jdGlvbiBtYW5hZ2VkIHJ1bnRpbWVzOiBgbm9kZWpzMjQueGAgYW5kIGBub2RlanMyNi54YCwgd2hlcmUgdGhlXG4gKiBhcHBsaWNhdGlvbiBzdGFydHMgYW4gSFRUUCBzZXJ2ZXIgYW5kIHJlYWRzIGBBV1NfTEFNQkRBX0hUVFBfRU5EUE9JTlRgIGZvciB0aGUgYWRkcmVzcyB0byBsaXN0ZW5cbiAqIG9uLCBhbmQgYHB5dGhvbjMuMTVgLCB3aGVyZSBMYW1iZGEgbWFuYWdlcyB0aGUgSFRUUCBzZXJ2ZXIgYW5kIHBhc3NlcyBlYWNoIHJlcXVlc3QgdG8gYW4gQVNHSSBvclxuICogV1NHSSBhcHBsaWNhdGlvbiAoc2VlIHtAbGluayBBcHBUaGVvcnlQeXRob25BcHBQcm9wc30pLiBgcHl0aG9uMy4xNWAgaXMgYW4gdXBzdHJlYW0gcHVibGljXG4gKiBwcmV2aWV3OiBpdCBjYXJyaWVzIG5vIFNMQSwgbm8gVGVjaG5pY2FsIFN1cHBvcnQsIGFuZCBpcyBub3QgZm9yIHByb2R1Y3Rpb24uXG4gKlxuICogVGhlIHNldCBpcyBjbG9zZWQgb24gcHVycG9zZTogYSBydW50aW1lIG91dHNpZGUgaXQgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMgcmF0aGVyIHRoYW4gZGVwbG95ZWRcbiAqIGludG8gYSBmdW5jdGlvbiB0aGF0IGNhbm5vdCBzdGFydC5cbiAqL1xuY29uc3QgU1VQUE9SVEVEX1JVTlRJTUVTOiB7IFtuYW1lOiBzdHJpbmddOiBzdHJpbmcgfSA9IHtcbiAgXCJub2RlanMyNC54XCI6IFwiTm9kZS5qcyAyNFwiLFxuICBcIm5vZGVqczI2LnhcIjogXCJOb2RlLmpzIDI2XCIsXG4gIFwicHl0aG9uMy4xNVwiOiBcIlB5dGhvbiAzLjE1ICh1cHN0cmVhbSBwdWJsaWMgcHJldmlldylcIixcbn07XG5cbi8qKlxuICogVGhlIHJlc2VydmVkIGVudmlyb25tZW50IHZhcmlhYmxlcyB0aGUgTGFtYmRhIHNlcnZpY2Ugb3IgdGhpcyBjb25zdHJ1Y3Qgb3ducy5cbiAqXG4gKiBUaGUgc2VydmljZSBwdWJsaXNoZXMgdGhlIGxpc3RlbiBhZGRyZXNzLCBhbmQgdGhlIGVudHJ5IHBvaW50IGlzIGRlcGxveW1lbnQgY29uZmlndXJhdGlvbiB0aGlzXG4gKiBjb25zdHJ1Y3Qgd3JpdGVzLiBBY2NlcHRpbmcgZWl0aGVyIHRocm91Z2ggYGVudmlyb25tZW50YCB3b3VsZCBsZXQgYSBzZWNvbmQsIHNpbGVudCBzb3VyY2Ugb2ZcbiAqIHRydXRoIGRlY2lkZSBob3cgdGhlIGZ1bmN0aW9uIHN0YXJ0cywgc28gYm90aCBhcmUgcmVmdXNlZCB3aXRoIHRoZSBhbHRlcm5hdGl2ZSB0byB1c2UgaW5zdGVhZC5cbiAqL1xuY29uc3QgUkVTRVJWRURfRU5WSVJPTk1FTlQ6IHsgW25hbWU6IHN0cmluZ106IHN0cmluZyB9ID0ge1xuICBBV1NfTEFNQkRBX0hUVFBfRU5EUE9JTlQ6XG4gICAgXCJ0aGUgTGFtYmRhIHNlcnZpY2Ugc2V0cyBpdCBhbmQgdGhlIGFwcGxpY2F0aW9uIHJlYWRzIGl0XCIsXG4gIEFXU19MQU1CREFfTk9ERUpTX0VOVFJZUE9JTlQ6IFwic2V0IGVudHJ5UG9pbnQgaW5zdGVhZFwiLFxuICBBV1NfTEFNQkRBX1BZVEhPTl9FTlRSWVBPSU5UOiBcInNldCBweXRob25BcHAgaW5zdGVhZFwiLFxufTtcblxuLyoqXG4gKiBUaGUgUHl0aG9uIGFwcGxpY2F0aW9uIGEgUHl0aG9uIFdlYiBGdW5jdGlvbiBzZXJ2ZXMuXG4gKlxuICogQSBQeXRob24gV2ViIEZ1bmN0aW9uIGlzIG5vdCBhIHJlcXVlc3QvcmVzcG9uc2UgaGFuZGxlcjogTGFtYmRhIG1hbmFnZXMgdGhlIEhUVFAgc2VydmVyIGFuZFxuICogcGFzc2VzIGVhY2ggcmVxdWVzdCB0byB0aGlzIGFwcGxpY2F0aW9uIHRocm91Z2ggdGhlIGludGVyZmFjZSBuYW1lZCBoZXJlLiBUaGUgaW50ZXJmYWNlIGlzIHBhcnRcbiAqIG9mIHRoZSBzdGFjaywgc28gaXQgaXMgZGVwbG95bWVudCBjb25maWd1cmF0aW9uIHJhdGhlciB0aGFuIGEgcnVudGltZSBrbm9iLlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlQeXRob25JbnRlcmZhY2Uge1xuICAvKipcbiAgICogQW4gQVNHSSAzLjAgYXBwbGljYXRpb24uIENvbmN1cnJlbnQgcmVxdWVzdHMgcnVuIG9uIHRoZSBhcHBsaWNhdGlvbidzIHNpbmdsZSBldmVudCBsb29wLlxuICAgKi9cbiAgQVNHSSA9IFwiYXNnaVwiLFxuXG4gIC8qKlxuICAgKiBBIFdTR0kgYXBwbGljYXRpb24uIENvbmN1cnJlbnQgcmVxdWVzdHMgcnVuIGluIHRoZSBzZXJ2ZXIncyBwb29sIG9mIHdvcmtlciB0aHJlYWRzLlxuICAgKi9cbiAgV1NHSSA9IFwid3NnaVwiLFxufVxuXG4vKipcbiAqIFRoZSBQeXRob24gYXBwbGljYXRpb24gYSBQeXRob24gV2ViIEZ1bmN0aW9uIHNlcnZlcywgYXMgdGhlIHJ1bnRpbWUgbG9hZHMgaXQuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UHl0aG9uQXBwUHJvcHMge1xuICAvKipcbiAgICogVGhlIG1vZHVsZSB0aGF0IGhvbGRzIHRoZSBjYWxsYWJsZSwgcmVsYXRpdmUgdG8gdGhlIHJvb3Qgb2YgdGhlIGRlcGxveW1lbnQgcGFja2FnZSBhbmQgd2l0aG91dFxuICAgKiB0aGUgYC5weWAgZXh0ZW5zaW9uLCBmb3IgZXhhbXBsZSBgbWFpbmAuXG4gICAqXG4gICAqIE11c3Qgbm90IGNvbnRhaW4gYSBjb2xvbjogdGhlIHJ1bnRpbWUncyBlbnRyeS1wb2ludCBzeW50YXggaXMgYG1vZHVsZTpjYWxsYWJsZWAuXG4gICAqL1xuICByZWFkb25seSBtb2R1bGU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIG5hbWUgb2YgdGhlIGNhbGxhYmxlIHRoZSBtb2R1bGUgZXhwb3Nlcy5cbiAgICpcbiAgICogQGRlZmF1bHQgXCJhcHBcIlxuICAgKi9cbiAgcmVhZG9ubHkgY2FsbGFibGU/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBpbnRlcmZhY2UgdGhlIGNhbGxhYmxlIGltcGxlbWVudHMuXG4gICAqXG4gICAqIGBBU0dJYCBkZWNsYXJlcyBhbiBhc3luYyBjYWxsYWJsZTsgYFdTR0lgIGRlY2xhcmVzIGEgc3luY2hyb25vdXMgb25lLiBUaGUgaW50ZXJmYWNlIGlzIHdyaXR0ZW5cbiAgICogd2l0aCB0aGUgZW50cnkgcG9pbnQgKGFzIGBhc2dpOm1vZHVsZTpjYWxsYWJsZWApLCBzbyB0aGUgcnVudGltZSBuZXZlciBoYXMgdG8gZ3Vlc3MuXG4gICAqL1xuICByZWFkb25seSBpbnRlcmZhY2U6IEFwcFRoZW9yeVB5dGhvbkludGVyZmFjZTtcbn1cblxuLyoqXG4gKiBUaGUgZW5kcG9pbnQgYSBXZWIgRnVuY3Rpb24gc2VydmVzIHJlcXVlc3RzIG9uLlxuICpcbiAqIEV2ZXJ5IGZpZWxkIGhlcmUgaXMgZGVwbG95bWVudCBjb25maWd1cmF0aW9uLCBub3QgYSBydW50aW1lIGtub2I6IHRoZSBlbmRwb2ludCBpcyBwYXJ0IG9mIHRoZVxuICogc3RhY2ssIHNvIGl0cyBzaGFwZSBpcyBkZWNpZGVkIGF0IHN5bnRoZXNpcyB0aW1lIGFuZCBuZXZlciBieSBhbiBlbnZpcm9ubWVudCB2YXJpYWJsZS5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlXZWJGdW5jdGlvbkVuZHBvaW50UHJvcHMge1xuICAvKipcbiAgICogVGhlIG5hbWUgb2YgdGhlIGVuZHBvaW50LlxuICAgKlxuICAgKiBNdXN0IGJlIDIgdG8gNjQgY2hhcmFjdGVycyBvZiBsZXR0ZXJzLCBudW1iZXJzLCBoeXBoZW5zIG9yIHVuZGVyc2NvcmVzLCBzdGFydGluZyBhbmQgZW5kaW5nXG4gICAqIHdpdGggYSBsZXR0ZXIgb3IgbnVtYmVyLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSB0aGUgZW5kcG9pbnQgaXMgbmFtZWQgYHByb2RgIGluIHRoZSBob21lIFJlZ2lvblxuICAgKi9cbiAgcmVhZG9ubHkgZW5kcG9pbnROYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBIGRlc2NyaXB0aW9uIG9mIHRoZSBlbmRwb2ludC5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gbm8gZGVzY3JpcHRpb25cbiAgICovXG4gIHJlYWRvbmx5IGRlc2NyaXB0aW9uPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgbWF4aW11bSBudW1iZXIgb2YgY29uY3VycmVudCBleGVjdXRpb24gZW52aXJvbm1lbnRzIHRoZSBlbmRwb2ludCBtYXkgdXNlLlxuICAgKlxuICAgKiBBIGNhcCBvbiB0b3Agb2YgdGhlIGFjY291bnQncyB2Q1BVIHF1b3RhLCBub3QgYSByZXNlcnZhdGlvbi4gTXVzdCBiZSAyIG9yIGdyZWF0ZXIuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHNjYWxpbmcgaXMgbGltaXRlZCBvbmx5IGJ5IHRoZSBhY2NvdW50J3MgdkNQVSBxdW90YVxuICAgKi9cbiAgcmVhZG9ubHkgbWF4RW52aXJvbm1lbnRzPzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBUaGUgbWF4aW11bSByZXF1ZXN0IHJhdGUgcGVyIHNlY29uZCB0aGUgZW5kcG9pbnQgYWNjZXB0cy5cbiAgICpcbiAgICogVGhlIHNlcnZpY2UgYWNjZXB0cyAwLCAxMDAgdGhyb3VnaCAxMDAwIGluIGluY3JlbWVudHMgb2YgMTAwLCBhbmQgMjAwMCB0aHJvdWdoIDEwMDAwIGluXG4gICAqIGluY3JlbWVudHMgb2YgMTAwMC4gV2hpY2ggb2YgdGhvc2UgYSBSZWdpb24gYWNjZXB0cyB2YXJpZXMsIGFuZCBhbiB1bnN1cHBvcnRlZCB2YWx1ZSBpc1xuICAgKiByZWplY3RlZCBhdCBkZXBsb3kgdGltZSB3aXRoIHRoZSB2YWx1ZXMgdGhhdCBSZWdpb24gZG9lcyBhY2NlcHQuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHRoZSByZXF1ZXN0IHJhdGUgaXMgbGltaXRlZCBvbmx5IGJ5IHRoZSBhY2NvdW50J3MgcmF0ZSBsaW1pdCBxdW90YVxuICAgKi9cbiAgcmVhZG9ubHkgcmF0ZUxpbWl0PzogbnVtYmVyO1xufVxuXG4vKipcbiAqIFByb3BlcnRpZXMgZm9yIGFuIEFwcFRoZW9yeSBXZWIgRnVuY3Rpb24uXG4gKlxuICogQSBXZWIgRnVuY3Rpb24gaXMgYSBMYW1iZGEgZnVuY3Rpb24gdGhhdCBzZXJ2ZXMgSFRUUCBkaXJlY3RseTogdGhlIGFwcGxpY2F0aW9uIHN0YXJ0cyBpdHMgb3duXG4gKiBIVFRQIHNlcnZlciBhbmQgb25lIGV4ZWN1dGlvbiBlbnZpcm9ubWVudCBhbnN3ZXJzIG1hbnkgY29uY3VycmVudCByZXF1ZXN0cy4gVGhhdCBpcyBhIGRpZmZlcmVudFxuICogZXhlY3V0aW9uIG1vZGVsIGZyb20gdGhlIHJlcXVlc3QvcmVzcG9uc2UgcnVudGltZSBpbiBgcnVudGltZS9gLCBhbmQgdGhpcyBjb25zdHJ1Y3QgY29tcG9zZXMgdGhlXG4gKiBkZXBsb3ltZW50IGZvciBpdC5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlXZWJGdW5jdGlvblByb3BzIHtcbiAgLyoqXG4gICAqIFRoZSBkZXBsb3ltZW50IHBhY2thZ2U6IGEgZGlyZWN0b3J5IHRvIGFzc2V0LCBvciBhIGJ1Y2tldCBvYmplY3QgaG9sZGluZyB0aGUgYXBwbGljYXRpb24uXG4gICAqL1xuICByZWFkb25seSBjb2RlOiBsYW1iZGEuV2ViRnVuY3Rpb25Db2RlO1xuXG4gIC8qKlxuICAgKiBUaGUgbWFuYWdlZCBydW50aW1lIHRoZSByZXZpc2lvbiBydW5zLlxuICAgKlxuICAgKiBPbmx5IGBub2RlanMyNC54YCBhbmQgYG5vZGVqczI2LnhgIGFyZSBhY2NlcHRlZDsgYW55IG90aGVyIHJ1bnRpbWUgaXMgcmVmdXNlZCBhdCBzeW50aGVzaXMuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIGEgcnVudGltZSBpcyByZXF1aXJlZFxuICAgKi9cbiAgcmVhZG9ubHkgcnVudGltZTogbGFtYmRhLldlYkZ1bmN0aW9uUnVudGltZTtcblxuICAvKipcbiAgICogVGhlIGVudHJ5IGZpbGUgdGhlIHJ1bnRpbWUgbG9hZHMsIHJlbGF0aXZlIHRvIHRoZSByb290IG9mIHRoZSBkZXBsb3ltZW50IHBhY2thZ2UuXG4gICAqXG4gICAqIE9ubHkgc3VwcG9ydGVkIGZvciBOb2RlLmpzIHJ1bnRpbWVzLiBXaGVuIHNldCwgaXQgaXMgcGFzc2VkIHRvIHRoZSBydW50aW1lIHRocm91Z2hcbiAgICogYEFXU19MQU1CREFfTk9ERUpTX0VOVFJZUE9JTlRgOyBkbyBub3QgYWxzbyBzZXQgdGhhdCB2YXJpYWJsZSBpbiBgZW52aXJvbm1lbnRgLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSB0aGUgcnVudGltZSdzIGRlZmF1bHQgZW50cnkgcG9pbnQsIGBpbmRleC5qc2BcbiAgICovXG4gIHJlYWRvbmx5IGVudHJ5UG9pbnQ/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIEVudmlyb25tZW50IHZhcmlhYmxlcyBmb3IgdGhlIHJldmlzaW9uLlxuICAgKlxuICAgKiBgQVdTX0xBTUJEQV9IVFRQX0VORFBPSU5UYCBpcyBzZXQgYnkgdGhlIExhbWJkYSBzZXJ2aWNlIGFuZCBtdXN0IG5vdCBiZSBzZXQgaGVyZTogdGhlXG4gICAqIGFwcGxpY2F0aW9uIHJlYWRzIGl0IHRvIGxlYXJuIHdoZXJlIHRvIGxpc3Rlbi5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gbm8gZW52aXJvbm1lbnQgdmFyaWFibGVzXG4gICAqL1xuICByZWFkb25seSBlbnZpcm9ubWVudD86IHsgW2tleTogc3RyaW5nXTogc3RyaW5nIH07XG5cbiAgLyoqXG4gICAqIFRoZSB0aW1lb3V0IG9mIG9uZSByZXF1ZXN0LCBpbiBzZWNvbmRzLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSB0aGUgc2VydmljZSBkZWZhdWx0IG9mIDMwIHNlY29uZHNcbiAgICovXG4gIHJlYWRvbmx5IHRpbWVvdXQ/OiBEdXJhdGlvbjtcblxuICAvKipcbiAgICogVGhlIG1heGltdW0gbnVtYmVyIG9mIGNvbmN1cnJlbnQgcmVxdWVzdHMgb25lIGV4ZWN1dGlvbiBlbnZpcm9ubWVudCBhbnN3ZXJzLlxuICAgKlxuICAgKiBNdXN0IGJlIGFuIGludGVnZXIgYmV0d2VlbiAxIGFuZCAxMjguXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHRoZSBzZXJ2aWNlIGRlZmF1bHQgb2YgNjRcbiAgICovXG4gIHJlYWRvbmx5IG1heENvbmN1cnJlbmN5UGVyRW52aXJvbm1lbnQ/OiBudW1iZXI7XG5cbiAgLyoqXG4gICAqIEEgZGVzY3JpcHRpb24gb2YgdGhlIHJldmlzaW9uLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBubyBkZXNjcmlwdGlvblxuICAgKi9cbiAgcmVhZG9ubHkgZGVzY3JpcHRpb24/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFdobyBhdXRob3JpemVzIHJlcXVlc3RzIHRvIHRoZSBlbmRwb2ludC5cbiAgICpcbiAgICogYElBTV9BVVRIYCBpcyB0aGUgZGVmYXVsdDogdGhlIGVuZHBvaW50IGlzIG5vdCBwdWJsaWMgYW5kIExhbWJkYSBhdXRob3JpemVzIGV2ZXJ5IHJlcXVlc3RcbiAgICogYWdhaW5zdCBJQU0uIGBBUFBMSUNBVElPTl9NQU5BR0VEYCBtYWtlcyB0aGUgZW5kcG9pbnQgcHVibGljIGFuZCBsZWF2ZXMgYXV0aG9yaXphdGlvbiB0byB0aGVcbiAgICogYXBwbGljYXRpb24sIGFuZCBpcyB0aGVyZWZvcmUgbmV2ZXIgYSBkZWZhdWx0LlxuICAgKlxuICAgKiBAZGVmYXVsdCBsYW1iZGEuV2ViRnVuY3Rpb25BdXRoVHlwZS5JQU1fQVVUSFxuICAgKi9cbiAgcmVhZG9ubHkgYXV0aFR5cGU/OiBsYW1iZGEuV2ViRnVuY3Rpb25BdXRoVHlwZTtcblxuICAvKipcbiAgICogU2V0dGluZ3Mgb2YgdGhlIGVuZHBvaW50IHRoZSBmdW5jdGlvbiBzZXJ2ZXMgcmVxdWVzdHMgb24uXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIGEgaG9tZS1SZWdpb24gZW5kcG9pbnQgbmFtZWQgYHByb2RgXG4gICAqL1xuICByZWFkb25seSBlbmRwb2ludD86IEFwcFRoZW9yeVdlYkZ1bmN0aW9uRW5kcG9pbnRQcm9wcztcblxuICAvKipcbiAgICogVGhlIGV4ZWN1dGlvbiByb2xlLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBhIG5ldyByb2xlIHdpdGggYEFXU0xhbWJkYUJhc2ljRXhlY3V0aW9uUm9sZWAgaXMgY3JlYXRlZFxuICAgKi9cbiAgcmVhZG9ubHkgcm9sZT86IGlhbS5JUm9sZTtcblxuICAvKipcbiAgICogVGhlIGxvZyBncm91cCB0aGUgZnVuY3Rpb24gc2VuZHMgaXRzIGxvZ3MgdG8uXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIGEgbG9nIGdyb3VwIGlzIGNyZWF0ZWQgYW5kIHJldGFpbmVkIHdoZW4gdGhlIHN0YWNrIGlzIGRlbGV0ZWRcbiAgICovXG4gIHJlYWRvbmx5IGxvZ0dyb3VwPzogbG9ncy5JTG9nR3JvdXA7XG5cbiAgLyoqXG4gICAqIFRoZSBtaW5pbXVtIGxvZyBsZXZlbCBvZiBhcHBsaWNhdGlvbiBsb2dzLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBubyBhcHBsaWNhdGlvbiBsb2cgbGV2ZWwgZmlsdGVyaW5nXG4gICAqL1xuICByZWFkb25seSBhcHBsaWNhdGlvbkxvZ0xldmVsPzogbGFtYmRhLkFwcGxpY2F0aW9uTG9nTGV2ZWw7XG5cbiAgLyoqXG4gICAqIFRoZSBtaW5pbXVtIGxvZyBsZXZlbCBvZiBzeXN0ZW0gbG9ncy5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gbm8gc3lzdGVtIGxvZyBsZXZlbCBmaWx0ZXJpbmdcbiAgICovXG4gIHJlYWRvbmx5IHN5c3RlbUxvZ0xldmVsPzogbGFtYmRhLlN5c3RlbUxvZ0xldmVsO1xuXG4gIC8qKlxuICAgKiBUaGUgUHl0aG9uIGFwcGxpY2F0aW9uIGEgYHB5dGhvbjMuMTVgIFdlYiBGdW5jdGlvbiBzZXJ2ZXMuXG4gICAqXG4gICAqIFJlcXVpcmVkIHdpdGggYSBQeXRob24gcnVudGltZSwgYW5kIHJlZnVzZWQgd2l0aCBhIE5vZGUuanMgcnVudGltZTogYSBOb2RlLmpzIFdlYiBGdW5jdGlvblxuICAgKiBzdGFydHMgaXRzIG93biBIVFRQIHNlcnZlciBhbmQgbmFtZXMgaXRzIGVudHJ5IGZpbGUgdGhyb3VnaCBgZW50cnlQb2ludGAgaW5zdGVhZC5cbiAgICpcbiAgICogYHB5dGhvbjMuMTVgIGlzIGFuIHVwc3RyZWFtIHB1YmxpYyBwcmV2aWV3OiBub3QgY292ZXJlZCBieSB0aGUgTGFtYmRhIFNMQSBvciBUZWNobmljYWxcbiAgICogU3VwcG9ydCwgYW5kIG5vdCBmb3IgcHJvZHVjdGlvbi5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gdGhlIHJ1bnRpbWUgaXMgbm90IFB5dGhvblxuICAgKi9cbiAgcmVhZG9ubHkgcHl0aG9uQXBwPzogQXBwVGhlb3J5UHl0aG9uQXBwUHJvcHM7XG59XG5cbi8qKlxuICogVGhlIHZhbHVlIGEgUHl0aG9uIFdlYiBGdW5jdGlvbidzIGVudHJ5IHBvaW50IHRha2VzOiBgaW50ZXJmYWNlOm1vZHVsZTpjYWxsYWJsZWAuXG4gKlxuICogVGhlIGludGVyZmFjZSBwcmVmaXggaXMgYWx3YXlzIHdyaXR0ZW4sIHNvIHRoZSBydW50aW1lIHNlcnZlcyB0aGUgZGVjbGFyZWQgaW50ZXJmYWNlIGluc3RlYWQgb2ZcbiAqIGRldGVjdGluZyBvbmUuIEV2ZXJ5IGZpZWxkIGlzIGNoZWNrZWQgaGVyZSBiZWNhdXNlIHRoZSBydW50aW1lIG9ubHkgcmVwb3J0cyBhIGJhZCBlbnRyeSBwb2ludFxuICogd2hlbiB0aGUgZnVuY3Rpb24gc3RhcnRzLCB3aGljaCBpcyBhZnRlciB0aGUgZGVwbG95bWVudC5cbiAqL1xuZnVuY3Rpb24gcHl0aG9uRW50cnlQb2ludChhcHA6IEFwcFRoZW9yeVB5dGhvbkFwcFByb3BzKTogc3RyaW5nIHtcbiAgY29uc3QgbW9kdWxlID0gU3RyaW5nKGFwcC5tb2R1bGUgPz8gXCJcIikudHJpbSgpO1xuICBjb25zdCBjYWxsYWJsZSA9IFN0cmluZyhhcHAuY2FsbGFibGUgPz8gXCJhcHBcIikudHJpbSgpO1xuICBpZiAoIW1vZHVsZSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeVdlYkZ1bmN0aW9uIHJlcXVpcmVzIHB5dGhvbkFwcC5tb2R1bGU7IGl0IGlzIHRoZSBtb2R1bGUgdGhhdCBob2xkcyB0aGUgY2FsbGFibGVcIik7XG4gIH1cbiAgaWYgKG1vZHVsZS5pbmNsdWRlcyhcIjpcIikpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5V2ViRnVuY3Rpb24gZG9lcyBub3QgYWNjZXB0IFwiJHthcHAubW9kdWxlfVwiIGFzIHB5dGhvbkFwcC5tb2R1bGU7IGdpdmUgdGhlIG1vZHVsZSBuYW1lIG9ubHksIGAgK1xuICAgICAgICBcIndpdGhvdXQgdGhlIGNhbGxhYmxlIG9yIGFuIGludGVyZmFjZSBwcmVmaXhcIixcbiAgICApO1xuICB9XG4gIGlmICghY2FsbGFibGUgfHwgY2FsbGFibGUuaW5jbHVkZXMoXCI6XCIpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGRvZXMgbm90IGFjY2VwdCBcIiR7YXBwLmNhbGxhYmxlfVwiIGFzIHB5dGhvbkFwcC5jYWxsYWJsZTsgYCArXG4gICAgICAgIFwiZ2l2ZSB0aGUgY2FsbGFibGUgbmFtZSBvbmx5LCB3aXRob3V0IHRoZSBtb2R1bGUgb3IgYW4gaW50ZXJmYWNlIHByZWZpeFwiLFxuICAgICk7XG4gIH1cbiAgY29uc3QgaWZhY2UgPSBhcHAuaW50ZXJmYWNlO1xuICBpZiAoaWZhY2UgIT09IEFwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5BU0dJICYmIGlmYWNlICE9PSBBcHBUaGVvcnlQeXRob25JbnRlcmZhY2UuV1NHSSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlXZWJGdW5jdGlvbiBkb2VzIG5vdCBhY2NlcHQgXCIke1N0cmluZyhpZmFjZSl9XCIgYXMgcHl0aG9uQXBwLmludGVyZmFjZTsgYCArXG4gICAgICAgIGB1c2UgJHtBcHBUaGVvcnlQeXRob25JbnRlcmZhY2UuQVNHSX0gb3IgJHtBcHBUaGVvcnlQeXRob25JbnRlcmZhY2UuV1NHSX1gLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIGAke2lmYWNlfToke21vZHVsZX06JHtjYWxsYWJsZX1gO1xufVxuXG4vKipcbiAqIEEgTGFtYmRhIFdlYiBGdW5jdGlvbjogYSBmdW5jdGlvbiB0aGF0IHNlcnZlcyBIVFRQIHRocm91Z2ggaXRzIG93biBlbmRwb2ludC5cbiAqXG4gKiBPbmUgY29tcG9zaXRpb24gY3JlYXRlcyB0aGUgZnVuY3Rpb24sIGl0cyBmaXJzdCByZXZpc2lvbiwgYW5kIHRoZSBlbmRwb2ludCBpdCBhbnN3ZXJzIG9uLCB3aXRoXG4gKiBhbiBlbmRwb2ludCB0aGF0IGRlZmF1bHRzIHRvIGBJYW1BdXRoYCBzbyBhIGZ1bmN0aW9uIGlzIG5ldmVyIHB1YmxpYyBieSBhY2NpZGVudC4gSG93IHRoZVxuICogYXBwbGljYXRpb24gc2VydmVzIEhUVFAgaXMgZGVjaWRlZCBieSBpdHMgcnVudGltZTpcbiAqXG4gKiAtICoqTm9kZS5qcyoqIChgbm9kZWpzMjQueGAsIGBub2RlanMyNi54YCkg4oCUIHRoZSBhcHBsaWNhdGlvbiBzdGFydHMgaXRzIG93biBIVFRQIHNlcnZlciBhbmQgcmVhZHNcbiAqICAgYEFXU19MQU1CREFfSFRUUF9FTkRQT0lOVGAgZm9yIHRoZSBhZGRyZXNzIHRvIGxpc3RlbiBvbi4gYGVudHJ5UG9pbnRgIG5hbWVzIHRoZSBlbnRyeSBmaWxlLlxuICogLSAqKlB5dGhvbioqIChgcHl0aG9uMy4xNWAsIHVwc3RyZWFtIHB1YmxpYyBwcmV2aWV3KSDigJQgTGFtYmRhIG1hbmFnZXMgdGhlIEhUVFAgc2VydmVyIGFuZCBwYXNzZXNcbiAqICAgZWFjaCByZXF1ZXN0IHRvIGFuIEFTR0kgb3IgV1NHSSBhcHBsaWNhdGlvbi4gYHB5dGhvbkFwcGAgbmFtZXMgdGhlIG1vZHVsZSwgdGhlIGNhbGxhYmxlIGFuZCB0aGVcbiAqICAgaW50ZXJmYWNlOyB0aGUgY29uc3RydWN0IHdyaXRlcyB0aGUgZW50cnkgcG9pbnQsIGFuZCBubyBlbnZpcm9ubWVudCB2YXJpYWJsZSBkZWNpZGVzIGl0LlxuICpcbiAqIFRoZXJlIGlzIG5vIGFkYXB0ZXIgYW5kIG5vIHNlY29uZCBlbnRyeSBwb2ludCBlaXRoZXIgd2F5OiBgcnVudGltZS9gIHNlcnZlcyByZXF1ZXN0L3Jlc3BvbnNlXG4gKiBMYW1iZGEgZXZlbnRzLCBhbmQgdGhpcyBjb25zdHJ1Y3QgY29tcG9zZXMgdGhlIGZ1bmN0aW9uIHRoYXQgc2VydmVzIEhUVFAgZGlyZWN0bHkuXG4gKlxuICogQSBzdXBlcnNlZGVkIHJldmlzaW9uIGlzIGtlcHQ6IGEgY29kZSBvciBjb25maWd1cmF0aW9uIGNoYW5nZSByZXBsYWNlcyB0aGUgcmV2aXNpb24gcmVzb3VyY2UsIGFuZFxuICogYSByZXBsYWNlZCByZXZpc2lvbiB0aGUgZW5kcG9pbnQgc3RpbGwgcm91dGVzIHdlaWdodCB0byBjYW5ub3QgYmUgZGVsZXRlZCwgc28gdGhlIGNvbnN0cnVjdFxuICogcmV0YWlucyBpdCBpbnN0ZWFkIG9mIHNjaGVkdWxpbmcgaXRzIGRlbGV0aW9uLiBgUmV0YWluYCBtZWFucyBDbG91ZEZvcm1hdGlvbiBzdG9wcyBtYW5hZ2luZyB0aGVcbiAqIHJldmlzaW9uIOKAlCBpdCBpcyBub3QgZGVsZXRlZCwgYW5kIGl0IHN0YXlzIGF2YWlsYWJsZSBmb3IgYSB3ZWlnaHRlZCBzcGxpdCBvciBhIHJvbGxiYWNrIOKAlCBzbyBhXG4gKiBzdXBlcnNlZGVkIHJldmlzaW9uIGlzIG5vdCBhIHN0YWNrLW1hbmFnZWQgcmVzb3VyY2UgYWZ0ZXJ3YXJkcy4gRGVsZXRpbmcgdGhlIGZ1bmN0aW9uIGlzIHRoaXNcbiAqIGNvbnN0cnVjdCdzIHJlbW92YWwgcGF0aCwgYW5kIHRoZSBzZXJ2aWNlIHJlbW92ZXMgYWxsIG9mIGl0cyByZXZpc2lvbnMgd2l0aCBpdC5cbiAqXG4gKiBSZXRhaW5pbmcgcmV2aXNpb25zIHJldGFpbnMgdGhlIG1hbmFnZWQgY29kZSBidWNrZXQgd2l0aCB0aGVtOiB3aXRoXG4gKiBgV2ViRnVuY3Rpb25Db2RlLmZyb21Bc3NldFRvTWFuYWdlZEJ1Y2tldCgpYCB0aGUgYnVja2V0LCBpdHMgYnVja2V0IHBvbGljeSBhbmQgdGhlIGNvZGUgb2YgZXZlcnlcbiAqIHJldGFpbmVkIHJldmlzaW9uIGNhcnJ5IGBEZWxldGlvblBvbGljeTogUmV0YWluYCwgc28gYGNkayBkZXN0cm95YCBsZWF2ZXMgdGhlbSBpbiBwbGFjZSBhbmRcbiAqIGVtcHR5aW5nIGFuZCBkZWxldGluZyB0aGVtIGlzIHlvdXJzIHRvIGRvLiBgYXdzLWNkay1saWJgIHdhcm5zIGFib3V0IGl0IGF0IHN5bnRoZXNpcy5cbiAqIGByZXZpc2lvbklkYCBkb2N1bWVudHMgdGhlIHNwbGl0IGFuZCByb2xsYmFjayB3b3JrZmxvdy5cbiAqXG4gKiBAZXhhbXBsZVxuICogLy8gQSBOb2RlLmpzIGFwcGxpY2F0aW9uOiBhIHBhZ2UgYW5kIGEgc3RyZWFtZWQgcmVzcG9uc2UsIG9uIGFuIElBTS1hdXRob3JpemVkIGVuZHBvaW50XG4gKiBjb25zdCBhcHAgPSBuZXcgQXBwVGhlb3J5V2ViRnVuY3Rpb24oc3RhY2ssICdXZWInLCB7XG4gKiAgIGNvZGU6IGxhbWJkYS5XZWJGdW5jdGlvbkNvZGUuZnJvbUFzc2V0VG9NYW5hZ2VkQnVja2V0KCdhcHAnKSxcbiAqICAgcnVudGltZTogbGFtYmRhLldlYkZ1bmN0aW9uUnVudGltZS5OT0RFSlNfMjRfWCxcbiAqICAgZW50cnlQb2ludDogJ3NlcnZlci5tanMnLFxuICogfSk7XG4gKiAvLyBhcHAuZG9tYWluTmFtZSBpcyB0aGUgZW5kcG9pbnQgdG8gcmVxdWVzdCwgYW5kIGFwcC5lbmRwb2ludC5ncmFudHMgYXV0aG9yaXplcyBjYWxsZXJzLlxuICpcbiAqIEBleGFtcGxlXG4gKiAvLyBBIFB5dGhvbiBBU0dJIGFwcGxpY2F0aW9uIChgYXBwdGhlb3J5LkFTR0lBcHBgIGluIG1haW4ucHkpLCBvbiBhbiBJQU0tYXV0aG9yaXplZCBlbmRwb2ludFxuICogY29uc3QgcHl0aG9uQXBwID0gbmV3IEFwcFRoZW9yeVdlYkZ1bmN0aW9uKHN0YWNrLCAnUHl0aG9uV2ViJywge1xuICogICBjb2RlOiBsYW1iZGEuV2ViRnVuY3Rpb25Db2RlLmZyb21Bc3NldFRvTWFuYWdlZEJ1Y2tldCgnYXBwJyksXG4gKiAgIHJ1bnRpbWU6IGxhbWJkYS5XZWJGdW5jdGlvblJ1bnRpbWUub2YoJ3B5dGhvbjMuMTUnKSxcbiAqICAgcHl0aG9uQXBwOiB7IG1vZHVsZTogJ21haW4nLCBpbnRlcmZhY2U6IEFwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5BU0dJIH0sXG4gKiB9KTtcbiAqL1xuZXhwb3J0IGNsYXNzIEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqXG4gICAqIFRoZSBXZWIgRnVuY3Rpb24sIGl0cyByZXZpc2lvbiwgYW5kIHRoZSBlbmRwb2ludCBpdCBjcmVhdGVzLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHdlYkZ1bmN0aW9uOiBsYW1iZGEuV2ViRnVuY3Rpb247XG5cbiAgLyoqXG4gICAqIFRoZSBlbmRwb2ludCByZXF1ZXN0cyByZWFjaCwgYW5kIHRoZSBncmFudHMgdGhhdCBhdXRob3JpemUgdGhlbS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBlbmRwb2ludDogbGFtYmRhLldlYkZ1bmN0aW9uRW5kcG9pbnQ7XG5cbiAgLyoqXG4gICAqIFRoZSBkb21haW4gbmFtZSB0byBzZW5kIHJlcXVlc3RzIHRvLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGRvbWFpbk5hbWU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIEFSTiBvZiB0aGUgZnVuY3Rpb24uXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgd2ViRnVuY3Rpb25Bcm46IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIElEIG9mIHRoZSByZXZpc2lvbiB0aGlzIGNvbnN0cnVjdCBjcmVhdGVkLlxuICAgKlxuICAgKiBUaGlzIGlzIHRoZSByZXZpc2lvbiB0aGUgZW5kcG9pbnQgc2VuZHMgYWxsIG9mIGl0cyB0cmFmZmljIHRvLiBUaGUgdmFsdWUgaXMgcmVzb2x2ZWQgYnlcbiAgICogQ2xvdWRGb3JtYXRpb24gYXQgZGVwbG95IHRpbWUsIHNvIGEgd2VpZ2h0ZWQgc3BsaXQgb3IgYSBsYXRlciByb2xsYmFjayBhZGRyZXNzZXMgYSByZXZpc2lvbiBieVxuICAgKiB0aGUgSUQgYW4gZWFybGllciBkZXBsb3kgcHJvZHVjZWQuIFB1Ymxpc2ggdGhpcyBvbmUgYXMgYW4gb3V0cHV0IGFuZCByZWFkIGl0IGJhY2sgYWZ0ZXIgdGhlXG4gICAqIGRlcGxveSwgbmFtaW5nIHRoZSBvdXRwdXQgYWZ0ZXIgdGhlIGZ1bmN0aW9uIGJlY2F1c2UgYSBzdGFjayB3aXRoIG1vcmUgdGhhbiBvbmUgV2ViIEZ1bmN0aW9uXG4gICAqIGhhcyBtb3JlIHRoYW4gb25lIHJldmlzaW9uIElEOlxuICAgKlxuICAgKiBgYGB0c1xuICAgKiBuZXcgQ2ZuT3V0cHV0KHRoaXMsICdQcml2YXRlUmV2aXNpb25JZCcsIHsgdmFsdWU6IHByaXZhdGVGdW5jdGlvbi5yZXZpc2lvbklkIH0pO1xuICAgKiBuZXcgQ2ZuT3V0cHV0KHRoaXMsICdQdWJsaWNSZXZpc2lvbklkJywgeyB2YWx1ZTogcHVibGljRnVuY3Rpb24ucmV2aXNpb25JZCB9KTtcbiAgICogYGBgXG4gICAqXG4gICAqIGBleGFtcGxlcy9jZGsvd2ViLWZ1bmN0aW9uYCBkb2VzIGV4YWN0bHkgdGhhdCAoYFByaXZhdGVSZXZpc2lvbklkYCwgYFB1YmxpY1JldmlzaW9uSWRgKSwgYW5kIHRoZVxuICAgKiBkZXBsb3llZCB2YWx1ZSBpcyB3aGF0IGBlbmRwb2ludC5yZXNvdXJjZS5yZXZpc2lvbldlaWdodHNgIHRha2VzIGFzIHRoZSBwcmlvciByZXZpc2lvbidzIElELiBUb1xuICAgKiBzaGlmdCB0cmFmZmljLCBzZXQgdGhhdCBMMSBwcm9wZXJ0eTogdGhlIGBXZWJGdW5jdGlvblRyYWZmaWNgIGhlbHBlciBvbmx5IGV4cHJlc3Nlc1xuICAgKiBgc2luZ2xlKHJldmlzaW9uSWQpYCwgc28gYSB3ZWlnaHRlZCBzcGxpdCBpcyB0aGUgZG9jdW1lbnRlZCBMMSBlc2NhcGUgaGF0Y2guXG4gICAqXG4gICAqIFJlY29yZCB0aGUgSUQgYmVmb3JlIHRoZSBuZXh0IGRlcGxveSwgbm90IGFmdGVyIGl0OiB0aGUgZGVwbG95IHRoYXQgc3VwZXJzZWRlcyBhIHJldmlzaW9uIHdyaXRlc1xuICAgKiB0aGUgbmV3IHJldmlzaW9uJ3MgSUQgaW50byB0aGUgb3V0cHV0LCBzbyB0aGUgSUQgaXQgcmVwbGFjZWQgaXMgYWZ0ZXJ3YXJkcyBpbiBubyBvdXRwdXQgYXQgYWxsLlxuICAgKlxuICAgKiBBIHJldmlzaW9uIHRoaXMgY29uc3RydWN0IHN1cGVyc2VkZXMgaXMga2VwdCByYXRoZXIgdGhhbiBkZWxldGVkLCBiZWNhdXNlIHRoZSBlbmRwb2ludCBtYXlcbiAgICogc3RpbGwgcm91dGUgd2VpZ2h0IHRvIGl0OiB0aGUgcmV2aXNpb24gcmVzb3VyY2UgaXMgcmV0YWluZWQgd2hlbiBhIGNvZGUgb3IgY29uZmlndXJhdGlvbiBjaGFuZ2VcbiAgICogcmVwbGFjZXMgaXQsIHNvIGEgc3BsaXQgb3Igcm9sbGJhY2sgdGFyZ2V0IHN0YXlzIGFsaXZlIHRocm91Z2ggdGhlIGRlcGxveSB0aGF0IHN1cGVyc2VkZWQgaXQuXG4gICAqIFJldGFpbmVkIG1lYW5zIENsb3VkRm9ybWF0aW9uIG5vIGxvbmdlciBtYW5hZ2VzIGl0IOKAlCB0aGUgcmV2aXNpb24gaXMgbm90IGRlbGV0ZWQsIGJ1dCBpdCBpcyBub3RcbiAgICogYSBzdGFjay1tYW5hZ2VkIHJlc291cmNlIGVpdGhlci4gRGVsZXRpbmcgdGhlIGZ1bmN0aW9uIGlzIHRoaXMgY29uc3RydWN0J3MgcmVtb3ZhbCBwYXRoLCBhbmQgdGhlXG4gICAqIHNlcnZpY2UgcmVtb3ZlcyBhbGwgb2YgaXRzIHJldmlzaW9ucyB3aXRoIGl0LlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHJldmlzaW9uSWQ6IHN0cmluZztcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5V2ViRnVuY3Rpb25Qcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBjb25zdCBydW50aW1lTmFtZSA9IHByb3BzLnJ1bnRpbWUubmFtZTtcbiAgICBpZiAoIU9iamVjdC5oYXNPd24oU1VQUE9SVEVEX1JVTlRJTUVTLCBydW50aW1lTmFtZSkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGRvZXMgbm90IHN1cHBvcnQgcnVudGltZSBcIiR7cnVudGltZU5hbWV9XCI7IGAgK1xuICAgICAgICAgIGBzdXBwb3J0ZWQgcnVudGltZXMgYXJlICR7T2JqZWN0LmtleXMoU1VQUE9SVEVEX1JVTlRJTUVTKS5qb2luKFwiLCBcIil9YCxcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChydW50aW1lTmFtZS5zdGFydHNXaXRoKFwicHl0aG9uXCIpICYmIHByb3BzLmVudHJ5UG9pbnQgIT09IHVuZGVmaW5lZCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5V2ViRnVuY3Rpb24gZG9lcyBub3QgYWNjZXB0IGVudHJ5UG9pbnQgd2l0aCBcIiR7cnVudGltZU5hbWV9XCI6IGEgUHl0aG9uIFdlYiBGdW5jdGlvbiBgICtcbiAgICAgICAgICBcInNlcnZlcyBhbiBBU0dJIG9yIFdTR0kgYXBwbGljYXRpb24gbmFtZWQgYnkgcHl0aG9uQXBwLCBub3QgYW4gZW50cnkgZmlsZVwiLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKHJ1bnRpbWVOYW1lLnN0YXJ0c1dpdGgoXCJweXRob25cIikgJiYgcHJvcHMucHl0aG9uQXBwID09PSB1bmRlZmluZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVdlYkZ1bmN0aW9uIHJlcXVpcmVzIHB5dGhvbkFwcCB3aXRoIFwiJHtydW50aW1lTmFtZX1cIjogYSBQeXRob24gV2ViIEZ1bmN0aW9uIHNlcnZlcyBhbiBgICtcbiAgICAgICAgICBcIkFTR0kgb3IgV1NHSSBhcHBsaWNhdGlvbiwgYW5kIHB5dGhvbkFwcCBuYW1lcyBpdHMgbW9kdWxlLCBjYWxsYWJsZSBhbmQgaW50ZXJmYWNlXCIsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAoIXJ1bnRpbWVOYW1lLnN0YXJ0c1dpdGgoXCJweXRob25cIikgJiYgcHJvcHMucHl0aG9uQXBwICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGRvZXMgbm90IGFjY2VwdCBweXRob25BcHAgd2l0aCBcIiR7cnVudGltZU5hbWV9XCI6IG9ubHkgYSBQeXRob24gV2ViIGAgK1xuICAgICAgICAgIFwiRnVuY3Rpb24gc2VydmVzIGFuIEFTR0kgb3IgV1NHSSBhcHBsaWNhdGlvbjsgYSBOb2RlLmpzIG9uZSBzdGFydHMgaXRzIG93biBIVFRQIHNlcnZlciBhbmQgXCIgK1xuICAgICAgICAgIFwibmFtZXMgaXQgd2l0aCBlbnRyeVBvaW50XCIsXG4gICAgICApO1xuICAgIH1cblxuICAgIGNvbnN0IGVudmlyb25tZW50ID0gcHJvcHMuZW52aXJvbm1lbnQgPz8ge307XG4gICAgZm9yIChjb25zdCBbbmFtZSwgcmVhc29uXSBvZiBPYmplY3QuZW50cmllcyhSRVNFUlZFRF9FTlZJUk9OTUVOVCkpIHtcbiAgICAgIGlmIChPYmplY3QuaGFzT3duKGVudmlyb25tZW50LCBuYW1lKSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGRvZXMgbm90IGFjY2VwdCAke25hbWV9IGluIHByb3BzLmVudmlyb25tZW50OyAke3JlYXNvbn1gLFxuICAgICAgICApO1xuICAgICAgfVxuICAgIH1cblxuICAgIGNvbnN0IGVuZHBvaW50UHJvcHMgPSBwcm9wcy5lbmRwb2ludCA/PyB7fTtcblxuICAgIGNvbnN0IGNvbXBvc2VkRW52aXJvbm1lbnQgPSB7IC4uLmVudmlyb25tZW50IH07XG4gICAgaWYgKHByb3BzLnB5dGhvbkFwcCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICBjb21wb3NlZEVudmlyb25tZW50LkFXU19MQU1CREFfUFlUSE9OX0VOVFJZUE9JTlQgPSBweXRob25FbnRyeVBvaW50KHByb3BzLnB5dGhvbkFwcCk7XG4gICAgfVxuXG4gICAgdGhpcy53ZWJGdW5jdGlvbiA9IG5ldyBsYW1iZGEuV2ViRnVuY3Rpb24odGhpcywgXCJGdW5jdGlvblwiLCB7XG4gICAgICBjb2RlOiBwcm9wcy5jb2RlLFxuICAgICAgcnVudGltZTogcHJvcHMucnVudGltZSxcbiAgICAgIGVudHJ5UG9pbnQ6IHByb3BzLmVudHJ5UG9pbnQsXG4gICAgICBlbnZpcm9ubWVudDogT2JqZWN0LmtleXMoY29tcG9zZWRFbnZpcm9ubWVudCkubGVuZ3RoID09PSAwID8gdW5kZWZpbmVkIDogY29tcG9zZWRFbnZpcm9ubWVudCxcbiAgICAgIHRpbWVvdXQ6IHByb3BzLnRpbWVvdXQsXG4gICAgICBtYXhDb25jdXJyZW5jeVBlckVudmlyb25tZW50OiBwcm9wcy5tYXhDb25jdXJyZW5jeVBlckVudmlyb25tZW50LFxuICAgICAgcmV2aXNpb25EZXNjcmlwdGlvbjogcHJvcHMuZGVzY3JpcHRpb24sXG4gICAgICBkZWZhdWx0RW5kcG9pbnRBdXRoOiBwcm9wcy5hdXRoVHlwZSA/PyBsYW1iZGEuV2ViRnVuY3Rpb25BdXRoVHlwZS5JQU1fQVVUSCxcbiAgICAgIGRlZmF1bHRFbmRwb2ludDoge1xuICAgICAgICBlbmRwb2ludE5hbWU6IGVuZHBvaW50UHJvcHMuZW5kcG9pbnROYW1lLFxuICAgICAgICBlbmRwb2ludERlc2NyaXB0aW9uOiBlbmRwb2ludFByb3BzLmRlc2NyaXB0aW9uLFxuICAgICAgICBtYXhFbnZpcm9ubWVudHM6IGVuZHBvaW50UHJvcHMubWF4RW52aXJvbm1lbnRzLFxuICAgICAgICByYXRlTGltaXQ6IGVuZHBvaW50UHJvcHMucmF0ZUxpbWl0LFxuICAgICAgfSxcbiAgICAgIHJvbGU6IHByb3BzLnJvbGUsXG4gICAgICBsb2dHcm91cDogcHJvcHMubG9nR3JvdXAsXG4gICAgICBhcHBsaWNhdGlvbkxvZ0xldmVsOiBwcm9wcy5hcHBsaWNhdGlvbkxvZ0xldmVsLFxuICAgICAgc3lzdGVtTG9nTGV2ZWw6IHByb3BzLnN5c3RlbUxvZ0xldmVsLFxuICAgIH0pO1xuXG4gICAgLy8gQSBjb2RlIG9yIGNvbmZpZ3VyYXRpb24gY2hhbmdlIHJlcGxhY2VzIHRoZSByZXZpc2lvbiByZXNvdXJjZSwgYW5kIENsb3VkRm9ybWF0aW9uJ3MgY2xlYW51cFxuICAgIC8vIHdvdWxkIHRoZW4gZGVsZXRlIHRoZSByZXZpc2lvbiBpdCByZXBsYWNlZC4gRGVsZXRpbmcgYSByZXZpc2lvbiB0aGUgZW5kcG9pbnQgc3RpbGwgcm91dGVzXG4gICAgLy8gd2VpZ2h0IHRvIGZhaWxzLCBzbyB0aGUgdXBkYXRlIHN0YWxscyBpbiByZXRyaWVzIGFuZCB0aGVuIGxlYXZlcyB0aGF0IHJldmlzaW9uIHNlcnZpbmdcbiAgICAvLyB0cmFmZmljIG91dHNpZGUgdGhlIHN0YWNrLiBSZXRhaW4gaXQgaW5zdGVhZDogdGhlIHN1cGVyc2VkZWQgcmV2aXNpb24gc3RheXMgYWxpdmUgZm9yIGFzIGxvbmdcbiAgICAvLyBhcyBhbnkgd2VpZ2h0IGNhbiBhZGRyZXNzIGl0LCB0aGUgZGVwbG95IGNsZWFucyB1cCBpbiBvbmUgcGFzcywgYW5kIHRoZSBzdGFjaydzIGRlbGV0aW9uIG9mXG4gICAgLy8gdGhlIGZ1bmN0aW9uIHJlbWFpbnMgdGhlIHJlbW92YWwgcGF0aCwgYmVjYXVzZSB0aGUgc2VydmljZSByZW1vdmVzIGEgZnVuY3Rpb24ncyByZXZpc2lvbnNcbiAgICAvLyB3aXRoIHRoZSBmdW5jdGlvbiBpdHNlbGYuXG4gICAgLy9cbiAgICAvLyBUaGlzIGlzIGRlbGliZXJhdGVseSBub3QgYSBwcm9wZXJ0eS4gQSBgcmVtb3ZhbFBvbGljeWAgdGhhdCBjb3VsZCBiZSBzZXQgdG8gYERFU1RST1lgIHdvdWxkXG4gICAgLy8gcmVpbnRyb2R1Y2UgdGhlIGZhaWx1cmUgaXQgZXhpc3RzIHRvIHByZXZlbnQsIGFuZCB0aGUgY29uc3RydWN0IGNhbm5vdCBzZWUgd2hpY2ggcmV2aXNpb25zIGFuXG4gICAgLy8gZW5kcG9pbnQncyB3ZWlnaHRzIGFkZHJlc3MsIGJlY2F1c2UgdGhvc2UgYXJlIGFzc2lnbmVkIG9uIHRoZSBMMSBhZnRlciBjb21wb3NpdGlvbi4gVGhlcmUgaXNcbiAgICAvLyBubyBzZWNvbmQgcm91dGUgdG8gZGVsZXRpbmcgYSBzaW5nbGUgcmV2aXNpb24uXG4gICAgLy9cbiAgICAvLyBJdCBpcyBhbHNvIG5vdCBmcmVlOiBhIHJldGFpbmVkIHJldmlzaW9uIHBpbnMgdGhlIG1hbmFnZWQgY29kZSBidWNrZXQsIGl0cyBwb2xpY3kgYW5kIHRoZVxuICAgIC8vIGNvZGUgb2YgZXZlcnkgcmV0YWluZWQgcmV2aXNpb24sIHNvIGBjZGsgZGVzdHJveWAgbGVhdmVzIHRoZW0gYmVoaW5kIGZvciB0aGUgZGV2ZWxvcGVyIHRvXG4gICAgLy8gZW1wdHkgYW5kIGRlbGV0ZS4gYXdzLWNkay1saWIgd2FybnMgYWJvdXQgdGhhdCBhdCBzeW50aGVzaXNcbiAgICAvLyAoYEBhd3MtY2RrL2F3cy1sYW1iZGE6d2ViRnVuY3Rpb25NYW5hZ2VkQnVja2V0UmV0YWluZWRgKTsgdGhlIHdhcm5pbmcgaXMgbGVmdCB1bmFja25vd2xlZGdlZFxuICAgIC8vIG9uIHB1cnBvc2UsIGJlY2F1c2Ugc2lsZW5jaW5nIGl0IHdvdWxkIG5vdCByZW1vdmUgdGhlIGJ1Y2tldC5cbiAgICB0aGlzLndlYkZ1bmN0aW9uLnJlc291cmNlUmV2aXNpb24uYXBwbHlSZW1vdmFsUG9saWN5KFJlbW92YWxQb2xpY3kuUkVUQUlOKTtcblxuICAgIHRoaXMuZW5kcG9pbnQgPSB0aGlzLndlYkZ1bmN0aW9uLmVuZHBvaW50O1xuICAgIHRoaXMuZG9tYWluTmFtZSA9IHRoaXMuZW5kcG9pbnQuZG9tYWluTmFtZTtcbiAgICB0aGlzLndlYkZ1bmN0aW9uQXJuID0gdGhpcy53ZWJGdW5jdGlvbi53ZWJGdW5jdGlvbkFybjtcbiAgICB0aGlzLnJldmlzaW9uSWQgPSB0aGlzLndlYkZ1bmN0aW9uLnJldmlzaW9uSWQ7XG4gIH1cbn1cbiJdfQ==