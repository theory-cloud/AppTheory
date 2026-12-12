import { TheorydbClient } from "@theory-cloud/tabletheory-ts";
import { type Clock } from "../clock.js";
import { type AtomicRateLimiter, type Config, type LimitDecision, type RateLimiter, type RateLimitKey, type RateLimitStrategy, type UsageStats } from "./types.js";
/**
 * Reports whether `err` is a recognized storage availability failure.
 *
 * The classification is deliberately narrow: a credential error, a validation
 * error, a cancellation, a programming error and anything unclassified all
 * answer false. An unrecognized failure is a configuration signal, and admitting
 * on it turns a misconfiguration into an open door.
 */
export declare function isAvailabilityFailure(err: unknown): boolean;
export declare function defaultConfig(): Config;
export declare class DynamoRateLimiter implements AtomicRateLimiter, RateLimiter {
    private readonly _theorydb;
    private readonly _config;
    private readonly _strategy;
    private _clock;
    constructor(options?: {
        theorydb?: TheorydbClient;
        config?: Partial<Config>;
        strategy?: RateLimitStrategy;
        clock?: Clock;
    });
    setClock(clock: Clock | null | undefined): void;
    checkLimit(key: RateLimitKey): Promise<LimitDecision>;
    recordRequest(key: RateLimitKey): Promise<void>;
    getUsage(key: RateLimitKey): Promise<UsageStats>;
    checkAndIncrement(key: RateLimitKey): Promise<LimitDecision>;
    private _checkAndIncrementSingleWindow;
    private _handleSingleWindowConditionFailed;
    private _createSingleWindowEntry;
    private _checkAndIncrementMultiWindow;
    private _handleMultiWindowIncrementError;
}
//# sourceMappingURL=limiter.d.ts.map