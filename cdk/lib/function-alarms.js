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
exports.AppTheoryFunctionAlarms = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const cloudwatch = __importStar(require("aws-cdk-lib/aws-cloudwatch"));
const constructs_1 = require("constructs");
class AppTheoryFunctionAlarms extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryFunctionAlarms", version: "7.12.0-rc.1" };
    errors;
    throttles;
    constructor(scope, id, props) {
        super(scope, id);
        const period = props.period ?? aws_cdk_lib_1.Duration.minutes(5);
        const errorThreshold = props.errorThreshold ?? 1;
        const throttleThreshold = props.throttleThreshold ?? 1;
        this.errors = new cloudwatch.Alarm(this, "Errors", {
            metric: props.fn.metricErrors({ period }),
            threshold: errorThreshold,
            evaluationPeriods: 1,
        });
        this.throttles = new cloudwatch.Alarm(this, "Throttles", {
            metric: props.fn.metricThrottles({ period }),
            threshold: throttleThreshold,
            evaluationPeriods: 1,
        });
    }
}
exports.AppTheoryFunctionAlarms = AppTheoryFunctionAlarms;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZnVuY3Rpb24tYWxhcm1zLmpzIiwic291cmNlcyI6WyJmdW5jdGlvbi1hbGFybXMudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztBQUFBLDZDQUF1QztBQUN2QyxNQUFZLFVBQVUsdURBQW1DO0FBRXpELDJDQUF1QztBQVN2Qyw2QkFBcUMsU0FBUSxzQkFBUzs7SUFDcEMsTUFBTSxDQUFtQjtJQUN6QixTQUFTLENBQW1CO0lBRTVDLFlBQVksS0FBZ0IsRUFBRSxFQUFVLEVBQUUsS0FBbUM7UUFDM0UsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixNQUFNLE1BQU0sR0FBRyxLQUFLLENBQUMsTUFBTSxJQUFJLHNCQUFRLENBQUMsT0FBTyxDQUFDLENBQUMsQ0FBQyxDQUFDO1FBQ25ELE1BQU0sY0FBYyxHQUFHLEtBQUssQ0FBQyxjQUFjLElBQUksQ0FBQyxDQUFDO1FBQ2pELE1BQU0saUJBQWlCLEdBQUcsS0FBSyxDQUFDLGlCQUFpQixJQUFJLENBQUMsQ0FBQztRQUV2RCxJQUFJLENBQUMsTUFBTSxHQUFHLElBQUksVUFBVSxDQUFDLEtBQUssQ0FBQyxJQUFJLEVBQUUsUUFBUSxFQUFFO1lBQ2pELE1BQU0sRUFBRSxLQUFLLENBQUMsRUFBRSxDQUFDLFlBQVksQ0FBQyxFQUFFLE1BQU0sRUFBRSxDQUFDO1lBQ3pDLFNBQVMsRUFBRSxjQUFjO1lBQ3pCLGlCQUFpQixFQUFFLENBQUM7U0FDckIsQ0FBQyxDQUFDO1FBRUgsSUFBSSxDQUFDLFNBQVMsR0FBRyxJQUFJLFVBQVUsQ0FBQyxLQUFLLENBQUMsSUFBSSxFQUFFLFdBQVcsRUFBRTtZQUN2RCxNQUFNLEVBQUUsS0FBSyxDQUFDLEVBQUUsQ0FBQyxlQUFlLENBQUMsRUFBRSxNQUFNLEVBQUUsQ0FBQztZQUM1QyxTQUFTLEVBQUUsaUJBQWlCO1lBQzVCLGlCQUFpQixFQUFFLENBQUM7U0FDckIsQ0FBQyxDQUFDO0lBQ0wsQ0FBQztDQUNGIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgRHVyYXRpb24gfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGNsb3Vkd2F0Y2ggZnJvbSBcImF3cy1jZGstbGliL2F3cy1jbG91ZHdhdGNoXCI7XG5pbXBvcnQgdHlwZSAqIGFzIGxhbWJkYSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxhbWJkYVwiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlGdW5jdGlvbkFsYXJtc1Byb3BzIHtcbiAgcmVhZG9ubHkgZm46IGxhbWJkYS5JRnVuY3Rpb247XG4gIHJlYWRvbmx5IHBlcmlvZD86IER1cmF0aW9uO1xuICByZWFkb25seSBlcnJvclRocmVzaG9sZD86IG51bWJlcjtcbiAgcmVhZG9ubHkgdGhyb3R0bGVUaHJlc2hvbGQ/OiBudW1iZXI7XG59XG5cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlGdW5jdGlvbkFsYXJtcyBleHRlbmRzIENvbnN0cnVjdCB7XG4gIHB1YmxpYyByZWFkb25seSBlcnJvcnM6IGNsb3Vkd2F0Y2guQWxhcm07XG4gIHB1YmxpYyByZWFkb25seSB0aHJvdHRsZXM6IGNsb3Vkd2F0Y2guQWxhcm07XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUZ1bmN0aW9uQWxhcm1zUHJvcHMpIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgY29uc3QgcGVyaW9kID0gcHJvcHMucGVyaW9kID8/IER1cmF0aW9uLm1pbnV0ZXMoNSk7XG4gICAgY29uc3QgZXJyb3JUaHJlc2hvbGQgPSBwcm9wcy5lcnJvclRocmVzaG9sZCA/PyAxO1xuICAgIGNvbnN0IHRocm90dGxlVGhyZXNob2xkID0gcHJvcHMudGhyb3R0bGVUaHJlc2hvbGQgPz8gMTtcblxuICAgIHRoaXMuZXJyb3JzID0gbmV3IGNsb3Vkd2F0Y2guQWxhcm0odGhpcywgXCJFcnJvcnNcIiwge1xuICAgICAgbWV0cmljOiBwcm9wcy5mbi5tZXRyaWNFcnJvcnMoeyBwZXJpb2QgfSksXG4gICAgICB0aHJlc2hvbGQ6IGVycm9yVGhyZXNob2xkLFxuICAgICAgZXZhbHVhdGlvblBlcmlvZHM6IDEsXG4gICAgfSk7XG5cbiAgICB0aGlzLnRocm90dGxlcyA9IG5ldyBjbG91ZHdhdGNoLkFsYXJtKHRoaXMsIFwiVGhyb3R0bGVzXCIsIHtcbiAgICAgIG1ldHJpYzogcHJvcHMuZm4ubWV0cmljVGhyb3R0bGVzKHsgcGVyaW9kIH0pLFxuICAgICAgdGhyZXNob2xkOiB0aHJvdHRsZVRocmVzaG9sZCxcbiAgICAgIGV2YWx1YXRpb25QZXJpb2RzOiAxLFxuICAgIH0pO1xuICB9XG59XG5cbiJdfQ==