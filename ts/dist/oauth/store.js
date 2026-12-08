import { createHash } from "node:crypto";
/** Family-state status values of the transactional family capability. */
export const BROKER_FAMILY_STATUS_ACTIVE = "active";
export const BROKER_FAMILY_STATUS_REVOKED = "revoked";
/** A consumed client update presented a stale version. */
export class ClientVersionConflictError extends Error {
    constructor(message = "client record version conflict") {
        super(message);
        this.name = "ClientVersionConflictError";
    }
}
/** A broker compare-and-swap presented a stale version. */
export class BrokerVersionConflictError extends Error {
    constructor(message = "route refresh broker version conflict") {
        super(message);
        this.name = "BrokerVersionConflictError";
    }
}
/** The broker record is revoked, so it can be neither locked nor refreshed. */
export class BrokerRevokedError extends Error {
    constructor(message = "route refresh broker record is revoked") {
        super(message);
        this.name = "BrokerRevokedError";
    }
}
/** The broker record already holds an unexpired refresh lock. */
export class BrokerLockedError extends Error {
    constructor(message = "route refresh broker record is locked") {
        super(message);
        this.name = "BrokerLockedError";
    }
}
/** No broker record exists for the presented handle. */
export class BrokerNotFoundError extends Error {
    constructor(message = "route refresh broker record not found") {
        super(message);
        this.name = "BrokerNotFoundError";
    }
}
/**
 * The broker record exists but its local lifetime policy elapsed. It is
 * deliberately distinguishable from {@link BrokerNotFoundError} at the SPI so
 * the facade can attribute the failure (expiry versus absence) in telemetry,
 * while the client-facing body stays the uniform `invalid_grant`.
 */
export class BrokerExpiredError extends Error {
    constructor(message = "route refresh broker record expired") {
        super(message);
        this.name = "BrokerExpiredError";
    }
}
/** The broker store lacks the transactional family capability. */
export class BrokerFamilyCapabilityMissingError extends Error {
    constructor(message = "route refresh broker store lacks the transactional family capability") {
        super(message);
        this.name = "BrokerFamilyCapabilityMissingError";
    }
}
/** CreateFamily was called for a family ID that already exists. */
export class BrokerFamilyExistsError extends Error {
    constructor(message = "route refresh family already exists") {
        super(message);
        this.name = "BrokerFamilyExistsError";
    }
}
/** A family-marked record's required family state is missing or corrupt. */
export class BrokerFamilyStateUnavailableError extends Error {
    constructor(message = "route refresh family state is missing or corrupt") {
        super(message);
        this.name = "BrokerFamilyStateUnavailableError";
    }
}
/** A root, successor, or presented record fails its family/generation binding. */
export class BrokerFamilyMismatchError extends Error {
    constructor(message = "route refresh family or generation binding mismatch") {
        super(message);
        this.name = "BrokerFamilyMismatchError";
    }
}
/** A rotation successor handle is already stored. */
export class BrokerSuccessorExistsError extends Error {
    constructor(message = "route refresh successor already exists") {
        super(message);
        this.name = "BrokerSuccessorExistsError";
    }
}
/** A family-less record was presented for ordinary rotation. */
export class BrokerLegacyLineageUnsupportedError extends Error {
    constructor(message = "route refresh legacy lineage is unsupported for ordinary rotation") {
        super(message);
        this.name = "BrokerLegacyLineageUnsupportedError";
    }
}
/**
 * Bounds on outstanding authorize transactions.
 *
 * An authorize transaction is created by an unauthenticated GET and is deleted
 * only when it is consumed, so without a bound one source can allocate records
 * that nobody ever consumes. These mirror the Go reference store and the
 * in-memory MCP session/stream stores, and they are framework constants rather
 * than configuration a deployment can remove.
 */
export const DEFAULT_TRANSACTION_PER_SOURCE_CAPACITY = 32;
export const DEFAULT_TRANSACTION_CAPACITY = 4096;
/** The store refused to create a transaction past its outstanding bound. */
export class TransactionCapacityExceededError extends Error {
    constructor(message = "transaction capacity exceeded") {
        super(message);
        this.name = "TransactionCapacityExceededError";
    }
}
/** In-memory reference TransactionStore. */
export class MemoryTransactionStore {
    records = new Map();
    now;
    ttlSeconds;
    perSourceCapacity;
    capacity;
    constructor(options = {}) {
        this.now = options.now ?? (() => new Date());
        this.ttlSeconds = positiveSeconds(options.ttlSeconds, 600);
        this.perSourceCapacity = positiveInteger(options.perSourceCapacity, DEFAULT_TRANSACTION_PER_SOURCE_CAPACITY);
        this.capacity = positiveInteger(options.capacity, DEFAULT_TRANSACTION_CAPACITY);
    }
    /** Drops every expired record and returns how many it dropped. */
    sweepExpired() {
        let dropped = 0;
        for (const [key, stored] of this.records) {
            if (this.expired(stored.expiresAt)) {
                this.records.delete(key);
                dropped += 1;
            }
        }
        return dropped;
    }
    put(record) {
        const stored = structuredClone(record);
        if (expiryMs(stored.expiresAt) === null) {
            stored.expiresAt = this.defaultExpiry();
        }
        stored.version = positiveInteger(stored.version, 1);
        // A re-put of a live key replaces a record rather than adding one, so only a
        // new key is checked against the creation bounds.
        if (!this.records.has(stored.stateHash)) {
            this.sweepExpired();
            if (this.capacity > 0 && this.records.size >= this.capacity) {
                throw new TransactionCapacityExceededError(`the store holds ${this.records.size} outstanding transactions`);
            }
            const source = transactionSource(stored);
            if (this.perSourceCapacity > 0 &&
                source &&
                this.liveFor(source) >= this.perSourceCapacity) {
                throw new TransactionCapacityExceededError(`source ${JSON.stringify(source)} holds ${this.perSourceCapacity} outstanding transactions`);
            }
        }
        this.records.set(stored.stateHash, stored);
        return Promise.resolve();
    }
    liveFor(source) {
        let live = 0;
        for (const stored of this.records.values()) {
            if (transactionSource(stored) === source)
                live += 1;
        }
        return live;
    }
    /**
     * Consume-once. The record leaves the store whichever way the consume ends,
     * so an expired consume is terminal too: the caller sees `expired` once and
     * every later consume of the same hash is `not_found`, even if the clock
     * runs backwards past the record's expiry.
     */
    consume(stateHash) {
        const record = this.records.get(stateHash);
        if (!record)
            return Promise.resolve(null);
        this.records.delete(stateHash);
        record.status = this.expired(record.expiresAt) ? "expired" : "consumed";
        return Promise.resolve(structuredClone(record));
    }
    expired(expiresAt) {
        const at = expiryMs(expiresAt);
        return at !== null && this.now().getTime() >= at;
    }
    /** The record's expiry when the store applied its own TTL. */
    defaultExpiry() {
        return new Date(this.now().getTime() + this.ttlSeconds * 1000);
    }
}
/** In-memory reference AuthorizationCodeStore. */
export class MemoryAuthorizationCodeStore {
    records = new Map();
    consumed = new Set();
    now;
    ttlSeconds;
    constructor(options = {}) {
        this.now = options.now ?? (() => new Date());
        this.ttlSeconds = positiveSeconds(options.ttlSeconds, 60);
    }
    put(record) {
        const stored = structuredClone(record);
        if (expiryMs(stored.expiresAt) === null) {
            stored.expiresAt = this.defaultExpiry();
        }
        stored.version = positiveInteger(stored.version, 1);
        this.records.set(stored.codeHash, stored);
        this.consumed.delete(stored.codeHash);
        return Promise.resolve();
    }
    /**
     * Consume-once, but the record is retained so a replay is distinguishable
     * from an unknown code. The stored record is returned unmutated — its status
     * and version are the caller's, exactly as Go's in-memory reference store
     * does — and the terminal signal travels on the result instead: a replayed
     * code sets `replayed`, and a first consume of an expired code sets `expired`.
     * Both are terminal no matter which way the clock moves, so a backwards clock
     * can never make a burned code fresh again.
     */
    consume(codeHash) {
        const record = this.records.get(codeHash);
        if (!record)
            return Promise.resolve(null);
        if (this.consumed.has(codeHash)) {
            return Promise.resolve({
                record: structuredClone(record),
                replayed: true,
                expired: false,
            });
        }
        this.consumed.add(codeHash);
        const expired = this.expired(record.expiresAt);
        return Promise.resolve({
            record: expired ? null : structuredClone(record),
            replayed: false,
            expired,
        });
    }
    expired(expiresAt) {
        const at = expiryMs(expiresAt);
        return at !== null && this.now().getTime() >= at;
    }
    /** The record's expiry when the store applied its own TTL. */
    defaultExpiry() {
        return new Date(this.now().getTime() + this.ttlSeconds * 1000);
    }
}
/** In-memory reference ClientStore. */
export class MemoryClientStore {
    records = new Map();
    now;
    constructor(options = {}) {
        this.now = options.now ?? (() => new Date());
    }
    /**
     * Stores a copy at version 1, defaulting an unset or zero creation instant to
     * the store clock. A client record has no TTL: the age-out policy is the
     * application's, so put never applies one.
     */
    put(record) {
        const stored = structuredClone(record);
        stored.version = 1;
        const createdAtMs = expiryMs(stored.createdAt);
        if (createdAtMs === null || createdAtMs === 0) {
            stored.createdAt = this.now();
        }
        this.records.set(stored.clientIdHash, stored);
        return Promise.resolve();
    }
    get(clientIdHash) {
        const record = this.records.get(clientIdHash);
        return Promise.resolve(record ? structuredClone(record) : null);
    }
    update(record, expectedVersion) {
        const current = this.records.get(record.clientIdHash);
        if (!current || current.version !== expectedVersion) {
            return Promise.reject(new ClientVersionConflictError());
        }
        const updated = {
            ...structuredClone(record),
            version: expectedVersion + 1,
        };
        this.records.set(updated.clientIdHash, updated);
        return Promise.resolve(structuredClone(updated));
    }
}
/**
 * The reference broker store's default refresh-lock TTL, matching Go's
 * `oauthstore.DefaultRouteRefreshLockTTL`. It is 15 seconds because the lock has
 * to outlast the single upstream refresh call it protects while staying as short
 * as possible when that call dies: the M2.1 hardened upstream HTTP deadline is 10
 * seconds (the provider adapter's `DEFAULT_FETCH_TIMEOUT_SECONDS`, shared by the
 * discovery, token, and JWKS fetches), so 15 seconds is that deadline plus a
 * five-second margin. It is also well above the facade's three-second coalesce
 * wait cap, so a waiter that is waiting for a rotation can never outlive the lock
 * it is waiting on and steal it. It is deliberately not exported: the value is
 * pinned by the store test through the lock expiry a lock actually writes.
 */
const DEFAULT_ROUTE_REFRESH_LOCK_TTL_SECONDS = 15;
/**
 * In-memory reference RouteRefreshBrokerStore. Each handle carries its own
 * lifetime: a handle older than the store's TTL reports `expired` from every
 * operation, so it can be neither read, locked, swapped nor revoked, and a swap
 * on an absent handle is `not_found` rather than a create. An aged-out handle
 * is distinguishable from one that never existed at the SPI, even though the
 * facade renders the same client-facing body for both.
 */
export class MemoryRouteRefreshBrokerStore {
    records = new Map();
    storedAt = new Map();
    families = new Map();
    now;
    lockTtlMs;
    ttlMs;
    constructor(options = {}) {
        this.now = options.now ?? (() => new Date());
        this.lockTtlMs =
            positiveSeconds(options.lockTtlSeconds, DEFAULT_ROUTE_REFRESH_LOCK_TTL_SECONDS) * 1000;
        this.ttlMs = positiveSeconds(options.ttlSeconds, 900) * 1000;
    }
    /**
     * Seeds a handle: the store's own create path, and the only way a handle is
     * created. Creation is deliberately not a compare-and-swap, so a swap can
     * never resurrect a handle. A copy is stored with the caller's status
     * preserved verbatim, and a version below 1 is normalized to 1.
     */
    put(record) {
        const stored = {
            ...structuredClone(record),
            version: positiveInteger(record.version, 1),
        };
        this.records.set(stored.handleHash, stored);
        this.storedAt.set(stored.handleHash, this.now().getTime());
        return Promise.resolve();
    }
    /**
     * Reads one handle. An unknown key is `null`; a handle whose local lifetime
     * elapsed is {@link BrokerExpiredError}, so the facade can attribute the
     * rejection without making the client-facing body an oracle.
     */
    get(handleHash) {
        const record = this.records.get(handleHash);
        if (!record)
            return Promise.resolve(null);
        if (this.expired(handleHash)) {
            this.discard(handleHash);
            return Promise.reject(new BrokerExpiredError());
        }
        const familyError = this.familyStateError(record);
        if (familyError !== null)
            return Promise.reject(familyError);
        return Promise.resolve(structuredClone(record));
    }
    /**
     * Takes the exclusive refresh lock. The revoked check runs first, then lock
     * exclusivity, then the version guard, so concurrent contenders for one
     * handle observe `locked` rather than a version conflict and a revoked
     * handle never becomes lockable again. The lock expires at its own bound.
     * Acquiring it rewrites the handle's mutable state, so it advances the
     * record's content version; a caller that already held a lock must re-read
     * the handle before taking another one.
     */
    acquireLock(handleHash, lockOwner, expectedVersion) {
        const record = this.records.get(handleHash);
        if (!record)
            return Promise.reject(new BrokerNotFoundError());
        if (this.expired(handleHash)) {
            this.discard(handleHash);
            return Promise.reject(new BrokerExpiredError());
        }
        const familyError = this.familyStateError(record);
        if (familyError !== null)
            return Promise.reject(familyError);
        if (record.status === "revoked") {
            return Promise.reject(new BrokerRevokedError());
        }
        const at = this.now().getTime();
        const lockExpiresAt = expiryMs(record.refreshLockExpiresAt);
        if (lockExpiresAt !== null && at < lockExpiresAt) {
            return Promise.reject(new BrokerLockedError());
        }
        if (record.version !== expectedVersion) {
            return Promise.reject(new BrokerVersionConflictError());
        }
        record.refreshLockOwner = lockOwner;
        record.refreshLockExpiresAt = new Date(at + this.lockTtlMs);
        record.status = "refreshing";
        record.version += 1;
        return Promise.resolve(structuredClone(record));
    }
    /**
     * Versioned compare-and-swap. A swap never creates: an unknown handle is
     * `not_found`, an aged-out handle is `expired`, and creation is the seeder's
     * separate `put`. The presented version must equal
     * the stored record's version, and a revoked record refuses every swap. A
     * replacement that states no status adopts the stored one, so a rotation
     * cannot silently clear the handle's status. A rotation keeps the handle's
     * original stored-at instant, so refreshing a handle upstream does not extend
     * its local lifetime.
     */
    compareAndSwap(record, expectedVersion) {
        const current = this.records.get(record.handleHash);
        if (!current) {
            return Promise.reject(new BrokerNotFoundError());
        }
        if (this.expired(record.handleHash)) {
            this.discard(record.handleHash);
            return Promise.reject(new BrokerExpiredError());
        }
        const familyError = this.familyStateError(current);
        if (familyError !== null)
            return Promise.reject(familyError);
        if (current.status === "revoked") {
            return Promise.reject(new BrokerRevokedError());
        }
        if (current.version !== expectedVersion) {
            return Promise.reject(new BrokerVersionConflictError());
        }
        const swapped = {
            ...structuredClone(record),
            version: expectedVersion + 1,
        };
        if (!swapped.status) {
            swapped.status = current.status;
        }
        this.records.set(swapped.handleHash, swapped);
        return Promise.resolve(structuredClone(swapped));
    }
    /**
     * Revokes the handle. Revocation is idempotent and terminal: the transition
     * into `revoked` advances the record's content version, and a repeat revoke
     * leaves it alone. An aged-out handle is `expired`, not a resurrectable
     * record.
     */
    revoke(handleHash) {
        const record = this.records.get(handleHash);
        if (!record)
            return Promise.reject(new BrokerNotFoundError());
        if (this.expired(handleHash)) {
            this.discard(handleHash);
            return Promise.reject(new BrokerExpiredError());
        }
        if (record.status !== "revoked") {
            record.status = "revoked";
            record.version += 1;
        }
        delete record.refreshLockOwner;
        delete record.refreshLockExpiresAt;
        return Promise.resolve(structuredClone(record));
    }
    /**
     * Reports the local handle lifetime policy the store applies, in seconds, so
     * the facade can refuse a configuration that declares a different ceiling.
     */
    routeRefreshBrokerHandleTTLSeconds() {
        return this.ttlMs / 1000;
    }
    /**
     * Atomically creates an active family-state record and its generation-1 root
     * record. A pre-existing family ID, active or revoked, is never overwritten or
     * reactivated, and an existing root handle is never replaced.
     */
    createFamily(root) {
        if (!root.handleHash || !root.familyHash) {
            return Promise.reject(new Error("store: family root needs a handle and family hash"));
        }
        if (root.familyHash !== root.handleHash ||
            (root.chainGeneration ?? 0) !== 1) {
            return Promise.reject(new BrokerFamilyMismatchError());
        }
        if (root.status !== "issued" && root.status !== "active") {
            return Promise.reject(new BrokerFamilyMismatchError());
        }
        if (this.families.has(root.familyHash)) {
            return Promise.reject(new BrokerFamilyExistsError());
        }
        if (this.records.has(root.handleHash)) {
            return Promise.reject(new BrokerSuccessorExistsError());
        }
        const at = this.now();
        const stored = {
            ...structuredClone(root),
            status: root.status,
            version: 1,
        };
        this.families.set(root.familyHash, {
            familyHash: root.familyHash,
            status: BROKER_FAMILY_STATUS_ACTIVE,
            version: 1,
            createdAt: at,
        });
        this.records.set(stored.handleHash, stored);
        this.storedAt.set(stored.handleHash, at.getTime());
        return Promise.resolve(structuredClone(stored));
    }
    /**
     * Atomically rotates one family handle: lock owner, expected version, active
     * family, matching family/generation/identity, and successor uniqueness are
     * checked before the successor is created and the presented record updated.
     */
    rotateFamily(rotation) {
        if (!rotation.presentedHandleHash ||
            !rotation.successor ||
            !rotation.successor.handleHash) {
            return Promise.reject(new Error("store: rotation needs a presented handle and successor"));
        }
        if (!rotation.lockOwner)
            return Promise.reject(new BrokerLockedError());
        const presented = this.records.get(rotation.presentedHandleHash);
        if (!presented)
            return Promise.reject(new BrokerNotFoundError());
        if (this.expired(rotation.presentedHandleHash)) {
            this.discard(rotation.presentedHandleHash);
            return Promise.reject(new BrokerExpiredError());
        }
        if (!presented.familyHash) {
            return Promise.reject(new BrokerLegacyLineageUnsupportedError());
        }
        const familyError = this.familyStateError(presented);
        if (familyError !== null)
            return Promise.reject(familyError);
        if (presented.status === "revoked") {
            return Promise.reject(new BrokerRevokedError());
        }
        const at = this.now().getTime();
        const lockExpiresAt = expiryMs(presented.refreshLockExpiresAt);
        if (!presented.refreshLockOwner ||
            presented.refreshLockOwner !== rotation.lockOwner ||
            lockExpiresAt === null ||
            at >= lockExpiresAt) {
            return Promise.reject(new BrokerLockedError());
        }
        if (presented.version !== rotation.expectedVersion) {
            return Promise.reject(new BrokerVersionConflictError());
        }
        const successor = rotation.successor;
        if (successor.handleHash === presented.handleHash) {
            return Promise.reject(new BrokerSuccessorExistsError());
        }
        if (successor.familyHash !== presented.familyHash ||
            (successor.chainGeneration ?? 0) !==
                (presented.chainGeneration ?? 0) + 1 ||
            !sameBrokerIdentity(presented, successor)) {
            return Promise.reject(new BrokerFamilyMismatchError());
        }
        if (this.records.has(successor.handleHash)) {
            return Promise.reject(new BrokerSuccessorExistsError());
        }
        const storedSuccessor = {
            ...structuredClone(successor),
            status: successor.status,
            version: 1,
        };
        delete storedSuccessor.refreshLockOwner;
        delete storedSuccessor.refreshLockExpiresAt;
        if (storedSuccessor.status !== "issued") {
            return Promise.reject(new BrokerFamilyMismatchError());
        }
        const completed = {
            ...structuredClone(presented),
            encryptedGraceRefreshResponse: rotation.graceRefreshResponse,
            graceExpiresAt: rotation.graceExpiresAt,
            ...(rotation.graceAccessTokenExpiresAt === undefined
                ? {}
                : { graceAccessTokenExpiresAt: rotation.graceAccessTokenExpiresAt }),
            status: "active",
            version: presented.version + 1,
        };
        // The rotation is confirmed: the presented material was consumed and its
        // successor is stored, so the unconfirmed-attempt marker is cleared in the
        // same transaction that resolves it.
        delete completed.rotationUnconfirmedAt;
        delete completed.refreshLockOwner;
        delete completed.refreshLockExpiresAt;
        const presentedStoredAt = this.storedAt.get(presented.handleHash);
        this.records.set(storedSuccessor.handleHash, storedSuccessor);
        this.storedAt.set(storedSuccessor.handleHash, at);
        if (presentedStoredAt !== undefined) {
            this.storedAt.set(presented.handleHash, presentedStoredAt);
        }
        this.records.set(presented.handleHash, completed);
        return Promise.resolve(structuredClone(storedSuccessor));
    }
    /**
     * Lists every live record of one refresh family. Aged-out records are purged
     * as they are observed and are not listed; a blank family hash is answered
     * with an empty list, because no record can belong to no family.
     */
    listFamily(familyHash) {
        if (String(familyHash ?? "").trim() === "")
            return Promise.resolve([]);
        const family = [];
        for (const [handleHash, record] of this.records) {
            if (this.expired(handleHash)) {
                this.discard(handleHash);
                continue;
            }
            if (record.familyHash === familyHash) {
                family.push(structuredClone(record));
            }
        }
        return Promise.resolve(family);
    }
    /**
     * Atomically writes the family revocation tombstone and revokes every live
     * member it handles. The tombstone is terminal and authoritative: every get,
     * acquireLock, and rotateFamily of a family-marked handle honors it. A family
     * that never existed is an idempotent no-op; a family with live members but no
     * family state is a partially backfilled or corrupt lineage and fails closed.
     */
    revokeFamily(familyHash) {
        if (String(familyHash ?? "").trim() === "")
            return Promise.resolve([]);
        const state = this.families.get(familyHash);
        if (!state) {
            for (const [handleHash, record] of this.records) {
                if (this.expired(handleHash))
                    continue;
                if (record.familyHash === familyHash) {
                    return Promise.reject(new BrokerFamilyStateUnavailableError());
                }
            }
            return Promise.resolve([]);
        }
        if (state.status !== BROKER_FAMILY_STATUS_REVOKED) {
            state.status = BROKER_FAMILY_STATUS_REVOKED;
            state.revokedAt = this.now();
            state.version += 1;
        }
        const family = [];
        for (const [handleHash, record] of this.records) {
            if (this.expired(handleHash)) {
                this.discard(handleHash);
                continue;
            }
            if (record.familyHash !== familyHash)
                continue;
            if (record.status !== "revoked") {
                record.status = "revoked";
                record.version += 1;
            }
            delete record.refreshLockOwner;
            delete record.refreshLockExpiresAt;
            family.push(structuredClone(record));
        }
        return Promise.resolve(family);
    }
    /**
     * Reports the tombstone/binding error a family-marked record raises, or null
     * for a family-less record (which the facade refuses separately).
     */
    familyStateError(record) {
        if (!record.familyHash)
            return null;
        const state = this.families.get(record.familyHash);
        if (!state || !state.familyHash) {
            return new BrokerFamilyStateUnavailableError();
        }
        if (state.status === BROKER_FAMILY_STATUS_REVOKED) {
            return new BrokerRevokedError();
        }
        const generation = record.chainGeneration ?? 0;
        if (generation < 1)
            return new BrokerFamilyMismatchError();
        if (generation === 1 && record.handleHash !== record.familyHash) {
            return new BrokerFamilyMismatchError();
        }
        return null;
    }
    /** Whether the handle's own lifetime, apart from any refresh lock, elapsed. */
    expired(handleHash) {
        const storedAt = this.storedAt.get(handleHash);
        return (storedAt !== undefined && this.now().getTime() >= storedAt + this.ttlMs);
    }
    /**
     * Drops an expired handle. Every access — read or mutation — clears an
     * aged-out handle here, so it can be neither read, locked, swapped nor
     * revoked, and no operation ever recreates it.
     */
    discard(handleHash) {
        this.records.delete(handleHash);
        this.storedAt.delete(handleHash);
    }
}
/** Reports whether a successor preserves every identity field a handle binds. */
function sameBrokerIdentity(presented, successor) {
    return (presented.issuer === successor.issuer &&
        presented.stage === successor.stage &&
        presented.canonicalResource === successor.canonicalResource &&
        presented.clientNamespace === successor.clientNamespace &&
        presented.endpointKind === successor.endpointKind &&
        presented.partnerId === successor.partnerId &&
        presented.agentId === successor.agentId &&
        presented.clientIdHash === successor.clientIdHash &&
        presented.subjectIdHash === successor.subjectIdHash &&
        presented.scopeFingerprint === successor.scopeFingerprint &&
        presented.upstreamClientId === successor.upstreamClientId);
}
/** In-memory reference RateLimitStore. */
export class MemoryRateLimitStore {
    buckets = new Map();
    now;
    defaultLimit;
    defaultWindowSeconds;
    constructor(options = {}) {
        this.now = options.now ?? (() => new Date());
        this.defaultLimit = positiveInteger(options.limit, 60);
        this.defaultWindowSeconds = positiveSeconds(options.windowSeconds, 60);
    }
    /**
     * Increments one bucket and reports whether the increment stayed inside its
     * budget. The bucket is opened (or rolled over once its window elapsed) and
     * incremented before this method returns any promise, so concurrent checks
     * cannot interleave between the read and the write.
     */
    checkAndIncrement(key) {
        const bucketKey = [key.identifier, key.resource, key.operation].join("\u0000");
        const limit = positiveInteger(key.limit, this.defaultLimit);
        const windowMs = positiveSeconds(key.windowSeconds, this.defaultWindowSeconds) * 1000;
        const at = this.now().getTime();
        let bucket = this.buckets.get(bucketKey);
        if (!bucket || at >= bucket.resetAt) {
            bucket = { count: 0, resetAt: at + windowMs };
            this.buckets.set(bucketKey, bucket);
        }
        bucket.count += 1;
        const result = {
            allowed: bucket.count <= limit,
            limit,
            count: bucket.count,
            remaining: Math.max(0, limit - bucket.count),
            resetAt: new Date(bucket.resetAt),
        };
        return Promise.resolve(result);
    }
}
/**
 * Returns the store key for a protected value: the unpadded base64url SHA-256
 * digest of the value. Every store SPI is keyed by the hash of the value it
 * protects and never by the value itself, so a caller that seeds a record
 * directly — a pre-registered client, for example — derives the key with this
 * helper and the facade derives the same key when it looks the record up.
 */
export function hashKey(value) {
    return createHash("sha256").update(value, "utf8").digest("base64url");
}
/**
 * Runs the shared store conformance table against `stores`, resetting the
 * clock to its starting instant before every row, and throws on the first row
 * whose observable outcome differs from its `expect`. The returned count is
 * the number of rows executed, so a caller can assert it against the fixture.
 */
export async function runStoreConformance(stores, cases, clock) {
    const epoch = clock.now();
    let ran = 0;
    for (const testCase of cases ?? []) {
        clock.set(epoch);
        const actual = await runStoreCase(stores, testCase, clock);
        const expect = testCase.expect ?? {};
        const observed = {};
        for (const key of Object.keys(expect))
            observed[key] = actual[key];
        if (!deepEqual(observed, expect)) {
            throw new Error(`store conformance case ${testCase.id} failed: expected ${JSON.stringify(expect)}, got ${JSON.stringify(observed)}`);
        }
        ran += 1;
    }
    return { ran };
}
async function runStoreCase(stores, testCase, clock) {
    const params = testCase.params ?? {};
    const key = testCase.id;
    switch (testCase.scenario) {
        case "capacity_source_bound": {
            const perSource = numberParam(params, "per_source", 0);
            if (perSource <= 0) {
                throw new Error("capacity_source_bound needs a positive per_source");
            }
            const ttlSeconds = numberParam(params, "ttl_seconds", 600);
            const source = `client-hash:${key}`;
            let admitted = 0;
            let refusedAt = 0;
            let refused = "none";
            for (let attempt = 1; attempt <= perSource + 1; attempt += 1) {
                const record = transactionRecord(`${key}-${attempt}`, addSeconds(clock.now(), ttlSeconds));
                record.clientIdHash = source;
                try {
                    await stores.transaction.put(record);
                    admitted += 1;
                }
                catch (error) {
                    if (!(error instanceof TransactionCapacityExceededError))
                        throw error;
                    refusedAt = attempt;
                    refused = "capacity_refused";
                    break;
                }
            }
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            const afterSweepRecord = transactionRecord(`${key}-after-sweep`, addSeconds(clock.now(), ttlSeconds));
            afterSweepRecord.clientIdHash = source;
            let afterSweep = "ok";
            try {
                await stores.transaction.put(afterSweepRecord);
            }
            catch (error) {
                if (!(error instanceof TransactionCapacityExceededError))
                    throw error;
                afterSweep = "capacity_refused";
            }
            return {
                admitted,
                refused_at: refusedAt,
                refused,
                after_sweep: afterSweep,
            };
        }
        case "consume_single_use": {
            const ttlSeconds = numberParam(params, "ttl_seconds", 600);
            await stores.transaction.put(transactionRecord(key, addSeconds(clock.now(), ttlSeconds)));
            const first = await stores.transaction.consume(key);
            const second = await stores.transaction.consume(key);
            return {
                first: transactionOutcome(first),
                second: transactionOutcome(second),
            };
        }
        case "consume_after_ttl": {
            const ttlSeconds = numberParam(params, "ttl_seconds", 600);
            if (testCase.store === "authorization_code") {
                await stores.authorizationCode.put(authorizationCodeRecord(key, addSeconds(clock.now(), ttlSeconds)));
                clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
                const result = await stores.authorizationCode.consume(key);
                return { consume: authorizationCodeOutcome(result) };
            }
            await stores.transaction.put(transactionRecord(key, addSeconds(clock.now(), ttlSeconds)));
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            const consumed = await stores.transaction.consume(key);
            return { consume: transactionOutcome(consumed) };
        }
        case "consume_unknown": {
            const codeHash = key;
            if (testCase.store === "authorization_code") {
                const result = await stores.authorizationCode.consume(codeHash);
                return { consume: authorizationCodeOutcome(result) };
            }
            const result = await stores.transaction.consume(codeHash);
            return { consume: transactionOutcome(result) };
        }
        case "consume_single_use_then_replay": {
            const ttlSeconds = numberParam(params, "ttl_seconds", 60);
            await stores.authorizationCode.put(authorizationCodeRecord(key, addSeconds(clock.now(), ttlSeconds)));
            const first = await stores.authorizationCode.consume(key);
            const second = await stores.authorizationCode.consume(key);
            return {
                first: authorizationCodeOutcome(first),
                second: authorizationCodeOutcome(second),
            };
        }
        case "consume_record_payload": {
            const ttlSeconds = numberParam(params, "ttl_seconds", 60);
            await stores.authorizationCode.put(authorizationCodeRecord(key, addSeconds(clock.now(), ttlSeconds)));
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            const first = await stores.authorizationCode.consume(key);
            const replay = await stores.authorizationCode.consume(key);
            const fields = (result) => result === null || result.record === null
                ? { status: "none", version: -1 }
                : { status: result.record.status, version: result.record.version };
            const firstFields = fields(first);
            const replayFields = fields(replay);
            return {
                first: authorizationCodeOutcome(first),
                first_status: firstFields.status,
                first_version: firstFields.version,
                replay: authorizationCodeOutcome(replay),
                replay_status: replayFields.status,
                replay_version: replayFields.version,
            };
        }
        case "put_payload": {
            const putStatus = typeof params["put_status"] === "string" ? params["put_status"] : "";
            const putVersion = numberParam(params, "put_version", 0);
            if (testCase.store === "transaction") {
                const ttlSeconds = numberParam(params, "ttl_seconds", 600);
                await stores.transaction.put(transactionRecord(key, addSeconds(clock.now(), ttlSeconds), putVersion));
                const consumed = await stores.transaction.consume(key);
                // The status is deliberately not reported for the transaction store:
                // Go hands back the caller's status while this store stamps the consume
                // outcome on the record, so the two encodings differ by design.
                return {
                    consume: transactionOutcome(consumed),
                    version: consumed?.version ?? -1,
                };
            }
            if (testCase.store === "authorization_code") {
                const ttlSeconds = numberParam(params, "ttl_seconds", 60);
                await stores.authorizationCode.put(authorizationCodeRecord(key, addSeconds(clock.now(), ttlSeconds), {
                    status: putStatus,
                    version: putVersion,
                }));
                const result = await stores.authorizationCode.consume(key);
                const record = result?.record ?? null;
                return {
                    consume: authorizationCodeOutcome(result),
                    status: record?.status ?? "none",
                    version: record?.version ?? -1,
                };
            }
            await seedBrokerRecord(stores, brokerRecord(key, { status: putStatus, version: putVersion }));
            const record = await stores.routeRefreshBroker.get(key);
            return {
                get: record === null ? "not_found" : "ok",
                status: record?.status ?? "none",
                version: record?.version ?? -1,
            };
        }
        case "concurrent_consume": {
            const ttlSeconds = numberParam(params, "ttl_seconds", 60);
            const concurrency = numberParam(params, "concurrency", 16);
            if (testCase.store === "authorization_code") {
                await stores.authorizationCode.put(authorizationCodeRecord(key, addSeconds(clock.now(), ttlSeconds)));
                const results = await Promise.all(Array.from({ length: concurrency }, () => stores.authorizationCode.consume(key)));
                return tally(results.map((result) => authorizationCodeOutcome(result)), testCase.expect);
            }
            await stores.transaction.put(transactionRecord(key, addSeconds(clock.now(), ttlSeconds)));
            const results = await Promise.all(Array.from({ length: concurrency }, () => stores.transaction.consume(key)));
            return tally(results.map((result) => transactionOutcome(result)), testCase.expect);
        }
        case "put_get_update": {
            // The store's put owns the stored version, so a row that supplies a
            // put_version above 1 pins that put forces version 1.
            const record = clientRecord(key, numberParam(params, "put_version", 0));
            await stores.client.put(record);
            const stored = await stores.client.get(key);
            const updateOutcome = await clientUpdateOutcome(stores, stored ?? record, stored?.version ?? 1);
            return {
                get_version: stored?.version ?? 0,
                update: updateOutcome.outcome,
                updated_version: updateOutcome.version,
            };
        }
        case "update_stale_version": {
            const record = clientRecord(key);
            await stores.client.put(record);
            await clientUpdateOutcome(stores, record, 1);
            const conflict = await clientUpdateOutcome(stores, record, 1);
            const stored = await stores.client.get(key);
            return {
                update: conflict.outcome,
                get_version: stored?.version ?? 0,
            };
        }
        case "get_unknown": {
            if (testCase.store === "route_refresh_broker") {
                const record = await stores.routeRefreshBroker.get(key);
                return { get: record === null ? "not_found" : "ok" };
            }
            const record = await stores.client.get(key);
            return { get: record === null ? "not_found" : "ok" };
        }
        case "acquire_lock_exclusive_with_expiry": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const first = await brokerLockOutcome(stores, key, "owner-a", 1);
            // Acquiring the lock advances the record's version, so a contender
            // presents the version it would have read after the first acquisition.
            const held = await stores.routeRefreshBroker.get(key);
            const contended = await brokerLockOutcome(stores, key, "owner-b", held?.version ?? 1);
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            const current = await stores.routeRefreshBroker.get(key);
            const afterExpiry = await brokerLockOutcome(stores, key, "owner-b", current?.version ?? 1);
            return { first, contended, after_expiry: afterExpiry };
        }
        case "compare_and_swap_versioned": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const acquired = await brokerLockOutcome(stores, key, "owner-a", 1);
            const held = await stores.routeRefreshBroker.get(key);
            const version = held?.version ?? 1;
            const swapped = await brokerSwapOutcome(stores, brokerRecord(key), version);
            const stale = await brokerSwapOutcome(stores, brokerRecord(key), version);
            return { acquire_lock: acquired, swap: swapped, stale_swap: stale };
        }
        case "compare_and_swap_inherits_status": {
            // A rotation that states no status adopts the stored one, so a swap
            // against a locked handle stays refreshing rather than clearing it.
            await seedBrokerRecord(stores, brokerRecord(key, { status: "issued" }));
            const seeded = await stores.routeRefreshBroker.get(key);
            await stores.routeRefreshBroker.acquireLock(key, "owner-inherit", seeded?.version ?? 1);
            const held = await stores.routeRefreshBroker.get(key);
            const swapped = await stores.routeRefreshBroker.compareAndSwap(brokerRecord(key, { status: "" }), held?.version ?? 1);
            return { status: swapped.status };
        }
        case "compare_and_swap_unknown": {
            // A swap never creates: this handle was never seeded, so the swap is
            // not-found in every runtime and creation stays the seeder's own path.
            return { swap: await brokerSwapOutcome(stores, brokerRecord(key), 0) };
        }
        case "negative_expected_version": {
            // A negative expected version is never a skip-version-check wildcard:
            // the swap and the lock both report a version conflict, in every runtime.
            await seedBrokerRecord(stores, brokerRecord(key));
            const record = await stores.routeRefreshBroker.get(key);
            if (record === null) {
                throw new Error(`store conformance case ${testCase.id}: the seeded handle is missing`);
            }
            const swap = await brokerSwapOutcome(stores, record, -1);
            let acquireLock;
            try {
                await stores.routeRefreshBroker.acquireLock(key, "owner-negative", -1);
                acquireLock = "ok";
            }
            catch (err) {
                acquireLock = brokerErrorOutcome(err);
            }
            return { swap, acquire_lock: acquireLock };
        }
        case "revoke_idempotent": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const first = await revokeOutcome(stores, key);
            const again = await revokeOutcome(stores, key);
            const record = await stores.routeRefreshBroker.get(key);
            return {
                revoke: first,
                revoke_again: again,
                status: record?.status ?? "not_found",
            };
        }
        case "revoke_then_lock": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const revoked = await revokeOutcome(stores, key);
            const locked = await brokerLockOutcome(stores, key, "owner-a", 1);
            return { revoke: revoked, acquire_lock: locked };
        }
        case "concurrent_acquire_lock": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const concurrency = numberParam(params, "concurrency", 16);
            const results = await Promise.all(Array.from({ length: concurrency }, (_unused, index) => brokerLockOutcome(stores, key, `owner-${index}`, 1)));
            return tally(results, testCase.expect);
        }
        case "concurrent_revoke": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const concurrency = numberParam(params, "concurrency", 16);
            const results = await Promise.all(Array.from({ length: concurrency }, () => revokeOutcome(stores, key)));
            return tally(results, testCase.expect);
        }
        case "check_and_increment": {
            const limit = numberParam(params, "limit", 1);
            const windowSeconds = numberParam(params, "window_seconds", 60);
            const checks = numberParam(params, "checks", 1);
            const outcomes = [];
            for (let index = 0; index < checks; index += 1) {
                outcomes.push(await rateLimitOutcome(stores, {
                    identifier: key,
                    resource: "conformance",
                    operation: "check_and_increment",
                    limit,
                    windowSeconds,
                }));
            }
            return { outcomes };
        }
        case "window_reset": {
            const limit = numberParam(params, "limit", 1);
            const windowSeconds = numberParam(params, "window_seconds", 60);
            const rateLimitKey = {
                identifier: key,
                resource: "conformance",
                operation: "window_reset",
                limit,
                windowSeconds,
            };
            const first = await rateLimitOutcome(stores, rateLimitKey);
            const second = await rateLimitOutcome(stores, rateLimitKey);
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            const afterWindow = await rateLimitOutcome(stores, rateLimitKey);
            return { first, second, after_window: afterWindow };
        }
        case "consume_after_ttl_then_replay": {
            const ttlSeconds = numberParam(params, "ttl_seconds", 600);
            const advanceMs = numberParam(params, "advance_seconds", 0) * 1000;
            if (testCase.store === "authorization_code") {
                await stores.authorizationCode.put(authorizationCodeRecord(key, addSeconds(clock.now(), ttlSeconds)));
                clock.advance(advanceMs);
                const first = await stores.authorizationCode.consume(key);
                const second = await stores.authorizationCode.consume(key);
                return {
                    first: authorizationCodeOutcome(first),
                    second: authorizationCodeOutcome(second),
                };
            }
            await stores.transaction.put(transactionRecord(key, addSeconds(clock.now(), ttlSeconds)));
            clock.advance(advanceMs);
            const first = await stores.transaction.consume(key);
            const second = await stores.transaction.consume(key);
            return {
                first: transactionOutcome(first),
                second: transactionOutcome(second),
            };
        }
        case "clock_back_after_consume": {
            const ttlSeconds = numberParam(params, "ttl_seconds", 600);
            const backMs = numberParam(params, "clock_back_seconds", 0) * 1000;
            if (testCase.store === "authorization_code") {
                await stores.authorizationCode.put(authorizationCodeRecord(key, addSeconds(clock.now(), ttlSeconds)));
                const first = await stores.authorizationCode.consume(key);
                clock.advance(-backMs);
                const afterClockBack = await stores.authorizationCode.consume(key);
                return {
                    first: authorizationCodeOutcome(first),
                    after_clock_back: authorizationCodeOutcome(afterClockBack),
                };
            }
            await stores.transaction.put(transactionRecord(key, addSeconds(clock.now(), ttlSeconds)));
            const first = await stores.transaction.consume(key);
            clock.advance(-backMs);
            const afterClockBack = await stores.transaction.consume(key);
            return {
                first: transactionOutcome(first),
                after_clock_back: transactionOutcome(afterClockBack),
            };
        }
        case "clock_back_after_expired_consume": {
            const ttlSeconds = numberParam(params, "ttl_seconds", 600);
            const advanceMs = numberParam(params, "advance_seconds", 0) * 1000;
            const backMs = numberParam(params, "clock_back_seconds", 0) * 1000;
            if (testCase.store === "authorization_code") {
                await stores.authorizationCode.put(authorizationCodeRecord(key, addSeconds(clock.now(), ttlSeconds)));
                clock.advance(advanceMs);
                const first = await stores.authorizationCode.consume(key);
                clock.advance(-backMs);
                const afterClockBack = await stores.authorizationCode.consume(key);
                return {
                    first: authorizationCodeOutcome(first),
                    after_clock_back: authorizationCodeOutcome(afterClockBack),
                };
            }
            await stores.transaction.put(transactionRecord(key, addSeconds(clock.now(), ttlSeconds)));
            clock.advance(advanceMs);
            const first = await stores.transaction.consume(key);
            clock.advance(-backMs);
            const afterClockBack = await stores.transaction.consume(key);
            return {
                first: transactionOutcome(first),
                after_clock_back: transactionOutcome(afterClockBack),
            };
        }
        case "broker_ttl_boundary": {
            await seedBrokerRecord(stores, brokerRecord(key));
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            return { get: await brokerReadOutcome(stores, key) };
        }
        case "broker_expired_refuses_lock": {
            await seedBrokerRecord(stores, brokerRecord(key));
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            return {
                acquire_lock: await brokerLockOutcome(stores, key, "owner-ttl", 1),
            };
        }
        case "broker_expired_refuses_swap": {
            await seedBrokerRecord(stores, brokerRecord(key));
            // Capture the live handle first; once the clock passes the handle's TTL
            // it reads as absent, and the swap must be refused, not recreated.
            const record = (await stores.routeRefreshBroker.get(key)) ?? brokerRecord(key);
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            return { swap: await brokerSwapOutcome(stores, record, record.version) };
        }
        case "broker_expired_vs_unknown": {
            // An unknown key and an aged-out key report different outcomes at the
            // SPI, even though the client-facing body is the same.
            await seedBrokerRecord(stores, brokerRecord(key));
            clock.advance(numberParam(params, "advance_seconds", 0) * 1000);
            return {
                unknown: await brokerReadOutcome(stores, `${key}-unknown`),
                expired: await brokerReadOutcome(stores, key),
            };
        }
        case "list_family": {
            const family = brokerFamilyStore(stores);
            const familyHash = `${key}-family`;
            const otherHash = `${key}-other-family`;
            const familySize = numberParam(params, "family_size", 0);
            const otherSize = numberParam(params, "other_family_size", 0);
            await seedFamilyWithRoot(stores, familyHash, familySize, key, "member");
            await seedFamilyWithRoot(stores, otherHash, otherSize, key, "other");
            const records = await family.listFamily(familyHash);
            const otherRecords = await family.listFamily(otherHash);
            return {
                family_size: records.length,
                other_family_size: otherRecords.length,
            };
        }
        case "revoke_family": {
            const family = brokerFamilyStore(stores);
            const familyHash = `${key}-family`;
            const otherHash = `${key}-other-family`;
            const familySize = numberParam(params, "family_size", 0);
            const otherSize = numberParam(params, "other_family_size", 0);
            await seedFamilyWithRoot(stores, familyHash, familySize, key, "member");
            await seedFamilyWithRoot(stores, otherHash, otherSize, key, "other");
            const familyKeys = [];
            const otherKeys = [];
            for (let index = 0; index < familySize; index += 1) {
                familyKeys.push(index === 0 ? familyHash : `${key}-member-${index}`);
            }
            for (let index = 0; index < otherSize; index += 1) {
                otherKeys.push(index === 0 ? otherHash : `${key}-other-${index}`);
            }
            const revoked = await family.revokeFamily(familyHash);
            const familyStatuses = [];
            for (const handleHash of familyKeys) {
                try {
                    const record = await stores.routeRefreshBroker.get(handleHash);
                    familyStatuses.push(record?.status ?? "not_found");
                }
                catch (err) {
                    if (err instanceof BrokerRevokedError) {
                        familyStatuses.push("revoked");
                        continue;
                    }
                    throw err;
                }
            }
            const otherStatuses = [];
            for (const handleHash of otherKeys) {
                const record = await stores.routeRefreshBroker.get(handleHash);
                otherStatuses.push(record?.status ?? "not_found");
            }
            familyStatuses.sort();
            otherStatuses.sort();
            return {
                revoked_family_size: revoked.length,
                family_statuses: familyStatuses,
                other_statuses: otherStatuses,
            };
        }
        case "revoke_then_swap": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const revoked = await stores.routeRefreshBroker.revoke(key);
            return {
                revoke: "ok",
                swap: await brokerSwapOutcome(stores, revoked, revoked.version),
            };
        }
        case "acquire_lock_bumps_version": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const before = await stores.routeRefreshBroker.get(key);
            const version = before?.version ?? 0;
            await stores.routeRefreshBroker.acquireLock(key, "owner-bump", version);
            const after = await stores.routeRefreshBroker.get(key);
            return { version_delta: (after?.version ?? 0) - version };
        }
        case "acquire_lock_sets_refreshing": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const before = await stores.routeRefreshBroker.get(key);
            await stores.routeRefreshBroker.acquireLock(key, "owner-status", before?.version ?? 0);
            const record = await stores.routeRefreshBroker.get(key);
            return { status: record?.status ?? "not_found" };
        }
        case "revoke_bumps_version": {
            await seedBrokerRecord(stores, brokerRecord(key));
            const stored = await stores.routeRefreshBroker.get(key);
            const v0 = stored?.version ?? 0;
            await stores.routeRefreshBroker.revoke(key);
            const revoked = await stores.routeRefreshBroker.get(key);
            const v1 = revoked?.version ?? 0;
            await stores.routeRefreshBroker.revoke(key);
            const again = await stores.routeRefreshBroker.get(key);
            const v2 = again?.version ?? 0;
            return {
                revoke_version_delta: v1 - v0,
                revoke_again_version_delta: v2 - v1,
            };
        }
        default: {
            if (testCase.scenario.startsWith("family_")) {
                const { runFamilyConformanceCase } = await import("./family-conformance.js");
                return runFamilyConformanceCase(stores, testCase, clock);
            }
            throw new Error(`store conformance case ${testCase.id} has an unknown scenario ${testCase.scenario}`);
        }
    }
}
/** Places one broker handle through the store's own create path (the seeder). */
async function seedBrokerRecord(stores, record) {
    const seeder = stores.routeRefreshBroker;
    if (typeof seeder.put !== "function") {
        throw new Error("store conformance: route refresh broker store is not seedable (no put)");
    }
    await seeder.put(record);
}
/**
 * Reads one broker handle in the fixture's outcome vocabulary: `ok`, `expired`,
 * or `not_found`.
 */
async function brokerReadOutcome(stores, handleHash) {
    try {
        const record = await stores.routeRefreshBroker.get(handleHash);
        return record === null ? "not_found" : "ok";
    }
    catch (err) {
        if (err instanceof BrokerExpiredError)
            return "expired";
        if (err instanceof BrokerNotFoundError)
            return "not_found";
        throw err;
    }
}
/** The optional family capability a family row exercises. */
function brokerFamilyStore(stores) {
    const family = stores.routeRefreshBroker;
    if (typeof family.listFamily !== "function" ||
        typeof family.revokeFamily !== "function") {
        throw new Error("store conformance: route refresh broker store does not implement the family capability");
    }
    return family;
}
/**
 * Places one family member through the store's own create path. A family
 * member is a policy-era record: generation 1 with the family hash the row
 * supplied.
 */
async function seedBrokerFamilyRecord(stores, handleHash, familyHash) {
    await seedBrokerRecord(stores, brokerRecord(handleHash, {
        status: "active",
        chainGeneration: 2,
        familyHash,
    }));
}
/**
 * Creates a family root through the transactional capability and backfills the
 * remaining members through the store's create path, so the family rows start
 * from a lineage the new contract can rotate and revoke.
 */
async function seedFamilyWithRoot(stores, familyHash, size, key, prefix) {
    if (size <= 0)
        return;
    const family = stores.routeRefreshBroker;
    if (typeof family.createFamily !== "function") {
        throw new Error("store conformance: broker lacks the transactional family capability");
    }
    await family.createFamily(brokerRecord(familyHash, {
        status: "active",
        chainGeneration: 1,
        familyHash,
    }));
    for (let index = 1; index < size; index += 1) {
        await seedBrokerFamilyRecord(stores, `${key}-${prefix}-${index}`, familyHash);
    }
}
async function clientUpdateOutcome(stores, record, expectedVersion) {
    try {
        const updated = await stores.client.update(record, expectedVersion);
        return { outcome: "ok", version: updated.version };
    }
    catch (err) {
        if (err instanceof ClientVersionConflictError) {
            return { outcome: "version_conflict", version: 0 };
        }
        throw err;
    }
}
async function brokerLockOutcome(stores, handleHash, owner, expectedVersion) {
    try {
        await stores.routeRefreshBroker.acquireLock(handleHash, owner, expectedVersion);
        return "ok";
    }
    catch (err) {
        return brokerErrorOutcome(err);
    }
}
async function brokerSwapOutcome(stores, record, expectedVersion) {
    try {
        await stores.routeRefreshBroker.compareAndSwap(record, expectedVersion);
        return "ok";
    }
    catch (err) {
        return brokerErrorOutcome(err);
    }
}
async function revokeOutcome(stores, handleHash) {
    try {
        await stores.routeRefreshBroker.revoke(handleHash);
        return "ok";
    }
    catch (err) {
        return brokerErrorOutcome(err);
    }
}
function brokerErrorOutcome(err) {
    if (err instanceof BrokerLockedError)
        return "locked";
    if (err instanceof BrokerRevokedError)
        return "revoked";
    if (err instanceof BrokerVersionConflictError)
        return "version_conflict";
    if (err instanceof BrokerNotFoundError)
        return "not_found";
    if (err instanceof BrokerExpiredError)
        return "expired";
    throw err;
}
async function rateLimitOutcome(stores, key) {
    const result = await stores.rateLimit.checkAndIncrement(key);
    return result.allowed ? "allowed" : "limited";
}
function transactionOutcome(record) {
    if (!record)
        return "not_found";
    if (record.status === "expired")
        return "expired";
    return "ok";
}
function authorizationCodeOutcome(result) {
    if (!result)
        return "not_found";
    if (result.replayed)
        return "replayed";
    if (result.expired)
        return "expired";
    return "ok";
}
/** Counts outcomes, keyed by the `expect` shape so zero-count rows still compare. */
function tally(outcomes, expect) {
    const counts = {};
    for (const name of Object.keys(expect))
        counts[name] = 0;
    for (const outcome of outcomes) {
        counts[outcome] = (counts[outcome] ?? 0) + 1;
    }
    return counts;
}
function transactionRecord(key, expiresAt, version = 1) {
    return {
        stateHash: key,
        clientIdHash: `client-hash:${key}`,
        clientId: "conformance-client",
        redirectUri: "https://mcp.example.test/_oauth/mcp/callback",
        codeChallenge: "conformance-code-challenge",
        codeChallengeMethod: "S256",
        clientState: "conformance-client-state",
        encryptedUpstreamCodeVerifier: "encrypted-upstream-code-verifier",
        scopes: ["mcp:tools"],
        canonicalResource: "https://mcp.example.test/mcp",
        endpointKind: "mcp",
        clientNamespace: "conformance",
        partnerId: "",
        agentId: "",
        status: "pending",
        expiresAt,
        version,
    };
}
function authorizationCodeRecord(key, expiresAt, overrides = {}) {
    return {
        codeHash: key,
        clientIdHash: `client-hash:${key}`,
        clientId: "conformance-client",
        redirectUri: "https://mcp.example.test/_oauth/mcp/callback",
        codeChallenge: "conformance-code-challenge",
        codeChallengeMethod: "S256",
        scopes: ["mcp:tools"],
        canonicalResource: "https://mcp.example.test/mcp",
        endpointKind: "mcp",
        clientNamespace: "conformance",
        partnerId: "",
        agentId: "",
        routeRefreshHandleHash: `handle-hash:${key}`,
        encryptedRouteRefreshHandle: "encrypted-route-refresh-handle",
        encryptedTokenResponse: "encrypted-token-response",
        status: (overrides.status ?? "issued"),
        expiresAt,
        version: overrides.version ?? 1,
    };
}
function clientRecord(key, version = 1) {
    return {
        clientIdHash: key,
        clientId: "conformance-client",
        redirectUris: ["https://mcp.example.test/_oauth/mcp/callback"],
        tokenEndpointAuthMethod: "none",
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        boundRoute: "https://mcp.example.test/mcp",
        createdAt: new Date(0),
        version,
    };
}
function brokerRecord(key, overrides = {}) {
    return {
        handleHash: key,
        issuer: "https://auth.example.test",
        stage: "lab",
        canonicalResource: "https://mcp.example.test/mcp",
        clientNamespace: "conformance",
        endpointKind: "mcp",
        partnerId: "",
        agentId: "",
        clientIdHash: `client-hash:${key}`,
        subjectIdHash: `subject-hash:${key}`,
        scopes: ["mcp:tools"],
        scopeFingerprint: "conformance-scope-fingerprint",
        encryptedUpstreamRefreshToken: "encrypted-upstream-refresh-token",
        upstreamRefreshTokenHash: `refresh-token-hash:${key}`,
        upstreamClientId: "conformance-client",
        status: (overrides.status ?? "issued"),
        version: overrides.version ?? 1,
        ...(overrides.chainGeneration === undefined
            ? {}
            : { chainGeneration: overrides.chainGeneration }),
        ...(overrides.familyHash === undefined
            ? {}
            : { familyHash: overrides.familyHash }),
    };
}
function numberParam(params, name, fallback) {
    const value = params[name];
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
function addSeconds(at, seconds) {
    return new Date(at.valueOf() + seconds * 1000);
}
function expiryMs(value) {
    if (!(value instanceof Date))
        return null;
    const at = value.valueOf();
    return Number.isNaN(at) ? null : at;
}
function positiveSeconds(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value > 0
        ? value
        : fallback;
}
/**
 * The source a transaction is counted against. The front channel records the
 * client's hashed id; a store used directly may only carry the plain id, so the
 * hashed value is preferred when present.
 */
function transactionSource(record) {
    const hashed = (record.clientIdHash ?? "").trim();
    return hashed || (record.clientId ?? "").trim();
}
function positiveInteger(value, fallback) {
    return typeof value === "number" && Number.isInteger(value) && value > 0
        ? value
        : fallback;
}
function deepEqual(a, b) {
    if (a === b)
        return true;
    if (Array.isArray(a) && Array.isArray(b)) {
        return (a.length === b.length &&
            a.every((value, index) => deepEqual(value, b[index])));
    }
    if (isRecord(a) && isRecord(b)) {
        const keysA = Object.keys(a);
        const keysB = Object.keys(b);
        if (keysA.length !== keysB.length)
            return false;
        return keysA.every((name) => deepEqual(a[name], b[name]));
    }
    return false;
}
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
//# sourceMappingURL=store.js.map