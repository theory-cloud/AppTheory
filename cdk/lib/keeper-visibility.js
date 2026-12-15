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
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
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
const KEEPER_READER_TRUST_CONTRACT = "apptheory_keeper_reader_trust.v1";
// Inside `lib` on purpose: `cdk/package.json` publishes `lib`, so the encoded
// configuration ships with the construct. A file beside `package.json` is not in
// the published package, and synthesis through the generated Go/Python bindings
// reads the packument's copy, where it would be missing.
const KEEPER_READER_TRUST_PATH = (0, node_path_1.join)(__dirname, "keeper-reader-trust.json");
let cachedKeeperReaderTrust;
function keeperReaderTrust(stage) {
    cachedKeeperReaderTrust ??= JSON.parse((0, node_fs_1.readFileSync)(KEEPER_READER_TRUST_PATH, "utf8"));
    const config = cachedKeeperReaderTrust;
    if (config.schemaVersion !== 1 || config.contract !== KEEPER_READER_TRUST_CONTRACT) {
        throw new Error(`AppTheoryKeeperVisibility requires the encoded ${KEEPER_READER_TRUST_CONTRACT} configuration; ${KEEPER_READER_TRUST_PATH} declares contract ${JSON.stringify(config.contract)} at schemaVersion ${config.schemaVersion}`);
    }
    const entry = config.stages[stage];
    if (entry === undefined) {
        throw new Error(`AppTheoryKeeperVisibility has no encoded reader external id for stage ${JSON.stringify(stage)}; add it to cdk/lib/keeper-reader-trust.json and coordinate the value with the Keeper deployment that assumes this role. A trust without an external id admits any role in the reader account that satisfies aws:PrincipalArn`);
    }
    const pattern = new RegExp(config.externalIdPattern);
    if (!pattern.test(entry.externalId)) {
        throw new Error(`AppTheoryKeeperVisibility encoded external id for stage ${JSON.stringify(stage)} does not match the configured pattern; sts:ExternalId values are 2-122 characters of [A-Za-z0-9_+=,.@:-]`);
    }
    return entry.externalId;
}
/**
 * The reader role, compiled policy and manifest a consumer shares with Keeper.
 *
 * Create this construct only when the consumer passes a reader principal and
 * rules; with no visibility block no role, policy or manifest is created.
 */
class AppTheoryKeeperVisibility extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryKeeperVisibility", version: "7.10.0-rc.1" };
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
        const readerExternalId = requireExternalId(props.readerExternalId ?? keeperReaderTrust(context.stage), context.stage);
        this.readerRole = new iam.Role(this, "ReaderRole", {
            roleName: context.physicalName("iam_role", "keeper-reader").name,
            // r3 (contract section 6): name the reader's account as the principal and
            // restrict it with `aws:PrincipalArn`. AWS rewrites a role ARN in a trust
            // Principal to the role's unique ID, so a direct role-ARN principal breaks
            // when Keeper deletes and recreates its role. The condition key is not
            // rewritten, so the trust survives that cycle and deploys before Keeper's
            // role exists.
            assumedBy: new ReaderRolePrincipal(readerAccount, props.readerPrincipalArn, readerExternalId),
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
    externalId;
    grantPrincipal = this;
    assumeRoleAction = "sts:AssumeRole";
    principalAccount;
    delegate;
    constructor(account, principalArn, externalId) {
        this.principalArn = principalArn;
        this.externalId = externalId;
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
            // The external id is what makes this trust a grant to Keeper rather than
            // to the reader account: `ArnEquals` on `aws:PrincipalArn` alone admits
            // any role in that account satisfying the condition, which is the
            // confused-deputy shape the external id exists to remove.
            conditions: {
                ArnEquals: { "aws:PrincipalArn": this.principalArn },
                StringEquals: { "sts:ExternalId": this.externalId },
            },
        }));
    }
}
const READER_PRINCIPAL_ARN_RE = /^arn:aws:iam::([0-9]{12}):role\/.+$/;
const READER_EXTERNAL_ID_RE = /^[A-Za-z0-9_+=,.@:-]{2,122}$/;
/**
 * Validate a caller-supplied external id. STS accepts 2-122 characters of
 * `[A-Za-z0-9_+=,.@:-]`, so a value outside that set is silently unusable at run
 * time and has to be refused at synthesis instead.
 */
function requireExternalId(externalId, stage) {
    if (!READER_EXTERNAL_ID_RE.test(externalId)) {
        throw new Error(`AppTheoryKeeperVisibility readerExternalId for stage ${JSON.stringify(stage)} must be 2-122 characters of [A-Za-z0-9_+=,.@:-]; sts:ExternalId is compared as a literal, so a value outside that set never matches`);
    }
    return externalId;
}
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoia2VlcGVyLXZpc2liaWxpdHkuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJrZWVwZXItdmlzaWJpbGl0eS50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEscUNBQXVDO0FBQ3ZDLHlDQUFpQztBQUVqQyw2Q0FBZ0Y7QUFDaEYseURBQTJDO0FBQzNDLDJEQUE2QztBQUM3Qyx5REFBMkM7QUFDM0MsMkNBQW1EO0FBRW5ELHFDQUtrQjtBQUdsQjs7R0FFRztBQUNILElBQVksK0JBVVg7QUFWRCxXQUFZLCtCQUErQjtJQUN6Qzs7T0FFRztJQUNILHdEQUFxQixDQUFBO0lBRXJCOztPQUVHO0lBQ0gsd0RBQXFCLENBQUE7QUFDdkIsQ0FBQyxFQVZXLCtCQUErQiwrQ0FBL0IsK0JBQStCLFFBVTFDO0FBRUQsTUFBTSxvQkFBb0IsR0FBK0I7SUFDdkQsQ0FBQywrQkFBK0IsQ0FBQyxRQUFRLENBQUMsRUFBRSxJQUFJO0lBQ2hELENBQUMsK0JBQStCLENBQUMsUUFBUSxDQUFDLEVBQUUsSUFBSTtDQUNqRCxDQUFDO0FBb0JGLE1BQU0sNEJBQTRCLEdBQUcsa0NBQWtDLENBQUM7QUFDeEUsOEVBQThFO0FBQzlFLGlGQUFpRjtBQUNqRixnRkFBZ0Y7QUFDaEYseURBQXlEO0FBQ3pELE1BQU0sd0JBQXdCLEdBQUcsSUFBQSxnQkFBSSxFQUFDLFNBQVMsRUFBRSwwQkFBMEIsQ0FBQyxDQUFDO0FBRTdFLElBQUksdUJBQTRELENBQUM7QUFFakUsU0FBUyxpQkFBaUIsQ0FBQyxLQUFhO0lBQ3RDLHVCQUF1QixLQUFLLElBQUksQ0FBQyxLQUFLLENBQ3BDLElBQUEsc0JBQVksRUFBQyx3QkFBd0IsRUFBRSxNQUFNLENBQUMsQ0FDcEIsQ0FBQztJQUM3QixNQUFNLE1BQU0sR0FBRyx1QkFBdUIsQ0FBQztJQUN2QyxJQUFJLE1BQU0sQ0FBQyxhQUFhLEtBQUssQ0FBQyxJQUFJLE1BQU0sQ0FBQyxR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SUFDeEUsTUFBTSxNQUFNLEdBQUcsT0FBTyxDQUFDLGVBQWUsRUFBRSxDQUFDO0lBQ3pDLE1BQU0sT0FBTyxHQUFHLElBQUksR0FBRyxFQUFVLENBQUM7SUFDbEMsS0FBSyxNQUFNLElBQUksSUFBSSxtQkFBSyxDQUFDLEVBQUUsQ0FBQyxLQUFLLENBQUMsQ0FBQyxJQUFJLENBQUMsT0FBTyxFQUFFLEVBQUUsQ0FBQztRQUNsRCwwRUFBMEU7UUFDMUUsZ0VBQWdFO1FBQ2hFLElBQUksQ0FBQyxDQUFDLElBQUksWUFBWSxJQUFJLENBQUMsV0FBVyxDQUFDO1lBQUUsU0FBUztRQUNsRCxNQUFNLElBQUksR0FBRyxJQUFJLENBQUMsWUFBWSxDQUFDO1FBQy9CLElBQUksT0FBTyxJQUFJLEtBQUssUUFBUSxJQUFJLG1CQUFLLENBQUMsWUFBWSxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsSUFBSSxDQUFDLFVBQVUsQ0FBQyxNQUFNLENBQUM7WUFBRSxTQUFTO1FBQy9GLE9BQU8sQ0FBQyxHQUFHLENBQUMsSUFBSSxDQUFDLEtBQUssQ0FBQyxNQUFNLENBQUMsTUFBTSxDQUFDLENBQUMsT0FBTyxDQUFDLElBQUksRUFBRSxHQUFHLENBQUMsQ0FBQyxDQUFDO0lBQzVELENBQUM7SUFDRCxPQUFPLENBQUMsR0FBRyxPQUFPLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztBQUM3QixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgcmVhZEZpbGVTeW5jIH0gZnJvbSBcIm5vZGU6ZnNcIjtcbmltcG9ydCB7IGpvaW4gfSBmcm9tIFwibm9kZTpwYXRoXCI7XG5cbmltcG9ydCB7IEFubm90YXRpb25zLCBBc3BlY3RzLCBJQXNwZWN0LCBMYXp5LCBTdGFjaywgVG9rZW4gfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0ICogYXMgbG9ncyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxvZ3NcIjtcbmltcG9ydCAqIGFzIHNzbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXNzbVwiO1xuaW1wb3J0IHsgQ29uc3RydWN0LCBJQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHtcbiAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcsXG4gIHR5cGUgQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0LFxuICB0eXBlIEFwcFRoZW9yeVZpc2liaWxpdHlQcmV2aWV3LFxuICB0eXBlIEFwcFRoZW9yeVZpc2liaWxpdHlSdWxlcyxcbn0gZnJvbSBcIi4vbmFtaW5nXCI7XG5pbXBvcnQgdHlwZSB7IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgfSBmcm9tIFwiLi9uYW1pbmctY29udGV4dFwiO1xuXG4vKipcbiAqIFRoZSBTU00gcGFyYW1ldGVyIHRpZXIgb2YgdGhlIHB1Ymxpc2hlZCB2aXNpYmlsaXR5IG1hbmlmZXN0LlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyIHtcbiAgLyoqXG4gICAqIFN0YW5kYXJkIHRpZXI6IGEgNDA5Ni1jaGFyYWN0ZXIgdmFsdWUgbGltaXQuXG4gICAqL1xuICBTVEFOREFSRCA9IFwic3RhbmRhcmRcIixcblxuICAvKipcbiAgICogQWR2YW5jZWQgdGllcjogYW4gODE5Mi1jaGFyYWN0ZXIgdmFsdWUgbGltaXQuXG4gICAqL1xuICBBRFZBTkNFRCA9IFwiYWR2YW5jZWRcIixcbn1cblxuY29uc3QgTUFOSUZFU1RfVkFMVUVfTElNSVQ6IHsgW3RpZXI6IHN0cmluZ106IG51bWJlciB9ID0ge1xuICBbQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0VGllci5TVEFOREFSRF06IDQwOTYsXG4gIFtBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyLkFEVkFOQ0VEXTogODE5Mixcbn07XG5cbi8qKlxuICogVGhlIGVuY29kZWQgc3RhZ2UgY29uZmlndXJhdGlvbiBmb3IgdGhlIHJlYWRlciByb2xlJ3MgYHN0czpFeHRlcm5hbElkYC5cbiAqXG4gKiBLZWVwZXIgaXMgYSB0aGlyZC1wYXJ0eSBjb25zdW1lciBvZiB0aGUgcmVhZGVyIHJvbGUsIHNvIHRoZSB0cnVzdCBpcyBhXG4gKiBjb25mdXNlZC1kZXB1dHkgc3VyZmFjZTogYW4gYWNjb3VudCBwcmluY2lwYWwgcmVzdHJpY3RlZCBvbmx5IGJ5XG4gKiBgYXdzOlByaW5jaXBhbEFybmAgYWRtaXRzIGFueSByb2xlIGluIHRoYXQgYWNjb3VudCBhYmxlIHRvIHNhdGlzZnkgdGhlXG4gKiBjb25kaXRpb24uIFRoZSBleHRlcm5hbCBpZCBpcyB0aGUgdG9rZW4gS2VlcGVyJ3MgcnVudGltZSBtdXN0IHByZXNlbnQsIGFuZCBpdFxuICogaXMgY29tbWl0dGVkIGluIGBjZGsvbGliL2tlZXBlci1yZWFkZXItdHJ1c3QuanNvbmAgcmF0aGVyIHRoYW4gcmVhZCBmcm9tIGFuXG4gKiBvcGVyYXRvciBlbnZpcm9ubWVudCB2YXJpYWJsZSwgYmVjYXVzZSB0aGUgZGVwbG95bWVudCBjb250cmFjdCBpcyB0aGUgb25lIHBsYWNlXG4gKiBhIHRydXN0IGRlY2lzaW9uIGJlbG9uZ3MgKFRIRS0zNzgwIHJvdyAwMSkuXG4gKi9cbmludGVyZmFjZSBLZWVwZXJSZWFkZXJUcnVzdENvbmZpZyB7XG4gIHJlYWRvbmx5IHNjaGVtYVZlcnNpb246IG51bWJlcjtcbiAgcmVhZG9ubHkgY29udHJhY3Q6IHN0cmluZztcbiAgcmVhZG9ubHkgZXh0ZXJuYWxJZFBhdHRlcm46IHN0cmluZztcbiAgcmVhZG9ubHkgc3RhZ2VzOiB7IFtzdGFnZTogc3RyaW5nXTogeyByZWFkb25seSBleHRlcm5hbElkOiBzdHJpbmcgfSB9O1xufVxuXG5jb25zdCBLRUVQRVJfUkVBREVSX1RSVVNUX0NPTlRSQUNUID0gXCJhcHB0aGVvcnlfa2VlcGVyX3JlYWRlcl90cnVzdC52MVwiO1xuLy8gSW5zaWRlIGBsaWJgIG9uIHB1cnBvc2U6IGBjZGsvcGFja2FnZS5qc29uYCBwdWJsaXNoZXMgYGxpYmAsIHNvIHRoZSBlbmNvZGVkXG4vLyBjb25maWd1cmF0aW9uIHNoaXBzIHdpdGggdGhlIGNvbnN0cnVjdC4gQSBmaWxlIGJlc2lkZSBgcGFja2FnZS5qc29uYCBpcyBub3QgaW5cbi8vIHRoZSBwdWJsaXNoZWQgcGFja2FnZSwgYW5kIHN5bnRoZXNpcyB0aHJvdWdoIHRoZSBnZW5lcmF0ZWQgR28vUHl0aG9uIGJpbmRpbmdzXG4vLyByZWFkcyB0aGUgcGFja3VtZW50J3MgY29weSwgd2hlcmUgaXQgd291bGQgYmUgbWlzc2luZy5cbmNvbnN0IEtFRVBFUl9SRUFERVJfVFJVU1RfUEFUSCA9IGpvaW4oX19kaXJuYW1lLCBcImtlZXBlci1yZWFkZXItdHJ1c3QuanNvblwiKTtcblxubGV0IGNhY2hlZEtlZXBlclJlYWRlclRydXN0OiBLZWVwZXJSZWFkZXJUcnVzdENvbmZpZyB8IHVuZGVmaW5lZDtcblxuZnVuY3Rpb24ga2VlcGVyUmVhZGVyVHJ1c3Qoc3RhZ2U6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNhY2hlZEtlZXBlclJlYWRlclRydXN0ID8/PSBKU09OLnBhcnNlKFxuICAgIHJlYWRGaWxlU3luYyhLRUVQRVJfUkVBREVSX1RSVVNUX1BBVEgsIFwidXRmOFwiKSxcbiAgKSBhcyBLZWVwZXJSZWFkZXJUcnVzdENvbmZpZztcbiAgY29uc3QgY29uZmlnID0gY2FjaGVkS2VlcGVyUmVhZGVyVHJ1c3Q7XG4gIGlmIChjb25maWcuc2NoZW1hVmVyc2lvbiAhPT0gMSB8fCBjb25maWcuY29udHJhY3QgIT09IEtFRVBFUl9SRUFERVJfVFJVU1RfQ09OVFJBQ1QpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSByZXF1aXJlcyB0aGUgZW5jb2RlZCAke0tFRVBFUl9SRUFERVJfVFJVU1RfQ09OVFJBQ1R9IGNvbmZpZ3VyYXRpb247ICR7S0VFUEVSX1JFQURFUl9UUlVTVF9QQVRIfSBkZWNsYXJlcyBjb250cmFjdCAke0pTT04uc3RyaW5naWZ5KGNvbmZpZy5jb250cmFjdCl9IGF0IHNjaGVtYVZlcnNpb24gJHtjb25maWcuc2NoZW1hVmVyc2lvbn1gLFxuICAgICk7XG4gIH1cbiAgY29uc3QgZW50cnkgPSBjb25maWcuc3RhZ2VzW3N0YWdlXTtcbiAgaWYgKGVudHJ5ID09PSB1bmRlZmluZWQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSBoYXMgbm8gZW5jb2RlZCByZWFkZXIgZXh0ZXJuYWwgaWQgZm9yIHN0YWdlICR7SlNPTi5zdHJpbmdpZnkoc3RhZ2UpfTsgYWRkIGl0IHRvIGNkay9saWIva2VlcGVyLXJlYWRlci10cnVzdC5qc29uIGFuZCBjb29yZGluYXRlIHRoZSB2YWx1ZSB3aXRoIHRoZSBLZWVwZXIgZGVwbG95bWVudCB0aGF0IGFzc3VtZXMgdGhpcyByb2xlLiBBIHRydXN0IHdpdGhvdXQgYW4gZXh0ZXJuYWwgaWQgYWRtaXRzIGFueSByb2xlIGluIHRoZSByZWFkZXIgYWNjb3VudCB0aGF0IHNhdGlzZmllcyBhd3M6UHJpbmNpcGFsQXJuYCxcbiAgICApO1xuICB9XG4gIGNvbnN0IHBhdHRlcm4gPSBuZXcgUmVnRXhwKGNvbmZpZy5leHRlcm5hbElkUGF0dGVybik7XG4gIGlmICghcGF0dGVybi50ZXN0KGVudHJ5LmV4dGVybmFsSWQpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHkgZW5jb2RlZCBleHRlcm5hbCBpZCBmb3Igc3RhZ2UgJHtKU09OLnN0cmluZ2lmeShzdGFnZSl9IGRvZXMgbm90IG1hdGNoIHRoZSBjb25maWd1cmVkIHBhdHRlcm47IHN0czpFeHRlcm5hbElkIHZhbHVlcyBhcmUgMi0xMjIgY2hhcmFjdGVycyBvZiBbQS1aYS16MC05Xys9LC5AOi1dYCxcbiAgICApO1xuICB9XG4gIHJldHVybiBlbnRyeS5leHRlcm5hbElkO1xufVxuXG4vKipcbiAqIFByb3BlcnRpZXMgZm9yIGFuIGBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5YC5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5UHJvcHMge1xuICAvKipcbiAgICogVGhlIG5hbWluZyBjb250ZXh0LiBJdHMgYXBwLCBzdGFnZSBhbmQgbG9nLXNvdXJjZSBwcmVmaXggYmluZCBldmVyeSBydWxlLlxuICAgKi9cbiAgcmVhZG9ubHkgbmFtaW5nQ29udGV4dDogQXBwVGhlb3J5TmFtaW5nQ29udGV4dDtcblxuICAvKipcbiAgICogVGhlIHByaW5jaXBhbCBhbGxvd2VkIHRvIGFzc3VtZSB0aGUgcmVhZGVyIHJvbGU6IEtlZXBlcidzIHJ1bnRpbWUgcm9sZSBBUk4uXG4gICAqL1xuICByZWFkb25seSByZWFkZXJQcmluY2lwYWxBcm46IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIGNvbnN1bWVyJ3MgaW5jbHVkZSBhbmQgZXhjbHVkZSBzZWxlY3RvcnMuXG4gICAqL1xuICByZWFkb25seSBydWxlczogQXBwVGhlb3J5VmlzaWJpbGl0eVJ1bGVzO1xuXG4gIC8qKlxuICAgKiBFeHBsaWNpdCBsb2dpY2FsIHNvdXJjZXMuIFdoZW4gb21pdHRlZCB0aGUgc3RhY2sncyBkZWNsYXJlZCBsb2cgZ3JvdXBzIGFyZVxuICAgKiBkaXNjb3ZlcmVkIGF0IHN5bnRoZXNpcy5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBzb3VyY2VzPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFRoZSBTU00gcGFyYW1ldGVyIHRpZXIgb2YgdGhlIG1hbmlmZXN0LlxuICAgKiBAZGVmYXVsdCBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyLlNUQU5EQVJEXG4gICAqL1xuICByZWFkb25seSBtYW5pZmVzdFRpZXI/OiBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyO1xuXG4gIC8qKlxuICAgKiBUaGUgYHN0czpFeHRlcm5hbElkYCBLZWVwZXIncyBydW50aW1lIG11c3QgcHJlc2VudCB3aGVuIGl0IGFzc3VtZXMgdGhlIHJlYWRlclxuICAgKiByb2xlLiBPbWl0IGl0IHRvIHVzZSB0aGUgdmFsdWUgZW5jb2RlZCBmb3IgdGhpcyBuYW1pbmcgY29udGV4dCdzIHN0YWdlIGluXG4gICAqIGBjZGsva2VlcGVyLXJlYWRlci10cnVzdC5qc29uYDsgYSBzdGFnZSB3aXRoIG5vIGVuY29kZWQgdmFsdWUgZmFpbHMgc3ludGhlc2lzLlxuICAgKiBAZGVmYXVsdCB0aGUgZW5jb2RlZCB2YWx1ZSBmb3IgYG5hbWluZ0NvbnRleHQuc3RhZ2VgXG4gICAqL1xuICByZWFkb25seSByZWFkZXJFeHRlcm5hbElkPzogc3RyaW5nO1xufVxuXG4vKipcbiAqIFRoZSByZWFkZXIgcm9sZSwgY29tcGlsZWQgcG9saWN5IGFuZCBtYW5pZmVzdCBhIGNvbnN1bWVyIHNoYXJlcyB3aXRoIEtlZXBlci5cbiAqXG4gKiBDcmVhdGUgdGhpcyBjb25zdHJ1Y3Qgb25seSB3aGVuIHRoZSBjb25zdW1lciBwYXNzZXMgYSByZWFkZXIgcHJpbmNpcGFsIGFuZFxuICogcnVsZXM7IHdpdGggbm8gdmlzaWJpbGl0eSBibG9jayBubyByb2xlLCBwb2xpY3kgb3IgbWFuaWZlc3QgaXMgY3JlYXRlZC5cbiAqL1xuZXhwb3J0IGNsYXNzIEFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHkgZXh0ZW5kcyBDb25zdHJ1Y3Qge1xuICAvKipcbiAgICogVGhlIHJlYWRlciByb2xlIEtlZXBlciBhc3N1bWVzLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHJlYWRlclJvbGU6IGlhbS5Sb2xlO1xuXG4gIC8qKlxuICAgKiBUaGUgU1NNIHBhcmFtZXRlciBob2xkaW5nIHRoZSBtYW5pZmVzdC5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBtYW5pZmVzdFBhcmFtZXRlcjogc3NtLlN0cmluZ1BhcmFtZXRlcjtcblxuICBwcml2YXRlIHJlYWRvbmx5IHByZXZpZXdQcm92aWRlcjogKCkgPT4gQXBwVGhlb3J5VmlzaWJpbGl0eVByZXZpZXc7XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHlQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBjb25zdCBjb250ZXh0ID0gcHJvcHMubmFtaW5nQ29udGV4dDtcbiAgICBjb25zdCBydWxlcyA9IHByb3BzLnJ1bGVzO1xuXG4gICAgLy8gVmFsaWRhdGUgdGhlIHNlbGVjdG9ycyBhbmQgZmFpbCBzeW50aGVzaXMgYmVmb3JlIGNyZWF0aW5nIGFueXRoaW5nLlxuICAgIEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLnZpc2liaWxpdHlQcmV2aWV3KGNvbnRleHQudmFsdWVzKCksIHJ1bGVzLCBbXSk7XG5cbiAgICBjb25zdCBwb2xpY3lKc29uID0gQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcuY29tcGlsZVZpc2liaWxpdHlQb2xpY3lKc29uKGNvbnRleHQudmFsdWVzKCksIHJ1bGVzKTtcbiAgICBjb25zdCBkb2N1bWVudCA9IGlhbS5Qb2xpY3lEb2N1bWVudC5mcm9tSnNvbihKU09OLnBhcnNlKHBvbGljeUpzb24pIGFzIHsgW2tleTogc3RyaW5nXTogdW5rbm93biB9KTtcbiAgICBjb25zdCByZWFkZXJBY2NvdW50ID0gcmVhZGVyQWNjb3VudEZyb21Bcm4ocHJvcHMucmVhZGVyUHJpbmNpcGFsQXJuKTtcbiAgICBjb25zdCByZWFkZXJFeHRlcm5hbElkID0gcmVxdWlyZUV4dGVybmFsSWQoXG4gICAgICBwcm9wcy5yZWFkZXJFeHRlcm5hbElkID8/IGtlZXBlclJlYWRlclRydXN0KGNvbnRleHQuc3RhZ2UpLFxuICAgICAgY29udGV4dC5zdGFnZSxcbiAgICApO1xuXG4gICAgdGhpcy5yZWFkZXJSb2xlID0gbmV3IGlhbS5Sb2xlKHRoaXMsIFwiUmVhZGVyUm9sZVwiLCB7XG4gICAgICByb2xlTmFtZTogY29udGV4dC5waHlzaWNhbE5hbWUoXCJpYW1fcm9sZVwiLCBcImtlZXBlci1yZWFkZXJcIikubmFtZSxcbiAgICAgIC8vIHIzIChjb250cmFjdCBzZWN0aW9uIDYpOiBuYW1lIHRoZSByZWFkZXIncyBhY2NvdW50IGFzIHRoZSBwcmluY2lwYWwgYW5kXG4gICAgICAvLyByZXN0cmljdCBpdCB3aXRoIGBhd3M6UHJpbmNpcGFsQXJuYC4gQVdTIHJld3JpdGVzIGEgcm9sZSBBUk4gaW4gYSB0cnVzdFxuICAgICAgLy8gUHJpbmNpcGFsIHRvIHRoZSByb2xlJ3MgdW5pcXVlIElELCBzbyBhIGRpcmVjdCByb2xlLUFSTiBwcmluY2lwYWwgYnJlYWtzXG4gICAgICAvLyB3aGVuIEtlZXBlciBkZWxldGVzIGFuZCByZWNyZWF0ZXMgaXRzIHJvbGUuIFRoZSBjb25kaXRpb24ga2V5IGlzIG5vdFxuICAgICAgLy8gcmV3cml0dGVuLCBzbyB0aGUgdHJ1c3Qgc3Vydml2ZXMgdGhhdCBjeWNsZSBhbmQgZGVwbG95cyBiZWZvcmUgS2VlcGVyJ3NcbiAgICAgIC8vIHJvbGUgZXhpc3RzLlxuICAgICAgYXNzdW1lZEJ5OiBuZXcgUmVhZGVyUm9sZVByaW5jaXBhbChyZWFkZXJBY2NvdW50LCBwcm9wcy5yZWFkZXJQcmluY2lwYWxBcm4sIHJlYWRlckV4dGVybmFsSWQpLFxuICAgICAgZGVzY3JpcHRpb246IGBLZWVwZXIgcmVhZGVyIHJvbGUgZm9yICR7Y29udGV4dC5hcHB9LyR7Y29udGV4dC5zdGFnZX1gLFxuICAgICAgaW5saW5lUG9saWNpZXM6IHsgVmlzaWJpbGl0eTogZG9jdW1lbnQgfSxcbiAgICB9KTtcbiAgICAvLyBDb250cmFjdCBzZWN0aW9uIDExLjQ6IGRlY2xhcmUgdGhlIHJlc291cmNlIGNhcnJ5aW5nIHRoZSBjb21wb3NlZCBuYW1lLlxuICAgIGNvbnRleHQuZGVjbGFyZU5hbWUoXCJpYW1fcm9sZVwiLCBcImtlZXBlci1yZWFkZXJcIiwgdGhpcy5yZWFkZXJSb2xlKTtcblxuICAgIGNvbnN0IG1lbW86IHsgc291cmNlcz86IHN0cmluZ1tdOyBwcmV2aWV3PzogQXBwVGhlb3J5VmlzaWJpbGl0eVByZXZpZXc7IG1hbmlmZXN0PzogQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0IH0gPSB7fTtcbiAgICBjb25zdCBzb3VyY2VzUHJvdmlkZXIgPSAoKTogc3RyaW5nW10gPT4gKG1lbW8uc291cmNlcyA/Pz0gcHJvcHMuc291cmNlcyA/PyBkaXNjb3ZlclNvdXJjZXModGhpcywgY29udGV4dCkpO1xuICAgIHRoaXMucHJldmlld1Byb3ZpZGVyID0gKCkgPT4ge1xuICAgICAgaWYgKCFtZW1vLnByZXZpZXcpIHtcbiAgICAgICAgbWVtby5wcmV2aWV3ID0gQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcudmlzaWJpbGl0eVByZXZpZXcoY29udGV4dC52YWx1ZXMoKSwgcnVsZXMsIHNvdXJjZXNQcm92aWRlcigpKTtcbiAgICAgIH1cbiAgICAgIHJldHVybiBtZW1vLnByZXZpZXc7XG4gICAgfTtcbiAgICAvLyBUaGUgbWFuaWZlc3QgaXMgdGhlIHB1Ymxpc2hlZCBoYWxmIG9mIHRoZSBwcmV2aWV3IHBsdXMgdGhlIHRlbmFudFxuICAgIC8vIGF0dHJpYnV0aW9uOiBpdCBpcyBhc3NlbWJsZWQgYnkgdGhlIG5hbWluZyBzdXJmYWNlIGZyb20gdGhlIHNhbWUgY29udGV4dFxuICAgIC8vIHZhbHVlcyB0aGF0IG5hbWUgdGhlIHJlYWRlciBwb2xpY3ksIHNvIHRoZSBtYW5pZmVzdCBhIHJlYWRlciBmZXRjaGVzIGFuZFxuICAgIC8vIHRoZSBwcmVmaXggaXRzIHBvbGljeSBncmFudHMgY2FuIG5ldmVyIGRpc2FncmVlLlxuICAgIGNvbnN0IG1hbmlmZXN0UHJvdmlkZXIgPSAoKTogQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0ID0+XG4gICAgICAobWVtby5tYW5pZmVzdCA/Pz0gQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcudmlzaWJpbGl0eU1hbmlmZXN0KGNvbnRleHQudmFsdWVzKCksIHJ1bGVzLCBzb3VyY2VzUHJvdmlkZXIoKSkpO1xuXG4gICAgQXNwZWN0cy5vZihTdGFjay5vZih0aGlzKSkuYWRkKFxuICAgICAgbmV3IFZpc2liaWxpdHlQcmV2aWV3QW5ub3RhdGlvbih0aGlzLCAoKSA9PiB7XG4gICAgICAgIGNvbnN0IHByZXZpZXcgPSB0aGlzLnByZXZpZXdQcm92aWRlcigpO1xuICAgICAgICByZXR1cm4gW1xuICAgICAgICAgIGBBcHBUaGVvcnkga2VlcGVyIHZpc2liaWxpdHkgcHJldmlldyBmb3IgJHtjb250ZXh0LmFwcH0vJHtjb250ZXh0LnN0YWdlfTpgLFxuICAgICAgICAgIEpTT04uc3RyaW5naWZ5KHtcbiAgICAgICAgICAgIHJ1bGVfdmVyc2lvbjogcHJldmlldy5ydWxlVmVyc2lvbixcbiAgICAgICAgICAgIG1hdGNoZWRfbm93OiBwcmV2aWV3Lm1hdGNoZWROb3csXG4gICAgICAgICAgICBub3RfbWF0Y2hlZF9ub3c6IHByZXZpZXcubm90TWF0Y2hlZE5vdyxcbiAgICAgICAgICAgIGZ1dHVyZTogeyBpbmNsdWRlOiBwcmV2aWV3LmZ1dHVyZS5pbmNsdWRlID8/IFtdLCBleGNsdWRlOiBwcmV2aWV3LmZ1dHVyZS5leGNsdWRlID8/IFtdIH0sXG4gICAgICAgICAgfSksXG4gICAgICAgIF0uam9pbihcIiBcIik7XG4gICAgICB9KSxcbiAgICApO1xuXG4gICAgY29uc3QgdGllciA9IHByb3BzLm1hbmlmZXN0VGllciA/PyBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyLlNUQU5EQVJEO1xuICAgIGNvbnN0IGxpbWl0ID0gTUFOSUZFU1RfVkFMVUVfTElNSVRbdGllcl07XG4gICAgY29uc3QgcGFyYW1ldGVyTmFtZSA9IG1hbmlmZXN0UGFyYW1ldGVyTmFtZShjb250ZXh0KTtcbiAgICB0aGlzLm1hbmlmZXN0UGFyYW1ldGVyID0gbmV3IHNzbS5TdHJpbmdQYXJhbWV0ZXIodGhpcywgXCJNYW5pZmVzdFBhcmFtZXRlclwiLCB7XG4gICAgICBwYXJhbWV0ZXJOYW1lLFxuICAgICAgdGllcjogdGllciA9PT0gQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0VGllci5BRFZBTkNFRCA/IHNzbS5QYXJhbWV0ZXJUaWVyLkFEVkFOQ0VEIDogc3NtLlBhcmFtZXRlclRpZXIuU1RBTkRBUkQsXG4gICAgICBzdHJpbmdWYWx1ZTogTGF6eS5zdHJpbmcoe1xuICAgICAgICBwcm9kdWNlOiAoKSA9PiB7XG4gICAgICAgICAgY29uc3QganNvbiA9IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLm1hbmlmZXN0SnNvbihtYW5pZmVzdFByb3ZpZGVyKCkpO1xuICAgICAgICAgIGlmIChqc29uLmxlbmd0aCA+IGxpbWl0KSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgICAgIGBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5IG1hbmlmZXN0IGlzICR7anNvbi5sZW5ndGh9IGNoYXJhY3RlcnMsIG92ZXIgdGhlICR7dGllcn0gU1NNIHBhcmFtZXRlciB2YWx1ZSBsaW1pdCBvZiAke2xpbWl0fTsgcmVkdWNlIHRoZSBydWxlIHNldCBvciB1c2UgdGhlIGFkdmFuY2VkIHRpZXJgLFxuICAgICAgICAgICAgKTtcbiAgICAgICAgICB9XG4gICAgICAgICAgcmV0dXJuIGpzb247XG4gICAgICAgIH0sXG4gICAgICB9KSxcbiAgICB9KTtcbiAgICAvLyBDb250cmFjdCBzZWN0aW9uIDExLjQ6IHRoZSBtYW5pZmVzdCBwYXJhbWV0ZXIncyBuYW1lIGlzIHRoZSBmaXhlZCBzZWN0aW9uXG4gICAgLy8gNiBwYXRoLCBub3QgYSBkZXJpdmVkIG9uZSwgc28gaXQgZGVjbGFyZXMgdGhyb3VnaCB0aGUgZml4ZWQtbmFtZSBwYXRoIGFuZFxuICAgIC8vIHRoZSBhcnRpZmFjdCBjYXJyaWVzIGl0LiBUd28gdmlzaWJpbGl0eSBjb25zdHJ1Y3RzIGluIG9uZSBjb250ZXh0IHdvdWxkXG4gICAgLy8gb3RoZXJ3aXNlIGNvbnRlbmQgZm9yIG9uZSBwYXJhbWV0ZXIgd2l0aCBubyBzeW50aC10aW1lIHNpZ24uXG4gICAgY29udGV4dC5kZWNsYXJlRml4ZWROYW1lKFwic3NtX3BhcmFtZXRlclwiLCBwYXJhbWV0ZXJOYW1lLCB0aGlzLm1hbmlmZXN0UGFyYW1ldGVyKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBUaGUgc3ludGgtdGltZSBwcmV2aWV3LCBpbmNsdWRpbmcgdGhlIHNvdXJjZXMgdGhlIHJ1bGVzIGRvIG5vdCBtYXRjaCB5ZXQuXG4gICAqL1xuICBwdWJsaWMgcHJldmlldygpOiBBcHBUaGVvcnlWaXNpYmlsaXR5UHJldmlldyB7XG4gICAgcmV0dXJuIHRoaXMucHJldmlld1Byb3ZpZGVyKCk7XG4gIH1cbn1cblxuLyoqXG4gKiBSZW5kZXIgdGhlIHZpc2liaWxpdHkgcHJldmlldyBhcyBhIGNvbmNyZXRlIGluZm8gYW5ub3RhdGlvbiBvbmNlIHRoZVxuICogY29uc3RydWN0IHRyZWUgaXMgY29tcGxldGUuIEFubm90YXRpb25zIGFyZSBub3QgcmVzb2x2ZWQgbGlrZSB0ZW1wbGF0ZVxuICogdG9rZW5zLCBzbyBhIGBMYXp5LnN0cmluZ2AgcHJpbnRzIGAke1Rva2VuWy4uLl19YC4gVGhlIGFzcGVjdCBjb21wdXRlcyB0aGVcbiAqIHByZXZpZXcgYXQgc3ludGhlc2lzIGFuZCBhZGRzIHRoZSByZW5kZXJlZCB0ZXh0IGluc3RlYWQuXG4gKi9cbmNsYXNzIFZpc2liaWxpdHlQcmV2aWV3QW5ub3RhdGlvbiBpbXBsZW1lbnRzIElBc3BlY3Qge1xuICBwcml2YXRlIGVtaXR0ZWQgPSBmYWxzZTtcblxuICBjb25zdHJ1Y3Rvcihwcml2YXRlIHJlYWRvbmx5IG93bmVyOiBDb25zdHJ1Y3QsIHByaXZhdGUgcmVhZG9ubHkgcmVuZGVyOiAoKSA9PiBzdHJpbmcpIHt9XG5cbiAgcHVibGljIHZpc2l0KF9ub2RlOiBJQ29uc3RydWN0KTogdm9pZCB7XG4gICAgaWYgKHRoaXMuZW1pdHRlZCkgcmV0dXJuO1xuICAgIHRoaXMuZW1pdHRlZCA9IHRydWU7XG4gICAgQW5ub3RhdGlvbnMub2YodGhpcy5vd25lcikuYWRkSW5mbyh0aGlzLnJlbmRlcigpKTtcbiAgfVxufVxuXG4vKipcbiAqIFRoZSByZWFkZXItcm9sZSB0cnVzdCBwcmluY2lwYWw6IHRoZSByZWFkZXIgYWNjb3VudCBhcyBgUHJpbmNpcGFsYCwgcmVzdHJpY3RlZFxuICogd2l0aCBhbiBgYXdzOlByaW5jaXBhbEFybmAgY29uZGl0aW9uIG9uIEtlZXBlcidzIHJvbGUgQVJOLiBOYW1pbmcgdGhlIGFjY291bnRcbiAqIHJhdGhlciB0aGFuIHRoZSByb2xlIEFSTiBrZWVwcyB0aGUgdHJ1c3QgdmFsaWQgYWNyb3NzIGEgZGVsZXRlLWFuZC1yZWNyZWF0ZSBvZlxuICogS2VlcGVyJ3Mgcm9sZSwgYmVjYXVzZSBBV1MgY29udmVydHMgYSByb2xlIEFSTiBpbiBhIHRydXN0IGBQcmluY2lwYWxgIHRvIHRoZVxuICogcm9sZSdzIHVuaXF1ZSBJRCBidXQgZG9lcyBub3QgY29udmVydCBjb25kaXRpb24ta2V5IEFSTnMuXG4gKi9cbmNsYXNzIFJlYWRlclJvbGVQcmluY2lwYWwgaW1wbGVtZW50cyBpYW0uSUFzc3VtZVJvbGVQcmluY2lwYWwge1xuICBwdWJsaWMgcmVhZG9ubHkgZ3JhbnRQcmluY2lwYWw6IGlhbS5JUHJpbmNpcGFsID0gdGhpcztcbiAgcHVibGljIHJlYWRvbmx5IGFzc3VtZVJvbGVBY3Rpb24gPSBcInN0czpBc3N1bWVSb2xlXCI7XG4gIHB1YmxpYyByZWFkb25seSBwcmluY2lwYWxBY2NvdW50OiBzdHJpbmc7XG4gIHByaXZhdGUgcmVhZG9ubHkgZGVsZWdhdGU6IGlhbS5Bcm5QcmluY2lwYWw7XG5cbiAgY29uc3RydWN0b3IoXG4gICAgYWNjb3VudDogc3RyaW5nLFxuICAgIHByaXZhdGUgcmVhZG9ubHkgcHJpbmNpcGFsQXJuOiBzdHJpbmcsXG4gICAgcHJpdmF0ZSByZWFkb25seSBleHRlcm5hbElkOiBzdHJpbmcsXG4gICkge1xuICAgIHRoaXMucHJpbmNpcGFsQWNjb3VudCA9IGFjY291bnQ7XG4gICAgLy8gVGhlIGxpdGVyYWwgYGFybjphd3M6aWFtOjp7YWNjb3VudH06cm9vdGAgbWF0Y2hlcyB0aGUgY29udHJhY3Qnc1xuICAgIC8vIGBQcmluY2lwYWw6IHtcIkFXU1wiOiAuLi59YCBzaGFwZSByYXRoZXIgdGhhbiBhIHBhcnRpdGlvbiB0b2tlbi5cbiAgICB0aGlzLmRlbGVnYXRlID0gbmV3IGlhbS5Bcm5QcmluY2lwYWwoYGFybjphd3M6aWFtOjoke2FjY291bnR9OnJvb3RgKTtcbiAgfVxuXG4gIHB1YmxpYyBnZXQgcG9saWN5RnJhZ21lbnQoKTogaWFtLlByaW5jaXBhbFBvbGljeUZyYWdtZW50IHtcbiAgICByZXR1cm4gdGhpcy5kZWxlZ2F0ZS5wb2xpY3lGcmFnbWVudDtcbiAgfVxuXG4gIHB1YmxpYyBhZGRUb1BvbGljeShzdGF0ZW1lbnQ6IGlhbS5Qb2xpY3lTdGF0ZW1lbnQpOiBib29sZWFuIHtcbiAgICByZXR1cm4gdGhpcy5kZWxlZ2F0ZS5hZGRUb1BvbGljeShzdGF0ZW1lbnQpO1xuICB9XG5cbiAgcHVibGljIGFkZFRvUHJpbmNpcGFsUG9saWN5KHN0YXRlbWVudDogaWFtLlBvbGljeVN0YXRlbWVudCk6IGlhbS5BZGRUb1ByaW5jaXBhbFBvbGljeVJlc3VsdCB7XG4gICAgcmV0dXJuIHRoaXMuZGVsZWdhdGUuYWRkVG9QcmluY2lwYWxQb2xpY3koc3RhdGVtZW50KTtcbiAgfVxuXG4gIHB1YmxpYyBhZGRUb0Fzc3VtZVJvbGVQb2xpY3koZG9jdW1lbnQ6IGlhbS5Qb2xpY3lEb2N1bWVudCk6IHZvaWQge1xuICAgIGRvY3VtZW50LmFkZFN0YXRlbWVudHMoXG4gICAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgIGFjdGlvbnM6IFt0aGlzLmFzc3VtZVJvbGVBY3Rpb25dLFxuICAgICAgICBwcmluY2lwYWxzOiBbdGhpcy5kZWxlZ2F0ZV0sXG4gICAgICAgIC8vIFRoZSBleHRlcm5hbCBpZCBpcyB3aGF0IG1ha2VzIHRoaXMgdHJ1c3QgYSBncmFudCB0byBLZWVwZXIgcmF0aGVyIHRoYW5cbiAgICAgICAgLy8gdG8gdGhlIHJlYWRlciBhY2NvdW50OiBgQXJuRXF1YWxzYCBvbiBgYXdzOlByaW5jaXBhbEFybmAgYWxvbmUgYWRtaXRzXG4gICAgICAgIC8vIGFueSByb2xlIGluIHRoYXQgYWNjb3VudCBzYXRpc2Z5aW5nIHRoZSBjb25kaXRpb24sIHdoaWNoIGlzIHRoZVxuICAgICAgICAvLyBjb25mdXNlZC1kZXB1dHkgc2hhcGUgdGhlIGV4dGVybmFsIGlkIGV4aXN0cyB0byByZW1vdmUuXG4gICAgICAgIGNvbmRpdGlvbnM6IHtcbiAgICAgICAgICBBcm5FcXVhbHM6IHsgXCJhd3M6UHJpbmNpcGFsQXJuXCI6IHRoaXMucHJpbmNpcGFsQXJuIH0sXG4gICAgICAgICAgU3RyaW5nRXF1YWxzOiB7IFwic3RzOkV4dGVybmFsSWRcIjogdGhpcy5leHRlcm5hbElkIH0sXG4gICAgICAgIH0sXG4gICAgICB9KSxcbiAgICApO1xuICB9XG59XG5cbmNvbnN0IFJFQURFUl9QUklOQ0lQQUxfQVJOX1JFID0gL15hcm46YXdzOmlhbTo6KFswLTldezEyfSk6cm9sZVxcLy4rJC87XG5jb25zdCBSRUFERVJfRVhURVJOQUxfSURfUkUgPSAvXltBLVphLXowLTlfKz0sLkA6LV17MiwxMjJ9JC87XG5cbi8qKlxuICogVmFsaWRhdGUgYSBjYWxsZXItc3VwcGxpZWQgZXh0ZXJuYWwgaWQuIFNUUyBhY2NlcHRzIDItMTIyIGNoYXJhY3RlcnMgb2ZcbiAqIGBbQS1aYS16MC05Xys9LC5AOi1dYCwgc28gYSB2YWx1ZSBvdXRzaWRlIHRoYXQgc2V0IGlzIHNpbGVudGx5IHVudXNhYmxlIGF0IHJ1blxuICogdGltZSBhbmQgaGFzIHRvIGJlIHJlZnVzZWQgYXQgc3ludGhlc2lzIGluc3RlYWQuXG4gKi9cbmZ1bmN0aW9uIHJlcXVpcmVFeHRlcm5hbElkKGV4dGVybmFsSWQ6IHN0cmluZywgc3RhZ2U6IHN0cmluZyk6IHN0cmluZyB7XG4gIGlmICghUkVBREVSX0VYVEVSTkFMX0lEX1JFLnRlc3QoZXh0ZXJuYWxJZCkpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSByZWFkZXJFeHRlcm5hbElkIGZvciBzdGFnZSAke0pTT04uc3RyaW5naWZ5KHN0YWdlKX0gbXVzdCBiZSAyLTEyMiBjaGFyYWN0ZXJzIG9mIFtBLVphLXowLTlfKz0sLkA6LV07IHN0czpFeHRlcm5hbElkIGlzIGNvbXBhcmVkIGFzIGEgbGl0ZXJhbCwgc28gYSB2YWx1ZSBvdXRzaWRlIHRoYXQgc2V0IG5ldmVyIG1hdGNoZXNgLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIGV4dGVybmFsSWQ7XG59XG5cbi8qKlxuICogUGFyc2UgdGhlIHJlYWRlciBhY2NvdW50IGZyb20gS2VlcGVyJ3MgcnVudGltZSByb2xlIEFSTi4gVGhlIHRydXN0IHBvbGljeVxuICogbmVlZHMgdGhlIGFjY291bnQgYXMgaXRzIHByaW5jaXBhbCwgYW5kIGFuIHVucmVzb2x2ZWQgdG9rZW4gb3IgYSBtYWxmb3JtZWRcbiAqIEFSTiBjYW5ub3QgYmUgdmFsaWRhdGVkIGF0IHN5bnRoZXNpcy5cbiAqL1xuZnVuY3Rpb24gcmVhZGVyQWNjb3VudEZyb21Bcm4oYXJuOiBzdHJpbmcpOiBzdHJpbmcge1xuICBpZiAoVG9rZW4uaXNVbnJlc29sdmVkKGFybikpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBcIkFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHkgcmVxdWlyZXMgYSByZXNvbHZlZCByZWFkZXJQcmluY2lwYWxBcm47IHRoZSByZWFkZXIgYWNjb3VudCBpcyBwYXJzZWQgZnJvbSBpdCBhbmQgYW4gdW5yZXNvbHZlZCB0b2tlbiBjYW5ub3QgYmUgdmFsaWRhdGVkIGF0IHN5bnRoZXNpc1wiLFxuICAgICk7XG4gIH1cbiAgLy8gVGhlIHJlYWRlciB0cnVzdCByZXN0cmljdHMgdGhlIGFjY291bnQgcHJpbmNpcGFsIHdpdGggYEFybkVxdWFsc2Agb25cbiAgLy8gYGF3czpQcmluY2lwYWxBcm5gOyBgQXJuRXF1YWxzYCBtYXRjaGVzIGAqYCBhbmQgYD9gLCBzbyBhIHdpbGRjYXJkIHdvdWxkXG4gIC8vIGFkbWl0IGV2ZXJ5IHJvbGUgdGhlIHBhdHRlcm4gbWF0Y2hlcyAoRkFDLTEzMTItUjEtMSkuXG4gIGlmIChhcm4uaW5jbHVkZXMoXCIqXCIpIHx8IGFybi5pbmNsdWRlcyhcIj9cIikpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSByZWFkZXJQcmluY2lwYWxBcm4gbXVzdCBub3QgY29udGFpbiBhIHdpbGRjYXJkIChnb3QgJHtKU09OLnN0cmluZ2lmeShhcm4pfSk7IHRoZSByZWFkZXIgdHJ1c3QgdXNlcyBBcm5FcXVhbHMgb24gYXdzOlByaW5jaXBhbEFybiwgd2hpY2ggbWF0Y2hlcyB3aWxkY2FyZHMgYW5kIHdvdWxkIGFkbWl0IGV2ZXJ5IHJvbGUgdGhlIHBhdHRlcm4gbWF0Y2hlc2AsXG4gICAgKTtcbiAgfVxuICBjb25zdCBtYXRjaCA9IFJFQURFUl9QUklOQ0lQQUxfQVJOX1JFLmV4ZWMoYXJuKTtcbiAgaWYgKCFtYXRjaCkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5IHJlYWRlclByaW5jaXBhbEFybiBtdXN0IGJlIGFuIGFybjphd3M6aWFtOjo8MTIgZGlnaXRzPjpyb2xlLy4uLiBBUk4gKGdvdCAke0pTT04uc3RyaW5naWZ5KGFybil9KWAsXG4gICAgKTtcbiAgfVxuICByZXR1cm4gbWF0Y2hbMV07XG59XG5cbi8qKlxuICogVGhlIGNvbnRyYWN0J3MgbWFuaWZlc3QgcGFyYW1ldGVyIG5hbWUuXG4gKi9cbmZ1bmN0aW9uIG1hbmlmZXN0UGFyYW1ldGVyTmFtZShjb250ZXh0OiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0KTogc3RyaW5nIHtcbiAgcmV0dXJuIGAvdGhlb3J5Y2xvdWQvdmlzaWJpbGl0eS8ke2NvbnRleHQuYXBwfS8ke2NvbnRleHQuc3RhZ2V9L21hbmlmZXN0YDtcbn1cblxuLyoqXG4gKiBEaXNjb3ZlciB0aGUgbG9naWNhbCBzb3VyY2VzIG9mIHRoZSBsb2cgZ3JvdXBzIHRoaXMgc3RhY2sgZGVjbGFyZXMgdW5kZXIgdGhlXG4gKiBhcHAncyBib3VuZCBwcmVmaXgsIGV4Y2x1ZGluZyBvdGhlciBhcHBzJyBhbmQgbG9va2FsaWtlIGdyb3Vwcy5cbiAqL1xuZnVuY3Rpb24gZGlzY292ZXJTb3VyY2VzKHNjb3BlOiBDb25zdHJ1Y3QsIGNvbnRleHQ6IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQpOiBzdHJpbmdbXSB7XG4gIGNvbnN0IHByZWZpeCA9IGNvbnRleHQubG9nU291cmNlUHJlZml4KCk7XG4gIGNvbnN0IHNvdXJjZXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgZm9yIChjb25zdCBub2RlIG9mIFN0YWNrLm9mKHNjb3BlKS5ub2RlLmZpbmRBbGwoKSkge1xuICAgIC8vIFJlYWQgdGhlIEwxIHByb3BlcnR5OiB0aGUgTDIgZ2V0dGVyIHJldHVybnMgYSB0b2tlbiBldmVuIGZvciBhIGNvbmNyZXRlXG4gICAgLy8gbmFtZSwgYmVjYXVzZSBpdCByZXNvbHZlcyB0aGUgcGh5c2ljYWwgbmFtZSBkdXJpbmcgc3ludGhlc2lzLlxuICAgIGlmICghKG5vZGUgaW5zdGFuY2VvZiBsb2dzLkNmbkxvZ0dyb3VwKSkgY29udGludWU7XG4gICAgY29uc3QgbmFtZSA9IG5vZGUubG9nR3JvdXBOYW1lO1xuICAgIGlmICh0eXBlb2YgbmFtZSAhPT0gXCJzdHJpbmdcIiB8fCBUb2tlbi5pc1VucmVzb2x2ZWQobmFtZSkgfHwgIW5hbWUuc3RhcnRzV2l0aChwcmVmaXgpKSBjb250aW51ZTtcbiAgICBzb3VyY2VzLmFkZChuYW1lLnNsaWNlKHByZWZpeC5sZW5ndGgpLnJlcGxhY2UoL18vZywgXCIvXCIpKTtcbiAgfVxuICByZXR1cm4gWy4uLnNvdXJjZXNdLnNvcnQoKTtcbn1cbiJdfQ==