"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppTheoryResourceNaming = exports.AppTheoryNamingScope = exports.AppTheoryKeeperAnswer = exports.AppTheoryLoggingProfile = exports.AppTheoryNamingProfile = exports.DERIVED_NAMES_METADATA_KEY = exports.DERIVED_NAMES_SCHEMA = exports.RESOURCE_NAMING_CONTRACT = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const node_crypto_1 = require("node:crypto");
const log_source_grammar_1 = require("./private/log-source-grammar");
const string_utils_1 = require("./private/string-utils");
/**
 * The resource-naming contract this module implements.
 */
exports.RESOURCE_NAMING_CONTRACT = "theorycloud_resource_naming.v0.1";
/**
 * The schema identifier of the derived-name artifact a naming context emits.
 */
exports.DERIVED_NAMES_SCHEMA = "apptheory_resource_naming.derived_names.v1";
/**
 * The cloud-assembly metadata type that carries the derived-name artifact. The
 * artifact lands in `{stack}.metadata.json` in `cdk.out`.
 */
exports.DERIVED_NAMES_METADATA_KEY = "apptheory:resource-naming/derived-names";
/**
 * Naming profiles accepted by a naming context.
 */
var AppTheoryNamingProfile;
(function (AppTheoryNamingProfile) {
    /**
     * Names derive from the naming context.
     */
    AppTheoryNamingProfile["DERIVED"] = "derived";
    /**
     * Every name comes from a pin.
     */
    AppTheoryNamingProfile["LEGACY"] = "legacy";
})(AppTheoryNamingProfile || (exports.AppTheoryNamingProfile = AppTheoryNamingProfile = {}));
/**
 * Logging profiles accepted by a naming context.
 */
var AppTheoryLoggingProfile;
(function (AppTheoryLoggingProfile) {
    /**
     * AppTheory creates standard log groups and access logging.
     */
    AppTheoryLoggingProfile["STANDARD"] = "standard";
    /**
     * Each construct keeps its pre-contract logging behaviour.
     */
    AppTheoryLoggingProfile["LEGACY"] = "legacy";
})(AppTheoryLoggingProfile || (exports.AppTheoryLoggingProfile = AppTheoryLoggingProfile = {}));
/**
 * Keeper's answer to a reader request.
 */
var AppTheoryKeeperAnswer;
(function (AppTheoryKeeperAnswer) {
    /**
     * The source is shared and the read returned events.
     */
    AppTheoryKeeperAnswer["EVENTS"] = "events";
    /**
     * The source is shared and the read returned no events.
     */
    AppTheoryKeeperAnswer["ALLOWED_NO_EVENTS"] = "allowed_no_events";
    /**
     * The source is not shared, or the read failed closed.
     */
    AppTheoryKeeperAnswer["NOT_SHARED"] = "not_shared";
})(AppTheoryKeeperAnswer || (exports.AppTheoryKeeperAnswer = AppTheoryKeeperAnswer = {}));
/**
 * The naming scopes of contract section 11.1.
 */
var AppTheoryNamingScope;
(function (AppTheoryNamingScope) {
    /**
     * AWS keeps the name unique across the whole account, whatever the Region.
     */
    AppTheoryNamingScope["ACCOUNT"] = "account";
    /**
     * AWS keeps the name unique per account and Region.
     */
    AppTheoryNamingScope["ACCOUNT_REGION"] = "account_region";
    /**
     * AWS does not keep the name unique, so nothing is reserved for it.
     */
    AppTheoryNamingScope["NOT_UNIQUE"] = "not_unique";
})(AppTheoryNamingScope || (exports.AppTheoryNamingScope = AppTheoryNamingScope = {}));
const SEGMENT_PATTERN = log_source_grammar_1.LOGICAL_SEGMENT_PATTERN;
const LOGICAL_RE = new RegExp(`^${SEGMENT_PATTERN}(?:/${SEGMENT_PATTERN})*$`);
const APP_RE = new RegExp(`^${SEGMENT_PATTERN}$`);
const STAGE_RE = /^[a-z][a-z0-9]{0,7}$/;
const NAMESPACE_RE = new RegExp(`^${SEGMENT_PATTERN}$`);
const ACCOUNT_RE = /^[0-9]{12}$/;
const REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-[0-9]$/;
const SECRET_TAIL_RE = /-[A-Za-z0-9]{6}$/;
const S3_EDGES_RE = /^[a-z0-9].*[a-z0-9]$/;
const LOG_PREFIX = "theorycloud";
const ROLE_POLICY_MAX = 10240;
/** The longest hosted namespace label, in characters (contract section 1, r5 rev1). */
const HOSTED_NAMESPACE_MAX = 12;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const RULES = {
    s3_bucket: { kind: "s3ar", max: 63, charset: "[a-z0-9-]" },
    s3_vector_bucket: { kind: "dash", max: 63, charset: "[a-z0-9-]" },
    s3_vector_index: { kind: "dash", max: 63, charset: "[a-z0-9-]" },
    // Section 2: "255 (plain-name limit 3–255; the 1024 limit applies to the ARN
    // form)". The lower bound is part of the row, so a fixed name of one or two
    // characters is refused (SANITY-AT-N3-08).
    dynamodb_table: { kind: "dash", max: 255, min: 3, charset: "[A-Za-z0-9_.-]" },
    lambda_function: { kind: "dash", max: 64, charset: "[A-Za-z0-9_-]" },
    sqs_queue: { kind: "dash", max: 80, charset: "[A-Za-z0-9_-]" },
    sns_topic: { kind: "dash", max: 256, charset: "[A-Za-z0-9_-]" },
    secret: { kind: "path", max: 512, charset: "[A-Za-z0-9/_+=.@-]" },
    ssm_parameter: { kind: "path", max: 900, charset: "[A-Za-z0-9_./-]", lead: "/" },
    kms_alias: { kind: "path", max: 256, charset: "[A-Za-z0-9/_-]", lead: "alias/" },
    event_bus: { kind: "dash", max: 256, charset: "[A-Za-z0-9._-]" },
    event_rule: { kind: "dash", max: 64, charset: "[A-Za-z0-9._-]" },
    schedule: { kind: "dash", max: 64, charset: "[A-Za-z0-9._-]" },
    alarm: { kind: "dash", max: 255, charset: "[A-Za-z0-9_.-]" },
    dashboard: { kind: "dash", max: 255, charset: "[A-Za-z0-9_-]" },
    iam_role: { kind: "dash", max: 64, charset: "[A-Za-z0-9+=,.@_-]" },
    iam_managed_policy: { kind: "dash", max: 128, charset: "[A-Za-z0-9+=,.@_-]" },
    state_machine: { kind: "dash", max: 80, charset: "[A-Za-z0-9_-]" },
    codebuild_project: { kind: "dash", max: 150, charset: "[A-Za-z0-9_-]" },
    api_rest: { kind: "dash", max: 128, charset: "[A-Za-z0-9_-]" },
    api_http: { kind: "dash", max: 128, charset: "[A-Za-z0-9_-]" },
    api_websocket: { kind: "dash", max: 128, charset: "[A-Za-z0-9_-]" },
    log_delivery_source: { kind: "dash", max: 60, charset: "[A-Za-z0-9_-]" },
    log_delivery_destination: { kind: "dash", max: 60, charset: "[A-Za-z0-9_-]" },
    log_group: { kind: "log", max: 512, charset: "[A-Za-z0-9_-]" },
};
/**
 * The rules of one contract type, or `undefined` when the contract states none
 * (contract section 2). The lookup is an own-property check, so an inherited
 * name such as `constructor`, `toString`, `__proto__` or `hasOwnProperty` is an
 * unknown type, never a type with rules.
 */
function namingRule(resourceType) {
    if (!Object.hasOwn(RULES, resourceType))
        return undefined;
    return RULES[resourceType];
}
/**
 * API name types. The CDK defaults an API Name today, so a name for one is
 * explicit and takes a pin, never a generated entry (r3, ADV-1312-3).
 */
const API_TYPES = new Set(["api_rest", "api_http", "api_websocket"]);
/**
 * Types whose section 2 row adds the S3 start/end-alphanumeric rule.
 */
const S3_TYPES = new Set(["s3_bucket", "s3_vector_bucket", "s3_vector_index"]);
/**
 * Types whose fixed-name charset differs from the derived-name charset of their
 * section 2 row. A log group is the only one: one of its two fixed shapes is the
 * Lambda service path `/aws/lambda/{function name}` (section 3), so `/` is part
 * of the charset even though no derived log-group name contains one. The shape
 * rule below is what narrows it again: every other `/`-bearing log group is
 * refused.
 */
const FIXED_NAME_CHARSETS = new Map([["log_group", "[A-Za-z0-9_/-]"]]);
/**
 * The KMS alias path lead (contract section 2).
 */
const KMS_ALIAS_LEAD = "alias/";
/**
 * An absolute SSM parameter path: a lead `/`, then at least one non-empty
 * segment, with no empty segment anywhere (contract section 2).
 */
const SSM_PATH_RE = /^\/[^/]+(?:\/[^/]+)*$/;
/**
 * Whether a fixed log-group name is one of the two shapes contract section 3
 * states, and nothing else:
 *
 * - a log-source name, `theorycloud_{namespace}_{app}_{stage}_{logical}`. Its
 *   segments are joined with `_` precisely so the one grammar also satisfies
 *   CloudFront's `[\w-]` destination, so such a name carries no `/` at all;
 * - the Lambda service path `/aws/lambda/{function name}`, whose function name
 *   satisfies the `lambda_function` row of section 2 (length and charset).
 *
 * Any other `/`-bearing name is refused: `arbitrary/path` is neither shape
 * (SANITY-AT-N3-08).
 *
 * The log-source branch here is a shape test only, not an identity test: it
 * cannot tell whose context a name belongs to. `AppTheoryNamingContext`
 * narrows it to the context's own `theorycloud_{namespace}_{app}_{stage}_`
 * prefix and remainder grammar when it declares a fixed name.
 */
function isFixedLogGroupShape(name) {
    if (!name.includes("/"))
        return true;
    if (!name.startsWith(log_source_grammar_1.LAMBDA_LOG_GROUP_LEAD))
        return false;
    const functionName = name.slice(log_source_grammar_1.LAMBDA_LOG_GROUP_LEAD.length);
    const lambda = RULES.lambda_function;
    if (functionName.length > lambda.max)
        return false;
    if (lambda.min !== undefined && functionName.length < lambda.min)
        return false;
    return new RegExp(`^(?:${lambda.charset})+$`).test(functionName);
}
/**
 * Types AWS keeps unique across Regions (contract section 11.1).
 */
const ACCOUNT_GLOBAL_TYPES = new Set(["iam_role", "iam_managed_policy", "dashboard"]);
/**
 * API display names AWS does not keep unique, so nothing is reserved for them.
 */
const NOT_UNIQUE_TYPES = new Set(["api_rest", "api_http", "api_websocket"]);
/**
 * The refusal for a type the contract states no naming scope for: it cannot be
 * reserved, so it cannot be deployed through the index until a revision states
 * its scope.
 */
const UNKNOWN_NAMING_SCOPE = "a type with no stated naming scope cannot be reserved";
const KEEPER_ACTIONS_GROUP = ["logs:FilterLogEvents", "logs:DescribeLogStreams"];
const KEEPER_ACTIONS_STREAM = ["logs:GetLogEvents"];
function fail(message) {
    throw new Error(message);
}
/**
 * The refusal contract sections 1 and 4 state for the two live-compatibility
 * naming tools on a namespaced context: a deployment whose names carry the
 * tenant namespace takes neither the legacy profile nor a generated entry,
 * because either would produce a name with no namespace and collide across
 * tenants in a pooled account.
 */
const HOSTED_PROFILE_FAILURE = "a hosted deployment takes no legacy profile or generated entries";
function sha256Hex(text) {
    return (0, node_crypto_1.createHash)("sha256").update(text, "utf8").digest("hex");
}
function base32Lower(text) {
    const bytes = (0, node_crypto_1.createHash)("sha256").update(text, "utf8").digest();
    let bits = 0;
    let value = 0;
    let out = "";
    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += BASE32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0)
        out += BASE32[(value << (5 - bits)) & 31];
    return out;
}
function shorten(full, limit) {
    if (full.length <= limit)
        return full;
    const head = full.slice(0, limit - 9).replace(/[-_./]+$/, "");
    return `${head}-${base32Lower(full).slice(0, 8)}`;
}
function namespaceOf(values) {
    return values.namespace ?? LOG_PREFIX;
}
/**
 * Apply the hosted namespace label rule (contract section 1, r5 rev1): a
 * namespace other than the reserved platform one is at most
 * `HOSTED_NAMESPACE_MAX` characters and never starts with `aws` or `ssm`. Those
 * two prefixes are reserved by AWS, so a name carrying them cannot be created.
 */
function validateHostedNamespace(namespace) {
    if (namespace === LOG_PREFIX)
        return;
    if (namespace.length > HOSTED_NAMESPACE_MAX) {
        fail("hosted namespace longer than 12 characters");
    }
    if (namespace.startsWith("aws") || namespace.startsWith("ssm")) {
        fail("hosted namespace must not start with aws or ssm");
    }
}
/**
 * Whether every derived name carries the namespace (contract section 2, r5):
 * true for a hosted deployment and for any namespace other than the reserved
 * platform one. The platform namespace keeps the compatibility form byte for
 * byte, so the live hard gate (contract section 4) is unchanged.
 */
function namespaced(values) {
    return values.hosted === true || namespaceOf(values) !== LOG_PREFIX;
}
/**
 * The `{namespace}-{app}-{stage}-{logical}` stem of a `dash` name or an S3
 * account-regional prefix, with `/` in the logical name replaced by `-`.
 */
function dashStem(values, logical) {
    const parts = [values.app, values.stage, logical.replace(/\//g, "-")];
    if (namespaced(values))
        parts.unshift(namespaceOf(values));
    return parts.join("-");
}
/**
 * The `{namespace}/{app}/{stage}/{logical}` stem of a `path` name.
 */
function pathStem(values, logical) {
    const parts = [values.app, values.stage, logical];
    if (namespaced(values))
        parts.unshift(namespaceOf(values));
    return parts.join("/");
}
/**
 * The leading namespace component a hosted pin must carry, exactly where the
 * derived form puts it (contract section 4, r5 rev1, rev2). Containing the
 * namespace elsewhere is not enough: `shop-lab-events` is not a pin for
 * namespace `hop`.
 */
function hostedPinLead(values, rule) {
    const namespace = namespaceOf(values);
    if (rule.kind === "path")
        return `${rule.lead ?? ""}${namespace}/`;
    if (rule.kind === "log")
        return `${LOG_PREFIX}_${namespace}_`;
    return `${namespace}-`;
}
function sortedCopy(values) {
    return [...new Set(values ?? [])].sort();
}
function logPrefix(values) {
    return [LOG_PREFIX, namespaceOf(values), values.app, values.stage].join("_") + "_";
}
/**
 * The `theorycloud_resource_naming.v0.1` primitives, exposed for jsii so the Go
 * and Python CDK bindings share one implementation.
 */
class AppTheoryResourceNaming {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryResourceNaming", version: "7.11.0" };
    constructor() { }
    /**
     * Validate the bound context grammar. Throws on an invalid context.
     *
     * The naming profile and the context's own generated entries are properties of
     * the context, so a namespaced context that carries either is refused here —
     * when the context is validated, at construction — and not only as a side
     * effect of composing a physical name (contract sections 1 and 4, r5;
     * SAN-AT-N5-01). A hosted context that declares nothing yet would otherwise
     * stand as a valid context whose every future name could carry no namespace.
     */
    static validateContext(values) {
        if (!APP_RE.test(values.app))
            fail("app");
        if (!STAGE_RE.test(values.stage))
            fail("stage");
        if (!ACCOUNT_RE.test(values.account))
            fail("account");
        if (!REGION_RE.test(values.region))
            fail("region");
        // r5 rev1: a hosted deployment always supplies its namespace; it never
        // defaults to the platform form.
        if (values.hosted === true && !values.namespace) {
            fail("a hosted deployment must supply its namespace");
        }
        const namespace = namespaceOf(values);
        if (!NAMESPACE_RE.test(namespace))
            fail("namespace");
        // r5 rev1: `theorycloud` is reserved for first-party platform apps. A hosted
        // deployment may never use it, because its names would then collide with the
        // platform app's in a pooled account.
        if (values.hosted === true && namespace === LOG_PREFIX) {
            fail(`namespace ${LOG_PREFIX} is reserved for first-party platform apps`);
        }
        validateHostedNamespace(namespace);
        if (namespaced(values)) {
            const legacy = (values.namingProfile ?? AppTheoryNamingProfile.DERIVED) === AppTheoryNamingProfile.LEGACY;
            if (legacy || (values.generated ?? []).length > 0) {
                fail(HOSTED_PROFILE_FAILURE);
            }
        }
    }
    /**
     * Apply the hosted namespace label rule to one namespace (contract section 1,
     * r5 rev1): a namespace other than the reserved platform one is at most 12
     * characters and never starts with `aws` or `ssm`. Throws on a namespace
     * outside it.
     */
    static validateHostedNamespace(namespace) {
        validateHostedNamespace(namespace);
    }
    /**
     * Whether every derived name under these values carries the namespace
     * (contract section 2, r5): true for a hosted deployment and for any namespace
     * other than the reserved platform one.
     */
    static namespaced(values) {
        return namespaced(values);
    }
    /**
     * The CloudFormation-appended account-regional bucket suffix.
     */
    static s3AccountRegionalSuffix(values) {
        return `-${values.account}-${values.region}-an`;
    }
    /**
     * The bound prefix shared by every log source of the app.
     */
    static logSourcePrefix(values) {
        return logPrefix(values);
    }
    /**
     * Map a logical log source to its physical log-group name.
     *
     * The context is validated first, so resolving one log-source name is enough
     * to refuse a context that breaks a rule: a forbidden naming profile must not
     * survive on the log-only path (contract sections 1 and 4, r5; SAN-AT-N5-01).
     */
    static logGroupName(values, logical) {
        AppTheoryResourceNaming.validateContext(values);
        if (!logical.startsWith("logs/"))
            fail("log logical must start with logs/");
        return logPrefix(values) + logical.replace(/\//g, "_");
    }
    /**
     * Compose the physical name of one resource. A pin always wins. A generated
     * entry means CloudFormation generates the name today and the construct sets
     * no physical-name property. Generated entries are legacy-only; a legacy
     * profile needs exactly one of a pin or a generated entry.
     *
     * A hosted deployment (`hosted: true`, or any namespace other than the
     * platform one) carries the namespace as the first component of every derived
     * name, its S3 bucket-name prefix included, so it reaches the shortened
     * over-budget form sooner (contract section 2.4). It takes no generated entry
     * and no legacy profile, and a pin must start with its namespace component
     * (contract sections 2 and 4, r5).
     */
    static physicalName(values, resourceType, logical) {
        AppTheoryResourceNaming.validateContext(values);
        if (!LOGICAL_RE.test(logical))
            fail("logical");
        const rule = namingRule(resourceType);
        if (!rule)
            fail(`resource type ${resourceType}`);
        const generated = values.generated ?? [];
        const legacy = (values.namingProfile ?? AppTheoryNamingProfile.DERIVED) === AppTheoryNamingProfile.LEGACY;
        // r5 rev2: the legacy profile and generated entries are first-party
        // live-compatibility tools only. A hosted deployment takes neither, because a
        // pinned or CloudFormation-generated name carries no namespace and would
        // collide across tenants in a pooled account.
        if (namespaced(values) && (legacy || generated.length > 0)) {
            fail(HOSTED_PROFILE_FAILURE);
        }
        if (generated.length > 0 && !legacy) {
            fail("generated entries are only valid under the legacy naming profile");
        }
        const key = `${resourceType}:${logical}`;
        const pin = values.pins?.[key];
        const keepGenerated = generated.includes(key);
        // r3, ADV-1312-3: CDK defaults an API Name today, so it is an explicit name
        // and takes a pin, never a generated entry.
        if (keepGenerated && API_TYPES.has(resourceType)) {
            fail("an API name takes a pin, never a generated entry");
        }
        if (pin !== undefined && keepGenerated)
            fail("a resource has both a pin and a generated entry");
        if (pin !== undefined) {
            // r5 rev2: a hosted pin starts with its namespace component, as the
            // derived form does. A namespace that merely appears somewhere in the name
            // is not the namespace component.
            if (namespaced(values) && !pin.startsWith(hostedPinLead(values, rule))) {
                fail("a hosted pin must start with the namespace component");
            }
            return { name: pin, pinned: true };
        }
        if (keepGenerated)
            return { generated: true };
        if (legacy) {
            fail(`legacy naming profile requires a pin or a generated entry for ${key}`);
        }
        let out;
        if (rule.kind === "s3ar") {
            const suffix = AppTheoryResourceNaming.s3AccountRegionalSuffix(values);
            const budget = rule.max - suffix.length;
            const prefix = shorten(dashStem(values, logical), budget);
            out = { name: prefix + suffix, bucketNamePrefix: prefix, bucketNamespace: "account-regional" };
        }
        else if (rule.kind === "dash") {
            out = { name: shorten(dashStem(values, logical), rule.max) };
        }
        else if (rule.kind === "path") {
            const full = `${rule.lead ?? ""}${pathStem(values, logical)}`;
            if (resourceType === "secret" && SECRET_TAIL_RE.test(full)) {
                fail("secret name must not end with a hyphen and six characters");
            }
            if (resourceType === "ssm_parameter" && (full.match(/\//g)?.length ?? 0) > 15) {
                fail("ssm hierarchy deeper than 15");
            }
            if (full.length > rule.max)
                fail("path name over limit");
            out = { name: full };
        }
        else if (rule.kind === "log") {
            const name = AppTheoryResourceNaming.logGroupName(values, logical);
            if (name.length > rule.max)
                fail("log group over limit");
            out = { name };
        }
        else {
            fail(`unsupported kind ${String(rule.kind)}`);
        }
        const name = out.name;
        if (!new RegExp(`^(?:${rule.charset})+$`).test(name))
            fail("charset");
        if (name.length > rule.max)
            fail("length");
        if (rule.min !== undefined && name.length < rule.min)
            fail("length");
        if (["s3_bucket", "s3_vector_bucket", "s3_vector_index"].includes(resourceType) && !S3_EDGES_RE.test(name)) {
            fail("s3 start/end");
        }
        return out;
    }
    /**
     * The scope in which AWS requires a type's names to be unique (contract
     * section 11.1). A type the contract states no scope for is refused: it cannot
     * be reserved, so it cannot be deployed through the index until a revision
     * states its scope.
     */
    static namingScope(resourceType) {
        if (namingRule(resourceType) === undefined)
            fail(UNKNOWN_NAMING_SCOPE);
        if (NOT_UNIQUE_TYPES.has(resourceType))
            return AppTheoryNamingScope.NOT_UNIQUE;
        if (ACCOUNT_GLOBAL_TYPES.has(resourceType))
            return AppTheoryNamingScope.ACCOUNT;
        return AppTheoryNamingScope.ACCOUNT_REGION;
    }
    /**
     * Validate a physical name the contract fixes rather than derives against the
     * character and shape rules of the type's section 2 row: charset, the length
     * range (**both** bounds when the row states a lower one, not only the upper),
     * the S3 start/end rule, the path rules (lead, non-empty segments, depth,
     * reserved prefixes, the `alias/aws/` namespace) and the secret ARN-suffix
     * rule. Throws on a name outside them.
     *
     * This is the section 2 table, not a second one: it reads the same rule rows
     * the derivation uses. A `log_group` accepts `/` in addition to the section 2
     * charset, but only for the two fixed shapes contract section 3 states: a
     * log-source name (which carries no `/` at all, because section 3 joins its
     * segments with `_`) or the Lambda service path `/aws/lambda/{function name}`,
     * whose function name satisfies the `lambda_function` row. Any other
     * `/`-bearing log group is refused (SANITY-AT-N3-08).
     *
     * The check is **structural**: it holds no context values, so it cannot tell
     * whether a log-source-shaped name is this naming context's own source. The
     * context completes that rule in `AppTheoryNamingContext.declareFixedName`,
     * which owns the bound `theorycloud_{namespace}_{app}_{stage}_` prefix
     * (SANITY-AT-N3-08, round 4).
     */
    static validatePhysicalName(resourceType, name) {
        const rule = namingRule(resourceType);
        if (rule === undefined)
            fail(UNKNOWN_NAMING_SCOPE);
        const charset = FIXED_NAME_CHARSETS.get(resourceType) ?? rule.charset;
        const quoted = (0, string_utils_1.quoteForMessage)(name);
        if (name.length === 0 || !new RegExp(`^(?:${charset})+$`).test(name)) {
            fail(`a fixed ${resourceType} name must match ${charset} (contract section 2), got ${quoted}`);
        }
        if (name.length > rule.max) {
            fail(`a fixed ${resourceType} name must be at most ${rule.max} characters, got ${name.length}`);
        }
        if (rule.min !== undefined && name.length < rule.min) {
            fail(`a fixed ${resourceType} name must be at least ${rule.min} characters (contract section 2), got ${name.length}`);
        }
        if (rule.lead !== undefined && !name.startsWith(rule.lead)) {
            fail(`a fixed ${resourceType} name must start with ${JSON.stringify(rule.lead)} (contract section 2), got ${quoted}`);
        }
        if (S3_TYPES.has(resourceType) && !S3_EDGES_RE.test(name)) {
            fail(`a fixed ${resourceType} name must start and end with a letter or digit (contract section 2), got ${quoted}`);
        }
        if (resourceType === "secret" && SECRET_TAIL_RE.test(name)) {
            fail(`a fixed secret name must not end with a hyphen and six characters (contract section 2), got ${quoted}`);
        }
        if (resourceType === "ssm_parameter") {
            // A path name carries at least one non-empty segment after its lead `/`,
            // and no empty segment: `/` and `/a//b` name nothing AWS can create.
            if (!SSM_PATH_RE.test(name)) {
                fail(`a fixed ssm_parameter name must carry at least one non-empty segment after its lead "/" and no empty segment (contract section 2), got ${quoted}`);
            }
            if ((name.match(/\//g)?.length ?? 0) > 15) {
                fail(`a fixed ssm_parameter name must have at most 15 levels (contract section 2), got ${quoted}`);
            }
            if (/^\/?(?:aws|ssm)(?:\/|$)/i.test(name)) {
                fail(`a fixed ssm_parameter name must not begin with aws or ssm (contract section 2), got ${quoted}`);
            }
        }
        if (resourceType === "kms_alias") {
            // `alias/` alone names no alias: the name after the lead is the alias.
            if (name.length <= KMS_ALIAS_LEAD.length) {
                fail(`a fixed kms_alias name must carry a non-empty name after its ${JSON.stringify(KMS_ALIAS_LEAD)} lead (contract section 2), got ${quoted}`);
            }
            if (name.startsWith("alias/aws/")) {
                fail(`a fixed kms_alias name must not be in the alias/aws/ namespace (contract section 2), got ${quoted}`);
            }
        }
        if (resourceType === "log_group") {
            if (name.startsWith("aws/")) {
                fail(`a fixed log_group name must not begin with aws/ (contract section 3), got ${quoted}`);
            }
            else if (!isFixedLogGroupShape(name)) {
                fail(`a fixed log_group name must be either a section 3 log-source name (no "/") or the Lambda service path ${JSON.stringify(log_source_grammar_1.LAMBDA_LOG_GROUP_LEAD)} followed by a name that satisfies the lambda_function row of the contract section 3 naming table, got ${quoted}`);
            }
        }
    }
    /**
     * Refuse two different logical resources in one naming context that derive the
     * same name in the same naming scope, and return the derived-name artifact
     * (contract section 11.4). A Lambda function and its IAM role may share a name
     * because their scopes differ, and two APIs may share one because AWS does not
     * keep API names unique. Rows keep the order of the entries.
     *
     * `logicalId` is the resource's identity inside the naming context: its
     * CloudFormation logical id, or the owning stack's construct path plus that
     * logical id when the context spans several stacks. A CloudFormation logical id
     * is unique only inside one template, so a caller that owns more than one
     * template must pass the qualified form; otherwise two resources in different
     * stacks with the same local logical id look like one re-declared resource
     * (SANITY-AT-N3-05). The returned row echoes the identity it was given.
     */
    static synthCheck(entries) {
        const seen = new Map();
        const artifact = [];
        for (const entry of entries) {
            const scope = AppTheoryResourceNaming.namingScope(entry.type);
            const generated = entry.generated === true;
            artifact.push({
                ...(entry.name !== undefined && !generated ? { name: entry.name } : {}),
                type: entry.type,
                scope,
                logicalId: entry.logicalId,
                ...(generated ? { generated: true } : {}),
            });
            if (scope === AppTheoryNamingScope.NOT_UNIQUE || generated)
                continue;
            const key = `${scope}\u0000${entry.type}\u0000${entry.name ?? ""}`;
            const held = seen.get(key);
            if (held !== undefined && held !== entry.logicalId) {
                fail(`${held} and ${entry.logicalId} derive ${entry.name ?? ""} in scope ${scope}`);
            }
            seen.set(key, entry.logicalId);
        }
        return artifact;
    }
    /**
     * The derived-name artifact as the cloud-assembly metadata document, with the
     * contract's snake_case wire keys and a deterministic entry order.
     */
    static derivedNamesJson(artifact) {
        const entries = [...artifact.entries]
            .map((entry) => ({
            ...(entry.name !== undefined && !entry.generated ? { name: entry.name } : {}),
            type: entry.type,
            scope: entry.scope,
            logical_id: entry.logicalId,
            ...(entry.generated ? { generated: true } : {}),
        }))
            .sort((a, b) => {
            const key = (row) => [row.scope, row.type, row.name ?? "", row.logical_id].join("\u0000");
            const left = key(a);
            const right = key(b);
            return left < right ? -1 : left > right ? 1 : 0;
        });
        return JSON.stringify({
            contract: artifact.contract,
            schema: artifact.schema,
            context: {
                namespace: artifact.context.namespace ?? LOG_PREFIX,
                app: artifact.context.app,
                stage: artifact.context.stage,
                account: artifact.context.account,
                region: artifact.context.region,
            },
            entries,
        });
    }
    /**
     * Validate one selector. Throws on a selector outside the grammar.
     */
    static validateSelector(selector) {
        const base = selector.endsWith("/*") ? selector.slice(0, -2) : selector;
        if (!LOGICAL_RE.test(base) || base.split("/")[0] !== "logs" || (base === "logs" && !selector.endsWith("/*"))) {
            fail(`selector ${selector}`);
        }
        if (base.includes("*"))
            fail("wildcard only as trailing /*");
    }
    /**
     * Whether a selector matches a logical source. A trailing `/*` matches
     * descendants only.
     */
    static selectorMatches(selector, logical) {
        if (selector.endsWith("/*"))
            return logical.startsWith(selector.slice(0, -1));
        return logical === selector;
    }
    /**
     * Whether a source is visible: an include matches and no exclude does.
     */
    static sourceVisible(rules, logical) {
        const included = (rules.include ?? []).some((selector) => AppTheoryResourceNaming.selectorMatches(selector, logical));
        if (!included)
            return false;
        return !(rules.exclude ?? []).some((selector) => AppTheoryResourceNaming.selectorMatches(selector, logical));
    }
    /**
     * The first 12 hex characters of SHA-256 over the canonical rules.
     */
    static ruleVersion(rules) {
        const canonical = `{"exclude":${JSON.stringify(sortedCopy(rules.exclude))},"include":${JSON.stringify(sortedCopy(rules.include))}}`;
        return sha256Hex(canonical).slice(0, 12);
    }
    /**
     * Compile the rules into the reader-role inline policy document. The return
     * value is the contract JSON, so a consumer can compare it byte for byte.
     */
    static compileVisibilityPolicyJson(values, rules) {
        for (const selector of [...(rules.include ?? []), ...(rules.exclude ?? [])]) {
            AppTheoryResourceNaming.validateSelector(selector);
        }
        const base = `arn:aws:logs:${values.region}:${values.account}:log-group:`;
        const arnsFor = (selector) => {
            if (selector.endsWith("/*")) {
                return [base + logPrefix(values) + selector.slice(0, -1).replace(/\//g, "_") + "*"];
            }
            const name = logPrefix(values) + selector.replace(/\//g, "_");
            return [base + name, base + name + ":*"];
        };
        const actions = [...KEEPER_ACTIONS_GROUP, ...KEEPER_ACTIONS_STREAM];
        const statements = [
            {
                Sid: "ReadManifest",
                Effect: "Allow",
                Action: ["ssm:GetParameter"],
                Resource: [
                    `arn:aws:ssm:${values.region}:${values.account}:parameter/${LOG_PREFIX}/visibility/${values.app}/${values.stage}/manifest`,
                ],
            },
        ];
        const included = sortedCopy(rules.include).flatMap(arnsFor);
        const excluded = sortedCopy(rules.exclude).flatMap(arnsFor);
        if (included.length > 0)
            statements.push({ Sid: "ReadIncluded", Effect: "Allow", Action: actions, Resource: included });
        if (excluded.length > 0)
            statements.push({ Sid: "DenyExcluded", Effect: "Deny", Action: actions, Resource: excluded });
        const document = JSON.stringify({ Version: "2012-10-17", Statement: statements });
        if (document.length > ROLE_POLICY_MAX)
            fail("compiled policy over role policy size");
        return document;
    }
    /**
     * Assemble the synth-time visibility preview.
     */
    static visibilityPreview(values, rules, sources) {
        AppTheoryResourceNaming.validateContext(values);
        for (const selector of [...(rules.include ?? []), ...(rules.exclude ?? [])]) {
            AppTheoryResourceNaming.validateSelector(selector);
        }
        return {
            ruleVersion: AppTheoryResourceNaming.ruleVersion(rules),
            matchedNow: sources.filter((source) => AppTheoryResourceNaming.sourceVisible(rules, source)).sort(),
            notMatchedNow: sources.filter((source) => !AppTheoryResourceNaming.sourceVisible(rules, source)).sort(),
            future: { include: sortedCopy(rules.include), exclude: sortedCopy(rules.exclude) },
        };
    }
    /**
     * Assemble the published manifest (the preview minus `notMatchedNow`).
     *
     * The tenant attribution comes from the naming context values, which are the
     * one source of truth for the namespace, app and stage every entry under it
     * belongs to.
     */
    static visibilityManifest(values, rules, sources) {
        const preview = AppTheoryResourceNaming.visibilityPreview(values, rules, sources);
        return {
            namespace: namespaceOf(values),
            app: values.app,
            stage: values.stage,
            ruleVersion: preview.ruleVersion,
            matchedNow: preview.matchedNow,
            future: preview.future,
        };
    }
    /**
     * Serialize a manifest to the contract JSON shape written to SSM.
     */
    static manifestJson(manifest) {
        return JSON.stringify({
            namespace: manifest.namespace,
            app: manifest.app,
            stage: manifest.stage,
            rule_version: manifest.ruleVersion,
            matched_now: manifest.matchedNow,
            future: { include: manifest.future.include ?? [], exclude: manifest.future.exclude ?? [] },
        });
    }
    /**
     * Keeper's read decision, in the runtimes' parameter order. Fails closed on a
     * denial or an unreachable account.
     */
    static keeperDecision(rules, logical, awsResult) {
        if (!rules || !AppTheoryResourceNaming.sourceVisible(rules, logical)) {
            return AppTheoryKeeperAnswer.NOT_SHARED;
        }
        if (awsResult === "events")
            return AppTheoryKeeperAnswer.EVENTS;
        if (awsResult === "empty" || awsResult === "not_found")
            return AppTheoryKeeperAnswer.ALLOWED_NO_EVENTS;
        return AppTheoryKeeperAnswer.NOT_SHARED;
    }
}
exports.AppTheoryResourceNaming = AppTheoryResourceNaming;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibmFtaW5nLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsibmFtaW5nLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7QUFBQSw2Q0FBeUM7QUFFekMscUVBQThGO0FBQzlGLHlEQUF5RDtBQUV6RDs7R0FFRztBQUNVLFFBQUEsd0JBQXdCLEdBQUcsa0NBQWtDLENBQUM7QUFFM0U7O0dBRUc7QUFDVSxRQUFBLG9CQUFvQixHQUFHLDRDQUE0QyxDQUFDO0FBRWpGOzs7R0FHRztBQUNVLFFBQUEsMEJBQTBCLEdBQUcseUNBQXlDLENBQUM7QUFFcEY7O0dBRUc7QUFDSCxJQUFZLHNCQVNYO0FBVEQsV0FBWSxzQkFBc0I7SUFDaEM7O09BRUc7SUFDSCw2Q0FBbUIsQ0FBQTtJQUNuQjs7T0FFRztJQUNILDJDQUFpQixDQUFBO0FBQ25CLENBQUMsRUFUVyxzQkFBc0Isc0NBQXRCLHNCQUFzQixRQVNqQztBQUVEOztHQUVHO0FBQ0gsSUFBWSx1QkFTWDtBQVRELFdBQVksdUJBQXVCO0lBQ2pDOztPQUVHO0lBQ0gsZ0RBQXFCLENBQUE7SUFDckI7O09BRUc7SUFDSCw0Q0FBaUIsQ0FBQTtBQUNuQixDQUFDLEVBVFcsdUJBQXVCLHVDQUF2Qix1QkFBdUIsUUFTbEM7QUFFRDs7R0FFRztBQUNILElBQVkscUJBYVg7QUFiRCxXQUFZLHFCQUFxQjtJQUMvQjs7T0FFRztJQUNILDBDQUFpQixDQUFBO0lBQ2pCOztPQUVHO0lBQ0gsZ0VBQXVDLENBQUE7SUFDdkM7O09BRUc7SUFDSCxrREFBeUIsQ0FBQTtBQUMzQixDQUFDLEVBYlcscUJBQXFCLHFDQUFyQixxQkFBcUIsUUFhaEM7QUE0TUQ7O0dBRUc7QUFDSCxJQUFZLG9CQWFYO0FBYkQsV0FBWSxvQkFBb0I7SUFDOUI7O09BRUc7SUFDSCwyQ0FBbUIsQ0FBQTtJQUNuQjs7T0FFRztJQUNILHlEQUFpQyxDQUFBO0lBQ2pDOztPQUVHO0lBQ0gsaURBQXlCLENBQUE7QUFDM0IsQ0FBQyxFQWJXLG9CQUFvQixvQ0FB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LCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBjcmVhdGVIYXNoIH0gZnJvbSBcIm5vZGU6Y3J5cHRvXCI7XG5cbmltcG9ydCB7IExBTUJEQV9MT0dfR1JPVVBfTEVBRCwgTE9HSUNBTF9TRUdNRU5UX1BBVFRFUk4gfSBmcm9tIFwiLi9wcml2YXRlL2xvZy1zb3VyY2UtZ3JhbW1hclwiO1xuaW1wb3J0IHsgcXVvdGVGb3JNZXNzYWdlIH0gZnJvbSBcIi4vcHJpdmF0ZS9zdHJpbmctdXRpbHNcIjtcblxuLyoqXG4gKiBUaGUgcmVzb3VyY2UtbmFtaW5nIGNvbnRyYWN0IHRoaXMgbW9kdWxlIGltcGxlbWVudHMuXG4gKi9cbmV4cG9ydCBjb25zdCBSRVNPVVJDRV9OQU1JTkdfQ09OVFJBQ1QgPSBcInRoZW9yeWNsb3VkX3Jlc291cmNlX25hbWluZy52MC4xXCI7XG5cbi8qKlxuICogVGhlIHNjaGVtYSBpZGVudGlmaWVyIG9mIHRoZSBkZXJpdmVkLW5hbWUgYXJ0aWZhY3QgYSBuYW1pbmcgY29udGV4dCBlbWl0cy5cbiAqL1xuZXhwb3J0IGNvbnN0IERFUklWRURfTkFNRVNfU0NIRU1BID0gXCJhcHB0aGVvcnlfcmVzb3VyY2VfbmFtaW5nLmRlcml2ZWRfbmFtZXMudjFcIjtcblxuLyoqXG4gKiBUaGUgY2xvdWQtYXNzZW1ibHkgbWV0YWRhdGEgdHlwZSB0aGF0IGNhcnJpZXMgdGhlIGRlcml2ZWQtbmFtZSBhcnRpZmFjdC4gVGhlXG4gKiBhcnRpZmFjdCBsYW5kcyBpbiBge3N0YWNrfS5tZXRhZGF0YS5qc29uYCBpbiBgY2RrLm91dGAuXG4gKi9cbmV4cG9ydCBjb25zdCBERVJJVkVEX05BTUVTX01FVEFEQVRBX0tFWSA9IFwiYXBwdGhlb3J5OnJlc291cmNlLW5hbWluZy9kZXJpdmVkLW5hbWVzXCI7XG5cbi8qKlxuICogTmFtaW5nIHByb2ZpbGVzIGFjY2VwdGVkIGJ5IGEgbmFtaW5nIGNvbnRleHQuXG4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeU5hbWluZ1Byb2ZpbGUge1xuICAvKipcbiAgICogTmFtZXMgZGVyaXZlIGZyb20gdGhlIG5hbWluZyBjb250ZXh0LlxuICAgKi9cbiAgREVSSVZFRCA9IFwiZGVyaXZlZFwiLFxuICAvKipcbiAgICogRXZlcnkgbmFtZSBjb21lcyBmcm9tIGEgcGluLlxuICAgKi9cbiAgTEVHQUNZID0gXCJsZWdhY3lcIixcbn1cblxuLyoqXG4gKiBMb2dnaW5nIHByb2ZpbGVzIGFjY2VwdGVkIGJ5IGEgbmFtaW5nIGNvbnRleHQuXG4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeUxvZ2dpbmdQcm9maWxlIHtcbiAgLyoqXG4gICAqIEFwcFRoZW9yeSBjcmVhdGVzIHN0YW5kYXJkIGxvZyBncm91cHMgYW5kIGFjY2VzcyBsb2dnaW5nLlxuICAgKi9cbiAgU1RBTkRBUkQgPSBcInN0YW5kYXJkXCIsXG4gIC8qKlxuICAgKiBFYWNoIGNvbnN0cnVjdCBrZWVwcyBpdHMgcHJlLWNvbnRyYWN0IGxvZ2dpbmcgYmVoYXZpb3VyLlxuICAgKi9cbiAgTEVHQUNZID0gXCJsZWdhY3lcIixcbn1cblxuLyoqXG4gKiBLZWVwZXIncyBhbnN3ZXIgdG8gYSByZWFkZXIgcmVxdWVzdC5cbiAqL1xuZXhwb3J0IGVudW0gQXBwVGhlb3J5S2VlcGVyQW5zd2VyIHtcbiAgLyoqXG4gICAqIFRoZSBzb3VyY2UgaXMgc2hhcmVkIGFuZCB0aGUgcmVhZCByZXR1cm5lZCBldmVudHMuXG4gICAqL1xuICBFVkVOVFMgPSBcImV2ZW50c1wiLFxuICAvKipcbiAgICogVGhlIHNvdXJjZSBpcyBzaGFyZWQgYW5kIHRoZSByZWFkIHJldHVybmVkIG5vIGV2ZW50cy5cbiAgICovXG4gIEFMTE9XRURfTk9fRVZFTlRTID0gXCJhbGxvd2VkX25vX2V2ZW50c1wiLFxuICAvKipcbiAgICogVGhlIHNvdXJjZSBpcyBub3Qgc2hhcmVkLCBvciB0aGUgcmVhZCBmYWlsZWQgY2xvc2VkLlxuICAgKi9cbiAgTk9UX1NIQVJFRCA9IFwibm90X3NoYXJlZFwiLFxufVxuXG4vKipcbiAqIEJvdW5kIG5hbWluZyBhbmQgbG9nZ2luZyBjb250ZXh0IHZhbHVlcyBmcm9tIHN0YWdlIGNvbmZpZy5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlOYW1pbmdDb250ZXh0VmFsdWVzIHtcbiAgLyoqXG4gICAqIE5hbWVzcGFjZSBzZWdtZW50LlxuICAgKiBAZGVmYXVsdCBcInRoZW9yeWNsb3VkXCJcbiAgICovXG4gIHJlYWRvbmx5IG5hbWVzcGFjZT86IHN0cmluZztcblxuICAvKipcbiAgICogQXBwIGluc3RhbmNlIGlkLlxuICAgKi9cbiAgcmVhZG9ubHkgYXBwOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFN0YWdlIGlkLlxuICAgKi9cbiAgcmVhZG9ubHkgc3RhZ2U6IHN0cmluZztcblxuICAvKipcbiAgICogVHdlbHZlLWRpZ2l0IGFjY291bnQgaWQuIEFuIHVucmVzb2x2ZWQgdG9rZW4gZmFpbHMgc3ludGhlc2lzLlxuICAgKi9cbiAgcmVhZG9ubHkgYWNjb3VudDogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBGdWxsIFJlZ2lvbiBjb2RlLCBmb3IgZXhhbXBsZSBgdXMtZWFzdC0xYC5cbiAgICovXG4gIHJlYWRvbmx5IHJlZ2lvbjogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBQaHlzaWNhbCBwaW5zIGtleWVkIGB7dHlwZX06e2xvZ2ljYWx9YC5cbiAgICogQGRlZmF1bHQge31cbiAgICovXG4gIHJlYWRvbmx5IHBpbnM/OiB7IFtrZXk6IHN0cmluZ106IHN0cmluZyB9O1xuXG4gIC8qKlxuICAgKiBHZW5lcmF0ZWQtbmFtZSBlbnRyaWVzIGtleWVkIGB7dHlwZX06e2xvZ2ljYWx9YC4gQW4gZW50cnkgbWVhbnNcbiAgICogQ2xvdWRGb3JtYXRpb24gZ2VuZXJhdGVzIHRoZSBuYW1lIHRvZGF5LCBzbyB0aGUgY29uc3RydWN0IHNldHMgbm9cbiAgICogcGh5c2ljYWwtbmFtZSBwcm9wZXJ0eS4gVmFsaWQgb25seSB1bmRlciB0aGUgbGVnYWN5IG5hbWluZyBwcm9maWxlLlxuICAgKiBAZGVmYXVsdCBbXVxuICAgKi9cbiAgcmVhZG9ubHkgZ2VuZXJhdGVkPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIGB0cnVlYCBmb3IgYSBkZXBsb3ltZW50IFRoZW9yeUNsb3VkLmFpIHBsYWNlcyBvbiBhIHRlbmFudCdzIGJlaGFsZlxuICAgKiAoY29udHJhY3Qgc2VjdGlvbiAxLCByNSkuIEEgaG9zdGVkIGRlcGxveW1lbnQgYWx3YXlzIHN1cHBsaWVzIGl0c1xuICAgKiBuYW1lc3BhY2UsIG5ldmVyIHVzZXMgdGhlIHJlc2VydmVkIHBsYXRmb3JtIG5hbWVzcGFjZSwgYW5kIGNhcnJpZXMgdGhlXG4gICAqIG5hbWVzcGFjZSBpbiBldmVyeSBkZXJpdmVkIG5hbWUgKGNvbnRyYWN0IHNlY3Rpb24gMikuIE9ubHkgZmlyc3QtcGFydHlcbiAgICogcGxhdGZvcm0gYXBwcyBvbWl0IGl0LlxuICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgKi9cbiAgcmVhZG9ubHkgaG9zdGVkPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogTmFtaW5nIHByb2ZpbGUuXG4gICAqIEBkZWZhdWx0IEFwcFRoZW9yeU5hbWluZ1Byb2ZpbGUuREVSSVZFRFxuICAgKi9cbiAgcmVhZG9ubHkgbmFtaW5nUHJvZmlsZT86IEFwcFRoZW9yeU5hbWluZ1Byb2ZpbGU7XG5cbiAgLyoqXG4gICAqIExvZ2dpbmcgcHJvZmlsZS5cbiAgICogQGRlZmF1bHQgQXBwVGhlb3J5TG9nZ2luZ1Byb2ZpbGUuTEVHQUNZXG4gICAqL1xuICByZWFkb25seSBsb2dnaW5nUHJvZmlsZT86IEFwcFRoZW9yeUxvZ2dpbmdQcm9maWxlO1xuXG4gIC8qKlxuICAgKiBMb2cgcmV0ZW50aW9uIGluIGRheXMgZm9yIHN0YW5kYXJkLXByb2ZpbGUgbG9nIGdyb3Vwcy5cbiAgICogQGRlZmF1bHQgMzBcbiAgICovXG4gIHJlYWRvbmx5IHJldGVudGlvbkRheXM/OiBudW1iZXI7XG59XG5cbi8qKlxuICogVGhlIGNvbXBvc2VkIHBoeXNpY2FsIG5hbWUgb2Ygb25lIHJlc291cmNlLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeVBoeXNpY2FsTmFtZSB7XG4gIC8qKlxuICAgKiBUaGUgZnVsbCBwaHlzaWNhbCBuYW1lLiBBYnNlbnQgd2hlbiBDbG91ZEZvcm1hdGlvbiBnZW5lcmF0ZXMgdGhlIG5hbWUuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgbmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIGFjY291bnQtcmVnaW9uYWwgYnVja2V0LW5hbWUgcHJlZml4LCB3aGVuIHRoZSB0eXBlIHVzZXMgb25lLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IGJ1Y2tldE5hbWVQcmVmaXg/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBidWNrZXQgbmFtZXNwYWNlLCB3aGVuIHRoZSB0eXBlIHVzZXMgb25lLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IGJ1Y2tldE5hbWVzcGFjZT86IHN0cmluZztcblxuICAvKipcbiAgICogV2hldGhlciB0aGUgbmFtZSBjYW1lIGZyb20gYSBwaW4uXG4gICAqIEBkZWZhdWx0IGZhbHNlXG4gICAqL1xuICByZWFkb25seSBwaW5uZWQ/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIENsb3VkRm9ybWF0aW9uIGdlbmVyYXRlcyB0aGUgbmFtZSwgc28gbm8gcGh5c2ljYWwtbmFtZSBwcm9wZXJ0eSBpc1xuICAgKiBzZXQuXG4gICAqIEBkZWZhdWx0IGZhbHNlXG4gICAqL1xuICByZWFkb25seSBnZW5lcmF0ZWQ/OiBib29sZWFuO1xufVxuXG4vKipcbiAqIE9uZSBwaHlzaWNhbGx5IG5hbWVkIHJlc291cmNlIGEgc3RhY2sgZGVjbGFyZXMsIGFzIHRoZSBzeW50aCBjaGVjayAoY29udHJhY3RcbiAqIHNlY3Rpb24gMTEuNCkgY29uc3VtZXMgaXQuIEEgZ2VuZXJhdGVkIGVudHJ5IGNhcnJpZXMgbm8gbmFtZTogQ2xvdWRGb3JtYXRpb25cbiAqIG93bnMgdGhlIG5hbWUsIHNvIHRoZXJlIGlzIG5vdGhpbmcgdG8gcmVzZXJ2ZS5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlEZXJpdmVkTmFtZUlucHV0IHtcbiAgLyoqXG4gICAqIFRoZSBwaHlzaWNhbCBuYW1lLiBBYnNlbnQgZm9yIGEgZ2VuZXJhdGVkIGVudHJ5LlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IG5hbWU/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBjb250cmFjdCByZXNvdXJjZSB0eXBlLCBmb3IgZXhhbXBsZSBgbGFtYmRhX2Z1bmN0aW9uYC5cbiAgICovXG4gIHJlYWRvbmx5IHR5cGU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIENsb3VkRm9ybWF0aW9uIGxvZ2ljYWwgaWQgb2YgdGhlIHJlc291cmNlIGNhcnJ5aW5nIHRoZSBuYW1lLCBvciDigJQgd2hlblxuICAgKiB0aGUgY2FsbGVyJ3MgbmFtaW5nIGNvbnRleHQgc3BhbnMgc2V2ZXJhbCBzdGFja3Mg4oCUIHRoZSBvd25pbmcgc3RhY2snc1xuICAgKiBjb25zdHJ1Y3QgcGF0aCBwbHVzIHRoYXQgbG9naWNhbCBpZCwgYmVjYXVzZSBhIGxvZ2ljYWwgaWQgaXMgdW5pcXVlIG9ubHlcbiAgICogd2l0aGluIG9uZSB0ZW1wbGF0ZS5cbiAgICovXG4gIHJlYWRvbmx5IGxvZ2ljYWxJZDogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIENsb3VkRm9ybWF0aW9uIGdlbmVyYXRlcyB0aGUgbmFtZSwgc28gbm90aGluZyBpcyByZXNlcnZlZC5cbiAgICogQGRlZmF1bHQgZmFsc2VcbiAgICovXG4gIHJlYWRvbmx5IGdlbmVyYXRlZD86IGJvb2xlYW47XG59XG5cbi8qKlxuICogT25lIHJvdyBvZiB0aGUgZGVyaXZlZC1uYW1lIGFydGlmYWN0OiB0aGUgY29tcGxldGUgc2V0IHRoZSBuYW1lIHJlc2VydmF0aW9uXG4gKiBpbmRleCAoY29udHJhY3Qgc2VjdGlvbiAxMS4yKSByZXNlcnZlcy5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlEZXJpdmVkTmFtZSB7XG4gIC8qKlxuICAgKiBUaGUgcGh5c2ljYWwgbmFtZS4gQWJzZW50IGZvciBhIGdlbmVyYXRlZCBlbnRyeS5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBuYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgY29udHJhY3QgcmVzb3VyY2UgdHlwZS5cbiAgICovXG4gIHJlYWRvbmx5IHR5cGU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIHNjb3BlIGluIHdoaWNoIEFXUyByZXF1aXJlcyB0aGUgbmFtZSB0byBiZSB1bmlxdWU6IGBhY2NvdW50YCxcbiAgICogYGFjY291bnRfcmVnaW9uYCwgb3IgYG5vdF91bmlxdWVgLlxuICAgKi9cbiAgcmVhZG9ubHkgc2NvcGU6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIENsb3VkRm9ybWF0aW9uIGxvZ2ljYWwgaWQgb2YgdGhlIHJlc291cmNlIGNhcnJ5aW5nIHRoZSBuYW1lLlxuICAgKi9cbiAgcmVhZG9ubHkgbG9naWNhbElkOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgQ2xvdWRGb3JtYXRpb24gZ2VuZXJhdGVzIHRoZSBuYW1lLCBzbyBub3RoaW5nIGlzIHJlc2VydmVkLlxuICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgKi9cbiAgcmVhZG9ubHkgZ2VuZXJhdGVkPzogYm9vbGVhbjtcbn1cblxuLyoqXG4gKiBUaGUgZGVyaXZlZC1uYW1lIGFydGlmYWN0IGEgbmFtaW5nIGNvbnRleHQgZW1pdHMgYXQgc3ludGhlc2lzIChjb250cmFjdFxuICogc2VjdGlvbiAxMS40KSwga2V5ZWQgYHtzdGFja30ubWV0YWRhdGEuanNvbmAgaW4gdGhlIGNsb3VkIGFzc2VtYmx5LlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeURlcml2ZWROYW1lcyB7XG4gIC8qKlxuICAgKiBUaGUgY29udHJhY3QgaWRlbnRpZmllci5cbiAgICovXG4gIHJlYWRvbmx5IGNvbnRyYWN0OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBhcnRpZmFjdCBzY2hlbWEgaWRlbnRpZmllci5cbiAgICovXG4gIHJlYWRvbmx5IHNjaGVtYTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaGUgbmFtaW5nIGNvbnRleHQgdGhhdCBwcm9kdWNlZCB0aGUgYXJ0aWZhY3QuXG4gICAqL1xuICByZWFkb25seSBjb250ZXh0OiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0VmFsdWVzO1xuXG4gIC8qKlxuICAgKiBFdmVyeSBwaHlzaWNhbGx5IG5hbWVkIHJlc291cmNlIHRoZSBjb250ZXh0IGRlY2xhcmVzLCBzb3J0ZWQgYnkgYHNjb3BlYCxcbiAgICogYHR5cGVgLCBgbmFtZWAgYW5kIGBsb2dpY2FsSWRgLlxuICAgKi9cbiAgcmVhZG9ubHkgZW50cmllczogQXBwVGhlb3J5RGVyaXZlZE5hbWVbXTtcbn1cblxuLyoqXG4gKiBUaGUgbmFtaW5nIHNjb3BlcyBvZiBjb250cmFjdCBzZWN0aW9uIDExLjEuXG4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeU5hbWluZ1Njb3BlIHtcbiAgLyoqXG4gICAqIEFXUyBrZWVwcyB0aGUgbmFtZSB1bmlxdWUgYWNyb3NzIHRoZSB3aG9sZSBhY2NvdW50LCB3aGF0ZXZlciB0aGUgUmVnaW9uLlxuICAgKi9cbiAgQUNDT1VOVCA9IFwiYWNjb3VudFwiLFxuICAvKipcbiAgICogQVdTIGtlZXBzIHRoZSBuYW1lIHVuaXF1ZSBwZXIgYWNjb3VudCBhbmQgUmVnaW9uLlxuICAgKi9cbiAgQUNDT1VOVF9SRUdJT04gPSBcImFjY291bnRfcmVnaW9uXCIsXG4gIC8qKlxuICAgKiBBV1MgZG9lcyBub3Qga2VlcCB0aGUgbmFtZSB1bmlxdWUsIHNvIG5vdGhpbmcgaXMgcmVzZXJ2ZWQgZm9yIGl0LlxuICAgKi9cbiAgTk9UX1VOSVFVRSA9IFwibm90X3VuaXF1ZVwiLFxufVxuXG4vKipcbiAqIEluY2x1ZGUgYW5kIGV4Y2x1ZGUgdmlzaWJpbGl0eSBzZWxlY3RvcnMuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5VmlzaWJpbGl0eVJ1bGVzIHtcbiAgLyoqXG4gICAqIFNlbGVjdG9ycyB3aG9zZSBzb3VyY2VzIGFyZSBzaGFyZWQuXG4gICAqIEBkZWZhdWx0IFtdXG4gICAqL1xuICByZWFkb25seSBpbmNsdWRlPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFNlbGVjdG9ycyB3aG9zZSBzb3VyY2VzIGFyZSBuZXZlciBzaGFyZWQuIEV4Y2x1c2lvbnMgd2luLlxuICAgKiBAZGVmYXVsdCBbXVxuICAgKi9cbiAgcmVhZG9ubHkgZXhjbHVkZT86IHN0cmluZ1tdO1xufVxuXG4vKipcbiAqIFRoZSBzeW50aC10aW1lIHZpc2liaWxpdHkgcHJldmlldy5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlWaXNpYmlsaXR5UHJldmlldyB7XG4gIC8qKlxuICAgKiBGaXJzdCAxMiBoZXggY2hhcmFjdGVycyBvZiB0aGUgY2Fub25pY2FsIHJ1bGVzIGhhc2guXG4gICAqL1xuICByZWFkb25seSBydWxlVmVyc2lvbjogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBDdXJyZW50IHN5bnRoZXNpemVkIHNvdXJjZXMgdGhlIHJ1bGVzIHNoYXJlLlxuICAgKi9cbiAgcmVhZG9ubHkgbWF0Y2hlZE5vdzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIEN1cnJlbnQgc3ludGhlc2l6ZWQgc291cmNlcyB0aGUgcnVsZXMgZG8gbm90IHNoYXJlLlxuICAgKi9cbiAgcmVhZG9ubHkgbm90TWF0Y2hlZE5vdzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFRoZSBzZWxlY3RvcnMsIGFzIHRoZSBzdGF0ZW1lbnQgb2Ygd2hhdCBmdXR1cmUgc291cmNlcyB3aWxsIG1hdGNoLlxuICAgKi9cbiAgcmVhZG9ubHkgZnV0dXJlOiBBcHBUaGVvcnlWaXNpYmlsaXR5UnVsZXM7XG59XG5cbi8qKlxuICogVGhlIHB1Ymxpc2hlZCBTU00gbWFuaWZlc3Q6IHRoZSBwcmV2aWV3IG1pbnVzIGBub3RNYXRjaGVkTm93YC5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3Qge1xuICAvKipcbiAgICogVGhlIG5hbWVzcGFjZSB0aGUgbWFuaWZlc3QncyBlbnRyaWVzIGJlbG9uZyB0by5cbiAgICpcbiAgICogVGhpcyBpcyB0aGUgdGVuYW50IGF0dHJpYnV0aW9uLiBBIGhvc3RlZCBkZXBsb3ltZW50IChjb250cmFjdCBzZWN0aW9uIDEsXG4gICAqIHI1KSBpcyBwbGFjZWQgb24gYSB0ZW5hbnQncyBiZWhhbGYgdW5kZXIgdGhhdCB0ZW5hbnQncyBuYW1lc3BhY2UsIGluIGFcbiAgICogcG9vbGVkIGFjY291bnQgd2hlcmUgYW5vdGhlciB0ZW5hbnQgbWF5IHJ1biB0aGUgc2FtZSBhcHAgYW5kIHN0YWdlOyB0aGVcbiAgICogcGFyYW1ldGVyIHBhdGggY2FycmllcyBvbmx5IGB7YXBwfS97c3RhZ2V9YCwgc28gdGhlIG5hbWVzcGFjZSBpcyB3aGF0IHRlbGxzXG4gICAqIGEgcmVhZGVyIHdob3NlIHNvdXJjZXMgaXQgd2FzIGhhbmRlZC4gVGhlIHBsYXRmb3JtIGRlZmF1bHQgaXMgdGhlIHJlc2VydmVkXG4gICAqIG5hbWVzcGFjZSBgdGhlb3J5Y2xvdWRgLlxuICAgKi9cbiAgcmVhZG9ubHkgbmFtZXNwYWNlOiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSBhcHAgaW5zdGFuY2UgaWQgdGhlIG1hbmlmZXN0J3MgZW50cmllcyBiZWxvbmcgdG8uXG4gICAqL1xuICByZWFkb25seSBhcHA6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIHN0YWdlIGlkIHRoZSBtYW5pZmVzdCdzIGVudHJpZXMgYmVsb25nIHRvLlxuICAgKi9cbiAgcmVhZG9ubHkgc3RhZ2U6IHN0cmluZztcblxuICAvKipcbiAgICogRmlyc3QgMTIgaGV4IGNoYXJhY3RlcnMgb2YgdGhlIGNhbm9uaWNhbCBydWxlcyBoYXNoLlxuICAgKi9cbiAgcmVhZG9ubHkgcnVsZVZlcnNpb246IHN0cmluZztcblxuICAvKipcbiAgICogQ3VycmVudCBzeW50aGVzaXplZCBzb3VyY2VzIHRoZSBydWxlcyBzaGFyZS5cbiAgICovXG4gIHJlYWRvbmx5IG1hdGNoZWROb3c6IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBUaGUgc2VsZWN0b3JzLCBhcyB0aGUgc3RhdGVtZW50IG9mIHdoYXQgZnV0dXJlIHNvdXJjZXMgd2lsbCBtYXRjaC5cbiAgICovXG4gIHJlYWRvbmx5IGZ1dHVyZTogQXBwVGhlb3J5VmlzaWJpbGl0eVJ1bGVzO1xufVxuXG5jb25zdCBTRUdNRU5UX1BBVFRFUk4gPSBMT0dJQ0FMX1NFR01FTlRfUEFUVEVSTjtcbmNvbnN0IExPR0lDQUxfUkUgPSBuZXcgUmVnRXhwKGBeJHtTRUdNRU5UX1BBVFRFUk59KD86LyR7U0VHTUVOVF9QQVRURVJOfSkqJGApO1xuY29uc3QgQVBQX1JFID0gbmV3IFJlZ0V4cChgXiR7U0VHTUVOVF9QQVRURVJOfSRgKTtcbmNvbnN0IFNUQUdFX1JFID0gL15bYS16XVthLXowLTldezAsN30kLztcbmNvbnN0IE5BTUVTUEFDRV9SRSA9IG5ldyBSZWdFeHAoYF4ke1NFR01FTlRfUEFUVEVSTn0kYCk7XG5jb25zdCBBQ0NPVU5UX1JFID0gL15bMC05XXsxMn0kLztcbmNvbnN0IFJFR0lPTl9SRSA9IC9eW2Etel17Mn0oPzotW2Etel0rKSstWzAtOV0kLztcbmNvbnN0IFNFQ1JFVF9UQUlMX1JFID0gLy1bQS1aYS16MC05XXs2fSQvO1xuY29uc3QgUzNfRURHRVNfUkUgPSAvXlthLXowLTldLipbYS16MC05XSQvO1xuY29uc3QgTE9HX1BSRUZJWCA9IFwidGhlb3J5Y2xvdWRcIjtcbmNvbnN0IFJPTEVfUE9MSUNZX01BWCA9IDEwMjQwO1xuLyoqIFRoZSBsb25nZXN0IGhvc3RlZCBuYW1lc3BhY2UgbGFiZWwsIGluIGNoYXJhY3RlcnMgKGNvbnRyYWN0IHNlY3Rpb24gMSwgcjUgcmV2MSkuICovXG5jb25zdCBIT1NURURfTkFNRVNQQUNFX01BWCA9IDEyO1xuY29uc3QgQkFTRTMyID0gXCJhYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejIzNDU2N1wiO1xuXG5pbnRlcmZhY2UgUnVsZSB7XG4gIHJlYWRvbmx5IGtpbmQ6IFwiZGFzaFwiIHwgXCJwYXRoXCIgfCBcInMzYXJcIiB8IFwibG9nXCI7XG4gIHJlYWRvbmx5IG1heDogbnVtYmVyO1xuICAvKipcbiAgICogVGhlIGxvd2VyIGJvdW5kIGNvbnRyYWN0IHNlY3Rpb24gMiBzdGF0ZXMgZm9yIHRoZSB0eXBlLCB3aGVuIGl0IHN0YXRlcyBvbmUuXG4gICAqIEEgcm93IHRoYXQgc3RhdGVzIG9ubHkgYW4gdXBwZXIgbGltaXQgaGFzIG5vbmUgaGVyZSwgc28gdGhlIHRhYmxlIHN0YXlzIHRoZVxuICAgKiBzZWN0aW9uIDIgdGFibGUgYW5kIG5vdCBhIHN0cmljdGVyIHByaXZhdGUgb25lLlxuICAgKi9cbiAgcmVhZG9ubHkgbWluPzogbnVtYmVyO1xuICByZWFkb25seSBjaGFyc2V0OiBzdHJpbmc7XG4gIHJlYWRvbmx5IGxlYWQ/OiBzdHJpbmc7XG59XG5cbmNvbnN0IFJVTEVTOiB7IFt0eXBlOiBzdHJpbmddOiBSdWxlIH0gPSB7XG4gIHMzX2J1Y2tldDogeyBraW5kOiBcInMzYXJcIiwgbWF4OiA2MywgY2hhcnNldDogXCJbYS16MC05LV1cIiB9LFxuICBzM192ZWN0b3JfYnVja2V0OiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDYzLCBjaGFyc2V0OiBcIlthLXowLTktXVwiIH0sXG4gIHMzX3ZlY3Rvcl9pbmRleDogeyBraW5kOiBcImRhc2hcIiwgbWF4OiA2MywgY2hhcnNldDogXCJbYS16MC05LV1cIiB9LFxuICAvLyBTZWN0aW9uIDI6IFwiMjU1IChwbGFpbi1uYW1lIGxpbWl0IDPigJMyNTU7IHRoZSAxMDI0IGxpbWl0IGFwcGxpZXMgdG8gdGhlIEFSTlxuICAvLyBmb3JtKVwiLiBUaGUgbG93ZXIgYm91bmQgaXMgcGFydCBvZiB0aGUgcm93LCBzbyBhIGZpeGVkIG5hbWUgb2Ygb25lIG9yIHR3b1xuICAvLyBjaGFyYWN0ZXJzIGlzIHJlZnVzZWQgKFNBTklUWS1BVC1OMy0wOCkuXG4gIGR5bmFtb2RiX3RhYmxlOiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDI1NSwgbWluOiAzLCBjaGFyc2V0OiBcIltBLVphLXowLTlfLi1dXCIgfSxcbiAgbGFtYmRhX2Z1bmN0aW9uOiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDY0LCBjaGFyc2V0OiBcIltBLVphLXowLTlfLV1cIiB9LFxuICBzcXNfcXVldWU6IHsga2luZDogXCJkYXNoXCIsIG1heDogODAsIGNoYXJzZXQ6IFwiW0EtWmEtejAtOV8tXVwiIH0sXG4gIHNuc190b3BpYzogeyBraW5kOiBcImRhc2hcIiwgbWF4OiAyNTYsIGNoYXJzZXQ6IFwiW0EtWmEtejAtOV8tXVwiIH0sXG4gIHNlY3JldDogeyBraW5kOiBcInBhdGhcIiwgbWF4OiA1MTIsIGNoYXJzZXQ6IFwiW0EtWmEtejAtOS9fKz0uQC1dXCIgfSxcbiAgc3NtX3BhcmFtZXRlcjogeyBraW5kOiBcInBhdGhcIiwgbWF4OiA5MDAsIGNoYXJzZXQ6IFwiW0EtWmEtejAtOV8uLy1dXCIsIGxlYWQ6IFwiL1wiIH0sXG4gIGttc19hbGlhczogeyBraW5kOiBcInBhdGhcIiwgbWF4OiAyNTYsIGNoYXJzZXQ6IFwiW0EtWmEtejAtOS9fLV1cIiwgbGVhZDogXCJhbGlhcy9cIiB9LFxuICBldmVudF9idXM6IHsga2luZDogXCJkYXNoXCIsIG1heDogMjU2LCBjaGFyc2V0OiBcIltBLVphLXowLTkuXy1dXCIgfSxcbiAgZXZlbnRfcnVsZTogeyBraW5kOiBcImRhc2hcIiwgbWF4OiA2NCwgY2hhcnNldDogXCJbQS1aYS16MC05Ll8tXVwiIH0sXG4gIHNjaGVkdWxlOiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDY0LCBjaGFyc2V0OiBcIltBLVphLXowLTkuXy1dXCIgfSxcbiAgYWxhcm06IHsga2luZDogXCJkYXNoXCIsIG1heDogMjU1LCBjaGFyc2V0OiBcIltBLVphLXowLTlfLi1dXCIgfSxcbiAgZGFzaGJvYXJkOiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDI1NSwgY2hhcnNldDogXCJbQS1aYS16MC05Xy1dXCIgfSxcbiAgaWFtX3JvbGU6IHsga2luZDogXCJkYXNoXCIsIG1heDogNjQsIGNoYXJzZXQ6IFwiW0EtWmEtejAtOSs9LC5AXy1dXCIgfSxcbiAgaWFtX21hbmFnZWRfcG9saWN5OiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDEyOCwgY2hhcnNldDogXCJbQS1aYS16MC05Kz0sLkBfLV1cIiB9LFxuICBzdGF0ZV9tYWNoaW5lOiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDgwLCBjaGFyc2V0OiBcIltBLVphLXowLTlfLV1cIiB9LFxuICBjb2RlYnVpbGRfcHJvamVjdDogeyBraW5kOiBcImRhc2hcIiwgbWF4OiAxNTAsIGNoYXJzZXQ6IFwiW0EtWmEtejAtOV8tXVwiIH0sXG4gIGFwaV9yZXN0OiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDEyOCwgY2hhcnNldDogXCJbQS1aYS16MC05Xy1dXCIgfSxcbiAgYXBpX2h0dHA6IHsga2luZDogXCJkYXNoXCIsIG1heDogMTI4LCBjaGFyc2V0OiBcIltBLVphLXowLTlfLV1cIiB9LFxuICBhcGlfd2Vic29ja2V0OiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDEyOCwgY2hhcnNldDogXCJbQS1aYS16MC05Xy1dXCIgfSxcbiAgbG9nX2RlbGl2ZXJ5X3NvdXJjZTogeyBraW5kOiBcImRhc2hcIiwgbWF4OiA2MCwgY2hhcnNldDogXCJbQS1aYS16MC05Xy1dXCIgfSxcbiAgbG9nX2RlbGl2ZXJ5X2Rlc3RpbmF0aW9uOiB7IGtpbmQ6IFwiZGFzaFwiLCBtYXg6IDYwLCBjaGFyc2V0OiBcIltBLVphLXowLTlfLV1cIiB9LFxuICBsb2dfZ3JvdXA6IHsga2luZDogXCJsb2dcIiwgbWF4OiA1MTIsIGNoYXJzZXQ6IFwiW0EtWmEtejAtOV8tXVwiIH0sXG59O1xuXG4vKipcbiAqIFRoZSBydWxlcyBvZiBvbmUgY29udHJhY3QgdHlwZSwgb3IgYHVuZGVmaW5lZGAgd2hlbiB0aGUgY29udHJhY3Qgc3RhdGVzIG5vbmVcbiAqIChjb250cmFjdCBzZWN0aW9uIDIpLiBUaGUgbG9va3VwIGlzIGFuIG93bi1wcm9wZXJ0eSBjaGVjaywgc28gYW4gaW5oZXJpdGVkXG4gKiBuYW1lIHN1Y2ggYXMgYGNvbnN0cnVjdG9yYCwgYHRvU3RyaW5nYCwgYF9fcHJvdG9fX2Agb3IgYGhhc093blByb3BlcnR5YCBpcyBhblxuICogdW5rbm93biB0eXBlLCBuZXZlciBhIHR5cGUgd2l0aCBydWxlcy5cbiAqL1xuZnVuY3Rpb24gbmFtaW5nUnVsZShyZXNvdXJjZVR5cGU6IHN0cmluZyk6IFJ1bGUgfCB1bmRlZmluZWQge1xuICBpZiAoIU9iamVjdC5oYXNPd24oUlVMRVMsIHJlc291cmNlVHlwZSkpIHJldHVybiB1bmRlZmluZWQ7XG4gIHJldHVybiBSVUxFU1tyZXNvdXJjZVR5cGVdO1xufVxuXG4vKipcbiAqIEFQSSBuYW1lIHR5cGVzLiBUaGUgQ0RLIGRlZmF1bHRzIGFuIEFQSSBOYW1lIHRvZGF5LCBzbyBhIG5hbWUgZm9yIG9uZSBpc1xuICogZXhwbGljaXQgYW5kIHRha2VzIGEgcGluLCBuZXZlciBhIGdlbmVyYXRlZCBlbnRyeSAocjMsIEFEVi0xMzEyLTMpLlxuICovXG5jb25zdCBBUElfVFlQRVMgPSBuZXcgU2V0KFtcImFwaV9yZXN0XCIsIFwiYXBpX2h0dHBcIiwgXCJhcGlfd2Vic29ja2V0XCJdKTtcblxuLyoqXG4gKiBUeXBlcyB3aG9zZSBzZWN0aW9uIDIgcm93IGFkZHMgdGhlIFMzIHN0YXJ0L2VuZC1hbHBoYW51bWVyaWMgcnVsZS5cbiAqL1xuY29uc3QgUzNfVFlQRVMgPSBuZXcgU2V0KFtcInMzX2J1Y2tldFwiLCBcInMzX3ZlY3Rvcl9idWNrZXRcIiwgXCJzM192ZWN0b3JfaW5kZXhcIl0pO1xuXG4vKipcbiAqIFR5cGVzIHdob3NlIGZpeGVkLW5hbWUgY2hhcnNldCBkaWZmZXJzIGZyb20gdGhlIGRlcml2ZWQtbmFtZSBjaGFyc2V0IG9mIHRoZWlyXG4gKiBzZWN0aW9uIDIgcm93LiBBIGxvZyBncm91cCBpcyB0aGUgb25seSBvbmU6IG9uZSBvZiBpdHMgdHdvIGZpeGVkIHNoYXBlcyBpcyB0aGVcbiAqIExhbWJkYSBzZXJ2aWNlIHBhdGggYC9hd3MvbGFtYmRhL3tmdW5jdGlvbiBuYW1lfWAgKHNlY3Rpb24gMyksIHNvIGAvYCBpcyBwYXJ0XG4gKiBvZiB0aGUgY2hhcnNldCBldmVuIHRob3VnaCBubyBkZXJpdmVkIGxvZy1ncm91cCBuYW1lIGNvbnRhaW5zIG9uZS4gVGhlIHNoYXBlXG4gKiBydWxlIGJlbG93IGlzIHdoYXQgbmFycm93cyBpdCBhZ2FpbjogZXZlcnkgb3RoZXIgYC9gLWJlYXJpbmcgbG9nIGdyb3VwIGlzXG4gKiByZWZ1c2VkLlxuICovXG5jb25zdCBGSVhFRF9OQU1FX0NIQVJTRVRTID0gbmV3IE1hcChbW1wibG9nX2dyb3VwXCIsIFwiW0EtWmEtejAtOV8vLV1cIl1dKTtcblxuLyoqXG4gKiBUaGUgS01TIGFsaWFzIHBhdGggbGVhZCAoY29udHJhY3Qgc2VjdGlvbiAyKS5cbiAqL1xuY29uc3QgS01TX0FMSUFTX0xFQUQgPSBcImFsaWFzL1wiO1xuXG4vKipcbiAqIEFuIGFic29sdXRlIFNTTSBwYXJhbWV0ZXIgcGF0aDogYSBsZWFkIGAvYCwgdGhlbiBhdCBsZWFzdCBvbmUgbm9uLWVtcHR5XG4gKiBzZWdtZW50LCB3aXRoIG5vIGVtcHR5IHNlZ21lbnQgYW55d2hlcmUgKGNvbnRyYWN0IHNlY3Rpb24gMikuXG4gKi9cbmNvbnN0IFNTTV9QQVRIX1JFID0gL15cXC9bXi9dKyg/OlxcL1teL10rKSokLztcblxuLyoqXG4gKiBXaGV0aGVyIGEgZml4ZWQgbG9nLWdyb3VwIG5hbWUgaXMgb25lIG9mIHRoZSB0d28gc2hhcGVzIGNvbnRyYWN0IHNlY3Rpb24gM1xuICogc3RhdGVzLCBhbmQgbm90aGluZyBlbHNlOlxuICpcbiAqIC0gYSBsb2ctc291cmNlIG5hbWUsIGB0aGVvcnljbG91ZF97bmFtZXNwYWNlfV97YXBwfV97c3RhZ2V9X3tsb2dpY2FsfWAuIEl0c1xuICogICBzZWdtZW50cyBhcmUgam9pbmVkIHdpdGggYF9gIHByZWNpc2VseSBzbyB0aGUgb25lIGdyYW1tYXIgYWxzbyBzYXRpc2ZpZXNcbiAqICAgQ2xvdWRGcm9udCdzIGBbXFx3LV1gIGRlc3RpbmF0aW9uLCBzbyBzdWNoIGEgbmFtZSBjYXJyaWVzIG5vIGAvYCBhdCBhbGw7XG4gKiAtIHRoZSBMYW1iZGEgc2VydmljZSBwYXRoIGAvYXdzL2xhbWJkYS97ZnVuY3Rpb24gbmFtZX1gLCB3aG9zZSBmdW5jdGlvbiBuYW1lXG4gKiAgIHNhdGlzZmllcyB0aGUgYGxhbWJkYV9mdW5jdGlvbmAgcm93IG9mIHNlY3Rpb24gMiAobGVuZ3RoIGFuZCBjaGFyc2V0KS5cbiAqXG4gKiBBbnkgb3RoZXIgYC9gLWJlYXJpbmcgbmFtZSBpcyByZWZ1c2VkOiBgYXJiaXRyYXJ5L3BhdGhgIGlzIG5laXRoZXIgc2hhcGVcbiAqIChTQU5JVFktQVQtTjMtMDgpLlxuICpcbiAqIFRoZSBsb2ctc291cmNlIGJyYW5jaCBoZXJlIGlzIGEgc2hhcGUgdGVzdCBvbmx5LCBub3QgYW4gaWRlbnRpdHkgdGVzdDogaXRcbiAqIGNhbm5vdCB0ZWxsIHdob3NlIGNvbnRleHQgYSBuYW1lIGJlbG9uZ3MgdG8uIGBBcHBUaGVvcnlOYW1pbmdDb250ZXh0YFxuICogbmFycm93cyBpdCB0byB0aGUgY29udGV4dCdzIG93biBgdGhlb3J5Y2xvdWRfe25hbWVzcGFjZX1fe2FwcH1fe3N0YWdlfV9gXG4gKiBwcmVmaXggYW5kIHJlbWFpbmRlciBncmFtbWFyIHdoZW4gaXQgZGVjbGFyZXMgYSBmaXhlZCBuYW1lLlxuICovXG5mdW5jdGlvbiBpc0ZpeGVkTG9nR3JvdXBTaGFwZShuYW1lOiBzdHJpbmcpOiBib29sZWFuIHtcbiAgaWYgKCFuYW1lLmluY2x1ZGVzKFwiL1wiKSkgcmV0dXJuIHRydWU7XG4gIGlmICghbmFtZS5zdGFydHNXaXRoKExBTUJEQV9MT0dfR1JPVVBfTEVBRCkpIHJldHVybiBmYWxzZTtcbiAgY29uc3QgZnVuY3Rpb25OYW1lID0gbmFtZS5zbGljZShMQU1CREFfTE9HX0dST1VQX0xFQUQubGVuZ3RoKTtcbiAgY29uc3QgbGFtYmRhID0gUlVMRVMubGFtYmRhX2Z1bmN0aW9uO1xuICBpZiAoZnVuY3Rpb25OYW1lLmxlbmd0aCA+IGxhbWJkYS5tYXgpIHJldHVybiBmYWxzZTtcbiAgaWYgKGxhbWJkYS5taW4gIT09IHVuZGVmaW5lZCAmJiBmdW5jdGlvbk5hbWUubGVuZ3RoIDwgbGFtYmRhLm1pbikgcmV0dXJuIGZhbHNlO1xuICByZXR1cm4gbmV3IFJlZ0V4cChgXig/OiR7bGFtYmRhLmNoYXJzZXR9KSskYCkudGVzdChmdW5jdGlvbk5hbWUpO1xufVxuXG4vKipcbiAqIFR5cGVzIEFXUyBrZWVwcyB1bmlxdWUgYWNyb3NzIFJlZ2lvbnMgKGNvbnRyYWN0IHNlY3Rpb24gMTEuMSkuXG4gKi9cbmNvbnN0IEFDQ09VTlRfR0xPQkFMX1RZUEVTID0gbmV3IFNldChbXCJpYW1fcm9sZVwiLCBcImlhbV9tYW5hZ2VkX3BvbGljeVwiLCBcImRhc2hib2FyZFwiXSk7XG5cbi8qKlxuICogQVBJIGRpc3BsYXkgbmFtZXMgQVdTIGRvZXMgbm90IGtlZXAgdW5pcXVlLCBzbyBub3RoaW5nIGlzIHJlc2VydmVkIGZvciB0aGVtLlxuICovXG5jb25zdCBOT1RfVU5JUVVFX1RZUEVTID0gbmV3IFNldChbXCJhcGlfcmVzdFwiLCBcImFwaV9odHRwXCIsIFwiYXBpX3dlYnNvY2tldFwiXSk7XG5cbi8qKlxuICogVGhlIHJlZnVzYWwgZm9yIGEgdHlwZSB0aGUgY29udHJhY3Qgc3RhdGVzIG5vIG5hbWluZyBzY29wZSBmb3I6IGl0IGNhbm5vdCBiZVxuICogcmVzZXJ2ZWQsIHNvIGl0IGNhbm5vdCBiZSBkZXBsb3llZCB0aHJvdWdoIHRoZSBpbmRleCB1bnRpbCBhIHJldmlzaW9uIHN0YXRlc1xuICogaXRzIHNjb3BlLlxuICovXG5jb25zdCBVTktOT1dOX05BTUlOR19TQ09QRSA9IFwiYSB0eXBlIHdpdGggbm8gc3RhdGVkIG5hbWluZyBzY29wZSBjYW5ub3QgYmUgcmVzZXJ2ZWRcIjtcblxuY29uc3QgS0VFUEVSX0FDVElPTlNfR1JPVVAgPSBbXCJsb2dzOkZpbHRlckxvZ0V2ZW50c1wiLCBcImxvZ3M6RGVzY3JpYmVMb2dTdHJlYW1zXCJdO1xuY29uc3QgS0VFUEVSX0FDVElPTlNfU1RSRUFNID0gW1wibG9nczpHZXRMb2dFdmVudHNcIl07XG5cbmZ1bmN0aW9uIGZhaWwobWVzc2FnZTogc3RyaW5nKTogbmV2ZXIge1xuICB0aHJvdyBuZXcgRXJyb3IobWVzc2FnZSk7XG59XG5cbi8qKlxuICogVGhlIHJlZnVzYWwgY29udHJhY3Qgc2VjdGlvbnMgMSBhbmQgNCBzdGF0ZSBmb3IgdGhlIHR3byBsaXZlLWNvbXBhdGliaWxpdHlcbiAqIG5hbWluZyB0b29scyBvbiBhIG5hbWVzcGFjZWQgY29udGV4dDogYSBkZXBsb3ltZW50IHdob3NlIG5hbWVzIGNhcnJ5IHRoZVxuICogdGVuYW50IG5hbWVzcGFjZSB0YWtlcyBuZWl0aGVyIHRoZSBsZWdhY3kgcHJvZmlsZSBub3IgYSBnZW5lcmF0ZWQgZW50cnksXG4gKiBiZWNhdXNlIGVpdGhlciB3b3VsZCBwcm9kdWNlIGEgbmFtZSB3aXRoIG5vIG5hbWVzcGFjZSBhbmQgY29sbGlkZSBhY3Jvc3NcbiAqIHRlbmFudHMgaW4gYSBwb29sZWQgYWNjb3VudC5cbiAqL1xuY29uc3QgSE9TVEVEX1BST0ZJTEVfRkFJTFVSRSA9XG4gIFwiYSBob3N0ZWQgZGVwbG95bWVudCB0YWtlcyBubyBsZWdhY3kgcHJvZmlsZSBvciBnZW5lcmF0ZWQgZW50cmllc1wiO1xuXG5mdW5jdGlvbiBzaGEyNTZIZXgodGV4dDogc3RyaW5nKTogc3RyaW5nIHtcbiAgcmV0dXJuIGNyZWF0ZUhhc2goXCJzaGEyNTZcIikudXBkYXRlKHRleHQsIFwidXRmOFwiKS5kaWdlc3QoXCJoZXhcIik7XG59XG5cbmZ1bmN0aW9uIGJhc2UzMkxvd2VyKHRleHQ6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNvbnN0IGJ5dGVzID0gY3JlYXRlSGFzaChcInNoYTI1NlwiKS51cGRhdGUodGV4dCwgXCJ1dGY4XCIpLmRpZ2VzdCgpO1xuICBsZXQgYml0cyA9IDA7XG4gIGxldCB2YWx1ZSA9IDA7XG4gIGxldCBvdXQgPSBcIlwiO1xuICBmb3IgKGNvbnN0IGJ5dGUgb2YgYnl0ZXMpIHtcbiAgICB2YWx1ZSA9ICh2YWx1ZSA8PCA4KSB8IGJ5dGU7XG4gICAgYml0cyArPSA4O1xuICAgIHdoaWxlIChiaXRzID49IDUpIHtcbiAgICAgIG91dCArPSBCQVNFMzJbKHZhbHVlID4+PiAoYml0cyAtIDUpKSAmIDMxXTtcbiAgICAgIGJpdHMgLT0gNTtcbiAgICB9XG4gIH1cbiAgaWYgKGJpdHMgPiAwKSBvdXQgKz0gQkFTRTMyWyh2YWx1ZSA8PCAoNSAtIGJpdHMpKSAmIDMxXTtcbiAgcmV0dXJuIG91dDtcbn1cblxuZnVuY3Rpb24gc2hvcnRlbihmdWxsOiBzdHJpbmcsIGxpbWl0OiBudW1iZXIpOiBzdHJpbmcge1xuICBpZiAoZnVsbC5sZW5ndGggPD0gbGltaXQpIHJldHVybiBmdWxsO1xuICBjb25zdCBoZWFkID0gZnVsbC5zbGljZSgwLCBsaW1pdCAtIDkpLnJlcGxhY2UoL1stXy4vXSskLywgXCJcIik7XG4gIHJldHVybiBgJHtoZWFkfS0ke2Jhc2UzMkxvd2VyKGZ1bGwpLnNsaWNlKDAsIDgpfWA7XG59XG5cbmZ1bmN0aW9uIG5hbWVzcGFjZU9mKHZhbHVlczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFZhbHVlcyk6IHN0cmluZyB7XG4gIHJldHVybiB2YWx1ZXMubmFtZXNwYWNlID8/IExPR19QUkVGSVg7XG59XG5cbi8qKlxuICogQXBwbHkgdGhlIGhvc3RlZCBuYW1lc3BhY2UgbGFiZWwgcnVsZSAoY29udHJhY3Qgc2VjdGlvbiAxLCByNSByZXYxKTogYVxuICogbmFtZXNwYWNlIG90aGVyIHRoYW4gdGhlIHJlc2VydmVkIHBsYXRmb3JtIG9uZSBpcyBhdCBtb3N0XG4gKiBgSE9TVEVEX05BTUVTUEFDRV9NQVhgIGNoYXJhY3RlcnMgYW5kIG5ldmVyIHN0YXJ0cyB3aXRoIGBhd3NgIG9yIGBzc21gLiBUaG9zZVxuICogdHdvIHByZWZpeGVzIGFyZSByZXNlcnZlZCBieSBBV1MsIHNvIGEgbmFtZSBjYXJyeWluZyB0aGVtIGNhbm5vdCBiZSBjcmVhdGVkLlxuICovXG5mdW5jdGlvbiB2YWxpZGF0ZUhvc3RlZE5hbWVzcGFjZShuYW1lc3BhY2U6IHN0cmluZyk6IHZvaWQge1xuICBpZiAobmFtZXNwYWNlID09PSBMT0dfUFJFRklYKSByZXR1cm47XG4gIGlmIChuYW1lc3BhY2UubGVuZ3RoID4gSE9TVEVEX05BTUVTUEFDRV9NQVgpIHtcbiAgICBmYWlsKFwiaG9zdGVkIG5hbWVzcGFjZSBsb25nZXIgdGhhbiAxMiBjaGFyYWN0ZXJzXCIpO1xuICB9XG4gIGlmIChuYW1lc3BhY2Uuc3RhcnRzV2l0aChcImF3c1wiKSB8fCBuYW1lc3BhY2Uuc3RhcnRzV2l0aChcInNzbVwiKSkge1xuICAgIGZhaWwoXCJob3N0ZWQgbmFtZXNwYWNlIG11c3Qgbm90IHN0YXJ0IHdpdGggYXdzIG9yIHNzbVwiKTtcbiAgfVxufVxuXG4vKipcbiAqIFdoZXRoZXIgZXZlcnkgZGVyaXZlZCBuYW1lIGNhcnJpZXMgdGhlIG5hbWVzcGFjZSAoY29udHJhY3Qgc2VjdGlvbiAyLCByNSk6XG4gKiB0cnVlIGZvciBhIGhvc3RlZCBkZXBsb3ltZW50IGFuZCBmb3IgYW55IG5hbWVzcGFjZSBvdGhlciB0aGFuIHRoZSByZXNlcnZlZFxuICogcGxhdGZvcm0gb25lLiBUaGUgcGxhdGZvcm0gbmFtZXNwYWNlIGtlZXBzIHRoZSBjb21wYXRpYmlsaXR5IGZvcm0gYnl0ZSBmb3JcbiAqIGJ5dGUsIHNvIHRoZSBsaXZlIGhhcmQgZ2F0ZSAoY29udHJhY3Qgc2VjdGlvbiA0KSBpcyB1bmNoYW5nZWQuXG4gKi9cbmZ1bmN0aW9uIG5hbWVzcGFjZWQodmFsdWVzOiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0VmFsdWVzKTogYm9vbGVhbiB7XG4gIHJldHVybiB2YWx1ZXMuaG9zdGVkID09PSB0cnVlIHx8IG5hbWVzcGFjZU9mKHZhbHVlcykgIT09IExPR19QUkVGSVg7XG59XG5cbi8qKlxuICogVGhlIGB7bmFtZXNwYWNlfS17YXBwfS17c3RhZ2V9LXtsb2dpY2FsfWAgc3RlbSBvZiBhIGBkYXNoYCBuYW1lIG9yIGFuIFMzXG4gKiBhY2NvdW50LXJlZ2lvbmFsIHByZWZpeCwgd2l0aCBgL2AgaW4gdGhlIGxvZ2ljYWwgbmFtZSByZXBsYWNlZCBieSBgLWAuXG4gKi9cbmZ1bmN0aW9uIGRhc2hTdGVtKHZhbHVlczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFZhbHVlcywgbG9naWNhbDogc3RyaW5nKTogc3RyaW5nIHtcbiAgY29uc3QgcGFydHMgPSBbdmFsdWVzLmFwcCwgdmFsdWVzLnN0YWdlLCBsb2dpY2FsLnJlcGxhY2UoL1xcLy9nLCBcIi1cIildO1xuICBpZiAobmFtZXNwYWNlZCh2YWx1ZXMpKSBwYXJ0cy51bnNoaWZ0KG5hbWVzcGFjZU9mKHZhbHVlcykpO1xuICByZXR1cm4gcGFydHMuam9pbihcIi1cIik7XG59XG5cbi8qKlxuICogVGhlIGB7bmFtZXNwYWNlfS97YXBwfS97c3RhZ2V9L3tsb2dpY2FsfWAgc3RlbSBvZiBhIGBwYXRoYCBuYW1lLlxuICovXG5mdW5jdGlvbiBwYXRoU3RlbSh2YWx1ZXM6IEFwcFRoZW9yeU5hbWluZ0NvbnRleHRWYWx1ZXMsIGxvZ2ljYWw6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNvbnN0IHBhcnRzID0gW3ZhbHVlcy5hcHAsIHZhbHVlcy5zdGFnZSwgbG9naWNhbF07XG4gIGlmIChuYW1lc3BhY2VkKHZhbHVlcykpIHBhcnRzLnVuc2hpZnQobmFtZXNwYWNlT2YodmFsdWVzKSk7XG4gIHJldHVybiBwYXJ0cy5qb2luKFwiL1wiKTtcbn1cblxuLyoqXG4gKiBUaGUgbGVhZGluZyBuYW1lc3BhY2UgY29tcG9uZW50IGEgaG9zdGVkIHBpbiBtdXN0IGNhcnJ5LCBleGFjdGx5IHdoZXJlIHRoZVxuICogZGVyaXZlZCBmb3JtIHB1dHMgaXQgKGNvbnRyYWN0IHNlY3Rpb24gNCwgcjUgcmV2MSwgcmV2MikuIENvbnRhaW5pbmcgdGhlXG4gKiBuYW1lc3BhY2UgZWxzZXdoZXJlIGlzIG5vdCBlbm91Z2g6IGBzaG9wLWxhYi1ldmVudHNgIGlzIG5vdCBhIHBpbiBmb3JcbiAqIG5hbWVzcGFjZSBgaG9wYC5cbiAqL1xuZnVuY3Rpb24gaG9zdGVkUGluTGVhZCh2YWx1ZXM6IEFwcFRoZW9yeU5hbWluZ0NvbnRleHRWYWx1ZXMsIHJ1bGU6IFJ1bGUpOiBzdHJpbmcge1xuICBjb25zdCBuYW1lc3BhY2UgPSBuYW1lc3BhY2VPZih2YWx1ZXMpO1xuICBpZiAocnVsZS5raW5kID09PSBcInBhdGhcIikgcmV0dXJuIGAke3J1bGUubGVhZCA/PyBcIlwifSR7bmFtZXNwYWNlfS9gO1xuICBpZiAocnVsZS5raW5kID09PSBcImxvZ1wiKSByZXR1cm4gYCR7TE9HX1BSRUZJWH1fJHtuYW1lc3BhY2V9X2A7XG4gIHJldHVybiBgJHtuYW1lc3BhY2V9LWA7XG59XG5cbmZ1bmN0aW9uIHNvcnRlZENvcHkodmFsdWVzOiBzdHJpbmdbXSB8IHVuZGVmaW5lZCk6IHN0cmluZ1tdIHtcbiAgcmV0dXJuIFsuLi5uZXcgU2V0KHZhbHVlcyA/PyBbXSldLnNvcnQoKTtcbn1cblxuZnVuY3Rpb24gbG9nUHJlZml4KHZhbHVlczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFZhbHVlcyk6IHN0cmluZyB7XG4gIHJldHVybiBbTE9HX1BSRUZJWCwgbmFtZXNwYWNlT2YodmFsdWVzKSwgdmFsdWVzLmFwcCwgdmFsdWVzLnN0YWdlXS5qb2luKFwiX1wiKSArIFwiX1wiO1xufVxuXG4vKipcbiAqIFRoZSBgdGhlb3J5Y2xvdWRfcmVzb3VyY2VfbmFtaW5nLnYwLjFgIHByaW1pdGl2ZXMsIGV4cG9zZWQgZm9yIGpzaWkgc28gdGhlIEdvXG4gKiBhbmQgUHl0aG9uIENESyBiaW5kaW5ncyBzaGFyZSBvbmUgaW1wbGVtZW50YXRpb24uXG4gKi9cbmV4cG9ydCBjbGFzcyBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZyB7XG4gIHByaXZhdGUgY29uc3RydWN0b3IoKSB7fVxuXG4gIC8qKlxuICAgKiBWYWxpZGF0ZSB0aGUgYm91bmQgY29udGV4dCBncmFtbWFyLiBUaHJvd3Mgb24gYW4gaW52YWxpZCBjb250ZXh0LlxuICAgKlxuICAgKiBUaGUgbmFtaW5nIHByb2ZpbGUgYW5kIHRoZSBjb250ZXh0J3Mgb3duIGdlbmVyYXRlZCBlbnRyaWVzIGFyZSBwcm9wZXJ0aWVzIG9mXG4gICAqIHRoZSBjb250ZXh0LCBzbyBhIG5hbWVzcGFjZWQgY29udGV4dCB0aGF0IGNhcnJpZXMgZWl0aGVyIGlzIHJlZnVzZWQgaGVyZSDigJRcbiAgICogd2hlbiB0aGUgY29udGV4dCBpcyB2YWxpZGF0ZWQsIGF0IGNvbnN0cnVjdGlvbiDigJQgYW5kIG5vdCBvbmx5IGFzIGEgc2lkZVxuICAgKiBlZmZlY3Qgb2YgY29tcG9zaW5nIGEgcGh5c2ljYWwgbmFtZSAoY29udHJhY3Qgc2VjdGlvbnMgMSBhbmQgNCwgcjU7XG4gICAqIFNBTi1BVC1ONS0wMSkuIEEgaG9zdGVkIGNvbnRleHQgdGhhdCBkZWNsYXJlcyBub3RoaW5nIHlldCB3b3VsZCBvdGhlcndpc2VcbiAgICogc3RhbmQgYXMgYSB2YWxpZCBjb250ZXh0IHdob3NlIGV2ZXJ5IGZ1dHVyZSBuYW1lIGNvdWxkIGNhcnJ5IG5vIG5hbWVzcGFjZS5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgdmFsaWRhdGVDb250ZXh0KHZhbHVlczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFZhbHVlcyk6IHZvaWQge1xuICAgIGlmICghQVBQX1JFLnRlc3QodmFsdWVzLmFwcCkpIGZhaWwoXCJhcHBcIik7XG4gICAgaWYgKCFTVEFHRV9SRS50ZXN0KHZhbHVlcy5zdGFnZSkpIGZhaWwoXCJzdGFnZVwiKTtcbiAgICBpZiAoIUFDQ09VTlRfUkUudGVzdCh2YWx1ZXMuYWNjb3VudCkpIGZhaWwoXCJhY2NvdW50XCIpO1xuICAgIGlmICghUkVHSU9OX1JFLnRlc3QodmFsdWVzLnJlZ2lvbikpIGZhaWwoXCJyZWdpb25cIik7XG4gICAgLy8gcjUgcmV2MTogYSBob3N0ZWQgZGVwbG95bWVudCBhbHdheXMgc3VwcGxpZXMgaXRzIG5hbWVzcGFjZTsgaXQgbmV2ZXJcbiAgICAvLyBkZWZhdWx0cyB0byB0aGUgcGxhdGZvcm0gZm9ybS5cbiAgICBpZiAodmFsdWVzLmhvc3RlZCA9PT0gdHJ1ZSAmJiAhdmFsdWVzLm5hbWVzcGFjZSkge1xuICAgICAgZmFpbChcImEgaG9zdGVkIGRlcGxveW1lbnQgbXVzdCBzdXBwbHkgaXRzIG5hbWVzcGFjZVwiKTtcbiAgICB9XG4gICAgY29uc3QgbmFtZXNwYWNlID0gbmFtZXNwYWNlT2YodmFsdWVzKTtcbiAgICBpZiAoIU5BTUVTUEFDRV9SRS50ZXN0KG5hbWVzcGFjZSkpIGZhaWwoXCJuYW1lc3BhY2VcIik7XG4gICAgLy8gcjUgcmV2MTogYHRoZW9yeWNsb3VkYCBpcyByZXNlcnZlZCBmb3IgZmlyc3QtcGFydHkgcGxhdGZvcm0gYXBwcy4gQSBob3N0ZWRcbiAgICAvLyBkZXBsb3ltZW50IG1heSBuZXZlciB1c2UgaXQsIGJlY2F1c2UgaXRzIG5hbWVzIHdvdWxkIHRoZW4gY29sbGlkZSB3aXRoIHRoZVxuICAgIC8vIHBsYXRmb3JtIGFwcCdzIGluIGEgcG9vbGVkIGFjY291bnQuXG4gICAgaWYgKHZhbHVlcy5ob3N0ZWQgPT09IHRydWUgJiYgbmFtZXNwYWNlID09PSBMT0dfUFJFRklYKSB7XG4gICAgICBmYWlsKGBuYW1lc3BhY2UgJHtMT0dfUFJFRklYfSBpcyByZXNlcnZlZCBmb3IgZmlyc3QtcGFydHkgcGxhdGZvcm0gYXBwc2ApO1xuICAgIH1cbiAgICB2YWxpZGF0ZUhvc3RlZE5hbWVzcGFjZShuYW1lc3BhY2UpO1xuICAgIGlmIChuYW1lc3BhY2VkKHZhbHVlcykpIHtcbiAgICAgIGNvbnN0IGxlZ2FjeSA9ICh2YWx1ZXMubmFtaW5nUHJvZmlsZSA/PyBBcHBUaGVvcnlOYW1pbmdQcm9maWxlLkRFUklWRUQpID09PSBBcHBUaGVvcnlOYW1pbmdQcm9maWxlLkxFR0FDWTtcbiAgICAgIGlmIChsZWdhY3kgfHwgKHZhbHVlcy5nZW5lcmF0ZWQgPz8gW10pLmxlbmd0aCA+IDApIHtcbiAgICAgICAgZmFpbChIT1NURURfUFJPRklMRV9GQUlMVVJFKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICAvKipcbiAgICogQXBwbHkgdGhlIGhvc3RlZCBuYW1lc3BhY2UgbGFiZWwgcnVsZSB0byBvbmUgbmFtZXNwYWNlIChjb250cmFjdCBzZWN0aW9uIDEsXG4gICAqIHI1IHJldjEpOiBhIG5hbWVzcGFjZSBvdGhlciB0aGFuIHRoZSByZXNlcnZlZCBwbGF0Zm9ybSBvbmUgaXMgYXQgbW9zdCAxMlxuICAgKiBjaGFyYWN0ZXJzIGFuZCBuZXZlciBzdGFydHMgd2l0aCBgYXdzYCBvciBgc3NtYC4gVGhyb3dzIG9uIGEgbmFtZXNwYWNlXG4gICAqIG91dHNpZGUgaXQuXG4gICAqL1xuICBwdWJsaWMgc3RhdGljIHZhbGlkYXRlSG9zdGVkTmFtZXNwYWNlKG5hbWVzcGFjZTogc3RyaW5nKTogdm9pZCB7XG4gICAgdmFsaWRhdGVIb3N0ZWROYW1lc3BhY2UobmFtZXNwYWNlKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBXaGV0aGVyIGV2ZXJ5IGRlcml2ZWQgbmFtZSB1bmRlciB0aGVzZSB2YWx1ZXMgY2FycmllcyB0aGUgbmFtZXNwYWNlXG4gICAqIChjb250cmFjdCBzZWN0aW9uIDIsIHI1KTogdHJ1ZSBmb3IgYSBob3N0ZWQgZGVwbG95bWVudCBhbmQgZm9yIGFueSBuYW1lc3BhY2VcbiAgICogb3RoZXIgdGhhbiB0aGUgcmVzZXJ2ZWQgcGxhdGZvcm0gb25lLlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBuYW1lc3BhY2VkKHZhbHVlczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFZhbHVlcyk6IGJvb2xlYW4ge1xuICAgIHJldHVybiBuYW1lc3BhY2VkKHZhbHVlcyk7XG4gIH1cblxuICAvKipcbiAgICogVGhlIENsb3VkRm9ybWF0aW9uLWFwcGVuZGVkIGFjY291bnQtcmVnaW9uYWwgYnVja2V0IHN1ZmZpeC5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgczNBY2NvdW50UmVnaW9uYWxTdWZmaXgodmFsdWVzOiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0VmFsdWVzKTogc3RyaW5nIHtcbiAgICByZXR1cm4gYC0ke3ZhbHVlcy5hY2NvdW50fS0ke3ZhbHVlcy5yZWdpb259LWFuYDtcbiAgfVxuXG4gIC8qKlxuICAgKiBUaGUgYm91bmQgcHJlZml4IHNoYXJlZCBieSBldmVyeSBsb2cgc291cmNlIG9mIHRoZSBhcHAuXG4gICAqL1xuICBwdWJsaWMgc3RhdGljIGxvZ1NvdXJjZVByZWZpeCh2YWx1ZXM6IEFwcFRoZW9yeU5hbWluZ0NvbnRleHRWYWx1ZXMpOiBzdHJpbmcge1xuICAgIHJldHVybiBsb2dQcmVmaXgodmFsdWVzKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBNYXAgYSBsb2dpY2FsIGxvZyBzb3VyY2UgdG8gaXRzIHBoeXNpY2FsIGxvZy1ncm91cCBuYW1lLlxuICAgKlxuICAgKiBUaGUgY29udGV4dCBpcyB2YWxpZGF0ZWQgZmlyc3QsIHNvIHJlc29sdmluZyBvbmUgbG9nLXNvdXJjZSBuYW1lIGlzIGVub3VnaFxuICAgKiB0byByZWZ1c2UgYSBjb250ZXh0IHRoYXQgYnJlYWtzIGEgcnVsZTogYSBmb3JiaWRkZW4gbmFtaW5nIHByb2ZpbGUgbXVzdCBub3RcbiAgICogc3Vydml2ZSBvbiB0aGUgbG9nLW9ubHkgcGF0aCAoY29udHJhY3Qgc2VjdGlvbnMgMSBhbmQgNCwgcjU7IFNBTi1BVC1ONS0wMSkuXG4gICAqL1xuICBwdWJsaWMgc3RhdGljIGxvZ0dyb3VwTmFtZSh2YWx1ZXM6IEFwcFRoZW9yeU5hbWluZ0NvbnRleHRWYWx1ZXMsIGxvZ2ljYWw6IHN0cmluZyk6IHN0cmluZyB7XG4gICAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcudmFsaWRhdGVDb250ZXh0KHZhbHVlcyk7XG4gICAgaWYgKCFsb2dpY2FsLnN0YXJ0c1dpdGgoXCJsb2dzL1wiKSkgZmFpbChcImxvZyBsb2dpY2FsIG11c3Qgc3RhcnQgd2l0aCBsb2dzL1wiKTtcbiAgICByZXR1cm4gbG9nUHJlZml4KHZhbHVlcykgKyBsb2dpY2FsLnJlcGxhY2UoL1xcLy9nLCBcIl9cIik7XG4gIH1cblxuICAvKipcbiAgICogQ29tcG9zZSB0aGUgcGh5c2ljYWwgbmFtZSBvZiBvbmUgcmVzb3VyY2UuIEEgcGluIGFsd2F5cyB3aW5zLiBBIGdlbmVyYXRlZFxuICAgKiBlbnRyeSBtZWFucyBDbG91ZEZvcm1hdGlvbiBnZW5lcmF0ZXMgdGhlIG5hbWUgdG9kYXkgYW5kIHRoZSBjb25zdHJ1Y3Qgc2V0c1xuICAgKiBubyBwaHlzaWNhbC1uYW1lIHByb3BlcnR5LiBHZW5lcmF0ZWQgZW50cmllcyBhcmUgbGVnYWN5LW9ubHk7IGEgbGVnYWN5XG4gICAqIHByb2ZpbGUgbmVlZHMgZXhhY3RseSBvbmUgb2YgYSBwaW4gb3IgYSBnZW5lcmF0ZWQgZW50cnkuXG4gICAqXG4gICAqIEEgaG9zdGVkIGRlcGxveW1lbnQgKGBob3N0ZWQ6IHRydWVgLCBvciBhbnkgbmFtZXNwYWNlIG90aGVyIHRoYW4gdGhlXG4gICAqIHBsYXRmb3JtIG9uZSkgY2FycmllcyB0aGUgbmFtZXNwYWNlIGFzIHRoZSBmaXJzdCBjb21wb25lbnQgb2YgZXZlcnkgZGVyaXZlZFxuICAgKiBuYW1lLCBpdHMgUzMgYnVja2V0LW5hbWUgcHJlZml4IGluY2x1ZGVkLCBzbyBpdCByZWFjaGVzIHRoZSBzaG9ydGVuZWRcbiAgICogb3Zlci1idWRnZXQgZm9ybSBzb29uZXIgKGNvbnRyYWN0IHNlY3Rpb24gMi40KS4gSXQgdGFrZXMgbm8gZ2VuZXJhdGVkIGVudHJ5XG4gICAqIGFuZCBubyBsZWdhY3kgcHJvZmlsZSwgYW5kIGEgcGluIG11c3Qgc3RhcnQgd2l0aCBpdHMgbmFtZXNwYWNlIGNvbXBvbmVudFxuICAgKiAoY29udHJhY3Qgc2VjdGlvbnMgMiBhbmQgNCwgcjUpLlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBwaHlzaWNhbE5hbWUoXG4gICAgdmFsdWVzOiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0VmFsdWVzLFxuICAgIHJlc291cmNlVHlwZTogc3RyaW5nLFxuICAgIGxvZ2ljYWw6IHN0cmluZyxcbiAgKTogQXBwVGhlb3J5UGh5c2ljYWxOYW1lIHtcbiAgICBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy52YWxpZGF0ZUNvbnRleHQodmFsdWVzKTtcbiAgICBpZiAoIUxPR0lDQUxfUkUudGVzdChsb2dpY2FsKSkgZmFpbChcImxvZ2ljYWxcIik7XG4gICAgY29uc3QgcnVsZSA9IG5hbWluZ1J1bGUocmVzb3VyY2VUeXBlKTtcbiAgICBpZiAoIXJ1bGUpIGZhaWwoYHJlc291cmNlIHR5cGUgJHtyZXNvdXJjZVR5cGV9YCk7XG4gICAgY29uc3QgZ2VuZXJhdGVkID0gdmFsdWVzLmdlbmVyYXRlZCA/PyBbXTtcbiAgICBjb25zdCBsZWdhY3kgPSAodmFsdWVzLm5hbWluZ1Byb2ZpbGUgPz8gQXBwVGhlb3J5TmFtaW5nUHJvZmlsZS5ERVJJVkVEKSA9PT0gQXBwVGhlb3J5TmFtaW5nUHJvZmlsZS5MRUdBQ1k7XG4gICAgLy8gcjUgcmV2MjogdGhlIGxlZ2FjeSBwcm9maWxlIGFuZCBnZW5lcmF0ZWQgZW50cmllcyBhcmUgZmlyc3QtcGFydHlcbiAgICAvLyBsaXZlLWNvbXBhdGliaWxpdHkgdG9vbHMgb25seS4gQSBob3N0ZWQgZGVwbG95bWVudCB0YWtlcyBuZWl0aGVyLCBiZWNhdXNlIGFcbiAgICAvLyBwaW5uZWQgb3IgQ2xvdWRGb3JtYXRpb24tZ2VuZXJhdGVkIG5hbWUgY2FycmllcyBubyBuYW1lc3BhY2UgYW5kIHdvdWxkXG4gICAgLy8gY29sbGlkZSBhY3Jvc3MgdGVuYW50cyBpbiBhIHBvb2xlZCBhY2NvdW50LlxuICAgIGlmIChuYW1lc3BhY2VkKHZhbHVlcykgJiYgKGxlZ2FjeSB8fCBnZW5lcmF0ZWQubGVuZ3RoID4gMCkpIHtcbiAgICAgIGZhaWwoSE9TVEVEX1BST0ZJTEVfRkFJTFVSRSk7XG4gICAgfVxuICAgIGlmIChnZW5lcmF0ZWQubGVuZ3RoID4gMCAmJiAhbGVnYWN5KSB7XG4gICAgICBmYWlsKFwiZ2VuZXJhdGVkIGVudHJpZXMgYXJlIG9ubHkgdmFsaWQgdW5kZXIgdGhlIGxlZ2FjeSBuYW1pbmcgcHJvZmlsZVwiKTtcbiAgICB9XG4gICAgY29uc3Qga2V5ID0gYCR7cmVzb3VyY2VUeXBlfToke2xvZ2ljYWx9YDtcbiAgICBjb25zdCBwaW4gPSB2YWx1ZXMucGlucz8uW2tleV07XG4gICAgY29uc3Qga2VlcEdlbmVyYXRlZCA9IGdlbmVyYXRlZC5pbmNsdWRlcyhrZXkpO1xuICAgIC8vIHIzLCBBRFYtMTMxMi0zOiBDREsgZGVmYXVsdHMgYW4gQVBJIE5hbWUgdG9kYXksIHNvIGl0IGlzIGFuIGV4cGxpY2l0IG5hbWVcbiAgICAvLyBhbmQgdGFrZXMgYSBwaW4sIG5ldmVyIGEgZ2VuZXJhdGVkIGVudHJ5LlxuICAgIGlmIChrZWVwR2VuZXJhdGVkICYmIEFQSV9UWVBFUy5oYXMocmVzb3VyY2VUeXBlKSkge1xuICAgICAgZmFpbChcImFuIEFQSSBuYW1lIHRha2VzIGEgcGluLCBuZXZlciBhIGdlbmVyYXRlZCBlbnRyeVwiKTtcbiAgICB9XG4gICAgaWYgKHBpbiAhPT0gdW5kZWZpbmVkICYmIGtlZXBHZW5lcmF0ZWQpIGZhaWwoXCJhIHJlc291cmNlIGhhcyBib3RoIGEgcGluIGFuZCBhIGdlbmVyYXRlZCBlbnRyeVwiKTtcbiAgICBpZiAocGluICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIC8vIHI1IHJldjI6IGEgaG9zdGVkIHBpbiBzdGFydHMgd2l0aCBpdHMgbmFtZXNwYWNlIGNvbXBvbmVudCwgYXMgdGhlXG4gICAgICAvLyBkZXJpdmVkIGZvcm0gZG9lcy4gQSBuYW1lc3BhY2UgdGhhdCBtZXJlbHkgYXBwZWFycyBzb21ld2hlcmUgaW4gdGhlIG5hbWVcbiAgICAgIC8vIGlzIG5vdCB0aGUgbmFtZXNwYWNlIGNvbXBvbmVudC5cbiAgICAgIGlmIChuYW1lc3BhY2VkKHZhbHVlcykgJiYgIXBpbi5zdGFydHNXaXRoKGhvc3RlZFBpbkxlYWQodmFsdWVzLCBydWxlKSkpIHtcbiAgICAgICAgZmFpbChcImEgaG9zdGVkIHBpbiBtdXN0IHN0YXJ0IHdpdGggdGhlIG5hbWVzcGFjZSBjb21wb25lbnRcIik7XG4gICAgICB9XG4gICAgICByZXR1cm4geyBuYW1lOiBwaW4sIHBpbm5lZDogdHJ1ZSB9O1xuICAgIH1cbiAgICBpZiAoa2VlcEdlbmVyYXRlZCkgcmV0dXJuIHsgZ2VuZXJhdGVkOiB0cnVlIH07XG4gICAgaWYgKGxlZ2FjeSkge1xuICAgICAgZmFpbChgbGVnYWN5IG5hbWluZyBwcm9maWxlIHJlcXVpcmVzIGEgcGluIG9yIGEgZ2VuZXJhdGVkIGVudHJ5IGZvciAke2tleX1gKTtcbiAgICB9XG5cbiAgICBsZXQgb3V0OiBBcHBUaGVvcnlQaHlzaWNhbE5hbWU7XG4gICAgaWYgKHJ1bGUua2luZCA9PT0gXCJzM2FyXCIpIHtcbiAgICAgIGNvbnN0IHN1ZmZpeCA9IEFwcFRoZW9yeVJlc291cmNlTmFtaW5nLnMzQWNjb3VudFJlZ2lvbmFsU3VmZml4KHZhbHVlcyk7XG4gICAgICBjb25zdCBidWRnZXQgPSBydWxlLm1heCAtIHN1ZmZpeC5sZW5ndGg7XG4gICAgICBjb25zdCBwcmVmaXggPSBzaG9ydGVuKGRhc2hTdGVtKHZhbHVlcywgbG9naWNhbCksIGJ1ZGdldCk7XG4gICAgICBvdXQgPSB7IG5hbWU6IHByZWZpeCArIHN1ZmZpeCwgYnVja2V0TmFtZVByZWZpeDogcHJlZml4LCBidWNrZXROYW1lc3BhY2U6IFwiYWNjb3VudC1yZWdpb25hbFwiIH07XG4gICAgfSBlbHNlIGlmIChydWxlLmtpbmQgPT09IFwiZGFzaFwiKSB7XG4gICAgICBvdXQgPSB7IG5hbWU6IHNob3J0ZW4oZGFzaFN0ZW0odmFsdWVzLCBsb2dpY2FsKSwgcnVsZS5tYXgpIH07XG4gICAgfSBlbHNlIGlmIChydWxlLmtpbmQgPT09IFwicGF0aFwiKSB7XG4gICAgICBjb25zdCBmdWxsID0gYCR7cnVsZS5sZWFkID8/IFwiXCJ9JHtwYXRoU3RlbSh2YWx1ZXMsIGxvZ2ljYWwpfWA7XG4gICAgICBpZiAocmVzb3VyY2VUeXBlID09PSBcInNlY3JldFwiICYmIFNFQ1JFVF9UQUlMX1JFLnRlc3QoZnVsbCkpIHtcbiAgICAgICAgZmFpbChcInNlY3JldCBuYW1lIG11c3Qgbm90IGVuZCB3aXRoIGEgaHlwaGVuIGFuZCBzaXggY2hhcmFjdGVyc1wiKTtcbiAgICAgIH1cbiAgICAgIGlmIChyZXNvdXJjZVR5cGUgPT09IFwic3NtX3BhcmFtZXRlclwiICYmIChmdWxsLm1hdGNoKC9cXC8vZyk/Lmxlbmd0aCA/PyAwKSA+IDE1KSB7XG4gICAgICAgIGZhaWwoXCJzc20gaGllcmFyY2h5IGRlZXBlciB0aGFuIDE1XCIpO1xuICAgICAgfVxuICAgICAgaWYgKGZ1bGwubGVuZ3RoID4gcnVsZS5tYXgpIGZhaWwoXCJwYXRoIG5hbWUgb3ZlciBsaW1pdFwiKTtcbiAgICAgIG91dCA9IHsgbmFtZTogZnVsbCB9O1xuICAgIH0gZWxzZSBpZiAocnVsZS5raW5kID09PSBcImxvZ1wiKSB7XG4gICAgICBjb25zdCBuYW1lID0gQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcubG9nR3JvdXBOYW1lKHZhbHVlcywgbG9naWNhbCk7XG4gICAgICBpZiAobmFtZS5sZW5ndGggPiBydWxlLm1heCkgZmFpbChcImxvZyBncm91cCBvdmVyIGxpbWl0XCIpO1xuICAgICAgb3V0ID0geyBuYW1lIH07XG4gICAgfSBlbHNlIHtcbiAgICAgIGZhaWwoYHVuc3VwcG9ydGVkIGtpbmQgJHtTdHJpbmcocnVsZS5raW5kKX1gKTtcbiAgICB9XG5cbiAgICBjb25zdCBuYW1lID0gb3V0Lm5hbWUgYXMgc3RyaW5nO1xuICAgIGlmICghbmV3IFJlZ0V4cChgXig/OiR7cnVsZS5jaGFyc2V0fSkrJGApLnRlc3QobmFtZSkpIGZhaWwoXCJjaGFyc2V0XCIpO1xuICAgIGlmIChuYW1lLmxlbmd0aCA+IHJ1bGUubWF4KSBmYWlsKFwibGVuZ3RoXCIpO1xuICAgIGlmIChydWxlLm1pbiAhPT0gdW5kZWZpbmVkICYmIG5hbWUubGVuZ3RoIDwgcnVsZS5taW4pIGZhaWwoXCJsZW5ndGhcIik7XG4gICAgaWYgKFtcInMzX2J1Y2tldFwiLCBcInMzX3ZlY3Rvcl9idWNrZXRcIiwgXCJzM192ZWN0b3JfaW5kZXhcIl0uaW5jbHVkZXMocmVzb3VyY2VUeXBlKSAmJiAhUzNfRURHRVNfUkUudGVzdChuYW1lKSkge1xuICAgICAgZmFpbChcInMzIHN0YXJ0L2VuZFwiKTtcbiAgICB9XG4gICAgcmV0dXJuIG91dDtcbiAgfVxuXG4gIC8qKlxuICAgKiBUaGUgc2NvcGUgaW4gd2hpY2ggQVdTIHJlcXVpcmVzIGEgdHlwZSdzIG5hbWVzIHRvIGJlIHVuaXF1ZSAoY29udHJhY3RcbiAgICogc2VjdGlvbiAxMS4xKS4gQSB0eXBlIHRoZSBjb250cmFjdCBzdGF0ZXMgbm8gc2NvcGUgZm9yIGlzIHJlZnVzZWQ6IGl0IGNhbm5vdFxuICAgKiBiZSByZXNlcnZlZCwgc28gaXQgY2Fubm90IGJlIGRlcGxveWVkIHRocm91Z2ggdGhlIGluZGV4IHVudGlsIGEgcmV2aXNpb25cbiAgICogc3RhdGVzIGl0cyBzY29wZS5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgbmFtaW5nU2NvcGUocmVzb3VyY2VUeXBlOiBzdHJpbmcpOiBBcHBUaGVvcnlOYW1pbmdTY29wZSB7XG4gICAgaWYgKG5hbWluZ1J1bGUocmVzb3VyY2VUeXBlKSA9PT0gdW5kZWZpbmVkKSBmYWlsKFVOS05PV05fTkFNSU5HX1NDT1BFKTtcbiAgICBpZiAoTk9UX1VOSVFVRV9UWVBFUy5oYXMocmVzb3VyY2VUeXBlKSkgcmV0dXJuIEFwcFRoZW9yeU5hbWluZ1Njb3BlLk5PVF9VTklRVUU7XG4gICAgaWYgKEFDQ09VTlRfR0xPQkFMX1RZUEVTLmhhcyhyZXNvdXJjZVR5cGUpKSByZXR1cm4gQXBwVGhlb3J5TmFtaW5nU2NvcGUuQUNDT1VOVDtcbiAgICByZXR1cm4gQXBwVGhlb3J5TmFtaW5nU2NvcGUuQUNDT1VOVF9SRUdJT047XG4gIH1cblxuICAvKipcbiAgICogVmFsaWRhdGUgYSBwaHlzaWNhbCBuYW1lIHRoZSBjb250cmFjdCBmaXhlcyByYXRoZXIgdGhhbiBkZXJpdmVzIGFnYWluc3QgdGhlXG4gICAqIGNoYXJhY3RlciBhbmQgc2hhcGUgcnVsZXMgb2YgdGhlIHR5cGUncyBzZWN0aW9uIDIgcm93OiBjaGFyc2V0LCB0aGUgbGVuZ3RoXG4gICAqIHJhbmdlICgqKmJvdGgqKiBib3VuZHMgd2hlbiB0aGUgcm93IHN0YXRlcyBhIGxvd2VyIG9uZSwgbm90IG9ubHkgdGhlIHVwcGVyKSxcbiAgICogdGhlIFMzIHN0YXJ0L2VuZCBydWxlLCB0aGUgcGF0aCBydWxlcyAobGVhZCwgbm9uLWVtcHR5IHNlZ21lbnRzLCBkZXB0aCxcbiAgICogcmVzZXJ2ZWQgcHJlZml4ZXMsIHRoZSBgYWxpYXMvYXdzL2AgbmFtZXNwYWNlKSBhbmQgdGhlIHNlY3JldCBBUk4tc3VmZml4XG4gICAqIHJ1bGUuIFRocm93cyBvbiBhIG5hbWUgb3V0c2lkZSB0aGVtLlxuICAgKlxuICAgKiBUaGlzIGlzIHRoZSBzZWN0aW9uIDIgdGFibGUsIG5vdCBhIHNlY29uZCBvbmU6IGl0IHJlYWRzIHRoZSBzYW1lIHJ1bGUgcm93c1xuICAgKiB0aGUgZGVyaXZhdGlvbiB1c2VzLiBBIGBsb2dfZ3JvdXBgIGFjY2VwdHMgYC9gIGluIGFkZGl0aW9uIHRvIHRoZSBzZWN0aW9uIDJcbiAgICogY2hhcnNldCwgYnV0IG9ubHkgZm9yIHRoZSB0d28gZml4ZWQgc2hhcGVzIGNvbnRyYWN0IHNlY3Rpb24gMyBzdGF0ZXM6IGFcbiAgICogbG9nLXNvdXJjZSBuYW1lICh3aGljaCBjYXJyaWVzIG5vIGAvYCBhdCBhbGwsIGJlY2F1c2Ugc2VjdGlvbiAzIGpvaW5zIGl0c1xuICAgKiBzZWdtZW50cyB3aXRoIGBfYCkgb3IgdGhlIExhbWJkYSBzZXJ2aWNlIHBhdGggYC9hd3MvbGFtYmRhL3tmdW5jdGlvbiBuYW1lfWAsXG4gICAqIHdob3NlIGZ1bmN0aW9uIG5hbWUgc2F0aXNmaWVzIHRoZSBgbGFtYmRhX2Z1bmN0aW9uYCByb3cuIEFueSBvdGhlclxuICAgKiBgL2AtYmVhcmluZyBsb2cgZ3JvdXAgaXMgcmVmdXNlZCAoU0FOSVRZLUFULU4zLTA4KS5cbiAgICpcbiAgICogVGhlIGNoZWNrIGlzICoqc3RydWN0dXJhbCoqOiBpdCBob2xkcyBubyBjb250ZXh0IHZhbHVlcywgc28gaXQgY2Fubm90IHRlbGxcbiAgICogd2hldGhlciBhIGxvZy1zb3VyY2Utc2hhcGVkIG5hbWUgaXMgdGhpcyBuYW1pbmcgY29udGV4dCdzIG93biBzb3VyY2UuIFRoZVxuICAgKiBjb250ZXh0IGNvbXBsZXRlcyB0aGF0IHJ1bGUgaW4gYEFwcFRoZW9yeU5hbWluZ0NvbnRleHQuZGVjbGFyZUZpeGVkTmFtZWAsXG4gICAqIHdoaWNoIG93bnMgdGhlIGJvdW5kIGB0aGVvcnljbG91ZF97bmFtZXNwYWNlfV97YXBwfV97c3RhZ2V9X2AgcHJlZml4XG4gICAqIChTQU5JVFktQVQtTjMtMDgsIHJvdW5kIDQpLlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyB2YWxpZGF0ZVBoeXNpY2FsTmFtZShyZXNvdXJjZVR5cGU6IHN0cmluZywgbmFtZTogc3RyaW5nKTogdm9pZCB7XG4gICAgY29uc3QgcnVsZSA9IG5hbWluZ1J1bGUocmVzb3VyY2VUeXBlKTtcbiAgICBpZiAocnVsZSA9PT0gdW5kZWZpbmVkKSBmYWlsKFVOS05PV05fTkFNSU5HX1NDT1BFKTtcbiAgICBjb25zdCBjaGFyc2V0ID0gRklYRURfTkFNRV9DSEFSU0VUUy5nZXQocmVzb3VyY2VUeXBlKSA/PyBydWxlLmNoYXJzZXQ7XG4gICAgY29uc3QgcXVvdGVkID0gcXVvdGVGb3JNZXNzYWdlKG5hbWUpO1xuICAgIGlmIChuYW1lLmxlbmd0aCA9PT0gMCB8fCAhbmV3IFJlZ0V4cChgXig/OiR7Y2hhcnNldH0pKyRgKS50ZXN0KG5hbWUpKSB7XG4gICAgICBmYWlsKGBhIGZpeGVkICR7cmVzb3VyY2VUeXBlfSBuYW1lIG11c3QgbWF0Y2ggJHtjaGFyc2V0fSAoY29udHJhY3Qgc2VjdGlvbiAyKSwgZ290ICR7cXVvdGVkfWApO1xuICAgIH1cbiAgICBpZiAobmFtZS5sZW5ndGggPiBydWxlLm1heCkge1xuICAgICAgZmFpbChgYSBmaXhlZCAke3Jlc291cmNlVHlwZX0gbmFtZSBtdXN0IGJlIGF0IG1vc3QgJHtydWxlLm1heH0gY2hhcmFjdGVycywgZ290ICR7bmFtZS5sZW5ndGh9YCk7XG4gICAgfVxuICAgIGlmIChydWxlLm1pbiAhPT0gdW5kZWZpbmVkICYmIG5hbWUubGVuZ3RoIDwgcnVsZS5taW4pIHtcbiAgICAgIGZhaWwoYGEgZml4ZWQgJHtyZXNvdXJjZVR5cGV9IG5hbWUgbXVzdCBiZSBhdCBsZWFzdCAke3J1bGUubWlufSBjaGFyYWN0ZXJzIChjb250cmFjdCBzZWN0aW9uIDIpLCBnb3QgJHtuYW1lLmxlbmd0aH1gKTtcbiAgICB9XG4gICAgaWYgKHJ1bGUubGVhZCAhPT0gdW5kZWZpbmVkICYmICFuYW1lLnN0YXJ0c1dpdGgocnVsZS5sZWFkKSkge1xuICAgICAgZmFpbChgYSBmaXhlZCAke3Jlc291cmNlVHlwZX0gbmFtZSBtdXN0IHN0YXJ0IHdpdGggJHtKU09OLnN0cmluZ2lmeShydWxlLmxlYWQpfSAoY29udHJhY3Qgc2VjdGlvbiAyKSwgZ290ICR7cXVvdGVkfWApO1xuICAgIH1cbiAgICBpZiAoUzNfVFlQRVMuaGFzKHJlc291cmNlVHlwZSkgJiYgIVMzX0VER0VTX1JFLnRlc3QobmFtZSkpIHtcbiAgICAgIGZhaWwoYGEgZml4ZWQgJHtyZXNvdXJjZVR5cGV9IG5hbWUgbXVzdCBzdGFydCBhbmQgZW5kIHdpdGggYSBsZXR0ZXIgb3IgZGlnaXQgKGNvbnRyYWN0IHNlY3Rpb24gMiksIGdvdCAke3F1b3RlZH1gKTtcbiAgICB9XG4gICAgaWYgKHJlc291cmNlVHlwZSA9PT0gXCJzZWNyZXRcIiAmJiBTRUNSRVRfVEFJTF9SRS50ZXN0KG5hbWUpKSB7XG4gICAgICBmYWlsKGBhIGZpeGVkIHNlY3JldCBuYW1lIG11c3Qgbm90IGVuZCB3aXRoIGEgaHlwaGVuIGFuZCBzaXggY2hhcmFjdGVycyAoY29udHJhY3Qgc2VjdGlvbiAyKSwgZ290ICR7cXVvdGVkfWApO1xuICAgIH1cbiAgICBpZiAocmVzb3VyY2VUeXBlID09PSBcInNzbV9wYXJhbWV0ZXJcIikge1xuICAgICAgLy8gQSBwYXRoIG5hbWUgY2FycmllcyBhdCBsZWFzdCBvbmUgbm9uLWVtcHR5IHNlZ21lbnQgYWZ0ZXIgaXRzIGxlYWQgYC9gLFxuICAgICAgLy8gYW5kIG5vIGVtcHR5IHNlZ21lbnQ6IGAvYCBhbmQgYC9hLy9iYCBuYW1lIG5vdGhpbmcgQVdTIGNhbiBjcmVhdGUuXG4gICAgICBpZiAoIVNTTV9QQVRIX1JFLnRlc3QobmFtZSkpIHtcbiAgICAgICAgZmFpbChcbiAgICAgICAgICBgYSBmaXhlZCBzc21fcGFyYW1ldGVyIG5hbWUgbXVzdCBjYXJyeSBhdCBsZWFzdCBvbmUgbm9uLWVtcHR5IHNlZ21lbnQgYWZ0ZXIgaXRzIGxlYWQgXCIvXCIgYW5kIG5vIGVtcHR5IHNlZ21lbnQgKGNvbnRyYWN0IHNlY3Rpb24gMiksIGdvdCAke3F1b3RlZH1gLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgaWYgKChuYW1lLm1hdGNoKC9cXC8vZyk/Lmxlbmd0aCA/PyAwKSA+IDE1KSB7XG4gICAgICAgIGZhaWwoYGEgZml4ZWQgc3NtX3BhcmFtZXRlciBuYW1lIG11c3QgaGF2ZSBhdCBtb3N0IDE1IGxldmVscyAoY29udHJhY3Qgc2VjdGlvbiAyKSwgZ290ICR7cXVvdGVkfWApO1xuICAgICAgfVxuICAgICAgaWYgKC9eXFwvPyg/OmF3c3xzc20pKD86XFwvfCQpL2kudGVzdChuYW1lKSkge1xuICAgICAgICBmYWlsKGBhIGZpeGVkIHNzbV9wYXJhbWV0ZXIgbmFtZSBtdXN0IG5vdCBiZWdpbiB3aXRoIGF3cyBvciBzc20gKGNvbnRyYWN0IHNlY3Rpb24gMiksIGdvdCAke3F1b3RlZH1gKTtcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKHJlc291cmNlVHlwZSA9PT0gXCJrbXNfYWxpYXNcIikge1xuICAgICAgLy8gYGFsaWFzL2AgYWxvbmUgbmFtZXMgbm8gYWxpYXM6IHRoZSBuYW1lIGFmdGVyIHRoZSBsZWFkIGlzIHRoZSBhbGlhcy5cbiAgICAgIGlmIChuYW1lLmxlbmd0aCA8PSBLTVNfQUxJQVNfTEVBRC5sZW5ndGgpIHtcbiAgICAgICAgZmFpbChcbiAgICAgICAgICBgYSBmaXhlZCBrbXNfYWxpYXMgbmFtZSBtdXN0IGNhcnJ5IGEgbm9uLWVtcHR5IG5hbWUgYWZ0ZXIgaXRzICR7SlNPTi5zdHJpbmdpZnkoS01TX0FMSUFTX0xFQUQpfSBsZWFkIChjb250cmFjdCBzZWN0aW9uIDIpLCBnb3QgJHtxdW90ZWR9YCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICAgIGlmIChuYW1lLnN0YXJ0c1dpdGgoXCJhbGlhcy9hd3MvXCIpKSB7XG4gICAgICAgIGZhaWwoYGEgZml4ZWQga21zX2FsaWFzIG5hbWUgbXVzdCBub3QgYmUgaW4gdGhlIGFsaWFzL2F3cy8gbmFtZXNwYWNlIChjb250cmFjdCBzZWN0aW9uIDIpLCBnb3QgJHtxdW90ZWR9YCk7XG4gICAgICB9XG4gICAgfVxuICAgIGlmIChyZXNvdXJjZVR5cGUgPT09IFwibG9nX2dyb3VwXCIpIHtcbiAgICAgIGlmIChuYW1lLnN0YXJ0c1dpdGgoXCJhd3MvXCIpKSB7XG4gICAgICAgIGZhaWwoYGEgZml4ZWQgbG9nX2dyb3VwIG5hbWUgbXVzdCBub3QgYmVnaW4gd2l0aCBhd3MvIChjb250cmFjdCBzZWN0aW9uIDMpLCBnb3QgJHtxdW90ZWR9YCk7XG4gICAgICB9IGVsc2UgaWYgKCFpc0ZpeGVkTG9nR3JvdXBTaGFwZShuYW1lKSkge1xuICAgICAgICBmYWlsKFxuICAgICAgICAgIGBhIGZpeGVkIGxvZ19ncm91cCBuYW1lIG11c3QgYmUgZWl0aGVyIGEgc2VjdGlvbiAzIGxvZy1zb3VyY2UgbmFtZSAobm8gXCIvXCIpIG9yIHRoZSBMYW1iZGEgc2VydmljZSBwYXRoICR7SlNPTi5zdHJpbmdpZnkoTEFNQkRBX0xPR19HUk9VUF9MRUFEKX0gZm9sbG93ZWQgYnkgYSBuYW1lIHRoYXQgc2F0aXNmaWVzIHRoZSBsYW1iZGFfZnVuY3Rpb24gcm93IG9mIHRoZSBjb250cmFjdCBzZWN0aW9uIDMgbmFtaW5nIHRhYmxlLCBnb3QgJHtxdW90ZWR9YCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICAvKipcbiAgICogUmVmdXNlIHR3byBkaWZmZXJlbnQgbG9naWNhbCByZXNvdXJjZXMgaW4gb25lIG5hbWluZyBjb250ZXh0IHRoYXQgZGVyaXZlIHRoZVxuICAgKiBzYW1lIG5hbWUgaW4gdGhlIHNhbWUgbmFtaW5nIHNjb3BlLCBhbmQgcmV0dXJuIHRoZSBkZXJpdmVkLW5hbWUgYXJ0aWZhY3RcbiAgICogKGNvbnRyYWN0IHNlY3Rpb24gMTEuNCkuIEEgTGFtYmRhIGZ1bmN0aW9uIGFuZCBpdHMgSUFNIHJvbGUgbWF5IHNoYXJlIGEgbmFtZVxuICAgKiBiZWNhdXNlIHRoZWlyIHNjb3BlcyBkaWZmZXIsIGFuZCB0d28gQVBJcyBtYXkgc2hhcmUgb25lIGJlY2F1c2UgQVdTIGRvZXMgbm90XG4gICAqIGtlZXAgQVBJIG5hbWVzIHVuaXF1ZS4gUm93cyBrZWVwIHRoZSBvcmRlciBvZiB0aGUgZW50cmllcy5cbiAgICpcbiAgICogYGxvZ2ljYWxJZGAgaXMgdGhlIHJlc291cmNlJ3MgaWRlbnRpdHkgaW5zaWRlIHRoZSBuYW1pbmcgY29udGV4dDogaXRzXG4gICAqIENsb3VkRm9ybWF0aW9uIGxvZ2ljYWwgaWQsIG9yIHRoZSBvd25pbmcgc3RhY2sncyBjb25zdHJ1Y3QgcGF0aCBwbHVzIHRoYXRcbiAgICogbG9naWNhbCBpZCB3aGVuIHRoZSBjb250ZXh0IHNwYW5zIHNldmVyYWwgc3RhY2tzLiBBIENsb3VkRm9ybWF0aW9uIGxvZ2ljYWwgaWRcbiAgICogaXMgdW5pcXVlIG9ubHkgaW5zaWRlIG9uZSB0ZW1wbGF0ZSwgc28gYSBjYWxsZXIgdGhhdCBvd25zIG1vcmUgdGhhbiBvbmVcbiAgICogdGVtcGxhdGUgbXVzdCBwYXNzIHRoZSBxdWFsaWZpZWQgZm9ybTsgb3RoZXJ3aXNlIHR3byByZXNvdXJjZXMgaW4gZGlmZmVyZW50XG4gICAqIHN0YWNrcyB3aXRoIHRoZSBzYW1lIGxvY2FsIGxvZ2ljYWwgaWQgbG9vayBsaWtlIG9uZSByZS1kZWNsYXJlZCByZXNvdXJjZVxuICAgKiAoU0FOSVRZLUFULU4zLTA1KS4gVGhlIHJldHVybmVkIHJvdyBlY2hvZXMgdGhlIGlkZW50aXR5IGl0IHdhcyBnaXZlbi5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgc3ludGhDaGVjayhlbnRyaWVzOiBBcHBUaGVvcnlEZXJpdmVkTmFtZUlucHV0W10pOiBBcHBUaGVvcnlEZXJpdmVkTmFtZVtdIHtcbiAgICBjb25zdCBzZWVuID0gbmV3IE1hcDxzdHJpbmcsIHN0cmluZz4oKTtcbiAgICBjb25zdCBhcnRpZmFjdDogQXBwVGhlb3J5RGVyaXZlZE5hbWVbXSA9IFtdO1xuICAgIGZvciAoY29uc3QgZW50cnkgb2YgZW50cmllcykge1xuICAgICAgY29uc3Qgc2NvcGUgPSBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy5uYW1pbmdTY29wZShlbnRyeS50eXBlKTtcbiAgICAgIGNvbnN0IGdlbmVyYXRlZCA9IGVudHJ5LmdlbmVyYXRlZCA9PT0gdHJ1ZTtcbiAgICAgIGFydGlmYWN0LnB1c2goe1xuICAgICAgICAuLi4oZW50cnkubmFtZSAhPT0gdW5kZWZpbmVkICYmICFnZW5lcmF0ZWQgPyB7IG5hbWU6IGVudHJ5Lm5hbWUgfSA6IHt9KSxcbiAgICAgICAgdHlwZTogZW50cnkudHlwZSxcbiAgICAgICAgc2NvcGUsXG4gICAgICAgIGxvZ2ljYWxJZDogZW50cnkubG9naWNhbElkLFxuICAgICAgICAuLi4oZ2VuZXJhdGVkID8geyBnZW5lcmF0ZWQ6IHRydWUgfSA6IHt9KSxcbiAgICAgIH0pO1xuICAgICAgaWYgKHNjb3BlID09PSBBcHBUaGVvcnlOYW1pbmdTY29wZS5OT1RfVU5JUVVFIHx8IGdlbmVyYXRlZCkgY29udGludWU7XG4gICAgICBjb25zdCBrZXkgPSBgJHtzY29wZX1cXHUwMDAwJHtlbnRyeS50eXBlfVxcdTAwMDAke2VudHJ5Lm5hbWUgPz8gXCJcIn1gO1xuICAgICAgY29uc3QgaGVsZCA9IHNlZW4uZ2V0KGtleSk7XG4gICAgICBpZiAoaGVsZCAhPT0gdW5kZWZpbmVkICYmIGhlbGQgIT09IGVudHJ5LmxvZ2ljYWxJZCkge1xuICAgICAgICBmYWlsKGAke2hlbGR9IGFuZCAke2VudHJ5LmxvZ2ljYWxJZH0gZGVyaXZlICR7ZW50cnkubmFtZSA/PyBcIlwifSBpbiBzY29wZSAke3Njb3BlfWApO1xuICAgICAgfVxuICAgICAgc2Vlbi5zZXQoa2V5LCBlbnRyeS5sb2dpY2FsSWQpO1xuICAgIH1cbiAgICByZXR1cm4gYXJ0aWZhY3Q7XG4gIH1cblxuICAvKipcbiAgICogVGhlIGRlcml2ZWQtbmFtZSBhcnRpZmFjdCBhcyB0aGUgY2xvdWQtYXNzZW1ibHkgbWV0YWRhdGEgZG9jdW1lbnQsIHdpdGggdGhlXG4gICAqIGNvbnRyYWN0J3Mgc25ha2VfY2FzZSB3aXJlIGtleXMgYW5kIGEgZGV0ZXJtaW5pc3RpYyBlbnRyeSBvcmRlci5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgZGVyaXZlZE5hbWVzSnNvbihhcnRpZmFjdDogQXBwVGhlb3J5RGVyaXZlZE5hbWVzKTogc3RyaW5nIHtcbiAgICBjb25zdCBlbnRyaWVzID0gWy4uLmFydGlmYWN0LmVudHJpZXNdXG4gICAgICAubWFwKChlbnRyeSkgPT4gKHtcbiAgICAgICAgLi4uKGVudHJ5Lm5hbWUgIT09IHVuZGVmaW5lZCAmJiAhZW50cnkuZ2VuZXJhdGVkID8geyBuYW1lOiBlbnRyeS5uYW1lIH0gOiB7fSksXG4gICAgICAgIHR5cGU6IGVudHJ5LnR5cGUsXG4gICAgICAgIHNjb3BlOiBlbnRyeS5zY29wZSxcbiAgICAgICAgbG9naWNhbF9pZDogZW50cnkubG9naWNhbElkLFxuICAgICAgICAuLi4oZW50cnkuZ2VuZXJhdGVkID8geyBnZW5lcmF0ZWQ6IHRydWUgfSA6IHt9KSxcbiAgICAgIH0pKVxuICAgICAgLnNvcnQoKGEsIGIpID0+IHtcbiAgICAgICAgY29uc3Qga2V5ID0gKHJvdzogdHlwZW9mIGEpOiBzdHJpbmcgPT5cbiAgICAgICAgICBbcm93LnNjb3BlLCByb3cudHlwZSwgcm93Lm5hbWUgPz8gXCJcIiwgcm93LmxvZ2ljYWxfaWRdLmpvaW4oXCJcXHUwMDAwXCIpO1xuICAgICAgICBjb25zdCBsZWZ0ID0ga2V5KGEpO1xuICAgICAgICBjb25zdCByaWdodCA9IGtleShiKTtcbiAgICAgICAgcmV0dXJuIGxlZnQgPCByaWdodCA/IC0xIDogbGVmdCA+IHJpZ2h0ID8gMSA6IDA7XG4gICAgICB9KTtcbiAgICByZXR1cm4gSlNPTi5zdHJpbmdpZnkoe1xuICAgICAgY29udHJhY3Q6IGFydGlmYWN0LmNvbnRyYWN0LFxuICAgICAgc2NoZW1hOiBhcnRpZmFjdC5zY2hlbWEsXG4gICAgICBjb250ZXh0OiB7XG4gICAgICAgIG5hbWVzcGFjZTogYXJ0aWZhY3QuY29udGV4dC5uYW1lc3BhY2UgPz8gTE9HX1BSRUZJWCxcbiAgICAgICAgYXBwOiBhcnRpZmFjdC5jb250ZXh0LmFwcCxcbiAgICAgICAgc3RhZ2U6IGFydGlmYWN0LmNvbnRleHQuc3RhZ2UsXG4gICAgICAgIGFjY291bnQ6IGFydGlmYWN0LmNvbnRleHQuYWNjb3VudCxcbiAgICAgICAgcmVnaW9uOiBhcnRpZmFjdC5jb250ZXh0LnJlZ2lvbixcbiAgICAgIH0sXG4gICAgICBlbnRyaWVzLFxuICAgIH0pO1xuICB9XG5cbiAgLyoqXG4gICAqIFZhbGlkYXRlIG9uZSBzZWxlY3Rvci4gVGhyb3dzIG9uIGEgc2VsZWN0b3Igb3V0c2lkZSB0aGUgZ3JhbW1hci5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgdmFsaWRhdGVTZWxlY3RvcihzZWxlY3Rvcjogc3RyaW5nKTogdm9pZCB7XG4gICAgY29uc3QgYmFzZSA9IHNlbGVjdG9yLmVuZHNXaXRoKFwiLypcIikgPyBzZWxlY3Rvci5zbGljZSgwLCAtMikgOiBzZWxlY3RvcjtcbiAgICBpZiAoIUxPR0lDQUxfUkUudGVzdChiYXNlKSB8fCBiYXNlLnNwbGl0KFwiL1wiKVswXSAhPT0gXCJsb2dzXCIgfHwgKGJhc2UgPT09IFwibG9nc1wiICYmICFzZWxlY3Rvci5lbmRzV2l0aChcIi8qXCIpKSkge1xuICAgICAgZmFpbChgc2VsZWN0b3IgJHtzZWxlY3Rvcn1gKTtcbiAgICB9XG4gICAgaWYgKGJhc2UuaW5jbHVkZXMoXCIqXCIpKSBmYWlsKFwid2lsZGNhcmQgb25seSBhcyB0cmFpbGluZyAvKlwiKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBXaGV0aGVyIGEgc2VsZWN0b3IgbWF0Y2hlcyBhIGxvZ2ljYWwgc291cmNlLiBBIHRyYWlsaW5nIGAvKmAgbWF0Y2hlc1xuICAgKiBkZXNjZW5kYW50cyBvbmx5LlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBzZWxlY3Rvck1hdGNoZXMoc2VsZWN0b3I6IHN0cmluZywgbG9naWNhbDogc3RyaW5nKTogYm9vbGVhbiB7XG4gICAgaWYgKHNlbGVjdG9yLmVuZHNXaXRoKFwiLypcIikpIHJldHVybiBsb2dpY2FsLnN0YXJ0c1dpdGgoc2VsZWN0b3Iuc2xpY2UoMCwgLTEpKTtcbiAgICByZXR1cm4gbG9naWNhbCA9PT0gc2VsZWN0b3I7XG4gIH1cblxuICAvKipcbiAgICogV2hldGhlciBhIHNvdXJjZSBpcyB2aXNpYmxlOiBhbiBpbmNsdWRlIG1hdGNoZXMgYW5kIG5vIGV4Y2x1ZGUgZG9lcy5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgc291cmNlVmlzaWJsZShydWxlczogQXBwVGhlb3J5VmlzaWJpbGl0eVJ1bGVzLCBsb2dpY2FsOiBzdHJpbmcpOiBib29sZWFuIHtcbiAgICBjb25zdCBpbmNsdWRlZCA9IChydWxlcy5pbmNsdWRlID8/IFtdKS5zb21lKChzZWxlY3RvcikgPT4gQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcuc2VsZWN0b3JNYXRjaGVzKHNlbGVjdG9yLCBsb2dpY2FsKSk7XG4gICAgaWYgKCFpbmNsdWRlZCkgcmV0dXJuIGZhbHNlO1xuICAgIHJldHVybiAhKHJ1bGVzLmV4Y2x1ZGUgPz8gW10pLnNvbWUoKHNlbGVjdG9yKSA9PiBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy5zZWxlY3Rvck1hdGNoZXMoc2VsZWN0b3IsIGxvZ2ljYWwpKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBUaGUgZmlyc3QgMTIgaGV4IGNoYXJhY3RlcnMgb2YgU0hBLTI1NiBvdmVyIHRoZSBjYW5vbmljYWwgcnVsZXMuXG4gICAqL1xuICBwdWJsaWMgc3RhdGljIHJ1bGVWZXJzaW9uKHJ1bGVzOiBBcHBUaGVvcnlWaXNpYmlsaXR5UnVsZXMpOiBzdHJpbmcge1xuICAgIGNvbnN0IGNhbm9uaWNhbCA9IGB7XCJleGNsdWRlXCI6JHtKU09OLnN0cmluZ2lmeShzb3J0ZWRDb3B5KHJ1bGVzLmV4Y2x1ZGUpKX0sXCJpbmNsdWRlXCI6JHtKU09OLnN0cmluZ2lmeShzb3J0ZWRDb3B5KHJ1bGVzLmluY2x1ZGUpKX19YDtcbiAgICByZXR1cm4gc2hhMjU2SGV4KGNhbm9uaWNhbCkuc2xpY2UoMCwgMTIpO1xuICB9XG5cbiAgLyoqXG4gICAqIENvbXBpbGUgdGhlIHJ1bGVzIGludG8gdGhlIHJlYWRlci1yb2xlIGlubGluZSBwb2xpY3kgZG9jdW1lbnQuIFRoZSByZXR1cm5cbiAgICogdmFsdWUgaXMgdGhlIGNvbnRyYWN0IEpTT04sIHNvIGEgY29uc3VtZXIgY2FuIGNvbXBhcmUgaXQgYnl0ZSBmb3IgYnl0ZS5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgY29tcGlsZVZpc2liaWxpdHlQb2xpY3lKc29uKFxuICAgIHZhbHVlczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFZhbHVlcyxcbiAgICBydWxlczogQXBwVGhlb3J5VmlzaWJpbGl0eVJ1bGVzLFxuICApOiBzdHJpbmcge1xuICAgIGZvciAoY29uc3Qgc2VsZWN0b3Igb2YgWy4uLihydWxlcy5pbmNsdWRlID8/IFtdKSwgLi4uKHJ1bGVzLmV4Y2x1ZGUgPz8gW10pXSkge1xuICAgICAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcudmFsaWRhdGVTZWxlY3RvcihzZWxlY3Rvcik7XG4gICAgfVxuICAgIGNvbnN0IGJhc2UgPSBgYXJuOmF3czpsb2dzOiR7dmFsdWVzLnJlZ2lvbn06JHt2YWx1ZXMuYWNjb3VudH06bG9nLWdyb3VwOmA7XG4gICAgY29uc3QgYXJuc0ZvciA9IChzZWxlY3Rvcjogc3RyaW5nKTogc3RyaW5nW10gPT4ge1xuICAgICAgaWYgKHNlbGVjdG9yLmVuZHNXaXRoKFwiLypcIikpIHtcbiAgICAgICAgcmV0dXJuIFtiYXNlICsgbG9nUHJlZml4KHZhbHVlcykgKyBzZWxlY3Rvci5zbGljZSgwLCAtMSkucmVwbGFjZSgvXFwvL2csIFwiX1wiKSArIFwiKlwiXTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IG5hbWUgPSBsb2dQcmVmaXgodmFsdWVzKSArIHNlbGVjdG9yLnJlcGxhY2UoL1xcLy9nLCBcIl9cIik7XG4gICAgICByZXR1cm4gW2Jhc2UgKyBuYW1lLCBiYXNlICsgbmFtZSArIFwiOipcIl07XG4gICAgfTtcbiAgICBjb25zdCBhY3Rpb25zID0gWy4uLktFRVBFUl9BQ1RJT05TX0dST1VQLCAuLi5LRUVQRVJfQUNUSU9OU19TVFJFQU1dO1xuICAgIGNvbnN0IHN0YXRlbWVudHM6IHsgU2lkOiBzdHJpbmc7IEVmZmVjdDogc3RyaW5nOyBBY3Rpb246IHN0cmluZ1tdOyBSZXNvdXJjZTogc3RyaW5nW10gfVtdID0gW1xuICAgICAge1xuICAgICAgICBTaWQ6IFwiUmVhZE1hbmlmZXN0XCIsXG4gICAgICAgIEVmZmVjdDogXCJBbGxvd1wiLFxuICAgICAgICBBY3Rpb246IFtcInNzbTpHZXRQYXJhbWV0ZXJcIl0sXG4gICAgICAgIFJlc291cmNlOiBbXG4gICAgICAgICAgYGFybjphd3M6c3NtOiR7dmFsdWVzLnJlZ2lvbn06JHt2YWx1ZXMuYWNjb3VudH06cGFyYW1ldGVyLyR7TE9HX1BSRUZJWH0vdmlzaWJpbGl0eS8ke3ZhbHVlcy5hcHB9LyR7dmFsdWVzLnN0YWdlfS9tYW5pZmVzdGAsXG4gICAgICAgIF0sXG4gICAgICB9LFxuICAgIF07XG4gICAgY29uc3QgaW5jbHVkZWQgPSBzb3J0ZWRDb3B5KHJ1bGVzLmluY2x1ZGUpLmZsYXRNYXAoYXJuc0Zvcik7XG4gICAgY29uc3QgZXhjbHVkZWQgPSBzb3J0ZWRDb3B5KHJ1bGVzLmV4Y2x1ZGUpLmZsYXRNYXAoYXJuc0Zvcik7XG4gICAgaWYgKGluY2x1ZGVkLmxlbmd0aCA+IDApIHN0YXRlbWVudHMucHVzaCh7IFNpZDogXCJSZWFkSW5jbHVkZWRcIiwgRWZmZWN0OiBcIkFsbG93XCIsIEFjdGlvbjogYWN0aW9ucywgUmVzb3VyY2U6IGluY2x1ZGVkIH0pO1xuICAgIGlmIChleGNsdWRlZC5sZW5ndGggPiAwKSBzdGF0ZW1lbnRzLnB1c2goeyBTaWQ6IFwiRGVueUV4Y2x1ZGVkXCIsIEVmZmVjdDogXCJEZW55XCIsIEFjdGlvbjogYWN0aW9ucywgUmVzb3VyY2U6IGV4Y2x1ZGVkIH0pO1xuICAgIGNvbnN0IGRvY3VtZW50ID0gSlNPTi5zdHJpbmdpZnkoeyBWZXJzaW9uOiBcIjIwMTItMTAtMTdcIiwgU3RhdGVtZW50OiBzdGF0ZW1lbnRzIH0pO1xuICAgIGlmIChkb2N1bWVudC5sZW5ndGggPiBST0xFX1BPTElDWV9NQVgpIGZhaWwoXCJjb21waWxlZCBwb2xpY3kgb3ZlciByb2xlIHBvbGljeSBzaXplXCIpO1xuICAgIHJldHVybiBkb2N1bWVudDtcbiAgfVxuXG4gIC8qKlxuICAgKiBBc3NlbWJsZSB0aGUgc3ludGgtdGltZSB2aXNpYmlsaXR5IHByZXZpZXcuXG4gICAqL1xuICBwdWJsaWMgc3RhdGljIHZpc2liaWxpdHlQcmV2aWV3KFxuICAgIHZhbHVlczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFZhbHVlcyxcbiAgICBydWxlczogQXBwVGhlb3J5VmlzaWJpbGl0eVJ1bGVzLFxuICAgIHNvdXJjZXM6IHN0cmluZ1tdLFxuICApOiBBcHBUaGVvcnlWaXNpYmlsaXR5UHJldmlldyB7XG4gICAgQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcudmFsaWRhdGVDb250ZXh0KHZhbHVlcyk7XG4gICAgZm9yIChjb25zdCBzZWxlY3RvciBvZiBbLi4uKHJ1bGVzLmluY2x1ZGUgPz8gW10pLCAuLi4ocnVsZXMuZXhjbHVkZSA/PyBbXSldKSB7XG4gICAgICBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy52YWxpZGF0ZVNlbGVjdG9yKHNlbGVjdG9yKTtcbiAgICB9XG4gICAgcmV0dXJuIHtcbiAgICAgIHJ1bGVWZXJzaW9uOiBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy5ydWxlVmVyc2lvbihydWxlcyksXG4gICAgICBtYXRjaGVkTm93OiBzb3VyY2VzLmZpbHRlcigoc291cmNlKSA9PiBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy5zb3VyY2VWaXNpYmxlKHJ1bGVzLCBzb3VyY2UpKS5zb3J0KCksXG4gICAgICBub3RNYXRjaGVkTm93OiBzb3VyY2VzLmZpbHRlcigoc291cmNlKSA9PiAhQXBwVGhlb3J5UmVzb3VyY2VOYW1pbmcuc291cmNlVmlzaWJsZShydWxlcywgc291cmNlKSkuc29ydCgpLFxuICAgICAgZnV0dXJlOiB7IGluY2x1ZGU6IHNvcnRlZENvcHkocnVsZXMuaW5jbHVkZSksIGV4Y2x1ZGU6IHNvcnRlZENvcHkocnVsZXMuZXhjbHVkZSkgfSxcbiAgICB9O1xuICB9XG5cbiAgLyoqXG4gICAqIEFzc2VtYmxlIHRoZSBwdWJsaXNoZWQgbWFuaWZlc3QgKHRoZSBwcmV2aWV3IG1pbnVzIGBub3RNYXRjaGVkTm93YCkuXG4gICAqXG4gICAqIFRoZSB0ZW5hbnQgYXR0cmlidXRpb24gY29tZXMgZnJvbSB0aGUgbmFtaW5nIGNvbnRleHQgdmFsdWVzLCB3aGljaCBhcmUgdGhlXG4gICAqIG9uZSBzb3VyY2Ugb2YgdHJ1dGggZm9yIHRoZSBuYW1lc3BhY2UsIGFwcCBhbmQgc3RhZ2UgZXZlcnkgZW50cnkgdW5kZXIgaXRcbiAgICogYmVsb25ncyB0by5cbiAgICovXG4gIHB1YmxpYyBzdGF0aWMgdmlzaWJpbGl0eU1hbmlmZXN0KFxuICAgIHZhbHVlczogQXBwVGhlb3J5TmFtaW5nQ29udGV4dFZhbHVlcyxcbiAgICBydWxlczogQXBwVGhlb3J5VmlzaWJpbGl0eVJ1bGVzLFxuICAgIHNvdXJjZXM6IHN0cmluZ1tdLFxuICApOiBBcHBUaGVvcnlWaXNpYmlsaXR5TWFuaWZlc3Qge1xuICAgIGNvbnN0IHByZXZpZXcgPSBBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy52aXNpYmlsaXR5UHJldmlldyh2YWx1ZXMsIHJ1bGVzLCBzb3VyY2VzKTtcbiAgICByZXR1cm4ge1xuICAgICAgbmFtZXNwYWNlOiBuYW1lc3BhY2VPZih2YWx1ZXMpLFxuICAgICAgYXBwOiB2YWx1ZXMuYXBwLFxuICAgICAgc3RhZ2U6IHZhbHVlcy5zdGFnZSxcbiAgICAgIHJ1bGVWZXJzaW9uOiBwcmV2aWV3LnJ1bGVWZXJzaW9uLFxuICAgICAgbWF0Y2hlZE5vdzogcHJldmlldy5tYXRjaGVkTm93LFxuICAgICAgZnV0dXJlOiBwcmV2aWV3LmZ1dHVyZSxcbiAgICB9O1xuICB9XG5cbiAgLyoqXG4gICAqIFNlcmlhbGl6ZSBhIG1hbmlmZXN0IHRvIHRoZSBjb250cmFjdCBKU09OIHNoYXBlIHdyaXR0ZW4gdG8gU1NNLlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBtYW5pZmVzdEpzb24obWFuaWZlc3Q6IEFwcFRoZW9yeVZpc2liaWxpdHlNYW5pZmVzdCk6IHN0cmluZyB7XG4gICAgcmV0dXJuIEpTT04uc3RyaW5naWZ5KHtcbiAgICAgIG5hbWVzcGFjZTogbWFuaWZlc3QubmFtZXNwYWNlLFxuICAgICAgYXBwOiBtYW5pZmVzdC5hcHAsXG4gICAgICBzdGFnZTogbWFuaWZlc3Quc3RhZ2UsXG4gICAgICBydWxlX3ZlcnNpb246IG1hbmlmZXN0LnJ1bGVWZXJzaW9uLFxuICAgICAgbWF0Y2hlZF9ub3c6IG1hbmlmZXN0Lm1hdGNoZWROb3csXG4gICAgICBmdXR1cmU6IHsgaW5jbHVkZTogbWFuaWZlc3QuZnV0dXJlLmluY2x1ZGUgPz8gW10sIGV4Y2x1ZGU6IG1hbmlmZXN0LmZ1dHVyZS5leGNsdWRlID8/IFtdIH0sXG4gICAgfSk7XG4gIH1cblxuICAvKipcbiAgICogS2VlcGVyJ3MgcmVhZCBkZWNpc2lvbiwgaW4gdGhlIHJ1bnRpbWVzJyBwYXJhbWV0ZXIgb3JkZXIuIEZhaWxzIGNsb3NlZCBvbiBhXG4gICAqIGRlbmlhbCBvciBhbiB1bnJlYWNoYWJsZSBhY2NvdW50LlxuICAgKi9cbiAgcHVibGljIHN0YXRpYyBrZWVwZXJEZWNpc2lvbihcbiAgICBydWxlczogQXBwVGhlb3J5VmlzaWJpbGl0eVJ1bGVzLFxuICAgIGxvZ2ljYWw6IHN0cmluZyxcbiAgICBhd3NSZXN1bHQ6IHN0cmluZyxcbiAgKTogQXBwVGhlb3J5S2VlcGVyQW5zd2VyIHtcbiAgICBpZiAoIXJ1bGVzIHx8ICFBcHBUaGVvcnlSZXNvdXJjZU5hbWluZy5zb3VyY2VWaXNpYmxlKHJ1bGVzLCBsb2dpY2FsKSkge1xuICAgICAgcmV0dXJuIEFwcFRoZW9yeUtlZXBlckFuc3dlci5OT1RfU0hBUkVEO1xuICAgIH1cbiAgICBpZiAoYXdzUmVzdWx0ID09PSBcImV2ZW50c1wiKSByZXR1cm4gQXBwVGhlb3J5S2VlcGVyQW5zd2VyLkVWRU5UUztcbiAgICBpZiAoYXdzUmVzdWx0ID09PSBcImVtcHR5XCIgfHwgYXdzUmVzdWx0ID09PSBcIm5vdF9mb3VuZFwiKSByZXR1cm4gQXBwVGhlb3J5S2VlcGVyQW5zd2VyLkFMTE9XRURfTk9fRVZFTlRTO1xuICAgIHJldHVybiBBcHBUaGVvcnlLZWVwZXJBbnN3ZXIuTk9UX1NIQVJFRDtcbiAgfVxufVxuIl19