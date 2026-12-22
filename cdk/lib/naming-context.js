"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppTheoryNamingContext = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const constructs_1 = require("constructs");
const naming_1 = require("./naming");
const log_source_grammar_1 = require("./private/log-source-grammar");
const string_utils_1 = require("./private/string-utils");
/**
 * Accepted CloudWatch Logs `RetentionInDays` values. AWS rejects any other
 * value, so the context fails synthesis instead of deferring a deploy-time
 * error.
 */
const ACCEPTED_RETENTION_DAYS = [
    1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653,
];
/**
 * The bound naming and logging context shared by AppTheory constructs.
 */
class AppTheoryNamingContext extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryNamingContext", version: "7.11.0" };
    /**
     * Namespace segment.
     */
    namespace;
    /**
     * App instance id.
     */
    app;
    /**
     * Stage id.
     */
    stage;
    /**
     * Twelve-digit account id. The derived-name artifact claims this account; it
     * is not compared with any declaring stack's account.
     */
    account;
    /**
     * Full Region code. The derived-name artifact claims this Region; it is not
     * compared with any declaring stack's Region.
     */
    region;
    /**
     * Physical pins keyed `{type}:{logical}`.
     */
    pins;
    /**
     * Generated-name entries keyed `{type}:{logical}`.
     */
    generated;
    /**
     * The naming entries a construct has consumed at synthesis.
     */
    consumed = new Set();
    /**
     * The physically named resources a construct has declared (contract section
     * 11.4). Each declaration ties one composed name to the CloudFormation
     * resource that carries it, so synthesis can refuse a collision and emit the
     * derived-name artifact the reservation index reserves.
     */
    declared = [];
    /**
     * Whether this context is a hosted deployment TheoryCloud.ai places
     * (contract section 1, r5).
     */
    hosted;
    /**
     * Naming profile.
     */
    namingProfile;
    /**
     * Logging profile.
     */
    loggingProfile;
    /**
     * Retention in days for standard-profile log groups.
     */
    retentionDays;
    constructor(scope, id, props) {
        super(scope, id);
        if (aws_cdk_lib_1.Token.isUnresolved(props.account)) {
            throw new Error("AppTheoryNamingContext requires a concrete account id; the naming contract derives physical names from it and an unresolved token cannot be validated at synthesis");
        }
        if (aws_cdk_lib_1.Token.isUnresolved(props.region)) {
            throw new Error("AppTheoryNamingContext requires a concrete region; an unresolved token cannot be validated at synthesis");
        }
        this.hosted = props.hosted === true;
        // r5 rev1: a hosted deployment always supplies its namespace; it never
        // defaults to the platform form. Refused here rather than after defaulting,
        // because an absent namespace and the reserved one are different mistakes.
        if (this.hosted && !props.namespace) {
            throw new Error("AppTheoryNamingContext requires a namespace for a hosted deployment; a hosted deployment never defaults to the platform namespace");
        }
        this.namespace = props.namespace ?? "theorycloud";
        this.app = props.app;
        this.stage = props.stage;
        this.account = props.account;
        this.region = props.region;
        this.pins = { ...(props.pins ?? {}) };
        this.generated = [...(props.generated ?? [])];
        this.namingProfile = props.namingProfile ?? naming_1.AppTheoryNamingProfile.DERIVED;
        this.loggingProfile = props.loggingProfile ?? naming_1.AppTheoryLoggingProfile.LEGACY;
        this.retentionDays = props.retentionDays ?? 30;
        naming_1.AppTheoryResourceNaming.validateContext(this.values());
        if (!ACCEPTED_RETENTION_DAYS.includes(this.retentionDays)) {
            throw new Error(`AppTheoryNamingContext retentionDays must be one of ${ACCEPTED_RETENTION_DAYS.join(", ")}; CloudWatch Logs rejects other values`);
        }
        this.node.addValidation({
            validate: () => {
                const orphans = [...new Set([...Object.keys(this.pins), ...this.generated])].filter((key) => !this.consumed.has(key));
                const errors = [];
                if (orphans.length > 0) {
                    errors.push(`AppTheoryNamingContext naming entries match no resource in the stack: ${orphans.join(", ")}; remove them or pass the matching logical name to the construct that owns the resource`);
                }
                const declaredOnce = new Set();
                const declarations = this.declared
                    .map((entry) => {
                    const resource = this.cloudFormationResource(entry);
                    const owner = aws_cdk_lib_1.Stack.of(resource);
                    const logicalId = String(owner.resolve(resource.logicalId));
                    return {
                        owner,
                        // A CloudFormation logical id is unique only inside one template,
                        // so the comparison runs on an identity that is unique across the
                        // whole context: the owning stack's construct path and the
                        // template-local logical id (SANITY-AT-N3-05). The artifact row
                        // keeps the template-local id, which is what the installer joins
                        // on.
                        identity: `${owner.node.path}/${logicalId}`,
                        input: {
                            ...(entry.name !== undefined ? { name: entry.name } : {}),
                            type: entry.type,
                            logicalId,
                            ...(entry.generated ? { generated: true } : {}),
                        },
                    };
                })
                    // A resource declared twice is one resource: it is admitted, and the
                    // artifact lists it once.
                    .filter((declaration) => {
                    const key = [
                        declaration.identity,
                        declaration.input.type,
                        declaration.input.name ?? "",
                        declaration.input.generated === true ? "generated" : "named",
                    ].join("\u0000");
                    if (declaredOnce.has(key))
                        return false;
                    declaredOnce.add(key);
                    return true;
                });
                let artifact = [];
                try {
                    artifact = naming_1.AppTheoryResourceNaming.synthCheck(declarations.map((declaration) => ({ ...declaration.input, logicalId: declaration.identity })));
                }
                catch (error) {
                    errors.push(`AppTheoryNamingContext ${String(error.message)}; two different logical resources in one naming context cannot share a physical name in the same scope`);
                }
                if (errors.length > 0)
                    return errors;
                // Every entry is attributable to the stack whose template holds its
                // logical id, so a context shared across stacks emits one document per
                // stack in that stack's own `{stack}.metadata.json` (contract section
                // 11.4). The refusal above still spans the whole context: two stacks in
                // one context that derive the same name in one scope are one collision.
                const byStack = new Map();
                declarations.forEach((declaration, index) => {
                    const rows = byStack.get(declaration.owner) ?? [];
                    const row = artifact[index];
                    rows.push({ ...row, logicalId: declaration.input.logicalId });
                    byStack.set(declaration.owner, rows);
                });
                // Scenario 4: every synth with a naming context emits the artifact, so a
                // context whose declarations all attribute to other stacks still leaves
                // an explicit (empty) document on its own stack, and the installer can
                // tell "declares nothing" from "no naming context at all" (scenario 5).
                const ownStack = this.owningStack();
                if (ownStack !== undefined && !byStack.has(ownStack)) {
                    byStack.set(ownStack, []);
                }
                for (const [owner, entries] of byStack) {
                    const document = {
                        contract: naming_1.RESOURCE_NAMING_CONTRACT,
                        schema: naming_1.DERIVED_NAMES_SCHEMA,
                        context: this.values(),
                        entries,
                    };
                    owner.node.addMetadata(naming_1.DERIVED_NAMES_METADATA_KEY, JSON.parse(naming_1.AppTheoryResourceNaming.derivedNamesJson(document)));
                }
                return [];
            },
        });
    }
    /**
     * Whether the standard logging profile is active.
     */
    get standardLogging() {
        return this.loggingProfile === naming_1.AppTheoryLoggingProfile.STANDARD;
    }
    /**
     * The context values as a jsii struct.
     */
    values() {
        return {
            namespace: this.namespace,
            app: this.app,
            stage: this.stage,
            account: this.account,
            region: this.region,
            pins: this.pins,
            generated: this.generated,
            hosted: this.hosted,
            namingProfile: this.namingProfile,
            loggingProfile: this.loggingProfile,
            retentionDays: this.retentionDays,
        };
    }
    /**
     * Compose the physical name of one resource under this context.
     */
    physicalName(resourceType, logical) {
        const composed = naming_1.AppTheoryResourceNaming.physicalName(this.values(), resourceType, logical);
        this.consumed.add(`${resourceType}:${logical}`);
        return composed;
    }
    /**
     * Declare the CloudFormation resource that carries one composed name
     * (contract section 11.4).
     *
     * Synthesis refuses two different logical resources in one naming context that
     * derive the same name in the same naming scope, and emits the derived-name
     * artifact the name reservation index reserves. A construct declares every
     * physically named resource it creates; an application that names its own
     * resource with `physicalName` declares it here once the resource exists, so
     * the artifact covers it too.
     *
     * A name AppTheory only wires for a resource another stack owns, such as
     * `AppTheorySsrSite`'s ISR metadata table, takes no declaration here: that
     * stack declares its own resource.
     *
       * A `log_group` type declares a log-source name (contract section 3): a log
     * group takes no pin or generated entry.
     *
     * The emitted derived-name artifact carries the hosted names of a hosted
     * context verbatim, because every declaration composes through this context
     * (contract section 11.4, r5). The artifact's `context.namespace` is the
     * tenant namespace for a hosted deployment and `theorycloud` for a platform
     * app, so the reader can tell the two apart; the wire schema is unchanged and
     * a platform app's artifact stays byte-identical.
     */
    declareName(resourceType, logical, resource) {
        this.assertSameStage(resourceType, resource);
        if (resourceType === "log_group") {
            const name = naming_1.AppTheoryResourceNaming.logGroupName(this.values(), logical);
            this.declared.push({ type: resourceType, logical, name, generated: false, resource });
            return;
        }
        const composed = this.physicalName(resourceType, logical);
        this.declared.push({
            type: resourceType,
            logical,
            ...(composed.generated ? {} : { name: composed.name }),
            generated: composed.generated === true,
            resource,
        });
    }
    /**
     * Declare the CloudFormation resource that carries one name the contract fixes
     * rather than derives (contract section 11.4).
     *
     * Two names AppTheory creates fall outside the derivation table: the Lambda
     * service log group `/aws/lambda/{function name}`, and the visibility manifest
     * parameter `/theorycloud/visibility/{app}/{stage}/manifest` (contract section
     * 6). They are still names the context determines and resources the stack
     * creates, so the artifact carries them; the reserved scope is the type's scope
     * from contract section 11.1.
     *
     * An application that names its own resource with a fixed contract path
     * declares it here too, so the artifact covers it.
     *
     * A fixed name is still a physical name of its type, so it must satisfy the
     * character and shape rules of the contract's section 2 rule table for that
     * type (length, charset, the S3 start/end rule, the SSM and KMS path rules,
     * the secret suffix rule). A name outside them fails synthesis instead of
     * entering the artifact as a name the installer can never create
     * (SANITY-AT-N3-08).
     *
     * A fixed `log_group` name is narrowed further, because a log-group name is
     * either this context's own log source or the Lambda service path and nothing
     * else: the structural check in `validatePhysicalName` cannot know the bound
     * prefix, so the context completes it here (see
     * `assertFixedLogGroupName`).
     */
    declareFixedName(resourceType, name, resource) {
        // A type outside contract section 2 has no stated scope, so it cannot be
        // reserved: declare it and synthesis fails closed.
        naming_1.AppTheoryResourceNaming.namingScope(resourceType);
        if (aws_cdk_lib_1.Token.isUnresolved(name)) {
            throw new Error(`AppTheoryNamingContext cannot declare ${resourceType} because the name is an unresolved token; a name the artifact reserves must be resolvable at synthesis`);
        }
        naming_1.AppTheoryResourceNaming.validatePhysicalName(resourceType, name);
        this.assertSameStage(resourceType, resource);
        if (resourceType === "log_group") {
            this.assertFixedLogGroupName(name);
        }
        this.declared.push({ type: resourceType, logical: name, name, generated: false, resource });
    }
    /**
     * The CloudFormation resource a declaration names. The construct's default
     * child is the L1 resource a construct creates for itself, so an L2 construct
     * is the expected argument.
     */
    cloudFormationResource(declaration) {
        const resource = declaration.resource;
        const candidate = resource instanceof aws_cdk_lib_1.CfnResource ? resource : resource.node.defaultChild;
        if (!(candidate instanceof aws_cdk_lib_1.CfnResource)) {
            throw new Error(`AppTheoryNamingContext cannot declare ${declaration.type}:${declaration.logical} because ${resource.node.path} has no CloudFormation resource as its default child; declare the construct that owns the named resource`);
        }
        return candidate;
    }
    /**
     * Refuse a declaration whose owning stack is in a different CDK Stage from the
     * context (SANITY-AT-N3-02).
     *
     * Each Stage is a separate cloud assembly, and CDK validates a tree stage by
     * stage, so the synth check never sees the other assembly: a context above a
     * Stage cannot compare its names, and a document written after that assembly
     * exists is silently lost. A context and every stack declaring through it
     * therefore belong to one Stage (or to none, at the App root).
     */
    assertSameStage(resourceType, resource) {
        const ownerStage = aws_cdk_lib_1.Stage.of(aws_cdk_lib_1.Stack.of(resource));
        const contextStage = aws_cdk_lib_1.Stage.of(this);
        if (ownerStage === contextStage)
            return;
        // `App` is a `Stage` in CDK, so a construct above the stacks reports the App
        // itself as its Stage; that is the App root, not a Stage the caller named.
        const describe = (stage) => stage === undefined || aws_cdk_lib_1.App.isApp(stage) ? "the App root" : `Stage ${stage.node.path}`;
        throw new Error(`AppTheoryNamingContext cannot declare ${resourceType} in ${aws_cdk_lib_1.Stack.of(resource).node.path} because the owning stack is in ${describe(ownerStage)} while the naming context is in ${describe(contextStage)}; a naming context and every stack that declares through it must sit in the same Stage, because each Stage is a separate cloud assembly whose derived-name artifact the synth check cannot compare with another Stage's`);
    }
    /**
     * Admit only the two fixed log-group shapes contract section 3 states for a
     * log group this context owns (SANITY-AT-N3-08, round 4).
     *
     * A log group is either a log source of this context —
     * `theorycloud_{namespace}_{app}_{stage}_{logical}`, built from this
     * context's own namespace, app and stage — or the Lambda service path
     * `/aws/lambda/{function name}`. `validatePhysicalName` already refused every
     * other `/`-bearing shape, but it is structural: it holds no context values,
     * so it admits any `/`-free name, including one that is no log source at all
     * (`orders`) or one shaped for another context
     * (`theorycloud_other_app_lab_x`). Both would enter the artifact as names the
     * installer reserves and this app's logging never writes, so the context
     * completes the rule where the bound prefix is known.
     */
    assertFixedLogGroupName(name) {
        // The Lambda service path is the one shape that carries a `/`: its function
        // name was already checked against the lambda_function row.
        if (name.startsWith(log_source_grammar_1.LAMBDA_LOG_GROUP_LEAD))
            return;
        const prefix = this.logSourcePrefix();
        const remainder = name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
        if (remainder !== undefined && log_source_grammar_1.LOG_SOURCE_REMAINDER_RE.test(remainder))
            return;
        const quoted = (0, string_utils_1.quoteForMessage)(name);
        throw new Error(`AppTheoryNamingContext cannot declare log_group ${quoted} because a fixed log-group name is either this context's section 3 log source, ${JSON.stringify(prefix)} followed by "logs" and the logical source's segments joined with "_", or the Lambda service path ${JSON.stringify(log_source_grammar_1.LAMBDA_LOG_GROUP_LEAD)} followed by a name that satisfies the lambda_function row for app ${this.app}, stage ${this.stage}, namespace ${this.namespace}; got ${quoted}`);
    }
    /**
     * The nearest stack above the context, if it has one. A context created above
     * the stacks has none: its artifact then appears on the stacks its
     * declarations attribute to.
     */
    owningStack() {
        let scope = this;
        while (scope !== undefined) {
            if (aws_cdk_lib_1.Stack.isStack(scope))
                return scope;
            scope = scope.node.scope;
        }
        return undefined;
    }
    /**
     * The physical log-group name of a logical source under this context.
     */
    logGroupName(logical) {
        return naming_1.AppTheoryResourceNaming.logGroupName(this.values(), logical);
    }
    /**
     * The bound prefix shared by this app's log sources.
     */
    logSourcePrefix() {
        return naming_1.AppTheoryResourceNaming.logSourcePrefix(this.values());
    }
}
exports.AppTheoryNamingContext = AppTheoryNamingContext;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibmFtaW5nLWNvbnRleHQuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJuYW1pbmctY29udGV4dC50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7O0FBQUEsNkNBQW9FO0FBQ3BFLDJDQUFtRDtBQUVuRCxxQ0FZa0I7QUFDbEIscUVBQThGO0FBQzlGLHlEQUF5RDtBQUV6RDs7OztHQUlHO0FBQ0gsTUFBTSx1QkFBdUIsR0FBRztJQUM5QixDQUFDLEVBQUUsQ0FBQyxFQUFFLENBQUMsRUFBRSxDQUFDLEVBQUUsRUFBRSxFQUFFLEVBQUUsRUFBRSxFQUFFLEVBQUUsRUFBRSxFQUFFLEdBQUcsRUFBRSxHQUFHLEVBQUUsR0FBRyxFQUFFLEdBQUcsRUFBRSxHQUFHLEVBQUUsR0FBRyxFQUFFLEdBQUcsRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxJQUFJO0NBQ3hHLENBQUM7QUFpSEY7O0dBRUc7QUFDSCxNQUFhLHNCQUF1QixTQUFRLHNCQUFTOztJQUNuRDs7T0FFRztJQUNhLFNBQVMsQ0FBUztJQUVsQzs7T0FFRztJQUNhLEdBQUcsQ0FBUztJQUU1Qjs7T0FFRztJQUNhLEtBQUssQ0FBUztJQUU5Qjs7O09BR0c7SUFDYSxPQUFPLENBQVM7SUFFaEM7OztPQUdHO0lBQ2EsTUFBTSxDQUFTO0lBRS9COztPQUVHO0lBQ2EsSUFBSSxDQUE0QjtJQUVoRDs7T0FFRztJQUNhLFNBQVMsQ0FBVztJQUVwQzs7T0FFRztJQUNjLFFBQVEsR0FBRyxJQUFJLEdBQUcsRUFBVSxDQUFDO0lBRTlDOzs7OztPQUtHO0lBQ2MsUUFBUSxHQUErQixFQUFFLENBQUM7SUFFM0Q7OztPQUdHO0lBQ2EsTUFBTSxDQUFVO0lBRWhDOztPQUVHO0lBQ2EsYUFBYSxDQUF5QjtJQUV0RDs7T0FFRztJQUNhLGNBQWMsQ0FBMEI7SUFFeEQ7O09BRUc7SUFDYSxhQUFhLENBQVM7SUFFdEMsWUFBWSxLQUFnQixFQUFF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QyxLQUFLLGVBQWUsSUFBSSxDQUFDLFNBQVMsU0FBUyxNQUFNLEVBQUUsQ0FDN2IsQ0FBQztJQUNKLENBQUM7SUFFRDs7OztPQUlHO0lBQ0ssV0FBVztRQUNqQixJQUFJLEtBQUssR0FBMkIsSUFBSSxDQUFDO1FBQ3pDLE9BQU8sS0FBSyxLQUFLLFNBQVMsRUFBRSxDQUFDO1lBQzNCLElBQUksbUJBQUssQ0FBQyxPQUFPLENBQUMsS0FBSyxDQUFDO2dCQUFFLE9BQU8sS0FBSyxDQUFDO1lBQ3ZDLEtBQUssR0FBRyxLQUFLLENBQUMsSUFBSSxDQUFDLEtBQUssQ0FBQztRQUMzQixDQUFDO1FBQ0QsT0FBTyxTQUFTLENBQUM7SUFDbkIsQ0FBQztJQUVEOztPQUVHO0lBQ0ksWUFBWSxDQUFDLE9BQWU7UUFDakMsT0FBTyxnQ0FBdUIsQ0FBQyxZQUFZLENBQUMsSUFBSSxDQUFDLE1BQU0sRUFBRSxFQUFFLE9BQU8sQ0FBQyxDQUFDO0lBQ3RFLENBQUM7SUFFRDs7T0FFRztJQUNJLGVBQWU7UUFDcEIsT0FBTyxnQ0FBdUIsQ0FBQyxlQUFlLENBQUMsSUFBSSxDQUFDLE1BQU0sRUFBRSxDQUFDLENBQUM7SUFDaEUsQ0FBQzs7QUF4YUgsd0RBeWFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgQXBwLCBDZm5SZXNvdXJjZSwgU3RhY2ssIFN0YWdlLCBUb2tlbiB9IGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0IHsgSUNvbnN0cnVjdCwgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHtcbiAgQXBwVGhlb3J5RGVyaXZlZE5hbWUsXG4gIEFwcFRoZW9yeURlcml2ZWROYW1lSW5wdXQsXG4gIEFwcFRoZW9yeURlcml2ZWROYW1lcyxcbiAgQXBwVGhlb3J5TG9nZ2luZ1Byb2ZpbGUsXG4gIEFwcFRoZW9yeU5hbWluZ1Byb2ZpbGUsXG4gIEFwcFRoZW9yeU5hbWluZ0NvbnRleHRWYWx1ZXMsXG4gIEFwcFRoZW9yeVBoeXNpY2FsTmFtZSxcbiAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcsXG4gIERFUklWRURfTkFNRVNfTUVUQURBVEFfS0VZLFxuICBERVJJVkVEX05BTUVTX1NDSEVNQSxcbiAgUkVTT1VSQ0VfTkFNSU5HX0NPTlRSQUNULFxufSBmcm9tIFwiLi9uYW1pbmdcIjtcbmltcG9ydCB7IExBTUJEQV9MT0dfR1JPVVBfTEVBRCwgTE9HX1NPVVJDRV9SRU1BSU5ERVJfUkUgfSBmcm9tIFwiLi9wcml2YXRlL2xvZy1zb3VyY2UtZ3JhbW1hclwiO1xuaW1wb3J0IHsgcXVvdGVGb3JNZXNzYWdlIH0gZnJvbSBcIi4vcHJpdmF0ZS9zdHJpbmctdXRpbHNcIjtcblxuLyoqXG4gKiBBY2NlcHRlZCBDbG91ZFdhdGNoIExvZ3MgYFJldGVudGlvbkluRGF5c2AgdmFsdWVzLiBBV1MgcmVqZWN0cyBhbnkgb3RoZXJcbiAqIHZhbHVlLCBzbyB0aGUgY29udGV4dCBmYWlscyBzeW50aGVzaXMgaW5zdGVhZCBvZiBkZWZlcnJpbmcgYSBkZXBsb3ktdGltZVxuICogZXJyb3IuXG4gKi9cbmNvbnN0IEFDQ0VQVEVEX1JFVEVOVElPTl9EQVlTID0gW1xuICAxLCAzLCA1LCA3LCAxNCwgMzAsIDYwLCA5MCwgMTIwLCAxNTAsIDE4MCwgMzY1LCA0MDAsIDU0NSwgNzMxLCAxMDk2LCAxODI3LCAyMTkyLCAyNTU3LCAyOTIyLCAzMjg4LCAzNjUzLFxuXTtcblxuLyoqXG4gKiBQcm9wZXJ0aWVzIGZvciBhbiBgQXBwVGhlb3J5TmFtaW5nQ29udGV4dGAuXG4gKlxuICogVGhlIGNvbnRleHQgaG9sZHMgdGhlIGJvdW5kIG5hbWluZyBhbmQgbG9nZ2luZyB2YWx1ZXMgZnJvbSBzdGFnZSBjb25maWcuXG4gKiBDb25zdHJ1Y3RzIHRha2UgaXQgYXMgYW4gb3B0aW9uYWwgcHJvcDsgd2l0aCBubyBjb250ZXh0IGV2ZXJ5IGNvbnN0cnVjdFxuICogc3ludGhlc2l6ZXMgZXhhY3RseSBhcyBpdCBkaWQgYmVmb3JlIHRoaXMgY29udHJhY3QgZXhpc3RlZC5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlOYW1pbmdDb250ZXh0UHJvcHMge1xuICAvKipcbiAgICogTmFtZXNwYWNlIHNlZ21lbnQuXG4gICAqIEBkZWZhdWx0IFwidGhlb3J5Y2xvdWRcIlxuICAgKi9cbiAgcmVhZG9ubHkgbmFtZXNwYWNlPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBcHAgaW5zdGFuY2UgaWQgZnJvbSBzdGFnZSBjb25maWcuXG4gICAqL1xuICByZWFkb25seSBhcHA6IHN0cmluZztcblxuICAvKipcbiAgICogU3RhZ2UgaWQgZnJvbSBzdGFnZSBjb25maWcuXG4gICAqL1xuICByZWFkb25seSBzdGFnZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUd2VsdmUtZGlnaXQgYWNjb3VudCBpZCBmcm9tIHN0YWdlIGNvbmZpZy4gQW4gdW5yZXNvbHZlZCB0b2tlbiBmYWlsc1xuICAgKiBzeW50aGVzaXMuXG4gICAqXG4gICAqIFRoaXMgaXMgdGhlIGFjY291bnQgdGhlIGRlcml2ZWQtbmFtZSBhcnRpZmFjdCBjbGFpbXMuIEFwcFRoZW9yeSBkb2VzIG5vdFxuICAgKiBjb21wYXJlIGl0IHdpdGggdGhlIGFjY291bnQgb2YgdGhlIHN0YWNrIHRoYXQgZGVjbGFyZXMgYSByZXNvdXJjZTtcbiAgICogVGhlb3J5Q2xvdWQuYWkncyBpbnN0YWxsZXIgdmFsaWRhdGVzIHRoZSBhcnRpZmFjdCdzIGFjY291bnQgYWdhaW5zdCB0aGVcbiAgICogc3RhY2sgaXQgZGVwbG95cy5cbiAgICovXG4gIHJlYWRvbmx5IGFjY291bnQ6IHN0cmluZztcblxuICAvKipcbiAgICogRnVsbCBSZWdpb24gY29kZSwgZm9yIGV4YW1wbGUgYHVzLWVhc3QtMWAuXG4gICAqXG4gICAqIFRoaXMgaXMgdGhlIFJlZ2lvbiB0aGUgZGVyaXZlZC1uYW1lIGFydGlmYWN0IGNsYWltcy4gQXBwVGhlb3J5IGRvZXMgbm90XG4gICAqIGNvbXBhcmUgaXQgd2l0aCB0aGUgUmVnaW9uIG9mIHRoZSBzdGFjayB0aGF0IGRlY2xhcmVzIGEgcmVzb3VyY2U7XG4gICAqIFRoZW9yeUNsb3VkLmFpJ3MgaW5zdGFsbGVyIHZhbGlkYXRlcyBpdCBhZ2FpbnN0IHRoZSBzdGFjayBpdCBkZXBsb3lzLlxuICAgKi9cbiAgcmVhZG9ubHkgcmVnaW9uOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFBoeXNpY2FsIHBpbnMga2V5ZWQgYHt0eXBlfTp7bG9naWNhbH1gLCB1c2VkIHZlcmJhdGltIHVuZGVyIGEgbGVnYWN5XG4gICAqIG5hbWluZyBwcm9maWxlLlxuICAgKiBAZGVmYXVsdCB7fVxuICAgKi9cbiAgcmVhZG9ubHkgcGlucz86IHsgW2tleTogc3RyaW5nXTogc3RyaW5nIH07XG5cbiAgLyoqXG4gICAqIEdlbmVyYXRlZC1uYW1lIGVudHJpZXMga2V5ZWQgYHt0eXBlfTp7bG9naWNhbH1gLiBBbiBlbnRyeSBtZWFuc1xuICAgKiBDbG91ZEZvcm1hdGlvbiBnZW5lcmF0ZXMgdGhlIG5hbWUgdG9kYXksIHNvIHRoZSBjb25zdHJ1Y3Qgc2V0cyBub1xuICAgKiBwaHlzaWNhbC1uYW1lIHByb3BlcnR5LiBWYWxpZCBvbmx5IHVuZGVyIHRoZSBsZWdhY3kgbmFtaW5nIHByb2ZpbGUuXG4gICAqIEBkZWZhdWx0IFtdXG4gICAqL1xuICByZWFkb25seSBnZW5lcmF0ZWQ/OiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogYHRydWVgIGZvciBhIGRlcGxveW1lbnQgVGhlb3J5Q2xvdWQuYWkgcGxhY2VzIG9uIGEgdGVuYW50J3MgYmVoYWxmXG4gICAqIChjb250cmFjdCBzZWN0aW9uIDEsIHI1KTogYSBwb29sZWQsIGlzb2xhdGVkIG9yIGRlZGljYXRlZCBtYW5hZ2VkLWFjY291bnRcbiAgICogcGxhY2VtZW50LlxuICAgKlxuICAgKiBUaGVvcnlDbG91ZC5haSBzZXRzIHRoaXMgZmxhZyBhbmQgdGhlIHRlbmFudCBgbmFtZXNwYWNlYCBvbiBldmVyeSBkZXBsb3ltZW50XG4gICAqIGl0IHBsYWNlcywgYW5kIGluamVjdHMgYGFjY291bnRgIGFuZCBgcmVnaW9uYCBmcm9tIGl0cyBvd24gcGxhY2VtZW50IGxvZ2ljLlxuICAgKiBPbmx5IGZpcnN0LXBhcnR5IHBsYXRmb3JtIGFwcHMgb21pdCBpdDsgZm9yIHRoZW0gdGhlIHBsYXRmb3JtIGRlZmF1bHRcbiAgICogKG5hbWVzcGFjZSBgdGhlb3J5Y2xvdWRgLCB0aGUgcjQgZm9ybXMpIGlzIHVuY2hhbmdlZC5cbiAgICpcbiAgICogQSBob3N0ZWQgY29udGV4dCBhbHdheXMgc3VwcGxpZXMgYSBgbmFtZXNwYWNlYCwgbmV2ZXIgdXNlcyB0aGUgcmVzZXJ2ZWRcbiAgICogcGxhdGZvcm0gbmFtZXNwYWNlLCBjYXJyaWVzIHRoZSBuYW1lc3BhY2UgaW4gZXZlcnkgZGVyaXZlZCBuYW1lLCBhbmQgdGFrZXNcbiAgICogbm8gbGVnYWN5IG5hbWluZyBwcm9maWxlIGFuZCBubyBnZW5lcmF0ZWQgZW50cmllcy4gQSBjb250ZXh0IHRoYXQgYnJlYWtzIGFueVxuICAgKiBvZiB0aGVzZSBmYWlscyBzeW50aGVzaXMuXG4gICAqIEBkZWZhdWx0IGZhbHNlXG4gICAqL1xuICByZWFkb25seSBob3N0ZWQ/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBOYW1pbmcgcHJvZmlsZS5cbiAgICogQGRlZmF1bHQgQXBwVGhlb3J5TmFtaW5nUHJvZmlsZS5ERVJJVkVEXG4gICAqL1xuICByZWFkb25seSBuYW1pbmdQcm9maWxlPzogQXBwVGhlb3J5TmFtaW5nUHJvZmlsZTtcblxuICAvKipcbiAgICogTG9nZ2luZyBwcm9maWxlLiBgc3RhbmRhcmRgIG9wdHMgZXZlcnkgY29uc3RydWN0IHRoYXQgcmVjZWl2ZXMgdGhlIGNvbnRleHRcbiAgICogaW50byB0aGUgY29udHJhY3QncyBsb2cgZ3JvdXBzIGFuZCBhY2Nlc3MgbG9nZ2luZy4gYGxlZ2FjeWAga2VlcHMgZWFjaFxuICAgKiBjb25zdHJ1Y3QncyBwcmUtY29udHJhY3QgYmVoYXZpb3VyLlxuICAgKiBAZGVmYXVsdCBBcHBUaGVvcnlMb2dnaW5nUHJvZmlsZS5MRUdBQ1lcbiAgICovXG4gIHJlYWRvbmx5IGxvZ2dpbmdQcm9maWxlPzogQXBwVGhlb3J5TG9nZ2luZ1Byb2ZpbGU7XG5cbiAgLyoqXG4gICAqIFJldGVudGlvbiBpbiBkYXlzIGZvciBzdGFuZGFyZC1wcm9maWxlIGxvZyBncm91cHMuIE11c3QgYmUgYSB2YWx1ZVxuICAgKiBDbG91ZFdhdGNoIExvZ3MgYWNjZXB0cy5cbiAgICogQGRlZmF1bHQgMzBcbiAgICovXG4gIHJlYWRvbmx5IHJldGVudGlvbkRheXM/OiBudW1iZXI7XG59XG5cbi8qKlxuICogT25lIGRlY2xhcmVkIHBoeXNpY2FsbHkgbmFtZWQgcmVzb3VyY2U6IHRoZSBjb21wb3NlZCBuYW1lLCBhbmQgdGhlIGNvbnN0cnVjdFxuICogd2hvc2UgQ2xvdWRGb3JtYXRpb24gcmVzb3VyY2UgY2FycmllcyBpdC5cbiAqL1xuaW50ZXJmYWNlIEFwcFRoZW9yeU5hbWVEZWNsYXJhdGlvbiB7XG4gIHJlYWRvbmx5IHR5cGU6IHN0cmluZztcbiAgcmVhZG9ubHkgbG9naWNhbDogc3RyaW5nO1xuICByZWFkb25seSBuYW1lPzogc3RyaW5nO1xuICByZWFkb25seSBnZW5lcmF0ZWQ6IGJvb2xlYW47XG4gIHJlYWRvbmx5IHJlc291cmNlOiBJQ29uc3RydWN0O1xufVxuXG4vKipcbiAqIFRoZSBib3VuZCBuYW1pbmcgYW5kIGxvZ2dpbmcgY29udGV4dCBzaGFyZWQgYnkgQXBwVGhlb3J5IGNvbnN0cnVjdHMuXG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlOYW1pbmdDb250ZXh0IGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqXG4gICAqIE5hbWVzcGFjZSBzZWdtZW50LlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IG5hbWVzcGFjZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBcHAgaW5zdGFuY2UgaWQuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgYXBwOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFN0YWdlIGlkLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHN0YWdlOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFR3ZWx2ZS1kaWdpdCBhY2NvdW50IGlkLiBUaGUgZGVyaXZlZC1uYW1lIGFydGlmYWN0IGNsYWltcyB0aGlzIGFjY291bnQ7IGl0XG4gICAqIGlzIG5vdCBjb21wYXJlZCB3aXRoIGFueSBkZWNsYXJpbmcgc3RhY2sncyBhY2NvdW50LlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGFjY291bnQ6IHN0cmluZztcblxuICAvKipcbiAgICogRnVsbCBSZWdpb24gY29kZS4gVGhlIGRlcml2ZWQtbmFtZSBhcnRpZmFjdCBjbGFpbXMgdGhpcyBSZWdpb247IGl0IGlzIG5vdFxuICAgKiBjb21wYXJlZCB3aXRoIGFueSBkZWNsYXJpbmcgc3RhY2sncyBSZWdpb24uXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgcmVnaW9uOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFBoeXNpY2FsIHBpbnMga2V5ZWQgYHt0eXBlfTp7bG9naWNhbH1gLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHBpbnM6IHsgW2tleTogc3RyaW5nXTogc3RyaW5nIH07XG5cbiAgLyoqXG4gICAqIEdlbmVyYXRlZC1uYW1lIGVudHJpZXMga2V5ZWQgYHt0eXBlfTp7bG9naWNhbH1gLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGdlbmVyYXRlZDogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFRoZSBuYW1pbmcgZW50cmllcyBhIGNvbnN0cnVjdCBoYXMgY29uc3VtZWQgYXQgc3ludGhlc2lzLlxuICAgKi9cbiAgcHJpdmF0ZSByZWFkb25seSBjb25zdW1lZCA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuXG4gIC8qKlxuICAgKiBUaGUgcGh5c2ljYWxseSBuYW1lZCByZXNvdXJjZXMgYSBjb25zdHJ1Y3QgaGFzIGRlY2xhcmVkIChjb250cmFjdCBzZWN0aW9uXG4gICAqIDExLjQpLiBFYWNoIGRlY2xhcmF0aW9uIHRpZXMgb25lIGNvbXBvc2VkIG5hbWUgdG8gdGhlIENsb3VkRm9ybWF0aW9uXG4gICAqIHJlc291cmNlIHRoYXQgY2FycmllcyBpdCwgc28gc3ludGhlc2lzIGNhbiByZWZ1c2UgYSBjb2xsaXNpb24gYW5kIGVtaXQgdGhlXG4gICAqIGRlcml2ZWQtbmFtZSBhcnRpZmFjdCB0aGUgcmVzZXJ2YXRpb24gaW5kZXggcmVzZXJ2ZXMuXG4gICAqL1xuICBwcml2YXRlIHJlYWRvbmx5IGRlY2xhcmVkOiBBcHBUaGVvcnlOYW1lRGVjbGFyYXRpb25bXSA9IFtdO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIHRoaXMgY29udGV4dCBpcyBhIGhvc3RlZCBkZXBsb3ltZW50IFRoZW9yeUNsb3VkLmFpIHBsYWNlc1xuICAgKiAoY29udHJhY3Qgc2VjdGlvbiAxLCByNSkuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgaG9zdGVkOiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBOYW1pbmcgcHJvZmlsZS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSBuYW1pbmdQcm9maWxlOiBBcHBUaGVvcnlOYW1pbmdQcm9maWxlO1xuXG4gIC8qKlxuICAgKiBMb2dnaW5nIHByb2ZpbGUuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgbG9nZ2luZ1Byb2ZpbGU6IEFwcFRoZW9yeUxvZ2dpbmdQcm9maWxlO1xuXG4gIC8qKlxuICAgKiBSZXRlbnRpb24gaW4gZGF5cyBmb3Igc3RhbmRhcmQtcHJvZmlsZSBsb2cgZ3JvdXBzLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHJldGVudGlvbkRheXM6IG51bWJlcjtcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFByb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkKTtcblxuICAgIGlmIChUb2tlbi5pc1VucmVzb2x2ZWQocHJvcHMuYWNjb3VudCkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgXCJBcHBUaGVvcnlOYW1pbmdDb250ZXh0IHJlcXVpcmVzIGEgY29uY3JldGUgYWNjb3VudCBpZDsgdGhlIG5hbWluZyBjb250cmFjdCBkZXJpdmVzIHBoeXNpY2FsIG5hbWVzIGZyb20gaXQgYW5kIGFuIHVucmVzb2x2ZWQgdG9rZW4gY2Fubm90IGJlIHZhbGlkYXRlZCBhdCBzeW50aGVzaXNcIixcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChUb2tlbi5pc1VucmVzb2x2ZWQocHJvcHMucmVnaW9uKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5TmFtaW5nQ29udGV4dCByZXF1aXJlcyBhIGNvbmNyZXRlIHJlZ2lvbjsgYW4gdW5yZXNvbHZlZCB0b2tlbiBjYW5ub3QgYmUgdmFsaWRhdGVkIGF0IHN5bnRoZXNpc1wiKTtcbiAgICB9XG5cbiAgICB0aGlzLmhvc3RlZCA9IHByb3BzLmhvc3RlZCA9PT0gdHJ1ZTtcbiAgICAvLyByNSByZXYxOiBhIGhvc3RlZCBkZXBsb3ltZW50IGFsd2F5cyBzdXBwbGllcyBpdHMgbmFtZXNwYWNlOyBpdCBuZXZlclxuICAgIC8vIGRlZmF1bHRzIHRvIHRoZSBwbGF0Zm9ybSBmb3JtLiBSZWZ1c2VkIGhlcmUgcmF0aGVyIHRoYW4gYWZ0ZXIgZGVmYXVsdGluZyxcbiAgICAvLyBiZWNhdXNlIGFuIGFic2VudCBuYW1lc3BhY2UgYW5kIHRoZSByZXNlcnZlZCBvbmUgYXJlIGRpZmZlcmVudCBtaXN0YWtlcy5cbiAgICBpZiAodGhpcy5ob3N0ZWQgJiYgIXByb3BzLm5hbWVzcGFjZSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBcIkFwcFRoZW9yeU5hbWluZ0NvbnRleHQgcmVxdWlyZXMgYSBuYW1lc3BhY2UgZm9yIGEgaG9zdGVkIGRlcGxveW1lbnQ7IGEgaG9zdGVkIGRlcGxveW1lbnQgbmV2ZXIgZGVmYXVsdHMgdG8gdGhlIHBsYXRmb3JtIG5hbWVzcGFjZVwiLFxuICAgICAgKTtcbiAgICB9XG4gICAgdGhpcy5uYW1lc3BhY2UgPSBwcm9wcy5uYW1lc3BhY2UgPz8gXCJ0aGVvcnljbG91ZFwiO1xuICAgIHRoaXMuYXBwID0gcHJvcHMuYXBwO1xuICAgIHRoaXMuc3RhZ2UgPSBwcm9wcy5zdGFnZTtcbiAgICB0aGlzLmFjY291bnQgPSBwcm9wcy5hY2NvdW50O1xuICAgIHRoaXMucmVnaW9uID0gcHJvcHMucmVnaW9uO1xuICAgIHRoaXMucGlucyA9IHsgLi4uKHByb3BzLnBpbnMgPz8ge30pIH07XG4gICAgdGhpcy5nZW5lcmF0ZWQgPSBbLi4uKHByb3BzLmdlbmVyYXRlZCA/PyBbXSldO1xuICAgIHRoaXMubmFtaW5nUHJvZmlsZSA9IHByb3BzLm5hbWluZ1Byb2ZpbGUgPz8gQXBwVGhlb3J5TmFtaW5nUHJvZmlsZS5ERVJJVkVEO1xuICAgIHRoaXMubG9nZ2luZ1Byb2ZpbGUgPSBwcm9wcy5sb2dnaW5nUHJvZmlsZSA/PyBBcHBUaGVvcnlMb2dnaW5nUHJvZmlsZS5MRUdBQ1k7XG4gICAgdGhpcy5yZXRlbnRpb25EYXlzID0gcHJvcHMucmV0ZW50aW9uRGF5cyA/PyAzMDtcblxuICAgIEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLnZhbGlkYXRlQ29udGV4dCh0aGlzLnZhbHVlcygpKTtcblxuICAgIGlmICghQUNDRVBURURfUkVURU5USU9OX0RBWVMuaW5jbHVkZXModGhpcy5yZXRlbnRpb25EYXlzKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5TmFtaW5nQ29udGV4dCByZXRlbnRpb25EYXlzIG11c3QgYmUgb25lIG9mICR7QUNDRVBURURfUkVURU5USU9OX0RBWVMuam9pbihcIiwgXCIpfTsgQ2xvdWRXYXRjaCBMb2dzIHJlamVjdHMgb3RoZXIgdmFsdWVzYCxcbiAgICAgICk7XG4gICAgfVxuXG4gICAgdGhpcy5ub2RlLmFkZFZhbGlkYXRpb24oe1xuICAgICAgdmFsaWRhdGU6ICgpID0+IHtcbiAgICAgICAgY29uc3Qgb3JwaGFucyA9IFsuLi5uZXcgU2V0KFsuLi5PYmplY3Qua2V5cyh0aGlzLnBpbnMpLCAuLi50aGlzLmdlbmVyYXRlZF0pXS5maWx0ZXIoXG4gICAgICAgICAgKGtleSkgPT4gIXRoaXMuY29uc3VtZWQuaGFzKGtleSksXG4gICAgICAgICk7XG4gICAgICAgIGNvbnN0IGVycm9yczogc3RyaW5nW10gPSBbXTtcbiAgICAgICAgaWYgKG9ycGhhbnMubGVuZ3RoID4gMCkge1xuICAgICAgICAgIGVycm9ycy5wdXNoKFxuICAgICAgICAgICAgYEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgbmFtaW5nIGVudHJpZXMgbWF0Y2ggbm8gcmVzb3VyY2UgaW4gdGhlIHN0YWNrOiAke29ycGhhbnMuam9pbihcIiwgXCIpfTsgcmVtb3ZlIHRoZW0gb3IgcGFzcyB0aGUgbWF0Y2hpbmcgbG9naWNhbCBuYW1lIHRvIHRoZSBjb25zdHJ1Y3QgdGhhdCBvd25zIHRoZSByZXNvdXJjZWAsXG4gICAgICAgICAgKTtcbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnN0IGRlY2xhcmVkT25jZSA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuICAgICAgICBjb25zdCBkZWNsYXJhdGlvbnMgPSB0aGlzLmRlY2xhcmVkXG4gICAgICAgICAgLm1hcCgoZW50cnkpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IHJlc291cmNlID0gdGhpcy5jbG91ZEZvcm1hdGlvblJlc291cmNlKGVudHJ5KTtcbiAgICAgICAgICAgIGNvbnN0IG93bmVyID0gU3RhY2sub2YocmVzb3VyY2UpO1xuICAgICAgICAgICAgY29uc3QgbG9naWNhbElkID0gU3RyaW5nKG93bmVyLnJlc29sdmUocmVzb3VyY2UubG9naWNhbElkKSk7XG4gICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICBvd25lcixcbiAgICAgICAgICAgICAgLy8gQSBDbG91ZEZvcm1hdGlvbiBsb2dpY2FsIGlkIGlzIHVuaXF1ZSBvbmx5IGluc2lkZSBvbmUgdGVtcGxhdGUsXG4gICAgICAgICAgICAgIC8vIHNvIHRoZSBjb21wYXJpc29uIHJ1bnMgb24gYW4gaWRlbnRpdHkgdGhhdCBpcyB1bmlxdWUgYWNyb3NzIHRoZVxuICAgICAgICAgICAgICAvLyB3aG9sZSBjb250ZXh0OiB0aGUgb3duaW5nIHN0YWNrJ3MgY29uc3RydWN0IHBhdGggYW5kIHRoZVxuICAgICAgICAgICAgICAvLyB0ZW1wbGF0ZS1sb2NhbCBsb2dpY2FsIGlkIChTQU5JVFktQVQtTjMtMDUpLiBUaGUgYXJ0aWZhY3Qgcm93XG4gICAgICAgICAgICAgIC8vIGtlZXBzIHRoZSB0ZW1wbGF0ZS1sb2NhbCBpZCwgd2hpY2ggaXMgd2hhdCB0aGUgaW5zdGFsbGVyIGpvaW5zXG4gICAgICAgICAgICAgIC8vIG9uLlxuICAgICAgICAgICAgICBpZGVudGl0eTogYCR7b3duZXIubm9kZS5wYXRofS8ke2xvZ2ljYWxJZH1gLFxuICAgICAgICAgICAgICBpbnB1dDoge1xuICAgICAgICAgICAgICAgIC4uLihlbnRyeS5uYW1lICE9PSB1bmRlZmluZWQgPyB7IG5hbWU6IGVudHJ5Lm5hbWUgfSA6IHt9KSxcbiAgICAgICAgICAgICAgICB0eXBlOiBlbnRyeS50eXBlLFxuICAgICAgICAgICAgICAgIGxvZ2ljYWxJZCxcbiAgICAgICAgICAgICAgICAuLi4oZW50cnkuZ2VuZXJhdGVkID8geyBnZW5lcmF0ZWQ6IHRydWUgfSA6IHt9KSxcbiAgICAgICAgICAgICAgfSBhcyBBcHBUaGVvcnlEZXJpdmVkTmFtZUlucHV0LFxuICAgICAgICAgICAgfTtcbiAgICAgICAgICB9KVxuICAgICAgICAgIC8vIEEgcmVzb3VyY2UgZGVjbGFyZWQgdHdpY2UgaXMgb25lIHJlc291cmNlOiBpdCBpcyBhZG1pdHRlZCwgYW5kIHRoZVxuICAgICAgICAgIC8vIGFydGlmYWN0IGxpc3RzIGl0IG9uY2UuXG4gICAgICAgICAgLmZpbHRlcigoZGVjbGFyYXRpb24pID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGtleSA9IFtcbiAgICAgICAgICAgICAgZGVjbGFyYXRpb24uaWRlbnRpdHksXG4gICAgICAgICAgICAgIGRlY2xhcmF0aW9uLmlucHV0LnR5cGUsXG4gICAgICAgICAgICAgIGRlY2xhcmF0aW9uLmlucHV0Lm5hbWUgPz8gXCJcIixcbiAgICAgICAgICAgICAgZGVjbGFyYXRpb24uaW5wdXQuZ2VuZXJhdGVkID09PSB0cnVlID8gXCJnZW5lcmF0ZWRcIiA6IFwibmFtZWRcIixcbiAgICAgICAgICAgIF0uam9pbihcIlxcdTAwMDBcIik7XG4gICAgICAgICAgICBpZiAoZGVjbGFyZWRPbmNlLmhhcyhrZXkpKSByZXR1cm4gZmFsc2U7XG4gICAgICAgICAgICBkZWNsYXJlZE9uY2UuYWRkKGtleSk7XG4gICAgICAgICAgICByZXR1cm4gdHJ1ZTtcbiAgICAgICAgICB9KTtcblxuICAgICAgICBsZXQgYXJ0aWZhY3Q6IEFwcFRoZW9yeURlcml2ZWROYW1lW10gPSBbXTtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICBhcnRpZmFjdCA9IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLnN5bnRoQ2hlY2soXG4gICAgICAgICAgICBkZWNsYXJhdGlvbnMubWFwKChkZWNsYXJhdGlvbikgPT4gKHsgLi4uZGVjbGFyYXRpb24uaW5wdXQsIGxvZ2ljYWxJZDogZGVjbGFyYXRpb24uaWRlbnRpdHkgfSkpLFxuICAgICAgICAgICk7XG4gICAgICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgICAgZXJyb3JzLnB1c2goXG4gICAgICAgICAgICBgQXBwVGhlb3J5TmFtaW5nQ29udGV4dCAke1N0cmluZygoZXJyb3IgYXMgRXJyb3IpLm1lc3NhZ2UpfTsgdHdvIGRpZmZlcmVudCBsb2dpY2FsIHJlc291cmNlcyBpbiBvbmUgbmFtaW5nIGNvbnRleHQgY2Fubm90IHNoYXJlIGEgcGh5c2ljYWwgbmFtZSBpbiB0aGUgc2FtZSBzY29wZWAsXG4gICAgICAgICAgKTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoZXJyb3JzLmxlbmd0aCA+IDApIHJldHVybiBlcnJvcnM7XG5cbiAgICAgICAgLy8gRXZlcnkgZW50cnkgaXMgYXR0cmlidXRhYmxlIHRvIHRoZSBzdGFjayB3aG9zZSB0ZW1wbGF0ZSBob2xkcyBpdHNcbiAgICAgICAgLy8gbG9naWNhbCBpZCwgc28gYSBjb250ZXh0IHNoYXJlZCBhY3Jvc3Mgc3RhY2tzIGVtaXRzIG9uZSBkb2N1bWVudCBwZXJcbiAgICAgICAgLy8gc3RhY2sgaW4gdGhhdCBzdGFjaydzIG93biBge3N0YWNrfS5tZXRhZGF0YS5qc29uYCAoY29udHJhY3Qgc2VjdGlvblxuICAgICAgICAvLyAxMS40KS4gVGhlIHJlZnVzYWwgYWJvdmUgc3RpbGwgc3BhbnMgdGhlIHdob2xlIGNvbnRleHQ6IHR3byBzdGFja3MgaW5cbiAgICAgICAgLy8gb25lIGNvbnRleHQgdGhhdCBkZXJpdmUgdGhlIHNhbWUgbmFtZSBpbiBvbmUgc2NvcGUgYXJlIG9uZSBjb2xsaXNpb24uXG4gICAgICAgIGNvbnN0IGJ5U3RhY2sgPSBuZXcgTWFwPFN0YWNrLCBBcHBUaGVvcnlEZXJpdmVkTmFtZVtdPigpO1xuICAgICAgICBkZWNsYXJhdGlvbnMuZm9yRWFjaCgoZGVjbGFyYXRpb24sIGluZGV4KSA9PiB7XG4gICAgICAgICAgY29uc3Qgcm93cyA9IGJ5U3RhY2suZ2V0KGRlY2xhcmF0aW9uLm93bmVyKSA/PyBbXTtcbiAgICAgICAgICBjb25zdCByb3cgPSBhcnRpZmFjdFtpbmRleF0gYXMgQXBwVGhlb3J5RGVyaXZlZE5hbWU7XG4gICAgICAgICAgcm93cy5wdXNoKHsgLi4ucm93LCBsb2dpY2FsSWQ6IChkZWNsYXJhdGlvbi5pbnB1dCBhcyBBcHBUaGVvcnlEZXJpdmVkTmFtZUlucHV0KS5sb2dpY2FsSWQgfSk7XG4gICAgICAgICAgYnlTdGFjay5zZXQoZGVjbGFyYXRpb24ub3duZXIsIHJvd3MpO1xuICAgICAgICB9KTtcblxuICAgICAgICAvLyBTY2VuYXJpbyA0OiBldmVyeSBzeW50aCB3aXRoIGEgbmFtaW5nIGNvbnRleHQgZW1pdHMgdGhlIGFydGlmYWN0LCBzbyBhXG4gICAgICAgIC8vIGNvbnRleHQgd2hvc2UgZGVjbGFyYXRpb25zIGFsbCBhdHRyaWJ1dGUgdG8gb3RoZXIgc3RhY2tzIHN0aWxsIGxlYXZlc1xuICAgICAgICAvLyBhbiBleHBsaWNpdCAoZW1wdHkpIGRvY3VtZW50IG9uIGl0cyBvd24gc3RhY2ssIGFuZCB0aGUgaW5zdGFsbGVyIGNhblxuICAgICAgICAvLyB0ZWxsIFwiZGVjbGFyZXMgbm90aGluZ1wiIGZyb20gXCJubyBuYW1pbmcgY29udGV4dCBhdCBhbGxcIiAoc2NlbmFyaW8gNSkuXG4gICAgICAgIGNvbnN0IG93blN0YWNrID0gdGhpcy5vd25pbmdTdGFjaygpO1xuICAgICAgICBpZiAob3duU3RhY2sgIT09IHVuZGVmaW5lZCAmJiAhYnlTdGFjay5oYXMob3duU3RhY2spKSB7XG4gICAgICAgICAgYnlTdGFjay5zZXQob3duU3RhY2ssIFtdKTtcbiAgICAgICAgfVxuXG4gICAgICAgIGZvciAoY29uc3QgW293bmVyLCBlbnRyaWVzXSBvZiBieVN0YWNrKSB7XG4gICAgICAgICAgY29uc3QgZG9jdW1lbnQ6IEFwcFRoZW9yeURlcml2ZWROYW1lcyA9IHtcbiAgICAgICAgICAgIGNvbnRyYWN0OiBSRVNPVVJDRV9OQU1JTkdfQ09OVFJBQ1QsXG4gICAgICAgICAgICBzY2hlbWE6IERFUklWRURfTkFNRVNfU0NIRU1BLFxuICAgICAgICAgICAgY29udGV4dDogdGhpcy52YWx1ZXMoKSxcbiAgICAgICAgICAgIGVudHJpZXMsXG4gICAgICAgICAgfTtcbiAgICAgICAgICBvd25lci5ub2RlLmFkZE1ldGFkYXRhKERFUklWRURfTkFNRVNfTUVUQURBVEFfS0VZLCBKU09OLnBhcnNlKEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLmRlcml2ZWROYW1lc0pzb24oZG9jdW1lbnQpKSk7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIFtdO1xuICAgICAgfSxcbiAgICB9KTtcbiAgfVxuXG4gIC8qKlxuICAgKiBXaGV0aGVyIHRoZSBzdGFuZGFyZCBsb2dnaW5nIHByb2ZpbGUgaXMgYWN0aXZlLlxuICAgKi9cbiAgcHVibGljIGdldCBzdGFuZGFyZExvZ2dpbmcoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMubG9nZ2luZ1Byb2ZpbGUgPT09IEFwcFRoZW9yeUxvZ2dpbmdQcm9maWxlLlNUQU5EQVJEO1xuICB9XG5cbiAgLyoqXG4gICAqIFRoZSBjb250ZXh0IHZhbHVlcyBhcyBhIGpzaWkgc3RydWN0LlxuICAgKi9cbiAgcHVibGljIHZhbHVlcygpOiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0VmFsdWVzIHtcbiAgICByZXR1cm4ge1xuICAgICAgbmFtZXNwYWNlOiB0aGlzLm5hbWVzcGFjZSxcbiAgICAgIGFwcDogdGhpcy5hcHAsXG4gICAgICBzdGFnZTogdGhpcy5zdGFnZSxcbiAgICAgIGFjY291bnQ6IHRoaXMuYWNjb3VudCxcbiAgICAgIHJlZ2lvbjogdGhpcy5yZWdpb24sXG4gICAgICBwaW5zOiB0aGlzLnBpbnMsXG4gICAgICBnZW5lcmF0ZWQ6IHRoaXMuZ2VuZXJhdGVkLFxuICAgICAgaG9zdGVkOiB0aGlzLmhvc3RlZCxcbiAgICAgIG5hbWluZ1Byb2ZpbGU6IHRoaXMubmFtaW5nUHJvZmlsZSxcbiAgICAgIGxvZ2dpbmdQcm9maWxlOiB0aGlzLmxvZ2dpbmdQcm9maWxlLFxuICAgICAgcmV0ZW50aW9uRGF5czogdGhpcy5yZXRlbnRpb25EYXlzLFxuICAgIH07XG4gIH1cblxuICAvKipcbiAgICogQ29tcG9zZSB0aGUgcGh5c2ljYWwgbmFtZSBvZiBvbmUgcmVzb3VyY2UgdW5kZXIgdGhpcyBjb250ZXh0LlxuICAgKi9cbiAgcHVibGljIHBoeXNpY2FsTmFtZShyZXNvdXJjZVR5cGU6IHN0cmluZywgbG9naWNhbDogc3RyaW5nKTogQXBwVGhlb3J5UGh5c2ljYWxOYW1lIHtcbiAgICBjb25zdCBjb21wb3NlZCA9IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLnBoeXNpY2FsTmFtZSh0aGlzLnZhbHVlcygpLCByZXNvdXJjZVR5cGUsIGxvZ2ljYWwpO1xuICAgIHRoaXMuY29uc3VtZWQuYWRkKGAke3Jlc291cmNlVHlwZX06JHtsb2dpY2FsfWApO1xuICAgIHJldHVybiBjb21wb3NlZDtcbiAgfVxuXG4gIC8qKlxuICAgKiBEZWNsYXJlIHRoZSBDbG91ZEZvcm1hdGlvbiByZXNvdXJjZSB0aGF0IGNhcnJpZXMgb25lIGNvbXBvc2VkIG5hbWVcbiAgICogKGNvbnRyYWN0IHNlY3Rpb24gMTEuNCkuXG4gICAqXG4gICAqIFN5bnRoZXNpcyByZWZ1c2VzIHR3byBkaWZmZXJlbnQgbG9naWNhbCByZXNvdXJjZXMgaW4gb25lIG5hbWluZyBjb250ZXh0IHRoYXRcbiAgICogZGVyaXZlIHRoZSBzYW1lIG5hbWUgaW4gdGhlIHNhbWUgbmFtaW5nIHNjb3BlLCBhbmQgZW1pdHMgdGhlIGRlcml2ZWQtbmFtZVxuICAgKiBhcnRpZmFjdCB0aGUgbmFtZSByZXNlcnZhdGlvbiBpbmRleCByZXNlcnZlcy4gQSBjb25zdHJ1Y3QgZGVjbGFyZXMgZXZlcnlcbiAgICogcGh5c2ljYWxseSBuYW1lZCByZXNvdXJjZSBpdCBjcmVhdGVzOyBhbiBhcHBsaWNhdGlvbiB0aGF0IG5hbWVzIGl0cyBvd25cbiAgICogcmVzb3VyY2Ugd2l0aCBgcGh5c2ljYWxOYW1lYCBkZWNsYXJlcyBpdCBoZXJlIG9uY2UgdGhlIHJlc291cmNlIGV4aXN0cywgc29cbiAgICogdGhlIGFydGlmYWN0IGNvdmVycyBpdCB0b28uXG4gICAqXG4gICAqIEEgbmFtZSBBcHBUaGVvcnkgb25seSB3aXJlcyBmb3IgYSByZXNvdXJjZSBhbm90aGVyIHN0YWNrIG93bnMsIHN1Y2ggYXNcbiAgICogYEFwcFRoZW9yeVNzclNpdGVgJ3MgSVNSIG1ldGFkYXRhIHRhYmxlLCB0YWtlcyBubyBkZWNsYXJhdGlvbiBoZXJlOiB0aGF0XG4gICAqIHN0YWNrIGRlY2xhcmVzIGl0cyBvd24gcmVzb3VyY2UuXG4gICAqXG4gICAgICogQSBgbG9nX2dyb3VwYCB0eXBlIGRlY2xhcmVzIGEgbG9nLXNvdXJjZSBuYW1lIChjb250cmFjdCBzZWN0aW9uIDMpOiBhIGxvZ1xuICAgKiBncm91cCB0YWtlcyBubyBwaW4gb3IgZ2VuZXJhdGVkIGVudHJ5LlxuICAgKlxuICAgKiBUaGUgZW1pdHRlZCBkZXJpdmVkLW5hbWUgYXJ0aWZhY3QgY2FycmllcyB0aGUgaG9zdGVkIG5hbWVzIG9mIGEgaG9zdGVkXG4gICAqIGNvbnRleHQgdmVyYmF0aW0sIGJlY2F1c2UgZXZlcnkgZGVjbGFyYXRpb24gY29tcG9zZXMgdGhyb3VnaCB0aGlzIGNvbnRleHRcbiAgICogKGNvbnRyYWN0IHNlY3Rpb24gMTEuNCwgcjUpLiBUaGUgYXJ0aWZhY3QncyBgY29udGV4dC5uYW1lc3BhY2VgIGlzIHRoZVxuICAgKiB0ZW5hbnQgbmFtZXNwYWNlIGZvciBhIGhvc3RlZCBkZXBsb3ltZW50IGFuZCBgdGhlb3J5Y2xvdWRgIGZvciBhIHBsYXRmb3JtXG4gICAqIGFwcCwgc28gdGhlIHJlYWRlciBjYW4gdGVsbCB0aGUgdHdvIGFwYXJ0OyB0aGUgd2lyZSBzY2hlbWEgaXMgdW5jaGFuZ2VkIGFuZFxuICAgKiBhIHBsYXRmb3JtIGFwcCdzIGFydGlmYWN0IHN0YXlzIGJ5dGUtaWRlbnRpY2FsLlxuICAgKi9cbiAgcHVibGljIGRlY2xhcmVOYW1lKHJlc291cmNlVHlwZTogc3RyaW5nLCBsb2dpY2FsOiBzdHJpbmcsIHJlc291cmNlOiBJQ29uc3RydWN0KTogdm9pZCB7XG4gICAgdGhpcy5hc3NlcnRTYW1lU3RhZ2UocmVzb3VyY2VUeXBlLCByZXNvdXJjZSk7XG4gICAgaWYgKHJlc291cmNlVHlwZSA9PT0gXCJsb2dfZ3JvdXBcIikge1xuICAgICAgY29uc3QgbmFtZSA9IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLmxvZ0dyb3VwTmFtZSh0aGlzLnZhbHVlcygpLCBsb2dpY2FsKTtcbiAgICAgIHRoaXMuZGVjbGFyZWQucHVzaCh7IHR5cGU6IHJlc291cmNlVHlwZSwgbG9naWNhbCwgbmFtZSwgZ2VuZXJhdGVkOiBmYWxzZSwgcmVzb3VyY2UgfSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGNvbnN0IGNvbXBvc2VkID0gdGhpcy5waHlzaWNhbE5hbWUocmVzb3VyY2VUeXBlLCBsb2dpY2FsKTtcbiAgICB0aGlzLmRlY2xhcmVkLnB1c2goe1xuICAgICAgdHlwZTogcmVzb3VyY2VUeXBlLFxuICAgICAgbG9naWNhbCxcbiAgICAgIC4uLihjb21wb3NlZC5nZW5lcmF0ZWQgPyB7fSA6IHsgbmFtZTogY29tcG9zZWQubmFtZSB9KSxcbiAgICAgIGdlbmVyYXRlZDogY29tcG9zZWQuZ2VuZXJhdGVkID09PSB0cnVlLFxuICAgICAgcmVzb3VyY2UsXG4gICAgfSk7XG4gIH1cblxuICAvKipcbiAgICogRGVjbGFyZSB0aGUgQ2xvdWRGb3JtYXRpb24gcmVzb3VyY2UgdGhhdCBjYXJyaWVzIG9uZSBuYW1lIHRoZSBjb250cmFjdCBmaXhlc1xuICAgKiByYXRoZXIgdGhhbiBkZXJpdmVzIChjb250cmFjdCBzZWN0aW9uIDExLjQpLlxuICAgKlxuICAgKiBUd28gbmFtZXMgQXBwVGhlb3J5IGNyZWF0ZXMgZmFsbCBvdXRzaWRlIHRoZSBkZXJpdmF0aW9uIHRhYmxlOiB0aGUgTGFtYmRhXG4gICAqIHNlcnZpY2UgbG9nIGdyb3VwIGAvYXdzL2xhbWJkYS97ZnVuY3Rpb24gbmFtZX1gLCBhbmQgdGhlIHZpc2liaWxpdHkgbWFuaWZlc3RcbiAgICogcGFyYW1ldGVyIGAvdGhlb3J5Y2xvdWQvdmlzaWJpbGl0eS97YXBwfS97c3RhZ2V9L21hbmlmZXN0YCAoY29udHJhY3Qgc2VjdGlvblxuICAgKiA2KS4gVGhleSBhcmUgc3RpbGwgbmFtZXMgdGhlIGNvbnRleHQgZGV0ZXJtaW5lcyBhbmQgcmVzb3VyY2VzIHRoZSBzdGFja1xuICAgKiBjcmVhdGVzLCBzbyB0aGUgYXJ0aWZhY3QgY2FycmllcyB0aGVtOyB0aGUgcmVzZXJ2ZWQgc2NvcGUgaXMgdGhlIHR5cGUncyBzY29wZVxuICAgKiBmcm9tIGNvbnRyYWN0IHNlY3Rpb24gMTEuMS5cbiAgICpcbiAgICogQW4gYXBwbGljYXRpb24gdGhhdCBuYW1lcyBpdHMgb3duIHJlc291cmNlIHdpdGggYSBmaXhlZCBjb250cmFjdCBwYXRoXG4gICAqIGRlY2xhcmVzIGl0IGhlcmUgdG9vLCBzbyB0aGUgYXJ0aWZhY3QgY292ZXJzIGl0LlxuICAgKlxuICAgKiBBIGZpeGVkIG5hbWUgaXMgc3RpbGwgYSBwaHlzaWNhbCBuYW1lIG9mIGl0cyB0eXBlLCBzbyBpdCBtdXN0IHNhdGlzZnkgdGhlXG4gICAqIGNoYXJhY3RlciBhbmQgc2hhcGUgcnVsZXMgb2YgdGhlIGNvbnRyYWN0J3Mgc2VjdGlvbiAyIHJ1bGUgdGFibGUgZm9yIHRoYXRcbiAgICogdHlwZSAobGVuZ3RoLCBjaGFyc2V0LCB0aGUgUzMgc3RhcnQvZW5kIHJ1bGUsIHRoZSBTU00gYW5kIEtNUyBwYXRoIHJ1bGVzLFxuICAgKiB0aGUgc2VjcmV0IHN1ZmZpeCBydWxlKS4gQSBuYW1lIG91dHNpZGUgdGhlbSBmYWlscyBzeW50aGVzaXMgaW5zdGVhZCBvZlxuICAgKiBlbnRlcmluZyB0aGUgYXJ0aWZhY3QgYXMgYSBuYW1lIHRoZSBpbnN0YWxsZXIgY2FuIG5ldmVyIGNyZWF0ZVxuICAgKiAoU0FOSVRZLUFULU4zLTA4KS5cbiAgICpcbiAgICogQSBmaXhlZCBgbG9nX2dyb3VwYCBuYW1lIGlzIG5hcnJvd2VkIGZ1cnRoZXIsIGJlY2F1c2UgYSBsb2ctZ3JvdXAgbmFtZSBpc1xuICAgKiBlaXRoZXIgdGhpcyBjb250ZXh0J3Mgb3duIGxvZyBzb3VyY2Ugb3IgdGhlIExhbWJkYSBzZXJ2aWNlIHBhdGggYW5kIG5vdGhpbmdcbiAgICogZWxzZTogdGhlIHN0cnVjdHVyYWwgY2hlY2sgaW4gYHZhbGlkYXRlUGh5c2ljYWxOYW1lYCBjYW5ub3Qga25vdyB0aGUgYm91bmRcbiAgICogcHJlZml4LCBzbyB0aGUgY29udGV4dCBjb21wbGV0ZXMgaXQgaGVyZSAoc2VlXG4gICAqIGBhc3NlcnRGaXhlZExvZ0dyb3VwTmFtZWApLlxuICAgKi9cbiAgcHVibGljIGRlY2xhcmVGaXhlZE5hbWUocmVzb3VyY2VUeXBlOiBzdHJpbmcsIG5hbWU6IHN0cmluZywgcmVzb3VyY2U6IElDb25zdHJ1Y3QpOiB2b2lkIHtcbiAgICAvLyBBIHR5cGUgb3V0c2lkZSBjb250cmFjdCBzZWN0aW9uIDIgaGFzIG5vIHN0YXRlZCBzY29wZSwgc28gaXQgY2Fubm90IGJlXG4gICAgLy8gcmVzZXJ2ZWQ6IGRlY2xhcmUgaXQgYW5kIHN5bnRoZXNpcyBmYWlscyBjbG9zZWQuXG4gICAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcubmFtaW5nU2NvcGUocmVzb3VyY2VUeXBlKTtcbiAgICBpZiAoVG9rZW4uaXNVbnJlc29sdmVkKG5hbWUpKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlOYW1pbmdDb250ZXh0IGNhbm5vdCBkZWNsYXJlICR7cmVzb3VyY2VUeXBlfSBiZWNhdXNlIHRoZSBuYW1lIGlzIGFuIHVucmVzb2x2ZWQgdG9rZW47IGEgbmFtZSB0aGUgYXJ0aWZhY3QgcmVzZXJ2ZXMgbXVzdCBiZSByZXNvbHZhYmxlIGF0IHN5bnRoZXNpc2AsXG4gICAgICApO1xuICAgIH1cbiAgICBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy52YWxpZGF0ZVBoeXNpY2FsTmFtZShyZXNvdXJjZVR5cGUsIG5hbWUpO1xuICAgIHRoaXMuYXNzZXJ0U2FtZVN0YWdlKHJlc291cmNlVHlwZSwgcmVzb3VyY2UpO1xuICAgIGlmIChyZXNvdXJjZVR5cGUgPT09IFwibG9nX2dyb3VwXCIpIHtcbiAgICAgIHRoaXMuYXNzZXJ0Rml4ZWRMb2dHcm91cE5hbWUobmFtZSk7XG4gICAgfVxuICAgIHRoaXMuZGVjbGFyZWQucHVzaCh7IHR5cGU6IHJlc291cmNlVHlwZSwgbG9naWNhbDogbmFtZSwgbmFtZSwgZ2VuZXJhdGVkOiBmYWxzZSwgcmVzb3VyY2UgfSk7XG4gIH1cblxuICAvKipcbiAgICogVGhlIENsb3VkRm9ybWF0aW9uIHJlc291cmNlIGEgZGVjbGFyYXRpb24gbmFtZXMuIFRoZSBjb25zdHJ1Y3QncyBkZWZhdWx0XG4gICAqIGNoaWxkIGlzIHRoZSBMMSByZXNvdXJjZSBhIGNvbnN0cnVjdCBjcmVhdGVzIGZvciBpdHNlbGYsIHNvIGFuIEwyIGNvbnN0cnVjdFxuICAgKiBpcyB0aGUgZXhwZWN0ZWQgYXJndW1lbnQuXG4gICAqL1xuICBwcml2YXRlIGNsb3VkRm9ybWF0aW9uUmVzb3VyY2UoZGVjbGFyYXRpb246IEFwcFRoZW9yeU5hbWVEZWNsYXJhdGlvbik6IENmblJlc291cmNlIHtcbiAgICBjb25zdCByZXNvdXJjZTogSUNvbnN0cnVjdCA9IGRlY2xhcmF0aW9uLnJlc291cmNlO1xuICAgIGNvbnN0IGNhbmRpZGF0ZTogSUNvbnN0cnVjdCB8IHVuZGVmaW5lZCA9XG4gICAgICByZXNvdXJjZSBpbnN0YW5jZW9mIENmblJlc291cmNlID8gcmVzb3VyY2UgOiByZXNvdXJjZS5ub2RlLmRlZmF1bHRDaGlsZDtcbiAgICBpZiAoIShjYW5kaWRhdGUgaW5zdGFuY2VvZiBDZm5SZXNvdXJjZSkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgY2Fubm90IGRlY2xhcmUgJHtkZWNsYXJhdGlvbi50eXBlfToke2RlY2xhcmF0aW9uLmxvZ2ljYWx9IGJlY2F1c2UgJHtyZXNvdXJjZS5ub2RlLnBhdGh9IGhhcyBubyBDbG91ZEZvcm1hdGlvbiByZXNvdXJjZSBhcyBpdHMgZGVmYXVsdCBjaGlsZDsgZGVjbGFyZSB0aGUgY29uc3RydWN0IHRoYXQgb3ducyB0aGUgbmFtZWQgcmVzb3VyY2VgLFxuICAgICAgKTtcbiAgICB9XG4gICAgcmV0dXJuIGNhbmRpZGF0ZTtcbiAgfVxuXG4gIC8qKlxuICAgKiBSZWZ1c2UgYSBkZWNsYXJhdGlvbiB3aG9zZSBvd25pbmcgc3RhY2sgaXMgaW4gYSBkaWZmZXJlbnQgQ0RLIFN0YWdlIGZyb20gdGhlXG4gICAqIGNvbnRleHQgKFNBTklUWS1BVC1OMy0wMikuXG4gICAqXG4gICAqIEVhY2ggU3RhZ2UgaXMgYSBzZXBhcmF0ZSBjbG91ZCBhc3NlbWJseSwgYW5kIENESyB2YWxpZGF0ZXMgYSB0cmVlIHN0YWdlIGJ5XG4gICAqIHN0YWdlLCBzbyB0aGUgc3ludGggY2hlY2sgbmV2ZXIgc2VlcyB0aGUgb3RoZXIgYXNzZW1ibHk6IGEgY29udGV4dCBhYm92ZSBhXG4gICAqIFN0YWdlIGNhbm5vdCBjb21wYXJlIGl0cyBuYW1lcywgYW5kIGEgZG9jdW1lbnQgd3JpdHRlbiBhZnRlciB0aGF0IGFzc2VtYmx5XG4gICAqIGV4aXN0cyBpcyBzaWxlbnRseSBsb3N0LiBBIGNvbnRleHQgYW5kIGV2ZXJ5IHN0YWNrIGRlY2xhcmluZyB0aHJvdWdoIGl0XG4gICAqIHRoZXJlZm9yZSBiZWxvbmcgdG8gb25lIFN0YWdlIChvciB0byBub25lLCBhdCB0aGUgQXBwIHJvb3QpLlxuICAgKi9cbiAgcHJpdmF0ZSBhc3NlcnRTYW1lU3RhZ2UocmVzb3VyY2VUeXBlOiBzdHJpbmcsIHJlc291cmNlOiBJQ29uc3RydWN0KTogdm9pZCB7XG4gICAgY29uc3Qgb3duZXJTdGFnZSA9IFN0YWdlLm9mKFN0YWNrLm9mKHJlc291cmNlKSk7XG4gICAgY29uc3QgY29udGV4dFN0YWdlID0gU3RhZ2Uub2YodGhpcyk7XG4gICAgaWYgKG93bmVyU3RhZ2UgPT09IGNvbnRleHRTdGFnZSkgcmV0dXJuO1xuICAgIC8vIGBBcHBgIGlzIGEgYFN0YWdlYCBpbiBDREssIHNvIGEgY29uc3RydWN0IGFib3ZlIHRoZSBzdGFja3MgcmVwb3J0cyB0aGUgQXBwXG4gICAgLy8gaXRzZWxmIGFzIGl0cyBTdGFnZTsgdGhhdCBpcyB0aGUgQXBwIHJvb3QsIG5vdCBhIFN0YWdlIHRoZSBjYWxsZXIgbmFtZWQuXG4gICAgY29uc3QgZGVzY3JpYmUgPSAoc3RhZ2U6IFN0YWdlIHwgdW5kZWZpbmVkKTogc3RyaW5nID0+XG4gICAgICBzdGFnZSA9PT0gdW5kZWZpbmVkIHx8IEFwcC5pc0FwcChzdGFnZSkgPyBcInRoZSBBcHAgcm9vdFwiIDogYFN0YWdlICR7c3RhZ2Uubm9kZS5wYXRofWA7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgY2Fubm90IGRlY2xhcmUgJHtyZXNvdXJjZVR5cGV9IGluICR7U3RhY2sub2YocmVzb3VyY2UpLm5vZGUucGF0aH0gYmVjYXVzZSB0aGUgb3duaW5nIHN0YWNrIGlzIGluICR7ZGVzY3JpYmUob3duZXJTdGFnZSl9IHdoaWxlIHRoZSBuYW1pbmcgY29udGV4dCBpcyBpbiAke2Rlc2NyaWJlKGNvbnRleHRTdGFnZSl9OyBhIG5hbWluZyBjb250ZXh0IGFuZCBldmVyeSBzdGFjayB0aGF0IGRlY2xhcmVzIHRocm91Z2ggaXQgbXVzdCBzaXQgaW4gdGhlIHNhbWUgU3RhZ2UsIGJlY2F1c2UgZWFjaCBTdGFnZSBpcyBhIHNlcGFyYXRlIGNsb3VkIGFzc2VtYmx5IHdob3NlIGRlcml2ZWQtbmFtZSBhcnRpZmFjdCB0aGUgc3ludGggY2hlY2sgY2Fubm90IGNvbXBhcmUgd2l0aCBhbm90aGVyIFN0YWdlJ3NgLFxuICAgICk7XG4gIH1cblxuICAvKipcbiAgICogQWRtaXQgb25seSB0aGUgdHdvIGZpeGVkIGxvZy1ncm91cCBzaGFwZXMgY29udHJhY3Qgc2VjdGlvbiAzIHN0YXRlcyBmb3IgYVxuICAgKiBsb2cgZ3JvdXAgdGhpcyBjb250ZXh0IG93bnMgKFNBTklUWS1BVC1OMy0wOCwgcm91bmQgNCkuXG4gICAqXG4gICAqIEEgbG9nIGdyb3VwIGlzIGVpdGhlciBhIGxvZyBzb3VyY2Ugb2YgdGhpcyBjb250ZXh0IOKAlFxuICAgKiBgdGhlb3J5Y2xvdWRfe25hbWVzcGFjZX1fe2FwcH1fe3N0YWdlfV97bG9naWNhbH1gLCBidWlsdCBmcm9tIHRoaXNcbiAgICogY29udGV4dCdzIG93biBuYW1lc3BhY2UsIGFwcCBhbmQgc3RhZ2Ug4oCUIG9yIHRoZSBMYW1iZGEgc2VydmljZSBwYXRoXG4gICAqIGAvYXdzL2xhbWJkYS97ZnVuY3Rpb24gbmFtZX1gLiBgdmFsaWRhdGVQaHlzaWNhbE5hbWVgIGFscmVhZHkgcmVmdXNlZCBldmVyeVxuICAgKiBvdGhlciBgL2AtYmVhcmluZyBzaGFwZSwgYnV0IGl0IGlzIHN0cnVjdHVyYWw6IGl0IGhvbGRzIG5vIGNvbnRleHQgdmFsdWVzLFxuICAgKiBzbyBpdCBhZG1pdHMgYW55IGAvYC1mcmVlIG5hbWUsIGluY2x1ZGluZyBvbmUgdGhhdCBpcyBubyBsb2cgc291cmNlIGF0IGFsbFxuICAgKiAoYG9yZGVyc2ApIG9yIG9uZSBzaGFwZWQgZm9yIGFub3RoZXIgY29udGV4dFxuICAgKiAoYHRoZW9yeWNsb3VkX290aGVyX2FwcF9sYWJfeGApLiBCb3RoIHdvdWxkIGVudGVyIHRoZSBhcnRpZmFjdCBhcyBuYW1lcyB0aGVcbiAgICogaW5zdGFsbGVyIHJlc2VydmVzIGFuZCB0aGlzIGFwcCdzIGxvZ2dpbmcgbmV2ZXIgd3JpdGVzLCBzbyB0aGUgY29udGV4dFxuICAgKiBjb21wbGV0ZXMgdGhlIHJ1bGUgd2hlcmUgdGhlIGJvdW5kIHByZWZpeCBpcyBrbm93bi5cbiAgICovXG4gIHByaXZhdGUgYXNzZXJ0Rml4ZWRMb2dHcm91cE5hbWUobmFtZTogc3RyaW5nKTogdm9pZCB7XG4gICAgLy8gVGhlIExhbWJkYSBzZXJ2aWNlIHBhdGggaXMgdGhlIG9uZSBzaGFwZSB0aGF0IGNhcnJpZXMgYSBgL2A6IGl0cyBmdW5jdGlvblxuICAgIC8vIG5hbWUgd2FzIGFscmVhZHkgY2hlY2tlZCBhZ2FpbnN0IHRoZSBsYW1iZGFfZnVuY3Rpb24gcm93LlxuICAgIGlmIChuYW1lLnN0YXJ0c1dpdGgoTEFNQkRBX0xPR19HUk9VUF9MRUFEKSkgcmV0dXJuO1xuICAgIGNvbnN0IHByZWZpeCA9IHRoaXMubG9nU291cmNlUHJlZml4KCk7XG4gICAgY29uc3QgcmVtYWluZGVyID0gbmFtZS5zdGFydHNXaXRoKHByZWZpeCkgPyBuYW1lLnNsaWNlKHByZWZpeC5sZW5ndGgpIDogdW5kZWZpbmVkO1xuICAgIGlmIChyZW1haW5kZXIgIT09IHVuZGVmaW5lZCAmJiBMT0dfU09VUkNFX1JFTUFJTkRFUl9SRS50ZXN0KHJlbWFpbmRlcikpIHJldHVybjtcbiAgICBjb25zdCBxdW90ZWQgPSBxdW90ZUZvck1lc3NhZ2UobmFtZSk7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgY2Fubm90IGRlY2xhcmUgbG9nX2dyb3VwICR7cXVvdGVkfSBiZWNhdXNlIGEgZml4ZWQgbG9nLWdyb3VwIG5hbWUgaXMgZWl0aGVyIHRoaXMgY29udGV4dCdzIHNlY3Rpb24gMyBsb2cgc291cmNlLCAke0pTT04uc3RyaW5naWZ5KHByZWZpeCl9IGZvbGxvd2VkIGJ5IFwibG9nc1wiIGFuZCB0aGUgbG9naWNhbCBzb3VyY2UncyBzZWdtZW50cyBqb2luZWQgd2l0aCBcIl9cIiwgb3IgdGhlIExhbWJkYSBzZXJ2aWNlIHBhdGggJHtKU09OLnN0cmluZ2lmeShMQU1CREFfTE9HX0dST1VQX0xFQUQpfSBmb2xsb3dlZCBieSBhIG5hbWUgdGhhdCBzYXRpc2ZpZXMgdGhlIGxhbWJkYV9mdW5jdGlvbiByb3cgZm9yIGFwcCAke3RoaXMuYXBwfSwgc3RhZ2UgJHt0aGlzLnN0YWdlfSwgbmFtZXNwYWNlICR7dGhpcy5uYW1lc3BhY2V9OyBnb3QgJHtxdW90ZWR9YCxcbiAgICApO1xuICB9XG5cbiAgLyoqXG4gICAqIFRoZSBuZWFyZXN0IHN0YWNrIGFib3ZlIHRoZSBjb250ZXh0LCBpZiBpdCBoYXMgb25lLiBBIGNvbnRleHQgY3JlYXRlZCBhYm92ZVxuICAgKiB0aGUgc3RhY2tzIGhhcyBub25lOiBpdHMgYXJ0aWZhY3QgdGhlbiBhcHBlYXJzIG9uIHRoZSBzdGFja3MgaXRzXG4gICAqIGRlY2xhcmF0aW9ucyBhdHRyaWJ1dGUgdG8uXG4gICAqL1xuICBwcml2YXRlIG93bmluZ1N0YWNrKCk6IFN0YWNrIHwgdW5kZWZpbmVkIHtcbiAgICBsZXQgc2NvcGU6IElDb25zdHJ1Y3QgfCB1bmRlZmluZWQgPSB0aGlzO1xuICAgIHdoaWxlIChzY29wZSAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICBpZiAoU3RhY2suaXNTdGFjayhzY29wZSkpIHJldHVybiBzY29wZTtcbiAgICAgIHNjb3BlID0gc2NvcGUubm9kZS5zY29wZTtcbiAgICB9XG4gICAgcmV0dXJuIHVuZGVmaW5lZDtcbiAgfVxuXG4gIC8qKlxuICAgKiBUaGUgcGh5c2ljYWwgbG9nLWdyb3VwIG5hbWUgb2YgYSBsb2dpY2FsIHNvdXJjZSB1bmRlciB0aGlzIGNvbnRleHQuXG4gICAqL1xuICBwdWJsaWMgbG9nR3JvdXBOYW1lKGxvZ2ljYWw6IHN0cmluZyk6IHN0cmluZyB7XG4gICAgcmV0dXJuIEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLmxvZ0dyb3VwTmFtZSh0aGlzLnZhbHVlcygpLCBsb2dpY2FsKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBUaGUgYm91bmQgcHJlZml4IHNoYXJlZCBieSB0aGlzIGFwcCdzIGxvZyBzb3VyY2VzLlxuICAgKi9cbiAgcHVibGljIGxvZ1NvdXJjZVByZWZpeCgpOiBzdHJpbmcge1xuICAgIHJldHVybiBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy5sb2dTb3VyY2VQcmVmaXgodGhpcy52YWx1ZXMoKSk7XG4gIH1cbn1cbiJdfQ==