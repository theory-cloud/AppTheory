module github.com/theory-cloud/apptheory/v7

go 1.27

toolchain go1.27.5

require (
	github.com/aws/aws-lambda-go v1.55.1
	github.com/aws/aws-sdk-go-v2 v1.49.0
	github.com/aws/aws-sdk-go-v2/config v1.33.27
	github.com/aws/aws-sdk-go-v2/credentials v1.21.8
	github.com/aws/aws-sdk-go-v2/service/apigatewaymanagementapi v1.41.10
	github.com/aws/aws-sdk-go-v2/service/bedrockruntime v1.64.3
	github.com/aws/aws-sdk-go-v2/service/cognitoidentityprovider v1.80.3
	github.com/aws/aws-sdk-go-v2/service/dynamodb v1.74.4
	github.com/aws/aws-sdk-go-v2/service/eventbridge v1.55.14
	github.com/aws/aws-sdk-go-v2/service/kinesis v1.58.3
	github.com/aws/aws-sdk-go-v2/service/kms v1.63.3
	github.com/aws/aws-sdk-go-v2/service/lambdamicrovms v1.13.3
	github.com/aws/aws-sdk-go-v2/service/s3 v1.117.1
	github.com/aws/aws-sdk-go-v2/service/s3vectors v1.18.3
	github.com/aws/aws-sdk-go-v2/service/secretsmanager v1.51.3
	github.com/aws/aws-sdk-go-v2/service/sns v1.48.3
	github.com/aws/aws-sdk-go-v2/service/sqs v1.53.3
	github.com/aws/aws-sdk-go-v2/service/ssm v1.84.3
	github.com/aws/aws-sdk-go-v2/service/sts v1.55.0
	github.com/oklog/ulid/v2 v2.1.2
	github.com/stretchr/testify v1.12.1
	github.com/theory-cloud/tabletheory/v7 v7.1.0
	go.uber.org/zap v1.28.0
	gopkg.in/yaml.v3 v3.0.1
	pgregory.net/rapid v1.3.0
)

require (
	github.com/aws/aws-sdk-go-v2/aws/protocol/eventstream v1.7.29 // indirect
	github.com/aws/aws-sdk-go-v2/feature/ec2/imds v1.20.12 // indirect
	github.com/aws/aws-sdk-go-v2/internal/configsources v1.5.15 // indirect
	github.com/aws/aws-sdk-go-v2/internal/endpoints/v2 v2.8.15 // indirect
	github.com/aws/aws-sdk-go-v2/internal/v4a v1.5.15 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/accept-encoding v1.13.27 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/checksum v1.11.16 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/endpoint-discovery v1.13.15 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/presigned-url v1.14.15 // indirect
	github.com/aws/aws-sdk-go-v2/service/internal/s3shared v1.20.15 // indirect
	github.com/aws/aws-sdk-go-v2/service/signin v1.14.3 // indirect
	github.com/aws/aws-sdk-go-v2/service/sso v1.39.8 // indirect
	github.com/aws/aws-sdk-go-v2/service/ssooidc v1.44.8 // indirect
	github.com/aws/smithy-go v1.28.13 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/rogpeppe/go-internal v1.14.1 // indirect
	github.com/stretchr/objx v0.8.0 // indirect
	go.uber.org/multierr v1.11.0 // indirect
	go.yaml.in/yaml/v3 v3.0.6 // indirect
)
