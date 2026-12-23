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
exports.AppTheoryRestApi = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const apigw = __importStar(require("aws-cdk-lib/aws-apigateway"));
const constructs_1 = require("constructs");
const rest_api_waf_1 = require("./private/rest-api-waf");
const rest_api_streaming_1 = require("./private/rest-api-streaming");
const string_utils_1 = require("./private/string-utils");
class AppTheoryRestApi extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryRestApi", version: "7.12.0-rc.1" };
    api;
    webAcl;
    wafAssociation;
    handler;
    allowTestInvoke;
    scopePermissionToMethod;
    constructor(scope, id, props) {
        super(scope, id);
        this.handler = props.handler;
        this.allowTestInvoke = props.allowTestInvoke ?? true;
        this.scopePermissionToMethod = props.scopePermissionToMethod ?? true;
        this.api = new apigw.RestApi(this, "Api", {
            restApiName: props.apiName,
        });
        const defaultIntegration = new apigw.LambdaIntegration(this.handler, {
            proxy: true,
            allowTestInvoke: this.allowTestInvoke,
            scopePermissionToMethod: this.scopePermissionToMethod,
        });
        this.api.root.addMethod("ANY", defaultIntegration);
        this.api.root.addResource("{proxy+}").addMethod("ANY", defaultIntegration);
        if (props.waf) {
            const waf = (0, rest_api_waf_1.configureRestApiRegionalWaf)(this, this.api, this.api.deploymentStage, props.waf, props.apiName ?? "AppTheoryRestApi");
            this.webAcl = waf.webAcl;
            this.wafAssociation = waf.wafAssociation;
        }
    }
    addRoute(path, methods = ["ANY"], options = {}) {
        const resource = resourceForPath(this.api, path);
        const integration = new apigw.LambdaIntegration(this.handler, {
            proxy: true,
            allowTestInvoke: this.allowTestInvoke,
            scopePermissionToMethod: this.scopePermissionToMethod,
            responseTransferMode: options.streaming ? apigw.ResponseTransferMode.STREAM : apigw.ResponseTransferMode.BUFFERED,
        });
        for (const method of methods) {
            const httpMethod = String(method ?? "").trim().toUpperCase();
            if (!httpMethod)
                continue;
            resource.addMethod(httpMethod, integration);
            if (options.streaming) {
                (0, rest_api_streaming_1.markRestApiStageRouteAsStreaming)(this.api.deploymentStage, httpMethod, path);
            }
        }
    }
}
exports.AppTheoryRestApi = AppTheoryRestApi;
function resourceForPath(api, inputPath) {
    let current = api.root;
    const trimmed = (0, string_utils_1.trimRepeatedChar)(String(inputPath ?? "").trim(), "/");
    if (!trimmed)
        return current;
    for (const segment of trimmed.split("/")) {
        const part = String(segment ?? "").trim();
        if (!part)
            continue;
        current = current.getResource(part) ?? current.addResource(part);
    }
    return current;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVzdC1hcGkuanMiLCJzb3VyY2VzIjpbInJlc3QtYXBpLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQSxNQUFZLEtBQUssdURBQW1DO0FBR3BELDJDQUF1QztBQUV2Qyx5REFBcUU7QUFDckUscUVBQWdGO0FBQ2hGLHlEQUEwRDtBQXlDMUQsc0JBQThCLFNBQVEsc0JBQVM7O0lBQzdCLEdBQUcsQ0FBZ0I7SUFDbkIsTUFBTSxDQUFtQjtJQUN6QixjQUFjLENBQThCO0lBQzNDLE9BQU8sQ0FBbUI7SUFDMUIsZUFBZSxDQUFVO0lBQ3pCLHVCQUF1QixDQUFVO0lBRWxELFlBQVksS0FBZ0IsRUFBRSxFQUFVLEVBQUUsS0FBNEI7UUFDcEUsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixJQUFJLENBQUMsT0FBTyxHQUFHLEtBQUssQ0FBQyxPQUFPLENBQUM7UUFDN0IsSUFBSSxDQUFDLGVBQWUsR0FBRyxLQUFLLENBQUMsZUFBZSxJQUFJLElBQUksQ0FBQztRQUNyRCxJQUFJLENBQUMsdUJBQXVCLEdBQUcsS0FBSyxDQUFDLHVCQUF1QixJQUFJLElBQUksQ0FBQztRQUNyRSxJQUFJLENBQUMsR0FBRyxHQUFHLElBQUksS0FBSyxDQUFDLE9BQU8sQ0FBQyxJQUFJLEVBQUUsS0FBSyxFQUFFO1lBQ3hDLFdBQVcsRUFBRSxLQUFLLENBQUMsT0FBTztTQUMzQixDQUFDLENBQUM7UUFFSCxNQUFNLGtCQUFrQixHQUFHLElBQUksS0FBSyxDQUFDLGlCQUFpQixDQUFDLElBQUksQ0FBQyxPQUFPLEVBQUU7WUFDbkUsS0FBSyxFQUFFLElBQUk7WUFDWCxlQUFlLEVBQUUsSUFBSSxDQUFDLGVBQWU7WUFDckMsdUJBQXVCLEVBQUUsSUFBSSxDQUFDLHVCQUF1QjtTQUN0RCxDQUFDLENBQUM7UUFDSCxJQUFJLENBQUMsR0FBRyxDQUFDLElBQUksQ0FBQyxTQUFTLENBQUMsS0FBSyxFQUFFLGtCQUFrQixDQUFDLENBQUM7UUFDbkQsSUFBSSxDQUFDLEdBQUcsQ0FBQyxJQUFJLENBQUMsV0FBVyxDQUFDLFVBQVUsQ0FBQyxDQUFDLFNBQVMsQ0FBQyxLQUFLLEVBQUUsa0JBQWtCLENBQUMsQ0FBQztRQUUzRSxJQUFJLEtBQUssQ0FBQyxHQUFHLEVBQUUsQ0FBQztZQUNkLE1BQU0sR0FBRyxHQUFHLElBQUEsMENBQTJCLEVBQ3JDLElBQUksRUFDSixJQUFJLENBQUMsR0FBRyxFQUNSLElBQUksQ0FBQyxHQUFHLENBQUMsZUFBZSxFQUN4QixLQUFLLENBQUMsR0FBRyxFQUNULEtBQUssQ0FBQyxPQUFPLElBQUksa0JBQWtCLENBQ3BDLENBQUM7WUFDRCxJQUFxQyxDQUFDLE1BQU0sR0FBRyxHQUFHLENBQUMsTUFBTSxDQUFDO1lBQzFELElBQXdELENBQUMsY0FBYyxHQUFHLEdBQUcsQ0FBQyxjQUFjLENBQUM7UUFDaEcsQ0FBQztJQUNILENBQUM7SUFFRCxRQUFRLENBQUMsSUFBWSxFQUFFLE9BQU8sR0FBYSxDQUFDLEtBQUssQ0FBQyxFQUFFLE9BQU8sR0FBaUMsRUFBRTtRQUM1RixNQUFNLFFBQVEsR0FBRyxlQUFlLENBQUMsSUFBSSxDQUFDLEdBQUcsRUFBRSxJQUFJLENBQUMsQ0FBQztRQUNqRCxNQUFNLFdBQVcsR0FBRyxJQUFJLEtBQUssQ0FBQyxpQkFBaUIsQ0FBQyxJQUFJLENBQUMsT0FBTyxFQUFFO1lBQzVELEtBQUssRUFBRSxJQUFJO1lBQ1gsZUFBZSxFQUFFLElBQUksQ0FBQyxlQUFlO1lBQ3JDLHVCQUF1QixFQUFFLElBQUksQ0FBQyx1QkFBdUI7WUFDckQsb0JBQW9CLEVBQUUsT0FBTyxDQUFDLFNBQVMsQ0FBQyxDQUFDLENBQUMsS0FBSyxDQUFDLG9CQUFvQixDQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUMsS0FBSyxDQUFDLG9CQUFvQixDQUFDLFFBQVE7U0FDbEgsQ0FBQyxDQUFDO1FBQ0gsS0FBSyxNQUFNLE1BQU0sSUFBSSxPQUFPLEVBQUUsQ0FBQztZQUM3QixNQUFNLFVBQVUsR0FBRyxNQUFNLENBQUMsTUFBTSxJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDLFdBQVcsRUFBRSxDQUFDO1lBQzdELElBQUksQ0FBQyxVQUFVO2dCQUFFLFNBQVM7WUFDMUIsUUFBUSxDQUFDLFNBQVMsQ0FBQyxVQUFVLEVBQUUsV0FBVyxDQUFDLENBQUM7WUFDNUMsSUFBSSxPQUFPLENBQUMsU0FBUyxFQUFFLENBQUM7Z0JBQ3RCLElBQUEscURBQWdDLEVBQUMsSUFBSSxDQUFDLEdBQUcsQ0FBQyxlQUFlLEVBQUUsVUFBVSxFQUFFLElBQUksQ0FBQyxDQUFDO1lBQy9FLENBQUM7UUFDSCxDQUFDO0lBQ0gsQ0FBQztDQUNGOztBQUVELFNBQVMsZUFBZSxDQUFDLEdBQWtCLEVBQUUsU0FBaUI7SUFDNUQsSUFBSSxPQUFPLEdBQW9CLEdBQUcsQ0FBQyxJQUFJLENBQUM7SUFDeEMsTUFBTSxPQUFPLEdBQUcsSUFBQSwrQkFBZ0IsRUFBQyxNQUFNLENBQUMsU0FBUyxJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLEdBQUcsQ0FBQyxDQUFDO0lBQ3RFLElBQUksQ0FBQyxPQUFPO1FBQUUsT0FBTyxPQUFPLENBQUM7SUFFN0IsS0FBSyxNQUFNLE9BQU8sSUFBSSxPQUFPLENBQUMsS0FBSyxDQUFDLEdBQUcsQ0FBQyxFQUFFLENBQUM7UUFDekMsTUFBTSxJQUFJLEdBQUcsTUFBTSxDQUFDLE9BQU8sSUFBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUMxQyxJQUFJLENBQUMsSUFBSTtZQUFFLFNBQVM7UUFDcEIsT0FBTyxHQUFHLE9BQU8sQ0FBQyxXQUFXLENBQUMsSUFBSSxDQUFDLElBQUksT0FBTyxDQUFDLFdBQVcsQ0FBQyxJQUFJLENBQUMsQ0FBQztJQUNuRSxDQUFDO0lBQ0QsT0FBTyxPQUFPLENBQUM7QUFDakIsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCAqIGFzIGFwaWd3IGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtYXBpZ2F0ZXdheVwiO1xuaW1wb3J0IHR5cGUgKiBhcyBsYW1iZGEgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sYW1iZGFcIjtcbmltcG9ydCAqIGFzIHdhZnYyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtd2FmdjJcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5cbmltcG9ydCB7IGNvbmZpZ3VyZVJlc3RBcGlSZWdpb25hbFdhZiB9IGZyb20gXCIuL3ByaXZhdGUvcmVzdC1hcGktd2FmXCI7XG5pbXBvcnQgeyBtYXJrUmVzdEFwaVN0YWdlUm91dGVBc1N0cmVhbWluZyB9IGZyb20gXCIuL3ByaXZhdGUvcmVzdC1hcGktc3RyZWFtaW5nXCI7XG5pbXBvcnQgeyB0cmltUmVwZWF0ZWRDaGFyIH0gZnJvbSBcIi4vcHJpdmF0ZS9zdHJpbmctdXRpbHNcIjtcbmltcG9ydCB0eXBlIHsgQXBwVGhlb3J5UmVnaW9uYWxXYWZPcHRpb25zIH0gZnJvbSBcIi4vcmVnaW9uYWwtd2FmXCI7XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UmVzdEFwaVByb3BzIHtcbiAgcmVhZG9ubHkgaGFuZGxlcjogbGFtYmRhLklGdW5jdGlvbjtcbiAgcmVhZG9ubHkgYXBpTmFtZT86IHN0cmluZztcbiAgLyoqXG4gICAqIFJlZ2lvbmFsIFdBRiBhdHRhY2htZW50IGZvciB0aGUgUkVTVCBBUEkgZGVwbG95bWVudCBzdGFnZS4gU2V0IHRvIHRydWUgZm9yXG4gICAqIGFuIEFwcFRoZW9yeS1tYW5hZ2VkIFdlYkFDTCwgb3IgcHJvdmlkZSBvcHRpb25zIHRvIHJldXNlIGFuIGV4aXN0aW5nXG4gICAqIHJlZ2lvbmFsIFdlYkFDTC5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSB3YWY/OiBib29sZWFuIHwgQXBwVGhlb3J5UmVnaW9uYWxXYWZPcHRpb25zO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIEFQSSBHYXRld2F5IGNvbnNvbGUgdGVzdCBpbnZvY2F0aW9ucyBzaG91bGQgYmUgZ3JhbnRlZCBMYW1iZGEgaW52b2tlIHBlcm1pc3Npb25zLlxuICAgKlxuICAgKiBXaGVuIGZhbHNlLCB0aGUgY29uc3RydWN0IHN1cHByZXNzZXMgdGhlIGV4dHJhIGB0ZXN0LWludm9rZS1zdGFnZWAgTGFtYmRhIHBlcm1pc3Npb25zXG4gICAqIHRoYXQgQ0RLIGFkZHMgZm9yIGVhY2ggUkVTVCBBUEkgbWV0aG9kLiBUaGlzIHJlZHVjZXMgTGFtYmRhIHJlc291cmNlIHBvbGljeSBzaXplIHdoaWxlXG4gICAqIHByZXNlcnZpbmcgZGVwbG95ZWQtc3RhZ2UgaW52b2tlIHBlcm1pc3Npb25zLlxuICAgKlxuICAgKiBAZGVmYXVsdCB0cnVlXG4gICAqL1xuICByZWFkb25seSBhbGxvd1Rlc3RJbnZva2U/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIExhbWJkYSBpbnZva2UgcGVybWlzc2lvbnMgc2hvdWxkIGJlIHNjb3BlZCB0byBpbmRpdmlkdWFsIFJFU1QgQVBJIG1ldGhvZHMuXG4gICAqXG4gICAqIFdoZW4gZmFsc2UsIHRoZSBjb25zdHJ1Y3QgZ3JhbnRzIG9uZSBBUEktc2NvcGVkIGludm9rZSBwZXJtaXNzaW9uIHBlciBMYW1iZGEgaW5zdGVhZCBvZlxuICAgKiBvbmUgcGVybWlzc2lvbiBwZXIgbWV0aG9kL3BhdGggcGFpci4gVGhpcyBpcyB0aGUgc2NhbGFibGUgY2hvaWNlIGZvciBsYXJnZSBmcm9udC1jb250cm9sbGVyXG4gICAqIEFQSXMgdGhhdCByb3V0ZSBtYW55IFJFU1QgcGF0aHMgdG8gdGhlIHNhbWUgTGFtYmRhLlxuICAgKlxuICAgKiBAZGVmYXVsdCB0cnVlXG4gICAqL1xuICByZWFkb25seSBzY29wZVBlcm1pc3Npb25Ub01ldGhvZD86IGJvb2xlYW47XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UmVzdEFwaVJvdXRlT3B0aW9ucyB7XG4gIHJlYWRvbmx5IHN0cmVhbWluZz86IGJvb2xlYW47XG59XG5cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlSZXN0QXBpIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgcHVibGljIHJlYWRvbmx5IGFwaTogYXBpZ3cuUmVzdEFwaTtcbiAgcHVibGljIHJlYWRvbmx5IHdlYkFjbD86IHdhZnYyLkNmbldlYkFDTDtcbiAgcHVibGljIHJlYWRvbmx5IHdhZkFzc29jaWF0aW9uPzogd2FmdjIuQ2ZuV2ViQUNMQXNzb2NpYXRpb247XG4gIHByaXZhdGUgcmVhZG9ubHkgaGFuZGxlcjogbGFtYmRhLklGdW5jdGlvbjtcbiAgcHJpdmF0ZSByZWFkb25seSBhbGxvd1Rlc3RJbnZva2U6IGJvb2xlYW47XG4gIHByaXZhdGUgcmVhZG9ubHkgc2NvcGVQZXJtaXNzaW9uVG9NZXRob2Q6IGJvb2xlYW47XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeVJlc3RBcGlQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICB0aGlzLmhhbmRsZXIgPSBwcm9wcy5oYW5kbGVyO1xuICAgIHRoaXMuYWxsb3dUZXN0SW52b2tlID0gcHJvcHMuYWxsb3dUZXN0SW52b2tlID8/IHRydWU7XG4gICAgdGhpcy5zY29wZVBlcm1pc3Npb25Ub01ldGhvZCA9IHByb3BzLnNjb3BlUGVybWlzc2lvblRvTWV0aG9kID8/IHRydWU7XG4gICAgdGhpcy5hcGkgPSBuZXcgYXBpZ3cuUmVzdEFwaSh0aGlzLCBcIkFwaVwiLCB7XG4gICAgICByZXN0QXBpTmFtZTogcHJvcHMuYXBpTmFtZSxcbiAgICB9KTtcblxuICAgIGNvbnN0IGRlZmF1bHRJbnRlZ3JhdGlvbiA9IG5ldyBhcGlndy5MYW1iZGFJbnRlZ3JhdGlvbih0aGlzLmhhbmRsZXIsIHtcbiAgICAgIHByb3h5OiB0cnVlLFxuICAgICAgYWxsb3dUZXN0SW52b2tlOiB0aGlzLmFsbG93VGVzdEludm9rZSxcbiAgICAgIHNjb3BlUGVybWlzc2lvblRvTWV0aG9kOiB0aGlzLnNjb3BlUGVybWlzc2lvblRvTWV0aG9kLFxuICAgIH0pO1xuICAgIHRoaXMuYXBpLnJvb3QuYWRkTWV0aG9kKFwiQU5ZXCIsIGRlZmF1bHRJbnRlZ3JhdGlvbik7XG4gICAgdGhpcy5hcGkucm9vdC5hZGRSZXNvdXJjZShcIntwcm94eSt9XCIpLmFkZE1ldGhvZChcIkFOWVwiLCBkZWZhdWx0SW50ZWdyYXRpb24pO1xuXG4gICAgaWYgKHByb3BzLndhZikge1xuICAgICAgY29uc3Qgd2FmID0gY29uZmlndXJlUmVzdEFwaVJlZ2lvbmFsV2FmKFxuICAgICAgICB0aGlzLFxuICAgICAgICB0aGlzLmFwaSxcbiAgICAgICAgdGhpcy5hcGkuZGVwbG95bWVudFN0YWdlLFxuICAgICAgICBwcm9wcy53YWYsXG4gICAgICAgIHByb3BzLmFwaU5hbWUgPz8gXCJBcHBUaGVvcnlSZXN0QXBpXCIsXG4gICAgICApO1xuICAgICAgKHRoaXMgYXMgeyB3ZWJBY2w/OiB3YWZ2Mi5DZm5XZWJBQ0wgfSkud2ViQWNsID0gd2FmLndlYkFjbDtcbiAgICAgICh0aGlzIGFzIHsgd2FmQXNzb2NpYXRpb24/OiB3YWZ2Mi5DZm5XZWJBQ0xBc3NvY2lhdGlvbiB9KS53YWZBc3NvY2lhdGlvbiA9IHdhZi53YWZBc3NvY2lhdGlvbjtcbiAgICB9XG4gIH1cblxuICBhZGRSb3V0ZShwYXRoOiBzdHJpbmcsIG1ldGhvZHM6IHN0cmluZ1tdID0gW1wiQU5ZXCJdLCBvcHRpb25zOiBBcHBUaGVvcnlSZXN0QXBpUm91dGVPcHRpb25zID0ge30pOiB2b2lkIHtcbiAgICBjb25zdCByZXNvdXJjZSA9IHJlc291cmNlRm9yUGF0aCh0aGlzLmFwaSwgcGF0aCk7XG4gICAgY29uc3QgaW50ZWdyYXRpb24gPSBuZXcgYXBpZ3cuTGFtYmRhSW50ZWdyYXRpb24odGhpcy5oYW5kbGVyLCB7XG4gICAgICBwcm94eTogdHJ1ZSxcbiAgICAgIGFsbG93VGVzdEludm9rZTogdGhpcy5hbGxvd1Rlc3RJbnZva2UsXG4gICAgICBzY29wZVBlcm1pc3Npb25Ub01ldGhvZDogdGhpcy5zY29wZVBlcm1pc3Npb25Ub01ldGhvZCxcbiAgICAgIHJlc3BvbnNlVHJhbnNmZXJNb2RlOiBvcHRpb25zLnN0cmVhbWluZyA/IGFwaWd3LlJlc3BvbnNlVHJhbnNmZXJNb2RlLlNUUkVBTSA6IGFwaWd3LlJlc3BvbnNlVHJhbnNmZXJNb2RlLkJVRkZFUkVELFxuICAgIH0pO1xuICAgIGZvciAoY29uc3QgbWV0aG9kIG9mIG1ldGhvZHMpIHtcbiAgICAgIGNvbnN0IGh0dHBNZXRob2QgPSBTdHJpbmcobWV0aG9kID8/IFwiXCIpLnRyaW0oKS50b1VwcGVyQ2FzZSgpO1xuICAgICAgaWYgKCFodHRwTWV0aG9kKSBjb250aW51ZTtcbiAgICAgIHJlc291cmNlLmFkZE1ldGhvZChodHRwTWV0aG9kLCBpbnRlZ3JhdGlvbik7XG4gICAgICBpZiAob3B0aW9ucy5zdHJlYW1pbmcpIHtcbiAgICAgICAgbWFya1Jlc3RBcGlTdGFnZVJvdXRlQXNTdHJlYW1pbmcodGhpcy5hcGkuZGVwbG95bWVudFN0YWdlLCBodHRwTWV0aG9kLCBwYXRoKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cbn1cblxuZnVuY3Rpb24gcmVzb3VyY2VGb3JQYXRoKGFwaTogYXBpZ3cuUmVzdEFwaSwgaW5wdXRQYXRoOiBzdHJpbmcpOiBhcGlndy5JUmVzb3VyY2Uge1xuICBsZXQgY3VycmVudDogYXBpZ3cuSVJlc291cmNlID0gYXBpLnJvb3Q7XG4gIGNvbnN0IHRyaW1tZWQgPSB0cmltUmVwZWF0ZWRDaGFyKFN0cmluZyhpbnB1dFBhdGggPz8gXCJcIikudHJpbSgpLCBcIi9cIik7XG4gIGlmICghdHJpbW1lZCkgcmV0dXJuIGN1cnJlbnQ7XG5cbiAgZm9yIChjb25zdCBzZWdtZW50IG9mIHRyaW1tZWQuc3BsaXQoXCIvXCIpKSB7XG4gICAgY29uc3QgcGFydCA9IFN0cmluZyhzZWdtZW50ID8/IFwiXCIpLnRyaW0oKTtcbiAgICBpZiAoIXBhcnQpIGNvbnRpbnVlO1xuICAgIGN1cnJlbnQgPSBjdXJyZW50LmdldFJlc291cmNlKHBhcnQpID8/IGN1cnJlbnQuYWRkUmVzb3VyY2UocGFydCk7XG4gIH1cbiAgcmV0dXJuIGN1cnJlbnQ7XG59XG4iXX0=