"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppTheoryCloudFrontLogFormat = void 0;
/**
 * CloudFront standard-logging output format for a CloudWatch Logs destination.
 *
 * The resource-naming contract settles this from `DescribeConfigurationTemplates`
 * (contract section 3, 2026-11-19): CloudFront `ACCESS_LOGS` to a CloudWatch Logs
 * (`CWL`) destination accepts only `plain` and `json`, and `w3c` is S3-only. The
 * evidence is `evidence/cloudfront-cwl-output-format-2026-11-19.json` in the
 * contract. The format cannot be changed later without replacing the delivery
 * destination.
 */
var AppTheoryCloudFrontLogFormat;
(function (AppTheoryCloudFrontLogFormat) {
    /**
     * JSON records.
     */
    AppTheoryCloudFrontLogFormat["JSON"] = "json";
    /**
     * W3C extended log format.
     * @deprecated not accepted for a CloudWatch Logs destination: the CloudFront
     * `ACCESS_LOGS` to `CWL` template allows only `plain` and `json` (contract
     * section 3). Use `JSON`.
     */
    AppTheoryCloudFrontLogFormat["W3C"] = "w3c";
})(AppTheoryCloudFrontLogFormat || (exports.AppTheoryCloudFrontLogFormat = AppTheoryCloudFrontLogFormat = {}));
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibG9nZ2luZy5qcyIsInNvdXJjZXMiOlsibG9nZ2luZy50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7QUFBQTs7Ozs7Ozs7O0dBU0c7QUFDSCxJQUFZLDRCQWFYO0FBYkQsV0FBWSw0QkFBNEI7SUFDdEM7O09BRUc7SUFDSCw2Q0FBYSxDQUFBO0lBRWI7Ozs7O09BS0c7SUFDSCwyQ0FBVyxDQUFBO0FBQ2IsQ0FBQyxFQWJXLDRCQUE0QixhQUE1Qiw0QkFBNEIsR0FBNUIsNEJBQTRCLFFBYXZDIiwic291cmNlc0NvbnRlbnQiOlsiLyoqXG4gKiBDbG91ZEZyb250IHN0YW5kYXJkLWxvZ2dpbmcgb3V0cHV0IGZvcm1hdCBmb3IgYSBDbG91ZFdhdGNoIExvZ3MgZGVzdGluYXRpb24uXG4gKlxuICogVGhlIHJlc291cmNlLW5hbWluZyBjb250cmFjdCBzZXR0bGVzIHRoaXMgZnJvbSBgRGVzY3JpYmVDb25maWd1cmF0aW9uVGVtcGxhdGVzYFxuICogKGNvbnRyYWN0IHNlY3Rpb24gMywgMjAyNi0xMS0xOSk6IENsb3VkRnJvbnQgYEFDQ0VTU19MT0dTYCB0byBhIENsb3VkV2F0Y2ggTG9nc1xuICogKGBDV0xgKSBkZXN0aW5hdGlvbiBhY2NlcHRzIG9ubHkgYHBsYWluYCBhbmQgYGpzb25gLCBhbmQgYHczY2AgaXMgUzMtb25seS4gVGhlXG4gKiBldmlkZW5jZSBpcyBgZXZpZGVuY2UvY2xvdWRmcm9udC1jd2wtb3V0cHV0LWZvcm1hdC0yMDI2LTExLTE5Lmpzb25gIGluIHRoZVxuICogY29udHJhY3QuIFRoZSBmb3JtYXQgY2Fubm90IGJlIGNoYW5nZWQgbGF0ZXIgd2l0aG91dCByZXBsYWNpbmcgdGhlIGRlbGl2ZXJ5XG4gKiBkZXN0aW5hdGlvbi5cbiAqL1xuZXhwb3J0IGVudW0gQXBwVGhlb3J5Q2xvdWRGcm9udExvZ0Zvcm1hdCB7XG4gIC8qKlxuICAgKiBKU09OIHJlY29yZHMuXG4gICAqL1xuICBKU09OID0gXCJqc29uXCIsXG5cbiAgLyoqXG4gICAqIFczQyBleHRlbmRlZCBsb2cgZm9ybWF0LlxuICAgKiBAZGVwcmVjYXRlZCBub3QgYWNjZXB0ZWQgZm9yIGEgQ2xvdWRXYXRjaCBMb2dzIGRlc3RpbmF0aW9uOiB0aGUgQ2xvdWRGcm9udFxuICAgKiBgQUNDRVNTX0xPR1NgIHRvIGBDV0xgIHRlbXBsYXRlIGFsbG93cyBvbmx5IGBwbGFpbmAgYW5kIGBqc29uYCAoY29udHJhY3RcbiAgICogc2VjdGlvbiAzKS4gVXNlIGBKU09OYC5cbiAgICovXG4gIFczQyA9IFwidzNjXCIsXG59XG4iXX0=