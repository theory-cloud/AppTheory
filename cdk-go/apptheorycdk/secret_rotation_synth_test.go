package apptheorycdk

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aws/aws-cdk-go/awscdk/v2"
	"github.com/aws/aws-cdk-go/awscdk/v2/awsiam"
	"github.com/aws/aws-cdk-go/awscdk/v2/awskms"
	"github.com/aws/aws-cdk-go/awscdk/v2/awslambda"
	"github.com/aws/aws-cdk-go/awscdk/v2/awssecretsmanager"
	"github.com/aws/jsii-runtime-go"
)

// These tests drive the generated Go binding of AppTheorySecretRotation through
// the jsii kernel, so the safety gate and the least-privilege wiring are proved
// from Go and not only from TypeScript: Go consumers (TMS, TCA) deploy this
// construct through this binding.
//
// Evidence class: local synth only. No deploy, no AWS call.

const (
	secretRotationAccount = "998115851393"
	secretRotationRegion  = "us-east-1"
	secretRotationInline  = "exports.handler = async () => ({});"
	secretRotationHandler = "index.handler"
	secretRotationType    = "AWS::SecretsManager::RotationSchedule"
)

const (
	secretRotationARNBase     = "arn:aws:lambda:" + secretRotationRegion + ":" + secretRotationAccount + ":function"
	secretRotationFunctionARN = secretRotationARNBase + ":apptheory-rotation"
	secretRotationKeyARN      = "arn:aws:kms:" + secretRotationRegion + ":" + secretRotationAccount + ":key/1234abcd-12ab-34cd-56ef-1234567890ab"
	secretRotationRoleARN     = "arn:aws:iam::" + secretRotationAccount + ":role/apptheory-rotation-role"
)

type secretRotationTemplate struct {
	Resources map[string]struct {
		Type       string                 `json:"Type"`
		Properties map[string]interface{} `json:"Properties"`
		DependsOn  []string               `json:"DependsOn"`
	} `json:"Resources"`
}

func secretRotationTestFunction(stack awscdk.Stack) awslambda.IFunction {
	return awslambda.NewFunction(stack, jsii.String("RotationFunction"), &awslambda.FunctionProps{
		Code:    awslambda.Code_FromInline(jsii.String(secretRotationInline)),
		Handler: jsii.String(secretRotationHandler),
		Runtime: awslambda.Runtime_NODEJS_24_X(),
	})
}

// synthSecretRotation assembles one stack through the jsii kernel and returns
// the synthesized template, or the error the kernel raised.
func synthSecretRotation(t *testing.T, build func(stack awscdk.Stack)) (secretRotationTemplate, error) {
	t.Helper()
	outdir := t.TempDir()
	var failure error
	func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				synthFailure, isError := recovered.(error)
				if !isError {
					synthFailure = &namingSynthPanic{value: recovered}
				}
				failure = synthFailure
			}
		}()
		app := awscdk.NewApp(&awscdk.AppProps{Outdir: jsii.String(outdir)})
		stack := awscdk.NewStack(app, jsii.String("Stack"), &awscdk.StackProps{
			Env: &awscdk.Environment{
				Account: jsii.String(secretRotationAccount),
				Region:  jsii.String(secretRotationRegion),
			},
		})
		build(stack)
		app.Synth(nil)
	}()
	if failure != nil {
		return secretRotationTemplate{}, failure
	}
	data, err := os.ReadFile(filepath.Join(outdir, "Stack.template.json"))
	if err != nil {
		t.Fatalf("read synthesized template: %v", err)
	}
	var template secretRotationTemplate
	if err := json.Unmarshal(data, &template); err != nil {
		t.Fatalf("parse synthesized template: %v", err)
	}
	return template, nil
}

func secretRotationResourcesOfType(template secretRotationTemplate, resourceType string) []map[string]interface{} {
	var matched []map[string]interface{}
	for _, resource := range template.Resources {
		if resource.Type == resourceType {
			matched = append(matched, resource.Properties)
		}
	}
	return matched
}

// TestSecretRotationGateDefaultsClosed proves the Go surface carries the same
// default as the TypeScript source: a caller that has not said `enabled: true`
// gets the grants and the invoke permission and no rotation schedule at all.
func TestSecretRotationGateDefaultsClosed(t *testing.T) {
	var rotation AppTheorySecretRotation
	template, err := synthSecretRotation(t, func(stack awscdk.Stack) {
		rotation = NewAppTheorySecretRotation(stack, jsii.String("Rotation"), &AppTheorySecretRotationProps{
			Secret:                 awssecretsmanager.NewSecret(stack, jsii.String("Secret"), nil),
			RotationFunction:       secretRotationTestFunction(stack),
			AutomaticallyAfterDays: jsii.Number(30),
		})
	})
	if err != nil {
		t.Fatalf("synthesize closed rotation: %v", err)
	}

	if rotation.Enabled() == nil || *rotation.Enabled() {
		t.Fatalf("enabled must default to false, got %v", rotation.Enabled())
	}
	if rotation.Schedule() != nil {
		t.Fatalf("no schedule may be exposed while the gate is closed")
	}
	if schedules := secretRotationResourcesOfType(template, secretRotationType); len(schedules) != 0 {
		t.Fatalf("a closed gate must emit no rotation schedule, got %d", len(schedules))
	}

	permissions := secretRotationResourcesOfType(template, "AWS::Lambda::Permission")
	if len(permissions) != 1 {
		t.Fatalf("expected one invoke permission, got %d", len(permissions))
	}
	if permissions[0]["Principal"] != "secretsmanager.amazonaws.com" {
		t.Fatalf("unexpected invoke principal: %v", permissions[0]["Principal"])
	}
	if permissions[0]["SourceAccount"] != secretRotationAccount {
		t.Fatalf("the invoke permission must be pinned to this account, got %v", permissions[0]["SourceAccount"])
	}
	if permissions[0]["SourceArn"] == nil {
		t.Fatalf("the invoke permission must be pinned to the secret's ARN")
	}

	rendered, err := json.Marshal(template)
	if err != nil {
		t.Fatalf("render template: %v", err)
	}
	for _, want := range []string{
		"secretsmanager:DescribeSecret",
		"secretsmanager:GetSecretValue",
		"secretsmanager:PutSecretValue",
		"secretsmanager:UpdateSecretVersionStage",
		"secretsmanager:GetRandomPassword",
	} {
		if !strings.Contains(string(rendered), want) {
			t.Fatalf("the rotation role must carry %s, template: %s", want, rendered)
		}
	}
	if strings.Contains(string(rendered), "secretsmanager:*") {
		t.Fatalf("the rotation role must carry no wildcard Secrets Manager action: %s", rendered)
	}
}

// TestSecretRotationEnabledEmitsSchedule proves the additive flip: with
// `enabled: true` the template carries exactly one rotation schedule, it names
// the rotation function and this secret, it states the interval as a rule, and
// it depends on the invoke permission.
func TestSecretRotationEnabledEmitsSchedule(t *testing.T) {
	var rotation AppTheorySecretRotation
	template, err := synthSecretRotation(t, func(stack awscdk.Stack) {
		rotation = NewAppTheorySecretRotation(stack, jsii.String("Rotation"), &AppTheorySecretRotationProps{
			Secret:                 awssecretsmanager.NewSecret(stack, jsii.String("Secret"), nil),
			RotationFunction:       secretRotationTestFunction(stack),
			Enabled:                jsii.Bool(true),
			AutomaticallyAfterDays: jsii.Number(30),
		})
	})
	if err != nil {
		t.Fatalf("synthesize enabled rotation: %v", err)
	}

	if rotation.Enabled() == nil || !*rotation.Enabled() {
		t.Fatalf("enabled must be true when the caller set it")
	}
	if rotation.Schedule() == nil {
		t.Fatalf("the schedule handle must be exposed when enabled")
	}

	var scheduleID string
	for id, resource := range template.Resources {
		if resource.Type == secretRotationType {
			scheduleID = id
		}
	}
	if scheduleID == "" {
		t.Fatalf("expected one rotation schedule in the template")
	}
	schedule := template.Resources[scheduleID].Properties

	rules, ok := schedule["RotationRules"].(map[string]interface{})
	if !ok {
		t.Fatalf("the schedule must carry RotationRules, got %v", schedule["RotationRules"])
	}
	if days, ok := rules["AutomaticallyAfterDays"].(float64); !ok || days != 30 {
		t.Fatalf("expected AutomaticallyAfterDays 30, got %v", rules["AutomaticallyAfterDays"])
	}
	if _, present := rules["ScheduleExpression"]; present {
		t.Fatalf("a days interval must not state a schedule expression: %v", rules)
	}
	if schedule["RotationLambdaARN"] == nil || schedule["SecretId"] == nil {
		t.Fatalf("the schedule must name the rotation function and the secret: %v", schedule)
	}

	var permissionID string
	for id, resource := range template.Resources {
		if resource.Type == "AWS::Lambda::Permission" {
			permissionID = id
		}
	}
	dependsOn := template.Resources[scheduleID].DependsOn
	if len(dependsOn) != 1 || dependsOn[0] != permissionID {
		t.Fatalf("the schedule must depend on the invoke permission %q, got %v", permissionID, dependsOn)
	}
}

// TestSecretRotationRefusesBothIntervals proves the mutual exclusion reaches Go
// consumers too: the jsii kernel raises the construct's own refusal rather than
// synthesizing a template the service would reject.
func TestSecretRotationRefusesBothIntervals(t *testing.T) {
	_, err := synthSecretRotation(t, func(stack awscdk.Stack) {
		NewAppTheorySecretRotation(stack, jsii.String("Rotation"), &AppTheorySecretRotationProps{
			Secret:                 awssecretsmanager.NewSecret(stack, jsii.String("Secret"), nil),
			RotationFunction:       secretRotationTestFunction(stack),
			AutomaticallyAfterDays: jsii.Number(30),
			ScheduleExpression:     jsii.String("rate(7 days)"),
		})
	})
	if err == nil {
		t.Fatalf("stating both rotation intervals must be refused at synthesis")
	}
	message := err.Error()
	for _, want := range []string{
		"AppTheorySecretRotation",
		"automaticallyAfterDays and scheduleExpression are mutually exclusive",
	} {
		if !strings.Contains(message, want) {
			t.Fatalf("refusal must name %q, got: %s", want, message)
		}
	}
}

// TestSecretRotationRefusesNeitherInterval and the AWS interval bound are the
// other two members of the same refusal family.
func TestSecretRotationRefusesNeitherIntervalAndOutOfRangeDays(t *testing.T) {
	_, err := synthSecretRotation(t, func(stack awscdk.Stack) {
		NewAppTheorySecretRotation(stack, jsii.String("Rotation"), &AppTheorySecretRotationProps{
			Secret:           awssecretsmanager.NewSecret(stack, jsii.String("Secret"), nil),
			RotationFunction: secretRotationTestFunction(stack),
		})
	})
	if err == nil {
		t.Fatalf("a rotation with no interval must be refused at synthesis")
	}
	if !strings.Contains(err.Error(), "exactly one of automaticallyAfterDays or scheduleExpression is required") {
		t.Fatalf("refusal must name the missing interval, got: %s", err.Error())
	}

	for _, days := range []float64{0, -1, 1.5, 1001} {
		_, err := synthSecretRotation(t, func(stack awscdk.Stack) {
			NewAppTheorySecretRotation(stack, jsii.String("Rotation"), &AppTheorySecretRotationProps{
				Secret:                 awssecretsmanager.NewSecret(stack, jsii.String("Secret"), nil),
				RotationFunction:       secretRotationTestFunction(stack),
				AutomaticallyAfterDays: jsii.Number(days),
			})
		})
		if err == nil {
			t.Fatalf("automaticallyAfterDays=%v must be refused at synthesis", days)
		}
		if !strings.Contains(err.Error(), "automaticallyAfterDays must be an integer from 1 to 1000 days") {
			t.Fatalf("refusal for %v must name the AWS bound, got: %s", days, err.Error())
		}
	}
}

// TestSecretRotationRefusesImportedFunctionWithoutRole proves the fail-closed
// half of the grant family from Go (ADV-1496-R0-01): an imported function
// declared with sameEnvironment: true carries the invoke permission, but it has
// no role, so aws-cdk-lib's addToRolePolicy would drop both rotation statements
// without a word — a template with the permission, the schedule and not one
// Secrets Manager statement. The construct refuses that shape by name instead.
func TestSecretRotationRefusesImportedFunctionWithoutRole(t *testing.T) {
	_, err := synthSecretRotation(t, func(stack awscdk.Stack) {
		imported := awslambda.Function_FromFunctionAttributes(stack, jsii.String("ImportedFunction"), &awslambda.FunctionAttributes{
			FunctionArn:     jsii.String(secretRotationFunctionARN),
			SameEnvironment: jsii.Bool(true),
		})
		NewAppTheorySecretRotation(stack, jsii.String("Rotation"), &AppTheorySecretRotationProps{
			Secret:                 awssecretsmanager.NewSecret(stack, jsii.String("Secret"), nil),
			RotationFunction:       imported,
			AutomaticallyAfterDays: jsii.Number(30),
		})
	})
	if err == nil {
		t.Fatalf("an imported rotation function with no role must be refused at synthesis")
	}
	message := err.Error()
	for _, want := range []string{
		"AppTheorySecretRotation",
		"dropped the rotation grants",
		"addToRolePolicy",
	} {
		if !strings.Contains(message, want) {
			t.Fatalf("refusal must name %q, got: %s", want, message)
		}
	}
}

// TestSecretRotationRefusesImportedKeyWithoutPolicy is the other silent no-op:
// an imported customer-managed key carries no key policy, so
// KeyBase.addToResourcePolicy answers `{ statementAdded: false }` and adds
// nothing while Grant discards that answer. The construct counts the key policy
// around the grant and refuses the shape by name.
func TestSecretRotationRefusesImportedKeyWithoutPolicy(t *testing.T) {
	_, err := synthSecretRotation(t, func(stack awscdk.Stack) {
		importedKey := awskms.Key_FromKeyArn(stack, jsii.String("ImportedKey"), jsii.String(secretRotationKeyARN))
		target := awssecretsmanager.NewSecret(stack, jsii.String("Secret"), &awssecretsmanager.SecretProps{
			EncryptionKey: importedKey,
		})
		NewAppTheorySecretRotation(stack, jsii.String("Rotation"), &AppTheorySecretRotationProps{
			Secret:                 target,
			RotationFunction:       secretRotationTestFunction(stack),
			AutomaticallyAfterDays: jsii.Number(30),
		})
	})
	if err == nil {
		t.Fatalf("a secret whose customer-managed key is imported must be refused at synthesis")
	}
	message := err.Error()
	for _, want := range []string{
		"AppTheorySecretRotation",
		"dropped the key grant",
		"no key policy",
	} {
		if !strings.Contains(message, want) {
			t.Fatalf("refusal must name %q, got: %s", want, message)
		}
	}
}

// TestSecretRotationImportedFunctionWithRoleKeepsTheGrants pins the imported
// shape the documentation blesses, from Go: an imported function declared with
// sameEnvironment: true and a role receives the permission and both rotation
// statements on that role.
func TestSecretRotationImportedFunctionWithRoleKeepsTheGrants(t *testing.T) {
	template, err := synthSecretRotation(t, func(stack awscdk.Stack) {
		role := awsiam.Role_FromRoleArn(stack, jsii.String("ImportedRole"), jsii.String(secretRotationRoleARN), nil)
		imported := awslambda.Function_FromFunctionAttributes(stack, jsii.String("ImportedFunction"), &awslambda.FunctionAttributes{
			FunctionArn:     jsii.String(secretRotationFunctionARN),
			SameEnvironment: jsii.Bool(true),
			Role:            role,
		})
		NewAppTheorySecretRotation(stack, jsii.String("Rotation"), &AppTheorySecretRotationProps{
			Secret:                 awssecretsmanager.NewSecret(stack, jsii.String("Secret"), nil),
			RotationFunction:       imported,
			AutomaticallyAfterDays: jsii.Number(30),
		})
	})
	if err != nil {
		t.Fatalf("an imported function with a role must synthesize: %v", err)
	}
	if permissions := secretRotationResourcesOfType(template, "AWS::Lambda::Permission"); len(permissions) != 1 {
		t.Fatalf("expected one invoke permission, got %d", len(permissions))
	}
	policies := secretRotationResourcesOfType(template, "AWS::IAM::Policy")
	if len(policies) != 1 {
		t.Fatalf("expected the rotation statements on the imported role, got %d policies", len(policies))
	}
	if !strings.Contains(mustJSON(t, policies[0]), "apptheory-rotation-role") {
		t.Fatalf("the rotation statements must land on the imported role: %s", mustJSON(t, policies[0]))
	}
	rendered := mustJSON(t, template)
	for _, want := range []string{
		"secretsmanager:DescribeSecret",
		"secretsmanager:GetSecretValue",
		"secretsmanager:PutSecretValue",
		"secretsmanager:UpdateSecretVersionStage",
		"secretsmanager:GetRandomPassword",
	} {
		if !strings.Contains(rendered, want) {
			t.Fatalf("the imported role must carry %s, template: %s", want, rendered)
		}
	}
	if strings.Contains(rendered, "secretsmanager:*") {
		t.Fatalf("the imported role must carry no wildcard Secrets Manager action: %s", rendered)
	}
}

func mustJSON(t *testing.T, value interface{}) string {
	t.Helper()
	rendered, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("render template: %v", err)
	}
	return string(rendered)
}
