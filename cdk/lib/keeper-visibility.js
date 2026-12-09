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
const KEEPER_READER_TRUST_PATH = (0, node_path_1.join)(__dirname, "..", "keeper-reader-trust.json");
let cachedKeeperReaderTrust;
function keeperReaderTrust(stage) {
    cachedKeeperReaderTrust ??= JSON.parse((0, node_fs_1.readFileSync)(KEEPER_READER_TRUST_PATH, "utf8"));
    const config = cachedKeeperReaderTrust;
    if (config.schemaVersion !== 1 || config.contract !== KEEPER_READER_TRUST_CONTRACT) {
        throw new Error(`AppTheoryKeeperVisibility requires the encoded ${KEEPER_READER_TRUST_CONTRACT} configuration; ${KEEPER_READER_TRUST_PATH} declares contract ${JSON.stringify(config.contract)} at schemaVersion ${config.schemaVersion}`);
    }
    const entry = config.stages[stage];
    if (entry === undefined) {
        throw new Error(`AppTheoryKeeperVisibility has no encoded reader external id for stage ${JSON.stringify(stage)}; add it to ${KEEPER_READER_TRUST_PATH} and coordinate the value with the Keeper deployment that assumes this role. A trust without an external id admits any role in the reader account that satisfies aws:PrincipalArn`);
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoia2VlcGVyLXZpc2liaWxpdHkuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJrZWVwZXItdmlzaWJpbGl0eS50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEscUNBQXVDO0FBQ3ZDLHlDQUFpQztBQUVqQyw2Q0FBZ0Y7QUFDaEYseURBQTJDO0FBQzNDLDJEQUE2QztBQUM3Qyx5REFBMkM7QUFDM0MsMkNBQW1EO0FBRW5ELHFDQUtrQjtBQUdsQjs7R0FFRztBQUNILElBQVksK0JBVVg7QUFWRCxXQUFZLCtCQUErQjtJQUN6Qzs7T0FFRztJQUNILHdEQUFxQixDQUFBO0lBRXJCOztPQUVHO0lBQ0gsd0RBQXFCLENBQUE7QUFDdkIsQ0FBQyxFQVZXLCtCQUErQiwrQ0FBL0IsK0JBQStCLFFBVTFDO0FBRUQsTUFBTSxvQkFBb0IsR0FBK0I7SUFDdkQsQ0FBQywrQkFBK0IsQ0FBQyxRQUFRLENBQUMsRUFBRSxJQUFJO0lBQ2hELENBQUMsK0JBQStCLENBQUMsUUFBUSxDQUFDLEVBQUUsSUFBSTtDQUNqRCxDQUFDO0FBb0JGLE1BQU0sNEJBQTRCLEdBQUcsa0NBQWtDLENBQUM7QUFDeEUsTUFBTSx3QkFBd0IsR0FBRyxJQUFBLGdCQUFJLEVBQUMsU0FBUyxFQUFFLElBQUksRUFBRSwwQkFBMEIsQ0FBQyxDQUFDO0FBRW5GLElBQUksdUJBQTRELENBQUM7QUFFakUsU0FBUyxpQkFBaUIsQ0FBQyxLQUFhO0lBQ3RDLHVCQUF1QixLQUFLLElBQUksQ0FBQyxLQUFLLENBQ3BDLElBQUEsc0JBQVksRUFBQyx3QkFBd0IsRUFBRSxNQUFNLENBQUMsQ0FDcEIsQ0FBQztJQUM3QixNQUFNLE1BQU0sR0FBRyx1QkFBdUIsQ0FBQztJQUN2QyxJQUFJLE1BQU0sQ0FBQyxhQUFhLEtBQUssQ0FBQyxJQUFJLE1BQU0sQ0FBQyxRQUFRLEtBQUssNEJBQTRCLEVBQUUsQ0FBQztRQUNuRixNQUFNLElBQUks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LGVBQWUsRUFBRSxDQUFDO0lBQ3pDLE1BQU0sT0FBTyxHQUFHLElBQUksR0FBRyxFQUFVLENBQUM7SUFDbEMsS0FBSyxNQUFNLElBQUksSUFBSSxtQkFBSyxDQUFDLEVBQUUsQ0FBQyxLQUFLLENBQUMsQ0FBQyxJQUFJLENBQUMsT0FBTyxFQUFFLEVBQUUsQ0FBQztRQUNsRCwwRUFBMEU7UUFDMUUsZ0VBQWdFO1FBQ2hFLElBQUksQ0FBQyxDQUFDLElBQUksWUFBWSxJQUFJLENBQUMsV0FBVyxDQUFDO1lBQUUsU0FBUztRQUNsRCxNQUFNLElBQUksR0FBRyxJQUFJLENBQUMsWUFBWSxDQUFDO1FBQy9CLElBQUksT0FBTyxJQUFJLEtBQUssUUFBUSxJQUFJLG1CQUFLLENBQUMsWUFBWSxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsSUFBSSxDQUFDLFVBQVUsQ0FBQyxNQUFNLENBQUM7WUFBRSxTQUFTO1FBQy9GLE9BQU8sQ0FBQyxHQUFHLENBQUMsSUFBSSxDQUFDLEtBQUssQ0FBQyxNQUFNLENBQUMsTUFBTSxDQUFDLENBQUMsT0FBTyxDQUFDLElBQUksRUFBRSxHQUFHLENBQUMsQ0FBQyxDQUFDO0lBQzVELENBQUM7SUFDRCxPQUFPLENBQUMsR0FBRyxPQUFPLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztBQUM3QixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgcmVhZEZpbGVTeW5jIH0gZnJvbSBcIm5vZGU6ZnNcIjtcbmltcG9ydCB7IGpvaW4gfSBmcm9tIFwibm9kZTpwYXRoXCI7XG5cbmltcG9ydCB7IEFubm90YXRpb25zLCBBc3BlY3RzLCBJQXNwZWN0LCBMYXp5LCBTdGFjaywgVG9rZW4gfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0ICogYXMgbG9ncyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxvZ3NcIjtcbmltcG9ydCAqIGFzIHNzbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXNzbVwiO1xuaW1wb3J0IHsgQ29uc3RydWN0LCBJQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHtcbiAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcsXG4gIHR5cGUgQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0LFxuICB0eXBlIEFwcFRoZW9yeVZpc2liaWxpdHlQcmV2aWV3LFxuICB0eXBlIEFwcFRoZW9yeVZpc2liaWxpdHlSdWxlcyxcbn0gZnJvbSBcIi4vbmFtaW5nXCI7XG5pbXBvcnQgdHlwZSB7IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgfSBmcm9tIFwiLi9uYW1pbmctY29udGV4dFwiO1xuXG4vKipcbiAqIFRoZSBTU00gcGFyYW1ldGVyIHRpZXIgb2YgdGhlIHB1Ymxpc2hlZCB2aXNpYmlsaXR5IG1hbmlmZXN0LlxuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyIHtcbiAgLyoqXG4gICAqIFN0YW5kYXJkIHRpZXI6IGEgNDA5Ni1jaGFyYWN0ZXIgdmFsdWUgbGltaXQuXG4gICAqL1xuICBTVEFOREFSRCA9IFwic3RhbmRhcmRcIixcblxuICAvKipcbiAgICogQWR2YW5jZWQgdGllcjogYW4gODE5Mi1jaGFyYWN0ZXIgdmFsdWUgbGltaXQuXG4gICAqL1xuICBBRFZBTkNFRCA9IFwiYWR2YW5jZWRcIixcbn1cblxuY29uc3QgTUFOSUZFU1RfVkFMVUVfTElNSVQ6IHsgW3RpZXI6IHN0cmluZ106IG51bWJlciB9ID0ge1xuICBbQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0VGllci5TVEFOREFSRF06IDQwOTYsXG4gIFtBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3RUaWVyLkFEVkFOQ0VEXTogODE5Mixcbn07XG5cbi8qKlxuICogVGhlIGVuY29kZWQgc3RhZ2UgY29uZmlndXJhdGlvbiBmb3IgdGhlIHJlYWRlciByb2xlJ3MgYHN0czpFeHRlcm5hbElkYC5cbiAqXG4gKiBLZWVwZXIgaXMgYSB0aGlyZC1wYXJ0eSBjb25zdW1lciBvZiB0aGUgcmVhZGVyIHJvbGUsIHNvIHRoZSB0cnVzdCBpcyBhXG4gKiBjb25mdXNlZC1kZXB1dHkgc3VyZmFjZTogYW4gYWNjb3VudCBwcmluY2lwYWwgcmVzdHJpY3RlZCBvbmx5IGJ5XG4gKiBgYXdzOlByaW5jaXBhbEFybmAgYWRtaXRzIGFueSByb2xlIGluIHRoYXQgYWNjb3VudCBhYmxlIHRvIHNhdGlzZnkgdGhlXG4gKiBjb25kaXRpb24uIFRoZSBleHRlcm5hbCBpZCBpcyB0aGUgdG9rZW4gS2VlcGVyJ3MgcnVudGltZSBtdXN0IHByZXNlbnQsIGFuZCBpdFxuICogaXMgY29tbWl0dGVkIGluIGBjZGsva2VlcGVyLXJlYWRlci10cnVzdC5qc29uYCByYXRoZXIgdGhhbiByZWFkIGZyb20gYW5cbiAqIG9wZXJhdG9yIGVudmlyb25tZW50IHZhcmlhYmxlLCBiZWNhdXNlIHRoZSBkZXBsb3ltZW50IGNvbnRyYWN0IGlzIHRoZSBvbmUgcGxhY2VcbiAqIGEgdHJ1c3QgZGVjaXNpb24gYmVsb25ncyAoVEhFLTM3ODAgcm93IDAxKS5cbiAqL1xuaW50ZXJmYWNlIEtlZXBlclJlYWRlclRydXN0Q29uZmlnIHtcbiAgcmVhZG9ubHkgc2NoZW1hVmVyc2lvbjogbnVtYmVyO1xuICByZWFkb25seSBjb250cmFjdDogc3RyaW5nO1xuICByZWFkb25seSBleHRlcm5hbElkUGF0dGVybjogc3RyaW5nO1xuICByZWFkb25seSBzdGFnZXM6IHsgW3N0YWdlOiBzdHJpbmddOiB7IHJlYWRvbmx5IGV4dGVybmFsSWQ6IHN0cmluZyB9IH07XG59XG5cbmNvbnN0IEtFRVBFUl9SRUFERVJfVFJVU1RfQ09OVFJBQ1QgPSBcImFwcHRoZW9yeV9rZWVwZXJfcmVhZGVyX3RydXN0LnYxXCI7XG5jb25zdCBLRUVQRVJfUkVBREVSX1RSVVNUX1BBVEggPSBqb2luKF9fZGlybmFtZSwgXCIuLlwiLCBcImtlZXBlci1yZWFkZXItdHJ1c3QuanNvblwiKTtcblxubGV0IGNhY2hlZEtlZXBlclJlYWRlclRydXN0OiBLZWVwZXJSZWFkZXJUcnVzdENvbmZpZyB8IHVuZGVmaW5lZDtcblxuZnVuY3Rpb24ga2VlcGVyUmVhZGVyVHJ1c3Qoc3RhZ2U6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNhY2hlZEtlZXBlclJlYWRlclRydXN0ID8/PSBKU09OLnBhcnNlKFxuICAgIHJlYWRGaWxlU3luYyhLRUVQRVJfUkVBREVSX1RSVVNUX1BBVEgsIFwidXRmOFwiKSxcbiAgKSBhcyBLZWVwZXJSZWFkZXJUcnVzdENvbmZpZztcbiAgY29uc3QgY29uZmlnID0gY2FjaGVkS2VlcGVyUmVhZGVyVHJ1c3Q7XG4gIGlmIChjb25maWcuc2NoZW1hVmVyc2lvbiAhPT0gMSB8fCBjb25maWcuY29udHJhY3QgIT09IEtFRVBFUl9SRUFERVJfVFJVU1RfQ09OVFJBQ1QpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSByZXF1aXJlcyB0aGUgZW5jb2RlZCAke0tFRVBFUl9SRUFERVJfVFJVU1RfQ09OVFJBQ1R9IGNvbmZpZ3VyYXRpb247ICR7S0VFUEVSX1JFQURFUl9UUlVTVF9QQVRIfSBkZWNsYXJlcyBjb250cmFjdCAke0pTT04uc3RyaW5naWZ5KGNvbmZpZy5jb250cmFjdCl9IGF0IHNjaGVtYVZlcnNpb24gJHtjb25maWcuc2NoZW1hVmVyc2lvbn1gLFxuICAgICk7XG4gIH1cbiAgY29uc3QgZW50cnkgPSBjb25maWcuc3RhZ2VzW3N0YWdlXTtcbiAgaWYgKGVudHJ5ID09PSB1bmRlZmluZWQpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSBoYXMgbm8gZW5jb2RlZCByZWFkZXIgZXh0ZXJuYWwgaWQgZm9yIHN0YWdlICR7SlNPTi5zdHJpbmdpZnkoc3RhZ2UpfTsgYWRkIGl0IHRvICR7S0VFUEVSX1JFQURFUl9UUlVTVF9QQVRIfSBhbmQgY29vcmRpbmF0ZSB0aGUgdmFsdWUgd2l0aCB0aGUgS2VlcGVyIGRlcGxveW1lbnQgdGhhdCBhc3N1bWVzIHRoaXMgcm9sZS4gQSB0cnVzdCB3aXRob3V0IGFuIGV4dGVybmFsIGlkIGFkbWl0cyBhbnkgcm9sZSBpbiB0aGUgcmVhZGVyIGFjY291bnQgdGhhdCBzYXRpc2ZpZXMgYXdzOlByaW5jaXBhbEFybmAsXG4gICAgKTtcbiAgfVxuICBjb25zdCBwYXR0ZXJuID0gbmV3IFJlZ0V4cChjb25maWcuZXh0ZXJuYWxJZFBhdHRlcm4pO1xuICBpZiAoIXBhdHRlcm4udGVzdChlbnRyeS5leHRlcm5hbElkKSkge1xuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5IGVuY29kZWQgZXh0ZXJuYWwgaWQgZm9yIHN0YWdlICR7SlNPTi5zdHJpbmdpZnkoc3RhZ2UpfSBkb2VzIG5vdCBtYXRjaCB0aGUgY29uZmlndXJlZCBwYXR0ZXJuOyBzdHM6RXh0ZXJuYWxJZCB2YWx1ZXMgYXJlIDItMTIyIGNoYXJhY3RlcnMgb2YgW0EtWmEtejAtOV8rPSwuQDotXWAsXG4gICAgKTtcbiAgfVxuICByZXR1cm4gZW50cnkuZXh0ZXJuYWxJZDtcbn1cblxuLyoqXG4gKiBQcm9wZXJ0aWVzIGZvciBhbiBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eWAuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eVByb3BzIHtcbiAgLyoqXG4gICAqIFRoZSBuYW1pbmcgY29udGV4dC4gSXRzIGFwcCwgc3RhZ2UgYW5kIGxvZy1zb3VyY2UgcHJlZml4IGJpbmQgZXZlcnkgcnVsZS5cbiAgICovXG4gIHJlYWRvbmx5IG5hbWluZ0NvbnRleHQ6IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQ7XG5cbiAgLyoqXG4gICAqIFRoZSBwcmluY2lwYWwgYWxsb3dlZCB0byBhc3N1bWUgdGhlIHJlYWRlciByb2xlOiBLZWVwZXIncyBydW50aW1lIHJvbGUgQVJOLlxuICAgKi9cbiAgcmVhZG9ubHkgcmVhZGVyUHJpbmNpcGFsQXJuOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBjb25zdW1lcidzIGluY2x1ZGUgYW5kIGV4Y2x1ZGUgc2VsZWN0b3JzLlxuICAgKi9cbiAgcmVhZG9ubHkgcnVsZXM6IEFwcFRoZW9yeVZpc2liaWxpdHlSdWxlcztcblxuICAvKipcbiAgICogRXhwbGljaXQgbG9naWNhbCBzb3VyY2VzLiBXaGVuIG9taXR0ZWQgdGhlIHN0YWNrJ3MgZGVjbGFyZWQgbG9nIGdyb3VwcyBhcmVcbiAgICogZGlzY292ZXJlZCBhdCBzeW50aGVzaXMuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgc291cmNlcz86IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBUaGUgU1NNIHBhcmFtZXRlciB0aWVyIG9mIHRoZSBtYW5pZmVzdC5cbiAgICogQGRlZmF1bHQgQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0VGllci5TVEFOREFSRFxuICAgKi9cbiAgcmVhZG9ubHkgbWFuaWZlc3RUaWVyPzogQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0VGllcjtcblxuICAvKipcbiAgICogVGhlIGBzdHM6RXh0ZXJuYWxJZGAgS2VlcGVyJ3MgcnVudGltZSBtdXN0IHByZXNlbnQgd2hlbiBpdCBhc3N1bWVzIHRoZSByZWFkZXJcbiAgICogcm9sZS4gT21pdCBpdCB0byB1c2UgdGhlIHZhbHVlIGVuY29kZWQgZm9yIHRoaXMgbmFtaW5nIGNvbnRleHQncyBzdGFnZSBpblxuICAgKiBgY2RrL2tlZXBlci1yZWFkZXItdHJ1c3QuanNvbmA7IGEgc3RhZ2Ugd2l0aCBubyBlbmNvZGVkIHZhbHVlIGZhaWxzIHN5bnRoZXNpcy5cbiAgICogQGRlZmF1bHQgdGhlIGVuY29kZWQgdmFsdWUgZm9yIGBuYW1pbmdDb250ZXh0LnN0YWdlYFxuICAgKi9cbiAgcmVhZG9ubHkgcmVhZGVyRXh0ZXJuYWxJZD86IHN0cmluZztcbn1cblxuLyoqXG4gKiBUaGUgcmVhZGVyIHJvbGUsIGNvbXBpbGVkIHBvbGljeSBhbmQgbWFuaWZlc3QgYSBjb25zdW1lciBzaGFyZXMgd2l0aCBLZWVwZXIuXG4gKlxuICogQ3JlYXRlIHRoaXMgY29uc3RydWN0IG9ubHkgd2hlbiB0aGUgY29uc3VtZXIgcGFzc2VzIGEgcmVhZGVyIHByaW5jaXBhbCBhbmRcbiAqIHJ1bGVzOyB3aXRoIG5vIHZpc2liaWxpdHkgYmxvY2sgbm8gcm9sZSwgcG9saWN5IG9yIG1hbmlmZXN0IGlzIGNyZWF0ZWQuXG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5IGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqXG4gICAqIFRoZSByZWFkZXIgcm9sZSBLZWVwZXIgYXNzdW1lcy5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSByZWFkZXJSb2xlOiBpYW0uUm9sZTtcblxuICAvKipcbiAgICogVGhlIFNTTSBwYXJhbWV0ZXIgaG9sZGluZyB0aGUgbWFuaWZlc3QuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgbWFuaWZlc3RQYXJhbWV0ZXI6IHNzbS5TdHJpbmdQYXJhbWV0ZXI7XG5cbiAgcHJpdmF0ZSByZWFkb25seSBwcmV2aWV3UHJvdmlkZXI6ICgpID0+IEFwcFRoZW9yeVZpc2liaWxpdHlQcmV2aWV3O1xuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5UHJvcHMpIHtcbiAgICBzdXBlcihzY29wZSwgaWQpO1xuXG4gICAgY29uc3QgY29udGV4dCA9IHByb3BzLm5hbWluZ0NvbnRleHQ7XG4gICAgY29uc3QgcnVsZXMgPSBwcm9wcy5ydWxlcztcblxuICAgIC8vIFZhbGlkYXRlIHRoZSBzZWxlY3RvcnMgYW5kIGZhaWwgc3ludGhlc2lzIGJlZm9yZSBjcmVhdGluZyBhbnl0aGluZy5cbiAgICBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy52aXNpYmlsaXR5UHJldmlldyhjb250ZXh0LnZhbHVlcygpLCBydWxlcywgW10pO1xuXG4gICAgY29uc3QgcG9saWN5SnNvbiA9IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLmNvbXBpbGVWaXNpYmlsaXR5UG9saWN5SnNvbihjb250ZXh0LnZhbHVlcygpLCBydWxlcyk7XG4gICAgY29uc3QgZG9jdW1lbnQgPSBpYW0uUG9saWN5RG9jdW1lbnQuZnJvbUpzb24oSlNPTi5wYXJzZShwb2xpY3lKc29uKSBhcyB7IFtrZXk6IHN0cmluZ106IHVua25vd24gfSk7XG4gICAgY29uc3QgcmVhZGVyQWNjb3VudCA9IHJlYWRlckFjY291bnRGcm9tQXJuKHByb3BzLnJlYWRlclByaW5jaXBhbEFybik7XG4gICAgY29uc3QgcmVhZGVyRXh0ZXJuYWxJZCA9IHJlcXVpcmVFeHRlcm5hbElkKFxuICAgICAgcHJvcHMucmVhZGVyRXh0ZXJuYWxJZCA/PyBrZWVwZXJSZWFkZXJUcnVzdChjb250ZXh0LnN0YWdlKSxcbiAgICAgIGNvbnRleHQuc3RhZ2UsXG4gICAgKTtcblxuICAgIHRoaXMucmVhZGVyUm9sZSA9IG5ldyBpYW0uUm9sZSh0aGlzLCBcIlJlYWRlclJvbGVcIiwge1xuICAgICAgcm9sZU5hbWU6IGNvbnRleHQucGh5c2ljYWxOYW1lKFwiaWFtX3JvbGVcIiwgXCJrZWVwZXItcmVhZGVyXCIpLm5hbWUsXG4gICAgICAvLyByMyAoY29udHJhY3Qgc2VjdGlvbiA2KTogbmFtZSB0aGUgcmVhZGVyJ3MgYWNjb3VudCBhcyB0aGUgcHJpbmNpcGFsIGFuZFxuICAgICAgLy8gcmVzdHJpY3QgaXQgd2l0aCBgYXdzOlByaW5jaXBhbEFybmAuIEFXUyByZXdyaXRlcyBhIHJvbGUgQVJOIGluIGEgdHJ1c3RcbiAgICAgIC8vIFByaW5jaXBhbCB0byB0aGUgcm9sZSdzIHVuaXF1ZSBJRCwgc28gYSBkaXJlY3Qgcm9sZS1BUk4gcHJpbmNpcGFsIGJyZWFrc1xuICAgICAgLy8gd2hlbiBLZWVwZXIgZGVsZXRlcyBhbmQgcmVjcmVhdGVzIGl0cyByb2xlLiBUaGUgY29uZGl0aW9uIGtleSBpcyBub3RcbiAgICAgIC8vIHJld3JpdHRlbiwgc28gdGhlIHRydXN0IHN1cnZpdmVzIHRoYXQgY3ljbGUgYW5kIGRlcGxveXMgYmVmb3JlIEtlZXBlcidzXG4gICAgICAvLyByb2xlIGV4aXN0cy5cbiAgICAgIGFzc3VtZWRCeTogbmV3IFJlYWRlclJvbGVQcmluY2lwYWwocmVhZGVyQWNjb3VudCwgcHJvcHMucmVhZGVyUHJpbmNpcGFsQXJuLCByZWFkZXJFeHRlcm5hbElkKSxcbiAgICAgIGRlc2NyaXB0aW9uOiBgS2VlcGVyIHJlYWRlciByb2xlIGZvciAke2NvbnRleHQuYXBwfS8ke2NvbnRleHQuc3RhZ2V9YCxcbiAgICAgIGlubGluZVBvbGljaWVzOiB7IFZpc2liaWxpdHk6IGRvY3VtZW50IH0sXG4gICAgfSk7XG4gICAgLy8gQ29udHJhY3Qgc2VjdGlvbiAxMS40OiBkZWNsYXJlIHRoZSByZXNvdXJjZSBjYXJyeWluZyB0aGUgY29tcG9zZWQgbmFtZS5cbiAgICBjb250ZXh0LmRlY2xhcmVOYW1lKFwiaWFtX3JvbGVcIiwgXCJrZWVwZXItcmVhZGVyXCIsIHRoaXMucmVhZGVyUm9sZSk7XG5cbiAgICBjb25zdCBtZW1vOiB7IHNvdXJjZXM/OiBzdHJpbmdbXTsgcHJldmlldz86IEFwcFRoZW9yeVZpc2liaWxpdHlQcmV2aWV3OyBtYW5pZmVzdD86IEFwcFRoZW9yeVZpc2liaWxpdHlNYW5pZmVzdCB9ID0ge307XG4gICAgY29uc3Qgc291cmNlc1Byb3ZpZGVyID0gKCk6IHN0cmluZ1tdID0+IChtZW1vLnNvdXJjZXMgPz89IHByb3BzLnNvdXJjZXMgPz8gZGlzY292ZXJTb3VyY2VzKHRoaXMsIGNvbnRleHQpKTtcbiAgICB0aGlzLnByZXZpZXdQcm92aWRlciA9ICgpID0+IHtcbiAgICAgIGlmICghbWVtby5wcmV2aWV3KSB7XG4gICAgICAgIG1lbW8ucHJldmlldyA9IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLnZpc2liaWxpdHlQcmV2aWV3KGNvbnRleHQudmFsdWVzKCksIHJ1bGVzLCBzb3VyY2VzUHJvdmlkZXIoKSk7XG4gICAgICB9XG4gICAgICByZXR1cm4gbWVtby5wcmV2aWV3O1xuICAgIH07XG4gICAgLy8gVGhlIG1hbmlmZXN0IGlzIHRoZSBwdWJsaXNoZWQgaGFsZiBvZiB0aGUgcHJldmlldyBwbHVzIHRoZSB0ZW5hbnRcbiAgICAvLyBhdHRyaWJ1dGlvbjogaXQgaXMgYXNzZW1ibGVkIGJ5IHRoZSBuYW1pbmcgc3VyZmFjZSBmcm9tIHRoZSBzYW1lIGNvbnRleHRcbiAgICAvLyB2YWx1ZXMgdGhhdCBuYW1lIHRoZSByZWFkZXIgcG9saWN5LCBzbyB0aGUgbWFuaWZlc3QgYSByZWFkZXIgZmV0Y2hlcyBhbmRcbiAgICAvLyB0aGUgcHJlZml4IGl0cyBwb2xpY3kgZ3JhbnRzIGNhbiBuZXZlciBkaXNhZ3JlZS5cbiAgICBjb25zdCBtYW5pZmVzdFByb3ZpZGVyID0gKCk6IEFwcFRoZW9yeVZpc2liaWxpdHlNYW5pZmVzdCA9PlxuICAgICAgKG1lbW8ubWFuaWZlc3QgPz89IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLnZpc2liaWxpdHlNYW5pZmVzdChjb250ZXh0LnZhbHVlcygpLCBydWxlcywgc291cmNlc1Byb3ZpZGVyKCkpKTtcblxuICAgIEFzcGVjdHMub2YoU3RhY2sub2YodGhpcykpLmFkZChcbiAgICAgIG5ldyBWaXNpYmlsaXR5UHJldmlld0Fubm90YXRpb24odGhpcywgKCkgPT4ge1xuICAgICAgICBjb25zdCBwcmV2aWV3ID0gdGhpcy5wcmV2aWV3UHJvdmlkZXIoKTtcbiAgICAgICAgcmV0dXJuIFtcbiAgICAgICAgICBgQXBwVGhlb3J5IGtlZXBlciB2aXNpYmlsaXR5IHByZXZpZXcgZm9yICR7Y29udGV4dC5hcHB9LyR7Y29udGV4dC5zdGFnZX06YCxcbiAgICAgICAgICBKU09OLnN0cmluZ2lmeSh7XG4gICAgICAgICAgICBydWxlX3ZlcnNpb246IHByZXZpZXcucnVsZVZlcnNpb24sXG4gICAgICAgICAgICBtYXRjaGVkX25vdzogcHJldmlldy5tYXRjaGVkTm93LFxuICAgICAgICAgICAgbm90X21hdGNoZWRfbm93OiBwcmV2aWV3Lm5vdE1hdGNoZWROb3csXG4gICAgICAgICAgICBmdXR1cmU6IHsgaW5jbHVkZTogcHJldmlldy5mdXR1cmUuaW5jbHVkZSA/PyBbXSwgZXhjbHVkZTogcHJldmlldy5mdXR1cmUuZXhjbHVkZSA/PyBbXSB9LFxuICAgICAgICAgIH0pLFxuICAgICAgICBdLmpvaW4oXCIgXCIpO1xuICAgICAgfSksXG4gICAgKTtcblxuICAgIGNvbnN0IHRpZXIgPSBwcm9wcy5tYW5pZmVzdFRpZXIgPz8gQXBwVGhlb3J5VmlzaWJpbGl0eU1hbmlmZXN0VGllci5TVEFOREFSRDtcbiAgICBjb25zdCBsaW1pdCA9IE1BTklGRVNUX1ZBTFVFX0xJTUlUW3RpZXJdO1xuICAgIGNvbnN0IHBhcmFtZXRlck5hbWUgPSBtYW5pZmVzdFBhcmFtZXRlck5hbWUoY29udGV4dCk7XG4gICAgdGhpcy5tYW5pZmVzdFBhcmFtZXRlciA9IG5ldyBzc20uU3RyaW5nUGFyYW1ldGVyKHRoaXMsIFwiTWFuaWZlc3RQYXJhbWV0ZXJcIiwge1xuICAgICAgcGFyYW1ldGVyTmFtZSxcbiAgICAgIHRpZXI6IHRpZXIgPT09IEFwcFRoZW9yeVZpc2liaWxpdHlNYW5pZmVzdFRpZXIuQURWQU5DRUQgPyBzc20uUGFyYW1ldGVyVGllci5BRFZBTkNFRCA6IHNzbS5QYXJhbWV0ZXJUaWVyLlNUQU5EQVJELFxuICAgICAgc3RyaW5nVmFsdWU6IExhenkuc3RyaW5nKHtcbiAgICAgICAgcHJvZHVjZTogKCkgPT4ge1xuICAgICAgICAgIGNvbnN0IGpzb24gPSBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy5tYW5pZmVzdEpzb24obWFuaWZlc3RQcm92aWRlcigpKTtcbiAgICAgICAgICBpZiAoanNvbi5sZW5ndGggPiBsaW1pdCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgICBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSBtYW5pZmVzdCBpcyAke2pzb24ubGVuZ3RofSBjaGFyYWN0ZXJzLCBvdmVyIHRoZSAke3RpZXJ9IFNTTSBwYXJhbWV0ZXIgdmFsdWUgbGltaXQgb2YgJHtsaW1pdH07IHJlZHVjZSB0aGUgcnVsZSBzZXQgb3IgdXNlIHRoZSBhZHZhbmNlZCB0aWVyYCxcbiAgICAgICAgICAgICk7XG4gICAgICAgICAgfVxuICAgICAgICAgIHJldHVybiBqc29uO1xuICAgICAgICB9LFxuICAgICAgfSksXG4gICAgfSk7XG4gICAgLy8gQ29udHJhY3Qgc2VjdGlvbiAxMS40OiB0aGUgbWFuaWZlc3QgcGFyYW1ldGVyJ3MgbmFtZSBpcyB0aGUgZml4ZWQgc2VjdGlvblxuICAgIC8vIDYgcGF0aCwgbm90IGEgZGVyaXZlZCBvbmUsIHNvIGl0IGRlY2xhcmVzIHRocm91Z2ggdGhlIGZpeGVkLW5hbWUgcGF0aCBhbmRcbiAgICAvLyB0aGUgYXJ0aWZhY3QgY2FycmllcyBpdC4gVHdvIHZpc2liaWxpdHkgY29uc3RydWN0cyBpbiBvbmUgY29udGV4dCB3b3VsZFxuICAgIC8vIG90aGVyd2lzZSBjb250ZW5kIGZvciBvbmUgcGFyYW1ldGVyIHdpdGggbm8gc3ludGgtdGltZSBzaWduLlxuICAgIGNvbnRleHQuZGVjbGFyZUZpeGVkTmFtZShcInNzbV9wYXJhbWV0ZXJcIiwgcGFyYW1ldGVyTmFtZSwgdGhpcy5tYW5pZmVzdFBhcmFtZXRlcik7XG4gIH1cblxuICAvKipcbiAgICogVGhlIHN5bnRoLXRpbWUgcHJldmlldywgaW5jbHVkaW5nIHRoZSBzb3VyY2VzIHRoZSBydWxlcyBkbyBub3QgbWF0Y2ggeWV0LlxuICAgKi9cbiAgcHVibGljIHByZXZpZXcoKTogQXBwVGhlb3J5VmlzaWJpbGl0eVByZXZpZXcge1xuICAgIHJldHVybiB0aGlzLnByZXZpZXdQcm92aWRlcigpO1xuICB9XG59XG5cbi8qKlxuICogUmVuZGVyIHRoZSB2aXNpYmlsaXR5IHByZXZpZXcgYXMgYSBjb25jcmV0ZSBpbmZvIGFubm90YXRpb24gb25jZSB0aGVcbiAqIGNvbnN0cnVjdCB0cmVlIGlzIGNvbXBsZXRlLiBBbm5vdGF0aW9ucyBhcmUgbm90IHJlc29sdmVkIGxpa2UgdGVtcGxhdGVcbiAqIHRva2Vucywgc28gYSBgTGF6eS5zdHJpbmdgIHByaW50cyBgJHtUb2tlblsuLi5dfWAuIFRoZSBhc3BlY3QgY29tcHV0ZXMgdGhlXG4gKiBwcmV2aWV3IGF0IHN5bnRoZXNpcyBhbmQgYWRkcyB0aGUgcmVuZGVyZWQgdGV4dCBpbnN0ZWFkLlxuICovXG5jbGFzcyBWaXNpYmlsaXR5UHJldmlld0Fubm90YXRpb24gaW1wbGVtZW50cyBJQXNwZWN0IHtcbiAgcHJpdmF0ZSBlbWl0dGVkID0gZmFsc2U7XG5cbiAgY29uc3RydWN0b3IocHJpdmF0ZSByZWFkb25seSBvd25lcjogQ29uc3RydWN0LCBwcml2YXRlIHJlYWRvbmx5IHJlbmRlcjogKCkgPT4gc3RyaW5nKSB7fVxuXG4gIHB1YmxpYyB2aXNpdChfbm9kZTogSUNvbnN0cnVjdCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmVtaXR0ZWQpIHJldHVybjtcbiAgICB0aGlzLmVtaXR0ZWQgPSB0cnVlO1xuICAgIEFubm90YXRpb25zLm9mKHRoaXMub3duZXIpLmFkZEluZm8odGhpcy5yZW5kZXIoKSk7XG4gIH1cbn1cblxuLyoqXG4gKiBUaGUgcmVhZGVyLXJvbGUgdHJ1c3QgcHJpbmNpcGFsOiB0aGUgcmVhZGVyIGFjY291bnQgYXMgYFByaW5jaXBhbGAsIHJlc3RyaWN0ZWRcbiAqIHdpdGggYW4gYGF3czpQcmluY2lwYWxBcm5gIGNvbmRpdGlvbiBvbiBLZWVwZXIncyByb2xlIEFSTi4gTmFtaW5nIHRoZSBhY2NvdW50XG4gKiByYXRoZXIgdGhhbiB0aGUgcm9sZSBBUk4ga2VlcHMgdGhlIHRydXN0IHZhbGlkIGFjcm9zcyBhIGRlbGV0ZS1hbmQtcmVjcmVhdGUgb2ZcbiAqIEtlZXBlcidzIHJvbGUsIGJlY2F1c2UgQVdTIGNvbnZlcnRzIGEgcm9sZSBBUk4gaW4gYSB0cnVzdCBgUHJpbmNpcGFsYCB0byB0aGVcbiAqIHJvbGUncyB1bmlxdWUgSUQgYnV0IGRvZXMgbm90IGNvbnZlcnQgY29uZGl0aW9uLWtleSBBUk5zLlxuICovXG5jbGFzcyBSZWFkZXJSb2xlUHJpbmNpcGFsIGltcGxlbWVudHMgaWFtLklBc3N1bWVSb2xlUHJpbmNpcGFsIHtcbiAgcHVibGljIHJlYWRvbmx5IGdyYW50UHJpbmNpcGFsOiBpYW0uSVByaW5jaXBhbCA9IHRoaXM7XG4gIHB1YmxpYyByZWFkb25seSBhc3N1bWVSb2xlQWN0aW9uID0gXCJzdHM6QXNzdW1lUm9sZVwiO1xuICBwdWJsaWMgcmVhZG9ubHkgcHJpbmNpcGFsQWNjb3VudDogc3RyaW5nO1xuICBwcml2YXRlIHJlYWRvbmx5IGRlbGVnYXRlOiBpYW0uQXJuUHJpbmNpcGFsO1xuXG4gIGNvbnN0cnVjdG9yKFxuICAgIGFjY291bnQ6IHN0cmluZyxcbiAgICBwcml2YXRlIHJlYWRvbmx5IHByaW5jaXBhbEFybjogc3RyaW5nLFxuICAgIHByaXZhdGUgcmVhZG9ubHkgZXh0ZXJuYWxJZDogc3RyaW5nLFxuICApIHtcbiAgICB0aGlzLnByaW5jaXBhbEFjY291bnQgPSBhY2NvdW50O1xuICAgIC8vIFRoZSBsaXRlcmFsIGBhcm46YXdzOmlhbTo6e2FjY291bnR9OnJvb3RgIG1hdGNoZXMgdGhlIGNvbnRyYWN0J3NcbiAgICAvLyBgUHJpbmNpcGFsOiB7XCJBV1NcIjogLi4ufWAgc2hhcGUgcmF0aGVyIHRoYW4gYSBwYXJ0aXRpb24gdG9rZW4uXG4gICAgdGhpcy5kZWxlZ2F0ZSA9IG5ldyBpYW0uQXJuUHJpbmNpcGFsKGBhcm46YXdzOmlhbTo6JHthY2NvdW50fTpyb290YCk7XG4gIH1cblxuICBwdWJsaWMgZ2V0IHBvbGljeUZyYWdtZW50KCk6IGlhbS5QcmluY2lwYWxQb2xpY3lGcmFnbWVudCB7XG4gICAgcmV0dXJuIHRoaXMuZGVsZWdhdGUucG9saWN5RnJhZ21lbnQ7XG4gIH1cblxuICBwdWJsaWMgYWRkVG9Qb2xpY3koc3RhdGVtZW50OiBpYW0uUG9saWN5U3RhdGVtZW50KTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMuZGVsZWdhdGUuYWRkVG9Qb2xpY3koc3RhdGVtZW50KTtcbiAgfVxuXG4gIHB1YmxpYyBhZGRUb1ByaW5jaXBhbFBvbGljeShzdGF0ZW1lbnQ6IGlhbS5Qb2xpY3lTdGF0ZW1lbnQpOiBpYW0uQWRkVG9QcmluY2lwYWxQb2xpY3lSZXN1bHQge1xuICAgIHJldHVybiB0aGlzLmRlbGVnYXRlLmFkZFRvUHJpbmNpcGFsUG9saWN5KHN0YXRlbWVudCk7XG4gIH1cblxuICBwdWJsaWMgYWRkVG9Bc3N1bWVSb2xlUG9saWN5KGRvY3VtZW50OiBpYW0uUG9saWN5RG9jdW1lbnQpOiB2b2lkIHtcbiAgICBkb2N1bWVudC5hZGRTdGF0ZW1lbnRzKFxuICAgICAgbmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICBhY3Rpb25zOiBbdGhpcy5hc3N1bWVSb2xlQWN0aW9uXSxcbiAgICAgICAgcHJpbmNpcGFsczogW3RoaXMuZGVsZWdhdGVdLFxuICAgICAgICAvLyBUaGUgZXh0ZXJuYWwgaWQgaXMgd2hhdCBtYWtlcyB0aGlzIHRydXN0IGEgZ3JhbnQgdG8gS2VlcGVyIHJhdGhlciB0aGFuXG4gICAgICAgIC8vIHRvIHRoZSByZWFkZXIgYWNjb3VudDogYEFybkVxdWFsc2Agb24gYGF3czpQcmluY2lwYWxBcm5gIGFsb25lIGFkbWl0c1xuICAgICAgICAvLyBhbnkgcm9sZSBpbiB0aGF0IGFjY291bnQgc2F0aXNmeWluZyB0aGUgY29uZGl0aW9uLCB3aGljaCBpcyB0aGVcbiAgICAgICAgLy8gY29uZnVzZWQtZGVwdXR5IHNoYXBlIHRoZSBleHRlcm5hbCBpZCBleGlzdHMgdG8gcmVtb3ZlLlxuICAgICAgICBjb25kaXRpb25zOiB7XG4gICAgICAgICAgQXJuRXF1YWxzOiB7IFwiYXdzOlByaW5jaXBhbEFyblwiOiB0aGlzLnByaW5jaXBhbEFybiB9LFxuICAgICAgICAgIFN0cmluZ0VxdWFsczogeyBcInN0czpFeHRlcm5hbElkXCI6IHRoaXMuZXh0ZXJuYWxJZCB9LFxuICAgICAgICB9LFxuICAgICAgfSksXG4gICAgKTtcbiAgfVxufVxuXG5jb25zdCBSRUFERVJfUFJJTkNJUEFMX0FSTl9SRSA9IC9eYXJuOmF3czppYW06OihbMC05XXsxMn0pOnJvbGVcXC8uKyQvO1xuY29uc3QgUkVBREVSX0VYVEVSTkFMX0lEX1JFID0gL15bQS1aYS16MC05Xys9LC5AOi1dezIsMTIyfSQvO1xuXG4vKipcbiAqIFZhbGlkYXRlIGEgY2FsbGVyLXN1cHBsaWVkIGV4dGVybmFsIGlkLiBTVFMgYWNjZXB0cyAyLTEyMiBjaGFyYWN0ZXJzIG9mXG4gKiBgW0EtWmEtejAtOV8rPSwuQDotXWAsIHNvIGEgdmFsdWUgb3V0c2lkZSB0aGF0IHNldCBpcyBzaWxlbnRseSB1bnVzYWJsZSBhdCBydW5cbiAqIHRpbWUgYW5kIGhhcyB0byBiZSByZWZ1c2VkIGF0IHN5bnRoZXNpcyBpbnN0ZWFkLlxuICovXG5mdW5jdGlvbiByZXF1aXJlRXh0ZXJuYWxJZChleHRlcm5hbElkOiBzdHJpbmcsIHN0YWdlOiBzdHJpbmcpOiBzdHJpbmcge1xuICBpZiAoIVJFQURFUl9FWFRFUk5BTF9JRF9SRS50ZXN0KGV4dGVybmFsSWQpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHkgcmVhZGVyRXh0ZXJuYWxJZCBmb3Igc3RhZ2UgJHtKU09OLnN0cmluZ2lmeShzdGFnZSl9IG11c3QgYmUgMi0xMjIgY2hhcmFjdGVycyBvZiBbQS1aYS16MC05Xys9LC5AOi1dOyBzdHM6RXh0ZXJuYWxJZCBpcyBjb21wYXJlZCBhcyBhIGxpdGVyYWwsIHNvIGEgdmFsdWUgb3V0c2lkZSB0aGF0IHNldCBuZXZlciBtYXRjaGVzYCxcbiAgICApO1xuICB9XG4gIHJldHVybiBleHRlcm5hbElkO1xufVxuXG4vKipcbiAqIFBhcnNlIHRoZSByZWFkZXIgYWNjb3VudCBmcm9tIEtlZXBlcidzIHJ1bnRpbWUgcm9sZSBBUk4uIFRoZSB0cnVzdCBwb2xpY3lcbiAqIG5lZWRzIHRoZSBhY2NvdW50IGFzIGl0cyBwcmluY2lwYWwsIGFuZCBhbiB1bnJlc29sdmVkIHRva2VuIG9yIGEgbWFsZm9ybWVkXG4gKiBBUk4gY2Fubm90IGJlIHZhbGlkYXRlZCBhdCBzeW50aGVzaXMuXG4gKi9cbmZ1bmN0aW9uIHJlYWRlckFjY291bnRGcm9tQXJuKGFybjogc3RyaW5nKTogc3RyaW5nIHtcbiAgaWYgKFRva2VuLmlzVW5yZXNvbHZlZChhcm4pKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgXCJBcHBUaGVvcnlLZWVwZXJWaXNpYmlsaXR5IHJlcXVpcmVzIGEgcmVzb2x2ZWQgcmVhZGVyUHJpbmNpcGFsQXJuOyB0aGUgcmVhZGVyIGFjY291bnQgaXMgcGFyc2VkIGZyb20gaXQgYW5kIGFuIHVucmVzb2x2ZWQgdG9rZW4gY2Fubm90IGJlIHZhbGlkYXRlZCBhdCBzeW50aGVzaXNcIixcbiAgICApO1xuICB9XG4gIC8vIFRoZSByZWFkZXIgdHJ1c3QgcmVzdHJpY3RzIHRoZSBhY2NvdW50IHByaW5jaXBhbCB3aXRoIGBBcm5FcXVhbHNgIG9uXG4gIC8vIGBhd3M6UHJpbmNpcGFsQXJuYDsgYEFybkVxdWFsc2AgbWF0Y2hlcyBgKmAgYW5kIGA/YCwgc28gYSB3aWxkY2FyZCB3b3VsZFxuICAvLyBhZG1pdCBldmVyeSByb2xlIHRoZSBwYXR0ZXJuIG1hdGNoZXMgKEZBQy0xMzEyLVIxLTEpLlxuICBpZiAoYXJuLmluY2x1ZGVzKFwiKlwiKSB8fCBhcm4uaW5jbHVkZXMoXCI/XCIpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeUtlZXBlclZpc2liaWxpdHkgcmVhZGVyUHJpbmNpcGFsQXJuIG11c3Qgbm90IGNvbnRhaW4gYSB3aWxkY2FyZCAoZ290ICR7SlNPTi5zdHJpbmdpZnkoYXJuKX0pOyB0aGUgcmVhZGVyIHRydXN0IHVzZXMgQXJuRXF1YWxzIG9uIGF3czpQcmluY2lwYWxBcm4sIHdoaWNoIG1hdGNoZXMgd2lsZGNhcmRzIGFuZCB3b3VsZCBhZG1pdCBldmVyeSByb2xlIHRoZSBwYXR0ZXJuIG1hdGNoZXNgLFxuICAgICk7XG4gIH1cbiAgY29uc3QgbWF0Y2ggPSBSRUFERVJfUFJJTkNJUEFMX0FSTl9SRS5leGVjKGFybik7XG4gIGlmICghbWF0Y2gpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5S2VlcGVyVmlzaWJpbGl0eSByZWFkZXJQcmluY2lwYWxBcm4gbXVzdCBiZSBhbiBhcm46YXdzOmlhbTo6PDEyIGRpZ2l0cz46cm9sZS8uLi4gQVJOIChnb3QgJHtKU09OLnN0cmluZ2lmeShhcm4pfSlgLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIG1hdGNoWzFdO1xufVxuXG4vKipcbiAqIFRoZSBjb250cmFjdCdzIG1hbmlmZXN0IHBhcmFtZXRlciBuYW1lLlxuICovXG5mdW5jdGlvbiBtYW5pZmVzdFBhcmFtZXRlck5hbWUoY29udGV4dDogQXBwVGhlb3J5TmFtaW5nQ29udGV4dCk6IHN0cmluZyB7XG4gIHJldHVybiBgL3RoZW9yeWNsb3VkL3Zpc2liaWxpdHkvJHtjb250ZXh0LmFwcH0vJHtjb250ZXh0LnN0YWdlfS9tYW5pZmVzdGA7XG59XG5cbi8qKlxuICogRGlzY292ZXIgdGhlIGxvZ2ljYWwgc291cmNlcyBvZiB0aGUgbG9nIGdyb3VwcyB0aGlzIHN0YWNrIGRlY2xhcmVzIHVuZGVyIHRoZVxuICogYXBwJ3MgYm91bmQgcHJlZml4LCBleGNsdWRpbmcgb3RoZXIgYXBwcycgYW5kIGxvb2thbGlrZSBncm91cHMuXG4gKi9cbmZ1bmN0aW9uIGRpc2NvdmVyU291cmNlcyhzY29wZTogQ29uc3RydWN0LCBjb250ZXh0OiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0KTogc3RyaW5nW10ge1xuICBjb25zdCBwcmVmaXggPSBjb250ZXh0LmxvZ1NvdXJjZVByZWZpeCgpO1xuICBjb25zdCBzb3VyY2VzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIGZvciAoY29uc3Qgbm9kZSBvZiBTdGFjay5vZihzY29wZSkubm9kZS5maW5kQWxsKCkpIHtcbiAgICAvLyBSZWFkIHRoZSBMMSBwcm9wZXJ0eTogdGhlIEwyIGdldHRlciByZXR1cm5zIGEgdG9rZW4gZXZlbiBmb3IgYSBjb25jcmV0ZVxuICAgIC8vIG5hbWUsIGJlY2F1c2UgaXQgcmVzb2x2ZXMgdGhlIHBoeXNpY2FsIG5hbWUgZHVyaW5nIHN5bnRoZXNpcy5cbiAgICBpZiAoIShub2RlIGluc3RhbmNlb2YgbG9ncy5DZm5Mb2dHcm91cCkpIGNvbnRpbnVlO1xuICAgIGNvbnN0IG5hbWUgPSBub2RlLmxvZ0dyb3VwTmFtZTtcbiAgICBpZiAodHlwZW9mIG5hbWUgIT09IFwic3RyaW5nXCIgfHwgVG9rZW4uaXNVbnJlc29sdmVkKG5hbWUpIHx8ICFuYW1lLnN0YXJ0c1dpdGgocHJlZml4KSkgY29udGludWU7XG4gICAgc291cmNlcy5hZGQobmFtZS5zbGljZShwcmVmaXgubGVuZ3RoKS5yZXBsYWNlKC9fL2csIFwiL1wiKSk7XG4gIH1cbiAgcmV0dXJuIFsuLi5zb3VyY2VzXS5zb3J0KCk7XG59XG4iXX0=