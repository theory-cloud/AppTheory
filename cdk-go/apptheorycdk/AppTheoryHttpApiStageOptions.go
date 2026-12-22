package apptheorycdk

import (
	"github.com/aws/aws-cdk-go/awscdk/v2/awslogs"
)

type AppTheoryHttpApiStageOptions struct {
	// API Gateway v2 access-log format.
	//
	// Defaults to the AppTheory JSON format.
	// Valid only when `accessLogging` is enabled.
	// Default: the AppTheory JSON access-log format.
	//
	AccessLogFormat *string `field:"optional" json:"accessLogFormat" yaml:"accessLogFormat"`
	// Enable CloudWatch access logging or provide a log group.
	// Default: false.
	//
	AccessLogging interface{} `field:"optional" json:"accessLogging" yaml:"accessLogging"`
	// Retention period for an auto-created access log group.
	// Default: logs.RetentionDays.ONE_MONTH
	//
	AccessLogRetention awslogs.RetentionDays `field:"optional" json:"accessLogRetention" yaml:"accessLogRetention"`
	// Stage name.
	// Default: "$default".
	//
	StageName *string `field:"optional" json:"stageName" yaml:"stageName"`
	// Throttling burst limit, applied to the stage's `DefaultRouteSettings`.
	//
	// The throttle is a property of the stage the stack already has, so enabling,
	// changing or removing it updates that stage in place and never replaces it.
	// Default: undefined.
	//
	ThrottlingBurstLimit *float64 `field:"optional" json:"throttlingBurstLimit" yaml:"throttlingBurstLimit"`
	// Throttling rate limit, applied to the stage's `DefaultRouteSettings`.
	//
	// The throttle is a property of the stage the stack already has, so enabling,
	// changing or removing it updates that stage in place and never replaces it.
	// Default: undefined.
	//
	ThrottlingRateLimit *float64 `field:"optional" json:"throttlingRateLimit" yaml:"throttlingRateLimit"`
}
