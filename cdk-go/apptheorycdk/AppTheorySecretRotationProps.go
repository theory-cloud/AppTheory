package apptheorycdk

import (
	"github.com/aws/aws-cdk-go/awscdk/v2/awslambda"
	"github.com/aws/aws-cdk-go/awscdk/v2/awssecretsmanager"
)

// Properties for `AppTheorySecretRotation`.
type AppTheorySecretRotationProps struct {
	// The consumer's rotation Lambda, implementing the Secrets Manager four-step rotation protocol (`createSecret` / `setSecret` / `testSecret` / `finishSecret`) for this secret's own envelope format.
	//
	// The function's role receives exactly the secret-scoped rotation actions, the
	// secret's customer-managed key (when it has one), and
	// `secretsmanager:GetRandomPassword`, and the construct attaches the Lambda
	// resource policy that lets `secretsmanager.amazonaws.com` invoke it. Exactly
	// two shapes carry both:
	//
	// - A function created in this app — this stack, or another stack of the same
	//   app. This is the shape the construct is built for.
	// - An imported function declared with `sameEnvironment: true` **and** a role
	//   (for example `iam.Role.fromRoleArn(...)`): the grants land on that role,
	//   and the invoke permission lands on the function.
	//
	// Every other imported shape is refused at synthesis, by name, rather than
	// synthesized without one of the two. `aws-cdk-lib` drops the invoke
	// permission for an imported function that does not declare
	// `sameEnvironment: true`, and it drops the role grants for any function with
	// no role (`FunctionBase.addToRolePolicy` returns without adding a statement).
	// Either way the stack would deploy and then be denied at the first scheduled
	// rotation, so the construct checks that the permission and the grants landed
	// and refuses the shape that leaves one of them out.
	RotationFunction awslambda.IFunction `field:"required" json:"rotationFunction" yaml:"rotationFunction"`
	// The secret to rotate.
	//
	// The secret is granted to the rotation Lambda and named in the rotation
	// schedule; it is not mutated. This construct deliberately does not touch the
	// secret's resource policy (unlike `aws-cdk-lib`'s `RotationSchedule`, which
	// calls `denyAccountRootDelete()` on it): the policy on the secret is the
	// consumer's security posture, not rotation wiring.
	//
	// A customer-managed key (`encryptionKey`) is granted in the key's own key
	// policy, through the Secrets Manager service principal, so the key must be
	// one this stack can write a key policy for — a `kms.Key` created in this
	// app. An imported key (`Key.fromKeyArn`, `Key.fromLookup`,
	// `Alias.fromAliasName`) carries no key policy, so `aws-cdk-lib` adds nothing
	// and the rotation would be denied the decrypt and encrypt on the secret's
	// value; the construct refuses that shape at synthesis instead.
	Secret awssecretsmanager.ISecret `field:"required" json:"secret" yaml:"secret"`
	// The number of days between automatic rotations.
	//
	// Exactly one of `automaticallyAfterDays` and `scheduleExpression` is required.
	// Must be an integer from 1 to 1000: AWS accepts at most 1000 days, so a longer
	// interval cannot be deployed and is refused at synthesis.
	AutomaticallyAfterDays *float64 `field:"optional" json:"automaticallyAfterDays" yaml:"automaticallyAfterDays"`
	// Whether this construct creates the `AWS::SecretsManager::RotationSchedule` that turns rotation on.
	//
	// **This is a safety gate and it defaults to `false`.** Secrets Manager starts
	// rotating the moment a rotation schedule exists, and `RotateImmediatelyOnUpdate`
	// defaults to `true`, so creating the schedule can rotate the secret within
	// minutes of the stack update. Deploy the rotation Lambda, and every reader
	// that must still accept the outgoing and incoming value at the same time
	// (an overlap-capable reader), to the lab first, prove the rotation there, and
	// only then set `enabled: true`.
	//
	// The IAM grants and the Lambda invoke permission are created either way, so
	// turning rotation on is exactly one additive change: the schedule itself.
	// Default: false.
	//
	Enabled *bool `field:"optional" json:"enabled" yaml:"enabled"`
	// Whether Secrets Manager rotates the secret immediately when the rotation schedule is created or updated, or waits for the next scheduled window.
	//
	// Left unset, which is CloudFormation's default of `true`: the stack that turns
	// rotation on rotates the secret at that moment. That default is why `enabled`
	// defaults to `false` — set `enabled: true` only once the rotation Lambda and
	// the overlap-capable readers are deployed and proven. Set this to `false` to
	// have Secrets Manager run only the `testSecret` step when the schedule is
	// updated.
	// Default: - CloudFormation's default, `true`.
	//
	RotateImmediatelyOnUpdate *bool `field:"optional" json:"rotateImmediatelyOnUpdate" yaml:"rotateImmediatelyOnUpdate"`
	// The length of the rotation window, written in hours, for example `3h`.
	//
	// Only valid with `scheduleExpression`: CloudFormation's `Duration` describes
	// the window a `ScheduleExpression` opens, and a window on an
	// `automaticallyAfterDays` schedule is not a shape AWS honours — refusing it
	// here is better than synthesizing a property the service ignores. The window
	// must not extend into the next UTC day, so the accepted range is `1h` to `24h`.
	RotationWindowDuration *string `field:"optional" json:"rotationWindowDuration" yaml:"rotationWindowDuration"`
	// A Secrets Manager `rate(...)` or `cron(...)` expression (UTC) that defines the rotation schedule, for example `rate(7 days)` or `cron(0 2 ? * MON *)`.
	//
	// Exactly one of `automaticallyAfterDays` and `scheduleExpression` is required.
	// A `rate()` interval may be as short as four hours. The expression is validated
	// as a `rate(...)`/`cron(...)` shape at synthesis; the window it names is
	// enforced by Secrets Manager.
	ScheduleExpression *string `field:"optional" json:"scheduleExpression" yaml:"scheduleExpression"`
}
