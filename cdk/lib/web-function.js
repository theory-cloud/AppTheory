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
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryWebFunction", version: "7.10.0-rc.1" };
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoid2ViLWZ1bmN0aW9uLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsid2ViLWZ1bmN0aW9uLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBc0Q7QUFFdEQsK0RBQWlEO0FBRWpELDJDQUF1QztBQUV2Qzs7Ozs7Ozs7Ozs7R0FXRztBQUNILE1BQU0sa0JBQWtCLEdBQStCO0lBQ3JELFlBQVksRUFBRSxZQUFZO0lBQzFCLFlBQVksRUFBRSxZQUFZO0lBQzFCLFlBQVksRUFBRSx1Q0FBdUM7Q0FDdEQsQ0FBQztBQUVGOzs7Ozs7R0FNRztBQUNILE1BQU0sb0JBQW9CLEdBQStCO0lBQ3ZELHdCQUF3QixFQUN0Qix5REFBeUQ7SUFDM0QsNEJBQTRCLEVBQUUsd0JBQXdCO0lBQ3RELDRCQUE0QixFQUFFLHVCQUF1QjtDQUN0RCxDQUFDO0FBRUY7Ozs7OztHQU1HO0FBQ0gsSUFBWSx3QkFVWDtBQVZELFdBQVksd0JBQXdCO0lBQ2xDOztPQUVHO0lBQ0gseUNBQWEsQ0FBQTtJQUViOztPQUVHO0lBQ0gseUNBQWEsQ0FBQTtBQUNmLENBQUMsRUFWVyx3QkFBd0Isd0NBQXhCLHdCQUF3QixRQVVuQztBQXlNRDs7Ozs7O0dBTUc7QUFDSCxTQUFTLGdCQUFnQixDQUFDLEdBQTRCO0lBQ3BELE1BQU0sTUFBTSxHQUFHLE1BQU0sQ0FBQyxHQUFHLENBQUMsTUFBTSxJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQy9DLE1BQU0sUUFBUSxHQUFHLE1BQU0sQ0FBQyxHQUFHLENBQUMsUUFBUSxJQUFJLEtBQUssQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQ3RELElBQUksQ0FBQyxNQUFNLEVBQUUsQ0FBQztRQUNaLE1BQU0sSUFBSSxLQUFLLENBQUMsMEZBQTBGLENBQUMsQ0FBQztJQUM5RyxDQUFDO0lBQ0QsSUFBSSxNQUFNLENBQUMsUUFBUSxDQUFDLEdBQUcsQ0FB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YUFBYSxDQUFDLGVBQWU7Z0JBQzlDLFNBQVMsRUFBRSxhQUFhLENBQUMsU0FBUzthQUNuQztZQUNELElBQUksRUFBRSxLQUFLLENBQUMsSUFBSTtZQUNoQixRQUFRLEVBQUUsS0FBSyxDQUFDLFFBQVE7WUFDeEIsbUJBQW1CLEVBQUUsS0FBSyxDQUFDLG1CQUFtQjtZQUM5QyxjQUFjLEVBQUUsS0FBSyxDQUFDLGNBQWM7U0FDckMsQ0FBQyxDQUFDO1FBRUgsOEZBQThGO1FBQzlGLDRGQUE0RjtRQUM1Rix5RkFBeUY7UUFDekYsZ0dBQWdHO1FBQ2hHLDhGQUE4RjtRQUM5Riw0RkFBNEY7UUFDNUYsNEJBQTRCO1FBQzVCLEVBQUU7UUFDRiw4RkFBOEY7UUFDOUYsZ0dBQWdHO1FBQ2hHLCtGQUErRjtRQUMvRixpREFBaUQ7UUFDakQsRUFBRTtRQUNGLDRGQUE0RjtRQUM1Riw0RkFBNEY7UUFDNUYsOERBQThEO1FBQzlELCtGQUErRjtRQUMvRixnRUFBZ0U7UUFDaEUsSUFBSSxDQUFDLFdBQVcsQ0FBQyxnQkFBZ0IsQ0FBQyxrQkFBa0IsQ0FBQywyQkFBYSxDQUFDLE1BQU0sQ0FBQyxDQUFDO1FBRTNFLElBQUksQ0FBQyxRQUFRLEdBQUcsSUFBSSxDQUFDLFdBQVcsQ0FBQyxRQUFRLENBQUM7UUFDMUMsSUFBSSxDQUFDLFVBQVUsR0FBRyxJQUFJLENBQUMsUUFBUSxDQUFDLFVBQVUsQ0FBQztRQUMzQyxJQUFJLENBQUMsY0FBYyxHQUFHLElBQUksQ0FBQyxXQUFXLENBQUMsY0FBYyxDQUFDO1FBQ3RELElBQUksQ0FBQyxVQUFVLEdBQUcsSUFBSSxDQUFDLFdBQVcsQ0FBQyxVQUFVLENBQUM7SUFDaEQsQ0FBQzs7QUEvSUgsb0RBZ0pDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgRHVyYXRpb24sIFJlbW92YWxQb2xpY3kgfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0ICogYXMgbGFtYmRhIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbGFtYmRhXCI7XG5pbXBvcnQgKiBhcyBsb2dzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbG9nc1wiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuLyoqXG4gKiBSdW50aW1lcyBhbiBBcHBUaGVvcnkgV2ViIEZ1bmN0aW9uIGRlcGxveXMgb24uXG4gKlxuICogVGhlc2UgYXJlIHRoZSBMYW1iZGEgV2ViIEZ1bmN0aW9uIG1hbmFnZWQgcnVudGltZXM6IGBub2RlanMyNC54YCBhbmQgYG5vZGVqczI2LnhgLCB3aGVyZSB0aGVcbiAqIGFwcGxpY2F0aW9uIHN0YXJ0cyBhbiBIVFRQIHNlcnZlciBhbmQgcmVhZHMgYEFXU19MQU1CREFfSFRUUF9FTkRQT0lOVGAgZm9yIHRoZSBhZGRyZXNzIHRvIGxpc3RlblxuICogb24sIGFuZCBgcHl0aG9uMy4xNWAsIHdoZXJlIExhbWJkYSBtYW5hZ2VzIHRoZSBIVFRQIHNlcnZlciBhbmQgcGFzc2VzIGVhY2ggcmVxdWVzdCB0byBhbiBBU0dJIG9yXG4gKiBXU0dJIGFwcGxpY2F0aW9uIChzZWUge0BsaW5rIEFwcFRoZW9yeVB5dGhvbkFwcFByb3BzfSkuIGBweXRob24zLjE1YCBpcyBhbiB1cHN0cmVhbSBwdWJsaWNcbiAqIHByZXZpZXc6IGl0IGNhcnJpZXMgbm8gU0xBLCBubyBUZWNobmljYWwgU3VwcG9ydCwgYW5kIGlzIG5vdCBmb3IgcHJvZHVjdGlvbi5cbiAqXG4gKiBUaGUgc2V0IGlzIGNsb3NlZCBvbiBwdXJwb3NlOiBhIHJ1bnRpbWUgb3V0c2lkZSBpdCBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpcyByYXRoZXIgdGhhbiBkZXBsb3llZFxuICogaW50byBhIGZ1bmN0aW9uIHRoYXQgY2Fubm90IHN0YXJ0LlxuICovXG5jb25zdCBTVVBQT1JURURfUlVOVElNRVM6IHsgW25hbWU6IHN0cmluZ106IHN0cmluZyB9ID0ge1xuICBcIm5vZGVqczI0LnhcIjogXCJOb2RlLmpzIDI0XCIsXG4gIFwibm9kZWpzMjYueFwiOiBcIk5vZGUuanMgMjZcIixcbiAgXCJweXRob24zLjE1XCI6IFwiUHl0aG9uIDMuMTUgKHVwc3RyZWFtIHB1YmxpYyBwcmV2aWV3KVwiLFxufTtcblxuLyoqXG4gKiBUaGUgcmVzZXJ2ZWQgZW52aXJvbm1lbnQgdmFyaWFibGVzIHRoZSBMYW1iZGEgc2VydmljZSBvciB0aGlzIGNvbnN0cnVjdCBvd25zLlxuICpcbiAqIFRoZSBzZXJ2aWNlIHB1Ymxpc2hlcyB0aGUgbGlzdGVuIGFkZHJlc3MsIGFuZCB0aGUgZW50cnkgcG9pbnQgaXMgZGVwbG95bWVudCBjb25maWd1cmF0aW9uIHRoaXNcbiAqIGNvbnN0cnVjdCB3cml0ZXMuIEFjY2VwdGluZyBlaXRoZXIgdGhyb3VnaCBgZW52aXJvbm1lbnRgIHdvdWxkIGxldCBhIHNlY29uZCwgc2lsZW50IHNvdXJjZSBvZlxuICogdHJ1dGggZGVjaWRlIGhvdyB0aGUgZnVuY3Rpb24gc3RhcnRzLCBzbyBib3RoIGFyZSByZWZ1c2VkIHdpdGggdGhlIGFsdGVybmF0aXZlIHRvIHVzZSBpbnN0ZWFkLlxuICovXG5jb25zdCBSRVNFUlZFRF9FTlZJUk9OTUVOVDogeyBbbmFtZTogc3RyaW5nXTogc3RyaW5nIH0gPSB7XG4gIEFXU19MQU1CREFfSFRUUF9FTkRQT0lOVDpcbiAgICBcInRoZSBMYW1iZGEgc2VydmljZSBzZXRzIGl0IGFuZCB0aGUgYXBwbGljYXRpb24gcmVhZHMgaXRcIixcbiAgQVdTX0xBTUJEQV9OT0RFSlNfRU5UUllQT0lOVDogXCJzZXQgZW50cnlQb2ludCBpbnN0ZWFkXCIsXG4gIEFXU19MQU1CREFfUFlUSE9OX0VOVFJZUE9JTlQ6IFwic2V0IHB5dGhvbkFwcCBpbnN0ZWFkXCIsXG59O1xuXG4vKipcbiAqIFRoZSBQeXRob24gYXBwbGljYXRpb24gYSBQeXRob24gV2ViIEZ1bmN0aW9uIHNlcnZlcy5cbiAqXG4gKiBBIFB5dGhvbiBXZWIgRnVuY3Rpb24gaXMgbm90IGEgcmVxdWVzdC9yZXNwb25zZSBoYW5kbGVyOiBMYW1iZGEgbWFuYWdlcyB0aGUgSFRUUCBzZXJ2ZXIgYW5kXG4gKiBwYXNzZXMgZWFjaCByZXF1ZXN0IHRvIHRoaXMgYXBwbGljYXRpb24gdGhyb3VnaCB0aGUgaW50ZXJmYWNlIG5hbWVkIGhlcmUuIFRoZSBpbnRlcmZhY2UgaXMgcGFydFxuICogb2YgdGhlIHN0YWNrLCBzbyBpdCBpcyBkZXBsb3ltZW50IGNvbmZpZ3VyYXRpb24gcmF0aGVyIHRoYW4gYSBydW50aW1lIGtub2IuXG4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeVB5dGhvbkludGVyZmFjZSB7XG4gIC8qKlxuICAgKiBBbiBBU0dJIDMuMCBhcHBsaWNhdGlvbi4gQ29uY3VycmVudCByZXF1ZXN0cyBydW4gb24gdGhlIGFwcGxpY2F0aW9uJ3Mgc2luZ2xlIGV2ZW50IGxvb3AuXG4gICAqL1xuICBBU0dJID0gXCJhc2dpXCIsXG5cbiAgLyoqXG4gICAqIEEgV1NHSSBhcHBsaWNhdGlvbi4gQ29uY3VycmVudCByZXF1ZXN0cyBydW4gaW4gdGhlIHNlcnZlcidzIHBvb2wgb2Ygd29ya2VyIHRocmVhZHMuXG4gICAqL1xuICBXU0dJID0gXCJ3c2dpXCIsXG59XG5cbi8qKlxuICogVGhlIFB5dGhvbiBhcHBsaWNhdGlvbiBhIFB5dGhvbiBXZWIgRnVuY3Rpb24gc2VydmVzLCBhcyB0aGUgcnVudGltZSBsb2FkcyBpdC5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlQeXRob25BcHBQcm9wcyB7XG4gIC8qKlxuICAgKiBUaGUgbW9kdWxlIHRoYXQgaG9sZHMgdGhlIGNhbGxhYmxlLCByZWxhdGl2ZSB0byB0aGUgcm9vdCBvZiB0aGUgZGVwbG95bWVudCBwYWNrYWdlIGFuZCB3aXRob3V0XG4gICAqIHRoZSBgLnB5YCBleHRlbnNpb24sIGZvciBleGFtcGxlIGBtYWluYC5cbiAgICpcbiAgICogTXVzdCBub3QgY29udGFpbiBhIGNvbG9uOiB0aGUgcnVudGltZSdzIGVudHJ5LXBvaW50IHN5bnRheCBpcyBgbW9kdWxlOmNhbGxhYmxlYC5cbiAgICovXG4gIHJlYWRvbmx5IG1vZHVsZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgbmFtZSBvZiB0aGUgY2FsbGFibGUgdGhlIG1vZHVsZSBleHBvc2VzLlxuICAgKlxuICAgKiBAZGVmYXVsdCBcImFwcFwiXG4gICAqL1xuICByZWFkb25seSBjYWxsYWJsZT86IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIGludGVyZmFjZSB0aGUgY2FsbGFibGUgaW1wbGVtZW50cy5cbiAgICpcbiAgICogYEFTR0lgIGRlY2xhcmVzIGFuIGFzeW5jIGNhbGxhYmxlOyBgV1NHSWAgZGVjbGFyZXMgYSBzeW5jaHJvbm91cyBvbmUuIFRoZSBpbnRlcmZhY2UgaXMgd3JpdHRlblxuICAgKiB3aXRoIHRoZSBlbnRyeSBwb2ludCAoYXMgYGFzZ2k6bW9kdWxlOmNhbGxhYmxlYCksIHNvIHRoZSBydW50aW1lIG5ldmVyIGhhcyB0byBndWVzcy5cbiAgICovXG4gIHJlYWRvbmx5IGludGVyZmFjZTogQXBwVGhlb3J5UHl0aG9uSW50ZXJmYWNlO1xufVxuXG4vKipcbiAqIFRoZSBlbmRwb2ludCBhIFdlYiBGdW5jdGlvbiBzZXJ2ZXMgcmVxdWVzdHMgb24uXG4gKlxuICogRXZlcnkgZmllbGQgaGVyZSBpcyBkZXBsb3ltZW50IGNvbmZpZ3VyYXRpb24sIG5vdCBhIHJ1bnRpbWUga25vYjogdGhlIGVuZHBvaW50IGlzIHBhcnQgb2YgdGhlXG4gKiBzdGFjaywgc28gaXRzIHNoYXBlIGlzIGRlY2lkZWQgYXQgc3ludGhlc2lzIHRpbWUgYW5kIG5ldmVyIGJ5IGFuIGVudmlyb25tZW50IHZhcmlhYmxlLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVdlYkZ1bmN0aW9uRW5kcG9pbnRQcm9wcyB7XG4gIC8qKlxuICAgKiBUaGUgbmFtZSBvZiB0aGUgZW5kcG9pbnQuXG4gICAqXG4gICAqIE11c3QgYmUgMiB0byA2NCBjaGFyYWN0ZXJzIG9mIGxldHRlcnMsIG51bWJlcnMsIGh5cGhlbnMgb3IgdW5kZXJzY29yZXMsIHN0YXJ0aW5nIGFuZCBlbmRpbmdcbiAgICogd2l0aCBhIGxldHRlciBvciBudW1iZXIuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHRoZSBlbmRwb2ludCBpcyBuYW1lZCBgcHJvZGAgaW4gdGhlIGhvbWUgUmVnaW9uXG4gICAqL1xuICByZWFkb25seSBlbmRwb2ludE5hbWU/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIEEgZGVzY3JpcHRpb24gb2YgdGhlIGVuZHBvaW50LlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBubyBkZXNjcmlwdGlvblxuICAgKi9cbiAgcmVhZG9ubHkgZGVzY3JpcHRpb24/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBtYXhpbXVtIG51bWJlciBvZiBjb25jdXJyZW50IGV4ZWN1dGlvbiBlbnZpcm9ubWVudHMgdGhlIGVuZHBvaW50IG1heSB1c2UuXG4gICAqXG4gICAqIEEgY2FwIG9uIHRvcCBvZiB0aGUgYWNjb3VudCdzIHZDUFUgcXVvdGEsIG5vdCBhIHJlc2VydmF0aW9uLiBNdXN0IGJlIDIgb3IgZ3JlYXRlci5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gc2NhbGluZyBpcyBsaW1pdGVkIG9ubHkgYnkgdGhlIGFjY291bnQncyB2Q1BVIHF1b3RhXG4gICAqL1xuICByZWFkb25seSBtYXhFbnZpcm9ubWVudHM/OiBudW1iZXI7XG5cbiAgLyoqXG4gICAqIFRoZSBtYXhpbXVtIHJlcXVlc3QgcmF0ZSBwZXIgc2Vjb25kIHRoZSBlbmRwb2ludCBhY2NlcHRzLlxuICAgKlxuICAgKiBUaGUgc2VydmljZSBhY2NlcHRzIDAsIDEwMCB0aHJvdWdoIDEwMDAgaW4gaW5jcmVtZW50cyBvZiAxMDAsIGFuZCAyMDAwIHRocm91Z2ggMTAwMDAgaW5cbiAgICogaW5jcmVtZW50cyBvZiAxMDAwLiBXaGljaCBvZiB0aG9zZSBhIFJlZ2lvbiBhY2NlcHRzIHZhcmllcywgYW5kIGFuIHVuc3VwcG9ydGVkIHZhbHVlIGlzXG4gICAqIHJlamVjdGVkIGF0IGRlcGxveSB0aW1lIHdpdGggdGhlIHZhbHVlcyB0aGF0IFJlZ2lvbiBkb2VzIGFjY2VwdC5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gdGhlIHJlcXVlc3QgcmF0ZSBpcyBsaW1pdGVkIG9ubHkgYnkgdGhlIGFjY291bnQncyByYXRlIGxpbWl0IHF1b3RhXG4gICAqL1xuICByZWFkb25seSByYXRlTGltaXQ/OiBudW1iZXI7XG59XG5cbi8qKlxuICogUHJvcGVydGllcyBmb3IgYW4gQXBwVGhlb3J5IFdlYiBGdW5jdGlvbi5cbiAqXG4gKiBBIFdlYiBGdW5jdGlvbiBpcyBhIExhbWJkYSBmdW5jdGlvbiB0aGF0IHNlcnZlcyBIVFRQIGRpcmVjdGx5OiB0aGUgYXBwbGljYXRpb24gc3RhcnRzIGl0cyBvd25cbiAqIEhUVFAgc2VydmVyIGFuZCBvbmUgZXhlY3V0aW9uIGVudmlyb25tZW50IGFuc3dlcnMgbWFueSBjb25jdXJyZW50IHJlcXVlc3RzLiBUaGF0IGlzIGEgZGlmZmVyZW50XG4gKiBleGVjdXRpb24gbW9kZWwgZnJvbSB0aGUgcmVxdWVzdC9yZXNwb25zZSBydW50aW1lIGluIGBydW50aW1lL2AsIGFuZCB0aGlzIGNvbnN0cnVjdCBjb21wb3NlcyB0aGVcbiAqIGRlcGxveW1lbnQgZm9yIGl0LlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVdlYkZ1bmN0aW9uUHJvcHMge1xuICAvKipcbiAgICogVGhlIGRlcGxveW1lbnQgcGFja2FnZTogYSBkaXJlY3RvcnkgdG8gYXNzZXQsIG9yIGEgYnVja2V0IG9iamVjdCBob2xkaW5nIHRoZSBhcHBsaWNhdGlvbi5cbiAgICovXG4gIHJlYWRvbmx5IGNvZGU6IGxhbWJkYS5XZWJGdW5jdGlvbkNvZGU7XG5cbiAgLyoqXG4gICAqIFRoZSBtYW5hZ2VkIHJ1bnRpbWUgdGhlIHJldmlzaW9uIHJ1bnMuXG4gICAqXG4gICAqIE9ubHkgYG5vZGVqczI0LnhgIGFuZCBgbm9kZWpzMjYueGAgYXJlIGFjY2VwdGVkOyBhbnkgb3RoZXIgcnVudGltZSBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpcy5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gYSBydW50aW1lIGlzIHJlcXVpcmVkXG4gICAqL1xuICByZWFkb25seSBydW50aW1lOiBsYW1iZGEuV2ViRnVuY3Rpb25SdW50aW1lO1xuXG4gIC8qKlxuICAgKiBUaGUgZW50cnkgZmlsZSB0aGUgcnVudGltZSBsb2FkcywgcmVsYXRpdmUgdG8gdGhlIHJvb3Qgb2YgdGhlIGRlcGxveW1lbnQgcGFja2FnZS5cbiAgICpcbiAgICogT25seSBzdXBwb3J0ZWQgZm9yIE5vZGUuanMgcnVudGltZXMuIFdoZW4gc2V0LCBpdCBpcyBwYXNzZWQgdG8gdGhlIHJ1bnRpbWUgdGhyb3VnaFxuICAgKiBgQVdTX0xBTUJEQV9OT0RFSlNfRU5UUllQT0lOVGA7IGRvIG5vdCBhbHNvIHNldCB0aGF0IHZhcmlhYmxlIGluIGBlbnZpcm9ubWVudGAuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHRoZSBydW50aW1lJ3MgZGVmYXVsdCBlbnRyeSBwb2ludCwgYGluZGV4LmpzYFxuICAgKi9cbiAgcmVhZG9ubHkgZW50cnlQb2ludD86IHN0cmluZztcblxuICAvKipcbiAgICogRW52aXJvbm1lbnQgdmFyaWFibGVzIGZvciB0aGUgcmV2aXNpb24uXG4gICAqXG4gICAqIGBBV1NfTEFNQkRBX0hUVFBfRU5EUE9JTlRgIGlzIHNldCBieSB0aGUgTGFtYmRhIHNlcnZpY2UgYW5kIG11c3Qgbm90IGJlIHNldCBoZXJlOiB0aGVcbiAgICogYXBwbGljYXRpb24gcmVhZHMgaXQgdG8gbGVhcm4gd2hlcmUgdG8gbGlzdGVuLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBubyBlbnZpcm9ubWVudCB2YXJpYWJsZXNcbiAgICovXG4gIHJlYWRvbmx5IGVudmlyb25tZW50PzogeyBba2V5OiBzdHJpbmddOiBzdHJpbmcgfTtcblxuICAvKipcbiAgICogVGhlIHRpbWVvdXQgb2Ygb25lIHJlcXVlc3QsIGluIHNlY29uZHMuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHRoZSBzZXJ2aWNlIGRlZmF1bHQgb2YgMzAgc2Vjb25kc1xuICAgKi9cbiAgcmVhZG9ubHkgdGltZW91dD86IER1cmF0aW9uO1xuXG4gIC8qKlxuICAgKiBUaGUgbWF4aW11bSBudW1iZXIgb2YgY29uY3VycmVudCByZXF1ZXN0cyBvbmUgZXhlY3V0aW9uIGVudmlyb25tZW50IGFuc3dlcnMuXG4gICAqXG4gICAqIE11c3QgYmUgYW4gaW50ZWdlciBiZXR3ZWVuIDEgYW5kIDEyOC5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gdGhlIHNlcnZpY2UgZGVmYXVsdCBvZiA2NFxuICAgKi9cbiAgcmVhZG9ubHkgbWF4Q29uY3VycmVuY3lQZXJFbnZpcm9ubWVudD86IG51bWJlcjtcblxuICAvKipcbiAgICogQSBkZXNjcmlwdGlvbiBvZiB0aGUgcmV2aXNpb24uXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIG5vIGRlc2NyaXB0aW9uXG4gICAqL1xuICByZWFkb25seSBkZXNjcmlwdGlvbj86IHN0cmluZztcblxuICAvKipcbiAgICogV2hvIGF1dGhvcml6ZXMgcmVxdWVzdHMgdG8gdGhlIGVuZHBvaW50LlxuICAgKlxuICAgKiBgSUFNX0FVVEhgIGlzIHRoZSBkZWZhdWx0OiB0aGUgZW5kcG9pbnQgaXMgbm90IHB1YmxpYyBhbmQgTGFtYmRhIGF1dGhvcml6ZXMgZXZlcnkgcmVxdWVzdFxuICAgKiBhZ2FpbnN0IElBTS4gYEFQUExJQ0FUSU9OX01BTkFHRURgIG1ha2VzIHRoZSBlbmRwb2ludCBwdWJsaWMgYW5kIGxlYXZlcyBhdXRob3JpemF0aW9uIHRvIHRoZVxuICAgKiBhcHBsaWNhdGlvbiwgYW5kIGlzIHRoZXJlZm9yZSBuZXZlciBhIGRlZmF1bHQuXG4gICAqXG4gICAqIEBkZWZhdWx0IGxhbWJkYS5XZWJGdW5jdGlvbkF1dGhUeXBlLklBTV9BVVRIXG4gICAqL1xuICByZWFkb25seSBhdXRoVHlwZT86IGxhbWJkYS5XZWJGdW5jdGlvbkF1dGhUeXBlO1xuXG4gIC8qKlxuICAgKiBTZXR0aW5ncyBvZiB0aGUgZW5kcG9pbnQgdGhlIGZ1bmN0aW9uIHNlcnZlcyByZXF1ZXN0cyBvbi5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gYSBob21lLVJlZ2lvbiBlbmRwb2ludCBuYW1lZCBgcHJvZGBcbiAgICovXG4gIHJlYWRvbmx5IGVuZHBvaW50PzogQXBwVGhlb3J5V2ViRnVuY3Rpb25FbmRwb2ludFByb3BzO1xuXG4gIC8qKlxuICAgKiBUaGUgZXhlY3V0aW9uIHJvbGUuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIGEgbmV3IHJvbGUgd2l0aCBgQVdTTGFtYmRhQmFzaWNFeGVjdXRpb25Sb2xlYCBpcyBjcmVhdGVkXG4gICAqL1xuICByZWFkb25seSByb2xlPzogaWFtLklSb2xlO1xuXG4gIC8qKlxuICAgKiBUaGUgbG9nIGdyb3VwIHRoZSBmdW5jdGlvbiBzZW5kcyBpdHMgbG9ncyB0by5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gYSBsb2cgZ3JvdXAgaXMgY3JlYXRlZCBhbmQgcmV0YWluZWQgd2hlbiB0aGUgc3RhY2sgaXMgZGVsZXRlZFxuICAgKi9cbiAgcmVhZG9ubHkgbG9nR3JvdXA/OiBsb2dzLklMb2dHcm91cDtcblxuICAvKipcbiAgICogVGhlIG1pbmltdW0gbG9nIGxldmVsIG9mIGFwcGxpY2F0aW9uIGxvZ3MuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIG5vIGFwcGxpY2F0aW9uIGxvZyBsZXZlbCBmaWx0ZXJpbmdcbiAgICovXG4gIHJlYWRvbmx5IGFwcGxpY2F0aW9uTG9nTGV2ZWw/OiBsYW1iZGEuQXBwbGljYXRpb25Mb2dMZXZlbDtcblxuICAvKipcbiAgICogVGhlIG1pbmltdW0gbG9nIGxldmVsIG9mIHN5c3RlbSBsb2dzLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBubyBzeXN0ZW0gbG9nIGxldmVsIGZpbHRlcmluZ1xuICAgKi9cbiAgcmVhZG9ubHkgc3lzdGVtTG9nTGV2ZWw/OiBsYW1iZGEuU3lzdGVtTG9nTGV2ZWw7XG5cbiAgLyoqXG4gICAqIFRoZSBQeXRob24gYXBwbGljYXRpb24gYSBgcHl0aG9uMy4xNWAgV2ViIEZ1bmN0aW9uIHNlcnZlcy5cbiAgICpcbiAgICogUmVxdWlyZWQgd2l0aCBhIFB5dGhvbiBydW50aW1lLCBhbmQgcmVmdXNlZCB3aXRoIGEgTm9kZS5qcyBydW50aW1lOiBhIE5vZGUuanMgV2ViIEZ1bmN0aW9uXG4gICAqIHN0YXJ0cyBpdHMgb3duIEhUVFAgc2VydmVyIGFuZCBuYW1lcyBpdHMgZW50cnkgZmlsZSB0aHJvdWdoIGBlbnRyeVBvaW50YCBpbnN0ZWFkLlxuICAgKlxuICAgKiBgcHl0aG9uMy4xNWAgaXMgYW4gdXBzdHJlYW0gcHVibGljIHByZXZpZXc6IG5vdCBjb3ZlcmVkIGJ5IHRoZSBMYW1iZGEgU0xBIG9yIFRlY2huaWNhbFxuICAgKiBTdXBwb3J0LCBhbmQgbm90IGZvciBwcm9kdWN0aW9uLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSB0aGUgcnVudGltZSBpcyBub3QgUHl0aG9uXG4gICAqL1xuICByZWFkb25seSBweXRob25BcHA/OiBBcHBUaGVvcnlQeXRob25BcHBQcm9wcztcbn1cblxuLyoqXG4gKiBUaGUgdmFsdWUgYSBQeXRob24gV2ViIEZ1bmN0aW9uJ3MgZW50cnkgcG9pbnQgdGFrZXM6IGBpbnRlcmZhY2U6bW9kdWxlOmNhbGxhYmxlYC5cbiAqXG4gKiBUaGUgaW50ZXJmYWNlIHByZWZpeCBpcyBhbHdheXMgd3JpdHRlbiwgc28gdGhlIHJ1bnRpbWUgc2VydmVzIHRoZSBkZWNsYXJlZCBpbnRlcmZhY2UgaW5zdGVhZCBvZlxuICogZGV0ZWN0aW5nIG9uZS4gRXZlcnkgZmllbGQgaXMgY2hlY2tlZCBoZXJlIGJlY2F1c2UgdGhlIHJ1bnRpbWUgb25seSByZXBvcnRzIGEgYmFkIGVudHJ5IHBvaW50XG4gKiB3aGVuIHRoZSBmdW5jdGlvbiBzdGFydHMsIHdoaWNoIGlzIGFmdGVyIHRoZSBkZXBsb3ltZW50LlxuICovXG5mdW5jdGlvbiBweXRob25FbnRyeVBvaW50KGFwcDogQXBwVGhlb3J5UHl0aG9uQXBwUHJvcHMpOiBzdHJpbmcge1xuICBjb25zdCBtb2R1bGUgPSBTdHJpbmcoYXBwLm1vZHVsZSA/PyBcIlwiKS50cmltKCk7XG4gIGNvbnN0IGNhbGxhYmxlID0gU3RyaW5nKGFwcC5jYWxsYWJsZSA/PyBcImFwcFwiKS50cmltKCk7XG4gIGlmICghbW9kdWxlKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5V2ViRnVuY3Rpb24gcmVxdWlyZXMgcHl0aG9uQXBwLm1vZHVsZTsgaXQgaXMgdGhlIG1vZHVsZSB0aGF0IGhvbGRzIHRoZSBjYWxsYWJsZVwiKTtcbiAgfVxuICBpZiAobW9kdWxlLmluY2x1ZGVzKFwiOlwiKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlXZWJGdW5jdGlvbiBkb2VzIG5vdCBhY2NlcHQgXCIke2FwcC5tb2R1bGV9XCIgYXMgcHl0aG9uQXBwLm1vZHVsZTsgZ2l2ZSB0aGUgbW9kdWxlIG5hbWUgb25seSwgYCArXG4gICAgICAgIFwid2l0aG91dCB0aGUgY2FsbGFibGUgb3IgYW4gaW50ZXJmYWNlIHByZWZpeFwiLFxuICAgICk7XG4gIH1cbiAgaWYgKCFjYWxsYWJsZSB8fCBjYWxsYWJsZS5pbmNsdWRlcyhcIjpcIikpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5V2ViRnVuY3Rpb24gZG9lcyBub3QgYWNjZXB0IFwiJHthcHAuY2FsbGFibGV9XCIgYXMgcHl0aG9uQXBwLmNhbGxhYmxlOyBgICtcbiAgICAgICAgXCJnaXZlIHRoZSBjYWxsYWJsZSBuYW1lIG9ubHksIHdpdGhvdXQgdGhlIG1vZHVsZSBvciBhbiBpbnRlcmZhY2UgcHJlZml4XCIsXG4gICAgKTtcbiAgfVxuICBjb25zdCBpZmFjZSA9IGFwcC5pbnRlcmZhY2U7XG4gIGlmIChpZmFjZSAhPT0gQXBwVGhlb3J5UHl0aG9uSW50ZXJmYWNlLkFTR0kgJiYgaWZhY2UgIT09IEFwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5XU0dJKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGRvZXMgbm90IGFjY2VwdCBcIiR7U3RyaW5nKGlmYWNlKX1cIiBhcyBweXRob25BcHAuaW50ZXJmYWNlOyBgICtcbiAgICAgICAgYHVzZSAke0FwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5BU0dJfSBvciAke0FwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5XU0dJfWAsXG4gICAgKTtcbiAgfVxuICByZXR1cm4gYCR7aWZhY2V9OiR7bW9kdWxlfToke2NhbGxhYmxlfWA7XG59XG5cbi8qKlxuICogQSBMYW1iZGEgV2ViIEZ1bmN0aW9uOiBhIGZ1bmN0aW9uIHRoYXQgc2VydmVzIEhUVFAgdGhyb3VnaCBpdHMgb3duIGVuZHBvaW50LlxuICpcbiAqIE9uZSBjb21wb3NpdGlvbiBjcmVhdGVzIHRoZSBmdW5jdGlvbiwgaXRzIGZpcnN0IHJldmlzaW9uLCBhbmQgdGhlIGVuZHBvaW50IGl0IGFuc3dlcnMgb24sIHdpdGhcbiAqIGFuIGVuZHBvaW50IHRoYXQgZGVmYXVsdHMgdG8gYElhbUF1dGhgIHNvIGEgZnVuY3Rpb24gaXMgbmV2ZXIgcHVibGljIGJ5IGFjY2lkZW50LiBIb3cgdGhlXG4gKiBhcHBsaWNhdGlvbiBzZXJ2ZXMgSFRUUCBpcyBkZWNpZGVkIGJ5IGl0cyBydW50aW1lOlxuICpcbiAqIC0gKipOb2RlLmpzKiogKGBub2RlanMyNC54YCwgYG5vZGVqczI2LnhgKSDigJQgdGhlIGFwcGxpY2F0aW9uIHN0YXJ0cyBpdHMgb3duIEhUVFAgc2VydmVyIGFuZCByZWFkc1xuICogICBgQVdTX0xBTUJEQV9IVFRQX0VORFBPSU5UYCBmb3IgdGhlIGFkZHJlc3MgdG8gbGlzdGVuIG9uLiBgZW50cnlQb2ludGAgbmFtZXMgdGhlIGVudHJ5IGZpbGUuXG4gKiAtICoqUHl0aG9uKiogKGBweXRob24zLjE1YCwgdXBzdHJlYW0gcHVibGljIHByZXZpZXcpIOKAlCBMYW1iZGEgbWFuYWdlcyB0aGUgSFRUUCBzZXJ2ZXIgYW5kIHBhc3Nlc1xuICogICBlYWNoIHJlcXVlc3QgdG8gYW4gQVNHSSBvciBXU0dJIGFwcGxpY2F0aW9uLiBgcHl0aG9uQXBwYCBuYW1lcyB0aGUgbW9kdWxlLCB0aGUgY2FsbGFibGUgYW5kIHRoZVxuICogICBpbnRlcmZhY2U7IHRoZSBjb25zdHJ1Y3Qgd3JpdGVzIHRoZSBlbnRyeSBwb2ludCwgYW5kIG5vIGVudmlyb25tZW50IHZhcmlhYmxlIGRlY2lkZXMgaXQuXG4gKlxuICogVGhlcmUgaXMgbm8gYWRhcHRlciBhbmQgbm8gc2Vjb25kIGVudHJ5IHBvaW50IGVpdGhlciB3YXk6IGBydW50aW1lL2Agc2VydmVzIHJlcXVlc3QvcmVzcG9uc2VcbiAqIExhbWJkYSBldmVudHMsIGFuZCB0aGlzIGNvbnN0cnVjdCBjb21wb3NlcyB0aGUgZnVuY3Rpb24gdGhhdCBzZXJ2ZXMgSFRUUCBkaXJlY3RseS5cbiAqXG4gKiBBIHN1cGVyc2VkZWQgcmV2aXNpb24gaXMga2VwdDogYSBjb2RlIG9yIGNvbmZpZ3VyYXRpb24gY2hhbmdlIHJlcGxhY2VzIHRoZSByZXZpc2lvbiByZXNvdXJjZSwgYW5kXG4gKiBhIHJlcGxhY2VkIHJldmlzaW9uIHRoZSBlbmRwb2ludCBzdGlsbCByb3V0ZXMgd2VpZ2h0IHRvIGNhbm5vdCBiZSBkZWxldGVkLCBzbyB0aGUgY29uc3RydWN0XG4gKiByZXRhaW5zIGl0IGluc3RlYWQgb2Ygc2NoZWR1bGluZyBpdHMgZGVsZXRpb24uIGBSZXRhaW5gIG1lYW5zIENsb3VkRm9ybWF0aW9uIHN0b3BzIG1hbmFnaW5nIHRoZVxuICogcmV2aXNpb24g4oCUIGl0IGlzIG5vdCBkZWxldGVkLCBhbmQgaXQgc3RheXMgYXZhaWxhYmxlIGZvciBhIHdlaWdodGVkIHNwbGl0IG9yIGEgcm9sbGJhY2sg4oCUIHNvIGFcbiAqIHN1cGVyc2VkZWQgcmV2aXNpb24gaXMgbm90IGEgc3RhY2stbWFuYWdlZCByZXNvdXJjZSBhZnRlcndhcmRzLiBEZWxldGluZyB0aGUgZnVuY3Rpb24gaXMgdGhpc1xuICogY29uc3RydWN0J3MgcmVtb3ZhbCBwYXRoLCBhbmQgdGhlIHNlcnZpY2UgcmVtb3ZlcyBhbGwgb2YgaXRzIHJldmlzaW9ucyB3aXRoIGl0LlxuICpcbiAqIFJldGFpbmluZyByZXZpc2lvbnMgcmV0YWlucyB0aGUgbWFuYWdlZCBjb2RlIGJ1Y2tldCB3aXRoIHRoZW06IHdpdGhcbiAqIGBXZWJGdW5jdGlvbkNvZGUuZnJvbUFzc2V0VG9NYW5hZ2VkQnVja2V0KClgIHRoZSBidWNrZXQsIGl0cyBidWNrZXQgcG9saWN5IGFuZCB0aGUgY29kZSBvZiBldmVyeVxuICogcmV0YWluZWQgcmV2aXNpb24gY2FycnkgYERlbGV0aW9uUG9saWN5OiBSZXRhaW5gLCBzbyBgY2RrIGRlc3Ryb3lgIGxlYXZlcyB0aGVtIGluIHBsYWNlIGFuZFxuICogZW1wdHlpbmcgYW5kIGRlbGV0aW5nIHRoZW0gaXMgeW91cnMgdG8gZG8uIGBhd3MtY2RrLWxpYmAgd2FybnMgYWJvdXQgaXQgYXQgc3ludGhlc2lzLlxuICogYHJldmlzaW9uSWRgIGRvY3VtZW50cyB0aGUgc3BsaXQgYW5kIHJvbGxiYWNrIHdvcmtmbG93LlxuICpcbiAqIEBleGFtcGxlXG4gKiAvLyBBIE5vZGUuanMgYXBwbGljYXRpb246IGEgcGFnZSBhbmQgYSBzdHJlYW1lZCByZXNwb25zZSwgb24gYW4gSUFNLWF1dGhvcml6ZWQgZW5kcG9pbnRcbiAqIGNvbnN0IGFwcCA9IG5ldyBBcHBUaGVvcnlXZWJGdW5jdGlvbihzdGFjaywgJ1dlYicsIHtcbiAqICAgY29kZTogbGFtYmRhLldlYkZ1bmN0aW9uQ29kZS5mcm9tQXNzZXRUb01hbmFnZWRCdWNrZXQoJ2FwcCcpLFxuICogICBydW50aW1lOiBsYW1iZGEuV2ViRnVuY3Rpb25SdW50aW1lLk5PREVKU18yNF9YLFxuICogICBlbnRyeVBvaW50OiAnc2VydmVyLm1qcycsXG4gKiB9KTtcbiAqIC8vIGFwcC5kb21haW5OYW1lIGlzIHRoZSBlbmRwb2ludCB0byByZXF1ZXN0LCBhbmQgYXBwLmVuZHBvaW50LmdyYW50cyBhdXRob3JpemVzIGNhbGxlcnMuXG4gKlxuICogQGV4YW1wbGVcbiAqIC8vIEEgUHl0aG9uIEFTR0kgYXBwbGljYXRpb24gKGBhcHB0aGVvcnkuQVNHSUFwcGAgaW4gbWFpbi5weSksIG9uIGFuIElBTS1hdXRob3JpemVkIGVuZHBvaW50XG4gKiBjb25zdCBweXRob25BcHAgPSBuZXcgQXBwVGhlb3J5V2ViRnVuY3Rpb24oc3RhY2ssICdQeXRob25XZWInLCB7XG4gKiAgIGNvZGU6IGxhbWJkYS5XZWJGdW5jdGlvbkNvZGUuZnJvbUFzc2V0VG9NYW5hZ2VkQnVja2V0KCdhcHAnKSxcbiAqICAgcnVudGltZTogbGFtYmRhLldlYkZ1bmN0aW9uUnVudGltZS5vZigncHl0aG9uMy4xNScpLFxuICogICBweXRob25BcHA6IHsgbW9kdWxlOiAnbWFpbicsIGludGVyZmFjZTogQXBwVGhlb3J5UHl0aG9uSW50ZXJmYWNlLkFTR0kgfSxcbiAqIH0pO1xuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5V2ViRnVuY3Rpb24gZXh0ZW5kcyBDb25zdHJ1Y3Qge1xuICAvKipcbiAgICogVGhlIFdlYiBGdW5jdGlvbiwgaXRzIHJldmlzaW9uLCBhbmQgdGhlIGVuZHBvaW50IGl0IGNyZWF0ZXMuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgd2ViRnVuY3Rpb246IGxhbWJkYS5XZWJGdW5jdGlvbjtcblxuICAvKipcbiAgICogVGhlIGVuZHBvaW50IHJlcXVlc3RzIHJlYWNoLCBhbmQgdGhlIGdyYW50cyB0aGF0IGF1dGhvcml6ZSB0aGVtLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGVuZHBvaW50OiBsYW1iZGEuV2ViRnVuY3Rpb25FbmRwb2ludDtcblxuICAvKipcbiAgICogVGhlIGRvbWFpbiBuYW1lIHRvIHNlbmQgcmVxdWVzdHMgdG8uXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgZG9tYWluTmFtZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgQVJOIG9mIHRoZSBmdW5jdGlvbi5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSB3ZWJGdW5jdGlvbkFybjogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgSUQgb2YgdGhlIHJldmlzaW9uIHRoaXMgY29uc3RydWN0IGNyZWF0ZWQuXG4gICAqXG4gICAqIFRoaXMgaXMgdGhlIHJldmlzaW9uIHRoZSBlbmRwb2ludCBzZW5kcyBhbGwgb2YgaXRzIHRyYWZmaWMgdG8uIFRoZSB2YWx1ZSBpcyByZXNvbHZlZCBieVxuICAgKiBDbG91ZEZvcm1hdGlvbiBhdCBkZXBsb3kgdGltZSwgc28gYSB3ZWlnaHRlZCBzcGxpdCBvciBhIGxhdGVyIHJvbGxiYWNrIGFkZHJlc3NlcyBhIHJldmlzaW9uIGJ5XG4gICAqIHRoZSBJRCBhbiBlYXJsaWVyIGRlcGxveSBwcm9kdWNlZC4gUHVibGlzaCB0aGlzIG9uZSBhcyBhbiBvdXRwdXQgYW5kIHJlYWQgaXQgYmFjayBhZnRlciB0aGVcbiAgICogZGVwbG95LCBuYW1pbmcgdGhlIG91dHB1dCBhZnRlciB0aGUgZnVuY3Rpb24gYmVjYXVzZSBhIHN0YWNrIHdpdGggbW9yZSB0aGFuIG9uZSBXZWIgRnVuY3Rpb25cbiAgICogaGFzIG1vcmUgdGhhbiBvbmUgcmV2aXNpb24gSUQ6XG4gICAqXG4gICAqIGBgYHRzXG4gICAqIG5ldyBDZm5PdXRwdXQodGhpcywgJ1ByaXZhdGVSZXZpc2lvbklkJywgeyB2YWx1ZTogcHJpdmF0ZUZ1bmN0aW9uLnJldmlzaW9uSWQgfSk7XG4gICAqIG5ldyBDZm5PdXRwdXQodGhpcywgJ1B1YmxpY1JldmlzaW9uSWQnLCB7IHZhbHVlOiBwdWJsaWNGdW5jdGlvbi5yZXZpc2lvbklkIH0pO1xuICAgKiBgYGBcbiAgICpcbiAgICogYGV4YW1wbGVzL2Nkay93ZWItZnVuY3Rpb25gIGRvZXMgZXhhY3RseSB0aGF0IChgUHJpdmF0ZVJldmlzaW9uSWRgLCBgUHVibGljUmV2aXNpb25JZGApLCBhbmQgdGhlXG4gICAqIGRlcGxveWVkIHZhbHVlIGlzIHdoYXQgYGVuZHBvaW50LnJlc291cmNlLnJldmlzaW9uV2VpZ2h0c2AgdGFrZXMgYXMgdGhlIHByaW9yIHJldmlzaW9uJ3MgSUQuIFRvXG4gICAqIHNoaWZ0IHRyYWZmaWMsIHNldCB0aGF0IEwxIHByb3BlcnR5OiB0aGUgYFdlYkZ1bmN0aW9uVHJhZmZpY2AgaGVscGVyIG9ubHkgZXhwcmVzc2VzXG4gICAqIGBzaW5nbGUocmV2aXNpb25JZClgLCBzbyBhIHdlaWdodGVkIHNwbGl0IGlzIHRoZSBkb2N1bWVudGVkIEwxIGVzY2FwZSBoYXRjaC5cbiAgICpcbiAgICogUmVjb3JkIHRoZSBJRCBiZWZvcmUgdGhlIG5leHQgZGVwbG95LCBub3QgYWZ0ZXIgaXQ6IHRoZSBkZXBsb3kgdGhhdCBzdXBlcnNlZGVzIGEgcmV2aXNpb24gd3JpdGVzXG4gICAqIHRoZSBuZXcgcmV2aXNpb24ncyBJRCBpbnRvIHRoZSBvdXRwdXQsIHNvIHRoZSBJRCBpdCByZXBsYWNlZCBpcyBhZnRlcndhcmRzIGluIG5vIG91dHB1dCBhdCBhbGwuXG4gICAqXG4gICAqIEEgcmV2aXNpb24gdGhpcyBjb25zdHJ1Y3Qgc3VwZXJzZWRlcyBpcyBrZXB0IHJhdGhlciB0aGFuIGRlbGV0ZWQsIGJlY2F1c2UgdGhlIGVuZHBvaW50IG1heVxuICAgKiBzdGlsbCByb3V0ZSB3ZWlnaHQgdG8gaXQ6IHRoZSByZXZpc2lvbiByZXNvdXJjZSBpcyByZXRhaW5lZCB3aGVuIGEgY29kZSBvciBjb25maWd1cmF0aW9uIGNoYW5nZVxuICAgKiByZXBsYWNlcyBpdCwgc28gYSBzcGxpdCBvciByb2xsYmFjayB0YXJnZXQgc3RheXMgYWxpdmUgdGhyb3VnaCB0aGUgZGVwbG95IHRoYXQgc3VwZXJzZWRlZCBpdC5cbiAgICogUmV0YWluZWQgbWVhbnMgQ2xvdWRGb3JtYXRpb24gbm8gbG9uZ2VyIG1hbmFnZXMgaXQg4oCUIHRoZSByZXZpc2lvbiBpcyBub3QgZGVsZXRlZCwgYnV0IGl0IGlzIG5vdFxuICAgKiBhIHN0YWNrLW1hbmFnZWQgcmVzb3VyY2UgZWl0aGVyLiBEZWxldGluZyB0aGUgZnVuY3Rpb24gaXMgdGhpcyBjb25zdHJ1Y3QncyByZW1vdmFsIHBhdGgsIGFuZCB0aGVcbiAgICogc2VydmljZSByZW1vdmVzIGFsbCBvZiBpdHMgcmV2aXNpb25zIHdpdGggaXQuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgcmV2aXNpb25JZDogc3RyaW5nO1xuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlXZWJGdW5jdGlvblByb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIGNvbnN0IHJ1bnRpbWVOYW1lID0gcHJvcHMucnVudGltZS5uYW1lO1xuICAgIGlmICghT2JqZWN0Lmhhc093bihTVVBQT1JURURfUlVOVElNRVMsIHJ1bnRpbWVOYW1lKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5V2ViRnVuY3Rpb24gZG9lcyBub3Qgc3VwcG9ydCBydW50aW1lIFwiJHtydW50aW1lTmFtZX1cIjsgYCArXG4gICAgICAgICAgYHN1cHBvcnRlZCBydW50aW1lcyBhcmUgJHtPYmplY3Qua2V5cyhTVVBQT1JURURfUlVOVElNRVMpLmpvaW4oXCIsIFwiKX1gLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKHJ1bnRpbWVOYW1lLnN0YXJ0c1dpdGgoXCJweXRob25cIikgJiYgcHJvcHMuZW50cnlQb2ludCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlXZWJGdW5jdGlvbiBkb2VzIG5vdCBhY2NlcHQgZW50cnlQb2ludCB3aXRoIFwiJHtydW50aW1lTmFtZX1cIjogYSBQeXRob24gV2ViIEZ1bmN0aW9uIGAgK1xuICAgICAgICAgIFwic2VydmVzIGFuIEFTR0kgb3IgV1NHSSBhcHBsaWNhdGlvbiBuYW1lZCBieSBweXRob25BcHAsIG5vdCBhbiBlbnRyeSBmaWxlXCIsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAocnVudGltZU5hbWUuc3RhcnRzV2l0aChcInB5dGhvblwiKSAmJiBwcm9wcy5weXRob25BcHAgPT09IHVuZGVmaW5lZCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5V2ViRnVuY3Rpb24gcmVxdWlyZXMgcHl0aG9uQXBwIHdpdGggXCIke3J1bnRpbWVOYW1lfVwiOiBhIFB5dGhvbiBXZWIgRnVuY3Rpb24gc2VydmVzIGFuIGAgK1xuICAgICAgICAgIFwiQVNHSSBvciBXU0dJIGFwcGxpY2F0aW9uLCBhbmQgcHl0aG9uQXBwIG5hbWVzIGl0cyBtb2R1bGUsIGNhbGxhYmxlIGFuZCBpbnRlcmZhY2VcIixcbiAgICAgICk7XG4gICAgfVxuICAgIGlmICghcnVudGltZU5hbWUuc3RhcnRzV2l0aChcInB5dGhvblwiKSAmJiBwcm9wcy5weXRob25BcHAgIT09IHVuZGVmaW5lZCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5V2ViRnVuY3Rpb24gZG9lcyBub3QgYWNjZXB0IHB5dGhvbkFwcCB3aXRoIFwiJHtydW50aW1lTmFtZX1cIjogb25seSBhIFB5dGhvbiBXZWIgYCArXG4gICAgICAgICAgXCJGdW5jdGlvbiBzZXJ2ZXMgYW4gQVNHSSBvciBXU0dJIGFwcGxpY2F0aW9uOyBhIE5vZGUuanMgb25lIHN0YXJ0cyBpdHMgb3duIEhUVFAgc2VydmVyIGFuZCBcIiArXG4gICAgICAgICAgXCJuYW1lcyBpdCB3aXRoIGVudHJ5UG9pbnRcIixcbiAgICAgICk7XG4gICAgfVxuXG4gICAgY29uc3QgZW52aXJvbm1lbnQgPSBwcm9wcy5lbnZpcm9ubWVudCA/PyB7fTtcbiAgICBmb3IgKGNvbnN0IFtuYW1lLCByZWFzb25dIG9mIE9iamVjdC5lbnRyaWVzKFJFU0VSVkVEX0VOVklST05NRU5UKSkge1xuICAgICAgaWYgKE9iamVjdC5oYXNPd24oZW52aXJvbm1lbnQsIG5hbWUpKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5V2ViRnVuY3Rpb24gZG9lcyBub3QgYWNjZXB0ICR7bmFtZX0gaW4gcHJvcHMuZW52aXJvbm1lbnQ7ICR7cmVhc29ufWAsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgY29uc3QgZW5kcG9pbnRQcm9wcyA9IHByb3BzLmVuZHBvaW50ID8/IHt9O1xuXG4gICAgY29uc3QgY29tcG9zZWRFbnZpcm9ubWVudCA9IHsgLi4uZW52aXJvbm1lbnQgfTtcbiAgICBpZiAocHJvcHMucHl0aG9uQXBwICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIGNvbXBvc2VkRW52aXJvbm1lbnQuQVdTX0xBTUJEQV9QWVRIT05fRU5UUllQT0lOVCA9IHB5dGhvbkVudHJ5UG9pbnQocHJvcHMucHl0aG9uQXBwKTtcbiAgICB9XG5cbiAgICB0aGlzLndlYkZ1bmN0aW9uID0gbmV3IGxhbWJkYS5XZWJGdW5jdGlvbih0aGlzLCBcIkZ1bmN0aW9uXCIsIHtcbiAgICAgIGNvZGU6IHByb3BzLmNvZGUsXG4gICAgICBydW50aW1lOiBwcm9wcy5ydW50aW1lLFxuICAgICAgZW50cnlQb2ludDogcHJvcHMuZW50cnlQb2ludCxcbiAgICAgIGVudmlyb25tZW50OiBPYmplY3Qua2V5cyhjb21wb3NlZEVudmlyb25tZW50KS5sZW5ndGggPT09IDAgPyB1bmRlZmluZWQgOiBjb21wb3NlZEVudmlyb25tZW50LFxuICAgICAgdGltZW91dDogcHJvcHMudGltZW91dCxcbiAgICAgIG1heENvbmN1cnJlbmN5UGVyRW52aXJvbm1lbnQ6IHByb3BzLm1heENvbmN1cnJlbmN5UGVyRW52aXJvbm1lbnQsXG4gICAgICByZXZpc2lvbkRlc2NyaXB0aW9uOiBwcm9wcy5kZXNjcmlwdGlvbixcbiAgICAgIGRlZmF1bHRFbmRwb2ludEF1dGg6IHByb3BzLmF1dGhUeXBlID8/IGxhbWJkYS5XZWJGdW5jdGlvbkF1dGhUeXBlLklBTV9BVVRILFxuICAgICAgZGVmYXVsdEVuZHBvaW50OiB7XG4gICAgICAgIGVuZHBvaW50TmFtZTogZW5kcG9pbnRQcm9wcy5lbmRwb2ludE5hbWUsXG4gICAgICAgIGVuZHBvaW50RGVzY3JpcHRpb246IGVuZHBvaW50UHJvcHMuZGVzY3JpcHRpb24sXG4gICAgICAgIG1heEVudmlyb25tZW50czogZW5kcG9pbnRQcm9wcy5tYXhFbnZpcm9ubWVudHMsXG4gICAgICAgIHJhdGVMaW1pdDogZW5kcG9pbnRQcm9wcy5yYXRlTGltaXQsXG4gICAgICB9LFxuICAgICAgcm9sZTogcHJvcHMucm9sZSxcbiAgICAgIGxvZ0dyb3VwOiBwcm9wcy5sb2dHcm91cCxcbiAgICAgIGFwcGxpY2F0aW9uTG9nTGV2ZWw6IHByb3BzLmFwcGxpY2F0aW9uTG9nTGV2ZWwsXG4gICAgICBzeXN0ZW1Mb2dMZXZlbDogcHJvcHMuc3lzdGVtTG9nTGV2ZWwsXG4gICAgfSk7XG5cbiAgICAvLyBBIGNvZGUgb3IgY29uZmlndXJhdGlvbiBjaGFuZ2UgcmVwbGFjZXMgdGhlIHJldmlzaW9uIHJlc291cmNlLCBhbmQgQ2xvdWRGb3JtYXRpb24ncyBjbGVhbnVwXG4gICAgLy8gd291bGQgdGhlbiBkZWxldGUgdGhlIHJldmlzaW9uIGl0IHJlcGxhY2VkLiBEZWxldGluZyBhIHJldmlzaW9uIHRoZSBlbmRwb2ludCBzdGlsbCByb3V0ZXNcbiAgICAvLyB3ZWlnaHQgdG8gZmFpbHMsIHNvIHRoZSB1cGRhdGUgc3RhbGxzIGluIHJldHJpZXMgYW5kIHRoZW4gbGVhdmVzIHRoYXQgcmV2aXNpb24gc2VydmluZ1xuICAgIC8vIHRyYWZmaWMgb3V0c2lkZSB0aGUgc3RhY2suIFJldGFpbiBpdCBpbnN0ZWFkOiB0aGUgc3VwZXJzZWRlZCByZXZpc2lvbiBzdGF5cyBhbGl2ZSBmb3IgYXMgbG9uZ1xuICAgIC8vIGFzIGFueSB3ZWlnaHQgY2FuIGFkZHJlc3MgaXQsIHRoZSBkZXBsb3kgY2xlYW5zIHVwIGluIG9uZSBwYXNzLCBhbmQgdGhlIHN0YWNrJ3MgZGVsZXRpb24gb2ZcbiAgICAvLyB0aGUgZnVuY3Rpb24gcmVtYWlucyB0aGUgcmVtb3ZhbCBwYXRoLCBiZWNhdXNlIHRoZSBzZXJ2aWNlIHJlbW92ZXMgYSBmdW5jdGlvbidzIHJldmlzaW9uc1xuICAgIC8vIHdpdGggdGhlIGZ1bmN0aW9uIGl0c2VsZi5cbiAgICAvL1xuICAgIC8vIFRoaXMgaXMgZGVsaWJlcmF0ZWx5IG5vdCBhIHByb3BlcnR5LiBBIGByZW1vdmFsUG9saWN5YCB0aGF0IGNvdWxkIGJlIHNldCB0byBgREVTVFJPWWAgd291bGRcbiAgICAvLyByZWludHJvZHVjZSB0aGUgZmFpbHVyZSBpdCBleGlzdHMgdG8gcHJldmVudCwgYW5kIHRoZSBjb25zdHJ1Y3QgY2Fubm90IHNlZSB3aGljaCByZXZpc2lvbnMgYW5cbiAgICAvLyBlbmRwb2ludCdzIHdlaWdodHMgYWRkcmVzcywgYmVjYXVzZSB0aG9zZSBhcmUgYXNzaWduZWQgb24gdGhlIEwxIGFmdGVyIGNvbXBvc2l0aW9uLiBUaGVyZSBpc1xuICAgIC8vIG5vIHNlY29uZCByb3V0ZSB0byBkZWxldGluZyBhIHNpbmdsZSByZXZpc2lvbi5cbiAgICAvL1xuICAgIC8vIEl0IGlzIGFsc28gbm90IGZyZWU6IGEgcmV0YWluZWQgcmV2aXNpb24gcGlucyB0aGUgbWFuYWdlZCBjb2RlIGJ1Y2tldCwgaXRzIHBvbGljeSBhbmQgdGhlXG4gICAgLy8gY29kZSBvZiBldmVyeSByZXRhaW5lZCByZXZpc2lvbiwgc28gYGNkayBkZXN0cm95YCBsZWF2ZXMgdGhlbSBiZWhpbmQgZm9yIHRoZSBkZXZlbG9wZXIgdG9cbiAgICAvLyBlbXB0eSBhbmQgZGVsZXRlLiBhd3MtY2RrLWxpYiB3YXJucyBhYm91dCB0aGF0IGF0IHN5bnRoZXNpc1xuICAgIC8vIChgQGF3cy1jZGsvYXdzLWxhbWJkYTp3ZWJGdW5jdGlvbk1hbmFnZWRCdWNrZXRSZXRhaW5lZGApOyB0aGUgd2FybmluZyBpcyBsZWZ0IHVuYWNrbm93bGVkZ2VkXG4gICAgLy8gb24gcHVycG9zZSwgYmVjYXVzZSBzaWxlbmNpbmcgaXQgd291bGQgbm90IHJlbW92ZSB0aGUgYnVja2V0LlxuICAgIHRoaXMud2ViRnVuY3Rpb24ucmVzb3VyY2VSZXZpc2lvbi5hcHBseVJlbW92YWxQb2xpY3koUmVtb3ZhbFBvbGljeS5SRVRBSU4pO1xuXG4gICAgdGhpcy5lbmRwb2ludCA9IHRoaXMud2ViRnVuY3Rpb24uZW5kcG9pbnQ7XG4gICAgdGhpcy5kb21haW5OYW1lID0gdGhpcy5lbmRwb2ludC5kb21haW5OYW1lO1xuICAgIHRoaXMud2ViRnVuY3Rpb25Bcm4gPSB0aGlzLndlYkZ1bmN0aW9uLndlYkZ1bmN0aW9uQXJuO1xuICAgIHRoaXMucmV2aXNpb25JZCA9IHRoaXMud2ViRnVuY3Rpb24ucmV2aXNpb25JZDtcbiAgfVxufVxuIl19