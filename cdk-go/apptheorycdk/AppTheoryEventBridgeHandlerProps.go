package apptheorycdk

import (
	"github.com/aws/aws-cdk-go/awscdk/v2/awsevents"
	"github.com/aws/aws-cdk-go/awscdk/v2/awseventstargets"
	"github.com/aws/aws-cdk-go/awscdk/v2/awslambda"
)

type AppTheoryEventBridgeHandlerProps struct {
	Handler     awslambda.IFunction `field:"required" json:"handler" yaml:"handler"`
	Schedule    awsevents.Schedule  `field:"required" json:"schedule" yaml:"schedule"`
	Description *string             `field:"optional" json:"description" yaml:"description"`
	Enabled     *bool               `field:"optional" json:"enabled" yaml:"enabled"`
	// Whether to grant the target `events:PutEvents` on the bus the rule runs on.
	//
	// A schedule-driven handler publishes back to that bus; without the grant the
	// publish fails at run time with AccessDenied while synthesis says nothing.
	// The grant is exactly `events:PutEvents` on exactly the default bus ARN — the
	// bus this construct's rule is attached to — never a wildcard and never
	// `events:*`.
	//
	// Set false for a handler this construct cannot modify (an imported function
	// with no local role) or for one that genuinely never publishes.
	// Default: true.
	//
	GrantPutEvents *bool   `field:"optional" json:"grantPutEvents" yaml:"grantPutEvents"`
	RuleName       *string `field:"optional" json:"ruleName" yaml:"ruleName"`
	// Optional configuration for the Lambda target (DLQ, input, retries, max event age, etc).
	//
	// Passed through to `aws-events-targets.LambdaFunction`.
	TargetProps *awseventstargets.LambdaFunctionProps `field:"optional" json:"targetProps" yaml:"targetProps"`
}
