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
exports.AppTheoryKeeperVisibility = exports.AppTheoryVisibilityManifestTier = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const logs = __importStar(require("aws-cdk-lib/aws-logs"));
const ssm = __importStar(require("aws-cdk-lib/aws-ssm"));
const constructs_1 = require("constructs");
const naming_1 = require("./naming");
/**
 * The SSM parameter tier of the published visibility manifest.
 */
var AppTheoryVisibilityManifestTier;
(function (AppTheoryVisibilityManifestTier) {
    /**
     * Standard tier: a 4096-character value limit.
     */
    AppTheoryVisibilityManifestTier["STANDARD"] = "standard";
    /**
     * Advanced tier: an 8192-character value limit.
     */
    AppTheoryVisibilityManifestTier["ADVANCED"] = "advanced";
})(AppTheoryVisibilityManifestTier || (exports.AppTheoryVisibilityManifestTier = AppTheoryVisibilityManifestTier = {}));
const MANIFEST_VALUE_LIMIT = {
    [AppTheoryVisibilityManifestTier.STANDARD]: 4096,
    [AppTheoryVisibilityManifestTier.ADVANCED]: 8192,
};
/**
 * The reader role, compiled policy and manifest a consumer shares with Keeper.
 *
 * Create this construct only when the consumer passes a reader principal and
 * rules; with no visibility block no role, policy or manifest is created.
 */
class AppTheoryKeeperVisibility extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryKeeperVisibility", version: "7.7.0" };
    /**
     * The reader role Keeper assumes.
     */
    readerRole;
    /**
     * The SSM parameter holding the manifest.
     */
    manifestParameter;
    previewProvider;
    constructor(scope, id, props) {
        super(scope, id);
        const context = props.namingContext;
        const rules = props.rules;
        // Validate the selectors and fail synthesis before creating anything.
        naming_1.AppTheoryResourceNaming.visibilityPreview(context.values(), rules, []);
        const policyJson = naming_1.AppTheoryResourceNaming.compileVisibilityPolicyJson(context.values(), rules);
        const document = iam.PolicyDocument.fromJson(JSON.parse(policyJson));
        const readerAccount = readerAccountFromArn(props.readerPrincipalArn);
        this.readerRole = new iam.Role(this, "ReaderRole", {
            roleName: context.physicalName("iam_role", "keeper-reader").name,
            // r3 (contract section 6): name the reader's account as the principal and
            // restrict it with `aws:PrincipalArn`. AWS rewrites a role ARN in a trust
            // Principal to the role's unique ID, so a direct role-ARN principal breaks
            // when Keeper deletes and recreates its role. The condition key is not
            // rewritten, so the trust survives that cycle and deploys before Keeper's
            // role exists.
            assumedBy: new ReaderRolePrincipal(readerAccount, props.readerPrincipalArn),
            description: `Keeper reader role for ${context.app}/${context.stage}`,
            inlinePolicies: { Visibility: document },
        });
        // Contract section 11.4: declare the resource carrying the composed name.
        context.declareName("iam_role", "keeper-reader", this.readerRole);
        const memo = {};
        const sourcesProvider = () => (memo.sources ??= props.sources ?? discoverSources(this, context));
        this.previewProvider = () => {
            if (!memo.preview) {
                memo.preview = naming_1.AppTheoryResourceNaming.visibilityPreview(context.values(), rules, sourcesProvider());
            }
            return memo.preview;
        };
        // The manifest is the published half of the preview plus the tenant
        // attribution: it is assembled by the naming surface from the same context
        // values that name the reader policy, so the manifest a reader fetches and
        // the prefix its policy grants can never disagree.
        const manifestProvider = () => (memo.manifest ??= naming_1.AppTheoryResourceNaming.visibilityManifest(context.values(), rules, sourcesProvider()));
        aws_cdk_lib_1.Aspects.of(aws_cdk_lib_1.Stack.of(this)).add(new VisibilityPreviewAnnotation(this, () => {
            const preview = this.previewProvider();
            return [
                `AppTheory keeper visibility preview for ${context.app}/${context.stage}:`,
                JSON.stringify({
                    rule_version: preview.ruleVersion,
                    matched_now: preview.matchedNow,
                    not_matched_now: preview.notMatchedNow,
                    future: { include: preview.future.include ?? [], exclude: preview.future.exclude ?? [] },
                }),
            ].join(" ");
        }));
        const tier = props.manifestTier ?? AppTheoryVisibilityManifestTier.STANDARD;
        const limit = MANIFEST_VALUE_LIMIT[tier];
        const parameterName = manifestParameterName(context);
        this.manifestParameter = new ssm.StringParameter(this, "ManifestParameter", {
            parameterName,
            tier: tier === AppTheoryVisibilityManifestTier.ADVANCED ? ssm.ParameterTier.ADVANCED : ssm.ParameterTier.STANDARD,
            stringValue: aws_cdk_lib_1.Lazy.string({
                produce: () => {
                    const json = naming_1.AppTheoryResourceNaming.manifestJson(manifestProvider());
                    if (json.length > limit) {
                        throw new Error(`AppTheoryKeeperVisibility manifest is ${json.length} characters, over the ${tier} SSM parameter value limit of ${limit}; reduce the rule set or use the advanced tier`);
                    }
                    return json;
                },
            }),
        });
        // Contract section 11.4: the manifest parameter's name is the fixed section
        // 6 path, not a derived one, so it declares through the fixed-name path and
        // the artifact carries it. Two visibility constructs in one context would
        // otherwise contend for one parameter with no synth-time sign.
        context.declareFixedName("ssm_parameter", parameterName, this.manifestParameter);
    }
    /**
     * The synth-time preview, including the sources the rules do not match yet.
     */
    preview() {
        return this.previewProvider();
    }
}
exports.AppTheoryKeeperVisibility = AppTheoryKeeperVisibility;
/**
 * Render the visibility preview as a concrete info annotation once the
 * construct tree is complete. Annotations are not resolved like template
 * tokens, so a `Lazy.string` prints `${Token[...]}`. The aspect computes the
 * preview at synthesis and adds the rendered text instead.
 */
class VisibilityPreviewAnnotation {
    owner;
    render;
    emitted = false;
    constructor(owner, render) {
        this.owner = owner;
        this.render = render;
    }
    visit(_node) {
        if (this.emitted)
            return;
        this.emitted = true;
        aws_cdk_lib_1.Annotations.of(this.owner).addInfo(this.render());
    }
}
/**
 * The reader-role trust principal: the reader account as `Principal`, restricted
 * with an `aws:PrincipalArn` condition on Keeper's role ARN. Naming the account
 * rather than the role ARN keeps the trust valid across a delete-and-recreate of
 * Keeper's role, because AWS converts a role ARN in a trust `Principal` to the
 * role's unique ID but does not convert condition-key ARNs.
 */
class ReaderRolePrincipal {
    principalArn;
    grantPrincipal = this;
    assumeRoleAction = "sts:AssumeRole";
    principalAccount;
    delegate;
    constructor(account, principalArn) {
        this.principalArn = principalArn;
        this.principalAccount = account;
        // The literal `arn:aws:iam::{account}:root` matches the contract's
        // `Principal: {"AWS": ...}` shape rather than a partition token.
        this.delegate = new iam.ArnPrincipal(`arn:aws:iam::${account}:root`);
    }
    get policyFragment() {
        return this.delegate.policyFragment;
    }
    addToPolicy(statement) {
        return this.delegate.addToPolicy(statement);
    }
    addToPrincipalPolicy(statement) {
        return this.delegate.addToPrincipalPolicy(statement);
    }
    addToAssumeRolePolicy(document) {
        document.addStatements(new iam.PolicyStatement({
            actions: [this.assumeRoleAction],
            principals: [this.delegate],
            conditions: { ArnEquals: { "aws:PrincipalArn": this.principalArn } },
        }));
    }
}
const READER_PRINCIPAL_ARN_RE = /^arn:aws:iam::([0-9]{12}):role\/.+$/;
/**
 * Parse the reader account from Keeper's runtime role ARN. The trust policy
 * needs the account as its principal, and an unresolved token or a malformed
 * ARN cannot be validated at synthesis.
 */
function readerAccountFromArn(arn) {
    if (aws_cdk_lib_1.Token.isUnresolved(arn)) {
        throw new Error("AppTheoryKeeperVisibility requires a resolved readerPrincipalArn; the reader account is parsed from it and an unresolved token cannot be validated at synthesis");
    }
    // The reader trust restricts the account principal with `ArnEquals` on
    // `aws:PrincipalArn`; `ArnEquals` matches `*` and `?`, so a wildcard would
    // admit every role the pattern matches (FAC-1312-R1-1).
    if (arn.includes("*") || arn.includes("?")) {
        throw new Error(`AppTheoryKeeperVisibility readerPrincipalArn must not contain a wildcard (got ${JSON.stringify(arn)}); the reader trust uses ArnEquals on aws:PrincipalArn, which matches wildcards and would admit every role the pattern matches`);
    }
    const match = READER_PRINCIPAL_ARN_RE.exec(arn);
    if (!match) {
        throw new Error(`AppTheoryKeeperVisibility readerPrincipalArn must be an arn:aws:iam::<12 digits>:role/... ARN (got ${JSON.stringify(arn)})`);
    }
    return match[1];
}
/**
 * The contract's manifest parameter name.
 */
function manifestParameterName(context) {
    return `/theorycloud/visibility/${context.app}/${context.stage}/manifest`;
}
/**
 * Discover the logical sources of the log groups this stack declares under the
 * app's bound prefix, excluding other apps' and lookalike groups.
 */
function discoverSources(scope, context) {
    const prefix = context.logSourcePrefix();
    const sources = new Set();
    for (const node of aws_cdk_lib_1.Stack.of(scope).node.findAll()) {
        // Read the L1 property: the L2 getter returns a token even for a concrete
        // name, because it resolves the physical name during synthesis.
        if (!(node instanceof logs.CfnLogGroup))
            continue;
        const name = node.logGroupName;
        if (typeof name !== "string" || aws_cdk_lib_1.Token.isUnresolved(name) || !name.startsWith(prefix))
            continue;
        sources.add(name.slice(prefix.length).replace(/_/g, "/"));
    }
    return [...sources].sort();
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoia2VlcGVyLXZpc2liaWxpdHkuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJrZWVwZXItdmlzaWJpbGl0eS50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEsNkNBQWdGO0FBQ2hGLHlEQUEyQztBQUMzQywyREFBNkM7QUFDN0MseURBQTJDO0FBQzNDLDJDQUFtRDtBQUVuRCxxQ0FLa0I7QUFHbEI7O0dBRUc7QUFDSCxJQUFZLCtCQVVYO0FBVkQsV0FBWSwrQkFBK0I7SUFDekM7O09BRUc7SUFDSCx3REFBcUIsQ0FBQTtJQUVyQjs7T0FFRztJQUNILHdEQUFxQixDQUFBO0FBQ3ZCLENBQUMsRUFWVywrQkFBK0IsK0NBQS9CLCtCQUErQixRQVUxQztBQUVELE1BQU0sb0JBQW9CLEdBQStCO0lBQ3ZELENBQUMsK0JBQStCLENBQUMsUUFBUSxDQUFDLEVBQUUsSUFBSTtJQUNoRCxDQUFDLCtCQUErQixDQUFDLFFBQVEsQ0FBQyxFQUFFLElBQUk7Q0FDakQsQ0FBQztBQW1DRjs7Ozs7R0FLRztBQUNILE1BQWEseUJBQTBCLFNBQVEsc0JBQVM7O0lBQ3REOztPQUVHO0lBQ2EsVUFBVSxDQUFXO0lBRXJDOztPQUVHO0lBQ2EsaUJBQWlCLENBQXNCO0lBRXRDLGVBQWUsQ0FBbUM7SUFFbkUsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUFxQztRQUM3RSxLQUFLLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBRWpCLE1BQU0sT0FBTyxHQUFHLEtBQUssQ0FBQyxhQUFhLENBQUM7UUFDcEMsTUFBTSxLQUFLLEdBQUcsS0FBSyxDQUFDLEtBQUssQ0FBQztRQUUxQixzRUFBc0U7UUFDdEUsZ0NBQXVCLENBQUMsaUJBQWlCLENBQUMsT0FBTyxDQUFDLE1BQU0sRUFBRSxFQUFFLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUV2RSxNQUFNLFVBQVUsR0FBRyxnQ0FBdUIsQ0FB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LCBMYXp5LCBTdGFjaywgVG9rZW4gfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0ICogYXMgbG9ncyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxvZ3NcIjtcbmltcG9ydCAqIGFzIHNzbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXNzbVwiO1xuaW1wb3J0IHsgQ29uc3RydWN0LCBJQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHtcbiAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcsXG4gIHR5cGUgQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0LFxuICB0eXBlIEFwcFRoZW9yeVZpc2liaWxpdHlQcmV2aWV3LFxuICB0eXBlIEFwcFRoZW9yeVZpc2liaWxpdHlSdWxlcyxcbn0gZnJvbSBcIi4vbmFtaW5nXCI7XG5pbXBvcnQgdHlwZSB7IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgfSBmcm9tIFwiLi9uYW1pbmctY29udGV4dFwiO1xuXG4vKipcbiAqIFRoZSBTU00gcGFyYW1ldGVyIHRpZXIgb2YgdGhlIHB1Ymxpc2hlZCB2aXNpYmlsaXR5IG1hbmlmZXN0LlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyIHtcbiAgLyoqXG4gICAqIFN0YW5kYXJkIHRpZXI6IGEgNDA5Ni1jaGFyYWN0ZXIgdmFsdWUgbGltaXQuXG4gICAqL1xuICBTVEFOREFSRCA9IFwic3RhbmRhcmRcIixcblxuICAvKipcbiAgICogQWR2YW5jZWQgdGllcjogYW4gODE5Mi1jaGFyYWN0ZXIgdmFsdWUgbGltaXQuXG4gICAqL1xuICBBRFZBTkNFRCA9IFwiYWR2YW5jZWRcIixcbn1cblxuY29uc3QgTUFOSUZFU1RfVkFMVUVfTElNSVQ6IHsgW3RpZXI6IHN0cmluZ106IG51bWJlciB9ID0ge1xuICBbQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0VGllci5TVEFOREFSRF06IDQwOTYsXG4gIFtBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyLkFEVkFOQ0VEXTogODE5Mixcbn07XG5cbi8qKlxuICogUHJvcGVydGllcyBmb3IgYW4gYEFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHlgLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHlQcm9wcyB7XG4gIC8qKlxuICAgKiBUaGUgbmFtaW5nIGNvbnRleHQuIEl0cyBhcHAsIHN0YWdlIGFuZCBsb2ctc291cmNlIHByZWZpeCBiaW5kIGV2ZXJ5IHJ1bGUuXG4gICAqL1xuICByZWFkb25seSBuYW1pbmdDb250ZXh0OiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0O1xuXG4gIC8qKlxuICAgKiBUaGUgcHJpbmNpcGFsIGFsbG93ZWQgdG8gYXNzdW1lIHRoZSByZWFkZXIgcm9sZTogS2VlcGVyJ3MgcnVudGltZSByb2xlIEFSTi5cbiAgICovXG4gIHJlYWRvbmx5IHJlYWRlclByaW5jaXBhbEFybjogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgY29uc3VtZXIncyBpbmNsdWRlIGFuZCBleGNsdWRlIHNlbGVjdG9ycy5cbiAgICovXG4gIHJlYWRvbmx5IHJ1bGVzOiBBcHBUaGVvcnlWaXNpYmlsaXR5UnVsZXM7XG5cbiAgLyoqXG4gICAqIEV4cGxpY2l0IGxvZ2ljYWwgc291cmNlcy4gV2hlbiBvbWl0dGVkIHRoZSBzdGFjaydzIGRlY2xhcmVkIGxvZyBncm91cHMgYXJlXG4gICAqIGRpc2NvdmVyZWQgYXQgc3ludGhlc2lzLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IHNvdXJjZXM/OiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogVGhlIFNTTSBwYXJhbWV0ZXIgdGllciBvZiB0aGUgbWFuaWZlc3QuXG4gICAqIEBkZWZhdWx0IEFwcFRoZW9yeVZpc2liaWxpdHlNYW5pZmVzdFRpZXIuU1RBTkRBUkRcbiAgICovXG4gIHJlYWRvbmx5IG1hbmlmZXN0VGllcj86IEFwcFRoZW9yeVZpc2liaWxpdHlNYW5pZmVzdFRpZXI7XG59XG5cbi8qKlxuICogVGhlIHJlYWRlciByb2xlLCBjb21waWxlZCBwb2xpY3kgYW5kIG1hbmlmZXN0IGEgY29uc3VtZXIgc2hhcmVzIHdpdGggS2VlcGVyLlxuICpcbiAqIENyZWF0ZSB0aGlzIGNvbnN0cnVjdCBvbmx5IHdoZW4gdGhlIGNvbnN1bWVyIHBhc3NlcyBhIHJlYWRlciBwcmluY2lwYWwgYW5kXG4gKiBydWxlczsgd2l0aCBubyB2aXNpYmlsaXR5IGJsb2NrIG5vIHJvbGUsIHBvbGljeSBvciBtYW5pZmVzdCBpcyBjcmVhdGVkLlxuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSBleHRlbmRzIENvbnN0cnVjdCB7XG4gIC8qKlxuICAgKiBUaGUgcmVhZGVyIHJvbGUgS2VlcGVyIGFzc3VtZXMuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgcmVhZGVyUm9sZTogaWFtLlJvbGU7XG5cbiAgLyoqXG4gICAqIFRoZSBTU00gcGFyYW1ldGVyIGhvbGRpbmcgdGhlIG1hbmlmZXN0LlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IG1hbmlmZXN0UGFyYW1ldGVyOiBzc20uU3RyaW5nUGFyYW1ldGVyO1xuXG4gIHByaXZhdGUgcmVhZG9ubHkgcHJldmlld1Byb3ZpZGVyOiAoKSA9PiBBcHBUaGVvcnlWaXNpYmlsaXR5UHJldmlldztcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eVByb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIGNvbnN0IGNvbnRleHQgPSBwcm9wcy5uYW1pbmdDb250ZXh0O1xuICAgIGNvbnN0IHJ1bGVzID0gcHJvcHMucnVsZXM7XG5cbiAgICAvLyBWYWxpZGF0ZSB0aGUgc2VsZWN0b3JzIGFuZCBmYWlsIHN5bnRoZXNpcyBiZWZvcmUgY3JlYXRpbmcgYW55dGhpbmcuXG4gICAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcudmlzaWJpbGl0eVByZXZpZXcoY29udGV4dC52YWx1ZXMoKSwgcnVsZXMsIFtdKTtcblxuICAgIGNvbnN0IHBvbGljeUpzb24gPSBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy5jb21waWxlVmlzaWJpbGl0eVBvbGljeUpzb24oY29udGV4dC52YWx1ZXMoKSwgcnVsZXMpO1xuICAgIGNvbnN0IGRvY3VtZW50ID0gaWFtLlBvbGljeURvY3VtZW50LmZyb21Kc29uKEpTT04ucGFyc2UocG9saWN5SnNvbikgYXMgeyBba2V5OiBzdHJpbmddOiB1bmtub3duIH0pO1xuICAgIGNvbnN0IHJlYWRlckFjY291bnQgPSByZWFkZXJBY2NvdW50RnJvbUFybihwcm9wcy5yZWFkZXJQcmluY2lwYWxBcm4pO1xuXG4gICAgdGhpcy5yZWFkZXJSb2xlID0gbmV3IGlhbS5Sb2xlKHRoaXMsIFwiUmVhZGVyUm9sZVwiLCB7XG4gICAgICByb2xlTmFtZTogY29udGV4dC5waHlzaWNhbE5hbWUoXCJpYW1fcm9sZVwiLCBcImtlZXBlci1yZWFkZXJcIikubmFtZSxcbiAgICAgIC8vIHIzIChjb250cmFjdCBzZWN0aW9uIDYpOiBuYW1lIHRoZSByZWFkZXIncyBhY2NvdW50IGFzIHRoZSBwcmluY2lwYWwgYW5kXG4gICAgICAvLyByZXN0cmljdCBpdCB3aXRoIGBhd3M6UHJpbmNpcGFsQXJuYC4gQVdTIHJld3JpdGVzIGEgcm9sZSBBUk4gaW4gYSB0cnVzdFxuICAgICAgLy8gUHJpbmNpcGFsIHRvIHRoZSByb2xlJ3MgdW5pcXVlIElELCBzbyBhIGRpcmVjdCByb2xlLUFSTiBwcmluY2lwYWwgYnJlYWtzXG4gICAgICAvLyB3aGVuIEtlZXBlciBkZWxldGVzIGFuZCByZWNyZWF0ZXMgaXRzIHJvbGUuIFRoZSBjb25kaXRpb24ga2V5IGlzIG5vdFxuICAgICAgLy8gcmV3cml0dGVuLCBzbyB0aGUgdHJ1c3Qgc3Vydml2ZXMgdGhhdCBjeWNsZSBhbmQgZGVwbG95cyBiZWZvcmUgS2VlcGVyJ3NcbiAgICAgIC8vIHJvbGUgZXhpc3RzLlxuICAgICAgYXNzdW1lZEJ5OiBuZXcgUmVhZGVyUm9sZVByaW5jaXBhbChyZWFkZXJBY2NvdW50LCBwcm9wcy5yZWFkZXJQcmluY2lwYWxBcm4pLFxuICAgICAgZGVzY3JpcHRpb246IGBLZWVwZXIgcmVhZGVyIHJvbGUgZm9yICR7Y29udGV4dC5hcHB9LyR7Y29udGV4dC5zdGFnZX1gLFxuICAgICAgaW5saW5lUG9saWNpZXM6IHsgVmlzaWJpbGl0eTogZG9jdW1lbnQgfSxcbiAgICB9KTtcbiAgICAvLyBDb250cmFjdCBzZWN0aW9uIDExLjQ6IGRlY2xhcmUgdGhlIHJlc291cmNlIGNhcnJ5aW5nIHRoZSBjb21wb3NlZCBuYW1lLlxuICAgIGNvbnRleHQuZGVjbGFyZU5hbWUoXCJpYW1fcm9sZVwiLCBcImtlZXBlci1yZWFkZXJcIiwgdGhpcy5yZWFkZXJSb2xlKTtcblxuICAgIGNvbnN0IG1lbW86IHsgc291cmNlcz86IHN0cmluZ1tdOyBwcmV2aWV3PzogQXBwVGhlb3J5VmlzaWJpbGl0eVByZXZpZXc7IG1hbmlmZXN0PzogQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0IH0gPSB7fTtcbiAgICBjb25zdCBzb3VyY2VzUHJvdmlkZXIgPSAoKTogc3RyaW5nW10gPT4gKG1lbW8uc291cmNlcyA/Pz0gcHJvcHMuc291cmNlcyA/PyBkaXNjb3ZlclNvdXJjZXModGhpcywgY29udGV4dCkpO1xuICAgIHRoaXMucHJldmlld1Byb3ZpZGVyID0gKCkgPT4ge1xuICAgICAgaWYgKCFtZW1vLnByZXZpZXcpIHtcbiAgICAgICAgbWVtby5wcmV2aWV3ID0gQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcudmlzaWJpbGl0eVByZXZpZXcoY29udGV4dC52YWx1ZXMoKSwgcnVsZXMsIHNvdXJjZXNQcm92aWRlcigpKTtcbiAgICAgIH1cbiAgICAgIHJldHVybiBtZW1vLnByZXZpZXc7XG4gICAgfTtcbiAgICAvLyBUaGUgbWFuaWZlc3QgaXMgdGhlIHB1Ymxpc2hlZCBoYWxmIG9mIHRoZSBwcmV2aWV3IHBsdXMgdGhlIHRlbmFudFxuICAgIC8vIGF0dHJpYnV0aW9uOiBpdCBpcyBhc3NlbWJsZWQgYnkgdGhlIG5hbWluZyBzdXJmYWNlIGZyb20gdGhlIHNhbWUgY29udGV4dFxuICAgIC8vIHZhbHVlcyB0aGF0IG5hbWUgdGhlIHJlYWRlciBwb2xpY3ksIHNvIHRoZSBtYW5pZmVzdCBhIHJlYWRlciBmZXRjaGVzIGFuZFxuICAgIC8vIHRoZSBwcmVmaXggaXRzIHBvbGljeSBncmFudHMgY2FuIG5ldmVyIGRpc2FncmVlLlxuICAgIGNvbnN0IG1hbmlmZXN0UHJvdmlkZXIgPSAoKTogQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0ID0+XG4gICAgICAobWVtby5tYW5pZmVzdCA/Pz0gQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcudmlzaWJpbGl0eU1hbmlmZXN0KGNvbnRleHQudmFsdWVzKCksIHJ1bGVzLCBzb3VyY2VzUHJvdmlkZXIoKSkpO1xuXG4gICAgQXNwZWN0cy5vZihTdGFjay5vZih0aGlzKSkuYWRkKFxuICAgICAgbmV3IFZpc2liaWxpdHlQcmV2aWV3QW5ub3RhdGlvbih0aGlzLCAoKSA9PiB7XG4gICAgICAgIGNvbnN0IHByZXZpZXcgPSB0aGlzLnByZXZpZXdQcm92aWRlcigpO1xuICAgICAgICByZXR1cm4gW1xuICAgICAgICAgIGBBcHBUaGVvcnkga2VlcGVyIHZpc2liaWxpdHkgcHJldmlldyBmb3IgJHtjb250ZXh0LmFwcH0vJHtjb250ZXh0LnN0YWdlfTpgLFxuICAgICAgICAgIEpTT04uc3RyaW5naWZ5KHtcbiAgICAgICAgICAgIHJ1bGVfdmVyc2lvbjogcHJldmlldy5ydWxlVmVyc2lvbixcbiAgICAgICAgICAgIG1hdGNoZWRfbm93OiBwcmV2aWV3Lm1hdGNoZWROb3csXG4gICAgICAgICAgICBub3RfbWF0Y2hlZF9ub3c6IHByZXZpZXcubm90TWF0Y2hlZE5vdyxcbiAgICAgICAgICAgIGZ1dHVyZTogeyBpbmNsdWRlOiBwcmV2aWV3LmZ1dHVyZS5pbmNsdWRlID8/IFtdLCBleGNsdWRlOiBwcmV2aWV3LmZ1dHVyZS5leGNsdWRlID8/IFtdIH0sXG4gICAgICAgICAgfSksXG4gICAgICAgIF0uam9pbihcIiBcIik7XG4gICAgICB9KSxcbiAgICApO1xuXG4gICAgY29uc3QgdGllciA9IHByb3BzLm1hbmlmZXN0VGllciA/PyBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyLlNUQU5EQVJEO1xuICAgIGNvbnN0IGxpbWl0ID0gTUFOSUZFU1RfVkFMVUVfTElNSVRbdGllcl07XG4gICAgY29uc3QgcGFyYW1ldGVyTmFtZSA9IG1hbmlmZXN0UGFyYW1ldGVyTmFtZShjb250ZXh0KTtcbiAgICB0aGlzLm1hbmlmZXN0UGFyYW1ldGVyID0gbmV3IHNzbS5TdHJpbmdQYXJhbWV0ZXIodGhpcywgXCJNYW5pZmVzdFBhcmFtZXRlclwiLCB7XG4gICAgICBwYXJhbWV0ZXJOYW1lLFxuICAgICAgdGllcjogdGllciA9PT0gQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0VGllci5BRFZBTkNFRCA/IHNzbS5QYXJhbWV0ZXJUaWVyLkFEVkFOQ0VEIDogc3NtLlBhcmFtZXRlclRpZXIuU1RBTkRBUkQsXG4gICAgICBzdHJpbmdWYWx1ZTogTGF6eS5zdHJpbmcoe1xuICAgICAgICBwcm9kdWNlOiAoKSA9PiB7XG4gICAgICAgICAgY29uc3QganNvbiA9IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLm1hbmlmZXN0SnNvbihtYW5pZmVzdFByb3ZpZGVyKCkpO1xuICAgICAgICAgIGlmIChqc29uLmxlbmd0aCA+IGxpbWl0KSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgICAgIGBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5IG1hbmlmZXN0IGlzICR7anNvbi5sZW5ndGh9IGNoYXJhY3RlcnMsIG92ZXIgdGhlICR7dGllcn0gU1NNIHBhcmFtZXRlciB2YWx1ZSBsaW1pdCBvZiAke2xpbWl0fTsgcmVkdWNlIHRoZSBydWxlIHNldCBvciB1c2UgdGhlIGFkdmFuY2VkIHRpZXJgLFxuICAgICAgICAgICAgKTtcbiAgICAgICAgICB9XG4gICAgICAgICAgcmV0dXJuIGpzb247XG4gICAgICAgIH0sXG4gICAgICB9KSxcbiAgICB9KTtcbiAgICAvLyBDb250cmFjdCBzZWN0aW9uIDExLjQ6IHRoZSBtYW5pZmVzdCBwYXJhbWV0ZXIncyBuYW1lIGlzIHRoZSBmaXhlZCBzZWN0aW9uXG4gICAgLy8gNiBwYXRoLCBub3QgYSBkZXJpdmVkIG9uZSwgc28gaXQgZGVjbGFyZXMgdGhyb3VnaCB0aGUgZml4ZWQtbmFtZSBwYXRoIGFuZFxuICAgIC8vIHRoZSBhcnRpZmFjdCBjYXJyaWVzIGl0LiBUd28gdmlzaWJpbGl0eSBjb25zdHJ1Y3RzIGluIG9uZSBjb250ZXh0IHdvdWxkXG4gICAgLy8gb3RoZXJ3aXNlIGNvbnRlbmQgZm9yIG9uZSBwYXJhbWV0ZXIgd2l0aCBubyBzeW50aC10aW1lIHNpZ24uXG4gICAgY29udGV4dC5kZWNsYXJlRml4ZWROYW1lKFwic3NtX3BhcmFtZXRlclwiLCBwYXJhbWV0ZXJOYW1lLCB0aGlzLm1hbmlmZXN0UGFyYW1ldGVyKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBUaGUgc3ludGgtdGltZSBwcmV2aWV3LCBpbmNsdWRpbmcgdGhlIHNvdXJjZXMgdGhlIHJ1bGVzIGRvIG5vdCBtYXRjaCB5ZXQuXG4gICAqL1xuICBwdWJsaWMgcHJldmlldygpOiBBcHBUaGVvcnlWaXNpYmlsaXR5UHJldmlldyB7XG4gICAgcmV0dXJuIHRoaXMucHJldmlld1Byb3ZpZGVyKCk7XG4gIH1cbn1cblxuLyoqXG4gKiBSZW5kZXIgdGhlIHZpc2liaWxpdHkgcHJldmlldyBhcyBhIGNvbmNyZXRlIGluZm8gYW5ub3RhdGlvbiBvbmNlIHRoZVxuICogY29uc3RydWN0IHRyZWUgaXMgY29tcGxldGUuIEFubm90YXRpb25zIGFyZSBub3QgcmVzb2x2ZWQgbGlrZSB0ZW1wbGF0ZVxuICogdG9rZW5zLCBzbyBhIGBMYXp5LnN0cmluZ2AgcHJpbnRzIGAke1Rva2VuWy4uLl19YC4gVGhlIGFzcGVjdCBjb21wdXRlcyB0aGVcbiAqIHByZXZpZXcgYXQgc3ludGhlc2lzIGFuZCBhZGRzIHRoZSByZW5kZXJlZCB0ZXh0IGluc3RlYWQuXG4gKi9cbmNsYXNzIFZpc2liaWxpdHlQcmV2aWV3QW5ub3RhdGlvbiBpbXBsZW1lbnRzIElBc3BlY3Qge1xuICBwcml2YXRlIGVtaXR0ZWQgPSBmYWxzZTtcblxuICBjb25zdHJ1Y3Rvcihwcml2YXRlIHJlYWRvbmx5IG93bmVyOiBDb25zdHJ1Y3QsIHByaXZhdGUgcmVhZG9ubHkgcmVuZGVyOiAoKSA9PiBzdHJpbmcpIHt9XG5cbiAgcHVibGljIHZpc2l0KF9ub2RlOiBJQ29uc3RydWN0KTogdm9pZCB7XG4gICAgaWYgKHRoaXMuZW1pdHRlZCkgcmV0dXJuO1xuICAgIHRoaXMuZW1pdHRlZCA9IHRydWU7XG4gICAgQW5ub3RhdGlvbnMub2YodGhpcy5vd25lcikuYWRkSW5mbyh0aGlzLnJlbmRlcigpKTtcbiAgfVxufVxuXG4vKipcbiAqIFRoZSByZWFkZXItcm9sZSB0cnVzdCBwcmluY2lwYWw6IHRoZSByZWFkZXIgYWNjb3VudCBhcyBgUHJpbmNpcGFsYCwgcmVzdHJpY3RlZFxuICogd2l0aCBhbiBgYXdzOlByaW5jaXBhbEFybmAgY29uZGl0aW9uIG9uIEtlZXBlcidzIHJvbGUgQVJOLiBOYW1pbmcgdGhlIGFjY291bnRcbiAqIHJhdGhlciB0aGFuIHRoZSByb2xlIEFSTiBrZWVwcyB0aGUgdHJ1c3QgdmFsaWQgYWNyb3NzIGEgZGVsZXRlLWFuZC1yZWNyZWF0ZSBvZlxuICogS2VlcGVyJ3Mgcm9sZSwgYmVjYXVzZSBBV1MgY29udmVydHMgYSByb2xlIEFSTiBpbiBhIHRydXN0IGBQcmluY2lwYWxgIHRvIHRoZVxuICogcm9sZSdzIHVuaXF1ZSBJRCBidXQgZG9lcyBub3QgY29udmVydCBjb25kaXRpb24ta2V5IEFSTnMuXG4gKi9cbmNsYXNzIFJlYWRlclJvbGVQcmluY2lwYWwgaW1wbGVtZW50cyBpYW0uSUFzc3VtZVJvbGVQcmluY2lwYWwge1xuICBwdWJsaWMgcmVhZG9ubHkgZ3JhbnRQcmluY2lwYWw6IGlhbS5JUHJpbmNpcGFsID0gdGhpcztcbiAgcHVibGljIHJlYWRvbmx5IGFzc3VtZVJvbGVBY3Rpb24gPSBcInN0czpBc3N1bWVSb2xlXCI7XG4gIHB1YmxpYyByZWFkb25seSBwcmluY2lwYWxBY2NvdW50OiBzdHJpbmc7XG4gIHByaXZhdGUgcmVhZG9ubHkgZGVsZWdhdGU6IGlhbS5Bcm5QcmluY2lwYWw7XG5cbiAgY29uc3RydWN0b3IoYWNjb3VudDogc3RyaW5nLCBwcml2YXRlIHJlYWRvbmx5IHByaW5jaXBhbEFybjogc3RyaW5nKSB7XG4gICAgdGhpcy5wcmluY2lwYWxBY2NvdW50ID0gYWNjb3VudDtcbiAgICAvLyBUaGUgbGl0ZXJhbCBgYXJuOmF3czppYW06OnthY2NvdW50fTpyb290YCBtYXRjaGVzIHRoZSBjb250cmFjdCdzXG4gICAgLy8gYFByaW5jaXBhbDoge1wiQVdTXCI6IC4uLn1gIHNoYXBlIHJhdGhlciB0aGFuIGEgcGFydGl0aW9uIHRva2VuLlxuICAgIHRoaXMuZGVsZWdhdGUgPSBuZXcgaWFtLkFyblByaW5jaXBhbChgYXJuOmF3czppYW06OiR7YWNjb3VudH06cm9vdGApO1xuICB9XG5cbiAgcHVibGljIGdldCBwb2xpY3lGcmFnbWVudCgpOiBpYW0uUHJpbmNpcGFsUG9saWN5RnJhZ21lbnQge1xuICAgIHJldHVybiB0aGlzLmRlbGVnYXRlLnBvbGljeUZyYWdtZW50O1xuICB9XG5cbiAgcHVibGljIGFkZFRvUG9saWN5KHN0YXRlbWVudDogaWFtLlBvbGljeVN0YXRlbWVudCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiB0aGlzLmRlbGVnYXRlLmFkZFRvUG9saWN5KHN0YXRlbWVudCk7XG4gIH1cblxuICBwdWJsaWMgYWRkVG9QcmluY2lwYWxQb2xpY3koc3RhdGVtZW50OiBpYW0uUG9saWN5U3RhdGVtZW50KTogaWFtLkFkZFRvUHJpbmNpcGFsUG9saWN5UmVzdWx0IHtcbiAgICByZXR1cm4gdGhpcy5kZWxlZ2F0ZS5hZGRUb1ByaW5jaXBhbFBvbGljeShzdGF0ZW1lbnQpO1xuICB9XG5cbiAgcHVibGljIGFkZFRvQXNzdW1lUm9sZVBvbGljeShkb2N1bWVudDogaWFtLlBvbGljeURvY3VtZW50KTogdm9pZCB7XG4gICAgZG9jdW1lbnQuYWRkU3RhdGVtZW50cyhcbiAgICAgIG5ldyBpYW0uUG9saWN5U3RhdGVtZW50KHtcbiAgICAgICAgYWN0aW9uczogW3RoaXMuYXNzdW1lUm9sZUFjdGlvbl0sXG4gICAgICAgIHByaW5jaXBhbHM6IFt0aGlzLmRlbGVnYXRlXSxcbiAgICAgICAgY29uZGl0aW9uczogeyBBcm5FcXVhbHM6IHsgXCJhd3M6UHJpbmNpcGFsQXJuXCI6IHRoaXMucHJpbmNpcGFsQXJuIH0gfSxcbiAgICAgIH0pLFxuICAgICk7XG4gIH1cbn1cblxuY29uc3QgUkVBREVSX1BSSU5DSVBBTF9BUk5fUkUgPSAvXmFybjphd3M6aWFtOjooWzAtOV17MTJ9KTpyb2xlXFwvLiskLztcblxuLyoqXG4gKiBQYXJzZSB0aGUgcmVhZGVyIGFjY291bnQgZnJvbSBLZWVwZXIncyBydW50aW1lIHJvbGUgQVJOLiBUaGUgdHJ1c3QgcG9saWN5XG4gKiBuZWVkcyB0aGUgYWNjb3VudCBhcyBpdHMgcHJpbmNpcGFsLCBhbmQgYW4gdW5yZXNvbHZlZCB0b2tlbiBvciBhIG1hbGZvcm1lZFxuICogQVJOIGNhbm5vdCBiZSB2YWxpZGF0ZWQgYXQgc3ludGhlc2lzLlxuICovXG5mdW5jdGlvbiByZWFkZXJBY2NvdW50RnJvbUFybihhcm46IHN0cmluZyk6IHN0cmluZyB7XG4gIGlmIChUb2tlbi5pc1VucmVzb2x2ZWQoYXJuKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIFwiQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSByZXF1aXJlcyBhIHJlc29sdmVkIHJlYWRlclByaW5jaXBhbEFybjsgdGhlIHJlYWRlciBhY2NvdW50IGlzIHBhcnNlZCBmcm9tIGl0IGFuZCBhbiB1bnJlc29sdmVkIHRva2VuIGNhbm5vdCBiZSB2YWxpZGF0ZWQgYXQgc3ludGhlc2lzXCIsXG4gICAgKTtcbiAgfVxuICAvLyBUaGUgcmVhZGVyIHRydXN0IHJlc3RyaWN0cyB0aGUgYWNjb3VudCBwcmluY2lwYWwgd2l0aCBgQXJuRXF1YWxzYCBvblxuICAvLyBgYXdzOlByaW5jaXBhbEFybmA7IGBBcm5FcXVhbHNgIG1hdGNoZXMgYCpgIGFuZCBgP2AsIHNvIGEgd2lsZGNhcmQgd291bGRcbiAgLy8gYWRtaXQgZXZlcnkgcm9sZSB0aGUgcGF0dGVybiBtYXRjaGVzIChGQUMtMTMxMi1SMS0xKS5cbiAgaWYgKGFybi5pbmNsdWRlcyhcIipcIikgfHwgYXJuLmluY2x1ZGVzKFwiP1wiKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5IHJlYWRlclByaW5jaXBhbEFybiBtdXN0IG5vdCBjb250YWluIGEgd2lsZGNhcmQgKGdvdCAke0pTT04uc3RyaW5naWZ5KGFybil9KTsgdGhlIHJlYWRlciB0cnVzdCB1c2VzIEFybkVxdWFscyBvbiBhd3M6UHJpbmNpcGFsQXJuLCB3aGljaCBtYXRjaGVzIHdpbGRjYXJkcyBhbmQgd291bGQgYWRtaXQgZXZlcnkgcm9sZSB0aGUgcGF0dGVybiBtYXRjaGVzYCxcbiAgICApO1xuICB9XG4gIGNvbnN0IG1hdGNoID0gUkVBREVSX1BSSU5DSVBBTF9BUk5fUkUuZXhlYyhhcm4pO1xuICBpZiAoIW1hdGNoKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHkgcmVhZGVyUHJpbmNpcGFsQXJuIG11c3QgYmUgYW4gYXJuOmF3czppYW06OjwxMiBkaWdpdHM+OnJvbGUvLi4uIEFSTiAoZ290ICR7SlNPTi5zdHJpbmdpZnkoYXJuKX0pYCxcbiAgICApO1xuICB9XG4gIHJldHVybiBtYXRjaFsxXTtcbn1cblxuLyoqXG4gKiBUaGUgY29udHJhY3QncyBtYW5pZmVzdCBwYXJhbWV0ZXIgbmFtZS5cbiAqL1xuZnVuY3Rpb24gbWFuaWZlc3RQYXJhbWV0ZXJOYW1lKGNvbnRleHQ6IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQpOiBzdHJpbmcge1xuICByZXR1cm4gYC90aGVvcnljbG91ZC92aXNpYmlsaXR5LyR7Y29udGV4dC5hcHB9LyR7Y29udGV4dC5zdGFnZX0vbWFuaWZlc3RgO1xufVxuXG4vKipcbiAqIERpc2NvdmVyIHRoZSBsb2dpY2FsIHNvdXJjZXMgb2YgdGhlIGxvZyBncm91cHMgdGhpcyBzdGFjayBkZWNsYXJlcyB1bmRlciB0aGVcbiAqIGFwcCdzIGJvdW5kIHByZWZpeCwgZXhjbHVkaW5nIG90aGVyIGFwcHMnIGFuZCBsb29rYWxpa2UgZ3JvdXBzLlxuICovXG5mdW5jdGlvbiBkaXNjb3ZlclNvdXJjZXMoc2NvcGU6IENvbnN0cnVjdCwgY29udGV4dDogQXBwVGhlb3J5TmFtaW5nQ29udGV4dCk6IHN0cmluZ1tdIHtcbiAgY29uc3QgcHJlZml4ID0gY29udGV4dC5sb2dTb3VyY2VQcmVmaXgoKTtcbiAgY29uc3Qgc291cmNlcyA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuICBmb3IgKGNvbnN0IG5vZGUgb2YgU3RhY2sub2Yoc2NvcGUpLm5vZGUuZmluZEFsbCgpKSB7XG4gICAgLy8gUmVhZCB0aGUgTDEgcHJvcGVydHk6IHRoZSBMMiBnZXR0ZXIgcmV0dXJucyBhIHRva2VuIGV2ZW4gZm9yIGEgY29uY3JldGVcbiAgICAvLyBuYW1lLCBiZWNhdXNlIGl0IHJlc29sdmVzIHRoZSBwaHlzaWNhbCBuYW1lIGR1cmluZyBzeW50aGVzaXMuXG4gICAgaWYgKCEobm9kZSBpbnN0YW5jZW9mIGxvZ3MuQ2ZuTG9nR3JvdXApKSBjb250aW51ZTtcbiAgICBjb25zdCBuYW1lID0gbm9kZS5sb2dHcm91cE5hbWU7XG4gICAgaWYgKHR5cGVvZiBuYW1lICE9PSBcInN0cmluZ1wiIHx8IFRva2VuLmlzVW5yZXNvbHZlZChuYW1lKSB8fCAhbmFtZS5zdGFydHNXaXRoKHByZWZpeCkpIGNvbnRpbnVlO1xuICAgIHNvdXJjZXMuYWRkKG5hbWUuc2xpY2UocHJlZml4Lmxlbmd0aCkucmVwbGFjZSgvXy9nLCBcIi9cIikpO1xuICB9XG4gIHJldHVybiBbLi4uc291cmNlc10uc29ydCgpO1xufVxuIl19