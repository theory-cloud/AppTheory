package localrunner

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
	"github.com/aws/aws-sdk-go-v2/service/kms"
	kmsTypes "github.com/aws/aws-sdk-go-v2/service/kms/types"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/sqs"
	sqstypes "github.com/aws/aws-sdk-go-v2/service/sqs/types"
)

// provisionResources creates the local resources a served function's
// environment references and a local session drives: one KMS key per
// AWS::KMS::Key, one S3 bucket per AWS::S3::Bucket, one DynamoDB table per
// AWS::DynamoDB::Table (key schema, GSIs, streams and TTL) and one SQS queue per
// AWS::SQS::Queue (including its redrive policy). Nothing is created when the
// corresponding backend is not configured; resolution then fails closed if a
// function needs the value.
func (r *Runner) provisionResources(ctx context.Context, spec *Spec) error {
	r.resourceValues = resourceValues{}
	r.tables = map[string]tableInfo{}
	r.secretValues = map[string]string{}
	if err := r.provisionLogGroups(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionBuckets(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionDeployments(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionKeys(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionAliases(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionTables(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionQueues(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionSSMParameters(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionFrontDoorParameters(ctx); err != nil {
		return err
	}
	if err := r.provisionSecrets(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionTopics(ctx, spec); err != nil {
		return err
	}
	if err := r.provisionStreams(ctx, spec); err != nil {
		return err
	}
	return r.provisionCognito(ctx, spec)
}

// provisionLogGroups creates one log group per AWS::Logs::LogGroup so a
// declared group exists for the application and a subscription filter can read
// it. Streams are created on demand by the writer.
func (r *Runner) provisionLogGroups(ctx context.Context, spec *Spec) error {
	backend, ok := r.backendForService(logsService)
	if !ok {
		return nil
	}
	if backend.HostURL == "" {
		return fmt.Errorf("the logs backend has no loopback endpoint for the runner to provision log groups")
	}
	client := newCloudWatchLogsClient(backend.HostURL)
	for _, resource := range spec.Resources {
		if resource.Type != typeLogGroup {
			continue
		}
		name := logGroupResourceName(spec, resource)
		if err := client.CreateLogGroup(ctx, name); err != nil {
			return fmt.Errorf("create local log group %s for %s: %w", name, resource.LogicalID, err)
		}
		r.resourceValues[resource.Stack+"/"+resource.LogicalID] = resourceValue{
			Type: typeLogGroup,
			Name: name,
			ARN:  "arn:" + LocalPartition + ":logs:" + LocalRegion + ":" + LocalAccountID + ":log-group:" + name + ":*",
		}
		r.logf("provisioned log group %s for %s", name, resource.LogicalID)
	}
	return nil
}

// logGroupResourceName resolves a log group's LogGroupName. CDK expresses a
// function's default group as {"Fn::Join":["",["/aws/lambda/",{"Ref":"Fn"}]]},
// so the physical function name must be resolved first.
func logGroupResourceName(spec *Spec, resource ResourceSpec) string {
	var props struct {
		LogGroupName json.RawMessage `json:"LogGroupName"`
	}
	if len(resource.Properties) > 0 {
		if err := json.Unmarshal(resource.Properties, &props); err != nil {
			return fallbackLogGroupName(spec, resource)
		}
	}
	var value any
	if err := json.Unmarshal(props.LogGroupName, &value); err != nil {
		return fallbackLogGroupName(spec, resource)
	}
	if name := flattenLogGroupValueInSpec(spec, resource.Stack, value); name != "" {
		return name
	}
	return fallbackLogGroupName(spec, resource)
}

func fallbackLogGroupName(_ *Spec, resource ResourceSpec) string {
	name, err := resourceName(resource)
	if err != nil {
		return localPhysicalName(resource.Stack, resource.LogicalID)
	}
	return name
}

func flattenLogGroupValueInSpec(spec *Spec, stack string, value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case map[string]any:
		if id, ok := typed["Ref"].(string); ok {
			for _, resource := range spec.Resources {
				if resource.Stack != stack || resource.LogicalID != id {
					continue
				}
				switch resource.Type {
				case typeLambdaFunction:
					// The Join already supplies the /aws/lambda/ prefix.
					return fallbackLogGroupName(spec, resource)
				case typeLogGroup:
					return logGroupResourceName(spec, resource)
				}
			}
			return ""
		}
		join, ok := typed["Fn::Join"].([]any)
		if !ok || len(join) != 2 {
			return ""
		}
		delimiter, ok := join[0].(string)
		if !ok {
			return ""
		}
		parts, ok := join[1].([]any)
		if !ok {
			return ""
		}
		var builder strings.Builder
		for _, part := range parts {
			resolved := flattenLogGroupValueInSpec(spec, stack, part)
			if resolved == "" {
				return ""
			}
			builder.WriteString(resolved)
			builder.WriteString(delimiter)
		}
		return strings.TrimSuffix(builder.String(), delimiter)
	default:
		return ""
	}
}

func (r *Runner) provisionBuckets(ctx context.Context, spec *Spec) error {
	backend, ok := r.backendForService("s3")
	if !ok {
		return nil
	}
	if backend.HostURL == "" {
		return fmt.Errorf("the s3 backend has no loopback endpoint for the runner to provision buckets")
	}
	client := newS3Client(backend.HostURL)
	for _, resource := range spec.Resources {
		if resource.Type != typeS3Bucket {
			continue
		}
		name, err := resourceName(resource)
		if err != nil {
			return err
		}
		if _, err := client.CreateBucket(ctx, &s3.CreateBucketInput{Bucket: aws.String(name)}); err != nil && !alreadyExists(err) {
			return fmt.Errorf("create local bucket %s for %s: %w", name, resource.LogicalID, err)
		}
		versioned := bucketVersioningEnabled(resource.Properties)
		switch {
		case versioned && r.s3Front != nil:
			if err := r.s3Front.versions.setEnabled(name, true); err != nil {
				return fmt.Errorf("record versioning for local bucket %s: %w", name, err)
			}
			r.logf("provisioned s3 bucket %s for %s (versioning enabled; the runner's S3 front stores the version history)", name, resource.LogicalID)
		case versioned:
			r.logf("s3 bucket %s declares versioning, but no runner S3 front is serving this run's S3 endpoint; the store's own versioning semantics apply", name)
		default:
			r.logf("provisioned s3 bucket %s for %s", name, resource.LogicalID)
		}
		r.resourceValues[resource.Stack+"/"+resource.LogicalID] = resourceValue{
			Type: typeS3Bucket,
			Name: name,
			ARN:  "arn:" + LocalPartition + ":s3:::" + name,
		}
	}
	return nil
}

// bucketVersioningEnabled reads the template's VersioningConfiguration.
//
// https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-s3-bucket.html
// statusEnabled is the AWS state literal that names both an enabled S3 bucket
// versioning configuration and a usable KMS key state. One constant keeps the
// two call sites from drifting apart.
const statusEnabled = "Enabled"

func bucketVersioningEnabled(properties json.RawMessage) bool {
	if len(properties) == 0 {
		return false
	}
	var document struct {
		VersioningConfiguration struct {
			Status string `json:"Status"`
		} `json:"VersioningConfiguration"`
	}
	if err := json.Unmarshal(properties, &document); err != nil {
		return false
	}
	return document.VersioningConfiguration.Status == statusEnabled
}

func (r *Runner) provisionKeys(ctx context.Context, spec *Spec) error {
	backend, ok := r.backendForService("kms")
	if !ok {
		return nil
	}
	if backend.HostURL == "" {
		return fmt.Errorf("the kms backend has no loopback endpoint for the runner to provision keys")
	}
	hostURL := backend.HostURL
	fronted := false
	if front := r.kmsFrontHostURL(); front != "" {
		hostURL = front
		fronted = true
	}
	client := newKMSClient(hostURL)
	for _, resource := range spec.Resources {
		if resource.Type != typeKMSKey {
			continue
		}
		description, err := resourceDescription(resource)
		if err != nil {
			return err
		}
		input := &kms.CreateKeyInput{Description: aws.String(description)}
		if fronted {
			// The local KMS front consumes this tag to find the material it
			// persisted for the same stack/logical id, and strips it before
			// moto sees the request, so ListResourceTags is unchanged. A
			// caller-supplied --endpoint kms=... is never fronted, and v7.0.0
			// stored no such tag there, so the tag is not sent.
			input.Tags = []kmsTypes.Tag{{
				TagKey:   aws.String(kmsFrontIdentityTag),
				TagValue: aws.String(resource.Stack + "/" + resource.LogicalID),
			}}
		}
		var props struct {
			KeySpec  string `json:"KeySpec"`
			KeyUsage string `json:"KeyUsage"`
		}
		if len(resource.Properties) > 0 {
			if parseErr := json.Unmarshal(resource.Properties, &props); parseErr != nil {
				return fmt.Errorf("parse KMS key %s properties: %w", resource.LogicalID, parseErr)
			}
		}
		if spec := strings.TrimSpace(props.KeySpec); spec != "" {
			input.KeySpec = kmsTypes.KeySpec(spec)
		}
		if usage := strings.TrimSpace(props.KeyUsage); usage != "" {
			input.KeyUsage = kmsTypes.KeyUsageType(usage)
		}
		created, err := client.CreateKey(ctx, input)
		if err != nil {
			return fmt.Errorf("create local KMS key for %s: %w", resource.LogicalID, err)
		}
		if created.KeyMetadata == nil || aws.ToString(created.KeyMetadata.KeyId) == "" {
			return fmt.Errorf("create local KMS key for %s returned no key id", resource.LogicalID)
		}
		r.resourceValues[resource.Stack+"/"+resource.LogicalID] = resourceValue{
			Type:  typeKMSKey,
			Name:  aws.ToString(created.KeyMetadata.KeyId),
			KeyID: aws.ToString(created.KeyMetadata.KeyId),
			ARN:   aws.ToString(created.KeyMetadata.Arn),
		}
		r.logf("provisioned KMS key %s for %s", aws.ToString(created.KeyMetadata.KeyId), resource.LogicalID)
	}
	return nil
}

type dynamoAttributeDefinition struct {
	AttributeName string `json:"AttributeName"`
	AttributeType string `json:"AttributeType"`
}

type dynamoKeySchemaElement struct {
	AttributeName string `json:"AttributeName"`
	KeyType       string `json:"KeyType"`
}

type dynamoProjection struct {
	ProjectionType   string   `json:"ProjectionType"`
	NonKeyAttributes []string `json:"NonKeyAttributes"`
}

type dynamoProvisionedThroughput struct {
	ReadCapacityUnits  int64 `json:"ReadCapacityUnits"`
	WriteCapacityUnits int64 `json:"WriteCapacityUnits"`
}

type dynamoGlobalSecondaryIndex struct {
	IndexName             string                      `json:"IndexName"`
	KeySchema             []dynamoKeySchemaElement    `json:"KeySchema"`
	Projection            dynamoProjection            `json:"Projection"`
	ProvisionedThroughput dynamoProvisionedThroughput `json:"ProvisionedThroughput"`
}

// dynamoLocalSecondaryIndex mirrors AWS::DynamoDB::Table's
// LocalSecondaryIndexes entry. A local secondary index has no throughput of
// its own: it shares the table's capacity.
type dynamoLocalSecondaryIndex struct {
	IndexName  string                   `json:"IndexName"`
	KeySchema  []dynamoKeySchemaElement `json:"KeySchema"`
	Projection dynamoProjection         `json:"Projection"`
}

type dynamoStreamSpecification struct {
	StreamEnabled  bool   `json:"StreamEnabled"`
	StreamViewType string `json:"StreamViewType"`
}

type dynamoTimeToLive struct {
	AttributeName string `json:"AttributeName"`
	Enabled       bool   `json:"Enabled"`
}

type dynamoTableProperties struct {
	AttributeDefinitions    []dynamoAttributeDefinition  `json:"AttributeDefinitions"`
	KeySchema               []dynamoKeySchemaElement     `json:"KeySchema"`
	GlobalSecondaryIndexes  []dynamoGlobalSecondaryIndex `json:"GlobalSecondaryIndexes"`
	LocalSecondaryIndexes   []dynamoLocalSecondaryIndex  `json:"LocalSecondaryIndexes"`
	BillingMode             string                       `json:"BillingMode"`
	ProvisionedThroughput   dynamoProvisionedThroughput  `json:"ProvisionedThroughput"`
	StreamSpecification     dynamoStreamSpecification    `json:"StreamSpecification"`
	TimeToLiveSpecification dynamoTimeToLive             `json:"TimeToLiveSpecification"`
	TableName               string                       `json:"TableName"`
}

//nolint:gocyclo,gocognit // one provisioning step per table resource.
func (r *Runner) provisionTables(ctx context.Context, spec *Spec) error {
	backend, ok := r.backendForService("dynamodb")
	if !ok {
		return nil
	}
	if backend.HostURL == "" {
		return fmt.Errorf("the dynamodb backend has no loopback endpoint for the runner to provision tables")
	}
	client := newDynamoDBClient(backend.HostURL)
	for _, resource := range spec.Resources {
		if resource.Type != typeDynamoTable {
			continue
		}
		var props dynamoTableProperties
		if len(resource.Properties) > 0 {
			if err := json.Unmarshal(resource.Properties, &props); err != nil {
				return fmt.Errorf("parse DynamoDB table %s properties: %w", resource.LogicalID, err)
			}
		}
		name, err := resourceName(resource)
		if err != nil {
			return err
		}
		input := createTableInput(name, props)
		_, createErr := client.CreateTable(ctx, input)
		existed := createErr != nil && tableAlreadyExists(createErr)
		if createErr != nil && !existed {
			return fmt.Errorf("create local DynamoDB table %s for %s: %w", name, resource.LogicalID, createErr)
		}
		description, err := waitForTableActive(ctx, client, name)
		if err != nil {
			return fmt.Errorf("wait for local DynamoDB table %s: %w", name, err)
		}
		if existed && r.dataDir != "" {
			warnings, reconcileErr := reconcileTableDefinition(ctx, client, name, props, description)
			for _, warning := range warnings {
				r.logf("warning: %s", warning)
			}
			if reconcileErr != nil {
				return fmt.Errorf("reconcile local DynamoDB table %s for %s: %w", name, resource.LogicalID, reconcileErr)
			}
			description, err = waitForTableActive(ctx, client, name)
			if err != nil {
				return fmt.Errorf("wait for reconciled local DynamoDB table %s: %w", name, err)
			}
		}
		keySchema := make([]keySchemaAttribute, 0, len(props.KeySchema))
		for _, key := range props.KeySchema {
			keyType, ok := attributeType(props.AttributeDefinitions, key.AttributeName)
			if !ok {
				return fmt.Errorf("DynamoDB table %s key %s has no attribute definition", name, key.AttributeName)
			}
			keySchema = append(keySchema, keySchemaAttribute{Name: key.AttributeName, Type: keyType})
		}
		value := resourceValue{
			Type:      typeDynamoTable,
			Name:      name,
			ARN:       aws.ToString(description.TableArn),
			StreamARN: normalizeDynamoStreamARN(aws.ToString(description.LatestStreamArn), name),
		}
		r.resourceValues[resource.Stack+"/"+resource.LogicalID] = value
		r.tables[resource.Stack+"/"+resource.LogicalID] = tableInfo{
			Name:           name,
			KeySchema:      keySchema,
			StreamARN:      value.StreamARN,
			StreamViewType: props.StreamSpecification.StreamViewType,
		}
		if props.TimeToLiveSpecification.Enabled && strings.TrimSpace(props.TimeToLiveSpecification.AttributeName) != "" {
			if _, err := client.UpdateTimeToLive(ctx, &dynamodb.UpdateTimeToLiveInput{
				TableName: aws.String(name),
				TimeToLiveSpecification: &types.TimeToLiveSpecification{
					AttributeName: aws.String(props.TimeToLiveSpecification.AttributeName),
					Enabled:       aws.Bool(true),
				},
			}); err != nil && !ttlAlreadyEnabled(err) {
				return fmt.Errorf("enable local TTL on DynamoDB table %s: %w", name, err)
			}
			if r.ttlTables == nil {
				r.ttlTables = map[string]ttlTable{}
			}
			r.ttlTables[resource.Stack+"/"+resource.LogicalID] = ttlTable{
				Name:      name,
				Attribute: props.TimeToLiveSpecification.AttributeName,
				KeySchema: keySchema,
			}
		}
		r.logf("provisioned DynamoDB table %s for %s", name, resource.LogicalID)
	}
	return nil
}

func createTableInput(name string, props dynamoTableProperties) *dynamodb.CreateTableInput {
	input := &dynamodb.CreateTableInput{
		TableName:            aws.String(name),
		KeySchema:            make([]types.KeySchemaElement, 0, len(props.KeySchema)),
		AttributeDefinitions: make([]types.AttributeDefinition, 0, len(props.AttributeDefinitions)),
	}
	for _, key := range props.KeySchema {
		input.KeySchema = append(input.KeySchema, types.KeySchemaElement{
			AttributeName: aws.String(key.AttributeName),
			KeyType:       types.KeyType(key.KeyType),
		})
	}
	for _, attribute := range props.AttributeDefinitions {
		input.AttributeDefinitions = append(input.AttributeDefinitions, types.AttributeDefinition{
			AttributeName: aws.String(attribute.AttributeName),
			AttributeType: types.ScalarAttributeType(attribute.AttributeType),
		})
	}
	switch props.BillingMode {
	case "", string(types.BillingModeProvisioned):
		input.BillingMode = types.BillingModeProvisioned
		input.ProvisionedThroughput = &types.ProvisionedThroughput{
			ReadCapacityUnits:  aws.Int64(maxInt64(props.ProvisionedThroughput.ReadCapacityUnits, 5)),
			WriteCapacityUnits: aws.Int64(maxInt64(props.ProvisionedThroughput.WriteCapacityUnits, 5)),
		}
	default:
		input.BillingMode = types.BillingModePayPerRequest
	}
	for _, index := range props.GlobalSecondaryIndexes {
		converted := types.GlobalSecondaryIndex{
			IndexName: aws.String(index.IndexName),
			Projection: &types.Projection{
				ProjectionType:   types.ProjectionType(index.Projection.ProjectionType),
				NonKeyAttributes: append([]string(nil), index.Projection.NonKeyAttributes...),
			},
		}
		for _, key := range index.KeySchema {
			converted.KeySchema = append(converted.KeySchema, types.KeySchemaElement{
				AttributeName: aws.String(key.AttributeName),
				KeyType:       types.KeyType(key.KeyType),
			})
		}
		if input.BillingMode == types.BillingModeProvisioned {
			converted.ProvisionedThroughput = &types.ProvisionedThroughput{
				ReadCapacityUnits:  aws.Int64(maxInt64(index.ProvisionedThroughput.ReadCapacityUnits, 5)),
				WriteCapacityUnits: aws.Int64(maxInt64(index.ProvisionedThroughput.WriteCapacityUnits, 5)),
			}
		}
		input.GlobalSecondaryIndexes = append(input.GlobalSecondaryIndexes, converted)
	}
	for _, index := range props.LocalSecondaryIndexes {
		converted := types.LocalSecondaryIndex{
			IndexName: aws.String(index.IndexName),
			Projection: &types.Projection{
				ProjectionType:   types.ProjectionType(index.Projection.ProjectionType),
				NonKeyAttributes: append([]string(nil), index.Projection.NonKeyAttributes...),
			},
		}
		for _, key := range index.KeySchema {
			converted.KeySchema = append(converted.KeySchema, types.KeySchemaElement{
				AttributeName: aws.String(key.AttributeName),
				KeyType:       types.KeyType(key.KeyType),
			})
		}
		input.LocalSecondaryIndexes = append(input.LocalSecondaryIndexes, converted)
	}
	if props.StreamSpecification.StreamEnabled || strings.TrimSpace(props.StreamSpecification.StreamViewType) != "" {
		input.StreamSpecification = &types.StreamSpecification{
			StreamEnabled:  aws.Bool(true),
			StreamViewType: types.StreamViewType(props.StreamSpecification.StreamViewType),
		}
	}
	return input
}

func waitForTableActive(ctx context.Context, client *dynamodb.Client, name string) (*types.TableDescription, error) {
	deadline := time.Now().Add(30 * time.Second)
	var last *types.TableDescription
	for {
		out, err := client.DescribeTable(ctx, &dynamodb.DescribeTableInput{TableName: aws.String(name)})
		if err != nil {
			return nil, err
		}
		last = out.Table
		if out.Table != nil && out.Table.TableStatus == types.TableStatusActive {
			return out.Table, nil
		}
		if time.Now().After(deadline) {
			if last == nil {
				return nil, fmt.Errorf("DescribeTable returned no table")
			}
			return nil, fmt.Errorf("table status is %s", last.TableStatus)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// reconcileTableDefinition applies a re-run's definition to a table that
// already exists in --data-dir and returns the warnings for differences it
// cannot apply in place. A table this runner created without a declared local
// secondary index (the earlier runner ignored LocalSecondaryIndexes) and a
// global secondary index whose key attribute type drifted are reported and left
// as stored, because the calls that produce them succeed today and a new
// failure would break an existing --data-dir start. A table key-schema change
// and a global secondary index whose key schema or projection changed fail
// closed: UpdateTable cannot apply them. Missing global secondary indexes are
// created and ones the app no longer declares are deleted. Existing items are
// never dropped.
//
// https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html
// https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/LSI.html
func reconcileTableDefinition(ctx context.Context, client *dynamodb.Client, name string, props dynamoTableProperties, description *types.TableDescription) ([]string, error) {
	if description == nil {
		return nil, nil
	}
	if !sameKeySchema(description, props) {
		return nil, fmt.Errorf(
			"the table already exists with a different key schema; UpdateTable " +
				"\"Modifies the provisioned throughput settings, global secondary indexes, " +
				"DynamoDB Streams settings, or global table replica settings for a given table\", " +
				"so a key-schema change cannot be applied to existing state " +
				"(https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html)",
		)
	}
	actualTypes := map[string]string{}
	for _, definition := range description.AttributeDefinitions {
		actualTypes[aws.ToString(definition.AttributeName)] = string(definition.AttributeType)
	}
	wantedTypes := map[string]string{}
	for _, definition := range props.AttributeDefinitions {
		wantedTypes[definition.AttributeName] = definition.AttributeType
	}
	warnings := reconcileLocalSecondaryIndexes(name, description, props, actualTypes, wantedTypes)
	indexWarnings, err := reconcileGlobalSecondaryIndexes(ctx, client, name, props, description, actualTypes, wantedTypes)
	warnings = append(warnings, indexWarnings...)
	if err != nil {
		return warnings, err
	}
	return warnings, nil
}

// reconcileGlobalSecondaryIndexes creates a missing global secondary index,
// refuses one whose key schema or projection changed, warns about and keeps one
// whose only difference is a key attribute's declared type, and deletes one the
// app no longer declares. The type comparison is newer than the calls it
// guards: the earlier runner treated a type-only change as unchanged, so that
// call succeeds today and the difference is reported rather than turned into a
// new failure.
func reconcileGlobalSecondaryIndexes(
	ctx context.Context,
	client *dynamodb.Client,
	name string,
	props dynamoTableProperties,
	description *types.TableDescription,
	actualTypes, wantedTypes map[string]string,
) ([]string, error) {
	existing := map[string]types.GlobalSecondaryIndexDescription{}
	for _, index := range description.GlobalSecondaryIndexes {
		existing[aws.ToString(index.IndexName)] = index
	}
	var warnings []string
	wanted := map[string]bool{}
	for _, index := range props.GlobalSecondaryIndexes {
		wanted[index.IndexName] = true
		if current, ok := existing[index.IndexName]; ok {
			if !sameGlobalSecondaryIndex(current, index, actualTypes, wantedTypes) {
				if !sameIndexShapeIgnoringTypes(current.KeySchema, current.Projection, index.KeySchema, index.Projection) {
					return warnings, fmt.Errorf(
						"global secondary index %s already exists with a different key schema or projection; "+
							"UpdateTable cannot change an existing index's key schema or projection "+
							"(https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html), "+
							"and the local runner refuses to recreate the index over existing table data",
						index.IndexName,
					)
				}
				warnings = append(warnings, indexKeptWarning(
					name,
					"global secondary index",
					index.IndexName,
					"already exists but "+describeIndexDifference(current.KeySchema, current.Projection, index.KeySchema, index.Projection, actualTypes, wantedTypes),
					"a key attribute's type is part of the table and index definition and UpdateTable cannot change it "+
						"(https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_AttributeDefinition.html, "+
						"https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html)",
				))
			}
			continue
		}
		attributeDefinitions, err := newIndexAttributeDefinitions(index, actualTypes, wantedTypes)
		if err != nil {
			return warnings, err
		}
		create := &types.CreateGlobalSecondaryIndexAction{IndexName: aws.String(index.IndexName)}
		for _, key := range index.KeySchema {
			create.KeySchema = append(create.KeySchema, types.KeySchemaElement{
				AttributeName: aws.String(key.AttributeName),
				KeyType:       types.KeyType(key.KeyType),
			})
		}
		create.Projection = &types.Projection{
			ProjectionType:   types.ProjectionType(index.Projection.ProjectionType),
			NonKeyAttributes: append([]string(nil), index.Projection.NonKeyAttributes...),
		}
		if _, err := client.UpdateTable(ctx, &dynamodb.UpdateTableInput{
			TableName:            aws.String(name),
			AttributeDefinitions: attributeDefinitions,
			GlobalSecondaryIndexUpdates: []types.GlobalSecondaryIndexUpdate{{
				Create: create,
			}},
		}); err != nil {
			return warnings, fmt.Errorf("create global secondary index %s: %w", index.IndexName, err)
		}
		if err := waitForIndexActive(ctx, client, name, index.IndexName); err != nil {
			return warnings, err
		}
	}
	for indexName := range existing {
		if wanted[indexName] {
			continue
		}
		if _, err := client.UpdateTable(ctx, &dynamodb.UpdateTableInput{
			TableName: aws.String(name),
			GlobalSecondaryIndexUpdates: []types.GlobalSecondaryIndexUpdate{{
				Delete: &types.DeleteGlobalSecondaryIndexAction{IndexName: aws.String(indexName)},
			}},
		}); err != nil {
			return warnings, fmt.Errorf("delete global secondary index %s: %w", indexName, err)
		}
	}
	return warnings, nil
}

// sameKeySchema compares the key attributes and their declared types. A type
// change (S to N) keeps the names and roles but cannot be applied to existing
// items, so it is refused like any other key-schema change.
func sameKeySchema(description *types.TableDescription, props dynamoTableProperties) bool {
	actual, wanted := description.KeySchema, props.KeySchema
	if len(actual) != len(wanted) {
		return false
	}
	actualTypes := map[string]string{}
	for _, definition := range description.AttributeDefinitions {
		actualTypes[aws.ToString(definition.AttributeName)] = string(definition.AttributeType)
	}
	wantedTypes := map[string]string{}
	for _, definition := range props.AttributeDefinitions {
		wantedTypes[definition.AttributeName] = definition.AttributeType
	}
	for index := range actual {
		if aws.ToString(actual[index].AttributeName) != wanted[index].AttributeName {
			return false
		}
		if string(actual[index].KeyType) != wanted[index].KeyType {
			return false
		}
		if actualTypes[wanted[index].AttributeName] != wantedTypes[wanted[index].AttributeName] {
			return false
		}
	}
	return true
}

// sameGlobalSecondaryIndex compares the index key attributes, their declared
// types and the projection. A key attribute's type is part of the index
// definition: the table's AttributeDefinitions describe the key schema for the
// table and indexes, and UpdateTable changes indexes, not the type of an
// existing key attribute
// (https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_AttributeDefinition.html,
// https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html).
func sameGlobalSecondaryIndex(
	actual types.GlobalSecondaryIndexDescription,
	wanted dynamoGlobalSecondaryIndex,
	actualTypes, wantedTypes map[string]string,
) bool {
	return sameIndexShape(actual.KeySchema, actual.Projection, wanted.KeySchema, wanted.Projection, actualTypes, wantedTypes)
}

// newIndexAttributeDefinitions builds the AttributeDefinitions an UpdateTable
// call must carry when it creates a global secondary index: the API requires
// the key element(s) of the new index. A key attribute whose declared type
// differs from the existing table's definition is refused by name, because the
// index is built over the attribute's existing type and AWS refuses the
// mismatch rather than changing the table's key definition.
// https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html
// https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_AttributeDefinition.html
func newIndexAttributeDefinitions(index dynamoGlobalSecondaryIndex, actualTypes, wantedTypes map[string]string) ([]types.AttributeDefinition, error) {
	definitions := make([]types.AttributeDefinition, 0, len(index.KeySchema))
	for _, key := range index.KeySchema {
		wanted, defined := wantedTypes[key.AttributeName]
		if !defined {
			return nil, fmt.Errorf("global secondary index %s key %s has no attribute definition", index.IndexName, key.AttributeName)
		}
		if actual, exists := actualTypes[key.AttributeName]; exists && actual != wanted {
			return nil, fmt.Errorf(
				"global secondary index %s key %s is declared as %s but the existing table defines it as %s; "+
					"a key attribute's type is part of the table and index definition, and AWS refuses an index "+
					"whose key type differs from AttributeDefinitions "+
					"(https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_AttributeDefinition.html, "+
					"https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html)",
				index.IndexName, key.AttributeName, wanted, actual)
		}
		definitions = append(definitions, types.AttributeDefinition{
			AttributeName: aws.String(key.AttributeName),
			AttributeType: types.ScalarAttributeType(wanted),
		})
	}
	return definitions, nil
}

// reconcileLocalSecondaryIndexes reports every local-secondary-index difference
// as a warning and leaves the stored table unchanged. A local secondary index
// is created with the table and UpdateTable cannot add, modify or delete one,
// so a difference cannot be reconciled without dropping the table's data. The
// differences are not refused: one of them is produced by the earlier runner,
// which ignored LocalSecondaryIndexes and created a table without the indexes an
// app declares, and that --data-dir start succeeds today.
// https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/LSI.html
// https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html
func reconcileLocalSecondaryIndexes(table string, description *types.TableDescription, props dynamoTableProperties, actualTypes, wantedTypes map[string]string) []string {
	existing := map[string]types.LocalSecondaryIndexDescription{}
	for _, index := range description.LocalSecondaryIndexes {
		existing[aws.ToString(index.IndexName)] = index
	}
	wanted := map[string]dynamoLocalSecondaryIndex{}
	names := make([]string, 0, len(existing)+len(props.LocalSecondaryIndexes))
	for _, index := range props.LocalSecondaryIndexes {
		wanted[index.IndexName] = index
		names = append(names, index.IndexName)
	}
	seen := map[string]bool{}
	for name := range existing {
		if _, declared := wanted[name]; !declared {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	const rule = "a local secondary index is created with the table and UpdateTable cannot add, modify or delete one " +
		"(https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/LSI.html, " +
		"https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTable.html)"
	var warnings []string
	for _, name := range names {
		if seen[name] {
			continue
		}
		seen[name] = true
		current, exists := existing[name]
		definition, declared := wanted[name]
		switch {
		case exists && !declared:
			warnings = append(warnings, indexKeptWarning(table, "local secondary index", name,
				"exists on the table but the app no longer declares it", rule))
		case !exists && declared:
			warnings = append(warnings, indexKeptWarning(table, "local secondary index", name,
				"is declared by the app but the existing table has none", rule))
		case exists && declared && !sameLocalSecondaryIndex(current, definition, actualTypes, wantedTypes):
			warnings = append(warnings, indexKeptWarning(table, "local secondary index", name,
				"already exists but "+describeIndexDifference(current.KeySchema, current.Projection, definition.KeySchema, definition.Projection, actualTypes, wantedTypes), rule))
		}
	}
	return warnings
}

// sameLocalSecondaryIndex compares a local secondary index's order-sensitive
// key schema, its key attributes' declared types and its projection.
func sameLocalSecondaryIndex(
	actual types.LocalSecondaryIndexDescription,
	wanted dynamoLocalSecondaryIndex,
	actualTypes, wantedTypes map[string]string,
) bool {
	return sameIndexShape(actual.KeySchema, actual.Projection, wanted.KeySchema, wanted.Projection, actualTypes, wantedTypes)
}

// sameIndexShape is the comparison both index kinds share: the order-sensitive
// key schema, each key attribute's declared type and the projection.
func sameIndexShape(
	actualKeySchema []types.KeySchemaElement,
	actualProjection *types.Projection,
	wantedKeySchema []dynamoKeySchemaElement,
	wantedProjection dynamoProjection,
	actualTypes, wantedTypes map[string]string,
) bool {
	if !sameIndexShapeIgnoringTypes(actualKeySchema, actualProjection, wantedKeySchema, wantedProjection) {
		return false
	}
	for _, key := range wantedKeySchema {
		if actualTypes[key.AttributeName] != wantedTypes[key.AttributeName] {
			return false
		}
	}
	return true
}

// sameIndexShapeIgnoringTypes compares the key names and roles and the
// projection, but not the declared key attribute types. It distinguishes a
// type-only drift, which is reported and left as stored, from a shape change
// UpdateTable cannot apply, which still fails by name.
func sameIndexShapeIgnoringTypes(
	actualKeySchema []types.KeySchemaElement,
	actualProjection *types.Projection,
	wantedKeySchema []dynamoKeySchemaElement,
	wantedProjection dynamoProjection,
) bool {
	if !sameIndexKeySchemaShape(actualKeySchema, wantedKeySchema) {
		return false
	}
	if actualProjection == nil {
		return wantedProjection.ProjectionType == ""
	}
	if string(actualProjection.ProjectionType) != wantedProjection.ProjectionType {
		return false
	}
	if len(actualProjection.NonKeyAttributes) != len(wantedProjection.NonKeyAttributes) {
		return false
	}
	for index := range actualProjection.NonKeyAttributes {
		if actualProjection.NonKeyAttributes[index] != wantedProjection.NonKeyAttributes[index] {
			return false
		}
	}
	return true
}

// describeIndexDifference names what differs between a stored index and the
// app's declaration: the key schema, a key attribute's declared type or the
// projection.
func describeIndexDifference(
	actualKeySchema []types.KeySchemaElement,
	actualProjection *types.Projection,
	wantedKeySchema []dynamoKeySchemaElement,
	wantedProjection dynamoProjection,
	actualTypes, wantedTypes map[string]string,
) string {
	if !sameIndexKeySchemaShape(actualKeySchema, wantedKeySchema) {
		return fmt.Sprintf("the key schema differs (stored %s; declared %s)",
			formatActualKeySchema(actualKeySchema), formatWantedKeySchema(wantedKeySchema))
	}
	for _, key := range wantedKeySchema {
		actual, actualDefined := actualTypes[key.AttributeName]
		wanted, wantedDefined := wantedTypes[key.AttributeName]
		switch {
		case !wantedDefined:
			return fmt.Sprintf("the key attribute %s has no attribute definition in the app", key.AttributeName)
		case !actualDefined:
			return fmt.Sprintf("the key attribute %s is not defined by the existing table", key.AttributeName)
		case actual != wanted:
			return fmt.Sprintf("the key attribute %s is declared as %s while the index uses %s", key.AttributeName, wanted, actual)
		}
	}
	if formatActualProjection(actualProjection) != formatWantedProjection(wantedProjection) {
		return fmt.Sprintf("the projection differs (stored %s; declared %s)",
			formatActualProjection(actualProjection), formatWantedProjection(wantedProjection))
	}
	return "the stored definition differs from the app's declaration"
}

// sameIndexKeySchemaShape compares the order-sensitive key names and roles.
func sameIndexKeySchemaShape(actual []types.KeySchemaElement, wanted []dynamoKeySchemaElement) bool {
	if len(actual) != len(wanted) {
		return false
	}
	for index := range actual {
		if aws.ToString(actual[index].AttributeName) != wanted[index].AttributeName ||
			string(actual[index].KeyType) != wanted[index].KeyType {
			return false
		}
	}
	return true
}

const noIndexPart = "none"

func formatActualKeySchema(schema []types.KeySchemaElement) string {
	if len(schema) == 0 {
		return noIndexPart
	}
	parts := make([]string, 0, len(schema))
	for _, key := range schema {
		parts = append(parts, fmt.Sprintf("%s %s", aws.ToString(key.AttributeName), key.KeyType))
	}
	return strings.Join(parts, ", ")
}

func formatWantedKeySchema(schema []dynamoKeySchemaElement) string {
	if len(schema) == 0 {
		return noIndexPart
	}
	parts := make([]string, 0, len(schema))
	for _, key := range schema {
		parts = append(parts, fmt.Sprintf("%s %s", key.AttributeName, key.KeyType))
	}
	return strings.Join(parts, ", ")
}

func formatActualProjection(projection *types.Projection) string {
	if projection == nil {
		return noIndexPart
	}
	if len(projection.NonKeyAttributes) == 0 {
		return string(projection.ProjectionType)
	}
	return fmt.Sprintf("%s (%s)", projection.ProjectionType, strings.Join(projection.NonKeyAttributes, ", "))
}

func formatWantedProjection(projection dynamoProjection) string {
	if projection.ProjectionType == "" {
		return noIndexPart
	}
	if len(projection.NonKeyAttributes) == 0 {
		return projection.ProjectionType
	}
	return fmt.Sprintf("%s (%s)", projection.ProjectionType, strings.Join(projection.NonKeyAttributes, ", "))
}

// indexKeptWarning is the one clear line a run logs when an existing table
// keeps a stored definition the app declares differently: the table, the
// index, what differs, the AWS rule that prevents an in-place change and how to
// recreate the table so the declared definition applies.
func indexKeptWarning(table, kind, index, difference, rule string) string {
	return fmt.Sprintf(
		"local DynamoDB table %s keeps its stored definition: %s %s %s; %s, so it cannot be reconciled in place; "+
			"to apply the declared definition, recreate the table (for example, remove <data-dir>/dynamodb while the run is stopped, or start without --data-dir)",
		table, kind, index, difference, rule,
	)
}

func waitForIndexActive(ctx context.Context, client *dynamodb.Client, table, index string) error {
	deadline := time.Now().Add(30 * time.Second)
	for {
		out, err := client.DescribeTable(ctx, &dynamodb.DescribeTableInput{TableName: aws.String(table)})
		if err != nil {
			return fmt.Errorf("describe table %s while waiting for index %s: %w", table, index, err)
		}
		for _, candidate := range out.Table.GlobalSecondaryIndexes {
			if aws.ToString(candidate.IndexName) == index {
				if candidate.IndexStatus == types.IndexStatusActive {
					return nil
				}
				break
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("global secondary index %s on table %s did not become ACTIVE", index, table)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func attributeType(definitions []dynamoAttributeDefinition, name string) (string, bool) {
	for _, definition := range definitions {
		if definition.AttributeName == name {
			return definition.AttributeType, true
		}
	}
	return "", false
}

func maxInt64(value, fallback int64) int64 {
	if value > 0 {
		return value
	}
	return fallback
}

type sqsQueueProperties struct {
	QueueName                     string          `json:"QueueName"`
	VisibilityTimeout             int             `json:"VisibilityTimeout"`
	MessageRetentionPeriod        int             `json:"MessageRetentionPeriod"`
	ReceiveMessageWaitTimeSeconds int             `json:"ReceiveMessageWaitTimeSeconds"`
	DelaySeconds                  int             `json:"DelaySeconds"`
	FifoQueue                     bool            `json:"FifoQueue"`
	ContentBasedDeduplication     bool            `json:"ContentBasedDeduplication"`
	RedrivePolicy                 json.RawMessage `json:"RedrivePolicy"`
}

// localQueuePlan is one declared SQS queue resolved to the identity both the
// ElasticMQ startup configuration and the provisioning pass use. deadLetterName
// and maxReceiveCount carry the template's redrive policy when it declares one.
type localQueuePlan struct {
	resource        ResourceSpec
	name            string
	props           sqsQueueProperties
	deadLetterName  string
	maxReceiveCount int
}

// localQueuePlans resolves every AWS::SQS::Queue in the assembly. The startup
// configuration and the API path both render from these plans, so they cannot
// disagree about a queue's name or its redrive target.
//
// Resources are keyed by stack AND logical id: a logical id is unique only
// inside its stack, so an assembly that composes two same-named stacks declares
// "Dead" twice, and bare-id lookup would let one stack's queue redrive into the
// other stack's dead-letter queue. CloudFormation's Fn::GetAtt resolves inside
// the declaring stack, so a cross-stack reference is refused rather than
// resolved.
func localQueuePlans(spec *Spec) ([]localQueuePlan, error) {
	byQualifiedID := make(map[string]ResourceSpec, len(spec.Resources))
	for _, resource := range spec.Resources {
		byQualifiedID[resource.Stack+"/"+resource.LogicalID] = resource
	}
	plans := make([]localQueuePlan, 0, len(spec.Resources))
	for _, resource := range spec.Resources {
		if resource.Type != typeSQSQueue {
			continue
		}
		var props sqsQueueProperties
		if len(resource.Properties) > 0 {
			if err := json.Unmarshal(resource.Properties, &props); err != nil {
				return nil, fmt.Errorf("parse SQS queue %s properties: %w", resource.LogicalID, err)
			}
		}
		name, err := resourceName(resource)
		if err != nil {
			return nil, err
		}
		plan := localQueuePlan{resource: resource, name: name, props: props}
		if len(props.RedrivePolicy) > 0 {
			targetID, count, err := parseRedrivePolicy(resource, props.RedrivePolicy)
			if err != nil {
				return nil, err
			}
			target, ok := byQualifiedID[resource.Stack+"/"+targetID]
			if !ok {
				return nil, fmt.Errorf("SQS queue %s redrive target %s was not provisioned in stack %s",
					resource.LogicalID, targetID, resource.Stack)
			}
			targetName, err := resourceName(target)
			if err != nil {
				return nil, err
			}
			plan.deadLetterName = targetName
			plan.maxReceiveCount = count
		}
		plans = append(plans, plan)
	}
	return plans, nil
}

func (r *Runner) provisionQueues(ctx context.Context, spec *Spec) error {
	backend, networkEndpoint, client, err := r.sqsProvisioner()
	if err != nil || client == nil {
		return err
	}
	plans, err := localQueuePlans(spec)
	if err != nil {
		return err
	}
	for _, plan := range plans {
		if err := r.ensureLocalQueue(ctx, client, networkEndpoint, plan); err != nil {
			return err
		}
	}
	if r.dataDir == "" {
		return r.applyRedrivePolicies(ctx, client, backend, spec)
	}
	// A --data-dir run reconciles every queue against the template: the restored
	// definition may predate a change. The queue must exist first, so this pass
	// runs after every queue in the plan is present.
	for _, plan := range plans {
		value, ok := r.resourceValues[plan.resource.Stack+"/"+plan.resource.LogicalID]
		if !ok {
			return fmt.Errorf("SQS queue %s was not provisioned", plan.resource.LogicalID)
		}
		hostURL, err := hostQueueURL(value.URL, backend.HostURL)
		if err != nil {
			return fmt.Errorf("rewrite local SQS queue %s URL for the runner: %w", plan.name, err)
		}
		if err := r.reconcileLocalQueue(ctx, client, plan, hostURL); err != nil {
			return err
		}
	}
	return nil
}

// ensureLocalQueue makes one declared queue exist and records its local URL and
// ARN. A queue the SQS backend's startup configuration declared is waited for,
// never created through the API: ElasticMQ's messages-storage restore creates it
// while its REST listener is already answering, and a concurrent CreateQueue
// with a different definition (the runner's lacks the redrive policy the restore
// carries) makes the restore return QueueAlreadyExists, which the server treats
// as fatal. A queue added later (a watch reload) or an ephemeral run keeps the
// API path.
func (r *Runner) ensureLocalQueue(ctx context.Context, client *sqs.Client, networkEndpoint Endpoint, plan localQueuePlan) error {
	queueURL := ""
	if r.dataDir != "" && r.sqsStartupQueues[plan.name] {
		var err error
		queueURL, err = r.waitForStartupQueue(ctx, client, plan.name)
		if err != nil {
			return err
		}
	} else {
		created, err := client.CreateQueue(ctx, &sqs.CreateQueueInput{
			QueueName:  aws.String(plan.name),
			Attributes: queueAttributes(plan.props),
		})
		if err != nil && !queueAlreadyExists(err) {
			return fmt.Errorf("create local SQS queue %s for %s: %w", plan.name, plan.resource.LogicalID, err)
		}
		if created != nil {
			queueURL = aws.ToString(created.QueueUrl)
		}
		if queueURL == "" {
			found, findErr := client.GetQueueUrl(ctx, &sqs.GetQueueUrlInput{QueueName: aws.String(plan.name)})
			if findErr != nil {
				return fmt.Errorf("find local SQS queue %s for %s: %w", plan.name, plan.resource.LogicalID, findErr)
			}
			queueURL = aws.ToString(found.QueueUrl)
		}
	}
	networkURL, err := rewriteQueueURL(queueURL, networkEndpoint.URL)
	if err != nil {
		return fmt.Errorf("rewrite local SQS queue %s URL: %w", plan.name, err)
	}
	r.resourceValues[plan.resource.Stack+"/"+plan.resource.LogicalID] = resourceValue{
		Type: typeSQSQueue,
		Name: plan.name,
		URL:  networkURL,
		ARN:  localSourceARN(backendSQS, plan.name),
	}
	r.logf("provisioned SQS queue %s for %s", plan.name, plan.resource.LogicalID)
	return nil
}

// sqsStartupQueueTimeout bounds how long provisioning waits for a queue the
// startup configuration declared. The restore creates queues before it restores
// their messages, so a queue that never appears means the backend failed to
// start; the error names that and points at the backend log.
var (
	sqsStartupQueueTimeout      = backendReadyTimeout
	sqsStartupQueuePollInterval = 100 * time.Millisecond
)

func (r *Runner) waitForStartupQueue(ctx context.Context, client *sqs.Client, name string) (string, error) {
	deadline := time.Now().Add(sqsStartupQueueTimeout)
	var lastErr error
	for {
		found, err := client.GetQueueUrl(ctx, &sqs.GetQueueUrlInput{QueueName: aws.String(name)})
		if err == nil {
			if queueURL := aws.ToString(found.QueueUrl); queueURL != "" {
				return queueURL, nil
			}
			lastErr = fmt.Errorf("the backend answered without a queue URL")
		} else {
			lastErr = err
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return "", fmt.Errorf("wait for ElasticMQ queue %s from the startup configuration: %w", name, ctxErr)
		}
		if !time.Now().Before(deadline) {
			if lastErr == nil {
				lastErr = fmt.Errorf("the queue was not found")
			}
			return "", fmt.Errorf(
				"ElasticMQ did not create queue %s from its startup configuration within %s: %w (the backend log names the startup failure)",
				name, sqsStartupQueueTimeout, lastErr,
			)
		}
		select {
		case <-ctx.Done():
			return "", fmt.Errorf("wait for ElasticMQ queue %s from the startup configuration: %w", name, ctx.Err())
		case <-time.After(sqsStartupQueuePollInterval):
		}
	}
}

// The pinned image's defaults for a queue created without the attribute:
// https://github.com/softwaremill/elasticmq/blob/v1.7.1/core/src/main/scala/org/elasticmq/CreateQueueDefaults.scala
const (
	localSQSDefaultVisibilityTimeout  = 30
	localSQSDefaultDelaySeconds       = 0
	localSQSDefaultReceiveWaitSeconds = 0
)

// reconcileLocalQueue makes an existing queue match the template. ElasticMQ's
// messages-storage restore prefers the persisted definition over the startup
// configuration, so a queue's attributes can lag a template change; this pass
// applies the writable attributes (visibility, delay, receive wait, redrive) and
// refuses, naming the queue and the attribute, when the difference is one the
// pinned image cannot apply to an existing queue: FifoQueue and
// ContentBasedDeduplication are creation-time attributes, and SetQueueAttributes
// cannot clear a redrive policy (an empty RedrivePolicy fails to parse).
func (r *Runner) reconcileLocalQueue(ctx context.Context, client *sqs.Client, plan localQueuePlan, hostURL string) error {
	current, err := client.GetQueueAttributes(ctx, &sqs.GetQueueAttributesInput{
		QueueUrl:       aws.String(hostURL),
		AttributeNames: []sqstypes.QueueAttributeName{sqstypes.QueueAttributeNameAll},
	})
	if err != nil {
		return fmt.Errorf("read local SQS queue %s attributes: %w", plan.name, err)
	}
	attributes := current.Attributes
	restoredFifo := attributes[string(sqstypes.QueueAttributeNameFifoQueue)] == boolTrue
	if restoredFifo != plan.props.FifoQueue {
		return fmt.Errorf(
			"local SQS queue %s: FifoQueue is %t on the restored queue but the template declares %t; ElasticMQ cannot change a creation-time attribute on an existing queue, so --data-dir refuses instead of starting with the stale value (remove the data directory's sqs state or restore the declared value)",
			plan.name, restoredFifo, plan.props.FifoQueue,
		)
	}
	if plan.props.FifoQueue {
		restoredDedup := attributes[string(sqstypes.QueueAttributeNameContentBasedDeduplication)] == boolTrue
		if restoredDedup != plan.props.ContentBasedDeduplication {
			return fmt.Errorf(
				"local SQS queue %s: ContentBasedDeduplication is %t on the restored queue but the template declares %t; ElasticMQ cannot change a creation-time attribute on an existing queue, so --data-dir refuses instead of starting with the stale value (remove the data directory's sqs state or restore the declared value)",
				plan.name, restoredDedup, plan.props.ContentBasedDeduplication,
			)
		}
	}
	changes := map[string]string{}
	desired := map[sqstypes.QueueAttributeName]string{
		sqstypes.QueueAttributeNameVisibilityTimeout:             strconv.Itoa(queueSecondsOr(plan.props.VisibilityTimeout, localSQSDefaultVisibilityTimeout)),
		sqstypes.QueueAttributeNameDelaySeconds:                  strconv.Itoa(queueSecondsOr(plan.props.DelaySeconds, localSQSDefaultDelaySeconds)),
		sqstypes.QueueAttributeNameReceiveMessageWaitTimeSeconds: strconv.Itoa(queueSecondsOr(plan.props.ReceiveMessageWaitTimeSeconds, localSQSDefaultReceiveWaitSeconds)),
	}
	for name, value := range desired {
		if attributes[string(name)] != value {
			changes[string(name)] = value
		}
	}
	currentRedrive, hasRedrive := parseRedrivePolicyValue(attributes[string(sqstypes.QueueAttributeNameRedrivePolicy)])
	if plan.deadLetterName != "" {
		if !hasRedrive || currentRedrive.name != plan.deadLetterName || currentRedrive.maxReceiveCount != plan.maxReceiveCount {
			encoded, encodeErr := json.Marshal(map[string]any{
				"deadLetterTargetArn": localSourceARN(backendSQS, plan.deadLetterName),
				"maxReceiveCount":     plan.maxReceiveCount,
			})
			if encodeErr != nil {
				return encodeErr
			}
			changes[string(sqstypes.QueueAttributeNameRedrivePolicy)] = string(encoded)
		}
	} else if hasRedrive {
		return fmt.Errorf(
			"local SQS queue %s: the restored queue has a RedrivePolicy to %s, but the template declares none; ElasticMQ 1.7.1 cannot clear a RedrivePolicy on an existing queue, so --data-dir refuses instead of starting with the stale policy (remove the data directory's sqs state or declare the redrive again)",
			plan.name, currentRedrive.name,
		)
	}
	if len(changes) == 0 {
		return nil
	}
	if _, err := client.SetQueueAttributes(ctx, &sqs.SetQueueAttributesInput{
		QueueUrl:   aws.String(hostURL),
		Attributes: changes,
	}); err != nil {
		return fmt.Errorf("reconcile local SQS queue %s for %s: %w", plan.name, plan.resource.LogicalID, err)
	}
	r.logf("reconciled local SQS queue %s: %s", plan.name, describeQueueChanges(changes))
	return nil
}

// localRedrivePolicy is the part of a queue's RedrivePolicy the runner compares.
// ElasticMQ rewrites the ARN to its own region and account, so only the target
// queue name and the receive count are stable across a restore.
type localRedrivePolicy struct {
	name            string
	maxReceiveCount int
}

func parseRedrivePolicyValue(value string) (localRedrivePolicy, bool) {
	if strings.TrimSpace(value) == "" {
		return localRedrivePolicy{}, false
	}
	var policy struct {
		DeadLetterTargetARN string `json:"deadLetterTargetArn"`
		MaxReceiveCount     int    `json:"maxReceiveCount"`
	}
	if err := json.Unmarshal([]byte(value), &policy); err != nil {
		return localRedrivePolicy{}, false
	}
	name := policy.DeadLetterTargetARN
	if index := strings.LastIndex(name, ":"); index >= 0 {
		name = name[index+1:]
	}
	if name == "" {
		return localRedrivePolicy{}, false
	}
	return localRedrivePolicy{name: name, maxReceiveCount: policy.MaxReceiveCount}, true
}

func queueSecondsOr(value, fallback int) int {
	if value > 0 {
		return value
	}
	return fallback
}

func describeQueueChanges(changes map[string]string) string {
	names := make([]string, 0, len(changes))
	for name := range changes {
		names = append(names, name)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, name := range names {
		parts = append(parts, name+"="+changes[name])
	}
	return strings.Join(parts, ", ")
}

func (r *Runner) sqsProvisioner() (backendProcess, Endpoint, *sqs.Client, error) {
	backend, ok := r.backendForService(backendSQS)
	if !ok {
		return backendProcess{}, Endpoint{}, nil, nil
	}
	if backend.HostURL == "" {
		return backendProcess{}, Endpoint{}, nil, fmt.Errorf("the sqs backend has no loopback endpoint for the runner to provision queues")
	}
	networkEndpoint, ok := endpointForService(backend.Endpoints, backendSQS)
	if !ok {
		return backendProcess{}, Endpoint{}, nil, fmt.Errorf("the sqs backend has no network endpoint for function containers")
	}
	return backend, networkEndpoint, newSQSClient(backend.HostURL), nil
}

// applyRedrivePolicies sets redrive after every queue exists. ElasticMQ
// rewrites the ARN to its own local account; the policy is still the
// template's maxReceiveCount and target.
func (r *Runner) applyRedrivePolicies(ctx context.Context, client *sqs.Client, backend backendProcess, spec *Spec) error {
	for _, resource := range spec.Resources {
		if resource.Type != typeSQSQueue || len(resource.Properties) == 0 {
			continue
		}
		var props sqsQueueProperties
		if err := json.Unmarshal(resource.Properties, &props); err != nil {
			return fmt.Errorf("parse SQS queue %s properties: %w", resource.LogicalID, err)
		}
		if len(props.RedrivePolicy) == 0 {
			continue
		}
		value, ok := r.resourceValues[resource.Stack+"/"+resource.LogicalID]
		if !ok {
			return fmt.Errorf("SQS queue %s was not provisioned", resource.LogicalID)
		}
		policy, err := r.redrivePolicy(resource, props.RedrivePolicy)
		if err != nil {
			return err
		}
		hostURL, err := hostQueueURL(value.URL, backend.HostURL)
		if err != nil {
			return fmt.Errorf("rewrite local SQS queue %s URL for the runner: %w", value.Name, err)
		}
		if _, err := client.SetQueueAttributes(ctx, &sqs.SetQueueAttributesInput{
			QueueUrl:   aws.String(hostURL),
			Attributes: policy,
		}); err != nil {
			return fmt.Errorf("set redrive policy on local SQS queue %s: %w", value.Name, err)
		}
	}
	return nil
}

// parseRedrivePolicy reads the template's redrive reference and receive count.
// The reference names a logical id; the caller resolves the target it can see.
func parseRedrivePolicy(resource ResourceSpec, raw json.RawMessage) (string, int, error) {
	var policy struct {
		DeadLetterTargetARN json.RawMessage `json:"deadLetterTargetArn"`
		MaxReceiveCount     json.RawMessage `json:"maxReceiveCount"`
	}
	if err := json.Unmarshal(raw, &policy); err != nil {
		return "", 0, fmt.Errorf("parse SQS queue %s redrive policy: %w", resource.LogicalID, err)
	}
	refs := refsIn(policy.DeadLetterTargetARN)
	if len(refs) == 0 {
		return "", 0, fmt.Errorf("SQS queue %s redrive policy has no dead-letter queue reference", resource.LogicalID)
	}
	count, err := parseIntJSON(policy.MaxReceiveCount)
	if err != nil || count <= 0 {
		return "", 0, fmt.Errorf("SQS queue %s redrive maxReceiveCount is invalid", resource.LogicalID)
	}
	return refs[0].ID, count, nil
}

func (r *Runner) redrivePolicy(resource ResourceSpec, raw json.RawMessage) (map[string]string, error) {
	targetID, count, err := parseRedrivePolicy(resource, raw)
	if err != nil {
		return nil, err
	}
	target, ok := r.resourceValues[resource.Stack+"/"+targetID]
	if !ok {
		return nil, fmt.Errorf("SQS queue %s redrive target %s was not provisioned", resource.LogicalID, targetID)
	}
	encoded, err := json.Marshal(map[string]any{
		"deadLetterTargetArn": target.ARN,
		"maxReceiveCount":     count,
	})
	if err != nil {
		return nil, err
	}
	return map[string]string{"RedrivePolicy": string(encoded)}, nil
}

func parseIntJSON(raw json.RawMessage) (int, error) {
	var number int
	if err := json.Unmarshal(raw, &number); err == nil {
		return number, nil
	}
	var text string
	if err := json.Unmarshal(raw, &text); err != nil {
		return 0, err
	}
	return strconv.Atoi(strings.TrimSpace(text))
}

func queueAttributes(props sqsQueueProperties) map[string]string {
	attributes := map[string]string{}
	if props.VisibilityTimeout > 0 {
		attributes[string(sqstypes.QueueAttributeNameVisibilityTimeout)] = strconv.Itoa(props.VisibilityTimeout)
	}
	if props.MessageRetentionPeriod > 0 {
		attributes[string(sqstypes.QueueAttributeNameMessageRetentionPeriod)] = strconv.Itoa(props.MessageRetentionPeriod)
	}
	if props.ReceiveMessageWaitTimeSeconds > 0 {
		attributes[string(sqstypes.QueueAttributeNameReceiveMessageWaitTimeSeconds)] = strconv.Itoa(props.ReceiveMessageWaitTimeSeconds)
	}
	if props.DelaySeconds > 0 {
		attributes[string(sqstypes.QueueAttributeNameDelaySeconds)] = strconv.Itoa(props.DelaySeconds)
	}
	if props.FifoQueue {
		attributes[string(sqstypes.QueueAttributeNameFifoQueue)] = boolTrue
	}
	if props.ContentBasedDeduplication {
		attributes[string(sqstypes.QueueAttributeNameContentBasedDeduplication)] = boolTrue
	}
	return attributes
}

func endpointForService(endpoints []Endpoint, service string) (Endpoint, bool) {
	for _, endpoint := range endpoints {
		if endpoint.Service == service {
			return endpoint, true
		}
	}
	return Endpoint{}, false
}

func rewriteQueueURL(raw, base string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return "", err
	}
	target, err := url.Parse(strings.TrimSpace(base))
	if err != nil {
		return "", err
	}
	if target.Scheme == "" || target.Host == "" {
		return "", fmt.Errorf("base endpoint %q is not an absolute URL", base)
	}
	parsed.Scheme = target.Scheme
	parsed.Host = target.Host
	return parsed.String(), nil
}

func hostQueueURL(networkURL, hostBase string) (string, error) {
	return rewriteQueueURL(networkURL, hostBase)
}

func tableAlreadyExists(err error) bool {
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "resourceinuseexception") || strings.Contains(message, "table already exists")
}

func ttlAlreadyEnabled(err error) bool {
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "timetolivealreadyenabled") ||
		strings.Contains(message, "timetolive is already enabled") ||
		strings.Contains(message, "time to live is already enabled")
}

func queueAlreadyExists(err error) bool {
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "queuealreadyexists") || strings.Contains(message, "queue already exists") ||
		strings.Contains(message, "queueexists")
}

func resourceDescription(resource ResourceSpec) (string, error) {
	var props struct {
		Description string `json:"Description"`
	}
	if len(resource.Properties) > 0 {
		if err := json.Unmarshal(resource.Properties, &props); err != nil {
			return "", fmt.Errorf("parse KMS key %s properties: %w", resource.LogicalID, err)
		}
	}
	description := strings.TrimSpace(props.Description)
	if description == "" {
		description = "AppTheory local key " + resource.LogicalID
	}
	return description, nil
}

func alreadyExists(err error) bool {
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "bucketalreadyownedbyyou") ||
		strings.Contains(message, "bucketalreadyexists")
}

// backendForService returns the running backend that provides a service.
func (r *Runner) backendForService(service string) (backendProcess, bool) {
	for _, backend := range r.backends {
		for _, endpoint := range backend.Endpoints {
			if endpoint.Service == service {
				return backend, true
			}
		}
	}
	return backendProcess{}, false
}
