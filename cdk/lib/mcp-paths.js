"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppTheoryMcpPaths = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
/**
 * Canonical route paths for AppTheory MCP servers and OAuth discovery.
 *
 * These are paths, never origins or full URLs. Namespace applications derive
 * their protected resource host from each request at runtime.
 */
class AppTheoryMcpPaths {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryMcpPaths", version: "7.12.0-rc.1" };
    /** Conventional MCP endpoint path. */
    static MCP = "/mcp";
    /** Generic RFC 9728 protected-resource metadata path. */
    static OAUTH_PROTECTED_RESOURCE = "/.well-known/oauth-protected-resource";
    /** RFC 9728 protected-resource metadata path for the conventional MCP endpoint. */
    static OAUTH_PROTECTED_RESOURCE_MCP = "/.well-known/oauth-protected-resource/mcp";
    /** RFC 8414 authorization-server metadata path for an MCP resource. */
    static OAUTH_AUTHORIZATION_SERVER_MCP = "/.well-known/oauth-authorization-server/mcp";
}
exports.AppTheoryMcpPaths = AppTheoryMcpPaths;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWNwLXBhdGhzLmpzIiwic291cmNlcyI6WyJtY3AtcGF0aHMudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7OztBQUFBOzs7OztHQUtHO0FBQ0g7O0lBQ0Usc0NBQXNDO0lBQy9CLE1BQU0sQ0FBVSxHQUFHLEdBQUcsTUFBTSxDQUFDO0lBRXBDLHlEQUF5RDtJQUNsRCxNQUFNLENBQVUsd0JBQXdCLEdBQUcsdUNBQXVDLENBQUM7SUFFMUYsbUZBQW1GO0lBQzVFLE1BQU0sQ0FBVSw0QkFBNEIsR0FBRywyQ0FBMkMsQ0FBQztJQUVsRyx1RUFBdUU7SUFDaEUsTUFBTSxDQUFVLDhCQUE4QixHQUFHLDZDQUE2QyxDQUFDO0NBQ3ZHIiwic291cmNlc0NvbnRlbnQiOlsiLyoqXG4gKiBDYW5vbmljYWwgcm91dGUgcGF0aHMgZm9yIEFwcFRoZW9yeSBNQ1Agc2VydmVycyBhbmQgT0F1dGggZGlzY292ZXJ5LlxuICpcbiAqIFRoZXNlIGFyZSBwYXRocywgbmV2ZXIgb3JpZ2lucyBvciBmdWxsIFVSTHMuIE5hbWVzcGFjZSBhcHBsaWNhdGlvbnMgZGVyaXZlXG4gKiB0aGVpciBwcm90ZWN0ZWQgcmVzb3VyY2UgaG9zdCBmcm9tIGVhY2ggcmVxdWVzdCBhdCBydW50aW1lLlxuICovXG5leHBvcnQgYWJzdHJhY3QgY2xhc3MgQXBwVGhlb3J5TWNwUGF0aHMge1xuICAvKiogQ29udmVudGlvbmFsIE1DUCBlbmRwb2ludCBwYXRoLiAqL1xuICBwdWJsaWMgc3RhdGljIHJlYWRvbmx5IE1DUCA9IFwiL21jcFwiO1xuXG4gIC8qKiBHZW5lcmljIFJGQyA5NzI4IHByb3RlY3RlZC1yZXNvdXJjZSBtZXRhZGF0YSBwYXRoLiAqL1xuICBwdWJsaWMgc3RhdGljIHJlYWRvbmx5IE9BVVRIX1BST1RFQ1RFRF9SRVNPVVJDRSA9IFwiLy53ZWxsLWtub3duL29hdXRoLXByb3RlY3RlZC1yZXNvdXJjZVwiO1xuXG4gIC8qKiBSRkMgOTcyOCBwcm90ZWN0ZWQtcmVzb3VyY2UgbWV0YWRhdGEgcGF0aCBmb3IgdGhlIGNvbnZlbnRpb25hbCBNQ1AgZW5kcG9pbnQuICovXG4gIHB1YmxpYyBzdGF0aWMgcmVhZG9ubHkgT0FVVEhfUFJPVEVDVEVEX1JFU09VUkNFX01DUCA9IFwiLy53ZWxsLWtub3duL29hdXRoLXByb3RlY3RlZC1yZXNvdXJjZS9tY3BcIjtcblxuICAvKiogUkZDIDg0MTQgYXV0aG9yaXphdGlvbi1zZXJ2ZXIgbWV0YWRhdGEgcGF0aCBmb3IgYW4gTUNQIHJlc291cmNlLiAqL1xuICBwdWJsaWMgc3RhdGljIHJlYWRvbmx5IE9BVVRIX0FVVEhPUklaQVRJT05fU0VSVkVSX01DUCA9IFwiLy53ZWxsLWtub3duL29hdXRoLWF1dGhvcml6YXRpb24tc2VydmVyL21jcFwiO1xufVxuIl19