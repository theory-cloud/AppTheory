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
 * retains it instead of scheduling its deletion. Deleting the function removes its revisions with
 * it, which is the removal path. `revisionId` documents the split and rollback workflow.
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
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryWebFunction", version: "7.5.0" };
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
     * deploy:
     *
     * ```ts
     * new CfnOutput(this, 'RevisionId', { value: web.revisionId });
     * ```
     *
     * `examples/cdk/web-function` does exactly that (`PrivateRevisionId`), and the deployed value is
     * what `endpoint.resource.revisionWeights` takes as the prior revision's ID. To shift traffic,
     * set that L1 property: the `WebFunctionTraffic` helper only expresses `single(revisionId)`, so a
     * weighted split is the documented L1 escape hatch.
     *
     * A revision this construct supersedes is kept rather than deleted, because the endpoint may
     * still route weight to it: the revision resource is retained when a code or configuration change
     * replaces it, so a split or rollback target stays alive through the deploy that superseded it.
     * Deleting the function is how its revisions are removed — the service removes them with it.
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
        this.webFunction.resourceRevision.applyRemovalPolicy(aws_cdk_lib_1.RemovalPolicy.RETAIN);
        this.endpoint = this.webFunction.endpoint;
        this.domainName = this.endpoint.domainName;
        this.webFunctionArn = this.webFunction.webFunctionArn;
        this.revisionId = this.webFunction.revisionId;
    }
}
exports.AppTheoryWebFunction = AppTheoryWebFunction;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoid2ViLWZ1bmN0aW9uLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsid2ViLWZ1bmN0aW9uLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBc0Q7QUFFdEQsK0RBQWlEO0FBRWpELDJDQUF1QztBQUV2Qzs7Ozs7Ozs7Ozs7R0FXRztBQUNILE1BQU0sa0JBQWtCLEdBQStCO0lBQ3JELFlBQVksRUFBRSxZQUFZO0lBQzFCLFlBQVksRUFBRSxZQUFZO0lBQzFCLFlBQVksRUFBRSx1Q0FBdUM7Q0FDdEQsQ0FBQztBQUVGOzs7Ozs7R0FNRztBQUNILE1BQU0sb0JBQW9CLEdBQStCO0lBQ3ZELHdCQUF3QixFQUN0Qix5REFBeUQ7SUFDM0QsNEJBQTRCLEVBQUUsd0JBQXdCO0lBQ3RELDRCQUE0QixFQUFFLHVCQUF1QjtDQUN0RCxDQUFDO0FBRUY7Ozs7OztHQU1HO0FBQ0gsSUFBWSx3QkFVWDtBQVZELFdBQVksd0JBQXdCO0lBQ2xDOztPQUVHO0lBQ0gseUNBQWEsQ0FBQTtJQUViOztPQUVHO0lBQ0gseUNBQWEsQ0FBQTtBQUNmLENBQUMsRUFWVyx3QkFBd0Isd0NBQXhCLHdCQUF3QixRQVVuQztBQXlNRDs7Ozs7O0dBTUc7QUFDSCxTQUFTLGdCQUFnQixDQUFDLEdBQTRCO0lBQ3BELE1BQU0sTUFBTSxHQUFHLE1BQU0sQ0FBQyxHQUFHLENBQUMsTUFBTSxJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQy9DLE1BQU0sUUFBUSxHQUFHLE1BQU0sQ0FBQyxHQUFHLENBQUMsUUFBUSxJQUFJLEtBQUssQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQ3RELElBQUksQ0FBQyxNQUFNLEVBQUUsQ0FBQztRQUNaLE1BQU0sSUFBSSxLQUFLLENBQUMsMEZBQTBGLENBQUMsQ0FBQztJQUM5RyxDQUFDO0lBQ0QsSUFBSSxNQUFNLENBQUMsUUFBUSxDQUFDLEdBQUcsQ0FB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Z0JBQzlDLFNBQVMsRUFBRSxhQUFhLENBQUMsU0FBUzthQUNuQztZQUNELElBQUksRUFBRSxLQUFLLENBQUMsSUFBSTtZQUNoQixRQUFRLEVBQUUsS0FBSyxDQUFDLFFBQVE7WUFDeEIsbUJBQW1CLEVBQUUsS0FBSyxDQUFDLG1CQUFtQjtZQUM5QyxjQUFjLEVBQUUsS0FBSyxDQUFDLGNBQWM7U0FDckMsQ0FBQyxDQUFDO1FBRUgsOEZBQThGO1FBQzlGLDRGQUE0RjtRQUM1Rix5RkFBeUY7UUFDekYsZ0dBQWdHO1FBQ2hHLDhGQUE4RjtRQUM5Riw0RkFBNEY7UUFDNUYsNEJBQTRCO1FBQzVCLEVBQUU7UUFDRiw4RkFBOEY7UUFDOUYsZ0dBQWdHO1FBQ2hHLCtGQUErRjtRQUMvRixpREFBaUQ7UUFDakQsSUFBSSxDQUFDLFdBQVcsQ0FBQyxnQkFBZ0IsQ0FBQyxrQkFBa0IsQ0FBQywyQkFBYSxDQUFDLE1BQU0sQ0FBQyxDQUFDO1FBRTNFLElBQUksQ0FBQyxRQUFRLEdBQUcsSUFBSSxDQUFDLFdBQVcsQ0FBQyxRQUFRLENBQUM7UUFDMUMsSUFBSSxDQUFDLFVBQVUsR0FBRyxJQUFJLENBQUMsUUFBUSxDQUFDLFVBQVUsQ0FBQztRQUMzQyxJQUFJLENBQUMsY0FBYyxHQUFHLElBQUksQ0FBQyxXQUFXLENBQUMsY0FBYyxDQUFDO1FBQ3RELElBQUksQ0FBQyxVQUFVLEdBQUcsSUFBSSxDQUFDLFdBQVcsQ0FBQyxVQUFVLENBQUM7SUFDaEQsQ0FBQzs7QUFsSUgsb0RBbUlDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgRHVyYXRpb24sIFJlbW92YWxQb2xpY3kgfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0ICogYXMgbGFtYmRhIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbGFtYmRhXCI7XG5pbXBvcnQgKiBhcyBsb2dzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbG9nc1wiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuLyoqXG4gKiBSdW50aW1lcyBhbiBBcHBUaGVvcnkgV2ViIEZ1bmN0aW9uIGRlcGxveXMgb24uXG4gKlxuICogVGhlc2UgYXJlIHRoZSBMYW1iZGEgV2ViIEZ1bmN0aW9uIG1hbmFnZWQgcnVudGltZXM6IGBub2RlanMyNC54YCBhbmQgYG5vZGVqczI2LnhgLCB3aGVyZSB0aGVcbiAqIGFwcGxpY2F0aW9uIHN0YXJ0cyBhbiBIVFRQIHNlcnZlciBhbmQgcmVhZHMgYEFXU19MQU1CREFfSFRUUF9FTkRQT0lOVGAgZm9yIHRoZSBhZGRyZXNzIHRvIGxpc3RlblxuICogb24sIGFuZCBgcHl0aG9uMy4xNWAsIHdoZXJlIExhbWJkYSBtYW5hZ2VzIHRoZSBIVFRQIHNlcnZlciBhbmQgcGFzc2VzIGVhY2ggcmVxdWVzdCB0byBhbiBBU0dJIG9yXG4gKiBXU0dJIGFwcGxpY2F0aW9uIChzZWUge0BsaW5rIEFwcFRoZW9yeVB5dGhvbkFwcFByb3BzfSkuIGBweXRob24zLjE1YCBpcyBhbiB1cHN0cmVhbSBwdWJsaWNcbiAqIHByZXZpZXc6IGl0IGNhcnJpZXMgbm8gU0xBLCBubyBUZWNobmljYWwgU3VwcG9ydCwgYW5kIGlzIG5vdCBmb3IgcHJvZHVjdGlvbi5cbiAqXG4gKiBUaGUgc2V0IGlzIGNsb3NlZCBvbiBwdXJwb3NlOiBhIHJ1bnRpbWUgb3V0c2lkZSBpdCBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpcyByYXRoZXIgdGhhbiBkZXBsb3llZFxuICogaW50byBhIGZ1bmN0aW9uIHRoYXQgY2Fubm90IHN0YXJ0LlxuICovXG5jb25zdCBTVVBQT1JURURfUlVOVElNRVM6IHsgW25hbWU6IHN0cmluZ106IHN0cmluZyB9ID0ge1xuICBcIm5vZGVqczI0LnhcIjogXCJOb2RlLmpzIDI0XCIsXG4gIFwibm9kZWpzMjYueFwiOiBcIk5vZGUuanMgMjZcIixcbiAgXCJweXRob24zLjE1XCI6IFwiUHl0aG9uIDMuMTUgKHVwc3RyZWFtIHB1YmxpYyBwcmV2aWV3KVwiLFxufTtcblxuLyoqXG4gKiBUaGUgcmVzZXJ2ZWQgZW52aXJvbm1lbnQgdmFyaWFibGVzIHRoZSBMYW1iZGEgc2VydmljZSBvciB0aGlzIGNvbnN0cnVjdCBvd25zLlxuICpcbiAqIFRoZSBzZXJ2aWNlIHB1Ymxpc2hlcyB0aGUgbGlzdGVuIGFkZHJlc3MsIGFuZCB0aGUgZW50cnkgcG9pbnQgaXMgZGVwbG95bWVudCBjb25maWd1cmF0aW9uIHRoaXNcbiAqIGNvbnN0cnVjdCB3cml0ZXMuIEFjY2VwdGluZyBlaXRoZXIgdGhyb3VnaCBgZW52aXJvbm1lbnRgIHdvdWxkIGxldCBhIHNlY29uZCwgc2lsZW50IHNvdXJjZSBvZlxuICogdHJ1dGggZGVjaWRlIGhvdyB0aGUgZnVuY3Rpb24gc3RhcnRzLCBzbyBib3RoIGFyZSByZWZ1c2VkIHdpdGggdGhlIGFsdGVybmF0aXZlIHRvIHVzZSBpbnN0ZWFkLlxuICovXG5jb25zdCBSRVNFUlZFRF9FTlZJUk9OTUVOVDogeyBbbmFtZTogc3RyaW5nXTogc3RyaW5nIH0gPSB7XG4gIEFXU19MQU1CREFfSFRUUF9FTkRQT0lOVDpcbiAgICBcInRoZSBMYW1iZGEgc2VydmljZSBzZXRzIGl0IGFuZCB0aGUgYXBwbGljYXRpb24gcmVhZHMgaXRcIixcbiAgQVdTX0xBTUJEQV9OT0RFSlNfRU5UUllQT0lOVDogXCJzZXQgZW50cnlQb2ludCBpbnN0ZWFkXCIsXG4gIEFXU19MQU1CREFfUFlUSE9OX0VOVFJZUE9JTlQ6IFwic2V0IHB5dGhvbkFwcCBpbnN0ZWFkXCIsXG59O1xuXG4vKipcbiAqIFRoZSBQeXRob24gYXBwbGljYXRpb24gYSBQeXRob24gV2ViIEZ1bmN0aW9uIHNlcnZlcy5cbiAqXG4gKiBBIFB5dGhvbiBXZWIgRnVuY3Rpb24gaXMgbm90IGEgcmVxdWVzdC9yZXNwb25zZSBoYW5kbGVyOiBMYW1iZGEgbWFuYWdlcyB0aGUgSFRUUCBzZXJ2ZXIgYW5kXG4gKiBwYXNzZXMgZWFjaCByZXF1ZXN0IHRvIHRoaXMgYXBwbGljYXRpb24gdGhyb3VnaCB0aGUgaW50ZXJmYWNlIG5hbWVkIGhlcmUuIFRoZSBpbnRlcmZhY2UgaXMgcGFydFxuICogb2YgdGhlIHN0YWNrLCBzbyBpdCBpcyBkZXBsb3ltZW50IGNvbmZpZ3VyYXRpb24gcmF0aGVyIHRoYW4gYSBydW50aW1lIGtub2IuXG4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeVB5dGhvbkludGVyZmFjZSB7XG4gIC8qKlxuICAgKiBBbiBBU0dJIDMuMCBhcHBsaWNhdGlvbi4gQ29uY3VycmVudCByZXF1ZXN0cyBydW4gb24gdGhlIGFwcGxpY2F0aW9uJ3Mgc2luZ2xlIGV2ZW50IGxvb3AuXG4gICAqL1xuICBBU0dJID0gXCJhc2dpXCIsXG5cbiAgLyoqXG4gICAqIEEgV1NHSSBhcHBsaWNhdGlvbi4gQ29uY3VycmVudCByZXF1ZXN0cyBydW4gaW4gdGhlIHNlcnZlcidzIHBvb2wgb2Ygd29ya2VyIHRocmVhZHMuXG4gICAqL1xuICBXU0dJID0gXCJ3c2dpXCIsXG59XG5cbi8qKlxuICogVGhlIFB5dGhvbiBhcHBsaWNhdGlvbiBhIFB5dGhvbiBXZWIgRnVuY3Rpb24gc2VydmVzLCBhcyB0aGUgcnVudGltZSBsb2FkcyBpdC5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlQeXRob25BcHBQcm9wcyB7XG4gIC8qKlxuICAgKiBUaGUgbW9kdWxlIHRoYXQgaG9sZHMgdGhlIGNhbGxhYmxlLCByZWxhdGl2ZSB0byB0aGUgcm9vdCBvZiB0aGUgZGVwbG95bWVudCBwYWNrYWdlIGFuZCB3aXRob3V0XG4gICAqIHRoZSBgLnB5YCBleHRlbnNpb24sIGZvciBleGFtcGxlIGBtYWluYC5cbiAgICpcbiAgICogTXVzdCBub3QgY29udGFpbiBhIGNvbG9uOiB0aGUgcnVudGltZSdzIGVudHJ5LXBvaW50IHN5bnRheCBpcyBgbW9kdWxlOmNhbGxhYmxlYC5cbiAgICovXG4gIHJlYWRvbmx5IG1vZHVsZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgbmFtZSBvZiB0aGUgY2FsbGFibGUgdGhlIG1vZHVsZSBleHBvc2VzLlxuICAgKlxuICAgKiBAZGVmYXVsdCBcImFwcFwiXG4gICAqL1xuICByZWFkb25seSBjYWxsYWJsZT86IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIGludGVyZmFjZSB0aGUgY2FsbGFibGUgaW1wbGVtZW50cy5cbiAgICpcbiAgICogYEFTR0lgIGRlY2xhcmVzIGFuIGFzeW5jIGNhbGxhYmxlOyBgV1NHSWAgZGVjbGFyZXMgYSBzeW5jaHJvbm91cyBvbmUuIFRoZSBpbnRlcmZhY2UgaXMgd3JpdHRlblxuICAgKiB3aXRoIHRoZSBlbnRyeSBwb2ludCAoYXMgYGFzZ2k6bW9kdWxlOmNhbGxhYmxlYCksIHNvIHRoZSBydW50aW1lIG5ldmVyIGhhcyB0byBndWVzcy5cbiAgICovXG4gIHJlYWRvbmx5IGludGVyZmFjZTogQXBwVGhlb3J5UHl0aG9uSW50ZXJmYWNlO1xufVxuXG4vKipcbiAqIFRoZSBlbmRwb2ludCBhIFdlYiBGdW5jdGlvbiBzZXJ2ZXMgcmVxdWVzdHMgb24uXG4gKlxuICogRXZlcnkgZmllbGQgaGVyZSBpcyBkZXBsb3ltZW50IGNvbmZpZ3VyYXRpb24sIG5vdCBhIHJ1bnRpbWUga25vYjogdGhlIGVuZHBvaW50IGlzIHBhcnQgb2YgdGhlXG4gKiBzdGFjaywgc28gaXRzIHNoYXBlIGlzIGRlY2lkZWQgYXQgc3ludGhlc2lzIHRpbWUgYW5kIG5ldmVyIGJ5IGFuIGVudmlyb25tZW50IHZhcmlhYmxlLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVdlYkZ1bmN0aW9uRW5kcG9pbnRQcm9wcyB7XG4gIC8qKlxuICAgKiBUaGUgbmFtZSBvZiB0aGUgZW5kcG9pbnQuXG4gICAqXG4gICAqIE11c3QgYmUgMiB0byA2NCBjaGFyYWN0ZXJzIG9mIGxldHRlcnMsIG51bWJlcnMsIGh5cGhlbnMgb3IgdW5kZXJzY29yZXMsIHN0YXJ0aW5nIGFuZCBlbmRpbmdcbiAgICogd2l0aCBhIGxldHRlciBvciBudW1iZXIuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHRoZSBlbmRwb2ludCBpcyBuYW1lZCBgcHJvZGAgaW4gdGhlIGhvbWUgUmVnaW9uXG4gICAqL1xuICByZWFkb25seSBlbmRwb2ludE5hbWU/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIEEgZGVzY3JpcHRpb24gb2YgdGhlIGVuZHBvaW50LlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBubyBkZXNjcmlwdGlvblxuICAgKi9cbiAgcmVhZG9ubHkgZGVzY3JpcHRpb24/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBtYXhpbXVtIG51bWJlciBvZiBjb25jdXJyZW50IGV4ZWN1dGlvbiBlbnZpcm9ubWVudHMgdGhlIGVuZHBvaW50IG1heSB1c2UuXG4gICAqXG4gICAqIEEgY2FwIG9uIHRvcCBvZiB0aGUgYWNjb3VudCdzIHZDUFUgcXVvdGEsIG5vdCBhIHJlc2VydmF0aW9uLiBNdXN0IGJlIDIgb3IgZ3JlYXRlci5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gc2NhbGluZyBpcyBsaW1pdGVkIG9ubHkgYnkgdGhlIGFjY291bnQncyB2Q1BVIHF1b3RhXG4gICAqL1xuICByZWFkb25seSBtYXhFbnZpcm9ubWVudHM/OiBudW1iZXI7XG5cbiAgLyoqXG4gICAqIFRoZSBtYXhpbXVtIHJlcXVlc3QgcmF0ZSBwZXIgc2Vjb25kIHRoZSBlbmRwb2ludCBhY2NlcHRzLlxuICAgKlxuICAgKiBUaGUgc2VydmljZSBhY2NlcHRzIDAsIDEwMCB0aHJvdWdoIDEwMDAgaW4gaW5jcmVtZW50cyBvZiAxMDAsIGFuZCAyMDAwIHRocm91Z2ggMTAwMDAgaW5cbiAgICogaW5jcmVtZW50cyBvZiAxMDAwLiBXaGljaCBvZiB0aG9zZSBhIFJlZ2lvbiBhY2NlcHRzIHZhcmllcywgYW5kIGFuIHVuc3VwcG9ydGVkIHZhbHVlIGlzXG4gICAqIHJlamVjdGVkIGF0IGRlcGxveSB0aW1lIHdpdGggdGhlIHZhbHVlcyB0aGF0IFJlZ2lvbiBkb2VzIGFjY2VwdC5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gdGhlIHJlcXVlc3QgcmF0ZSBpcyBsaW1pdGVkIG9ubHkgYnkgdGhlIGFjY291bnQncyByYXRlIGxpbWl0IHF1b3RhXG4gICAqL1xuICByZWFkb25seSByYXRlTGltaXQ/OiBudW1iZXI7XG59XG5cbi8qKlxuICogUHJvcGVydGllcyBmb3IgYW4gQXBwVGhlb3J5IFdlYiBGdW5jdGlvbi5cbiAqXG4gKiBBIFdlYiBGdW5jdGlvbiBpcyBhIExhbWJkYSBmdW5jdGlvbiB0aGF0IHNlcnZlcyBIVFRQIGRpcmVjdGx5OiB0aGUgYXBwbGljYXRpb24gc3RhcnRzIGl0cyBvd25cbiAqIEhUVFAgc2VydmVyIGFuZCBvbmUgZXhlY3V0aW9uIGVudmlyb25tZW50IGFuc3dlcnMgbWFueSBjb25jdXJyZW50IHJlcXVlc3RzLiBUaGF0IGlzIGEgZGlmZmVyZW50XG4gKiBleGVjdXRpb24gbW9kZWwgZnJvbSB0aGUgcmVxdWVzdC9yZXNwb25zZSBydW50aW1lIGluIGBydW50aW1lL2AsIGFuZCB0aGlzIGNvbnN0cnVjdCBjb21wb3NlcyB0aGVcbiAqIGRlcGxveW1lbnQgZm9yIGl0LlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVdlYkZ1bmN0aW9uUHJvcHMge1xuICAvKipcbiAgICogVGhlIGRlcGxveW1lbnQgcGFja2FnZTogYSBkaXJlY3RvcnkgdG8gYXNzZXQsIG9yIGEgYnVja2V0IG9iamVjdCBob2xkaW5nIHRoZSBhcHBsaWNhdGlvbi5cbiAgICovXG4gIHJlYWRvbmx5IGNvZGU6IGxhbWJkYS5XZWJGdW5jdGlvbkNvZGU7XG5cbiAgLyoqXG4gICAqIFRoZSBtYW5hZ2VkIHJ1bnRpbWUgdGhlIHJldmlzaW9uIHJ1bnMuXG4gICAqXG4gICAqIE9ubHkgYG5vZGVqczI0LnhgIGFuZCBgbm9kZWpzMjYueGAgYXJlIGFjY2VwdGVkOyBhbnkgb3RoZXIgcnVudGltZSBpcyByZWZ1c2VkIGF0IHN5bnRoZXNpcy5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gYSBydW50aW1lIGlzIHJlcXVpcmVkXG4gICAqL1xuICByZWFkb25seSBydW50aW1lOiBsYW1iZGEuV2ViRnVuY3Rpb25SdW50aW1lO1xuXG4gIC8qKlxuICAgKiBUaGUgZW50cnkgZmlsZSB0aGUgcnVudGltZSBsb2FkcywgcmVsYXRpdmUgdG8gdGhlIHJvb3Qgb2YgdGhlIGRlcGxveW1lbnQgcGFja2FnZS5cbiAgICpcbiAgICogT25seSBzdXBwb3J0ZWQgZm9yIE5vZGUuanMgcnVudGltZXMuIFdoZW4gc2V0LCBpdCBpcyBwYXNzZWQgdG8gdGhlIHJ1bnRpbWUgdGhyb3VnaFxuICAgKiBgQVdTX0xBTUJEQV9OT0RFSlNfRU5UUllQT0lOVGA7IGRvIG5vdCBhbHNvIHNldCB0aGF0IHZhcmlhYmxlIGluIGBlbnZpcm9ubWVudGAuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHRoZSBydW50aW1lJ3MgZGVmYXVsdCBlbnRyeSBwb2ludCwgYGluZGV4LmpzYFxuICAgKi9cbiAgcmVhZG9ubHkgZW50cnlQb2ludD86IHN0cmluZztcblxuICAvKipcbiAgICogRW52aXJvbm1lbnQgdmFyaWFibGVzIGZvciB0aGUgcmV2aXNpb24uXG4gICAqXG4gICAqIGBBV1NfTEFNQkRBX0hUVFBfRU5EUE9JTlRgIGlzIHNldCBieSB0aGUgTGFtYmRhIHNlcnZpY2UgYW5kIG11c3Qgbm90IGJlIHNldCBoZXJlOiB0aGVcbiAgICogYXBwbGljYXRpb24gcmVhZHMgaXQgdG8gbGVhcm4gd2hlcmUgdG8gbGlzdGVuLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBubyBlbnZpcm9ubWVudCB2YXJpYWJsZXNcbiAgICovXG4gIHJlYWRvbmx5IGVudmlyb25tZW50PzogeyBba2V5OiBzdHJpbmddOiBzdHJpbmcgfTtcblxuICAvKipcbiAgICogVGhlIHRpbWVvdXQgb2Ygb25lIHJlcXVlc3QsIGluIHNlY29uZHMuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIHRoZSBzZXJ2aWNlIGRlZmF1bHQgb2YgMzAgc2Vjb25kc1xuICAgKi9cbiAgcmVhZG9ubHkgdGltZW91dD86IER1cmF0aW9uO1xuXG4gIC8qKlxuICAgKiBUaGUgbWF4aW11bSBudW1iZXIgb2YgY29uY3VycmVudCByZXF1ZXN0cyBvbmUgZXhlY3V0aW9uIGVudmlyb25tZW50IGFuc3dlcnMuXG4gICAqXG4gICAqIE11c3QgYmUgYW4gaW50ZWdlciBiZXR3ZWVuIDEgYW5kIDEyOC5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gdGhlIHNlcnZpY2UgZGVmYXVsdCBvZiA2NFxuICAgKi9cbiAgcmVhZG9ubHkgbWF4Q29uY3VycmVuY3lQZXJFbnZpcm9ubWVudD86IG51bWJlcjtcblxuICAvKipcbiAgICogQSBkZXNjcmlwdGlvbiBvZiB0aGUgcmV2aXNpb24uXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIG5vIGRlc2NyaXB0aW9uXG4gICAqL1xuICByZWFkb25seSBkZXNjcmlwdGlvbj86IHN0cmluZztcblxuICAvKipcbiAgICogV2hvIGF1dGhvcml6ZXMgcmVxdWVzdHMgdG8gdGhlIGVuZHBvaW50LlxuICAgKlxuICAgKiBgSUFNX0FVVEhgIGlzIHRoZSBkZWZhdWx0OiB0aGUgZW5kcG9pbnQgaXMgbm90IHB1YmxpYyBhbmQgTGFtYmRhIGF1dGhvcml6ZXMgZXZlcnkgcmVxdWVzdFxuICAgKiBhZ2FpbnN0IElBTS4gYEFQUExJQ0FUSU9OX01BTkFHRURgIG1ha2VzIHRoZSBlbmRwb2ludCBwdWJsaWMgYW5kIGxlYXZlcyBhdXRob3JpemF0aW9uIHRvIHRoZVxuICAgKiBhcHBsaWNhdGlvbiwgYW5kIGlzIHRoZXJlZm9yZSBuZXZlciBhIGRlZmF1bHQuXG4gICAqXG4gICAqIEBkZWZhdWx0IGxhbWJkYS5XZWJGdW5jdGlvbkF1dGhUeXBlLklBTV9BVVRIXG4gICAqL1xuICByZWFkb25seSBhdXRoVHlwZT86IGxhbWJkYS5XZWJGdW5jdGlvbkF1dGhUeXBlO1xuXG4gIC8qKlxuICAgKiBTZXR0aW5ncyBvZiB0aGUgZW5kcG9pbnQgdGhlIGZ1bmN0aW9uIHNlcnZlcyByZXF1ZXN0cyBvbi5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gYSBob21lLVJlZ2lvbiBlbmRwb2ludCBuYW1lZCBgcHJvZGBcbiAgICovXG4gIHJlYWRvbmx5IGVuZHBvaW50PzogQXBwVGhlb3J5V2ViRnVuY3Rpb25FbmRwb2ludFByb3BzO1xuXG4gIC8qKlxuICAgKiBUaGUgZXhlY3V0aW9uIHJvbGUuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIGEgbmV3IHJvbGUgd2l0aCBgQVdTTGFtYmRhQmFzaWNFeGVjdXRpb25Sb2xlYCBpcyBjcmVhdGVkXG4gICAqL1xuICByZWFkb25seSByb2xlPzogaWFtLklSb2xlO1xuXG4gIC8qKlxuICAgKiBUaGUgbG9nIGdyb3VwIHRoZSBmdW5jdGlvbiBzZW5kcyBpdHMgbG9ncyB0by5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIC0gYSBsb2cgZ3JvdXAgaXMgY3JlYXRlZCBhbmQgcmV0YWluZWQgd2hlbiB0aGUgc3RhY2sgaXMgZGVsZXRlZFxuICAgKi9cbiAgcmVhZG9ubHkgbG9nR3JvdXA/OiBsb2dzLklMb2dHcm91cDtcblxuICAvKipcbiAgICogVGhlIG1pbmltdW0gbG9nIGxldmVsIG9mIGFwcGxpY2F0aW9uIGxvZ3MuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAtIG5vIGFwcGxpY2F0aW9uIGxvZyBsZXZlbCBmaWx0ZXJpbmdcbiAgICovXG4gIHJlYWRvbmx5IGFwcGxpY2F0aW9uTG9nTGV2ZWw/OiBsYW1iZGEuQXBwbGljYXRpb25Mb2dMZXZlbDtcblxuICAvKipcbiAgICogVGhlIG1pbmltdW0gbG9nIGxldmVsIG9mIHN5c3RlbSBsb2dzLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSBubyBzeXN0ZW0gbG9nIGxldmVsIGZpbHRlcmluZ1xuICAgKi9cbiAgcmVhZG9ubHkgc3lzdGVtTG9nTGV2ZWw/OiBsYW1iZGEuU3lzdGVtTG9nTGV2ZWw7XG5cbiAgLyoqXG4gICAqIFRoZSBQeXRob24gYXBwbGljYXRpb24gYSBgcHl0aG9uMy4xNWAgV2ViIEZ1bmN0aW9uIHNlcnZlcy5cbiAgICpcbiAgICogUmVxdWlyZWQgd2l0aCBhIFB5dGhvbiBydW50aW1lLCBhbmQgcmVmdXNlZCB3aXRoIGEgTm9kZS5qcyBydW50aW1lOiBhIE5vZGUuanMgV2ViIEZ1bmN0aW9uXG4gICAqIHN0YXJ0cyBpdHMgb3duIEhUVFAgc2VydmVyIGFuZCBuYW1lcyBpdHMgZW50cnkgZmlsZSB0aHJvdWdoIGBlbnRyeVBvaW50YCBpbnN0ZWFkLlxuICAgKlxuICAgKiBgcHl0aG9uMy4xNWAgaXMgYW4gdXBzdHJlYW0gcHVibGljIHByZXZpZXc6IG5vdCBjb3ZlcmVkIGJ5IHRoZSBMYW1iZGEgU0xBIG9yIFRlY2huaWNhbFxuICAgKiBTdXBwb3J0LCBhbmQgbm90IGZvciBwcm9kdWN0aW9uLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgLSB0aGUgcnVudGltZSBpcyBub3QgUHl0aG9uXG4gICAqL1xuICByZWFkb25seSBweXRob25BcHA/OiBBcHBUaGVvcnlQeXRob25BcHBQcm9wcztcbn1cblxuLyoqXG4gKiBUaGUgdmFsdWUgYSBQeXRob24gV2ViIEZ1bmN0aW9uJ3MgZW50cnkgcG9pbnQgdGFrZXM6IGBpbnRlcmZhY2U6bW9kdWxlOmNhbGxhYmxlYC5cbiAqXG4gKiBUaGUgaW50ZXJmYWNlIHByZWZpeCBpcyBhbHdheXMgd3JpdHRlbiwgc28gdGhlIHJ1bnRpbWUgc2VydmVzIHRoZSBkZWNsYXJlZCBpbnRlcmZhY2UgaW5zdGVhZCBvZlxuICogZGV0ZWN0aW5nIG9uZS4gRXZlcnkgZmllbGQgaXMgY2hlY2tlZCBoZXJlIGJlY2F1c2UgdGhlIHJ1bnRpbWUgb25seSByZXBvcnRzIGEgYmFkIGVudHJ5IHBvaW50XG4gKiB3aGVuIHRoZSBmdW5jdGlvbiBzdGFydHMsIHdoaWNoIGlzIGFmdGVyIHRoZSBkZXBsb3ltZW50LlxuICovXG5mdW5jdGlvbiBweXRob25FbnRyeVBvaW50KGFwcDogQXBwVGhlb3J5UHl0aG9uQXBwUHJvcHMpOiBzdHJpbmcge1xuICBjb25zdCBtb2R1bGUgPSBTdHJpbmcoYXBwLm1vZHVsZSA/PyBcIlwiKS50cmltKCk7XG4gIGNvbnN0IGNhbGxhYmxlID0gU3RyaW5nKGFwcC5jYWxsYWJsZSA/PyBcImFwcFwiKS50cmltKCk7XG4gIGlmICghbW9kdWxlKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5V2ViRnVuY3Rpb24gcmVxdWlyZXMgcHl0aG9uQXBwLm1vZHVsZTsgaXQgaXMgdGhlIG1vZHVsZSB0aGF0IGhvbGRzIHRoZSBjYWxsYWJsZVwiKTtcbiAgfVxuICBpZiAobW9kdWxlLmluY2x1ZGVzKFwiOlwiKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlXZWJGdW5jdGlvbiBkb2VzIG5vdCBhY2NlcHQgXCIke2FwcC5tb2R1bGV9XCIgYXMgcHl0aG9uQXBwLm1vZHVsZTsgZ2l2ZSB0aGUgbW9kdWxlIG5hbWUgb25seSwgYCArXG4gICAgICAgIFwid2l0aG91dCB0aGUgY2FsbGFibGUgb3IgYW4gaW50ZXJmYWNlIHByZWZpeFwiLFxuICAgICk7XG4gIH1cbiAgaWYgKCFjYWxsYWJsZSB8fCBjYWxsYWJsZS5pbmNsdWRlcyhcIjpcIikpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5V2ViRnVuY3Rpb24gZG9lcyBub3QgYWNjZXB0IFwiJHthcHAuY2FsbGFibGV9XCIgYXMgcHl0aG9uQXBwLmNhbGxhYmxlOyBgICtcbiAgICAgICAgXCJnaXZlIHRoZSBjYWxsYWJsZSBuYW1lIG9ubHksIHdpdGhvdXQgdGhlIG1vZHVsZSBvciBhbiBpbnRlcmZhY2UgcHJlZml4XCIsXG4gICAgKTtcbiAgfVxuICBjb25zdCBpZmFjZSA9IGFwcC5pbnRlcmZhY2U7XG4gIGlmIChpZmFjZSAhPT0gQXBwVGhlb3J5UHl0aG9uSW50ZXJmYWNlLkFTR0kgJiYgaWZhY2UgIT09IEFwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5XU0dJKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGRvZXMgbm90IGFjY2VwdCBcIiR7U3RyaW5nKGlmYWNlKX1cIiBhcyBweXRob25BcHAuaW50ZXJmYWNlOyBgICtcbiAgICAgICAgYHVzZSAke0FwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5BU0dJfSBvciAke0FwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5XU0dJfWAsXG4gICAgKTtcbiAgfVxuICByZXR1cm4gYCR7aWZhY2V9OiR7bW9kdWxlfToke2NhbGxhYmxlfWA7XG59XG5cbi8qKlxuICogQSBMYW1iZGEgV2ViIEZ1bmN0aW9uOiBhIGZ1bmN0aW9uIHRoYXQgc2VydmVzIEhUVFAgdGhyb3VnaCBpdHMgb3duIGVuZHBvaW50LlxuICpcbiAqIE9uZSBjb21wb3NpdGlvbiBjcmVhdGVzIHRoZSBmdW5jdGlvbiwgaXRzIGZpcnN0IHJldmlzaW9uLCBhbmQgdGhlIGVuZHBvaW50IGl0IGFuc3dlcnMgb24sIHdpdGhcbiAqIGFuIGVuZHBvaW50IHRoYXQgZGVmYXVsdHMgdG8gYElhbUF1dGhgIHNvIGEgZnVuY3Rpb24gaXMgbmV2ZXIgcHVibGljIGJ5IGFjY2lkZW50LiBIb3cgdGhlXG4gKiBhcHBsaWNhdGlvbiBzZXJ2ZXMgSFRUUCBpcyBkZWNpZGVkIGJ5IGl0cyBydW50aW1lOlxuICpcbiAqIC0gKipOb2RlLmpzKiogKGBub2RlanMyNC54YCwgYG5vZGVqczI2LnhgKSDigJQgdGhlIGFwcGxpY2F0aW9uIHN0YXJ0cyBpdHMgb3duIEhUVFAgc2VydmVyIGFuZCByZWFkc1xuICogICBgQVdTX0xBTUJEQV9IVFRQX0VORFBPSU5UYCBmb3IgdGhlIGFkZHJlc3MgdG8gbGlzdGVuIG9uLiBgZW50cnlQb2ludGAgbmFtZXMgdGhlIGVudHJ5IGZpbGUuXG4gKiAtICoqUHl0aG9uKiogKGBweXRob24zLjE1YCwgdXBzdHJlYW0gcHVibGljIHByZXZpZXcpIOKAlCBMYW1iZGEgbWFuYWdlcyB0aGUgSFRUUCBzZXJ2ZXIgYW5kIHBhc3Nlc1xuICogICBlYWNoIHJlcXVlc3QgdG8gYW4gQVNHSSBvciBXU0dJIGFwcGxpY2F0aW9uLiBgcHl0aG9uQXBwYCBuYW1lcyB0aGUgbW9kdWxlLCB0aGUgY2FsbGFibGUgYW5kIHRoZVxuICogICBpbnRlcmZhY2U7IHRoZSBjb25zdHJ1Y3Qgd3JpdGVzIHRoZSBlbnRyeSBwb2ludCwgYW5kIG5vIGVudmlyb25tZW50IHZhcmlhYmxlIGRlY2lkZXMgaXQuXG4gKlxuICogVGhlcmUgaXMgbm8gYWRhcHRlciBhbmQgbm8gc2Vjb25kIGVudHJ5IHBvaW50IGVpdGhlciB3YXk6IGBydW50aW1lL2Agc2VydmVzIHJlcXVlc3QvcmVzcG9uc2VcbiAqIExhbWJkYSBldmVudHMsIGFuZCB0aGlzIGNvbnN0cnVjdCBjb21wb3NlcyB0aGUgZnVuY3Rpb24gdGhhdCBzZXJ2ZXMgSFRUUCBkaXJlY3RseS5cbiAqXG4gKiBBIHN1cGVyc2VkZWQgcmV2aXNpb24gaXMga2VwdDogYSBjb2RlIG9yIGNvbmZpZ3VyYXRpb24gY2hhbmdlIHJlcGxhY2VzIHRoZSByZXZpc2lvbiByZXNvdXJjZSwgYW5kXG4gKiBhIHJlcGxhY2VkIHJldmlzaW9uIHRoZSBlbmRwb2ludCBzdGlsbCByb3V0ZXMgd2VpZ2h0IHRvIGNhbm5vdCBiZSBkZWxldGVkLCBzbyB0aGUgY29uc3RydWN0XG4gKiByZXRhaW5zIGl0IGluc3RlYWQgb2Ygc2NoZWR1bGluZyBpdHMgZGVsZXRpb24uIERlbGV0aW5nIHRoZSBmdW5jdGlvbiByZW1vdmVzIGl0cyByZXZpc2lvbnMgd2l0aFxuICogaXQsIHdoaWNoIGlzIHRoZSByZW1vdmFsIHBhdGguIGByZXZpc2lvbklkYCBkb2N1bWVudHMgdGhlIHNwbGl0IGFuZCByb2xsYmFjayB3b3JrZmxvdy5cbiAqXG4gKiBAZXhhbXBsZVxuICogLy8gQSBOb2RlLmpzIGFwcGxpY2F0aW9uOiBhIHBhZ2UgYW5kIGEgc3RyZWFtZWQgcmVzcG9uc2UsIG9uIGFuIElBTS1hdXRob3JpemVkIGVuZHBvaW50XG4gKiBjb25zdCBhcHAgPSBuZXcgQXBwVGhlb3J5V2ViRnVuY3Rpb24oc3RhY2ssICdXZWInLCB7XG4gKiAgIGNvZGU6IGxhbWJkYS5XZWJGdW5jdGlvbkNvZGUuZnJvbUFzc2V0VG9NYW5hZ2VkQnVja2V0KCdhcHAnKSxcbiAqICAgcnVudGltZTogbGFtYmRhLldlYkZ1bmN0aW9uUnVudGltZS5OT0RFSlNfMjRfWCxcbiAqICAgZW50cnlQb2ludDogJ3NlcnZlci5tanMnLFxuICogfSk7XG4gKiAvLyBhcHAuZG9tYWluTmFtZSBpcyB0aGUgZW5kcG9pbnQgdG8gcmVxdWVzdCwgYW5kIGFwcC5lbmRwb2ludC5ncmFudHMgYXV0aG9yaXplcyBjYWxsZXJzLlxuICpcbiAqIEBleGFtcGxlXG4gKiAvLyBBIFB5dGhvbiBBU0dJIGFwcGxpY2F0aW9uIChgYXBwdGhlb3J5LkFTR0lBcHBgIGluIG1haW4ucHkpLCBvbiBhbiBJQU0tYXV0aG9yaXplZCBlbmRwb2ludFxuICogY29uc3QgcHl0aG9uQXBwID0gbmV3IEFwcFRoZW9yeVdlYkZ1bmN0aW9uKHN0YWNrLCAnUHl0aG9uV2ViJywge1xuICogICBjb2RlOiBsYW1iZGEuV2ViRnVuY3Rpb25Db2RlLmZyb21Bc3NldFRvTWFuYWdlZEJ1Y2tldCgnYXBwJyksXG4gKiAgIHJ1bnRpbWU6IGxhbWJkYS5XZWJGdW5jdGlvblJ1bnRpbWUub2YoJ3B5dGhvbjMuMTUnKSxcbiAqICAgcHl0aG9uQXBwOiB7IG1vZHVsZTogJ21haW4nLCBpbnRlcmZhY2U6IEFwcFRoZW9yeVB5dGhvbkludGVyZmFjZS5BU0dJIH0sXG4gKiB9KTtcbiAqL1xuZXhwb3J0IGNsYXNzIEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqXG4gICAqIFRoZSBXZWIgRnVuY3Rpb24sIGl0cyByZXZpc2lvbiwgYW5kIHRoZSBlbmRwb2ludCBpdCBjcmVhdGVzLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHdlYkZ1bmN0aW9uOiBsYW1iZGEuV2ViRnVuY3Rpb247XG5cbiAgLyoqXG4gICAqIFRoZSBlbmRwb2ludCByZXF1ZXN0cyByZWFjaCwgYW5kIHRoZSBncmFudHMgdGhhdCBhdXRob3JpemUgdGhlbS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBlbmRwb2ludDogbGFtYmRhLldlYkZ1bmN0aW9uRW5kcG9pbnQ7XG5cbiAgLyoqXG4gICAqIFRoZSBkb21haW4gbmFtZSB0byBzZW5kIHJlcXVlc3RzIHRvLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGRvbWFpbk5hbWU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIEFSTiBvZiB0aGUgZnVuY3Rpb24uXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgd2ViRnVuY3Rpb25Bcm46IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIElEIG9mIHRoZSByZXZpc2lvbiB0aGlzIGNvbnN0cnVjdCBjcmVhdGVkLlxuICAgKlxuICAgKiBUaGlzIGlzIHRoZSByZXZpc2lvbiB0aGUgZW5kcG9pbnQgc2VuZHMgYWxsIG9mIGl0cyB0cmFmZmljIHRvLiBUaGUgdmFsdWUgaXMgcmVzb2x2ZWQgYnlcbiAgICogQ2xvdWRGb3JtYXRpb24gYXQgZGVwbG95IHRpbWUsIHNvIGEgd2VpZ2h0ZWQgc3BsaXQgb3IgYSBsYXRlciByb2xsYmFjayBhZGRyZXNzZXMgYSByZXZpc2lvbiBieVxuICAgKiB0aGUgSUQgYW4gZWFybGllciBkZXBsb3kgcHJvZHVjZWQuIFB1Ymxpc2ggdGhpcyBvbmUgYXMgYW4gb3V0cHV0IGFuZCByZWFkIGl0IGJhY2sgYWZ0ZXIgdGhlXG4gICAqIGRlcGxveTpcbiAgICpcbiAgICogYGBgdHNcbiAgICogbmV3IENmbk91dHB1dCh0aGlzLCAnUmV2aXNpb25JZCcsIHsgdmFsdWU6IHdlYi5yZXZpc2lvbklkIH0pO1xuICAgKiBgYGBcbiAgICpcbiAgICogYGV4YW1wbGVzL2Nkay93ZWItZnVuY3Rpb25gIGRvZXMgZXhhY3RseSB0aGF0IChgUHJpdmF0ZVJldmlzaW9uSWRgKSwgYW5kIHRoZSBkZXBsb3llZCB2YWx1ZSBpc1xuICAgKiB3aGF0IGBlbmRwb2ludC5yZXNvdXJjZS5yZXZpc2lvbldlaWdodHNgIHRha2VzIGFzIHRoZSBwcmlvciByZXZpc2lvbidzIElELiBUbyBzaGlmdCB0cmFmZmljLFxuICAgKiBzZXQgdGhhdCBMMSBwcm9wZXJ0eTogdGhlIGBXZWJGdW5jdGlvblRyYWZmaWNgIGhlbHBlciBvbmx5IGV4cHJlc3NlcyBgc2luZ2xlKHJldmlzaW9uSWQpYCwgc28gYVxuICAgKiB3ZWlnaHRlZCBzcGxpdCBpcyB0aGUgZG9jdW1lbnRlZCBMMSBlc2NhcGUgaGF0Y2guXG4gICAqXG4gICAqIEEgcmV2aXNpb24gdGhpcyBjb25zdHJ1Y3Qgc3VwZXJzZWRlcyBpcyBrZXB0IHJhdGhlciB0aGFuIGRlbGV0ZWQsIGJlY2F1c2UgdGhlIGVuZHBvaW50IG1heVxuICAgKiBzdGlsbCByb3V0ZSB3ZWlnaHQgdG8gaXQ6IHRoZSByZXZpc2lvbiByZXNvdXJjZSBpcyByZXRhaW5lZCB3aGVuIGEgY29kZSBvciBjb25maWd1cmF0aW9uIGNoYW5nZVxuICAgKiByZXBsYWNlcyBpdCwgc28gYSBzcGxpdCBvciByb2xsYmFjayB0YXJnZXQgc3RheXMgYWxpdmUgdGhyb3VnaCB0aGUgZGVwbG95IHRoYXQgc3VwZXJzZWRlZCBpdC5cbiAgICogRGVsZXRpbmcgdGhlIGZ1bmN0aW9uIGlzIGhvdyBpdHMgcmV2aXNpb25zIGFyZSByZW1vdmVkIOKAlCB0aGUgc2VydmljZSByZW1vdmVzIHRoZW0gd2l0aCBpdC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSByZXZpc2lvbklkOiBzdHJpbmc7XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeVdlYkZ1bmN0aW9uUHJvcHMpIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgY29uc3QgcnVudGltZU5hbWUgPSBwcm9wcy5ydW50aW1lLm5hbWU7XG4gICAgaWYgKCFPYmplY3QuaGFzT3duKFNVUFBPUlRFRF9SVU5USU1FUywgcnVudGltZU5hbWUpKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlXZWJGdW5jdGlvbiBkb2VzIG5vdCBzdXBwb3J0IHJ1bnRpbWUgXCIke3J1bnRpbWVOYW1lfVwiOyBgICtcbiAgICAgICAgICBgc3VwcG9ydGVkIHJ1bnRpbWVzIGFyZSAke09iamVjdC5rZXlzKFNVUFBPUlRFRF9SVU5USU1FUykuam9pbihcIiwgXCIpfWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAocnVudGltZU5hbWUuc3RhcnRzV2l0aChcInB5dGhvblwiKSAmJiBwcm9wcy5lbnRyeVBvaW50ICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeVdlYkZ1bmN0aW9uIGRvZXMgbm90IGFjY2VwdCBlbnRyeVBvaW50IHdpdGggXCIke3J1bnRpbWVOYW1lfVwiOiBhIFB5dGhvbiBXZWIgRnVuY3Rpb24gYCArXG4gICAgICAgICAgXCJzZXJ2ZXMgYW4gQVNHSSBvciBXU0dJIGFwcGxpY2F0aW9uIG5hbWVkIGJ5IHB5dGhvbkFwcCwgbm90IGFuIGVudHJ5IGZpbGVcIixcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChydW50aW1lTmFtZS5zdGFydHNXaXRoKFwicHl0aG9uXCIpICYmIHByb3BzLnB5dGhvbkFwcCA9PT0gdW5kZWZpbmVkKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlXZWJGdW5jdGlvbiByZXF1aXJlcyBweXRob25BcHAgd2l0aCBcIiR7cnVudGltZU5hbWV9XCI6IGEgUHl0aG9uIFdlYiBGdW5jdGlvbiBzZXJ2ZXMgYW4gYCArXG4gICAgICAgICAgXCJBU0dJIG9yIFdTR0kgYXBwbGljYXRpb24sIGFuZCBweXRob25BcHAgbmFtZXMgaXRzIG1vZHVsZSwgY2FsbGFibGUgYW5kIGludGVyZmFjZVwiLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKCFydW50aW1lTmFtZS5zdGFydHNXaXRoKFwicHl0aG9uXCIpICYmIHByb3BzLnB5dGhvbkFwcCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlXZWJGdW5jdGlvbiBkb2VzIG5vdCBhY2NlcHQgcHl0aG9uQXBwIHdpdGggXCIke3J1bnRpbWVOYW1lfVwiOiBvbmx5IGEgUHl0aG9uIFdlYiBgICtcbiAgICAgICAgICBcIkZ1bmN0aW9uIHNlcnZlcyBhbiBBU0dJIG9yIFdTR0kgYXBwbGljYXRpb247IGEgTm9kZS5qcyBvbmUgc3RhcnRzIGl0cyBvd24gSFRUUCBzZXJ2ZXIgYW5kIFwiICtcbiAgICAgICAgICBcIm5hbWVzIGl0IHdpdGggZW50cnlQb2ludFwiLFxuICAgICAgKTtcbiAgICB9XG5cbiAgICBjb25zdCBlbnZpcm9ubWVudCA9IHByb3BzLmVudmlyb25tZW50ID8/IHt9O1xuICAgIGZvciAoY29uc3QgW25hbWUsIHJlYXNvbl0gb2YgT2JqZWN0LmVudHJpZXMoUkVTRVJWRURfRU5WSVJPTk1FTlQpKSB7XG4gICAgICBpZiAoT2JqZWN0Lmhhc093bihlbnZpcm9ubWVudCwgbmFtZSkpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgIGBBcHBUaGVvcnlXZWJGdW5jdGlvbiBkb2VzIG5vdCBhY2NlcHQgJHtuYW1lfSBpbiBwcm9wcy5lbnZpcm9ubWVudDsgJHtyZWFzb259YCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBjb25zdCBlbmRwb2ludFByb3BzID0gcHJvcHMuZW5kcG9pbnQgPz8ge307XG5cbiAgICBjb25zdCBjb21wb3NlZEVudmlyb25tZW50ID0geyAuLi5lbnZpcm9ubWVudCB9O1xuICAgIGlmIChwcm9wcy5weXRob25BcHAgIT09IHVuZGVmaW5lZCkge1xuICAgICAgY29tcG9zZWRFbnZpcm9ubWVudC5BV1NfTEFNQkRBX1BZVEhPTl9FTlRSWVBPSU5UID0gcHl0aG9uRW50cnlQb2ludChwcm9wcy5weXRob25BcHApO1xuICAgIH1cblxuICAgIHRoaXMud2ViRnVuY3Rpb24gPSBuZXcgbGFtYmRhLldlYkZ1bmN0aW9uKHRoaXMsIFwiRnVuY3Rpb25cIiwge1xuICAgICAgY29kZTogcHJvcHMuY29kZSxcbiAgICAgIHJ1bnRpbWU6IHByb3BzLnJ1bnRpbWUsXG4gICAgICBlbnRyeVBvaW50OiBwcm9wcy5lbnRyeVBvaW50LFxuICAgICAgZW52aXJvbm1lbnQ6IE9iamVjdC5rZXlzKGNvbXBvc2VkRW52aXJvbm1lbnQpLmxlbmd0aCA9PT0gMCA/IHVuZGVmaW5lZCA6IGNvbXBvc2VkRW52aXJvbm1lbnQsXG4gICAgICB0aW1lb3V0OiBwcm9wcy50aW1lb3V0LFxuICAgICAgbWF4Q29uY3VycmVuY3lQZXJFbnZpcm9ubWVudDogcHJvcHMubWF4Q29uY3VycmVuY3lQZXJFbnZpcm9ubWVudCxcbiAgICAgIHJldmlzaW9uRGVzY3JpcHRpb246IHByb3BzLmRlc2NyaXB0aW9uLFxuICAgICAgZGVmYXVsdEVuZHBvaW50QXV0aDogcHJvcHMuYXV0aFR5cGUgPz8gbGFtYmRhLldlYkZ1bmN0aW9uQXV0aFR5cGUuSUFNX0FVVEgsXG4gICAgICBkZWZhdWx0RW5kcG9pbnQ6IHtcbiAgICAgICAgZW5kcG9pbnROYW1lOiBlbmRwb2ludFByb3BzLmVuZHBvaW50TmFtZSxcbiAgICAgICAgZW5kcG9pbnREZXNjcmlwdGlvbjogZW5kcG9pbnRQcm9wcy5kZXNjcmlwdGlvbixcbiAgICAgICAgbWF4RW52aXJvbm1lbnRzOiBlbmRwb2ludFByb3BzLm1heEVudmlyb25tZW50cyxcbiAgICAgICAgcmF0ZUxpbWl0OiBlbmRwb2ludFByb3BzLnJhdGVMaW1pdCxcbiAgICAgIH0sXG4gICAgICByb2xlOiBwcm9wcy5yb2xlLFxuICAgICAgbG9nR3JvdXA6IHByb3BzLmxvZ0dyb3VwLFxuICAgICAgYXBwbGljYXRpb25Mb2dMZXZlbDogcHJvcHMuYXBwbGljYXRpb25Mb2dMZXZlbCxcbiAgICAgIHN5c3RlbUxvZ0xldmVsOiBwcm9wcy5zeXN0ZW1Mb2dMZXZlbCxcbiAgICB9KTtcblxuICAgIC8vIEEgY29kZSBvciBjb25maWd1cmF0aW9uIGNoYW5nZSByZXBsYWNlcyB0aGUgcmV2aXNpb24gcmVzb3VyY2UsIGFuZCBDbG91ZEZvcm1hdGlvbidzIGNsZWFudXBcbiAgICAvLyB3b3VsZCB0aGVuIGRlbGV0ZSB0aGUgcmV2aXNpb24gaXQgcmVwbGFjZWQuIERlbGV0aW5nIGEgcmV2aXNpb24gdGhlIGVuZHBvaW50IHN0aWxsIHJvdXRlc1xuICAgIC8vIHdlaWdodCB0byBmYWlscywgc28gdGhlIHVwZGF0ZSBzdGFsbHMgaW4gcmV0cmllcyBhbmQgdGhlbiBsZWF2ZXMgdGhhdCByZXZpc2lvbiBzZXJ2aW5nXG4gICAgLy8gdHJhZmZpYyBvdXRzaWRlIHRoZSBzdGFjay4gUmV0YWluIGl0IGluc3RlYWQ6IHRoZSBzdXBlcnNlZGVkIHJldmlzaW9uIHN0YXlzIGFsaXZlIGZvciBhcyBsb25nXG4gICAgLy8gYXMgYW55IHdlaWdodCBjYW4gYWRkcmVzcyBpdCwgdGhlIGRlcGxveSBjbGVhbnMgdXAgaW4gb25lIHBhc3MsIGFuZCB0aGUgc3RhY2sncyBkZWxldGlvbiBvZlxuICAgIC8vIHRoZSBmdW5jdGlvbiByZW1haW5zIHRoZSByZW1vdmFsIHBhdGgsIGJlY2F1c2UgdGhlIHNlcnZpY2UgcmVtb3ZlcyBhIGZ1bmN0aW9uJ3MgcmV2aXNpb25zXG4gICAgLy8gd2l0aCB0aGUgZnVuY3Rpb24gaXRzZWxmLlxuICAgIC8vXG4gICAgLy8gVGhpcyBpcyBkZWxpYmVyYXRlbHkgbm90IGEgcHJvcGVydHkuIEEgYHJlbW92YWxQb2xpY3lgIHRoYXQgY291bGQgYmUgc2V0IHRvIGBERVNUUk9ZYCB3b3VsZFxuICAgIC8vIHJlaW50cm9kdWNlIHRoZSBmYWlsdXJlIGl0IGV4aXN0cyB0byBwcmV2ZW50LCBhbmQgdGhlIGNvbnN0cnVjdCBjYW5ub3Qgc2VlIHdoaWNoIHJldmlzaW9ucyBhblxuICAgIC8vIGVuZHBvaW50J3Mgd2VpZ2h0cyBhZGRyZXNzLCBiZWNhdXNlIHRob3NlIGFyZSBhc3NpZ25lZCBvbiB0aGUgTDEgYWZ0ZXIgY29tcG9zaXRpb24uIFRoZXJlIGlzXG4gICAgLy8gbm8gc2Vjb25kIHJvdXRlIHRvIGRlbGV0aW5nIGEgc2luZ2xlIHJldmlzaW9uLlxuICAgIHRoaXMud2ViRnVuY3Rpb24ucmVzb3VyY2VSZXZpc2lvbi5hcHBseVJlbW92YWxQb2xpY3koUmVtb3ZhbFBvbGljeS5SRVRBSU4pO1xuXG4gICAgdGhpcy5lbmRwb2ludCA9IHRoaXMud2ViRnVuY3Rpb24uZW5kcG9pbnQ7XG4gICAgdGhpcy5kb21haW5OYW1lID0gdGhpcy5lbmRwb2ludC5kb21haW5OYW1lO1xuICAgIHRoaXMud2ViRnVuY3Rpb25Bcm4gPSB0aGlzLndlYkZ1bmN0aW9uLndlYkZ1bmN0aW9uQXJuO1xuICAgIHRoaXMucmV2aXNpb25JZCA9IHRoaXMud2ViRnVuY3Rpb24ucmV2aXNpb25JZDtcbiAgfVxufVxuIl19