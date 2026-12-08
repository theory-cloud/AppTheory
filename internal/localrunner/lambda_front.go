package localrunner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// The local Lambda Invoke endpoint.
//
// A custom-resource handler can invoke another function: a CDK trigger's
// provider calls `Lambda.Invoke` on the handler the trigger names, and an
// `Custom::AWS` resource can call Lambda too. The runner serves the documented
// invocation API on a loopback listener, injects it into every function as
// `AWS_ENDPOINT_URL_LAMBDA`, and dispatches the call to the target function's
// real container.
//
// A --shared-network run puts every co-resident run's containers on one
// network, so this endpoint is reachable from another run's function, and a
// run-scoped function alias is not an access control. The front therefore
// verifies the caller's SigV4 signature with the same canonicalization the STS
// and execute-api surfaces use, and refuses a credential this run did not
// issue, before anything is resolved or dispatched.
//
// The front also serves the read half of the same resource, because the
// documented invocation path is not the only API a caller a run dispatches to
// reaches. The CDK provider framework's outbound handler calls
// `Lambda.GetFunction` and waits for `Configuration.State` to read `Active`
// before it invokes the user function (`waitUntilFunctionActiveV2`), so a front
// that answered only `POST .../invocations` made every provider-framework
// custom resource time the waiter out. A real Lambda answers both, with the
// same credential, so both are served here behind the same verification and the
// same run scoping.
//
// https://docs.aws.amazon.com/lambda/latest/api/API_Invoke.html
// https://docs.aws.amazon.com/lambda/latest/api/API_GetFunction.html
// https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html

const (
	// lambdaInvokePathPrefix is the REST-JSON invocation path.
	lambdaInvokePathPrefix = "/2015-03-31/functions/"
	// lambdaInvokePathSuffix ends the path.
	lambdaInvokePathSuffix = "/invocations"
	// lambdaConfigurationPathSuffix is the GetFunctionConfiguration path.
	lambdaConfigurationPathSuffix = "/configuration"
	// lambdaEndpointEnv is the SDK endpoint variable the run injects. Every AWS
	// SDK resolves a service-specific endpoint variable of this form before the
	// global one:
	// https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html
	lambdaEndpointEnv = "AWS_ENDPOINT_URL_LAMBDA"
	// lambdaInvocationTypeHeader selects synchronous or asynchronous
	// invocation.
	// https://docs.aws.amazon.com/lambda/latest/api/API_Invoke.html
	lambdaInvocationTypeHeader = "X-Amz-Invocation-Type"
	// lambdaFunctionErrorHeader reports a handler error on a synchronous
	// invocation.
	lambdaFunctionErrorHeader       = "X-Amz-Function-Error"
	lambdaInvocationRequestResponse = "RequestResponse"
	lambdaInvocationEvent           = "Event"
	// lambdaInvokeService is the credential-scope service name an SDK client
	// signs a Lambda.Invoke call with. The front verifies the scope, so a
	// signature minted for another service is not a signature this endpoint
	// accepts.
	lambdaInvokeService = "lambda"
	// lambdaInvokeTimeout bounds one synchronous invocation.
	lambdaInvokeTimeout = 15 * time.Minute

	// lambdaInvalidSignature, lambdaUnrecognizedClient and lambdaAccessDenied
	// are the refusals the front answers an invocation it cannot attribute to
	// this run. They are the REST-JSON error types the AWS SDKs decode.
	lambdaInvalidSignature   = "InvalidSignatureException"
	lambdaUnrecognizedClient = "UnrecognizedClientException"
	lambdaAccessDenied       = "AccessDeniedException"
)

// lambdaControlRefusal is one named invocation-endpoint refusal: the status the
// front answers with and the error type the SDKs decode.
type lambdaControlRefusal struct {
	status  int
	kind    string
	message string
}

func (e *lambdaControlRefusal) Error() string { return e.kind + ": " + e.message }

// refuseLambda answers a control-front refusal: the named status and error type
// when the error is one of the front's own, and an access-denied 403 for anything
// else, so an unclassified failure is never a 200 and never leaks a stack.
func refuseLambda(writer http.ResponseWriter, err error) {
	var refusal *lambdaControlRefusal
	if errors.As(err, &refusal) {
		writeLambdaError(writer, refusal.status, refusal.kind, refusal.message)
		return
	}
	writeLambdaError(writer, http.StatusForbidden, lambdaAccessDenied, err.Error())
}

// lambdaInvokeFront serves the Lambda Invoke API for the run's functions.
type lambdaInvokeFront struct {
	runner *Runner
	// invokerFor resolves a function id to its running container. It is nil in
	// production, where the runner's own invoker set answers.
	invokerFor func(string) (Invoker, bool)
}

// invoker returns the container one function id is served by.
func (f *lambdaInvokeFront) invoker(functionID string) (Invoker, bool) {
	if f.invokerFor != nil {
		return f.invokerFor(functionID)
	}
	process, ok := f.runner.invokers[functionID]
	if !ok {
		return nil, false
	}
	return process, true
}

// startLambdaInvokeFront serves the invocation API through a control listener
// and returns the URL function containers reach it at.
func (r *Runner) startLambdaInvokeFront(ctx context.Context) (string, error) {
	front := &lambdaInvokeFront{runner: r}
	listeners, err := r.listenControl(ctx, "Lambda")
	if err != nil {
		return "", err
	}
	server := &http.Server{
		Handler:           front,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	r.servers = append(r.servers, server)
	serve := func(listener net.Listener) {
		go func() {
			if serveErr := server.Serve(listener); serveErr != nil &&
				!errors.Is(serveErr, http.ErrServerClosed) && !errors.Is(serveErr, net.ErrClosed) {
				r.logf("local Lambda endpoint stopped: %v", serveErr)
			}
		}()
	}
	serve(listeners.Loopback)
	if listeners.Gateway != nil {
		serve(listeners.Gateway)
	}
	containerURL := fmt.Sprintf("http://%s:%d", controlLeafName, listeners.Port)
	r.lambdaInvokeURL = containerURL
	r.logf("local Lambda endpoint for functions: %s", containerURL)
	return containerURL, nil
}

// authorize verifies one invocation's signature and the run that issued the
// credential it was signed with.
//
// The verification is the run's own: the credential must resolve in the IAM
// plane (so a caller cannot name an access key without holding its secret) and
// it must have been issued by this run. A co-resident run's function holds a
// real credential, so the signature alone answers "who signed this?", not
// "which run may invoke here?".
func (f *lambdaInvokeFront) authorize(request *http.Request, body []byte) error {
	principal, err := f.runner.verifyControlFrontSignature(request, body, lambdaInvokeService)
	if err != nil {
		var refusal *sigV4Error
		if errors.As(err, &refusal) {
			return &lambdaControlRefusal{http.StatusForbidden, lambdaInvalidSignature, refusal.reason}
		}
		return &lambdaControlRefusal{http.StatusForbidden, lambdaInvalidSignature, err.Error()}
	}
	record, ok := f.runner.controlCallerCredential(principal.AccessKeyID)
	if !ok {
		return &lambdaControlRefusal{http.StatusForbidden, lambdaUnrecognizedClient,
			fmt.Sprintf("the access key %s is not a credential this run issued, or it has expired", principal.AccessKeyID)}
	}
	if record.RunID != f.runner.runID {
		return &lambdaControlRefusal{http.StatusForbidden, lambdaAccessDenied,
			fmt.Sprintf("the access key %s was issued by another local run; this invocation endpoint serves run %q only",
				principal.AccessKeyID, f.runner.runID)}
	}
	return nil
}

// ServeHTTP dispatches one invocation or one function-configuration read.
//
// https://docs.aws.amazon.com/lambda/latest/api/API_Invoke.html
// https://docs.aws.amazon.com/lambda/latest/api/API_GetFunction.html
func (f *lambdaInvokeFront) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	switch request.Method {
	case http.MethodPost:
		f.serveInvocation(writer, request)
	case http.MethodGet:
		f.serveFunctionConfiguration(writer, request)
	default:
		writeLambdaError(writer, http.StatusMethodNotAllowed, "InvalidParameterValueException",
			"the local Lambda endpoint accepts POST "+lambdaInvokePathPrefix+"<function>/invocations "+
				"and GET "+lambdaInvokePathPrefix+"<function>[/configuration]")
	}
}

// serveInvocation dispatches one POST invocation.
func (f *lambdaInvokeFront) serveInvocation(writer http.ResponseWriter, request *http.Request) {
	// The payload is read once: the signature covers exactly these bytes, and a
	// refused caller reaches neither the function lookup nor the invoker.
	var payload []byte
	if request.Body != nil {
		raw, err := io.ReadAll(io.LimitReader(request.Body, maxRequestBody))
		if err != nil {
			writeLambdaError(writer, http.StatusBadRequest, "InvalidRequestContentException", err.Error())
			return
		}
		payload = raw
	}
	if err := f.authorize(request, payload); err != nil {
		refuseLambda(writer, err)
		return
	}
	name, ok := lambdaInvokeFunctionPath(request.URL.Path)
	if !ok {
		writeLambdaError(writer, http.StatusNotFound, "ResourceNotFoundException",
			"the local Lambda endpoint serves "+lambdaInvokePathPrefix+"<function name or ARN>"+lambdaInvokePathSuffix)
		return
	}
	functionID, ok := f.runner.functionByInvokeName(name)
	if !ok {
		writeLambdaError(writer, http.StatusNotFound, "ResourceNotFoundException",
			fmt.Sprintf("function not found: %s", name))
		return
	}
	invoker, ok := f.invoker(functionID)
	if !ok {
		writeLambdaError(writer, http.StatusServiceUnavailable, "ServiceException",
			fmt.Sprintf("function %s is not running", functionID))
		return
	}
	if len(payload) == 0 {
		payload = []byte("{}")
	}
	invocationType := request.Header.Get(lambdaInvocationTypeHeader)
	if invocationType == "" {
		invocationType = lambdaInvocationRequestResponse
	}
	switch invocationType {
	case lambdaInvocationRequestResponse:
		ctx, cancel := context.WithTimeout(request.Context(), lambdaInvokeTimeout)
		defer cancel()
		raw, invokeErr := invoker.Invoke(ctx, payload)
		if invokeErr != nil {
			writer.Header().Set(lambdaFunctionErrorHeader, "Unhandled")
			writeLambdaBody(writer, http.StatusOK, []byte(invokeErr.Error()))
			return
		}
		writeLambdaBody(writer, http.StatusOK, raw)
	case lambdaInvocationEvent:
		asyncCtx := context.WithoutCancel(request.Context())
		go func() {
			ctx, cancel := context.WithTimeout(asyncCtx, lambdaInvokeTimeout)
			defer cancel()
			if _, invokeErr := invoker.Invoke(ctx, payload); invokeErr != nil {
				f.runner.logf("local Lambda endpoint: asynchronous invocation of %s failed: %v", functionID, invokeErr)
			}
		}()
		writer.WriteHeader(http.StatusAccepted)
	default:
		writeLambdaError(writer, http.StatusBadRequest, "InvalidParameterValueException",
			fmt.Sprintf("InvocationType %q is not supported locally", invocationType))
	}
}

// lambdaInvokeFunctionPath extracts the function name or ARN from a path.
// serveFunctionConfiguration serves the read half of a function resource:
// `GetFunction` at `<function>` and `GetFunctionConfiguration` at
// `<function>/configuration`.
//
// The call is authorized exactly as an invocation is, and for the same reason:
// this endpoint is reachable from every co-resident run's containers under
// `--shared-network`. A caller this run did not credential is refused before
// any function is named, so the read path cannot become a cheaper way to
// enumerate another run's functions.
//
// The answer reports the two fields the documented waiters read. `State` is
// `Active` for a function this run has running, because that is the fact a
// waiter asks for and a container the runner could not reach is not an active
// function. `LastUpdateStatus` is `Successful` for the same reason: a local
// function is never mid-update.
func (f *lambdaInvokeFront) serveFunctionConfiguration(writer http.ResponseWriter, request *http.Request) {
	if err := f.authorize(request, nil); err != nil {
		refuseLambda(writer, err)
		return
	}
	name, ok := lambdaFunctionPath(request.URL.Path)
	if !ok {
		writeLambdaError(writer, http.StatusNotFound, "ResourceNotFoundException",
			"the local Lambda endpoint serves GET "+lambdaInvokePathPrefix+"<function name or ARN>[/configuration]")
		return
	}
	functionID, ok := f.runner.functionByInvokeName(name)
	if !ok {
		writeLambdaError(writer, http.StatusNotFound, "ResourceNotFoundException",
			fmt.Sprintf("function not found: %s", name))
		return
	}
	if _, ok := f.invoker(functionID); !ok {
		writeLambdaError(writer, http.StatusServiceUnavailable, "ServiceException",
			fmt.Sprintf("function %s is not running", functionID))
		return
	}
	configuration, err := f.functionConfiguration(functionID, name)
	if err != nil {
		writeLambdaError(writer, http.StatusServiceUnavailable, "ServiceException", err.Error())
		return
	}
	encoded, err := json.Marshal(map[string]any{"Configuration": configuration})
	if err != nil {
		writeLambdaError(writer, http.StatusInternalServerError, "ServiceException", err.Error())
		return
	}
	writeLambdaBody(writer, http.StatusOK, encoded)
}

// functionConfiguration builds the documented FunctionConfiguration fields a
// readiness waiter reads, from the run's own spec. It never invents a name: an
// unresolvable function is an error, not a synthesized record.
func (f *lambdaInvokeFront) functionConfiguration(functionID, requested string) (map[string]any, error) {
	spec := f.runner.CurrentSpec()
	if spec == nil {
		return nil, fmt.Errorf("the run has no assembled spec")
	}
	for _, function := range spec.Functions {
		if function.LogicalID != functionID {
			continue
		}
		deployed := requested
		if resource, ok := spec.resource(function.Stack, baseLogicalID(function)); ok {
			if name, err := resourceName(resource); err == nil && name != "" {
				deployed = name
			}
		}
		configuration := map[string]any{
			"FunctionName":     deployed,
			"State":            "Active",
			"LastUpdateStatus": "Successful",
		}
		if function.Runtime != "" {
			configuration["Runtime"] = function.Runtime
		}
		if function.MemoryMB > 0 {
			configuration["MemorySize"] = function.MemoryMB
		}
		if function.Timeout > 0 {
			configuration["Timeout"] = function.Timeout
		}
		configuration["FunctionArn"] = "arn:aws:lambda:" + LocalRegion + ":" + LocalAccountID + ":function:" + deployed
		return configuration, nil
	}
	return nil, fmt.Errorf("function %s is not in the run's spec", functionID)
}

// lambdaFunctionPath resolves the function name or ARN a GetFunction or
// GetFunctionConfiguration call names. It accepts only the two documented
// shapes, so a sub-resource this front does not serve is a 404 rather than a
// silently different function.
func lambdaFunctionPath(path string) (string, bool) {
	trimmed := strings.TrimPrefix(path, lambdaInvokePathPrefix)
	if trimmed == path || trimmed == "" {
		return "", false
	}
	trimmed = strings.TrimSuffix(trimmed, lambdaConfigurationPathSuffix)
	if trimmed == "" || strings.Contains(trimmed, "/") {
		return "", false
	}
	decoded, err := url.PathUnescape(trimmed)
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(decoded), true
}

// lambdaInvokeFunctionPath resolves the function name or ARN an invocation
// names.
func lambdaInvokeFunctionPath(path string) (string, bool) {
	trimmed := strings.TrimPrefix(path, lambdaInvokePathPrefix)
	if trimmed == path || !strings.HasSuffix(trimmed, lambdaInvokePathSuffix) {
		return "", false
	}
	name := strings.TrimSuffix(trimmed, lambdaInvokePathSuffix)
	if name == "" {
		return "", false
	}
	decoded, err := url.PathUnescape(name)
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(decoded), true
}

// functionByInvokeName resolves the name or ARN a caller passed to the local
// function id, comparing the deployed name against every local function name.
func (r *Runner) functionByInvokeName(name string) (string, bool) {
	wanted := name
	if strings.HasPrefix(name, "arn:") {
		// arn:<partition>:lambda:<region>:<account>:function:<name>[:version]
		if index := strings.Index(name, ":function:"); index >= 0 {
			wanted = name[index+len(":function:"):]
			if slash := strings.Index(wanted, ":"); slash >= 0 {
				wanted = wanted[:slash]
			}
		}
	}
	spec := r.CurrentSpec()
	if spec == nil {
		return "", false
	}
	for _, function := range spec.Functions {
		resource, ok := spec.resource(function.Stack, baseLogicalID(function))
		if !ok {
			continue
		}
		deployed, err := resourceName(resource)
		if err != nil {
			continue
		}
		if deployed == wanted {
			return function.LogicalID, true
		}
	}
	return "", false
}

// writeLambdaBody writes a synchronous invocation's payload.
func writeLambdaBody(writer http.ResponseWriter, status int, body []byte) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)
	_, _ = writer.Write(body) //nolint:errcheck // the response is committed
}

// writeLambdaError writes the REST-JSON error shape.
func writeLambdaError(writer http.ResponseWriter, status int, kind, message string) {
	writer.Header().Set("Content-Type", "application/json")
	writer.Header().Set("X-Amzn-ErrorType", kind)
	writer.WriteHeader(status)
	// The message quotes runner-owned text only, and the body is JSON so the
	// encoder escapes it.
	encoded, err := json.Marshal(map[string]string{"Type": kind, "message": message})
	if err != nil {
		encoded = []byte(`{"Type":"ServiceException"}`)
	}
	_, _ = writer.Write(encoded) //nolint:errcheck,gosec // JSON-encoded runner-owned text, not HTML
}
