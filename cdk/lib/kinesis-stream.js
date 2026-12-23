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
exports.AppTheoryKinesisStream = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const kinesis = __importStar(require("aws-cdk-lib/aws-kinesis"));
const constructs_1 = require("constructs");
/**
 * AppTheory Kinesis Data Stream construct.
 *
 * Creates or wraps a single Kinesis Data Stream and exposes the stable stream
 * identity plus AppTheory grant helpers. Event source mappings and CloudWatch
 * Logs destinations are intentionally separate constructs.
 */
class AppTheoryKinesisStream extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryKinesisStream", version: "7.12.0-rc.1" };
    /**
     * The Kinesis stream, created or imported.
     */
    stream;
    /**
     * The ARN of the stream.
     */
    streamArn;
    /**
     * The name of the stream.
     */
    streamName;
    constructor(scope, id, props = {}) {
        super(scope, id);
        if (props.stream) {
            validateImportedStreamProps(props);
            this.stream = props.stream;
        }
        else {
            this.stream = new kinesis.Stream(this, "Stream", streamProps(props));
        }
        this.streamArn = this.stream.streamArn;
        this.streamName = this.stream.streamName;
        for (const grantee of props.grantReadTo ?? []) {
            this.grantRead(grantee);
        }
        for (const grantee of props.grantWriteTo ?? []) {
            this.grantWrite(grantee);
        }
        for (const grantee of props.grantReadWriteTo ?? []) {
            this.grantReadWrite(grantee);
        }
    }
    /**
     * Grant read permissions for this stream and its contents.
     */
    grantRead(grantee) {
        return this.stream.grantRead(grantee);
    }
    /**
     * Grant write permissions for this stream and its contents.
     */
    grantWrite(grantee) {
        return this.stream.grantWrite(grantee);
    }
    /**
     * Grant read/write permissions for this stream and its contents.
     */
    grantReadWrite(grantee) {
        return this.stream.grantReadWrite(grantee);
    }
}
exports.AppTheoryKinesisStream = AppTheoryKinesisStream;
function streamProps(props) {
    const mode = props.mode ?? kinesis.StreamMode.ON_DEMAND;
    const encryption = props.encryption ?? kinesis.StreamEncryption.MANAGED;
    validateModeAndShardCount(mode, props.shardCount);
    validateEncryption(encryption, props.encryptionKey);
    return {
        streamName: props.streamName,
        streamMode: mode,
        shardCount: mode === kinesis.StreamMode.PROVISIONED ? (props.shardCount ?? 1) : undefined,
        retentionPeriod: props.retentionPeriod,
        encryption,
        encryptionKey: props.encryptionKey,
        removalPolicy: props.removalPolicy ?? aws_cdk_lib_1.RemovalPolicy.RETAIN,
    };
}
function validateImportedStreamProps(props) {
    const forbidden = [];
    if (props.streamName !== undefined)
        forbidden.push("streamName");
    if (props.mode !== undefined)
        forbidden.push("mode");
    if (props.shardCount !== undefined)
        forbidden.push("shardCount");
    if (props.retentionPeriod !== undefined)
        forbidden.push("retentionPeriod");
    if (props.encryption !== undefined)
        forbidden.push("encryption");
    if (props.encryptionKey !== undefined)
        forbidden.push("encryptionKey");
    if (props.removalPolicy !== undefined)
        forbidden.push("removalPolicy");
    if (forbidden.length > 0) {
        throw new Error(`AppTheoryKinesisStream does not allow create-time properties with an imported stream: ${forbidden.join(", ")}`);
    }
}
function validateModeAndShardCount(mode, shardCount) {
    if (mode === kinesis.StreamMode.ON_DEMAND && shardCount !== undefined) {
        throw new Error("AppTheoryKinesisStream requires mode PROVISIONED when shardCount is provided");
    }
    if (mode !== kinesis.StreamMode.PROVISIONED || shardCount === undefined || aws_cdk_lib_1.Token.isUnresolved(shardCount)) {
        return;
    }
    if (!Number.isInteger(shardCount) || shardCount < 1) {
        throw new Error("AppTheoryKinesisStream requires shardCount to be a positive integer");
    }
}
function validateEncryption(encryption, encryptionKey) {
    if (encryption === kinesis.StreamEncryption.UNENCRYPTED) {
        throw new Error("AppTheoryKinesisStream requires stream encryption");
    }
    if (encryption === kinesis.StreamEncryption.KMS && !encryptionKey) {
        throw new Error("AppTheoryKinesisStream requires encryptionKey when encryption is StreamEncryption.KMS");
    }
    if (encryptionKey && encryption !== kinesis.StreamEncryption.KMS) {
        throw new Error("AppTheoryKinesisStream only supports encryptionKey when encryption is StreamEncryption.KMS");
    }
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoia2luZXNpcy1zdHJlYW0uanMiLCJzb3VyY2VzIjpbImtpbmVzaXMtc3RyZWFtLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSw2Q0FBNkQ7QUFHN0QsTUFBWSxPQUFPLG9EQUFnQztBQUNuRCwyQ0FBdUM7QUFnR3ZDOzs7Ozs7R0FNRztBQUNILDRCQUFvQyxTQUFRLHNCQUFTOztJQUNuRDs7T0FFRztJQUNhLE1BQU0sQ0FBa0I7SUFFeEM7O09BRUc7SUFDYSxTQUFTLENBQVM7SUFFbEM7O09BRUc7SUFDYSxVQUFVLENBQVM7SUFFbkMsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUFLLEdBQWdDLEVBQUU7UUFDL0UsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixJQUFJLEtBQUssQ0FBQyxNQUFNLEVBQUUsQ0FBQztZQUNqQiwyQkFBMkIsQ0FBQyxLQUFLLENBQUMsQ0FBQztZQUNuQyxJQUFJLENBQUMsTUFBTSxHQUFHLEtBQUssQ0FBQyxNQUFNLENBQUM7UUFDN0IsQ0FBQzthQUFNLENBQUM7WUFDTixJQUFJLENBQUMsTUFBTSxHQUFHLElBQUksT0FBTyxDQUFDLE1BQU0sQ0FBQyxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDO1FBQ3ZFLENBQUM7UUFFRCxJQUFJLENBQUMsU0FBUyxHQUFHLElBQUksQ0FBQyxNQUFNLENBQUMsU0FBUyxDQUFDO1FBQ3ZDLElBQUksQ0FBQyxVQUFVLEdBQUcsSUFBSSxDQUFDLE1BQU0sQ0FBQyxVQUFVLENBQUM7UUFFekMsS0FBSyxNQUFNLE9BQU8sSUFBSSxLQUFLLENBQUMsV0FBVyxJQUFJLEVBQUUsRUFBRSxDQUFDO1lBQzlDLElBQUksQ0FBQyxTQUFTLENBQUMsT0FBTyxDQUFDLENBQUM7UUFDMUIsQ0FBQztRQUNELEtBQUssTUFBTSxPQUFPLElBQUksS0FBSyxDQUFDLFlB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c0NvbnRlbnQiOlsiaW1wb3J0IHsgRHVyYXRpb24sIFJlbW92YWxQb2xpY3ksIFRva2VuIH0gZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgdHlwZSAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0IHR5cGUgKiBhcyBrbXMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1rbXNcIjtcbmltcG9ydCAqIGFzIGtpbmVzaXMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1raW5lc2lzXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG4vKipcbiAqIFByb3BlcnRpZXMgZm9yIEFwcFRoZW9yeUtpbmVzaXNTdHJlYW0uXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5S2luZXNpc1N0cmVhbVByb3BzIHtcbiAgLyoqXG4gICAqIEV4aXN0aW5nIEtpbmVzaXMgc3RyZWFtIHRvIHdyYXAuXG4gICAqXG4gICAqIFdoZW4gcHJvdmlkZWQsIGNyZWF0ZS10aW1lIHByb3BlcnRpZXMgc3VjaCBhcyBzdHJlYW1OYW1lLCBtb2RlLFxuICAgKiBzaGFyZENvdW50LCByZXRlbnRpb25QZXJpb2QsIGVuY3J5cHRpb24sIGVuY3J5cHRpb25LZXksIGFuZFxuICAgKiByZW1vdmFsUG9saWN5IGFyZSByZWplY3RlZCBzbyBpbXBvcnRzIGNhbm5vdCBhY2NpZGVudGFsbHkgc3ludGhlc2l6ZSBhXG4gICAqIHJlcGxhY2VtZW50IHN0cmVhbS5cbiAgICpcbiAgICogQGRlZmF1bHQgLSBjcmVhdGUgYSBuZXcgS2luZXNpcyBEYXRhIFN0cmVhbVxuICAgKi9cbiAgcmVhZG9ubHkgc3RyZWFtPzoga2luZXNpcy5JU3RyZWFtO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBwaHlzaWNhbCBzdHJlYW0gbmFtZSBmb3IgYSBuZXdseSBjcmVhdGVkIHN0cmVhbS5cbiAgICpcbiAgICogQGRlZmF1bHQgLSBDbG91ZEZvcm1hdGlvbi1nZW5lcmF0ZWQgbmFtZVxuICAgKi9cbiAgcmVhZG9ubHkgc3RyZWFtTmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogQ2FwYWNpdHkgbW9kZSBmb3IgYSBuZXdseSBjcmVhdGVkIHN0cmVhbS5cbiAgICpcbiAgICogQGRlZmF1bHQga2luZXNpcy5TdHJlYW1Nb2RlLk9OX0RFTUFORFxuICAgKi9cbiAgcmVhZG9ubHkgbW9kZT86IGtpbmVzaXMuU3RyZWFtTW9kZTtcblxuICAvKipcbiAgICogU2hhcmQgY291bnQgZm9yIHByb3Zpc2lvbmVkIHN0cmVhbXMuXG4gICAqXG4gICAqIE9ubHkgdmFsaWQgd2hlbiBtb2RlIGlzIGtpbmVzaXMuU3RyZWFtTW9kZS5QUk9WSVNJT05FRC5cbiAgICpcbiAgICogQGRlZmF1bHQgMSB3aGVuIG1vZGUgaXMgUFJPVklTSU9ORURcbiAgICovXG4gIHJlYWRvbmx5IHNoYXJkQ291bnQ/OiBudW1iZXI7XG5cbiAgLyoqXG4gICAqIFJldGVudGlvbiBwZXJpb2QgZm9yIHN0cmVhbSByZWNvcmRzLlxuICAgKlxuICAgKiBAZGVmYXVsdCAtIEtpbmVzaXMgZGVmYXVsdCByZXRlbnRpb24gcGVyaW9kXG4gICAqL1xuICByZWFkb25seSByZXRlbnRpb25QZXJpb2Q/OiBEdXJhdGlvbjtcblxuICAvKipcbiAgICogU2VydmVyLXNpZGUgZW5jcnlwdGlvbiBmb3IgYSBuZXdseSBjcmVhdGVkIHN0cmVhbS5cbiAgICpcbiAgICogQXBwVGhlb3J5IHN1cHBvcnRzIEFXUy1tYW5hZ2VkIEtpbmVzaXMgZW5jcnlwdGlvbiBhbmQgZXhwbGljaXRcbiAgICogY3VzdG9tZXItbWFuYWdlZCBLTVMga2V5cy4gVW5lbmNyeXB0ZWQgc3RyZWFtcyBhcmUgcmVqZWN0ZWQuXG4gICAqXG4gICAqIEBkZWZhdWx0IGtpbmVzaXMuU3RyZWFtRW5jcnlwdGlvbi5NQU5BR0VEXG4gICAqL1xuICByZWFkb25seSBlbmNyeXB0aW9uPzoga2luZXNpcy5TdHJlYW1FbmNyeXB0aW9uO1xuXG4gIC8qKlxuICAgKiBDdXN0b21lci1tYW5hZ2VkIEtNUyBrZXkgZm9yIHN0cmVhbSBlbmNyeXB0aW9uLlxuICAgKlxuICAgKiBSZXF1aXJlcyBlbmNyeXB0aW9uIHRvIGJlIGtpbmVzaXMuU3RyZWFtRW5jcnlwdGlvbi5LTVMuXG4gICAqXG4gICAqIEBkZWZhdWx0IC0gbm8gY3VzdG9tZXItbWFuYWdlZCBLTVMga2V5XG4gICAqL1xuICByZWFkb25seSBlbmNyeXB0aW9uS2V5Pzoga21zLklLZXk7XG5cbiAgLyoqXG4gICAqIFJlbW92YWwgcG9saWN5IGZvciBhIG5ld2x5IGNyZWF0ZWQgc3RyZWFtLlxuICAgKlxuICAgKiBAZGVmYXVsdCBSZW1vdmFsUG9saWN5LlJFVEFJTlxuICAgKi9cbiAgcmVhZG9ubHkgcmVtb3ZhbFBvbGljeT86IFJlbW92YWxQb2xpY3k7XG5cbiAgLyoqXG4gICAqIFByaW5jaXBhbHMgdG8gZ3JhbnQgcmVhZCBwZXJtaXNzaW9ucyB0by5cbiAgICpcbiAgICogQGRlZmF1bHQgLSBObyBhZGRpdGlvbmFsIHJlYWQgZ3JhbnRzXG4gICAqL1xuICByZWFkb25seSBncmFudFJlYWRUbz86IGlhbS5JR3JhbnRhYmxlW107XG5cbiAgLyoqXG4gICAqIFByaW5jaXBhbHMgdG8gZ3JhbnQgd3JpdGUgcGVybWlzc2lvbnMgdG8uXG4gICAqXG4gICAqIEBkZWZhdWx0IC0gTm8gYWRkaXRpb25hbCB3cml0ZSBncmFudHNcbiAgICovXG4gIHJlYWRvbmx5IGdyYW50V3JpdGVUbz86IGlhbS5JR3JhbnRhYmxlW107XG5cbiAgLyoqXG4gICAqIFByaW5jaXBhbHMgdG8gZ3JhbnQgcmVhZC93cml0ZSBwZXJtaXNzaW9ucyB0by5cbiAgICpcbiAgICogQGRlZmF1bHQgLSBObyBhZGRpdGlvbmFsIHJlYWQvd3JpdGUgZ3JhbnRzXG4gICAqL1xuICByZWFkb25seSBncmFudFJlYWRXcml0ZVRvPzogaWFtLklHcmFudGFibGVbXTtcbn1cblxuLyoqXG4gKiBBcHBUaGVvcnkgS2luZXNpcyBEYXRhIFN0cmVhbSBjb25zdHJ1Y3QuXG4gKlxuICogQ3JlYXRlcyBvciB3cmFwcyBhIHNpbmdsZSBLaW5lc2lzIERhdGEgU3RyZWFtIGFuZCBleHBvc2VzIHRoZSBzdGFibGUgc3RyZWFtXG4gKiBpZGVudGl0eSBwbHVzIEFwcFRoZW9yeSBncmFudCBoZWxwZXJzLiBFdmVudCBzb3VyY2UgbWFwcGluZ3MgYW5kIENsb3VkV2F0Y2hcbiAqIExvZ3MgZGVzdGluYXRpb25zIGFyZSBpbnRlbnRpb25hbGx5IHNlcGFyYXRlIGNvbnN0cnVjdHMuXG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlLaW5lc2lzU3RyZWFtIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqXG4gICAqIFRoZSBLaW5lc2lzIHN0cmVhbSwgY3JlYXRlZCBvciBpbXBvcnRlZC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBzdHJlYW06IGtpbmVzaXMuSVN0cmVhbTtcblxuICAvKipcbiAgICogVGhlIEFSTiBvZiB0aGUgc3RyZWFtLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHN0cmVhbUFybjogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgbmFtZSBvZiB0aGUgc3RyZWFtLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHN0cmVhbU5hbWU6IHN0cmluZztcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5S2luZXNpc1N0cmVhbVByb3BzID0ge30pIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgaWYgKHByb3BzLnN0cmVhbSkge1xuICAgICAgdmFsaWRhdGVJbXBvcnRlZFN0cmVhbVByb3BzKHByb3BzKTtcbiAgICAgIHRoaXMuc3RyZWFtID0gcHJvcHMuc3RyZWFtO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLnN0cmVhbSA9IG5ldyBraW5lc2lzLlN0cmVhbSh0aGlzLCBcIlN0cmVhbVwiLCBzdHJlYW1Qcm9wcyhwcm9wcykpO1xuICAgIH1cblxuICAgIHRoaXMuc3RyZWFtQXJuID0gdGhpcy5zdHJlYW0uc3RyZWFtQXJuO1xuICAgIHRoaXMuc3RyZWFtTmFtZSA9IHRoaXMuc3RyZWFtLnN0cmVhbU5hbWU7XG5cbiAgICBmb3IgKGNvbnN0IGdyYW50ZWUgb2YgcHJvcHMuZ3JhbnRSZWFkVG8gPz8gW10pIHtcbiAgICAgIHRoaXMuZ3JhbnRSZWFkKGdyYW50ZWUpO1xuICAgIH1cbiAgICBmb3IgKGNvbnN0IGdyYW50ZWUgb2YgcHJvcHMuZ3JhbnRXcml0ZVRvID8/IFtdKSB7XG4gICAgICB0aGlzLmdyYW50V3JpdGUoZ3JhbnRlZSk7XG4gICAgfVxuICAgIGZvciAoY29uc3QgZ3JhbnRlZSBvZiBwcm9wcy5ncmFudFJlYWRXcml0ZVRvID8/IFtdKSB7XG4gICAgICB0aGlzLmdyYW50UmVhZFdyaXRlKGdyYW50ZWUpO1xuICAgIH1cbiAgfVxuXG4gIC8qKlxuICAgKiBHcmFudCByZWFkIHBlcm1pc3Npb25zIGZvciB0aGlzIHN0cmVhbSBhbmQgaXRzIGNvbnRlbnRzLlxuICAgKi9cbiAgcHVibGljIGdyYW50UmVhZChncmFudGVlOiBpYW0uSUdyYW50YWJsZSk6IGlhbS5HcmFudCB7XG4gICAgcmV0dXJuIHRoaXMuc3RyZWFtLmdyYW50UmVhZChncmFudGVlKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBHcmFudCB3cml0ZSBwZXJtaXNzaW9ucyBmb3IgdGhpcyBzdHJlYW0gYW5kIGl0cyBjb250ZW50cy5cbiAgICovXG4gIHB1YmxpYyBncmFudFdyaXRlKGdyYW50ZWU6IGlhbS5JR3JhbnRhYmxlKTogaWFtLkdyYW50IHtcbiAgICByZXR1cm4gdGhpcy5zdHJlYW0uZ3JhbnRXcml0ZShncmFudGVlKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBHcmFudCByZWFkL3dyaXRlIHBlcm1pc3Npb25zIGZvciB0aGlzIHN0cmVhbSBhbmQgaXRzIGNvbnRlbnRzLlxuICAgKi9cbiAgcHVibGljIGdyYW50UmVhZFdyaXRlKGdyYW50ZWU6IGlhbS5JR3JhbnRhYmxlKTogaWFtLkdyYW50IHtcbiAgICByZXR1cm4gdGhpcy5zdHJlYW0uZ3JhbnRSZWFkV3JpdGUoZ3JhbnRlZSk7XG4gIH1cbn1cblxuZnVuY3Rpb24gc3RyZWFtUHJvcHMocHJvcHM6IEFwcFRoZW9yeUtpbmVzaXNTdHJlYW1Qcm9wcyk6IGtpbmVzaXMuU3RyZWFtUHJvcHMge1xuICBjb25zdCBtb2RlID0gcHJvcHMubW9kZSA/PyBraW5lc2lzLlN0cmVhbU1vZGUuT05fREVNQU5EO1xuICBjb25zdCBlbmNyeXB0aW9uID0gcHJvcHMuZW5jcnlwdGlvbiA/PyBraW5lc2lzLlN0cmVhbUVuY3J5cHRpb24uTUFOQUdFRDtcblxuICB2YWxpZGF0ZU1vZGVBbmRTaGFyZENvdW50KG1vZGUsIHByb3BzLnNoYXJkQ291bnQpO1xuICB2YWxpZGF0ZUVuY3J5cHRpb24oZW5jcnlwdGlvbiwgcHJvcHMuZW5jcnlwdGlvbktleSk7XG5cbiAgcmV0dXJuIHtcbiAgICBzdHJlYW1OYW1lOiBwcm9wcy5zdHJlYW1OYW1lLFxuICAgIHN0cmVhbU1vZGU6IG1vZGUsXG4gICAgc2hhcmRDb3VudDogbW9kZSA9PT0ga2luZXNpcy5TdHJlYW1Nb2RlLlBST1ZJU0lPTkVEID8gKHByb3BzLnNoYXJkQ291bnQgPz8gMSkgOiB1bmRlZmluZWQsXG4gICAgcmV0ZW50aW9uUGVyaW9kOiBwcm9wcy5yZXRlbnRpb25QZXJpb2QsXG4gICAgZW5jcnlwdGlvbixcbiAgICBlbmNyeXB0aW9uS2V5OiBwcm9wcy5lbmNyeXB0aW9uS2V5LFxuICAgIHJlbW92YWxQb2xpY3k6IHByb3BzLnJlbW92YWxQb2xpY3kgPz8gUmVtb3ZhbFBvbGljeS5SRVRBSU4sXG4gIH07XG59XG5cbmZ1bmN0aW9uIHZhbGlkYXRlSW1wb3J0ZWRTdHJlYW1Qcm9wcyhwcm9wczogQXBwVGhlb3J5S2luZXNpc1N0cmVhbVByb3BzKTogdm9pZCB7XG4gIGNvbnN0IGZvcmJpZGRlbjogc3RyaW5nW10gPSBbXTtcblxuICBpZiAocHJvcHMuc3RyZWFtTmFtZSAhPT0gdW5kZWZpbmVkKSBmb3JiaWRkZW4ucHVzaChcInN0cmVhbU5hbWVcIik7XG4gIGlmIChwcm9wcy5tb2RlICE9PSB1bmRlZmluZWQpIGZvcmJpZGRlbi5wdXNoKFwibW9kZVwiKTtcbiAgaWYgKHByb3BzLnNoYXJkQ291bnQgIT09IHVuZGVmaW5lZCkgZm9yYmlkZGVuLnB1c2goXCJzaGFyZENvdW50XCIpO1xuICBpZiAocHJvcHMucmV0ZW50aW9uUGVyaW9kICE9PSB1bmRlZmluZWQpIGZvcmJpZGRlbi5wdXNoKFwicmV0ZW50aW9uUGVyaW9kXCIpO1xuICBpZiAocHJvcHMuZW5jcnlwdGlvbiAhPT0gdW5kZWZpbmVkKSBmb3JiaWRkZW4ucHVzaChcImVuY3J5cHRpb25cIik7XG4gIGlmIChwcm9wcy5lbmNyeXB0aW9uS2V5ICE9PSB1bmRlZmluZWQpIGZvcmJpZGRlbi5wdXNoKFwiZW5jcnlwdGlvbktleVwiKTtcbiAgaWYgKHByb3BzLnJlbW92YWxQb2xpY3kgIT09IHVuZGVmaW5lZCkgZm9yYmlkZGVuLnB1c2goXCJyZW1vdmFsUG9saWN5XCIpO1xuXG4gIGlmIChmb3JiaWRkZW4ubGVuZ3RoID4gMCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlLaW5lc2lzU3RyZWFtIGRvZXMgbm90IGFsbG93IGNyZWF0ZS10aW1lIHByb3BlcnRpZXMgd2l0aCBhbiBpbXBvcnRlZCBzdHJlYW06ICR7Zm9yYmlkZGVuLmpvaW4oXCIsIFwiKX1gLFxuICAgICk7XG4gIH1cbn1cblxuZnVuY3Rpb24gdmFsaWRhdGVNb2RlQW5kU2hhcmRDb3VudChtb2RlOiBraW5lc2lzLlN0cmVhbU1vZGUsIHNoYXJkQ291bnQ/OiBudW1iZXIpOiB2b2lkIHtcbiAgaWYgKG1vZGUgPT09IGtpbmVzaXMuU3RyZWFtTW9kZS5PTl9ERU1BTkQgJiYgc2hhcmRDb3VudCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5S2luZXNpc1N0cmVhbSByZXF1aXJlcyBtb2RlIFBST1ZJU0lPTkVEIHdoZW4gc2hhcmRDb3VudCBpcyBwcm92aWRlZFwiKTtcbiAgfVxuXG4gIGlmIChtb2RlICE9PSBraW5lc2lzLlN0cmVhbU1vZGUuUFJPVklTSU9ORUQgfHwgc2hhcmRDb3VudCA9PT0gdW5kZWZpbmVkIHx8IFRva2VuLmlzVW5yZXNvbHZlZChzaGFyZENvdW50KSkge1xuICAgIHJldHVybjtcbiAgfVxuXG4gIGlmICghTnVtYmVyLmlzSW50ZWdlcihzaGFyZENvdW50KSB8fCBzaGFyZENvdW50IDwgMSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeUtpbmVzaXNTdHJlYW0gcmVxdWlyZXMgc2hhcmRDb3VudCB0byBiZSBhIHBvc2l0aXZlIGludGVnZXJcIik7XG4gIH1cbn1cblxuZnVuY3Rpb24gdmFsaWRhdGVFbmNyeXB0aW9uKGVuY3J5cHRpb246IGtpbmVzaXMuU3RyZWFtRW5jcnlwdGlvbiwgZW5jcnlwdGlvbktleT86IGttcy5JS2V5KTogdm9pZCB7XG4gIGlmIChlbmNyeXB0aW9uID09PSBraW5lc2lzLlN0cmVhbUVuY3J5cHRpb24uVU5FTkNSWVBURUQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlLaW5lc2lzU3RyZWFtIHJlcXVpcmVzIHN0cmVhbSBlbmNyeXB0aW9uXCIpO1xuICB9XG5cbiAgaWYgKGVuY3J5cHRpb24gPT09IGtpbmVzaXMuU3RyZWFtRW5jcnlwdGlvbi5LTVMgJiYgIWVuY3J5cHRpb25LZXkpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlLaW5lc2lzU3RyZWFtIHJlcXVpcmVzIGVuY3J5cHRpb25LZXkgd2hlbiBlbmNyeXB0aW9uIGlzIFN0cmVhbUVuY3J5cHRpb24uS01TXCIpO1xuICB9XG5cbiAgaWYgKGVuY3J5cHRpb25LZXkgJiYgZW5jcnlwdGlvbiAhPT0ga2luZXNpcy5TdHJlYW1FbmNyeXB0aW9uLktNUykge1xuICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeUtpbmVzaXNTdHJlYW0gb25seSBzdXBwb3J0cyBlbmNyeXB0aW9uS2V5IHdoZW4gZW5jcnlwdGlvbiBpcyBTdHJlYW1FbmNyeXB0aW9uLktNU1wiKTtcbiAgfVxufVxuIl19