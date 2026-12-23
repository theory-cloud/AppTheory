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
exports.AppTheoryS3Ingest = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const iamConcrete = __importStar(require("aws-cdk-lib/aws-iam"));
const s3 = __importStar(require("aws-cdk-lib/aws-s3"));
const s3n = __importStar(require("aws-cdk-lib/aws-s3-notifications"));
const constructs_1 = require("constructs");
const queue_1 = require("./queue");
function normalizeFilters(values) {
    if (!values)
        return [];
    const trimmed = values.map((value) => String(value).trim()).filter((value) => value.length > 0);
    return Array.from(new Set(trimmed));
}
/**
 * Secure “front door” S3 ingest wiring for import pipelines.
 *
 * This construct can:
 * - Create a secure bucket (or attach to an existing bucket)
 * - Enable S3 -> EventBridge notifications
 * - Configure S3 -> SQS notifications with prefix/suffix filters
 */
class AppTheoryS3Ingest extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryS3Ingest", version: "7.12.0-rc.1" };
    bucket;
    queue;
    queueConstruct;
    constructor(scope, id, props = {}) {
        super(scope, id);
        const enableEventBridge = props.enableEventBridge ?? false;
        if (props.bucket && props.bucketName) {
            throw new Error("AppTheoryS3Ingest does not allow bucketName when bucket is provided");
        }
        if (props.queueTarget && props.queueProps) {
            throw new Error("AppTheoryS3Ingest requires at most one of queueTarget or queueProps");
        }
        if (props.encryptionKey && props.encryption !== s3.BucketEncryption.KMS) {
            throw new Error("AppTheoryS3Ingest only supports encryptionKey when encryption is BucketEncryption.KMS");
        }
        if (!props.bucket) {
            const removalPolicy = props.removalPolicy ?? aws_cdk_lib_1.RemovalPolicy.RETAIN;
            const autoDeleteObjects = props.autoDeleteObjects ?? false;
            const encryption = props.encryption ?? s3.BucketEncryption.S3_MANAGED;
            if (encryption === s3.BucketEncryption.KMS && !props.encryptionKey) {
                throw new Error("AppTheoryS3Ingest requires encryptionKey when encryption is BucketEncryption.KMS");
            }
            this.bucket = new s3.Bucket(this, "Bucket", {
                bucketName: props.bucketName,
                blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
                encryption,
                encryptionKey: props.encryptionKey,
                enforceSSL: true,
                objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
                removalPolicy,
                autoDeleteObjects,
                eventBridgeEnabled: enableEventBridge,
            });
        }
        else {
            this.bucket = props.bucket;
            if (enableEventBridge) {
                this.bucket.enableEventBridgeNotification();
            }
        }
        if (props.queueProps) {
            this.queueConstruct = new queue_1.AppTheoryQueue(this, "Queue", props.queueProps);
            this.queue = this.queueConstruct.queue;
        }
        else if (props.queueTarget) {
            this.queue = props.queueTarget;
        }
        if (this.queue) {
            const destination = new s3n.SqsDestination(this.queue);
            const prefixes = normalizeFilters(props.prefixes);
            const suffixes = normalizeFilters(props.suffixes);
            const prefixValues = prefixes.length > 0 ? prefixes : [undefined];
            const suffixValues = suffixes.length > 0 ? suffixes : [undefined];
            for (const prefix of prefixValues) {
                for (const suffix of suffixValues) {
                    if (!prefix && !suffix) {
                        this.bucket.addEventNotification(s3.EventType.OBJECT_CREATED, destination);
                    }
                    else {
                        this.bucket.addEventNotification(s3.EventType.OBJECT_CREATED, destination, {
                            prefix,
                            suffix,
                        });
                    }
                }
            }
        }
        for (const grantee of props.grantReadTo ?? []) {
            this.bucket.grantRead(grantee);
        }
        for (const grantee of props.grantWriteTo ?? []) {
            this.bucket.grantWrite(grantee);
        }
        for (const principal of props.writerPrincipals ?? []) {
            this.bucket.addToResourcePolicy(new iamConcrete.PolicyStatement({
                principals: [principal],
                actions: ["s3:GetBucketLocation", "s3:ListBucketMultipartUploads"],
                resources: [this.bucket.bucketArn],
            }));
            this.bucket.addToResourcePolicy(new iamConcrete.PolicyStatement({
                principals: [principal],
                actions: ["s3:AbortMultipartUpload", "s3:ListMultipartUploadParts", "s3:PutObject"],
                resources: [this.bucket.arnForObjects("*")],
            }));
        }
    }
}
exports.AppTheoryS3Ingest = AppTheoryS3Ingest;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiczMtaW5nZXN0LmpzIiwic291cmNlcyI6WyJzMy1pbmdlc3QudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUE0QztBQUU1QyxNQUFZLFdBQVcsZ0RBQTRCO0FBRW5ELE1BQVksRUFBRSwrQ0FBMkI7QUFDekMsTUFBWSxHQUFHLDZEQUF5QztBQUV4RCwyQ0FBdUM7QUFFdkMsbUNBQXlDO0FBRXpDLFNBQVMsZ0JBQWdCLENBQUMsTUFBaUI7SUFDekMsSUFBSSxDQUFDLE1BQU07UUFBRSxPQUFPLEVBQUUsQ0FBQztJQUN2QixNQUFNLE9BQU8sR0FBRyxNQUFNLENBQUMsR0FBRyxDQUFDLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxNQUFNLENBQUMsS0FBSyxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUMsQ0FBQyxNQUFNLENBQUMsQ0FBQyxLQUFLLEVBQUUsRUFBRSxDQUFDLEtBQUssQ0FBQyxNQUFNLEdBQUcsQ0FBQyxDQUFDLENBQUM7SUFDaEcsT0FBTyxLQUFLLENBQUMsSUFBSSxDQUFDLElBQUksR0FBRyxDQUFDLE9BQU8sQ0FBQyxDQUFDLENBQUM7QUFDdEMsQ0FBQztBQXdGRDs7Ozs7OztHQU9HO0FBQ0gsdUJBQStCLFNBQVEsc0JBQVM7O0lBQzlCLE1BQU0sQ0FBYTtJQUNuQixLQUFLLENBQWM7SUFDbkIsY0FBYyxDQUFrQjtJQUVoRCxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLEtBQUssR0FBMkIsRUFBRTtRQUMxRSxLQUFLLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBRWpCLE1BQU0saUJBQWlCLEdBQUcsS0FBSyxDQUFDLGlCQUFpQixJQUFJLEtBQUssQ0FBQztRQUUzRCxJQUFJLEtBQUssQ0FBQyxNQUFNLElBQUksS0FBSyxDQUFDLFVBQVUsRUFBRSxDQUFDO1lBQ3JDLE1BQU0sSUFBSSxLQUFLLENBQUMscUVBQXFFLENBQUMsQ0FBQztRQUN6RixDQUFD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O2FBQ25DLENBQUMsQ0FDSCxDQUFDO1lBQ0YsSUFBSSxDQUFDLE1BQU0sQ0FBQyxtQkFBbUIsQ0FDN0IsSUFBSSxXQUFXLENBQUMsZUFBZSxDQUFDO2dCQUM5QixVQUFVLEVBQUUsQ0FBQyxTQUFTLENBQUM7Z0JBQ3ZCLE9BQU8sRUFBRSxDQUFDLHlCQUF5QixFQUFFLDZCQUE2QixFQUFFLGNBQWMsQ0FBQztnQkFDbkYsU0FBUyxFQUFFLENBQUMsSUFBSSxDQUFDLE1BQU0sQ0FBQyxhQUFhLENBQUMsR0FBRyxDQUFDLENBQUM7YUFDNUMsQ0FBQyxDQUNILENBQUM7UUFDSixDQUFDO0lBQ0gsQ0FBQztDQUNGIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgUmVtb3ZhbFBvbGljeSB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0IHR5cGUgKiBhcyBpYW0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1pYW1cIjtcbmltcG9ydCAqIGFzIGlhbUNvbmNyZXRlIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtaWFtXCI7XG5pbXBvcnQgdHlwZSAqIGFzIGttcyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWttc1wiO1xuaW1wb3J0ICogYXMgczMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1zM1wiO1xuaW1wb3J0ICogYXMgczNuIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtczMtbm90aWZpY2F0aW9uc1wiO1xuaW1wb3J0IHR5cGUgKiBhcyBzcXMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1zcXNcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5pbXBvcnQgdHlwZSB7IEFwcFRoZW9yeVF1ZXVlUHJvcHMgfSBmcm9tIFwiLi9xdWV1ZVwiO1xuaW1wb3J0IHsgQXBwVGhlb3J5UXVldWUgfSBmcm9tIFwiLi9xdWV1ZVwiO1xuXG5mdW5jdGlvbiBub3JtYWxpemVGaWx0ZXJzKHZhbHVlcz86IHN0cmluZ1tdKTogc3RyaW5nW10ge1xuICBpZiAoIXZhbHVlcykgcmV0dXJuIFtdO1xuICBjb25zdCB0cmltbWVkID0gdmFsdWVzLm1hcCgodmFsdWUpID0+IFN0cmluZyh2YWx1ZSkudHJpbSgpKS5maWx0ZXIoKHZhbHVlKSA9PiB2YWx1ZS5sZW5ndGggPiAwKTtcbiAgcmV0dXJuIEFycmF5LmZyb20obmV3IFNldCh0cmltbWVkKSk7XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UzNJbmdlc3RQcm9wcyB7XG4gIC8qKlxuICAgKiBPcHRpb25hbCBleGlzdGluZyBTMyBidWNrZXQgdG8gdXNlIGZvciBpbmdlc3QuXG4gICAqXG4gICAqIElmIG5vdCBwcm92aWRlZCwgYSBuZXcgYnVja2V0IHdpbGwgYmUgY3JlYXRlZCB3aXRoIHNlY3VyZSBkZWZhdWx0cy5cbiAgICovXG4gIHJlYWRvbmx5IGJ1Y2tldD86IHMzLklCdWNrZXQ7XG5cbiAgLyoqXG4gICAqIE5hbWUgZm9yIHRoZSBpbmdlc3QgYnVja2V0IChvbmx5IHVzZWQgaWYgYnVja2V0IGlzIG5vdCBwcm92aWRlZCkuXG4gICAqL1xuICByZWFkb25seSBidWNrZXROYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBSZW1vdmFsIHBvbGljeSBmb3IgY3JlYXRlZCByZXNvdXJjZXMuXG4gICAqIEBkZWZhdWx0IFJlbW92YWxQb2xpY3kuUkVUQUlOXG4gICAqL1xuICByZWFkb25seSByZW1vdmFsUG9saWN5PzogUmVtb3ZhbFBvbGljeTtcblxuICAvKipcbiAgICogV2hldGhlciB0byBhdXRvLWRlbGV0ZSBvYmplY3RzIGluIGEgY3JlYXRlZCBidWNrZXQgd2hlbiByZW1vdmFsUG9saWN5IGlzIERFU1RST1kuXG4gICAqIEBkZWZhdWx0IGZhbHNlXG4gICAqL1xuICByZWFkb25seSBhdXRvRGVsZXRlT2JqZWN0cz86IGJvb2xlYW47XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgdG8gZW5hYmxlIEV2ZW50QnJpZGdlIG5vdGlmaWNhdGlvbnMgZm9yIHRoZSBidWNrZXQuXG4gICAqXG4gICAqIFdoZW4gY3JlYXRpbmcgYSBidWNrZXQsIHRoaXMgc2V0cyBgZXZlbnRCcmlkZ2VFbmFibGVkYC5cbiAgICogV2hlbiB1c2luZyBhbiBleGlzdGluZyBidWNrZXQsIHRoaXMgY2FsbHMgYGVuYWJsZUV2ZW50QnJpZGdlTm90aWZpY2F0aW9uKClgLlxuICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgKi9cbiAgcmVhZG9ubHkgZW5hYmxlRXZlbnRCcmlkZ2U/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBTUVMgcXVldWUgdGFyZ2V0IGZvciBkaXJlY3QgUzMgLT4gU1FTIG5vdGlmaWNhdGlvbnMuXG4gICAqL1xuICByZWFkb25seSBxdWV1ZVRhcmdldD86IHNxcy5JUXVldWU7XG5cbiAgLyoqXG4gICAqIE9wdGlvbmFsIHF1ZXVlIHByb3BzIHRvIGNyZWF0ZSBhbiBTUVMgcXVldWUgZm9yIGRpcmVjdCBTMyAtPiBTUVMgbm90aWZpY2F0aW9ucy5cbiAgICpcbiAgICogTXV0dWFsbHkgZXhjbHVzaXZlIHdpdGggYHF1ZXVlVGFyZ2V0YC5cbiAgICovXG4gIHJlYWRvbmx5IHF1ZXVlUHJvcHM/OiBBcHBUaGVvcnlRdWV1ZVByb3BzO1xuXG4gIC8qKlxuICAgKiBPYmplY3Qga2V5IHByZWZpeGVzIHRvIG1hdGNoIGZvciBTMyAtPiBTUVMgbm90aWZpY2F0aW9ucy5cbiAgICovXG4gIHJlYWRvbmx5IHByZWZpeGVzPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIE9iamVjdCBrZXkgc3VmZml4ZXMgdG8gbWF0Y2ggZm9yIFMzIC0+IFNRUyBub3RpZmljYXRpb25zLlxuICAgKi9cbiAgcmVhZG9ubHkgc3VmZml4ZXM/OiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogT3B0aW9uYWwgYnVja2V0IGVuY3J5cHRpb24gc2V0dGluZyAob25seSB1c2VkIHdoZW4gY3JlYXRpbmcgYSBidWNrZXQpLlxuICAgKiBAZGVmYXVsdCBzMy5CdWNrZXRFbmNyeXB0aW9uLlMzX01BTkFHRURcbiAgICovXG4gIHJlYWRvbmx5IGVuY3J5cHRpb24/OiBzMy5CdWNrZXRFbmNyeXB0aW9uO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBjdXN0b21lci1tYW5hZ2VkIEtNUyBrZXkgKG9ubHkgdXNlZCB3aGVuIGNyZWF0aW5nIGEgYnVja2V0KS5cbiAgICogT25seSB2YWxpZCB3aGVuIGBlbmNyeXB0aW9uYCBpcyBgczMuQnVja2V0RW5jcnlwdGlvbi5LTVNgLlxuICAgKi9cbiAgcmVhZG9ubHkgZW5jcnlwdGlvbktleT86IGttcy5JS2V5O1xuXG4gIC8qKlxuICAgKiBQcmluY2lwYWxzIHRvIGdyYW50IHJlYWQgcGVybWlzc2lvbnMgdG8uXG4gICAqL1xuICByZWFkb25seSBncmFudFJlYWRUbz86IGlhbS5JR3JhbnRhYmxlW107XG5cbiAgLyoqXG4gICAqIFByaW5jaXBhbHMgdG8gZ3JhbnQgd3JpdGUgcGVybWlzc2lvbnMgdG8uXG4gICAqL1xuICByZWFkb25seSBncmFudFdyaXRlVG8/OiBpYW0uSUdyYW50YWJsZVtdO1xuXG4gIC8qKlxuICAgKiBDcm9zcy1hY2NvdW50IHdyaXRlciBwcmluY2lwYWxzIHRvIGFsbG93IHZpYSBidWNrZXQgcG9saWN5LlxuICAgKlxuICAgKiBUaGlzIGlzIGludGVudGlvbmFsbHkgZXhwbGljaXQgKGJ1Y2tldCBwb2xpY3kpLCByYXRoZXIgdGhhbiBpbXBsaWNpdCBtYWdpYy5cbiAgICovXG4gIHJlYWRvbmx5IHdyaXRlclByaW5jaXBhbHM/OiBpYW1Db25jcmV0ZS5JUHJpbmNpcGFsW107XG59XG5cbi8qKlxuICogU2VjdXJlIOKAnGZyb250IGRvb3LigJ0gUzMgaW5nZXN0IHdpcmluZyBmb3IgaW1wb3J0IHBpcGVsaW5lcy5cbiAqXG4gKiBUaGlzIGNvbnN0cnVjdCBjYW46XG4gKiAtIENyZWF0ZSBhIHNlY3VyZSBidWNrZXQgKG9yIGF0dGFjaCB0byBhbiBleGlzdGluZyBidWNrZXQpXG4gKiAtIEVuYWJsZSBTMyAtPiBFdmVudEJyaWRnZSBub3RpZmljYXRpb25zXG4gKiAtIENvbmZpZ3VyZSBTMyAtPiBTUVMgbm90aWZpY2F0aW9ucyB3aXRoIHByZWZpeC9zdWZmaXggZmlsdGVyc1xuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5UzNJbmdlc3QgZXh0ZW5kcyBDb25zdHJ1Y3Qge1xuICBwdWJsaWMgcmVhZG9ubHkgYnVja2V0OiBzMy5JQnVja2V0O1xuICBwdWJsaWMgcmVhZG9ubHkgcXVldWU/OiBzcXMuSVF1ZXVlO1xuICBwdWJsaWMgcmVhZG9ubHkgcXVldWVDb25zdHJ1Y3Q/OiBBcHBUaGVvcnlRdWV1ZTtcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5UzNJbmdlc3RQcm9wcyA9IHt9KSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIGNvbnN0IGVuYWJsZUV2ZW50QnJpZGdlID0gcHJvcHMuZW5hYmxlRXZlbnRCcmlkZ2UgPz8gZmFsc2U7XG5cbiAgICBpZiAocHJvcHMuYnVja2V0ICYmIHByb3BzLmJ1Y2tldE5hbWUpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeVMzSW5nZXN0IGRvZXMgbm90IGFsbG93IGJ1Y2tldE5hbWUgd2hlbiBidWNrZXQgaXMgcHJvdmlkZWRcIik7XG4gICAgfVxuXG4gICAgaWYgKHByb3BzLnF1ZXVlVGFyZ2V0ICYmIHByb3BzLnF1ZXVlUHJvcHMpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeVMzSW5nZXN0IHJlcXVpcmVzIGF0IG1vc3Qgb25lIG9mIHF1ZXVlVGFyZ2V0IG9yIHF1ZXVlUHJvcHNcIik7XG4gICAgfVxuXG4gICAgaWYgKHByb3BzLmVuY3J5cHRpb25LZXkgJiYgcHJvcHMuZW5jcnlwdGlvbiAhPT0gczMuQnVja2V0RW5jcnlwdGlvbi5LTVMpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeVMzSW5nZXN0IG9ubHkgc3VwcG9ydHMgZW5jcnlwdGlvbktleSB3aGVuIGVuY3J5cHRpb24gaXMgQnVja2V0RW5jcnlwdGlvbi5LTVNcIik7XG4gICAgfVxuXG4gICAgaWYgKCFwcm9wcy5idWNrZXQpIHtcbiAgICAgIGNvbnN0IHJlbW92YWxQb2xpY3kgPSBwcm9wcy5yZW1vdmFsUG9saWN5ID8/IFJlbW92YWxQb2xpY3kuUkVUQUlOO1xuICAgICAgY29uc3QgYXV0b0RlbGV0ZU9iamVjdHMgPSBwcm9wcy5hdXRvRGVsZXRlT2JqZWN0cyA/PyBmYWxzZTtcbiAgICAgIGNvbnN0IGVuY3J5cHRpb24gPSBwcm9wcy5lbmNyeXB0aW9uID8/IHMzLkJ1Y2tldEVuY3J5cHRpb24uUzNfTUFOQUdFRDtcblxuICAgICAgaWYgKGVuY3J5cHRpb24gPT09IHMzLkJ1Y2tldEVuY3J5cHRpb24uS01TICYmICFwcm9wcy5lbmNyeXB0aW9uS2V5KSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeVMzSW5nZXN0IHJlcXVpcmVzIGVuY3J5cHRpb25LZXkgd2hlbiBlbmNyeXB0aW9uIGlzIEJ1Y2tldEVuY3J5cHRpb24uS01TXCIpO1xuICAgICAgfVxuXG4gICAgICB0aGlzLmJ1Y2tldCA9IG5ldyBzMy5CdWNrZXQodGhpcywgXCJCdWNrZXRcIiwge1xuICAgICAgICBidWNrZXROYW1lOiBwcm9wcy5idWNrZXROYW1lLFxuICAgICAgICBibG9ja1B1YmxpY0FjY2VzczogczMuQmxvY2tQdWJsaWNBY2Nlc3MuQkxPQ0tfQUxMLFxuICAgICAgICBlbmNyeXB0aW9uLFxuICAgICAgICBlbmNyeXB0aW9uS2V5OiBwcm9wcy5lbmNyeXB0aW9uS2V5LFxuICAgICAgICBlbmZvcmNlU1NMOiB0cnVlLFxuICAgICAgICBvYmplY3RPd25lcnNoaXA6IHMzLk9iamVjdE93bmVyc2hpcC5CVUNLRVRfT1dORVJfRU5GT1JDRUQsXG4gICAgICAgIHJlbW92YWxQb2xpY3ksXG4gICAgICAgIGF1dG9EZWxldGVPYmplY3RzLFxuICAgICAgICBldmVudEJyaWRnZUVuYWJsZWQ6IGVuYWJsZUV2ZW50QnJpZGdlLFxuICAgICAgfSk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuYnVja2V0ID0gcHJvcHMuYnVja2V0O1xuICAgICAgaWYgKGVuYWJsZUV2ZW50QnJpZGdlKSB7XG4gICAgICAgIHRoaXMuYnVja2V0LmVuYWJsZUV2ZW50QnJpZGdlTm90aWZpY2F0aW9uKCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgaWYgKHByb3BzLnF1ZXVlUHJvcHMpIHtcbiAgICAgIHRoaXMucXVldWVDb25zdHJ1Y3QgPSBuZXcgQXBwVGhlb3J5UXVldWUodGhpcywgXCJRdWV1ZVwiLCBwcm9wcy5xdWV1ZVByb3BzKTtcbiAgICAgIHRoaXMucXVldWUgPSB0aGlzLnF1ZXVlQ29uc3RydWN0LnF1ZXVlO1xuICAgIH0gZWxzZSBpZiAocHJvcHMucXVldWVUYXJnZXQpIHtcbiAgICAgIHRoaXMucXVldWUgPSBwcm9wcy5xdWV1ZVRhcmdldDtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5xdWV1ZSkge1xuICAgICAgY29uc3QgZGVzdGluYXRpb24gPSBuZXcgczNuLlNxc0Rlc3RpbmF0aW9uKHRoaXMucXVldWUpO1xuXG4gICAgICBjb25zdCBwcmVmaXhlcyA9IG5vcm1hbGl6ZUZpbHRlcnMocHJvcHMucHJlZml4ZXMpO1xuICAgICAgY29uc3Qgc3VmZml4ZXMgPSBub3JtYWxpemVGaWx0ZXJzKHByb3BzLnN1ZmZpeGVzKTtcblxuICAgICAgY29uc3QgcHJlZml4VmFsdWVzID0gcHJlZml4ZXMubGVuZ3RoID4gMCA/IHByZWZpeGVzIDogW3VuZGVmaW5lZF07XG4gICAgICBjb25zdCBzdWZmaXhWYWx1ZXMgPSBzdWZmaXhlcy5sZW5ndGggPiAwID8gc3VmZml4ZXMgOiBbdW5kZWZpbmVkXTtcblxuICAgICAgZm9yIChjb25zdCBwcmVmaXggb2YgcHJlZml4VmFsdWVzKSB7XG4gICAgICAgIGZvciAoY29uc3Qgc3VmZml4IG9mIHN1ZmZpeFZhbHVlcykge1xuICAgICAgICAgIGlmICghcHJlZml4ICYmICFzdWZmaXgpIHtcbiAgICAgICAgICAgIHRoaXMuYnVja2V0LmFkZEV2ZW50Tm90aWZpY2F0aW9uKHMzLkV2ZW50VHlwZS5PQkpFQ1RfQ1JFQVRFRCwgZGVzdGluYXRpb24pO1xuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICB0aGlzLmJ1Y2tldC5hZGRFdmVudE5vdGlmaWNhdGlvbihzMy5FdmVudFR5cGUuT0JKRUNUX0NSRUFURUQsIGRlc3RpbmF0aW9uLCB7XG4gICAgICAgICAgICAgIHByZWZpeCxcbiAgICAgICAgICAgICAgc3VmZml4LFxuICAgICAgICAgICAgfSk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgZm9yIChjb25zdCBncmFudGVlIG9mIHByb3BzLmdyYW50UmVhZFRvID8/IFtdKSB7XG4gICAgICB0aGlzLmJ1Y2tldC5ncmFudFJlYWQoZ3JhbnRlZSk7XG4gICAgfVxuICAgIGZvciAoY29uc3QgZ3JhbnRlZSBvZiBwcm9wcy5ncmFudFdyaXRlVG8gPz8gW10pIHtcbiAgICAgIHRoaXMuYnVja2V0LmdyYW50V3JpdGUoZ3JhbnRlZSk7XG4gICAgfVxuXG4gICAgZm9yIChjb25zdCBwcmluY2lwYWwgb2YgcHJvcHMud3JpdGVyUHJpbmNpcGFscyA/PyBbXSkge1xuICAgICAgdGhpcy5idWNrZXQuYWRkVG9SZXNvdXJjZVBvbGljeShcbiAgICAgICAgbmV3IGlhbUNvbmNyZXRlLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgICAgcHJpbmNpcGFsczogW3ByaW5jaXBhbF0sXG4gICAgICAgICAgYWN0aW9uczogW1wiczM6R2V0QnVja2V0TG9jYXRpb25cIiwgXCJzMzpMaXN0QnVja2V0TXVsdGlwYXJ0VXBsb2Fkc1wiXSxcbiAgICAgICAgICByZXNvdXJjZXM6IFt0aGlzLmJ1Y2tldC5idWNrZXRBcm5dLFxuICAgICAgICB9KSxcbiAgICAgICk7XG4gICAgICB0aGlzLmJ1Y2tldC5hZGRUb1Jlc291cmNlUG9saWN5KFxuICAgICAgICBuZXcgaWFtQ29uY3JldGUuUG9saWN5U3RhdGVtZW50KHtcbiAgICAgICAgICBwcmluY2lwYWxzOiBbcHJpbmNpcGFsXSxcbiAgICAgICAgICBhY3Rpb25zOiBbXCJzMzpBYm9ydE11bHRpcGFydFVwbG9hZFwiLCBcInMzOkxpc3RNdWx0aXBhcnRVcGxvYWRQYXJ0c1wiLCBcInMzOlB1dE9iamVjdFwiXSxcbiAgICAgICAgICByZXNvdXJjZXM6IFt0aGlzLmJ1Y2tldC5hcm5Gb3JPYmplY3RzKFwiKlwiKV0sXG4gICAgICAgIH0pLFxuICAgICAgKTtcbiAgICB9XG4gIH1cbn1cblxuIl19