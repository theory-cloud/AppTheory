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
exports.AppTheoryEnhancedSecurity = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const cloudwatch = __importStar(require("aws-cdk-lib/aws-cloudwatch"));
const ec2 = __importStar(require("aws-cdk-lib/aws-ec2"));
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const logs = __importStar(require("aws-cdk-lib/aws-logs"));
const secretsmanager = __importStar(require("aws-cdk-lib/aws-secretsmanager"));
const wafv2 = __importStar(require("aws-cdk-lib/aws-wafv2"));
const constructs_1 = require("constructs");
class AppTheoryEnhancedSecurity extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryEnhancedSecurity", version: "7.12.0-rc.1" };
    securityGroup;
    waf;
    secrets;
    vpcFlowLogsGroup;
    securityMetrics;
    vpcEndpoints;
    applicationName;
    environment;
    constructor(scope, id, props) {
        super(scope, id);
        this.secrets = {};
        this.securityMetrics = {};
        this.vpcEndpoints = {};
        const enableWaf = props.enableWaf ?? true;
        const enableVpcFlowLogs = props.enableVpcFlowLogs ?? true;
        this.environment = props.environment ?? "production";
        this.applicationName = props.applicationName ?? "apptheory-app";
        const wafConfig = props.wafConfig ?? {
            enableRateLimit: true,
            rateLimit: 2000,
            enableSQLiProtection: true,
            enableXSSProtection: true,
            enableKnownBadInputs: true,
        };
        const vpcEndpointConfig = props.vpcEndpointConfig ?? {
            enableSecretsManager: true,
            enableCloudWatchLogs: true,
            enableXRay: true,
            enableKms: false,
            enableCloudWatchMonitoring: false,
            privateDnsEnabled: true,
        };
        this.securityGroup = this.createSecurityGroup({
            vpc: props.vpc,
            ingressRules: props.ingressRules ?? [],
            egressRules: props.egressRules ?? [],
        });
        if (enableWaf) {
            const builder = new WafBuilder(this, wafConfig, this.applicationName, this.environment);
            this.waf = builder.build();
        }
        this.createSecrets(props.secrets ?? [], this.applicationName, this.environment);
        this.createVpcEndpoints(props.vpc, vpcEndpointConfig);
        if (enableVpcFlowLogs) {
            this.vpcFlowLogsGroup = this.enableVpcFlowLogs(props.vpc, this.applicationName);
        }
        this.configureSecurityMonitoring();
    }
    wafWebAcl() {
        if (!this.waf) {
            throw new Error("WAF is not enabled");
        }
        return this.waf;
    }
    securityGroupResource() {
        return this.securityGroup;
    }
    secret(name) {
        const secret = this.secrets[name];
        if (!secret) {
            throw new Error(`unknown secret: ${name}`);
        }
        return secret;
    }
    vpcEndpoint(name) {
        const endpoint = this.vpcEndpoints[name];
        if (!endpoint) {
            throw new Error(`unknown VPC endpoint: ${name}`);
        }
        return endpoint;
    }
    securityMetric(name) {
        const metric = this.securityMetrics[name];
        if (!metric) {
            throw new Error(`unknown security metric: ${name}`);
        }
        return metric;
    }
    addCustomSecurityRule(rule, direction) {
        if (direction === "ingress") {
            this.securityGroup.addIngressRule(rule.source, portForRule(rule.port, rule.protocol), rule.description, false);
            this.createSecurityRuleMetric("ingress_custom", rule);
            return;
        }
        this.securityGroup.addEgressRule(rule.source, portForRule(rule.port, rule.protocol), rule.description, false);
        this.createSecurityRuleMetric("egress_custom", rule);
    }
    createSecurityGroup(args) {
        const group = new ec2.SecurityGroup(this, "SecurityGroup", {
            vpc: args.vpc,
            description: `Security group for ${this.applicationName}`,
            allowAllOutbound: false,
            disableInlineRules: true,
        });
        for (let i = 0; i < args.ingressRules.length; i++) {
            const rule = args.ingressRules[i];
            group.addIngressRule(rule.source, portForRule(rule.port, rule.protocol), rule.description, false);
            this.createSecurityRuleMetric(`IngressRule${i}`, rule);
        }
        for (let i = 0; i < args.egressRules.length; i++) {
            const rule = args.egressRules[i];
            group.addEgressRule(rule.source, portForRule(rule.port, rule.protocol), rule.description, false);
            this.createSecurityRuleMetric(`EgressRule${i}`, rule);
        }
        group.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "Allow HTTPS to AWS services", false);
        group.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.udp(53), "Allow DNS resolution", false);
        aws_cdk_lib_1.Tags.of(group).add("Environment", this.environment);
        aws_cdk_lib_1.Tags.of(group).add("Application", this.applicationName);
        aws_cdk_lib_1.Tags.of(group).add("SecurityLevel", "Enhanced");
        return group;
    }
    createSecurityRuleMetric(ruleId, rule) {
        const metricName = `Traffic_${ruleId}`;
        this.securityMetrics[metricName] = new cloudwatch.Metric({
            namespace: "Security/NetworkRules",
            metricName,
            dimensionsMap: {
                RuleId: ruleId,
                Port: String(Math.trunc(rule.port)),
                Protocol: String(rule.protocol),
            },
            statistic: "Sum",
            period: aws_cdk_lib_1.Duration.minutes(5),
        });
    }
    createSecrets(configs, applicationName, environment) {
        for (const config of configs) {
            const secret = new secretsmanager.Secret(this, config.name, {
                description: config.description,
                removalPolicy: aws_cdk_lib_1.RemovalPolicy.RETAIN,
                ...(config.template
                    ? {
                        generateSecretString: {
                            secretStringTemplate: config.template,
                            generateStringKey: config.generateKey ?? "password",
                            excludeCharacters: config.excludeChars ?? "",
                            passwordLength: config.length ?? 32,
                            excludePunctuation: true,
                            excludeNumbers: false,
                            excludeLowercase: false,
                            excludeUppercase: false,
                            requireEachIncludedType: true,
                        },
                    }
                    : {}),
            });
            if (config.enableRotation) {
                const rotationSchedule = {
                    ...(config.rotationSchedule ?? { automaticallyAfter: aws_cdk_lib_1.Duration.days(30) }),
                    ...(config.rotationLambda ? { rotationLambda: config.rotationLambda } : {}),
                };
                secret.addRotationSchedule(`${config.name}Rotation`, rotationSchedule);
            }
            aws_cdk_lib_1.Tags.of(secret).add("Environment", environment);
            aws_cdk_lib_1.Tags.of(secret).add("Application", applicationName);
            aws_cdk_lib_1.Tags.of(secret).add("DataClassification", "Confidential");
            this.secrets[config.name] = secret;
        }
    }
    createVpcEndpoints(vpc, config) {
        const privateDnsEnabled = config.privateDnsEnabled ?? true;
        const mk = (name, service) => new ec2.InterfaceVpcEndpoint(this, `${name}Endpoint`, {
            vpc,
            service,
            securityGroups: [this.securityGroup],
            privateDnsEnabled,
            subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        });
        if (config.enableSecretsManager) {
            this.vpcEndpoints["SecretsManager"] = mk("SecretsManager", ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER);
        }
        if (config.enableCloudWatchLogs) {
            this.vpcEndpoints["CloudWatchLogs"] = mk("CloudWatchLogs", ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS);
        }
        if (config.enableXRay) {
            this.vpcEndpoints["XRay"] = mk("XRay", ec2.InterfaceVpcEndpointAwsService.XRAY);
        }
        if (config.enableKms) {
            this.vpcEndpoints["KMS"] = mk("KMS", ec2.InterfaceVpcEndpointAwsService.KMS);
        }
        if (config.enableCloudWatchMonitoring) {
            this.vpcEndpoints["CloudWatchMonitoring"] = mk("CloudWatchMonitoring", ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_MONITORING);
        }
    }
    enableVpcFlowLogs(vpc, applicationName) {
        const logGroup = new logs.LogGroup(this, "VPCFlowLogsGroup", {
            logGroupName: `/aws/vpc/flowlogs/${applicationName}`,
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: aws_cdk_lib_1.RemovalPolicy.DESTROY,
        });
        const role = new iam.Role(this, "VPCFlowLogsRole", {
            assumedBy: new iam.ServicePrincipal("vpc-flow-logs.amazonaws.com"),
            inlinePolicies: {
                FlowLogsDeliveryRolePolicy: new iam.PolicyDocument({
                    statements: [
                        new iam.PolicyStatement({
                            actions: ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogGroups", "logs:DescribeLogStreams"],
                            resources: [logGroup.logGroupArn],
                        }),
                    ],
                }),
            },
        });
        new ec2.FlowLog(this, "VPCFlowLogs", {
            resourceType: ec2.FlowLogResourceType.fromVpc(vpc),
            destination: ec2.FlowLogDestination.toCloudWatchLogs(logGroup, role),
            trafficType: ec2.FlowLogTrafficType.ALL,
            maxAggregationInterval: ec2.FlowLogMaxAggregationInterval.ONE_MINUTE,
        });
        return logGroup;
    }
    configureSecurityMonitoring() {
        this.securityMetrics["WAFBlockedRequests"] = new cloudwatch.Metric({
            namespace: "AWS/WAFV2",
            metricName: "BlockedRequests",
            dimensionsMap: {
                WebACL: `${this.applicationName}WAF`,
                Region: aws_cdk_lib_1.Stack.of(this).region,
            },
            statistic: "Sum",
            period: aws_cdk_lib_1.Duration.minutes(5),
        });
        this.securityMetrics["SecurityGroupChanges"] = new cloudwatch.Metric({
            namespace: "AWS/Events",
            metricName: "SecurityGroupChanges",
            dimensionsMap: {
                Application: this.applicationName,
                Environment: this.environment,
            },
            statistic: "Sum",
            period: aws_cdk_lib_1.Duration.minutes(5),
        });
        if (this.vpcFlowLogsGroup) {
            new logs.MetricFilter(this, "RejectedConnectionsFilter", {
                logGroup: this.vpcFlowLogsGroup,
                metricNamespace: "Security/VPC",
                metricName: "RejectedConnections",
                filterPattern: logs.FilterPattern.spaceDelimited("version", "account", "eni", "source", "destination", "srcport", "destport", "protocol", "packets", "bytes", "windowstart", "windowend", "action", "flowlogstatus").whereString("action", "=", "REJECT"),
                metricValue: "1",
                defaultValue: 0,
            });
            new logs.MetricFilter(this, "SuspiciousPortsFilter", {
                logGroup: this.vpcFlowLogsGroup,
                metricNamespace: "Security/VPC",
                metricName: "SuspiciousPortActivity",
                filterPattern: logs.FilterPattern.anyTerm("destport=22", "destport=23", "destport=3389"),
                metricValue: "1",
                defaultValue: 0,
            });
        }
    }
}
exports.AppTheoryEnhancedSecurity = AppTheoryEnhancedSecurity;
function portForRule(port, protocol) {
    switch (protocol) {
        case ec2.Protocol.TCP:
            return ec2.Port.tcp(port);
        case ec2.Protocol.UDP:
            return ec2.Port.udp(port);
        case ec2.Protocol.ALL:
            return ec2.Port.allTraffic();
        default:
            return ec2.Port.tcp(port);
    }
}
class WafBuilder {
    scope;
    config;
    applicationName;
    environment;
    rules = [];
    priority = 1;
    constructor(scope, config, applicationName, environment) {
        this.scope = scope;
        this.config = config;
        this.applicationName = applicationName;
        this.environment = environment;
    }
    build() {
        this.addRateLimitRule();
        this.addManagedRules();
        this.addIpRules();
        this.addGeoBlockingRule();
        return this.createWebAcl();
    }
    addRateLimitRule() {
        if (!this.config.enableRateLimit)
            return;
        const limit = this.config.rateLimit ?? 2000;
        this.rules.push({
            name: "RateLimitRule",
            priority: this.priority++,
            statement: {
                rateBasedStatement: {
                    limit,
                    aggregateKeyType: "IP",
                },
            },
            action: {
                block: {
                    customResponse: {
                        responseCode: 429,
                        customResponseBodyKey: "RateLimitExceeded",
                    },
                },
            },
            visibilityConfig: visibilityConfig("RateLimitRule"),
        });
    }
    addManagedRules() {
        const managed = [
            { enabled: this.config.enableSQLiProtection, name: "SQLiProtection", ruleSet: "AWSManagedRulesSQLiRuleSet" },
            { enabled: this.config.enableXSSProtection, name: "XSSProtection", ruleSet: "AWSManagedRulesCommonRuleSet" },
            { enabled: this.config.enableKnownBadInputs, name: "KnownBadInputs", ruleSet: "AWSManagedRulesKnownBadInputsRuleSet" },
        ];
        for (const rule of managed) {
            if (!rule.enabled)
                continue;
            this.rules.push(managedWafRule(rule.name, rule.ruleSet, this.priority++));
        }
    }
    addIpRules() {
        if (this.config.ipWhitelist && this.config.ipWhitelist.length > 0) {
            this.rules.push(this.createIpRule("IPWhitelist", "Whitelist", this.config.ipWhitelist, true));
            this.priority++;
        }
        if (this.config.ipBlacklist && this.config.ipBlacklist.length > 0) {
            this.rules.push(this.createIpRule("IPBlacklist", "Blacklist", this.config.ipBlacklist, false));
            this.priority++;
        }
    }
    createIpRule(name, ipSetName, ips, allow) {
        return {
            name,
            priority: this.priority,
            statement: {
                ipSetReferenceStatement: {
                    arn: this.createIpSet(ipSetName, ips),
                },
            },
            ...(allow
                ? { action: { allow: {} } }
                : { action: { block: {} } }),
            visibilityConfig: visibilityConfig(name),
        };
    }
    addGeoBlockingRule() {
        if (!this.config.geoBlocking || this.config.geoBlocking.length === 0)
            return;
        this.rules.push({
            name: "GeoBlocking",
            priority: this.priority++,
            statement: {
                geoMatchStatement: {
                    countryCodes: this.config.geoBlocking,
                },
            },
            action: { block: {} },
            visibilityConfig: visibilityConfig("GeoBlocking"),
        });
    }
    createWebAcl() {
        const defaultAction = this.config.ipWhitelist && this.config.ipWhitelist.length > 0
            ? {
                block: {
                    customResponse: {
                        responseCode: 403,
                        customResponseBodyKey: "AccessDenied",
                    },
                },
            }
            : { allow: {} };
        return new wafv2.CfnWebACL(this.scope, "WebACL", {
            scope: "REGIONAL",
            defaultAction,
            rules: this.rules,
            customResponseBodies: {
                RateLimitExceeded: {
                    contentType: "APPLICATION_JSON",
                    content: `{"error": "rate_limit_exceeded", "message": "Too many requests", "retry_after": 60}`,
                },
                AccessDenied: {
                    contentType: "APPLICATION_JSON",
                    content: `{"error": "access_denied", "message": "Access denied by security policy"}`,
                },
            },
            visibilityConfig: {
                sampledRequestsEnabled: true,
                cloudWatchMetricsEnabled: true,
                metricName: `${this.applicationName}WAF`,
            },
            tags: [
                { key: "Environment", value: this.environment },
                { key: "Application", value: this.applicationName },
            ],
        });
    }
    createIpSet(name, ips) {
        const ipSet = new wafv2.CfnIPSet(this.scope, `IPSet${name}`, {
            scope: "REGIONAL",
            ipAddressVersion: "IPV4",
            addresses: ips,
            tags: [{ key: "Name", value: name }],
        });
        return ipSet.attrArn;
    }
}
function visibilityConfig(metricName) {
    return {
        sampledRequestsEnabled: true,
        cloudWatchMetricsEnabled: true,
        metricName,
    };
}
function managedWafRule(name, ruleSet, priority) {
    return {
        name,
        priority,
        statement: {
            managedRuleGroupStatement: {
                vendorName: "AWS",
                name: ruleSet,
            },
        },
        overrideAction: { none: {} },
        visibilityConfig: visibilityConfig(name),
    };
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZW5oYW5jZWQtc2VjdXJpdHkuanMiLCJzb3VyY2VzIjpbImVuaGFuY2VkLXNlY3VyaXR5LnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBMkU7QUFDM0UsTUFBWSxVQUFVLHVEQUFtQztBQUN6RCxNQUFZLEdBQUcsZ0RBQTRCO0FBQzNDLE1BQVksR0FBRyxnREFBNEI7QUFFM0MsTUFBWSxJQUFJLGlEQUE2QjtBQUM3QyxNQUFZLGNBQWMsMkRBQXVDO0FBQ2pFLE1BQVksS0FBSyxrREFBOEI7QUFDL0MsMkNBQXVDO0FBc0R2QywrQkFBdUMsU0FBUSxzQkFBUzs7SUFDdEMsYUFBYSxDQUFvQjtJQUNqQyxHQUFHLENBQW1CO0lBQ3RCLE9BQU8sQ0FBd0M7SUFDL0MsZ0JBQWdCLENBQWlCO0lBQ2pDLGVBQWUsQ0FBcUM7SUFDcEQsWUFBWSxDQUEyQztJQUV0RCxlQUFlLENBQVM7SUFDeEIsV0FBVyxDQUFTO0lBRXJDLFlBQVksS0FBZ0IsRUFBRSxFQUFVLEVBQUUsS0FBcUM7UUFDN0UsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixJQUFJLENBQUMsT0FBTyxHQUFHLEVBQUUsQ0FBQztRQUNsQixJQUFJLENBQUMsZUFBZSxHQUFHLEVBQUUsQ0FBQztRQUMxQixJQUFJLENBQUMsWUFBWSxHQUFHLEVBQUUsQ0FBQztRQUV2QixNQUFNLFNBQVMsR0FBRyxLQUFLLENBQUMsU0FBUyxJQUFJLElBQUksQ0FBQztRQUMxQyxNQUFNLGlCQUFpQixHQUFHLEtBQUssQ0FBQyxpQkFBaUIsSUFBSSxJQUFJLENBQUM7UUFFMUQsSUFBSSxDQUFDLFdBQVcsR0FBRyxLQUFLLENBQUMsV0FBVyxJQUFJLFlBQVksQ0FBQztRQUNyRCxJQUFJLENBQUMsZUFBZSxHQUFHLEtBQUssQ0FBQyxlQUFlLElBQUksZUFBZSxDQUFDO1FBRWhFLE1BQU0sU0FBUyxHQUEyQixLQUFLLENBQUMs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UixTQUFTLEVBQUU7WUFDVCx5QkFBeUIsRUFBRTtnQkFDekIsVUFBVSxFQUFFLEtBQUs7Z0JBQ2pCLElBQUksRUFBRSxPQUFPO2FBQ2Q7U0FDRjtRQUNELGNBQWMsRUFBRSxFQUFFLElBQUksRUFBRSxFQUFFLEVBQUU7UUFDNUIsZ0JBQWdCLEVBQUUsZ0JBQWdCLENBQUMsSUFBSSxDQUFDO0tBQ3pDLENBQUM7QUFDSixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgQ2ZuVGFnLCBEdXJhdGlvbiwgUmVtb3ZhbFBvbGljeSwgU3RhY2ssIFRhZ3MgfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGNsb3Vkd2F0Y2ggZnJvbSBcImF3cy1jZGstbGliL2F3cy1jbG91ZHdhdGNoXCI7XG5pbXBvcnQgKiBhcyBlYzIgZnJvbSBcImF3cy1jZGstbGliL2F3cy1lYzJcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0IHR5cGUgKiBhcyBsYW1iZGEgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sYW1iZGFcIjtcbmltcG9ydCAqIGFzIGxvZ3MgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sb2dzXCI7XG5pbXBvcnQgKiBhcyBzZWNyZXRzbWFuYWdlciBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXNlY3JldHNtYW5hZ2VyXCI7XG5pbXBvcnQgKiBhcyB3YWZ2MiBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXdhZnYyXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVNlY3VyaXR5UnVsZSB7XG4gIHJlYWRvbmx5IHNvdXJjZTogZWMyLklQZWVyO1xuICByZWFkb25seSBwcm90b2NvbDogZWMyLlByb3RvY29sO1xuICByZWFkb25seSBkZXNjcmlwdGlvbjogc3RyaW5nO1xuICByZWFkb25seSBwb3J0OiBudW1iZXI7XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5U2VjcmV0Q29uZmlnIHtcbiAgcmVhZG9ubHkgcm90YXRpb25MYW1iZGE/OiBsYW1iZGEuSUZ1bmN0aW9uO1xuICByZWFkb25seSByb3RhdGlvblNjaGVkdWxlPzogc2VjcmV0c21hbmFnZXIuUm90YXRpb25TY2hlZHVsZU9wdGlvbnM7XG4gIHJlYWRvbmx5IG5hbWU6IHN0cmluZztcbiAgcmVhZG9ubHkgZGVzY3JpcHRpb246IHN0cmluZztcbiAgcmVhZG9ubHkgdGVtcGxhdGU/OiBzdHJpbmc7XG4gIHJlYWRvbmx5IGdlbmVyYXRlS2V5Pzogc3RyaW5nO1xuICByZWFkb25seSBleGNsdWRlQ2hhcnM/OiBzdHJpbmc7XG4gIHJlYWRvbmx5IGxlbmd0aD86IG51bWJlcjtcbiAgcmVhZG9ubHkgZW5hYmxlUm90YXRpb24/OiBib29sZWFuO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVdhZlJ1bGVDb25maWcge1xuICByZWFkb25seSBlbmFibGVSYXRlTGltaXQ/OiBib29sZWFuO1xuICByZWFkb25seSByYXRlTGltaXQ/OiBudW1iZXI7XG4gIHJlYWRvbmx5IGVuYWJsZVNRTGlQcm90ZWN0aW9uPzogYm9vbGVhbjtcbiAgcmVhZG9ubHkgZW5hYmxlWFNTUHJvdGVjdGlvbj86IGJvb2xlYW47XG4gIHJlYWRvbmx5IGVuYWJsZUtub3duQmFkSW5wdXRzPzogYm9vbGVhbjtcbiAgcmVhZG9ubHkgaXBXaGl0ZWxpc3Q/OiBzdHJpbmdbXTtcbiAgcmVhZG9ubHkgaXBCbGFja2xpc3Q/OiBzdHJpbmdbXTtcbiAgcmVhZG9ubHkgZ2VvQmxvY2tpbmc/OiBzdHJpbmdbXTtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlWcGNFbmRwb2ludENvbmZpZyB7XG4gIHJlYWRvbmx5IGVuYWJsZVNlY3JldHNNYW5hZ2VyPzogYm9vbGVhbjtcbiAgcmVhZG9ubHkgZW5hYmxlQ2xvdWRXYXRjaExvZ3M/OiBib29sZWFuO1xuICByZWFkb25seSBlbmFibGVYUmF5PzogYm9vbGVhbjtcbiAgcmVhZG9ubHkgZW5hYmxlS21zPzogYm9vbGVhbjtcbiAgcmVhZG9ubHkgZW5hYmxlQ2xvdWRXYXRjaE1vbml0b3Jpbmc/OiBib29sZWFuO1xuICByZWFkb25seSBwcml2YXRlRG5zRW5hYmxlZD86IGJvb2xlYW47XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5RW5oYW5jZWRTZWN1cml0eVByb3BzIHtcbiAgcmVhZG9ubHkgdnBjOiBlYzIuSVZwYztcbiAgcmVhZG9ubHkgZW5hYmxlV2FmPzogYm9vbGVhbjtcbiAgcmVhZG9ubHkgd2FmQ29uZmlnPzogQXBwVGhlb3J5V2FmUnVsZUNvbmZpZztcbiAgcmVhZG9ubHkgZW5hYmxlVnBjRmxvd0xvZ3M/OiBib29sZWFuO1xuICByZWFkb25seSBlbnZpcm9ubWVudD86IHN0cmluZztcbiAgcmVhZG9ubHkgYXBwbGljYXRpb25OYW1lPzogc3RyaW5nO1xuICByZWFkb25seSBpbmdyZXNzUnVsZXM/OiBBcHBUaGVvcnlTZWN1cml0eVJ1bGVbXTtcbiAgcmVhZG9ubHkgZWdyZXNzUnVsZXM/OiBBcHBUaGVvcnlTZWN1cml0eVJ1bGVbXTtcbiAgcmVhZG9ubHkgc2VjcmV0cz86IEFwcFRoZW9yeVNlY3JldENvbmZpZ1tdO1xuICByZWFkb25seSB2cGNFbmRwb2ludENvbmZpZz86IEFwcFRoZW9yeVZwY0VuZHBvaW50Q29uZmlnO1xufVxuXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5RW5oYW5jZWRTZWN1cml0eSBleHRlbmRzIENvbnN0cnVjdCB7XG4gIHB1YmxpYyByZWFkb25seSBzZWN1cml0eUdyb3VwOiBlYzIuU2VjdXJpdHlHcm91cDtcbiAgcHVibGljIHJlYWRvbmx5IHdhZj86IHdhZnYyLkNmbldlYkFDTDtcbiAgcHVibGljIHJlYWRvbmx5IHNlY3JldHM6IFJlY29yZDxzdHJpbmcsIHNlY3JldHNtYW5hZ2VyLlNlY3JldD47XG4gIHB1YmxpYyByZWFkb25seSB2cGNGbG93TG9nc0dyb3VwPzogbG9ncy5Mb2dHcm91cDtcbiAgcHVibGljIHJlYWRvbmx5IHNlY3VyaXR5TWV0cmljczogUmVjb3JkPHN0cmluZywgY2xvdWR3YXRjaC5JTWV0cmljPjtcbiAgcHVibGljIHJlYWRvbmx5IHZwY0VuZHBvaW50czogUmVjb3JkPHN0cmluZywgZWMyLkludGVyZmFjZVZwY0VuZHBvaW50PjtcblxuICBwcml2YXRlIHJlYWRvbmx5IGFwcGxpY2F0aW9uTmFtZTogc3RyaW5nO1xuICBwcml2YXRlIHJlYWRvbmx5IGVudmlyb25tZW50OiBzdHJpbmc7XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUVuaGFuY2VkU2VjdXJpdHlQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICB0aGlzLnNlY3JldHMgPSB7fTtcbiAgICB0aGlzLnNlY3VyaXR5TWV0cmljcyA9IHt9O1xuICAgIHRoaXMudnBjRW5kcG9pbnRzID0ge307XG5cbiAgICBjb25zdCBlbmFibGVXYWYgPSBwcm9wcy5lbmFibGVXYWYgPz8gdHJ1ZTtcbiAgICBjb25zdCBlbmFibGVWcGNGbG93TG9ncyA9IHByb3BzLmVuYWJsZVZwY0Zsb3dMb2dzID8/IHRydWU7XG5cbiAgICB0aGlzLmVudmlyb25tZW50ID0gcHJvcHMuZW52aXJvbm1lbnQgPz8gXCJwcm9kdWN0aW9uXCI7XG4gICAgdGhpcy5hcHBsaWNhdGlvbk5hbWUgPSBwcm9wcy5hcHBsaWNhdGlvbk5hbWUgPz8gXCJhcHB0aGVvcnktYXBwXCI7XG5cbiAgICBjb25zdCB3YWZDb25maWc6IEFwcFRoZW9yeVdhZlJ1bGVDb25maWcgPSBwcm9wcy53YWZDb25maWcgPz8ge1xuICAgICAgZW5hYmxlUmF0ZUxpbWl0OiB0cnVlLFxuICAgICAgcmF0ZUxpbWl0OiAyMDAwLFxuICAgICAgZW5hYmxlU1FMaVByb3RlY3Rpb246IHRydWUsXG4gICAgICBlbmFibGVYU1NQcm90ZWN0aW9uOiB0cnVlLFxuICAgICAgZW5hYmxlS25vd25CYWRJbnB1dHM6IHRydWUsXG4gICAgfTtcblxuICAgIGNvbnN0IHZwY0VuZHBvaW50Q29uZmlnOiBBcHBUaGVvcnlWcGNFbmRwb2ludENvbmZpZyA9IHByb3BzLnZwY0VuZHBvaW50Q29uZmlnID8/IHtcbiAgICAgIGVuYWJsZVNlY3JldHNNYW5hZ2VyOiB0cnVlLFxuICAgICAgZW5hYmxlQ2xvdWRXYXRjaExvZ3M6IHRydWUsXG4gICAgICBlbmFibGVYUmF5OiB0cnVlLFxuICAgICAgZW5hYmxlS21zOiBmYWxzZSxcbiAgICAgIGVuYWJsZUNsb3VkV2F0Y2hNb25pdG9yaW5nOiBmYWxzZSxcbiAgICAgIHByaXZhdGVEbnNFbmFibGVkOiB0cnVlLFxuICAgIH07XG5cbiAgICB0aGlzLnNlY3VyaXR5R3JvdXAgPSB0aGlzLmNyZWF0ZVNlY3VyaXR5R3JvdXAoe1xuICAgICAgdnBjOiBwcm9wcy52cGMsXG4gICAgICBpbmdyZXNzUnVsZXM6IHByb3BzLmluZ3Jlc3NSdWxlcyA/PyBbXSxcbiAgICAgIGVncmVzc1J1bGVzOiBwcm9wcy5lZ3Jlc3NSdWxlcyA/PyBbXSxcbiAgICB9KTtcblxuICAgIGlmIChlbmFibGVXYWYpIHtcbiAgICAgIGNvbnN0IGJ1aWxkZXIgPSBuZXcgV2FmQnVpbGRlcih0aGlzLCB3YWZDb25maWcsIHRoaXMuYXBwbGljYXRpb25OYW1lLCB0aGlzLmVudmlyb25tZW50KTtcbiAgICAgIHRoaXMud2FmID0gYnVpbGRlci5idWlsZCgpO1xuICAgIH1cblxuICAgIHRoaXMuY3JlYXRlU2VjcmV0cyhwcm9wcy5zZWNyZXRzID8/IFtdLCB0aGlzLmFwcGxpY2F0aW9uTmFtZSwgdGhpcy5lbnZpcm9ubWVudCk7XG4gICAgdGhpcy5jcmVhdGVWcGNFbmRwb2ludHMocHJvcHMudnBjLCB2cGNFbmRwb2ludENvbmZpZyk7XG5cbiAgICBpZiAoZW5hYmxlVnBjRmxvd0xvZ3MpIHtcbiAgICAgIHRoaXMudnBjRmxvd0xvZ3NHcm91cCA9IHRoaXMuZW5hYmxlVnBjRmxvd0xvZ3MocHJvcHMudnBjLCB0aGlzLmFwcGxpY2F0aW9uTmFtZSk7XG4gICAgfVxuXG4gICAgdGhpcy5jb25maWd1cmVTZWN1cml0eU1vbml0b3JpbmcoKTtcbiAgfVxuXG4gIHdhZldlYkFjbCgpOiB3YWZ2Mi5DZm5XZWJBQ0wge1xuICAgIGlmICghdGhpcy53YWYpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIldBRiBpcyBub3QgZW5hYmxlZFwiKTtcbiAgICB9XG4gICAgcmV0dXJuIHRoaXMud2FmO1xuICB9XG5cbiAgc2VjdXJpdHlHcm91cFJlc291cmNlKCk6IGVjMi5JU2VjdXJpdHlHcm91cCB7XG4gICAgcmV0dXJuIHRoaXMuc2VjdXJpdHlHcm91cDtcbiAgfVxuXG4gIHNlY3JldChuYW1lOiBzdHJpbmcpOiBzZWNyZXRzbWFuYWdlci5TZWNyZXQge1xuICAgIGNvbnN0IHNlY3JldCA9IHRoaXMuc2VjcmV0c1tuYW1lXTtcbiAgICBpZiAoIXNlY3JldCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKGB1bmtub3duIHNlY3JldDogJHtuYW1lfWApO1xuICAgIH1cbiAgICByZXR1cm4gc2VjcmV0O1xuICB9XG5cbiAgdnBjRW5kcG9pbnQobmFtZTogc3RyaW5nKTogZWMyLkludGVyZmFjZVZwY0VuZHBvaW50IHtcbiAgICBjb25zdCBlbmRwb2ludCA9IHRoaXMudnBjRW5kcG9pbnRzW25hbWVdO1xuICAgIGlmICghZW5kcG9pbnQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgdW5rbm93biBWUEMgZW5kcG9pbnQ6ICR7bmFtZX1gKTtcbiAgICB9XG4gICAgcmV0dXJuIGVuZHBvaW50O1xuICB9XG5cbiAgc2VjdXJpdHlNZXRyaWMobmFtZTogc3RyaW5nKTogY2xvdWR3YXRjaC5JTWV0cmljIHtcbiAgICBjb25zdCBtZXRyaWMgPSB0aGlzLnNlY3VyaXR5TWV0cmljc1tuYW1lXTtcbiAgICBpZiAoIW1ldHJpYykge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKGB1bmtub3duIHNlY3VyaXR5IG1ldHJpYzogJHtuYW1lfWApO1xuICAgIH1cbiAgICByZXR1cm4gbWV0cmljO1xuICB9XG5cbiAgYWRkQ3VzdG9tU2VjdXJpdHlSdWxlKHJ1bGU6IEFwcFRoZW9yeVNlY3VyaXR5UnVsZSwgZGlyZWN0aW9uOiBcImluZ3Jlc3NcIiB8IFwiZWdyZXNzXCIpOiB2b2lkIHtcbiAgICBpZiAoZGlyZWN0aW9uID09PSBcImluZ3Jlc3NcIikge1xuICAgICAgdGhpcy5zZWN1cml0eUdyb3VwLmFkZEluZ3Jlc3NSdWxlKFxuICAgICAgICBydWxlLnNvdXJjZSxcbiAgICAgICAgcG9ydEZvclJ1bGUocnVsZS5wb3J0LCBydWxlLnByb3RvY29sKSxcbiAgICAgICAgcnVsZS5kZXNjcmlwdGlvbixcbiAgICAgICAgZmFsc2UsXG4gICAgICApO1xuICAgICAgdGhpcy5jcmVhdGVTZWN1cml0eVJ1bGVNZXRyaWMoXCJpbmdyZXNzX2N1c3RvbVwiLCBydWxlKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICB0aGlzLnNlY3VyaXR5R3JvdXAuYWRkRWdyZXNzUnVsZShydWxlLnNvdXJjZSwgcG9ydEZvclJ1bGUocnVsZS5wb3J0LCBydWxlLnByb3RvY29sKSwgcnVsZS5kZXNjcmlwdGlvbiwgZmFsc2UpO1xuICAgIHRoaXMuY3JlYXRlU2VjdXJpdHlSdWxlTWV0cmljKFwiZWdyZXNzX2N1c3RvbVwiLCBydWxlKTtcbiAgfVxuXG4gIHByaXZhdGUgY3JlYXRlU2VjdXJpdHlHcm91cChhcmdzOiB7XG4gICAgdnBjOiBlYzIuSVZwYztcbiAgICBpbmdyZXNzUnVsZXM6IEFwcFRoZW9yeVNlY3VyaXR5UnVsZVtdO1xuICAgIGVncmVzc1J1bGVzOiBBcHBUaGVvcnlTZWN1cml0eVJ1bGVbXTtcbiAgfSk6IGVjMi5TZWN1cml0eUdyb3VwIHtcbiAgICBjb25zdCBncm91cCA9IG5ldyBlYzIuU2VjdXJpdHlHcm91cCh0aGlzLCBcIlNlY3VyaXR5R3JvdXBcIiwge1xuICAgICAgdnBjOiBhcmdzLnZwYyxcbiAgICAgIGRlc2NyaXB0aW9uOiBgU2VjdXJpdHkgZ3JvdXAgZm9yICR7dGhpcy5hcHBsaWNhdGlvbk5hbWV9YCxcbiAgICAgIGFsbG93QWxsT3V0Ym91bmQ6IGZhbHNlLFxuICAgICAgZGlzYWJsZUlubGluZVJ1bGVzOiB0cnVlLFxuICAgIH0pO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBhcmdzLmluZ3Jlc3NSdWxlcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgcnVsZSA9IGFyZ3MuaW5ncmVzc1J1bGVzW2ldO1xuICAgICAgZ3JvdXAuYWRkSW5ncmVzc1J1bGUocnVsZS5zb3VyY2UsIHBvcnRGb3JSdWxlKHJ1bGUucG9ydCwgcnVsZS5wcm90b2NvbCksIHJ1bGUuZGVzY3JpcHRpb24sIGZhbHNlKTtcbiAgICAgIHRoaXMuY3JlYXRlU2VjdXJpdHlSdWxlTWV0cmljKGBJbmdyZXNzUnVsZSR7aX1gLCBydWxlKTtcbiAgICB9XG5cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGFyZ3MuZWdyZXNzUnVsZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHJ1bGUgPSBhcmdzLmVncmVzc1J1bGVzW2ldO1xuICAgICAgZ3JvdXAuYWRkRWdyZXNzUnVsZShydWxlLnNvdXJjZSwgcG9ydEZvclJ1bGUocnVsZS5wb3J0LCBydWxlLnByb3RvY29sKSwgcnVsZS5kZXNjcmlwdGlvbiwgZmFsc2UpO1xuICAgICAgdGhpcy5jcmVhdGVTZWN1cml0eVJ1bGVNZXRyaWMoYEVncmVzc1J1bGUke2l9YCwgcnVsZSk7XG4gICAgfVxuXG4gICAgZ3JvdXAuYWRkRWdyZXNzUnVsZShlYzIuUGVlci5hbnlJcHY0KCksIGVjMi5Qb3J0LnRjcCg0NDMpLCBcIkFsbG93IEhUVFBTIHRvIEFXUyBzZXJ2aWNlc1wiLCBmYWxzZSk7XG4gICAgZ3JvdXAuYWRkRWdyZXNzUnVsZShlYzIuUGVlci5hbnlJcHY0KCksIGVjMi5Qb3J0LnVkcCg1MyksIFwiQWxsb3cgRE5TIHJlc29sdXRpb25cIiwgZmFsc2UpO1xuXG4gICAgVGFncy5vZihncm91cCkuYWRkKFwiRW52aXJvbm1lbnRcIiwgdGhpcy5lbnZpcm9ubWVudCk7XG4gICAgVGFncy5vZihncm91cCkuYWRkKFwiQXBwbGljYXRpb25cIiwgdGhpcy5hcHBsaWNhdGlvbk5hbWUpO1xuICAgIFRhZ3Mub2YoZ3JvdXApLmFkZChcIlNlY3VyaXR5TGV2ZWxcIiwgXCJFbmhhbmNlZFwiKTtcblxuICAgIHJldHVybiBncm91cDtcbiAgfVxuXG4gIHByaXZhdGUgY3JlYXRlU2VjdXJpdHlSdWxlTWV0cmljKHJ1bGVJZDogc3RyaW5nLCBydWxlOiBBcHBUaGVvcnlTZWN1cml0eVJ1bGUpOiB2b2lkIHtcbiAgICBjb25zdCBtZXRyaWNOYW1lID0gYFRyYWZmaWNfJHtydWxlSWR9YDtcbiAgICB0aGlzLnNlY3VyaXR5TWV0cmljc1ttZXRyaWNOYW1lXSA9IG5ldyBjbG91ZHdhdGNoLk1ldHJpYyh7XG4gICAgICBuYW1lc3BhY2U6IFwiU2VjdXJpdHkvTmV0d29ya1J1bGVzXCIsXG4gICAgICBtZXRyaWNOYW1lLFxuICAgICAgZGltZW5zaW9uc01hcDoge1xuICAgICAgICBSdWxlSWQ6IHJ1bGVJZCxcbiAgICAgICAgUG9ydDogU3RyaW5nKE1hdGgudHJ1bmMocnVsZS5wb3J0KSksXG4gICAgICAgIFByb3RvY29sOiBTdHJpbmcocnVsZS5wcm90b2NvbCksXG4gICAgICB9LFxuICAgICAgc3RhdGlzdGljOiBcIlN1bVwiLFxuICAgICAgcGVyaW9kOiBEdXJhdGlvbi5taW51dGVzKDUpLFxuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVTZWNyZXRzKGNvbmZpZ3M6IEFwcFRoZW9yeVNlY3JldENvbmZpZ1tdLCBhcHBsaWNhdGlvbk5hbWU6IHN0cmluZywgZW52aXJvbm1lbnQ6IHN0cmluZyk6IHZvaWQge1xuICAgIGZvciAoY29uc3QgY29uZmlnIG9mIGNvbmZpZ3MpIHtcbiAgICAgIGNvbnN0IHNlY3JldCA9IG5ldyBzZWNyZXRzbWFuYWdlci5TZWNyZXQodGhpcywgY29uZmlnLm5hbWUsIHtcbiAgICAgICAgZGVzY3JpcHRpb246IGNvbmZpZy5kZXNjcmlwdGlvbixcbiAgICAgICAgcmVtb3ZhbFBvbGljeTogUmVtb3ZhbFBvbGljeS5SRVRBSU4sXG4gICAgICAgIC4uLihjb25maWcudGVtcGxhdGVcbiAgICAgICAgICA/IHtcbiAgICAgICAgICAgICAgZ2VuZXJhdGVTZWNyZXRTdHJpbmc6IHtcbiAgICAgICAgICAgICAgICBzZWNyZXRTdHJpbmdUZW1wbGF0ZTogY29uZmlnLnRlbXBsYXRlLFxuICAgICAgICAgICAgICAgIGdlbmVyYXRlU3RyaW5nS2V5OiBjb25maWcuZ2VuZXJhdGVLZXkgPz8gXCJwYXNzd29yZFwiLFxuICAgICAgICAgICAgICAgIGV4Y2x1ZGVDaGFyYWN0ZXJzOiBjb25maWcuZXhjbHVkZUNoYXJzID8/IFwiXCIsXG4gICAgICAgICAgICAgICAgcGFzc3dvcmRMZW5ndGg6IGNvbmZpZy5sZW5ndGggPz8gMzIsXG4gICAgICAgICAgICAgICAgZXhjbHVkZVB1bmN0dWF0aW9uOiB0cnVlLFxuICAgICAgICAgICAgICAgIGV4Y2x1ZGVOdW1iZXJzOiBmYWxzZSxcbiAgICAgICAgICAgICAgICBleGNsdWRlTG93ZXJjYXNlOiBmYWxzZSxcbiAgICAgICAgICAgICAgICBleGNsdWRlVXBwZXJjYXNlOiBmYWxzZSxcbiAgICAgICAgICAgICAgICByZXF1aXJlRWFjaEluY2x1ZGVkVHlwZTogdHJ1ZSxcbiAgICAgICAgICAgICAgfSBhcyBzZWNyZXRzbWFuYWdlci5TZWNyZXRTdHJpbmdHZW5lcmF0b3IsXG4gICAgICAgICAgICB9XG4gICAgICAgICAgOiB7fSksXG4gICAgICB9KTtcblxuICAgICAgaWYgKGNvbmZpZy5lbmFibGVSb3RhdGlvbikge1xuICAgICAgICBjb25zdCByb3RhdGlvblNjaGVkdWxlOiBzZWNyZXRzbWFuYWdlci5Sb3RhdGlvblNjaGVkdWxlT3B0aW9ucyA9IHtcbiAgICAgICAgICAuLi4oY29uZmlnLnJvdGF0aW9uU2NoZWR1bGUgPz8geyBhdXRvbWF0aWNhbGx5QWZ0ZXI6IER1cmF0aW9uLmRheXMoMzApIH0pLFxuICAgICAgICAgIC4uLihjb25maWcucm90YXRpb25MYW1iZGEgPyB7IHJvdGF0aW9uTGFtYmRhOiBjb25maWcucm90YXRpb25MYW1iZGEgfSA6IHt9KSxcbiAgICAgICAgfTtcbiAgICAgICAgc2VjcmV0LmFkZFJvdGF0aW9uU2NoZWR1bGUoYCR7Y29uZmlnLm5hbWV9Um90YXRpb25gLCByb3RhdGlvblNjaGVkdWxlKTtcbiAgICAgIH1cblxuICAgICAgVGFncy5vZihzZWNyZXQpLmFkZChcIkVudmlyb25tZW50XCIsIGVudmlyb25tZW50KTtcbiAgICAgIFRhZ3Mub2Yoc2VjcmV0KS5hZGQoXCJBcHBsaWNhdGlvblwiLCBhcHBsaWNhdGlvbk5hbWUpO1xuICAgICAgVGFncy5vZihzZWNyZXQpLmFkZChcIkRhdGFDbGFzc2lmaWNhdGlvblwiLCBcIkNvbmZpZGVudGlhbFwiKTtcblxuICAgICAgdGhpcy5zZWNyZXRzW2NvbmZpZy5uYW1lXSA9IHNlY3JldDtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZVZwY0VuZHBvaW50cyh2cGM6IGVjMi5JVnBjLCBjb25maWc6IEFwcFRoZW9yeVZwY0VuZHBvaW50Q29uZmlnKTogdm9pZCB7XG4gICAgY29uc3QgcHJpdmF0ZURuc0VuYWJsZWQgPSBjb25maWcucHJpdmF0ZURuc0VuYWJsZWQgPz8gdHJ1ZTtcblxuICAgIGNvbnN0IG1rID0gKG5hbWU6IHN0cmluZywgc2VydmljZTogZWMyLklJbnRlcmZhY2VWcGNFbmRwb2ludFNlcnZpY2UpOiBlYzIuSW50ZXJmYWNlVnBjRW5kcG9pbnQgPT5cbiAgICAgIG5ldyBlYzIuSW50ZXJmYWNlVnBjRW5kcG9pbnQodGhpcywgYCR7bmFtZX1FbmRwb2ludGAsIHtcbiAgICAgICAgdnBjLFxuICAgICAgICBzZXJ2aWNlLFxuICAgICAgICBzZWN1cml0eUdyb3VwczogW3RoaXMuc2VjdXJpdHlHcm91cF0sXG4gICAgICAgIHByaXZhdGVEbnNFbmFibGVkLFxuICAgICAgICBzdWJuZXRzOiB7IHN1Ym5ldFR5cGU6IGVjMi5TdWJuZXRUeXBlLlBSSVZBVEVfV0lUSF9FR1JFU1MgfSxcbiAgICAgIH0pO1xuXG4gICAgaWYgKGNvbmZpZy5lbmFibGVTZWNyZXRzTWFuYWdlcikge1xuICAgICAgdGhpcy52cGNFbmRwb2ludHNbXCJTZWNyZXRzTWFuYWdlclwiXSA9IG1rKFwiU2VjcmV0c01hbmFnZXJcIiwgZWMyLkludGVyZmFjZVZwY0VuZHBvaW50QXdzU2VydmljZS5TRUNSRVRTX01BTkFHRVIpO1xuICAgIH1cbiAgICBpZiAoY29uZmlnLmVuYWJsZUNsb3VkV2F0Y2hMb2dzKSB7XG4gICAgICB0aGlzLnZwY0VuZHBvaW50c1tcIkNsb3VkV2F0Y2hMb2dzXCJdID0gbWsoXCJDbG91ZFdhdGNoTG9nc1wiLCBlYzIuSW50ZXJmYWNlVnBjRW5kcG9pbnRBd3NTZXJ2aWNlLkNMT1VEV0FUQ0hfTE9HUyk7XG4gICAgfVxuICAgIGlmIChjb25maWcuZW5hYmxlWFJheSkge1xuICAgICAgdGhpcy52cGNFbmRwb2ludHNbXCJYUmF5XCJdID0gbWsoXCJYUmF5XCIsIGVjMi5JbnRlcmZhY2VWcGNFbmRwb2ludEF3c1NlcnZpY2UuWFJBWSk7XG4gICAgfVxuICAgIGlmIChjb25maWcuZW5hYmxlS21zKSB7XG4gICAgICB0aGlzLnZwY0VuZHBvaW50c1tcIktNU1wiXSA9IG1rKFwiS01TXCIsIGVjMi5JbnRlcmZhY2VWcGNFbmRwb2ludEF3c1NlcnZpY2UuS01TKTtcbiAgICB9XG4gICAgaWYgKGNvbmZpZy5lbmFibGVDbG91ZFdhdGNoTW9uaXRvcmluZykge1xuICAgICAgdGhpcy52cGNFbmRwb2ludHNbXCJDbG91ZFdhdGNoTW9uaXRvcmluZ1wiXSA9IG1rKFxuICAgICAgICBcIkNsb3VkV2F0Y2hNb25pdG9yaW5nXCIsXG4gICAgICAgIGVjMi5JbnRlcmZhY2VWcGNFbmRwb2ludEF3c1NlcnZpY2UuQ0xPVURXQVRDSF9NT05JVE9SSU5HLFxuICAgICAgKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGVuYWJsZVZwY0Zsb3dMb2dzKHZwYzogZWMyLklWcGMsIGFwcGxpY2F0aW9uTmFtZTogc3RyaW5nKTogbG9ncy5Mb2dHcm91cCB7XG4gICAgY29uc3QgbG9nR3JvdXAgPSBuZXcgbG9ncy5Mb2dHcm91cCh0aGlzLCBcIlZQQ0Zsb3dMb2dzR3JvdXBcIiwge1xuICAgICAgbG9nR3JvdXBOYW1lOiBgL2F3cy92cGMvZmxvd2xvZ3MvJHthcHBsaWNhdGlvbk5hbWV9YCxcbiAgICAgIHJldGVudGlvbjogbG9ncy5SZXRlbnRpb25EYXlzLk9ORV9XRUVLLFxuICAgICAgcmVtb3ZhbFBvbGljeTogUmVtb3ZhbFBvbGljeS5ERVNUUk9ZLFxuICAgIH0pO1xuXG4gICAgY29uc3Qgcm9sZSA9IG5ldyBpYW0uUm9sZSh0aGlzLCBcIlZQQ0Zsb3dMb2dzUm9sZVwiLCB7XG4gICAgICBhc3N1bWVkQnk6IG5ldyBpYW0uU2VydmljZVByaW5jaXBhbChcInZwYy1mbG93LWxvZ3MuYW1hem9uYXdzLmNvbVwiKSxcbiAgICAgIGlubGluZVBvbGljaWVzOiB7XG4gICAgICAgIEZsb3dMb2dzRGVsaXZlcnlSb2xlUG9saWN5OiBuZXcgaWFtLlBvbGljeURvY3VtZW50KHtcbiAgICAgICAgICBzdGF0ZW1lbnRzOiBbXG4gICAgICAgICAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgICAgICAgIGFjdGlvbnM6IFtcImxvZ3M6Q3JlYXRlTG9nU3RyZWFtXCIsIFwibG9nczpQdXRMb2dFdmVudHNcIiwgXCJsb2dzOkRlc2NyaWJlTG9nR3JvdXBzXCIsIFwibG9nczpEZXNjcmliZUxvZ1N0cmVhbXNcIl0sXG4gICAgICAgICAgICAgIHJlc291cmNlczogW2xvZ0dyb3VwLmxvZ0dyb3VwQXJuXSxcbiAgICAgICAgICAgIH0pLFxuICAgICAgICAgIF0sXG4gICAgICAgIH0pLFxuICAgICAgfSxcbiAgICB9KTtcblxuICAgIG5ldyBlYzIuRmxvd0xvZyh0aGlzLCBcIlZQQ0Zsb3dMb2dzXCIsIHtcbiAgICAgIHJlc291cmNlVHlwZTogZWMyLkZsb3dMb2dSZXNvdXJjZVR5cGUuZnJvbVZwYyh2cGMpLFxuICAgICAgZGVzdGluYXRpb246IGVjMi5GbG93TG9nRGVzdGluYXRpb24udG9DbG91ZFdhdGNoTG9ncyhsb2dHcm91cCwgcm9sZSksXG4gICAgICB0cmFmZmljVHlwZTogZWMyLkZsb3dMb2dUcmFmZmljVHlwZS5BTEwsXG4gICAgICBtYXhBZ2dyZWdhdGlvbkludGVydmFsOiBlYzIuRmxvd0xvZ01heEFnZ3JlZ2F0aW9uSW50ZXJ2YWwuT05FX01JTlVURSxcbiAgICB9KTtcblxuICAgIHJldHVybiBsb2dHcm91cDtcbiAgfVxuXG4gIHByaXZhdGUgY29uZmlndXJlU2VjdXJpdHlNb25pdG9yaW5nKCk6IHZvaWQge1xuICAgIHRoaXMuc2VjdXJpdHlNZXRyaWNzW1wiV0FGQmxvY2tlZFJlcXVlc3RzXCJdID0gbmV3IGNsb3Vkd2F0Y2guTWV0cmljKHtcbiAgICAgIG5hbWVzcGFjZTogXCJBV1MvV0FGVjJcIixcbiAgICAgIG1ldHJpY05hbWU6IFwiQmxvY2tlZFJlcXVlc3RzXCIsXG4gICAgICBkaW1lbnNpb25zTWFwOiB7XG4gICAgICAgIFdlYkFDTDogYCR7dGhpcy5hcHBsaWNhdGlvbk5hbWV9V0FGYCxcbiAgICAgICAgUmVnaW9uOiBTdGFjay5vZih0aGlzKS5yZWdpb24sXG4gICAgICB9LFxuICAgICAgc3RhdGlzdGljOiBcIlN1bVwiLFxuICAgICAgcGVyaW9kOiBEdXJhdGlvbi5taW51dGVzKDUpLFxuICAgIH0pO1xuXG4gICAgdGhpcy5zZWN1cml0eU1ldHJpY3NbXCJTZWN1cml0eUdyb3VwQ2hhbmdlc1wiXSA9IG5ldyBjbG91ZHdhdGNoLk1ldHJpYyh7XG4gICAgICBuYW1lc3BhY2U6IFwiQVdTL0V2ZW50c1wiLFxuICAgICAgbWV0cmljTmFtZTogXCJTZWN1cml0eUdyb3VwQ2hhbmdlc1wiLFxuICAgICAgZGltZW5zaW9uc01hcDoge1xuICAgICAgICBBcHBsaWNhdGlvbjogdGhpcy5hcHBsaWNhdGlvbk5hbWUsXG4gICAgICAgIEVudmlyb25tZW50OiB0aGlzLmVudmlyb25tZW50LFxuICAgICAgfSxcbiAgICAgIHN0YXRpc3RpYzogXCJTdW1cIixcbiAgICAgIHBlcmlvZDogRHVyYXRpb24ubWludXRlcyg1KSxcbiAgICB9KTtcblxuICAgIGlmICh0aGlzLnZwY0Zsb3dMb2dzR3JvdXApIHtcbiAgICAgIG5ldyBsb2dzLk1ldHJpY0ZpbHRlcih0aGlzLCBcIlJlamVjdGVkQ29ubmVjdGlvbnNGaWx0ZXJcIiwge1xuICAgICAgICBsb2dHcm91cDogdGhpcy52cGNGbG93TG9nc0dyb3VwLFxuICAgICAgICBtZXRyaWNOYW1lc3BhY2U6IFwiU2VjdXJpdHkvVlBDXCIsXG4gICAgICAgIG1ldHJpY05hbWU6IFwiUmVqZWN0ZWRDb25uZWN0aW9uc1wiLFxuICAgICAgICBmaWx0ZXJQYXR0ZXJuOiBsb2dzLkZpbHRlclBhdHRlcm4uc3BhY2VEZWxpbWl0ZWQoXG4gICAgICAgICAgXCJ2ZXJzaW9uXCIsXG4gICAgICAgICAgXCJhY2NvdW50XCIsXG4gICAgICAgICAgXCJlbmlcIixcbiAgICAgICAgICBcInNvdXJjZVwiLFxuICAgICAgICAgIFwiZGVzdGluYXRpb25cIixcbiAgICAgICAgICBcInNyY3BvcnRcIixcbiAgICAgICAgICBcImRlc3Rwb3J0XCIsXG4gICAgICAgICAgXCJwcm90b2NvbFwiLFxuICAgICAgICAgIFwicGFja2V0c1wiLFxuICAgICAgICAgIFwiYnl0ZXNcIixcbiAgICAgICAgICBcIndpbmRvd3N0YXJ0XCIsXG4gICAgICAgICAgXCJ3aW5kb3dlbmRcIixcbiAgICAgICAgICBcImFjdGlvblwiLFxuICAgICAgICAgIFwiZmxvd2xvZ3N0YXR1c1wiLFxuICAgICAgICApLndoZXJlU3RyaW5nKFwiYWN0aW9uXCIsIFwiPVwiLCBcIlJFSkVDVFwiKSxcbiAgICAgICAgbWV0cmljVmFsdWU6IFwiMVwiLFxuICAgICAgICBkZWZhdWx0VmFsdWU6IDAsXG4gICAgICB9KTtcblxuICAgICAgbmV3IGxvZ3MuTWV0cmljRmlsdGVyKHRoaXMsIFwiU3VzcGljaW91c1BvcnRzRmlsdGVyXCIsIHtcbiAgICAgICAgbG9nR3JvdXA6IHRoaXMudnBjRmxvd0xvZ3NHcm91cCxcbiAgICAgICAgbWV0cmljTmFtZXNwYWNlOiBcIlNlY3VyaXR5L1ZQQ1wiLFxuICAgICAgICBtZXRyaWNOYW1lOiBcIlN1c3BpY2lvdXNQb3J0QWN0aXZpdHlcIixcbiAgICAgICAgZmlsdGVyUGF0dGVybjogbG9ncy5GaWx0ZXJQYXR0ZXJuLmFueVRlcm0oXCJkZXN0cG9ydD0yMlwiLCBcImRlc3Rwb3J0PTIzXCIsIFwiZGVzdHBvcnQ9MzM4OVwiKSxcbiAgICAgICAgbWV0cmljVmFsdWU6IFwiMVwiLFxuICAgICAgICBkZWZhdWx0VmFsdWU6IDAsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cbn1cblxuZnVuY3Rpb24gcG9ydEZvclJ1bGUocG9ydDogbnVtYmVyLCBwcm90b2NvbDogZWMyLlByb3RvY29sKTogZWMyLlBvcnQge1xuICBzd2l0Y2ggKHByb3RvY29sKSB7XG4gICAgY2FzZSBlYzIuUHJvdG9jb2wuVENQOlxuICAgICAgcmV0dXJuIGVjMi5Qb3J0LnRjcChwb3J0KTtcbiAgICBjYXNlIGVjMi5Qcm90b2NvbC5VRFA6XG4gICAgICByZXR1cm4gZWMyLlBvcnQudWRwKHBvcnQpO1xuICAgIGNhc2UgZWMyLlByb3RvY29sLkFMTDpcbiAgICAgIHJldHVybiBlYzIuUG9ydC5hbGxUcmFmZmljKCk7XG4gICAgZGVmYXVsdDpcbiAgICAgIHJldHVybiBlYzIuUG9ydC50Y3AocG9ydCk7XG4gIH1cbn1cblxuY2xhc3MgV2FmQnVpbGRlciB7XG4gIHByaXZhdGUgcmVhZG9ubHkgcnVsZXM6IHdhZnYyLkNmbldlYkFDTC5SdWxlUHJvcGVydHlbXSA9IFtdO1xuICBwcml2YXRlIHByaW9yaXR5ID0gMTtcblxuICBjb25zdHJ1Y3RvcihcbiAgICBwcml2YXRlIHJlYWRvbmx5IHNjb3BlOiBDb25zdHJ1Y3QsXG4gICAgcHJpdmF0ZSByZWFkb25seSBjb25maWc6IEFwcFRoZW9yeVdhZlJ1bGVDb25maWcsXG4gICAgcHJpdmF0ZSByZWFkb25seSBhcHBsaWNhdGlvbk5hbWU6IHN0cmluZyxcbiAgICBwcml2YXRlIHJlYWRvbmx5IGVudmlyb25tZW50OiBzdHJpbmcsXG4gICkge31cblxuICBidWlsZCgpOiB3YWZ2Mi5DZm5XZWJBQ0wge1xuICAgIHRoaXMuYWRkUmF0ZUxpbWl0UnVsZSgpO1xuICAgIHRoaXMuYWRkTWFuYWdlZFJ1bGVzKCk7XG4gICAgdGhpcy5hZGRJcFJ1bGVzKCk7XG4gICAgdGhpcy5hZGRHZW9CbG9ja2luZ1J1bGUoKTtcbiAgICByZXR1cm4gdGhpcy5jcmVhdGVXZWJBY2woKTtcbiAgfVxuXG4gIHByaXZhdGUgYWRkUmF0ZUxpbWl0UnVsZSgpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMuY29uZmlnLmVuYWJsZVJhdGVMaW1pdCkgcmV0dXJuO1xuXG4gICAgY29uc3QgbGltaXQgPSB0aGlzLmNvbmZpZy5yYXRlTGltaXQgPz8gMjAwMDtcbiAgICB0aGlzLnJ1bGVzLnB1c2goe1xuICAgICAgbmFtZTogXCJSYXRlTGltaXRSdWxlXCIsXG4gICAgICBwcmlvcml0eTogdGhpcy5wcmlvcml0eSsrLFxuICAgICAgc3RhdGVtZW50OiB7XG4gICAgICAgIHJhdGVCYXNlZFN0YXRlbWVudDoge1xuICAgICAgICAgIGxpbWl0LFxuICAgICAgICAgIGFnZ3JlZ2F0ZUtleVR5cGU6IFwiSVBcIixcbiAgICAgICAgfSxcbiAgICAgIH0sXG4gICAgICBhY3Rpb246IHtcbiAgICAgICAgYmxvY2s6IHtcbiAgICAgICAgICBjdXN0b21SZXNwb25zZToge1xuICAgICAgICAgICAgcmVzcG9uc2VDb2RlOiA0MjksXG4gICAgICAgICAgICBjdXN0b21SZXNwb25zZUJvZHlLZXk6IFwiUmF0ZUxpbWl0RXhjZWVkZWRcIixcbiAgICAgICAgICB9LFxuICAgICAgICB9LFxuICAgICAgfSxcbiAgICAgIHZpc2liaWxpdHlDb25maWc6IHZpc2liaWxpdHlDb25maWcoXCJSYXRlTGltaXRSdWxlXCIpLFxuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSBhZGRNYW5hZ2VkUnVsZXMoKTogdm9pZCB7XG4gICAgY29uc3QgbWFuYWdlZCA9IFtcbiAgICAgIHsgZW5hYmxlZDogdGhpcy5jb25maWcuZW5hYmxlU1FMaVByb3RlY3Rpb24sIG5hbWU6IFwiU1FMaVByb3RlY3Rpb25cIiwgcnVsZVNldDogXCJBV1NNYW5hZ2VkUnVsZXNTUUxpUnVsZVNldFwiIH0sXG4gICAgICB7IGVuYWJsZWQ6IHRoaXMuY29uZmlnLmVuYWJsZVhTU1Byb3RlY3Rpb24sIG5hbWU6IFwiWFNTUHJvdGVjdGlvblwiLCBydWxlU2V0OiBcIkFXU01hbmFnZWRSdWxlc0NvbW1vblJ1bGVTZXRcIiB9LFxuICAgICAgeyBlbmFibGVkOiB0aGlzLmNvbmZpZy5lbmFibGVLbm93bkJhZElucHV0cywgbmFtZTogXCJLbm93bkJhZElucHV0c1wiLCBydWxlU2V0OiBcIkFXU01hbmFnZWRSdWxlc0tub3duQmFkSW5wdXRzUnVsZVNldFwiIH0sXG4gICAgXTtcblxuICAgIGZvciAoY29uc3QgcnVsZSBvZiBtYW5hZ2VkKSB7XG4gICAgICBpZiAoIXJ1bGUuZW5hYmxlZCkgY29udGludWU7XG4gICAgICB0aGlzLnJ1bGVzLnB1c2gobWFuYWdlZFdhZlJ1bGUocnVsZS5uYW1lLCBydWxlLnJ1bGVTZXQsIHRoaXMucHJpb3JpdHkrKykpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYWRkSXBSdWxlcygpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5jb25maWcuaXBXaGl0ZWxpc3QgJiYgdGhpcy5jb25maWcuaXBXaGl0ZWxpc3QubGVuZ3RoID4gMCkge1xuICAgICAgdGhpcy5ydWxlcy5wdXNoKHRoaXMuY3JlYXRlSXBSdWxlKFwiSVBXaGl0ZWxpc3RcIiwgXCJXaGl0ZWxpc3RcIiwgdGhpcy5jb25maWcuaXBXaGl0ZWxpc3QsIHRydWUpKTtcbiAgICAgIHRoaXMucHJpb3JpdHkrKztcbiAgICB9XG4gICAgaWYgKHRoaXMuY29uZmlnLmlwQmxhY2tsaXN0ICYmIHRoaXMuY29uZmlnLmlwQmxhY2tsaXN0Lmxlbmd0aCA+IDApIHtcbiAgICAgIHRoaXMucnVsZXMucHVzaCh0aGlzLmNyZWF0ZUlwUnVsZShcIklQQmxhY2tsaXN0XCIsIFwiQmxhY2tsaXN0XCIsIHRoaXMuY29uZmlnLmlwQmxhY2tsaXN0LCBmYWxzZSkpO1xuICAgICAgdGhpcy5wcmlvcml0eSsrO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgY3JlYXRlSXBSdWxlKG5hbWU6IHN0cmluZywgaXBTZXROYW1lOiBzdHJpbmcsIGlwczogc3RyaW5nW10sIGFsbG93OiBib29sZWFuKTogd2FmdjIuQ2ZuV2ViQUNMLlJ1bGVQcm9wZXJ0eSB7XG4gICAgcmV0dXJuIHtcbiAgICAgIG5hbWUsXG4gICAgICBwcmlvcml0eTogdGhpcy5wcmlvcml0eSxcbiAgICAgIHN0YXRlbWVudDoge1xuICAgICAgICBpcFNldFJlZmVyZW5jZVN0YXRlbWVudDoge1xuICAgICAgICAgIGFybjogdGhpcy5jcmVhdGVJcFNldChpcFNldE5hbWUsIGlwcyksXG4gICAgICAgIH0sXG4gICAgICB9LFxuICAgICAgLi4uKGFsbG93XG4gICAgICAgID8geyBhY3Rpb246IHsgYWxsb3c6IHt9IH0gfVxuICAgICAgICA6IHsgYWN0aW9uOiB7IGJsb2NrOiB7fSB9IH0pLFxuICAgICAgdmlzaWJpbGl0eUNvbmZpZzogdmlzaWJpbGl0eUNvbmZpZyhuYW1lKSxcbiAgICB9O1xuICB9XG5cbiAgcHJpdmF0ZSBhZGRHZW9CbG9ja2luZ1J1bGUoKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmNvbmZpZy5nZW9CbG9ja2luZyB8fCB0aGlzLmNvbmZpZy5nZW9CbG9ja2luZy5sZW5ndGggPT09IDApIHJldHVybjtcblxuICAgIHRoaXMucnVsZXMucHVzaCh7XG4gICAgICBuYW1lOiBcIkdlb0Jsb2NraW5nXCIsXG4gICAgICBwcmlvcml0eTogdGhpcy5wcmlvcml0eSsrLFxuICAgICAgc3RhdGVtZW50OiB7XG4gICAgICAgIGdlb01hdGNoU3RhdGVtZW50OiB7XG4gICAgICAgICAgY291bnRyeUNvZGVzOiB0aGlzLmNvbmZpZy5nZW9CbG9ja2luZyxcbiAgICAgICAgfSxcbiAgICAgIH0sXG4gICAgICBhY3Rpb246IHsgYmxvY2s6IHt9IH0sXG4gICAgICB2aXNpYmlsaXR5Q29uZmlnOiB2aXNpYmlsaXR5Q29uZmlnKFwiR2VvQmxvY2tpbmdcIiksXG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZVdlYkFjbCgpOiB3YWZ2Mi5DZm5XZWJBQ0wge1xuICAgIGNvbnN0IGRlZmF1bHRBY3Rpb24gPVxuICAgICAgdGhpcy5jb25maWcuaXBXaGl0ZWxpc3QgJiYgdGhpcy5jb25maWcuaXBXaGl0ZWxpc3QubGVuZ3RoID4gMFxuICAgICAgICA/IHtcbiAgICAgICAgICAgIGJsb2NrOiB7XG4gICAgICAgICAgICAgIGN1c3RvbVJlc3BvbnNlOiB7XG4gICAgICAgICAgICAgICAgcmVzcG9uc2VDb2RlOiA0MDMsXG4gICAgICAgICAgICAgICAgY3VzdG9tUmVzcG9uc2VCb2R5S2V5OiBcIkFjY2Vzc0RlbmllZFwiLFxuICAgICAgICAgICAgICB9LFxuICAgICAgICAgICAgfSxcbiAgICAgICAgICB9XG4gICAgICAgIDogeyBhbGxvdzoge30gfTtcblxuICAgIHJldHVybiBuZXcgd2FmdjIuQ2ZuV2ViQUNMKHRoaXMuc2NvcGUsIFwiV2ViQUNMXCIsIHtcbiAgICAgIHNjb3BlOiBcIlJFR0lPTkFMXCIsXG4gICAgICBkZWZhdWx0QWN0aW9uLFxuICAgICAgcnVsZXM6IHRoaXMucnVsZXMsXG4gICAgICBjdXN0b21SZXNwb25zZUJvZGllczoge1xuICAgICAgICBSYXRlTGltaXRFeGNlZWRlZDoge1xuICAgICAgICAgIGNvbnRlbnRUeXBlOiBcIkFQUExJQ0FUSU9OX0pTT05cIixcbiAgICAgICAgICBjb250ZW50OiBge1wiZXJyb3JcIjogXCJyYXRlX2xpbWl0X2V4Y2VlZGVkXCIsIFwibWVzc2FnZVwiOiBcIlRvbyBtYW55IHJlcXVlc3RzXCIsIFwicmV0cnlfYWZ0ZXJcIjogNjB9YCxcbiAgICAgICAgfSxcbiAgICAgICAgQWNjZXNzRGVuaWVkOiB7XG4gICAgICAgICAgY29udGVudFR5cGU6IFwiQVBQTElDQVRJT05fSlNPTlwiLFxuICAgICAgICAgIGNvbnRlbnQ6IGB7XCJlcnJvclwiOiBcImFjY2Vzc19kZW5pZWRcIiwgXCJtZXNzYWdlXCI6IFwiQWNjZXNzIGRlbmllZCBieSBzZWN1cml0eSBwb2xpY3lcIn1gLFxuICAgICAgICB9LFxuICAgICAgfSxcbiAgICAgIHZpc2liaWxpdHlDb25maWc6IHtcbiAgICAgICAgc2FtcGxlZFJlcXVlc3RzRW5hYmxlZDogdHJ1ZSxcbiAgICAgICAgY2xvdWRXYXRjaE1ldHJpY3NFbmFibGVkOiB0cnVlLFxuICAgICAgICBtZXRyaWNOYW1lOiBgJHt0aGlzLmFwcGxpY2F0aW9uTmFtZX1XQUZgLFxuICAgICAgfSxcbiAgICAgIHRhZ3M6IFtcbiAgICAgICAgeyBrZXk6IFwiRW52aXJvbm1lbnRcIiwgdmFsdWU6IHRoaXMuZW52aXJvbm1lbnQgfSxcbiAgICAgICAgeyBrZXk6IFwiQXBwbGljYXRpb25cIiwgdmFsdWU6IHRoaXMuYXBwbGljYXRpb25OYW1lIH0sXG4gICAgICBdIGFzIENmblRhZ1tdLFxuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVJcFNldChuYW1lOiBzdHJpbmcsIGlwczogc3RyaW5nW10pOiBzdHJpbmcge1xuICAgIGNvbnN0IGlwU2V0ID0gbmV3IHdhZnYyLkNmbklQU2V0KHRoaXMuc2NvcGUsIGBJUFNldCR7bmFtZX1gLCB7XG4gICAgICBzY29wZTogXCJSRUdJT05BTFwiLFxuICAgICAgaXBBZGRyZXNzVmVyc2lvbjogXCJJUFY0XCIsXG4gICAgICBhZGRyZXNzZXM6IGlwcyxcbiAgICAgIHRhZ3M6IFt7IGtleTogXCJOYW1lXCIsIHZhbHVlOiBuYW1lIH1dIGFzIENmblRhZ1tdLFxuICAgIH0pO1xuICAgIHJldHVybiBpcFNldC5hdHRyQXJuO1xuICB9XG59XG5cbmZ1bmN0aW9uIHZpc2liaWxpdHlDb25maWcobWV0cmljTmFtZTogc3RyaW5nKTogd2FmdjIuQ2ZuV2ViQUNMLlZpc2liaWxpdHlDb25maWdQcm9wZXJ0eSB7XG4gIHJldHVybiB7XG4gICAgc2FtcGxlZFJlcXVlc3RzRW5hYmxlZDogdHJ1ZSxcbiAgICBjbG91ZFdhdGNoTWV0cmljc0VuYWJsZWQ6IHRydWUsXG4gICAgbWV0cmljTmFtZSxcbiAgfTtcbn1cblxuZnVuY3Rpb24gbWFuYWdlZFdhZlJ1bGUobmFtZTogc3RyaW5nLCBydWxlU2V0OiBzdHJpbmcsIHByaW9yaXR5OiBudW1iZXIpOiB3YWZ2Mi5DZm5XZWJBQ0wuUnVsZVByb3BlcnR5IHtcbiAgcmV0dXJuIHtcbiAgICBuYW1lLFxuICAgIHByaW9yaXR5LFxuICAgIHN0YXRlbWVudDoge1xuICAgICAgbWFuYWdlZFJ1bGVHcm91cFN0YXRlbWVudDoge1xuICAgICAgICB2ZW5kb3JOYW1lOiBcIkFXU1wiLFxuICAgICAgICBuYW1lOiBydWxlU2V0LFxuICAgICAgfSxcbiAgICB9LFxuICAgIG92ZXJyaWRlQWN0aW9uOiB7IG5vbmU6IHt9IH0sXG4gICAgdmlzaWJpbGl0eUNvbmZpZzogdmlzaWJpbGl0eUNvbmZpZyhuYW1lKSxcbiAgfTtcbn1cbiJdfQ==