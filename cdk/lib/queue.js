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
exports.AppTheoryQueue = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const sqs = __importStar(require("aws-cdk-lib/aws-sqs"));
const constructs_1 = require("constructs");
/**
 * A composable SQS queue construct with optional DLQ support.
 *
 * This construct creates an SQS queue with optional Dead Letter Queue (DLQ) configuration.
 * It can be used standalone (for manual message production/consumption) or composed
 * with AppTheoryQueueConsumer for Lambda integration.
 *
 * @example
 * // Queue with DLQ (default)
 * const queue = new AppTheoryQueue(stack, 'Queue', {
 *   queueName: 'my-queue',
 * });
 *
 * @example
 * // Queue without DLQ
 * const queue = new AppTheoryQueue(stack, 'Queue', {
 *   queueName: 'my-queue',
 *   enableDlq: false,
 * });
 *
 * @example
 * // Queue with custom DLQ configuration
 * const queue = new AppTheoryQueue(stack, 'Queue', {
 *   queueName: 'my-queue',
 *   maxReceiveCount: 5,
 *   dlqRetentionPeriod: Duration.days(14),
 * });
 */
class AppTheoryQueue extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryQueue", version: "7.12.0-rc.1" };
    /**
     * The main SQS queue.
     */
    queue;
    /**
     * The Dead Letter Queue, if enabled.
     */
    deadLetterQueue;
    /**
     * The ARN of the main queue.
     */
    queueArn;
    /**
     * The URL of the main queue.
     */
    queueUrl;
    /**
     * The name of the main queue.
     */
    queueName;
    constructor(scope, id, props = {}) {
        super(scope, id);
        const enableDlq = props.enableDlq !== false;
        const removalPolicy = props.removalPolicy ?? aws_cdk_lib_1.RemovalPolicy.DESTROY;
        // Create DLQ if enabled
        if (enableDlq) {
            const dlqName = props.queueName ? `${props.queueName}-dlq` : undefined;
            this.deadLetterQueue = new sqs.Queue(this, "DeadLetterQueue", {
                queueName: props.fifo && dlqName ? `${dlqName}.fifo` : dlqName,
                visibilityTimeout: props.dlqVisibilityTimeout ?? props.visibilityTimeout,
                retentionPeriod: props.dlqRetentionPeriod ?? aws_cdk_lib_1.Duration.days(14),
                encryption: props.encryption,
                encryptionMasterKey: props.encryptionMasterKey,
                enforceSSL: props.enforceSSL,
                fifo: props.fifo,
                contentBasedDeduplication: props.fifo ? props.contentBasedDeduplication : undefined,
                removalPolicy,
            });
        }
        // Create main queue
        this.queue = new sqs.Queue(this, "Queue", {
            queueName: props.fifo && props.queueName ? `${props.queueName}.fifo` : props.queueName,
            visibilityTimeout: props.visibilityTimeout,
            retentionPeriod: props.retentionPeriod,
            receiveMessageWaitTime: props.receiveMessageWaitTime,
            encryption: props.encryption,
            encryptionMasterKey: props.encryptionMasterKey,
            enforceSSL: props.enforceSSL,
            fifo: props.fifo,
            contentBasedDeduplication: props.fifo ? props.contentBasedDeduplication : undefined,
            deadLetterQueue: this.deadLetterQueue
                ? {
                    queue: this.deadLetterQueue,
                    maxReceiveCount: props.maxReceiveCount ?? 3,
                }
                : undefined,
            removalPolicy,
        });
        // Expose convenience properties
        this.queueArn = this.queue.queueArn;
        this.queueUrl = this.queue.queueUrl;
        this.queueName = this.queue.queueName;
        // Grant send permissions if specified
        if (props.grantSendMessagesTo) {
            for (const fn of props.grantSendMessagesTo) {
                this.queue.grantSendMessages(fn);
            }
        }
    }
    /**
     * Grant send messages permission to a Lambda function.
     */
    grantSendMessages(grantee) {
        this.queue.grantSendMessages(grantee);
    }
    /**
     * Grant consume messages permission to a Lambda function.
     */
    grantConsumeMessages(grantee) {
        this.queue.grantConsumeMessages(grantee);
    }
    /**
     * Grant purge messages permission to a Lambda function.
     */
    grantPurge(grantee) {
        this.queue.grantPurge(grantee);
    }
}
exports.AppTheoryQueue = AppTheoryQueue;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicXVldWUuanMiLCJzb3VyY2VzIjpbInF1ZXVlLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBc0Q7QUFHdEQsTUFBWSxHQUFHLGdEQUE0QjtBQUMzQywyQ0FBdUM7QUFvR3ZDOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0EyQkc7QUFDSCxvQkFBNEIsU0FBUSxzQkFBUzs7SUFDekM7O09BRUc7SUFDYSxLQUFLLENBQVk7SUFFakM7O09BRUc7SUFDYSxlQUFlLENBQWE7SUFFNUM7O09BRUc7SUFDYSxRQUFRLENBQVM7SUFFakM7O09BRUc7SUFDYSxRQUFRLENBQVM7SUFFakM7O09BRUc7SUFDYSxTQUFTLENBQVM7SUFFbEMsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUFLLEdBQXdCLEVBQUU7UUFDckUsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixNQUFNLFNBQVMsR0FBRyxLQUFLLENBQUMsU0FBUyxLQUFLLEtBQUssQ0FBQztRQUM1QyxNQUFNLGFBQWEsR0FBRyxLQUFLLENBQUMsYUFBYSxJQUFJLDJCQUFhLENBQUMsT0FBTyxDQUFDO1FBRW5FLHdCQUF3QjtRQUN4QixJQUFJLFNBQVMsRUFBRSxDQUFDO1lBQ1osTUFBTSxPQUFPLEdBQUcsS0FBSyxDQUFDLFNBQVMsQ0FBQyxDQUFDLENBQUMsR0FBRyxLQUFLLENBQUMsU0FBUyxNQUFNLENBQUMsQ0FBQyxDQUFDLFNBQVMsQ0FBQztZQUN2RSxJQUFJLENBQUMsZUFBZSxHQUFHLElBQUksR0FBRyxDQUFDLEtBQUssQ0FBQyxJQUFJLEVBQUUsaUJBQWlCLEVBQUU7Z0JBQzFELFNBQVMsRUFBRSxLQUFLLENBQUMsSUFBSSxJQUFJLE9BQU8sQ0FBQyxDQUFDLENBQUMsR0FBRyxPQUFPLE9BQU8sQ0FBQyxDQUFDLENBQUMsT0FBTztnQkFDOUQsaUJBQWlCLEVBQUUsS0FBSyxDQUFDLG9CQUFvQixJQUFJLEtBQUssQ0FBQyxpQkFBaUI7Z0JBQ3hFLGVBQWUsRUFBRSxLQUFLLENBQUMsa0JBQWtCLElBQUksc0JBQVEsQ0FBQyxJQUFJLENBQUMsRUFBRSxDQUFDO2dCQUM5RCxVQUFVLEVBQUUsS0FBSyxDQUFDLFVBQVU7Z0JBQzVCLG1CQUFtQixFQUFFLEtBQUssQ0FBQyxtQkFBbUI7Z0JBQzlDLFVBQVUsRUFBRSxLQUFLLENBQUMsVUFBVTtnQkFDNUIsSUFBSSxFQUFFLEtBQUssQ0FBQyxJQUFJO2dCQUNoQix5QkFBeUIsRUFBRSxLQUFLLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMseUJBQXlCLENBQUMsQ0FBQyxDQUFDLFNBQVM7Z0JBQ25GLGFBQWE7YUFDaEIsQ0FBQyxDQUFDO1FBQ1AsQ0FBQztRQUVELG9CQUFvQjtRQUNwQixJQUFJLENBQUMsS0FBSyxHQUFHLElBQUksR0FBRyxDQUFDLEtBQUssQ0FBQyxJQUFJLEVBQUUsT0FBTyxFQUFFO1lBQ3RDLFNBQVMsRUFBRSxLQUFLLENBQUMsSUFBSSxJQUFJLEtBQUssQ0FBQyxTQUFTLENBQUMsQ0FBQyxDQUFDLEdBQUcsS0FBSyxDQUFDLFNBQVMsT0FBTyxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsU0FBUztZQUN0RixpQkFBaUIsRUFBRSxLQUFLLENBQUMsaUJBQWlCO1lBQzFDLGVBQWUsRUFBRSxLQUFLLENBQUMsZUFBZTtZQUN0QyxzQkFBc0IsRUFBRSxLQUFLLENBQUMsc0JBQXNCO1lBQ3BELFVBQVUsRUFBRSxLQUFLLENBQUMsVUFBVTtZQUM1QixtQkFBbUIsRUFBRSxLQUFLLENBQUMsbUJBQW1CO1lBQzlDLFVBQVUsRUFBRSxLQUFLLENBQUMsVUFBVTtZQUM1QixJQUFJLEVBQUUsS0FBSyxDQUFDLElBQUk7WUFDaEIseUJBQXlCLEVBQUUsS0FBSyxDQUFDLElBQUksQ0FBQyxDQUFDLENBQUMsS0FBSyxDQUFDLHlCQUF5QixDQUFDLENBQUMsQ0FBQyxTQUFTO1lBQ25GLGVBQWUsRUFBRSxJQUFJLENBQUMsZUFBZTtnQkFDakMsQ0FBQyxDQUFDO29CQUNFLEtBQUssRUFBRSxJQUFJLENBQUMsZUFBZTtvQkFDM0IsZUFBZSxFQUFFLEtBQUssQ0FBQyxlQUFlLElBQUksQ0FBQztpQkFDOUM7Z0JBQ0QsQ0FBQyxDQUFDLFNBQVM7WUFDZixhQUFhO1NBQ2hCLENBQUMsQ0FBQztRQUVILGdDQUFnQztRQUNoQyxJQUFJLENBQUMsUUFBUSxHQUFHLElBQUksQ0FBQyxLQUFLLENBQUMsUUFBUSxDQUFDO1FBQ3BDLElBQUksQ0FBQyxRQUFRLEdBQUcsSUFBSSxDQUFDLEtBQUssQ0FBQyxRQUFRLENBQUM7UUFDcEMsSUFBSSxDQUFDLFNBQVMsR0FBRyxJQUFJLENBQUMsS0FBSyxDQUFDLFNBQVMsQ0FBQztRQUV0QyxzQ0FBc0M7UUFDdEMsSUFBSSxLQUFLLENBQUMsbUJBQW1CLEVBQUUsQ0FBQztZQUM1QixLQUFLLE1BQU0sRUFBRSxJQUFJLEtBQUssQ0FBQyxtQkFBbUIsRUFBRSxDQUFDO2dCQUN6QyxJQUFJLENBQUMsS0FBSyxDQUFDLGlCQUFpQixDQUFDLEVBQUUsQ0FBQyxDQUFDO1lBQ3JDLENBQUM7UUFDTCxDQUFDO0lBQ0wsQ0FBQztJQUVEOztPQUVHO0lBQ0ksaUJBQWlCLENBQUMsT0FBeUI7UUFDOUMsSUFBSSxDQUFDLEtBQUssQ0FBQyxpQkFBaUIsQ0FBQyxPQUFPLENBQUMsQ0FBQztJQUMxQyxDQUFDO0lBRUQ7O09BRUc7SUFDSSxvQkFBb0IsQ0FBQyxPQUF5QjtRQUNqRCxJQUFJLENBQUMsS0FBSyxDQUFDLG9CQUFvQixDQUFDLE9BQU8sQ0FBQyxDQUFDO0lBQzdDLENBQUM7SUFFRDs7T0FFRztJQUNJLFVBQVUsQ0FBQyxPQUF5QjtRQUN2QyxJQUFJLENBQUMsS0FBSyxDQUFDLFVBQVUsQ0FBQyxPQUFPLENBQUMsQ0FBQztJQUNuQyxDQUFDO0NBQ0oiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBEdXJhdGlvbiwgUmVtb3ZhbFBvbGljeSB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0IHR5cGUgKiBhcyBsYW1iZGEgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sYW1iZGFcIjtcbmltcG9ydCB0eXBlICogYXMga21zIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mta21zXCI7XG5pbXBvcnQgKiBhcyBzcXMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1zcXNcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbi8qKlxuICogUHJvcGVydGllcyBmb3IgQXBwVGhlb3J5UXVldWUgY29uc3RydWN0LlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVF1ZXVlUHJvcHMge1xuICAgIC8qKlxuICAgICAqIFRoZSBuYW1lIG9mIHRoZSBxdWV1ZS5cbiAgICAgKiBAZGVmYXVsdCAtIENsb3VkRm9ybWF0aW9uLWdlbmVyYXRlZCBuYW1lXG4gICAgICovXG4gICAgcmVhZG9ubHkgcXVldWVOYW1lPzogc3RyaW5nO1xuXG4gICAgLyoqXG4gICAgICogVGhlIHZpc2liaWxpdHkgdGltZW91dCBmb3IgbWVzc2FnZXMgaW4gdGhlIHF1ZXVlLlxuICAgICAqIEBkZWZhdWx0IER1cmF0aW9uLnNlY29uZHMoMzApXG4gICAgICovXG4gICAgcmVhZG9ubHkgdmlzaWJpbGl0eVRpbWVvdXQ/OiBEdXJhdGlvbjtcblxuICAgIC8qKlxuICAgICAqIFRoZSBudW1iZXIgb2Ygc2Vjb25kcyB0aGF0IEFtYXpvbiBTUVMgcmV0YWlucyBhIG1lc3NhZ2UuXG4gICAgICogQGRlZmF1bHQgRHVyYXRpb24uZGF5cyg0KVxuICAgICAqL1xuICAgIHJlYWRvbmx5IHJldGVudGlvblBlcmlvZD86IER1cmF0aW9uO1xuXG4gICAgLyoqXG4gICAgICogVGhlIGFtb3VudCBvZiB0aW1lIGZvciB3aGljaCBhIFJlY2VpdmVNZXNzYWdlIGNhbGwgd2lsbCB3YWl0IGZvciBhIG1lc3NhZ2UgdG8gYXJyaXZlIGluIHRoZSBxdWV1ZVxuICAgICAqIGJlZm9yZSByZXR1cm5pbmcuIFVzZWQgZm9yIFNRUyBsb25nIHBvbGxpbmcuXG4gICAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAgICovXG4gICAgcmVhZG9ubHkgcmVjZWl2ZU1lc3NhZ2VXYWl0VGltZT86IER1cmF0aW9uO1xuXG4gICAgLyoqXG4gICAgICogV2hldGhlciB0byBlbmFibGUgYSBEZWFkIExldHRlciBRdWV1ZSAoRExRKS5cbiAgICAgKiBAZGVmYXVsdCB0cnVlXG4gICAgICovXG4gICAgcmVhZG9ubHkgZW5hYmxlRGxxPzogYm9vbGVhbjtcblxuICAgIC8qKlxuICAgICAqIFRoZSBtYXhpbXVtIG51bWJlciBvZiB0aW1lcyBhIG1lc3NhZ2UgY2FuIGJlIHJlY2VpdmVkIGJlZm9yZSBiZWluZyBzZW50IHRvIHRoZSBETFEuXG4gICAgICogT25seSBhcHBsaWNhYmxlIHdoZW4gZW5hYmxlRGxxIGlzIHRydWUuXG4gICAgICogQGRlZmF1bHQgM1xuICAgICAqL1xuICAgIHJlYWRvbmx5IG1heFJlY2VpdmVDb3VudD86IG51bWJlcjtcblxuICAgIC8qKlxuICAgICAqIFRoZSB2aXNpYmlsaXR5IHRpbWVvdXQgZm9yIHRoZSBETFEuXG4gICAgICogQGRlZmF1bHQgLSBTYW1lIGFzIHRoZSBtYWluIHF1ZXVlXG4gICAgICovXG4gICAgcmVhZG9ubHkgZGxxVmlzaWJpbGl0eVRpbWVvdXQ/OiBEdXJhdGlvbjtcblxuICAgIC8qKlxuICAgICAqIFRoZSByZXRlbnRpb24gcGVyaW9kIGZvciB0aGUgRExRLlxuICAgICAqIEBkZWZhdWx0IER1cmF0aW9uLmRheXMoMTQpXG4gICAgICovXG4gICAgcmVhZG9ubHkgZGxxUmV0ZW50aW9uUGVyaW9kPzogRHVyYXRpb247XG5cbiAgICAvKipcbiAgICAgKiBXaGV0aGVyIG1lc3NhZ2VzIGRlbGl2ZXJlZCB0byB0aGUgcXVldWUgd2lsbCBiZSBlbmNyeXB0ZWQuXG4gICAgICogQGRlZmF1bHQgLSBBV1MgbWFuYWdlZCBlbmNyeXB0aW9uIGlzIHVzZWRcbiAgICAgKi9cbiAgICByZWFkb25seSBlbmNyeXB0aW9uPzogc3FzLlF1ZXVlRW5jcnlwdGlvbjtcblxuICAgIC8qKlxuICAgICAqIEV4dGVybmFsIEtNUyBrZXkgdG8gdXNlIGZvciBxdWV1ZSBlbmNyeXB0aW9uIHdoZW4geW91IHJlcXVpcmUgYSBjdXN0b21lci1tYW5hZ2VkIGtleS5cbiAgICAgKiBAZGVmYXVsdCAtIG5vIGN1c3RvbWVyLW1hbmFnZWQgS01TIGtleVxuICAgICAqL1xuICAgIHJlYWRvbmx5IGVuY3J5cHRpb25NYXN0ZXJLZXk/OiBrbXMuSUtleTtcblxuICAgIC8qKlxuICAgICAqIFdoZXRoZXIgdG8gY3JlYXRlIGEgcXVldWUgcG9saWN5IHRoYXQgZGVuaWVzIG5vbi1UTFMgcmVxdWVzdHMuXG4gICAgICogQGRlZmF1bHQgZmFsc2VcbiAgICAgKi9cbiAgICByZWFkb25seSBlbmZvcmNlU1NMPzogYm9vbGVhbjtcblxuICAgIC8qKlxuICAgICAqIFdoZXRoZXIgdG8gZW5hYmxlIGNvbnRlbnQtYmFzZWQgZGVkdXBsaWNhdGlvbiBmb3IgRklGTyBxdWV1ZXMuXG4gICAgICogT25seSBhcHBsaWNhYmxlIGZvciBGSUZPIHF1ZXVlcy5cbiAgICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgICAqL1xuICAgIHJlYWRvbmx5IGNvbnRlbnRCYXNlZERlZHVwbGljYXRpb24/OiBib29sZWFuO1xuXG4gICAgLyoqXG4gICAgICogV2hldGhlciB0aGUgcXVldWUgaXMgYSBGSUZPIHF1ZXVlLlxuICAgICAqIEBkZWZhdWx0IGZhbHNlXG4gICAgICovXG4gICAgcmVhZG9ubHkgZmlmbz86IGJvb2xlYW47XG5cbiAgICAvKipcbiAgICAgKiBQcmluY2lwYWxzIHRvIGdyYW50IHNlbmQgbWVzc2FnZXMgcGVybWlzc2lvbiB0by5cbiAgICAgKiBAZGVmYXVsdCAtIE5vIGFkZGl0aW9uYWwgcHJpbmNpcGFsc1xuICAgICAqL1xuICAgIHJlYWRvbmx5IGdyYW50U2VuZE1lc3NhZ2VzVG8/OiBsYW1iZGEuSUZ1bmN0aW9uW107XG5cbiAgICAvKipcbiAgICAgKiBUaGUgcmVtb3ZhbCBwb2xpY3kgZm9yIHRoZSBxdWV1ZShzKS5cbiAgICAgKiBAZGVmYXVsdCBSZW1vdmFsUG9saWN5LkRFU1RST1lcbiAgICAgKi9cbiAgICByZWFkb25seSByZW1vdmFsUG9saWN5PzogUmVtb3ZhbFBvbGljeTtcbn1cblxuLyoqXG4gKiBBIGNvbXBvc2FibGUgU1FTIHF1ZXVlIGNvbnN0cnVjdCB3aXRoIG9wdGlvbmFsIERMUSBzdXBwb3J0LlxuICpcbiAqIFRoaXMgY29uc3RydWN0IGNyZWF0ZXMgYW4gU1FTIHF1ZXVlIHdpdGggb3B0aW9uYWwgRGVhZCBMZXR0ZXIgUXVldWUgKERMUSkgY29uZmlndXJhdGlvbi5cbiAqIEl0IGNhbiBiZSB1c2VkIHN0YW5kYWxvbmUgKGZvciBtYW51YWwgbWVzc2FnZSBwcm9kdWN0aW9uL2NvbnN1bXB0aW9uKSBvciBjb21wb3NlZFxuICogd2l0aCBBcHBUaGVvcnlRdWV1ZUNvbnN1bWVyIGZvciBMYW1iZGEgaW50ZWdyYXRpb24uXG4gKlxuICogQGV4YW1wbGVcbiAqIC8vIFF1ZXVlIHdpdGggRExRIChkZWZhdWx0KVxuICogY29uc3QgcXVldWUgPSBuZXcgQXBwVGhlb3J5UXVldWUoc3RhY2ssICdRdWV1ZScsIHtcbiAqICAgcXVldWVOYW1lOiAnbXktcXVldWUnLFxuICogfSk7XG4gKlxuICogQGV4YW1wbGVcbiAqIC8vIFF1ZXVlIHdpdGhvdXQgRExRXG4gKiBjb25zdCBxdWV1ZSA9IG5ldyBBcHBUaGVvcnlRdWV1ZShzdGFjaywgJ1F1ZXVlJywge1xuICogICBxdWV1ZU5hbWU6ICdteS1xdWV1ZScsXG4gKiAgIGVuYWJsZURscTogZmFsc2UsXG4gKiB9KTtcbiAqXG4gKiBAZXhhbXBsZVxuICogLy8gUXVldWUgd2l0aCBjdXN0b20gRExRIGNvbmZpZ3VyYXRpb25cbiAqIGNvbnN0IHF1ZXVlID0gbmV3IEFwcFRoZW9yeVF1ZXVlKHN0YWNrLCAnUXVldWUnLCB7XG4gKiAgIHF1ZXVlTmFtZTogJ215LXF1ZXVlJyxcbiAqICAgbWF4UmVjZWl2ZUNvdW50OiA1LFxuICogICBkbHFSZXRlbnRpb25QZXJpb2Q6IER1cmF0aW9uLmRheXMoMTQpLFxuICogfSk7XG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlRdWV1ZSBleHRlbmRzIENvbnN0cnVjdCB7XG4gICAgLyoqXG4gICAgICogVGhlIG1haW4gU1FTIHF1ZXVlLlxuICAgICAqL1xuICAgIHB1YmxpYyByZWFkb25seSBxdWV1ZTogc3FzLlF1ZXVlO1xuXG4gICAgLyoqXG4gICAgICogVGhlIERlYWQgTGV0dGVyIFF1ZXVlLCBpZiBlbmFibGVkLlxuICAgICAqL1xuICAgIHB1YmxpYyByZWFkb25seSBkZWFkTGV0dGVyUXVldWU/OiBzcXMuUXVldWU7XG5cbiAgICAvKipcbiAgICAgKiBUaGUgQVJOIG9mIHRoZSBtYWluIHF1ZXVlLlxuICAgICAqL1xuICAgIHB1YmxpYyByZWFkb25seSBxdWV1ZUFybjogc3RyaW5nO1xuXG4gICAgLyoqXG4gICAgICogVGhlIFVSTCBvZiB0aGUgbWFpbiBxdWV1ZS5cbiAgICAgKi9cbiAgICBwdWJsaWMgcmVhZG9ubHkgcXVldWVVcmw6IHN0cmluZztcblxuICAgIC8qKlxuICAgICAqIFRoZSBuYW1lIG9mIHRoZSBtYWluIHF1ZXVlLlxuICAgICAqL1xuICAgIHB1YmxpYyByZWFkb25seSBxdWV1ZU5hbWU6IHN0cmluZztcblxuICAgIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlRdWV1ZVByb3BzID0ge30pIHtcbiAgICAgICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgICAgICBjb25zdCBlbmFibGVEbHEgPSBwcm9wcy5lbmFibGVEbHEgIT09IGZhbHNlO1xuICAgICAgICBjb25zdCByZW1vdmFsUG9saWN5ID0gcHJvcHMucmVtb3ZhbFBvbGljeSA/PyBSZW1vdmFsUG9saWN5LkRFU1RST1k7XG5cbiAgICAgICAgLy8gQ3JlYXRlIERMUSBpZiBlbmFibGVkXG4gICAgICAgIGlmIChlbmFibGVEbHEpIHtcbiAgICAgICAgICAgIGNvbnN0IGRscU5hbWUgPSBwcm9wcy5xdWV1ZU5hbWUgPyBgJHtwcm9wcy5xdWV1ZU5hbWV9LWRscWAgOiB1bmRlZmluZWQ7XG4gICAgICAgICAgICB0aGlzLmRlYWRMZXR0ZXJRdWV1ZSA9IG5ldyBzcXMuUXVldWUodGhpcywgXCJEZWFkTGV0dGVyUXVldWVcIiwge1xuICAgICAgICAgICAgICAgIHF1ZXVlTmFtZTogcHJvcHMuZmlmbyAmJiBkbHFOYW1lID8gYCR7ZGxxTmFtZX0uZmlmb2AgOiBkbHFOYW1lLFxuICAgICAgICAgICAgICAgIHZpc2liaWxpdHlUaW1lb3V0OiBwcm9wcy5kbHFWaXNpYmlsaXR5VGltZW91dCA/PyBwcm9wcy52aXNpYmlsaXR5VGltZW91dCxcbiAgICAgICAgICAgICAgICByZXRlbnRpb25QZXJpb2Q6IHByb3BzLmRscVJldGVudGlvblBlcmlvZCA/PyBEdXJhdGlvbi5kYXlzKDE0KSxcbiAgICAgICAgICAgICAgICBlbmNyeXB0aW9uOiBwcm9wcy5lbmNyeXB0aW9uLFxuICAgICAgICAgICAgICAgIGVuY3J5cHRpb25NYXN0ZXJLZXk6IHByb3BzLmVuY3J5cHRpb25NYXN0ZXJLZXksXG4gICAgICAgICAgICAgICAgZW5mb3JjZVNTTDogcHJvcHMuZW5mb3JjZVNTTCxcbiAgICAgICAgICAgICAgICBmaWZvOiBwcm9wcy5maWZvLFxuICAgICAgICAgICAgICAgIGNvbnRlbnRCYXNlZERlZHVwbGljYXRpb246IHByb3BzLmZpZm8gPyBwcm9wcy5jb250ZW50QmFzZWREZWR1cGxpY2F0aW9uIDogdW5kZWZpbmVkLFxuICAgICAgICAgICAgICAgIHJlbW92YWxQb2xpY3ksXG4gICAgICAgICAgICB9KTtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIENyZWF0ZSBtYWluIHF1ZXVlXG4gICAgICAgIHRoaXMucXVldWUgPSBuZXcgc3FzLlF1ZXVlKHRoaXMsIFwiUXVldWVcIiwge1xuICAgICAgICAgICAgcXVldWVOYW1lOiBwcm9wcy5maWZvICYmIHByb3BzLnF1ZXVlTmFtZSA/IGAke3Byb3BzLnF1ZXVlTmFtZX0uZmlmb2AgOiBwcm9wcy5xdWV1ZU5hbWUsXG4gICAgICAgICAgICB2aXNpYmlsaXR5VGltZW91dDogcHJvcHMudmlzaWJpbGl0eVRpbWVvdXQsXG4gICAgICAgICAgICByZXRlbnRpb25QZXJpb2Q6IHByb3BzLnJldGVudGlvblBlcmlvZCxcbiAgICAgICAgICAgIHJlY2VpdmVNZXNzYWdlV2FpdFRpbWU6IHByb3BzLnJlY2VpdmVNZXNzYWdlV2FpdFRpbWUsXG4gICAgICAgICAgICBlbmNyeXB0aW9uOiBwcm9wcy5lbmNyeXB0aW9uLFxuICAgICAgICAgICAgZW5jcnlwdGlvbk1hc3RlcktleTogcHJvcHMuZW5jcnlwdGlvbk1hc3RlcktleSxcbiAgICAgICAgICAgIGVuZm9yY2VTU0w6IHByb3BzLmVuZm9yY2VTU0wsXG4gICAgICAgICAgICBmaWZvOiBwcm9wcy5maWZvLFxuICAgICAgICAgICAgY29udGVudEJhc2VkRGVkdXBsaWNhdGlvbjogcHJvcHMuZmlmbyA/IHByb3BzLmNvbnRlbnRCYXNlZERlZHVwbGljYXRpb24gOiB1bmRlZmluZWQsXG4gICAgICAgICAgICBkZWFkTGV0dGVyUXVldWU6IHRoaXMuZGVhZExldHRlclF1ZXVlXG4gICAgICAgICAgICAgICAgPyB7XG4gICAgICAgICAgICAgICAgICAgIHF1ZXVlOiB0aGlzLmRlYWRMZXR0ZXJRdWV1ZSxcbiAgICAgICAgICAgICAgICAgICAgbWF4UmVjZWl2ZUNvdW50OiBwcm9wcy5tYXhSZWNlaXZlQ291bnQgPz8gMyxcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgOiB1bmRlZmluZWQsXG4gICAgICAgICAgICByZW1vdmFsUG9saWN5LFxuICAgICAgICB9KTtcblxuICAgICAgICAvLyBFeHBvc2UgY29udmVuaWVuY2UgcHJvcGVydGllc1xuICAgICAgICB0aGlzLnF1ZXVlQXJuID0gdGhpcy5xdWV1ZS5xdWV1ZUFybjtcbiAgICAgICAgdGhpcy5xdWV1ZVVybCA9IHRoaXMucXVldWUucXVldWVVcmw7XG4gICAgICAgIHRoaXMucXVldWVOYW1lID0gdGhpcy5xdWV1ZS5xdWV1ZU5hbWU7XG5cbiAgICAgICAgLy8gR3JhbnQgc2VuZCBwZXJtaXNzaW9ucyBpZiBzcGVjaWZpZWRcbiAgICAgICAgaWYgKHByb3BzLmdyYW50U2VuZE1lc3NhZ2VzVG8pIHtcbiAgICAgICAgICAgIGZvciAoY29uc3QgZm4gb2YgcHJvcHMuZ3JhbnRTZW5kTWVzc2FnZXNUbykge1xuICAgICAgICAgICAgICAgIHRoaXMucXVldWUuZ3JhbnRTZW5kTWVzc2FnZXMoZm4pO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgfVxuXG4gICAgLyoqXG4gICAgICogR3JhbnQgc2VuZCBtZXNzYWdlcyBwZXJtaXNzaW9uIHRvIGEgTGFtYmRhIGZ1bmN0aW9uLlxuICAgICAqL1xuICAgIHB1YmxpYyBncmFudFNlbmRNZXNzYWdlcyhncmFudGVlOiBsYW1iZGEuSUZ1bmN0aW9uKTogdm9pZCB7XG4gICAgICAgIHRoaXMucXVldWUuZ3JhbnRTZW5kTWVzc2FnZXMoZ3JhbnRlZSk7XG4gICAgfVxuXG4gICAgLyoqXG4gICAgICogR3JhbnQgY29uc3VtZSBtZXNzYWdlcyBwZXJtaXNzaW9uIHRvIGEgTGFtYmRhIGZ1bmN0aW9uLlxuICAgICAqL1xuICAgIHB1YmxpYyBncmFudENvbnN1bWVNZXNzYWdlcyhncmFudGVlOiBsYW1iZGEuSUZ1bmN0aW9uKTogdm9pZCB7XG4gICAgICAgIHRoaXMucXVldWUuZ3JhbnRDb25zdW1lTWVzc2FnZXMoZ3JhbnRlZSk7XG4gICAgfVxuXG4gICAgLyoqXG4gICAgICogR3JhbnQgcHVyZ2UgbWVzc2FnZXMgcGVybWlzc2lvbiB0byBhIExhbWJkYSBmdW5jdGlvbi5cbiAgICAgKi9cbiAgICBwdWJsaWMgZ3JhbnRQdXJnZShncmFudGVlOiBsYW1iZGEuSUZ1bmN0aW9uKTogdm9pZCB7XG4gICAgICAgIHRoaXMucXVldWUuZ3JhbnRQdXJnZShncmFudGVlKTtcbiAgICB9XG59XG4iXX0=