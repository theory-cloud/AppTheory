package apptheorycdk

import (
	_jsii_ "github.com/aws/jsii-runtime-go/runtime"
	_init_ "github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v7/jsii"

	"github.com/aws/aws-cdk-go/awscdk/v2/awssecretsmanager"
	"github.com/aws/constructs-go/constructs/v10"
	"github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v7/internal"
)

// Runs one AWS Secrets Manager rotation for a secret, with the least-privilege wiring it needs and a schedule that stays off until the consumer asks for it.
//
// AppTheory owns the execution and schedule wiring; the consumer owns the
// envelope. The rotation Lambda is the consumer's own function — it is the only
// code that knows whether the secret holds a password, a token, or a key pair,
// and where the outgoing and incoming value are used. This construct
// deliberately carries no envelope logic and no secret-format knowledge: it
// wires the Lambda's role, the Lambda's resource policy, the secret's
// customer-managed key, and the `AWS::SecretsManager::RotationSchedule`.
//
// What the construct creates:
//
//   - The rotation Lambda's role policy: exactly `DescribeSecret`,
//     `GetSecretValue`, `PutSecretValue` and `UpdateSecretVersionStage` on this
//     secret's ARN, plus `GetRandomPassword` on `*` (the one Secrets Manager action
//     IAM gives no resource-level permission to).
//   - The secret's customer-managed KMS key, when the secret has one: encrypt and
//     decrypt granted to the rotation Lambda's role through
//     `secretsmanager.<region>.amazonaws.com`, which is how Secrets Manager
//     re-encrypts the value and how the rotation Lambda reads it.
//   - The Lambda resource policy: `lambda:InvokeFunction` for
//     `secretsmanager.amazonaws.com`, conditioned on this account and on this
//     secret's ARN — suffix-wildcarded when the secret is known only by name — so
//     no other account's Secrets Manager and no other secret can invoke the
//     function.
//   - The rotation schedule — only when `enabled` is `true` — depending on that
//     resource policy so the permission exists before Secrets Manager can call.
//
// What the construct refuses at synthesis, by name, is every shape in which one
// of those would be dropped in silence: a rotation function that cannot carry
// the invoke permission (an imported function without `sameEnvironment: true`),
// a rotation function with no role for the grants to land on (an imported
// function declared without `role`), and a secret whose customer-managed key
// carries no key policy to write (an imported key). Each one would otherwise
// synthesize without a grant and be denied at the first scheduled rotation.
//
// Example:
//
//	const rotation = new AppTheorySecretRotation(this, "SecretRotation", {
//	  secret,
//	  rotationFunction: rotationLambda,
//	  automaticallyAfterDays: 30,
//	});
//	// ... deploy, prove the rotation in the lab, then flip the gate:
//	// enabled: true
type AppTheorySecretRotation interface {
	constructs.Construct
	// Whether this construct created a rotation schedule.
	//
	// Always the effective
	// value of `props.enabled`, which defaults to `false`.
	Enabled() *bool
	// The tree node.
	Node() constructs.Node
	// The rotation schedule, or `undefined` when `enabled` is `false`.
	Schedule() awssecretsmanager.CfnRotationSchedule
	// Returns a string representation of this construct.
	ToString() *string
	// Applies one or more mixins to this construct.
	//
	// Mixins are applied in order. The list of constructs is captured at the
	// start of the call, so constructs added by a mixin will not be visited.
	// Use multiple `with()` calls if subsequent mixins should apply to added
	// constructs.
	//
	// Returns: This construct for chaining.
	With(mixins ...constructs.IMixin) constructs.IConstruct
}

// The jsii proxy struct for AppTheorySecretRotation
type jsiiProxy_AppTheorySecretRotation struct {
	internal.Type__constructsConstruct
}

func (j *jsiiProxy_AppTheorySecretRotation) Enabled() *bool {
	var returns *bool
	_jsii_.Get(
		j,
		"enabled",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheorySecretRotation) Node() constructs.Node {
	var returns constructs.Node
	_jsii_.Get(
		j,
		"node",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheorySecretRotation) Schedule() awssecretsmanager.CfnRotationSchedule {
	var returns awssecretsmanager.CfnRotationSchedule
	_jsii_.Get(
		j,
		"schedule",
		&returns,
	)
	return returns
}

func NewAppTheorySecretRotation(scope constructs.Construct, id *string, props *AppTheorySecretRotationProps) AppTheorySecretRotation {
	_init_.Initialize()

	if err := validateNewAppTheorySecretRotationParameters(scope, id, props); err != nil {
		panic(err)
	}
	j := jsiiProxy_AppTheorySecretRotation{}

	_jsii_.Create(
		"@theory-cloud/apptheory-cdk.AppTheorySecretRotation",
		[]interface{}{scope, id, props},
		&j,
	)

	return &j
}

func NewAppTheorySecretRotation_Override(a AppTheorySecretRotation, scope constructs.Construct, id *string, props *AppTheorySecretRotationProps) {
	_init_.Initialize()

	_jsii_.Create(
		"@theory-cloud/apptheory-cdk.AppTheorySecretRotation",
		[]interface{}{scope, id, props},
		a,
	)
}

// Checks if `x` is a construct.
//
// Use this method instead of `instanceof` to properly detect `Construct`
// instances, even when the construct library is symlinked.
//
// Explanation: in JavaScript, multiple copies of the `constructs` library on
// disk are seen as independent, completely different libraries. As a
// consequence, the class `Construct` in each copy of the `constructs` library
// is seen as a different class, and an instance of one class will not test as
// `instanceof` the other class. `npm install` will not create installations
// like this, but users may manually symlink construct libraries together or
// use a monorepo tool: in those cases, multiple copies of the `constructs`
// library can be accidentally installed, and `instanceof` will behave
// unpredictably. It is safest to avoid using `instanceof`, and using
// this type-testing method instead.
//
// Returns: true if `x` is an object created from a class which extends `Construct`.
func AppTheorySecretRotation_IsConstruct(x interface{}) *bool {
	_init_.Initialize()

	if err := validateAppTheorySecretRotation_IsConstructParameters(x); err != nil {
		panic(err)
	}
	var returns *bool

	_jsii_.StaticInvoke(
		"@theory-cloud/apptheory-cdk.AppTheorySecretRotation",
		"isConstruct",
		[]interface{}{x},
		&returns,
	)

	return returns
}

func (a *jsiiProxy_AppTheorySecretRotation) ToString() *string {
	var returns *string

	_jsii_.Invoke(
		a,
		"toString",
		nil, // no parameters
		&returns,
	)

	return returns
}

func (a *jsiiProxy_AppTheorySecretRotation) With(mixins ...constructs.IMixin) constructs.IConstruct {
	args := []interface{}{}
	for _, a := range mixins {
		args = append(args, a)
	}

	var returns constructs.IConstruct

	_jsii_.Invoke(
		a,
		"with",
		args,
		&returns,
	)

	return returns
}
