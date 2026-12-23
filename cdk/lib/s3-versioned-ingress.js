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
exports.AppTheoryS3VersionedIngress = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const s3 = __importStar(require("aws-cdk-lib/aws-s3"));
const constructs_1 = require("constructs");
const NAMESPACE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;
const BUNDLE_ID_PATTERN = /^rel_[0-9a-z]{26}$/;
/**
 * Version-pinned artifact ingress bucket for Theory Cloud namespace releases.
 *
 * The construct owns one hardened, versioned bucket, its seven-day incomplete
 * multipart-upload reaping rule, and the one-action IAM grant path for
 * namespace bundles. Grant locations must be literal values, so every grant
 * targets one exact object key; unresolved token locations are rejected. It
 * does not issue temporary credentials, mint bundle identifiers, or define
 * artifact URI schemes.
 */
class AppTheoryS3VersionedIngress extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryS3VersionedIngress", version: "7.12.0-rc.1" };
    /** Canonical object-key root for every namespace release bundle. */
    static KEY_ROOT = "ns/";
    /** CloudFormation-resolved physical bucket name. */
    bucketName;
    /** CloudFormation-resolved bucket ARN. */
    bucketArn;
    /** Canonical object-key root for every namespace release bundle. */
    keyRoot;
    bucket;
    constructor(scope, id, props = {}) {
        super(scope, id);
        this.bucket = new s3.Bucket(this, "Bucket", {
            bucketName: props.bucketName,
            versioned: true,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            encryption: s3.BucketEncryption.S3_MANAGED,
            enforceSSL: true,
            lifecycleRules: [{ abortIncompleteMultipartUploadAfter: aws_cdk_lib_1.Duration.days(7), enabled: true }],
            objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
        });
        this.bucketName = this.bucket.bucketName;
        this.bucketArn = this.bucket.bucketArn;
        this.keyRoot = AppTheoryS3VersionedIngress.KEY_ROOT;
    }
    /**
     * Grant one principal `s3:PutObject` on one namespace bundle resource.
     *
     * `s3:PutObject` inherently covers multipart create, part upload, and
     * completion on the same key; separate abort and part-listing actions remain
     * ungranted. Location values must be literal strings: AppTheory validates them
     * at synthesis and rejects unresolved CDK tokens, because a grant cannot
     * guarantee an exact key for a location that CloudFormation only resolves at
     * deployment. Missing inputs still fail closed before any grant is added.
     */
    grantUpload(grantee, namespaceSlug, bundleId) {
        return this.grantExactObject(grantee, namespaceSlug, bundleId, "s3:PutObject");
    }
    /**
     * Grant one principal permission to read one pinned namespace bundle version.
     *
     * The grant includes only `s3:GetObjectVersion`. Inputs must be literal
     * strings and target one exact bundle key; unresolved CDK tokens are rejected.
     * Unversioned reads and bucket listing remain ungranted.
     */
    grantVersionedRead(grantee, namespaceSlug, bundleId) {
        return this.grantExactObject(grantee, namespaceSlug, bundleId, "s3:GetObjectVersion");
    }
    grantExactObject(grantee, namespaceSlug, bundleId, action) {
        if (!grantee || !grantee.grantPrincipal) {
            throw new Error("AppTheoryS3VersionedIngress requires a grantable principal");
        }
        const slug = validateLocationValue(namespaceSlug, "namespaceSlug", NAMESPACE_SLUG_PATTERN);
        const id = validateLocationValue(bundleId, "bundleId", BUNDLE_ID_PATTERN);
        const objectKey = aws_cdk_lib_1.Fn.join("", [AppTheoryS3VersionedIngress.KEY_ROOT, slug, "/", id]);
        return iam.Grant.addToPrincipal({
            grantee,
            actions: [action],
            resourceArns: [this.bucket.arnForObjects(objectKey)],
        });
    }
}
exports.AppTheoryS3VersionedIngress = AppTheoryS3VersionedIngress;
function validateLocationValue(value, propName, pattern) {
    if (value === undefined || value === null) {
        throw new Error(`AppTheoryS3VersionedIngress requires ${propName}`);
    }
    if (aws_cdk_lib_1.Token.isUnresolved(value)) {
        throw new Error(`AppTheoryS3VersionedIngress ${propName} must be a literal value; unresolved CDK tokens are rejected because AppTheory cannot guarantee an exact-key grant for a CloudFormation-resolved location`);
    }
    if (!pattern.test(value)) {
        throw new Error(`AppTheoryS3VersionedIngress ${propName} must match ${pattern.source}`);
    }
    return value;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiczMtdmVyc2lvbmVkLWluZ3Jlc3MuanMiLCJzb3VyY2VzIjpbInMzLXZlcnNpb25lZC1pbmdyZXNzLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBa0Q7QUFDbEQsTUFBWSxHQUFHLGdEQUE0QjtBQUMzQyxNQUFZLEVBQUUsK0NBQTJCO0FBQ3pDLDJDQUF1QztBQUV2QyxNQUFNLHNCQUFzQixHQUFHLDJCQUEyQixDQUFDO0FBQzNELE1BQU0saUJBQWlCLEdBQUcsb0JBQW9CLENBQUM7QUFlL0M7Ozs7Ozs7OztHQVNHO0FBQ0gsaUNBQXlDLFNBQVEsc0JBQVM7O0lBQ3hELG9FQUFvRTtJQUM3RCxNQUFNLENBQVUsUUFBUSxHQUFHLEtBQUssQ0FBQztJQUV4QyxvREFBb0Q7SUFDcEMsVUFBVSxDQUFTO0lBRW5DLDBDQUEwQztJQUMxQixTQUFTLENBQVM7SUFFbEMsb0VBQW9FO0lBQ3BELE9BQU8sQ0FBUztJQUVmLE1BQU0sQ0FBWTtJQUVuQyxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLEtBQUssR0FBcUMsRUFBRTtRQUNwRixLQUFLLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBRWpCLElBQUksQ0FBQyxNQUFNLEdBQUcsSUFBSSxFQUFFLENBQUMsTUFBTSxDQUFDLElBQUksRUFBRSxRQUFRLEVBQUU7WUFDMUMsVUFBVSxFQUFFLEtBQUssQ0FBQyxVQUFVO1lBQzVCLFNBQVMsRUFBRSxJQUFJO1lBQ2YsaUJBQWlCLEVBQUUsRUFBRSxDQUFDLGlCQUFpQixDQUFDLFNBQVM7WUFDakQsVUFBVSxFQUFFLEVBQUUsQ0FBQyxnQkFBZ0IsQ0FBQyxVQUFVO1lBQzFDLFVBQVUsRUFBRSxJQUFJO1lBQ2hCLGNBQWMsRUFBRSxDQUFDLEVBQUUsbUNBQW1DLEVBQUUsc0JBQVEsQ0FBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLEVBQUUsT0FBTyxFQUFFLElBQUksRUFBRSxDQUFDO1lBQzFGLGVBQWUsRUFBRSxFQUFFLENBQUMsZUFBZSxDQUFDLHFCQUFxQjtTQUMxRCxDQUFDLENBQUM7UUFFSCxJQUFJLENBQUMsVUFBVSxHQUFHLElBQUksQ0FBQyxNQUFNLENBQUMsVUFBVSxDQUFDO1FBQ3pDLElBQUksQ0FBQyxTQUFTLEdBQUcsSUFBSSxDQUFDLE1BQU0sQ0FBQyxTQUFTLENBQUM7UUFDdkMsSUFBSSxDQUFDLE9BQU8sR0FBRywyQkFBMkIsQ0FBQyxRQUFRLENBQUM7SUFDdEQsQ0FBQztJQUVEOzs7Ozs7Ozs7T0FTRztJQUNJLFdBQVcsQ0FBQyxPQUF1QixFQUFFLGFBQXFCLEVBQUUsUUFBZ0I7UUFDakYsT0FBTyxJQUFJLENBQUMsZ0JBQWdCLENBQUMsT0FBTyxFQUFFLGFBQWEsRUFBRSxRQUFRLEVBQUUsY0FBYyxDQUFDLENBQUM7SUFDakYsQ0FBQztJQUVEOzs7Ozs7T0FNRztJQUNJLGtCQUFrQixDQUFDLE9BQXVCLEVBQUUsYUFBcUIsRUFBRSxRQUFnQjtRQUN4RixPQUFPLElBQUksQ0FBQyxnQkFBZ0IsQ0FBQyxPQUFPLEVBQUUsYUFBYSxFQUFFLFFBQVEsRUFBRSxxQkFBcUIsQ0FBQyxDQUFDO0lBQ3hGLENBQUM7SUFFTyxnQkFBZ0IsQ0FDdEIsT0FBdUIsRUFDdkIsYUFBcUIsRUFDckIsUUFBZ0IsRUFDaEIsTUFBYztRQUVkLElBQUksQ0FBQyxPQUFPLElBQUksQ0FBQyxPQUFPLENBQUMsY0FBYyxFQUFFLENBQUM7WUFDeEMsTUFBTSxJQUFJLEtBQUssQ0FBQyw0REFBNEQsQ0FBQyxDQUFDO1FBQ2hGLENBQUM7UUFFRCxNQUFNLElBQUksR0FBRyxxQkFBcUIsQ0FBQyxhQUFhLEVBQUUsZUFBZSxFQUFFLHNCQUFzQixDQUFDLENBQUM7UUFDM0YsTUFBTSxFQUFFLEdBQUcscUJBQXFCLENBQUMsUUFBUSxFQUFFLFVBQVUsRUFBRSxpQkFBaUIsQ0FBQyxDQUFDO1FBQzFFLE1BQU0sU0FBUyxHQUFHLGdCQUFFLENBQUMsSUFBSSxDQUFDLEVBQUUsRUFBRSxDQUFDLDJCQUEyQixDQUFDLFFBQVEsRUFBRSxJQUFJLEVBQUUsR0FBRyxFQUFFLEVBQUUsQ0FBQyxDQUFDLENBQUM7UUFFckYsT0FBTyxHQUFHLENBQUMsS0FBSyxDQUFDLGNBQWMsQ0FBQztZQUM5QixPQUFPO1lBQ1AsT0FBTyxFQUFFLENBQUMsTUFBTSxDQUFDO1lBQ2pCLFlBQVksRUFBRSxDQUFDLElBQUksQ0FBQyxNQUFNLENBQUMsYUFBYSxDQUFDLFNBQVMsQ0FBQyxDQUFDO1NBQ3JELENBQUMsQ0FBQztJQUNMLENBQUM7Q0FDRjs7QUFFRCxTQUFTLHFCQUFxQixDQUFDLEtBQWEsRUFBRSxRQUFnQixFQUFFLE9BQWU7SUFDN0UsSUFBSSxLQUFLLEtBQUssU0FBUyxJQUFJLEtBQUssS0FBSyxJQUFJLEVBQUUsQ0FBQztRQUMxQyxNQUFNLElBQUksS0FBSyxDQUFDLHdDQUF3QyxRQUFRLEVBQUUsQ0FBQyxDQUFDO0lBQ3RFLENBQUM7SUFDRCxJQUFJLG1CQUFLLENBQUMsWUFBWSxDQUFDLEtBQUssQ0FBQyxFQUFFLENBQUM7UUFDOUIsTUFBTSxJQUFJLEtBQUssQ0FDYiwrQkFBK0IsUUFBUSwySkFBMkosQ0FDbk0sQ0FBQztJQUNKLENBQUM7SUFDRCxJQUFJLENBQUMsT0FBTyxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsRUFBRSxDQUFDO1FBQ3pCLE1BQU0sSUFBSSxLQUFLLENBQUMsK0JBQStCLFFBQVEsZUFBZSxPQUFPLENBQUMsTUFBTSxFQUFFLENBQUMsQ0FBQztJQUMxRixDQUFDO0lBQ0QsT0FBTyxLQUFLLENBQUM7QUFDZixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgRHVyYXRpb24sIEZuLCBUb2tlbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0ICogYXMgaWFtIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtaWFtXCI7XG5pbXBvcnQgKiBhcyBzMyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXMzXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG5jb25zdCBOQU1FU1BBQ0VfU0xVR19QQVRURVJOID0gL15bYS16MC05XVthLXowLTktXXsxLDYyfSQvO1xuY29uc3QgQlVORExFX0lEX1BBVFRFUk4gPSAvXnJlbF9bMC05YS16XXsyNn0kLztcblxuLyoqXG4gKiBQcm9wcyBmb3IgdGhlIEFwcFRoZW9yeVMzVmVyc2lvbmVkSW5ncmVzcyBjb25zdHJ1Y3QuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UzNWZXJzaW9uZWRJbmdyZXNzUHJvcHMge1xuICAvKipcbiAgICogUGh5c2ljYWwgbmFtZSBmb3IgdGhlIGFydGlmYWN0IGluZ3Jlc3MgYnVja2V0LlxuICAgKlxuICAgKiBUb2tlbi12YWx1ZWQgbmFtZXMgcGFzcyB0aHJvdWdoIHRvIHRoZSBTMyBjb25zdHJ1Y3QgdW5jaGFuZ2VkLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgKENsb3VkRm9ybWF0aW9uLWdlbmVyYXRlZCBuYW1lKVxuICAgKi9cbiAgcmVhZG9ubHkgYnVja2V0TmFtZT86IHN0cmluZztcbn1cblxuLyoqXG4gKiBWZXJzaW9uLXBpbm5lZCBhcnRpZmFjdCBpbmdyZXNzIGJ1Y2tldCBmb3IgVGhlb3J5IENsb3VkIG5hbWVzcGFjZSByZWxlYXNlcy5cbiAqXG4gKiBUaGUgY29uc3RydWN0IG93bnMgb25lIGhhcmRlbmVkLCB2ZXJzaW9uZWQgYnVja2V0LCBpdHMgc2V2ZW4tZGF5IGluY29tcGxldGVcbiAqIG11bHRpcGFydC11cGxvYWQgcmVhcGluZyBydWxlLCBhbmQgdGhlIG9uZS1hY3Rpb24gSUFNIGdyYW50IHBhdGggZm9yXG4gKiBuYW1lc3BhY2UgYnVuZGxlcy4gR3JhbnQgbG9jYXRpb25zIG11c3QgYmUgbGl0ZXJhbCB2YWx1ZXMsIHNvIGV2ZXJ5IGdyYW50XG4gKiB0YXJnZXRzIG9uZSBleGFjdCBvYmplY3Qga2V5OyB1bnJlc29sdmVkIHRva2VuIGxvY2F0aW9ucyBhcmUgcmVqZWN0ZWQuIEl0XG4gKiBkb2VzIG5vdCBpc3N1ZSB0ZW1wb3JhcnkgY3JlZGVudGlhbHMsIG1pbnQgYnVuZGxlIGlkZW50aWZpZXJzLCBvciBkZWZpbmVcbiAqIGFydGlmYWN0IFVSSSBzY2hlbWVzLlxuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5UzNWZXJzaW9uZWRJbmdyZXNzIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqIENhbm9uaWNhbCBvYmplY3Qta2V5IHJvb3QgZm9yIGV2ZXJ5IG5hbWVzcGFjZSByZWxlYXNlIGJ1bmRsZS4gKi9cbiAgcHVibGljIHN0YXRpYyByZWFkb25seSBLRVlfUk9PVCA9IFwibnMvXCI7XG5cbiAgLyoqIENsb3VkRm9ybWF0aW9uLXJlc29sdmVkIHBoeXNpY2FsIGJ1Y2tldCBuYW1lLiAqL1xuICBwdWJsaWMgcmVhZG9ubHkgYnVja2V0TmFtZTogc3RyaW5nO1xuXG4gIC8qKiBDbG91ZEZvcm1hdGlvbi1yZXNvbHZlZCBidWNrZXQgQVJOLiAqL1xuICBwdWJsaWMgcmVhZG9ubHkgYnVja2V0QXJuOiBzdHJpbmc7XG5cbiAgLyoqIENhbm9uaWNhbCBvYmplY3Qta2V5IHJvb3QgZm9yIGV2ZXJ5IG5hbWVzcGFjZSByZWxlYXNlIGJ1bmRsZS4gKi9cbiAgcHVibGljIHJlYWRvbmx5IGtleVJvb3Q6IHN0cmluZztcblxuICBwcml2YXRlIHJlYWRvbmx5IGJ1Y2tldDogczMuQnVja2V0O1xuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlTM1ZlcnNpb25lZEluZ3Jlc3NQcm9wcyA9IHt9KSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIHRoaXMuYnVja2V0ID0gbmV3IHMzLkJ1Y2tldCh0aGlzLCBcIkJ1Y2tldFwiLCB7XG4gICAgICBidWNrZXROYW1lOiBwcm9wcy5idWNrZXROYW1lLFxuICAgICAgdmVyc2lvbmVkOiB0cnVlLFxuICAgICAgYmxvY2tQdWJsaWNBY2Nlc3M6IHMzLkJsb2NrUHVibGljQWNjZXNzLkJMT0NLX0FMTCxcbiAgICAgIGVuY3J5cHRpb246IHMzLkJ1Y2tldEVuY3J5cHRpb24uUzNfTUFOQUdFRCxcbiAgICAgIGVuZm9yY2VTU0w6IHRydWUsXG4gICAgICBsaWZlY3ljbGVSdWxlczogW3sgYWJvcnRJbmNvbXBsZXRlTXVsdGlwYXJ0VXBsb2FkQWZ0ZXI6IER1cmF0aW9uLmRheXMoNyksIGVuYWJsZWQ6IHRydWUgfV0sXG4gICAgICBvYmplY3RPd25lcnNoaXA6IHMzLk9iamVjdE93bmVyc2hpcC5CVUNLRVRfT1dORVJfRU5GT1JDRUQsXG4gICAgfSk7XG5cbiAgICB0aGlzLmJ1Y2tldE5hbWUgPSB0aGlzLmJ1Y2tldC5idWNrZXROYW1lO1xuICAgIHRoaXMuYnVja2V0QXJuID0gdGhpcy5idWNrZXQuYnVja2V0QXJuO1xuICAgIHRoaXMua2V5Um9vdCA9IEFwcFRoZW9yeVMzVmVyc2lvbmVkSW5ncmVzcy5LRVlfUk9PVDtcbiAgfVxuXG4gIC8qKlxuICAgKiBHcmFudCBvbmUgcHJpbmNpcGFsIGBzMzpQdXRPYmplY3RgIG9uIG9uZSBuYW1lc3BhY2UgYnVuZGxlIHJlc291cmNlLlxuICAgKlxuICAgKiBgczM6UHV0T2JqZWN0YCBpbmhlcmVudGx5IGNvdmVycyBtdWx0aXBhcnQgY3JlYXRlLCBwYXJ0IHVwbG9hZCwgYW5kXG4gICAqIGNvbXBsZXRpb24gb24gdGhlIHNhbWUga2V5OyBzZXBhcmF0ZSBhYm9ydCBhbmQgcGFydC1saXN0aW5nIGFjdGlvbnMgcmVtYWluXG4gICAqIHVuZ3JhbnRlZC4gTG9jYXRpb24gdmFsdWVzIG11c3QgYmUgbGl0ZXJhbCBzdHJpbmdzOiBBcHBUaGVvcnkgdmFsaWRhdGVzIHRoZW1cbiAgICogYXQgc3ludGhlc2lzIGFuZCByZWplY3RzIHVucmVzb2x2ZWQgQ0RLIHRva2VucywgYmVjYXVzZSBhIGdyYW50IGNhbm5vdFxuICAgKiBndWFyYW50ZWUgYW4gZXhhY3Qga2V5IGZvciBhIGxvY2F0aW9uIHRoYXQgQ2xvdWRGb3JtYXRpb24gb25seSByZXNvbHZlcyBhdFxuICAgKiBkZXBsb3ltZW50LiBNaXNzaW5nIGlucHV0cyBzdGlsbCBmYWlsIGNsb3NlZCBiZWZvcmUgYW55IGdyYW50IGlzIGFkZGVkLlxuICAgKi9cbiAgcHVibGljIGdyYW50VXBsb2FkKGdyYW50ZWU6IGlhbS5JR3JhbnRhYmxlLCBuYW1lc3BhY2VTbHVnOiBzdHJpbmcsIGJ1bmRsZUlkOiBzdHJpbmcpOiBpYW0uR3JhbnQge1xuICAgIHJldHVybiB0aGlzLmdyYW50RXhhY3RPYmplY3QoZ3JhbnRlZSwgbmFtZXNwYWNlU2x1ZywgYnVuZGxlSWQsIFwiczM6UHV0T2JqZWN0XCIpO1xuICB9XG5cbiAgLyoqXG4gICAqIEdyYW50IG9uZSBwcmluY2lwYWwgcGVybWlzc2lvbiB0byByZWFkIG9uZSBwaW5uZWQgbmFtZXNwYWNlIGJ1bmRsZSB2ZXJzaW9uLlxuICAgKlxuICAgKiBUaGUgZ3JhbnQgaW5jbHVkZXMgb25seSBgczM6R2V0T2JqZWN0VmVyc2lvbmAuIElucHV0cyBtdXN0IGJlIGxpdGVyYWxcbiAgICogc3RyaW5ncyBhbmQgdGFyZ2V0IG9uZSBleGFjdCBidW5kbGUga2V5OyB1bnJlc29sdmVkIENESyB0b2tlbnMgYXJlIHJlamVjdGVkLlxuICAgKiBVbnZlcnNpb25lZCByZWFkcyBhbmQgYnVja2V0IGxpc3RpbmcgcmVtYWluIHVuZ3JhbnRlZC5cbiAgICovXG4gIHB1YmxpYyBncmFudFZlcnNpb25lZFJlYWQoZ3JhbnRlZTogaWFtLklHcmFudGFibGUsIG5hbWVzcGFjZVNsdWc6IHN0cmluZywgYnVuZGxlSWQ6IHN0cmluZyk6IGlhbS5HcmFudCB7XG4gICAgcmV0dXJuIHRoaXMuZ3JhbnRFeGFjdE9iamVjdChncmFudGVlLCBuYW1lc3BhY2VTbHVnLCBidW5kbGVJZCwgXCJzMzpHZXRPYmplY3RWZXJzaW9uXCIpO1xuICB9XG5cbiAgcHJpdmF0ZSBncmFudEV4YWN0T2JqZWN0KFxuICAgIGdyYW50ZWU6IGlhbS5JR3JhbnRhYmxlLFxuICAgIG5hbWVzcGFjZVNsdWc6IHN0cmluZyxcbiAgICBidW5kbGVJZDogc3RyaW5nLFxuICAgIGFjdGlvbjogc3RyaW5nLFxuICApOiBpYW0uR3JhbnQge1xuICAgIGlmICghZ3JhbnRlZSB8fCAhZ3JhbnRlZS5ncmFudFByaW5jaXBhbCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5UzNWZXJzaW9uZWRJbmdyZXNzIHJlcXVpcmVzIGEgZ3JhbnRhYmxlIHByaW5jaXBhbFwiKTtcbiAgICB9XG5cbiAgICBjb25zdCBzbHVnID0gdmFsaWRhdGVMb2NhdGlvblZhbHVlKG5hbWVzcGFjZVNsdWcsIFwibmFtZXNwYWNlU2x1Z1wiLCBOQU1FU1BBQ0VfU0xVR19QQVRURVJOKTtcbiAgICBjb25zdCBpZCA9IHZhbGlkYXRlTG9jYXRpb25WYWx1ZShidW5kbGVJZCwgXCJidW5kbGVJZFwiLCBCVU5ETEVfSURfUEFUVEVSTik7XG4gICAgY29uc3Qgb2JqZWN0S2V5ID0gRm4uam9pbihcIlwiLCBbQXBwVGhlb3J5UzNWZXJzaW9uZWRJbmdyZXNzLktFWV9ST09ULCBzbHVnLCBcIi9cIiwgaWRdKTtcblxuICAgIHJldHVybiBpYW0uR3JhbnQuYWRkVG9QcmluY2lwYWwoe1xuICAgICAgZ3JhbnRlZSxcbiAgICAgIGFjdGlvbnM6IFthY3Rpb25dLFxuICAgICAgcmVzb3VyY2VBcm5zOiBbdGhpcy5idWNrZXQuYXJuRm9yT2JqZWN0cyhvYmplY3RLZXkpXSxcbiAgICB9KTtcbiAgfVxufVxuXG5mdW5jdGlvbiB2YWxpZGF0ZUxvY2F0aW9uVmFsdWUodmFsdWU6IHN0cmluZywgcHJvcE5hbWU6IHN0cmluZywgcGF0dGVybjogUmVnRXhwKTogc3RyaW5nIHtcbiAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQgfHwgdmFsdWUgPT09IG51bGwpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeVMzVmVyc2lvbmVkSW5ncmVzcyByZXF1aXJlcyAke3Byb3BOYW1lfWApO1xuICB9XG4gIGlmIChUb2tlbi5pc1VucmVzb2x2ZWQodmFsdWUpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeVMzVmVyc2lvbmVkSW5ncmVzcyAke3Byb3BOYW1lfSBtdXN0IGJlIGEgbGl0ZXJhbCB2YWx1ZTsgdW5yZXNvbHZlZCBDREsgdG9rZW5zIGFyZSByZWplY3RlZCBiZWNhdXNlIEFwcFRoZW9yeSBjYW5ub3QgZ3VhcmFudGVlIGFuIGV4YWN0LWtleSBncmFudCBmb3IgYSBDbG91ZEZvcm1hdGlvbi1yZXNvbHZlZCBsb2NhdGlvbmAsXG4gICAgKTtcbiAgfVxuICBpZiAoIXBhdHRlcm4udGVzdCh2YWx1ZSkpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoYEFwcFRoZW9yeVMzVmVyc2lvbmVkSW5ncmVzcyAke3Byb3BOYW1lfSBtdXN0IG1hdGNoICR7cGF0dGVybi5zb3VyY2V9YCk7XG4gIH1cbiAgcmV0dXJuIHZhbHVlO1xufVxuIl19