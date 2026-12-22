const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const {
  CLOUDWATCH_LOGS_SUBSCRIPTION_MISSING_HELPER,
  buildCloudWatchLogsSubscriptionExpectations,
  compareCloudWatchLogsSubscriptionDecodedRecord,
  makeCloudWatchLogsSubscriptionKinesisHandler,
  runAllFixtures,
} = require("./run.cjs");

async function importDist(relPath) {
  const abs = path.join(process.cwd(), "ts", "dist", relPath);
  return import(pathToFileURL(abs).href);
}

function conditionalCheckFailed(message = "conditional check failed") {
  const err = new Error(message);
  err.name = "ErrConditionFailed";
  err.code = "ErrConditionFailed";
  return err;
}

function itemNotFound(message = "item not found") {
  const err = new Error(message);
  err.name = "ErrItemNotFound";
  err.code = "ErrItemNotFound";
  return err;
}

function normalizeKeyParts(obj) {
  const hasPK = obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, "PK");
  const hasSK = obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, "SK");
  const hasPk = obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, "pk");
  const hasSk = obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, "sk");

  const pk = String((obj && (obj.PK ?? obj.pk)) ?? "");
  const sk = String((obj && (obj.SK ?? obj.sk)) ?? "");

  return {
    pk,
    sk,
    pkAttr: hasPK ? "PK" : hasPk ? "pk" : "PK",
    skAttr: hasSK ? "SK" : hasSk ? "sk" : "SK",
  };
}

function cloneJson(value) {
  return value ? JSON.parse(JSON.stringify(value)) : value;
}

class FakeUpdateBuilder {
  constructor(items, key) {
    this._items = items;
    this._key = normalizeKeyParts(key);
    this._adds = new Map();
    this._sets = new Map();
    this._setIfMissing = new Map();
    this._removes = new Set();
    this._andConditions = [];
    this._orConditions = [];
  }

  add(field, value) {
    this._adds.set(String(field), Number(value) || 0);
    return this;
  }

  set(field, value) {
    this._sets.set(String(field), value);
    return this;
  }

  setIfNotExists(field, _value, defaultValue) {
    this._setIfMissing.set(String(field), defaultValue);
    return this;
  }

  increment(field) {
    return this.add(field, 1);
  }

  remove(field) {
    this._removes.add(String(field));
    return this;
  }

  condition(field, operator, value) {
    const f = String(field);
    const op = String(operator);
    this._andConditions.push((item) => checkCondition(item, f, op, value));
    return this;
  }

  conditionExists(field) {
    return this.condition(field, "attribute_exists");
  }

  conditionNotExists(field) {
    const f = String(field);
    this._orConditions.push((item) => !(f in item));
    return this;
  }

  orCondition(field, operator, value) {
    const f = String(field);
    const op = String(operator);
    this._orConditions.push((item) => checkCondition(item, f, op, value));
    return this;
  }

  conditionVersion(currentVersion) {
    return this.condition("version", "=", Number(currentVersion));
  }

  returnValues(_opt) {
    return this;
  }

  async execute() {
    return this._apply();
  }

  _apply() {
    const pk = String(this._key.pk ?? "");
    const sk = String(this._key.sk ?? "");
    const keyId = `${pk}||${sk}`;
    const existing = this._items.get(keyId);
    const item = existing ? cloneJson(existing) : {};

    const andOk = this._andConditions.every((fn) => fn(item));
    const orOk = this._orConditions.length === 0 ? true : this._orConditions.some((fn) => fn(item));
    if (!andOk || !orOk) {
      throw conditionalCheckFailed();
    }

    if (pk) item[this._key.pkAttr] = pk;
    if (sk) item[this._key.skAttr] = sk;

    for (const [field, inc] of this._adds.entries()) {
      const current = Number(item[field] ?? 0);
      item[field] = (Number.isFinite(current) ? current : 0) + inc;
    }
    for (const [field, value] of this._sets.entries()) {
      item[field] = value;
    }
    for (const [field, value] of this._setIfMissing.entries()) {
      if (!(field in item)) item[field] = value;
    }

    for (const field of this._removes.values()) {
      // eslint-disable-next-line unicorn/no-delete
      delete item[field];
    }

    this._items.set(keyId, item);
    return cloneJson(item);
  }
}

function checkCondition(item, field, operator, value) {
  const f = String(field);
  const op = String(operator);

  if (op === "attribute_exists") {
    return f in item;
  }
  if (op === "attribute_not_exists") {
    return !(f in item);
  }
  if (!(f in item)) return false;

  if (op === "=") {
    const leftNum = Number(item[f]);
    const rightNum = Number(value);
    if (Number.isFinite(leftNum) && Number.isFinite(rightNum)) return leftNum === rightNum;
    return String(item[f]) === String(value);
  }

  const left = Number(item[f]);
  const right = Number(value);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  if (op === "<") return left < right;
  if (op === ">") return left > right;
  return false;
}

class FakeTheorydb {
  constructor() {
    this.items = new Map();
    this.failTransact = null;
    this.batchGetError = null;
    this.unprocessedKeys = [];
  }

  _key(pk, sk) {
    return `${pk}||${sk}`;
  }

  register() {
    return this;
  }

  async batchGet(_modelName, keys, _opts) {
    if (this.batchGetError) {
      throw this.batchGetError;
    }
    const out = [];
    for (const key of keys ?? []) {
      const { pk, sk } = normalizeKeyParts(key);
      const item = this.items.get(this._key(pk, sk));
      if (item) out.push(cloneJson(item));
    }
    return { items: out, unprocessedKeys: Array.isArray(this.unprocessedKeys) ? this.unprocessedKeys.slice() : [] };
  }

  async create(_modelName, item, opts) {
    const { pk, sk } = normalizeKeyParts(item);
    const k = this._key(pk, sk);
    if (opts?.ifNotExists && this.items.has(k)) {
      throw conditionalCheckFailed();
    }
    this.items.set(k, cloneJson(item));
  }

  async get(_modelName, key) {
    const { pk, sk } = normalizeKeyParts(key);
    const item = this.items.get(this._key(pk, sk));
    if (!item) {
      throw itemNotFound();
    }
    return cloneJson(item);
  }

  async delete(_modelName, key) {
    const { pk, sk } = normalizeKeyParts(key);
    this.items.delete(this._key(pk, sk));
  }

  updateBuilder(_modelName, key) {
    return new FakeUpdateBuilder(this.items, key);
  }

  async transactWrite(actions) {
    if (this.failTransact) {
      throw this.failTransact;
    }
    const staged = new Map();
    const transactionTargets = new Set();
    for (const [k, v] of this.items.entries()) staged.set(k, cloneJson(v));

    for (const action of actions ?? []) {
      if (!action || typeof action !== "object") continue;
      if (action.kind === "update") {
        const { pk, sk } = normalizeKeyParts(action.key);
        const transactionTarget = this._key(pk, sk);
        if (transactionTargets.has(transactionTarget)) {
          throw new Error(`duplicate transaction target: ${transactionTarget}`);
        }
        transactionTargets.add(transactionTarget);

        const builder = new FakeUpdateBuilder(staged, action.key);
        if (typeof action.updateFn === "function") {
          // eslint-disable-next-line no-await-in-loop
          await action.updateFn(builder);
        }
        builder._apply();
      }
    }

    this.items = staged;
  }
}

test("contract fixtures (ts runtime)", { timeout: 60_000 }, async () => {
  const { fixtures, failures } = await runAllFixtures({ fixturesRoot: "contract-tests/fixtures" });
  const ids = failures.map((f) => f.fixture.id).sort();
  assert.equal(
    failures.length,
    0,
    `expected 0 failing fixtures, got ${failures.length}/${fixtures.length}: ${ids.join(", ")}`,
  );
});

test("cloudwatch logs subscription expectations enforce fixture hygiene", () => {
  const fixture = cloudWatchLogsSubscriptionFixtureForTest();
  const expectations = buildCloudWatchLogsSubscriptionExpectations(fixture);
  assert.equal(expectations.size, 2);
  assert.ok(expectations.has("r1"));
  assert.ok(expectations.has("r2"));

  const missing = cloudWatchLogsSubscriptionFixtureForTest();
  missing.expect.cloudwatch_logs_subscription.records = missing.expect.cloudwatch_logs_subscription.records.slice(0, 1);
  assert.throws(
    () => buildCloudWatchLogsSubscriptionExpectations(missing),
    /missing cloudwatch logs subscription expectation/,
  );

  const extra = cloudWatchLogsSubscriptionFixtureForTest();
  extra.expect.cloudwatch_logs_subscription.records.push({ record_id: "unexpected", decode_error: true });
  assert.throws(
    () => buildCloudWatchLogsSubscriptionExpectations(extra),
    /extra cloudwatch logs subscription expectation/,
  );

  const duplicate = cloudWatchLogsSubscriptionFixtureForTest();
  duplicate.expect.cloudwatch_logs_subscription.records.push(
    duplicate.expect.cloudwatch_logs_subscription.records[0],
  );
  assert.throws(
    () => buildCloudWatchLogsSubscriptionExpectations(duplicate),
    /duplicate cloudwatch logs subscription expectation/,
  );

  const malformedNotMarked = cloudWatchLogsSubscriptionFixtureForTest();
  malformedNotMarked.expect.cloudwatch_logs_subscription.records[1] = { record_id: "r2" };
  assert.throws(
    () => buildCloudWatchLogsSubscriptionExpectations(malformedNotMarked),
    /malformed records must set decode_error=true/,
  );

  const decodeErrorWithFields = cloudWatchLogsSubscriptionFixtureForTest();
  decodeErrorWithFields.expect.cloudwatch_logs_subscription.records[1] = {
    record_id: "r2",
    decode_error: true,
    message_type: "DATA_MESSAGE",
  };
  assert.throws(
    () => buildCloudWatchLogsSubscriptionExpectations(decodeErrorWithFields),
    /decode_error=true and decoded fields/,
  );
});

test("cloudwatch logs subscription handler compares decoder results", async () => {
  const fixture = cloudWatchLogsSubscriptionFixtureForTest();
  const validExpected = fixture.expect.cloudwatch_logs_subscription.records[0];
  const handler = makeCloudWatchLogsSubscriptionKinesisHandler(fixture, async (record) => {
    if (record.eventID === "r2") {
      throw new Error("decode failed");
    }
    return validExpected;
  });

  await handler({}, { eventID: "r1" });
  await assert.rejects(() => handler({}, { eventID: "r2" }), /decode failed/);

  const mismatched = makeCloudWatchLogsSubscriptionKinesisHandler(fixture, async () => ({
    ...validExpected,
    message_type: "CONTROL_MESSAGE",
  }));
  await assert.rejects(() => mismatched({}, { eventID: "r1" }), /message_type mismatch/);

  const unsafe = compareCloudWatchLogsSubscriptionDecodedRecord(validExpected, {
    ...validExpected,
    safe_summary: { ...validExpected.safe_summary, safe_log: "contract log line alpha" },
  });
  assert.equal(unsafe.ok, false);
  assert.match(unsafe.reason, /safe_summary mismatch/);

  const missingHelper = makeCloudWatchLogsSubscriptionKinesisHandler(fixture);
  await assert.rejects(
    () => missingHelper({}, { eventID: "r1" }),
    new RegExp(CLOUDWATCH_LOGS_SUBSCRIPTION_MISSING_HELPER),
  );
});

function cloudWatchLogsSubscriptionFixtureForTest() {
  return {
    setup: {
      kinesis: [{ stream: "stream", handler: "kinesis_require_cloudwatch_logs_subscription" }],
    },
    input: {
      aws_event: {
        source: "kinesis",
        event: { Records: [{ eventID: "r1" }, { eventID: "r2" }] },
      },
    },
    expect: {
      cloudwatch_logs_subscription: {
        records: [
          {
            record_id: "r1",
            message_type: "DATA_MESSAGE",
            owner: "111122223333",
            log_group: "/aws/lambda/example",
            log_stream: "2026/05/26/[$LATEST]example",
            subscription_filters: ["filter"],
            log_events: [
              { id: "event-1", timestamp: 1779806400000, message: "contract log line alpha" },
            ],
            safe_summary: {
              record_id: "r1",
              message_type: "DATA_MESSAGE",
              owner: "111122223333",
              log_group: "/aws/lambda/example",
              log_stream: "2026/05/26/[$LATEST]example",
              subscription_filter_count: 1,
              log_event_count: 1,
              safe_log: "record_id=r1 owner=111122223333 log_events=1 subscription_filters=1",
            },
            forbidden_safe_log_substrings: ["contract log line alpha"],
          },
          { record_id: "r2", decode_error: true },
        ],
      },
    },
  };
}

test("routing: handleStrict rejects invalid patterns", async () => {
  const { createApp } = await importDist("index.js");

  const app = createApp();
  assert.throws(
    () => app.handleStrict("GET", "/{proxy+}/x", () => ({ status: 200, headers: {}, cookies: [], body: "", isBase64: false })),
    /invalid route pattern/i,
  );
});

test("limited: checkAndIncrement creates and then denies", async () => {
  const { DynamoRateLimiter, FixedWindowStrategy } = await importDist("index.js");

  const theorydb = new FakeTheorydb();
  // Avoid hour boundary where window starts can collide (minute/hour share the same window start).
  const clock = { now: () => new Date("2026-01-01T00:01:30.000Z") };
  const limiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: { failOpen: false },
    strategy: new FixedWindowStrategy(60_000, 2),
  });

  const key = { identifier: "i1", resource: "/r", operation: "GET" };
  const d1 = await limiter.checkAndIncrement(key);
  assert.equal(d1.allowed, true);
  assert.equal(d1.currentCount, 1);

  const d2 = await limiter.checkAndIncrement(key);
  assert.equal(d2.allowed, true);
  assert.equal(d2.currentCount, 2);

  const d3 = await limiter.checkAndIncrement(key);
  assert.equal(d3.allowed, false);
  assert.equal(d3.currentCount, 2);
  assert.ok((d3.retryAfterMs ?? 0) >= 0);
});

test("limited: recordRequest uses updateBuilder and checkLimit denies at limit", async () => {
  const { DynamoRateLimiter, FixedWindowStrategy } = await importDist("index.js");

  const theorydb = new FakeTheorydb();
  const clock = { now: () => new Date("2026-01-01T00:00:30.000Z") };
  const limiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: { failOpen: false },
    strategy: new FixedWindowStrategy(60_000, 2),
  });

  const key = { identifier: "i1", resource: "/r", operation: "GET" };
  await limiter.recordRequest(key);
  await limiter.recordRequest(key);

  const decision = await limiter.checkLimit(key);
  assert.equal(decision.allowed, false);
  assert.equal(decision.currentCount, 2);
});

test("limited: multiwindow transact increments and denies on window breach", async () => {
  const { DynamoRateLimiter, MultiWindowStrategy } = await importDist("index.js");

  const theorydb = new FakeTheorydb();
  const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
  const strategy = new MultiWindowStrategy([
    { durationMs: 60_000, maxRequests: 2 },
    { durationMs: 3_600_000, maxRequests: 10 },
  ]);

  const limiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: { failOpen: false },
    strategy,
  });

  const key = { identifier: "i1", resource: "/r", operation: "GET" };
  await limiter.checkAndIncrement(key);
  assert.equal(theorydb.items.size, 2);
  const persistedKeys = [...theorydb.items.keys()].sort();
  assert.notEqual(persistedKeys[0], persistedKeys[1]);
  assert.ok(persistedKeys.some((k) => k.includes("60000ms")));
  assert.ok(persistedKeys.some((k) => k.includes("3600000ms")));

  await limiter.checkAndIncrement(key);
  const d3 = await limiter.checkAndIncrement(key);
  assert.equal(d3.allowed, false);
  assert.equal(d3.limit, 2);
});

test("limited: error helpers preserve type and cause", async () => {
  const { RateLimiterError, newError, wrapError } = await importDist("index.js");

  const e1 = newError("invalid_input", "bad key");
  assert.ok(e1 instanceof RateLimiterError);
  assert.equal(e1.name, "RateLimiterError");
  assert.equal(e1.type, "invalid_input");
  assert.equal(e1.message, "bad key");
  assert.equal(e1.cause, null);

  const cause = new Error("boom");
  const e2 = wrapError(cause, "internal_error", "wrapped");
  assert.ok(e2 instanceof RateLimiterError);
  assert.equal(e2.type, "internal_error");
  assert.equal(e2.message, "wrapped");
  assert.equal(e2.cause, cause);
});

test("limited: getUsage applies identifier overrides", async () => {
  const { DynamoRateLimiter, FixedWindowStrategy } = await importDist("index.js");

  const theorydb = new FakeTheorydb();
  const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
  const limiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: {
      failOpen: false,
      identifierLimits: { i1: { requestsPerMinute: 5, requestsPerHour: 6 } },
    },
    strategy: new FixedWindowStrategy(60_000, 1),
  });

  const key = { identifier: "i1", resource: "/r", operation: "GET" };
  const usage = await limiter.getUsage(key);
  assert.equal(usage.currentMinute.limit, 5);
  assert.equal(usage.currentHour.limit, 6);
});

test("limited: models resolve table name and window helpers", async (t) => {
  const {
    formatRfc3339Nano,
    getFixedWindow,
    getMinuteWindow,
    rateLimitTableName,
    setKeys,
    unixSeconds,
  } = await importDist("index.js");

  const prev = {
    APPTHEORY_RATE_LIMIT_TABLE_NAME: process.env.APPTHEORY_RATE_LIMIT_TABLE_NAME,
    RATE_LIMIT_TABLE_NAME: process.env.RATE_LIMIT_TABLE_NAME,
    RATE_LIMIT_TABLE: process.env.RATE_LIMIT_TABLE,
    LIMITED_TABLE_NAME: process.env.LIMITED_TABLE_NAME,
  };
  t.after(() => {
    process.env.APPTHEORY_RATE_LIMIT_TABLE_NAME = prev.APPTHEORY_RATE_LIMIT_TABLE_NAME;
    process.env.RATE_LIMIT_TABLE_NAME = prev.RATE_LIMIT_TABLE_NAME;
    process.env.RATE_LIMIT_TABLE = prev.RATE_LIMIT_TABLE;
    process.env.LIMITED_TABLE_NAME = prev.LIMITED_TABLE_NAME;
  });

  process.env.APPTHEORY_RATE_LIMIT_TABLE_NAME = "  apptheory-rate-limits ";
  process.env.RATE_LIMIT_TABLE_NAME = "rate-limits-2";
  process.env.RATE_LIMIT_TABLE = "rate-limits-3";
  process.env.LIMITED_TABLE_NAME = "rate-limits-4";
  assert.equal(rateLimitTableName(), "apptheory-rate-limits");

  process.env.APPTHEORY_RATE_LIMIT_TABLE_NAME = "";
  assert.equal(rateLimitTableName(), "rate-limits-2");

  process.env.RATE_LIMIT_TABLE_NAME = "";
  assert.equal(rateLimitTableName(), "rate-limits-3");

  process.env.RATE_LIMIT_TABLE = "";
  assert.equal(rateLimitTableName(), "rate-limits-4");

  process.env.LIMITED_TABLE_NAME = "";
  assert.equal(rateLimitTableName(), "rate-limits");

  const now = new Date("2026-01-01T00:00:00.123Z");
  assert.equal(formatRfc3339Nano(now), "2026-01-01T00:00:00.123000000Z");

  const fixed = getFixedWindow(new Date("2026-01-01T00:00:01.234Z"), 1000);
  assert.equal(fixed.windowType, "CUSTOM_1000ms");
  assert.equal(unixSeconds(fixed.start), Math.floor(fixed.start.valueOf() / 1000));

  const bad = getFixedWindow(now, 0);
  assert.equal(bad.windowType, "CUSTOM_0ms");
  assert.equal(bad.start.valueOf(), now.valueOf());
  assert.equal(bad.end.valueOf(), now.valueOf());

  const minute = getMinuteWindow(new Date("2026-01-01T00:00:59.999Z"));
  assert.equal(minute.start.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(minute.end.toISOString(), "2026-01-01T00:01:00.000Z");

  const entry = {
    Identifier: "i1",
    WindowStart: 123,
    Resource: "/r",
    Operation: "GET",
  };
  setKeys(entry);
  assert.equal(entry.PK, "i1#123");
  assert.equal(entry.SK, "/r#GET");
});

test("limited: strategies calculate windows and enforce limits", async () => {
  const { FixedWindowStrategy, MultiWindowStrategy, SlidingWindowStrategy } =
    await importDist("index.js");

  const key = { identifier: "i1", resource: "/r", operation: "GET" };

  const fixed = new FixedWindowStrategy(60_000, 3);
  fixed.setIdentifierLimit("i1", 2);
  assert.equal(fixed.getLimit(key), 2);
  assert.equal(fixed.calculateWindows(new Date("2026-01-01T00:00:01.000Z")).length, 1);
  assert.equal(fixed.shouldAllow({ a: 1 }, 2), true);
  assert.equal(fixed.shouldAllow({ a: 2 }, 2), false);

  const sliding = new SlidingWindowStrategy(120_000, 5, 60_000);
  sliding.setResourceLimit("/r", 4);
  assert.equal(sliding.getLimit(key), 4);
  assert.ok(sliding.calculateWindows(new Date("2026-01-01T00:01:30.000Z")).length >= 1);

  const multi = new MultiWindowStrategy([
    { durationMs: 60_000, maxRequests: 2 },
    { durationMs: 3_600_000, maxRequests: 10 },
  ]);
  assert.equal(multi.getLimit(key), 2);
  const windows = multi.calculateWindows(new Date("2026-01-01T00:00:30.000Z"));
  assert.equal(windows.length, 2);
  assert.equal(
    multi.shouldAllow(
      {
        [`${windows[0].key}`]: 2,
        [`${windows[1].key}`]: 0,
      },
      0,
    ),
    false,
  );
});

test("limited: checkLimit denies with retryAfter and getUsage reads counts", async () => {
  const { DynamoRateLimiter, FixedWindowStrategy } = await importDist("index.js");

  const theorydb = new FakeTheorydb();
  const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
  const limiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: { failOpen: false },
    strategy: new FixedWindowStrategy(60_000, 2),
  });

  const key = { identifier: "i1", resource: "/r", operation: "GET" };
  await limiter.checkAndIncrement(key);
  await limiter.checkAndIncrement(key);

  const decision = await limiter.checkLimit(key);
  assert.equal(decision.allowed, false);
  assert.equal(decision.currentCount, 2);
  assert.equal(decision.limit, 2);
  assert.ok((decision.retryAfterMs ?? 0) >= 0);

  const usage = await limiter.getUsage(key);
  assert.equal(usage.identifier, "i1");
  assert.equal(usage.resource, "/r");
  assert.equal(usage.currentMinute.count, 2);
  assert.equal(usage.currentHour.count, 2);
});

test("limited: getUsage wraps unprocessedKeys as internal_error", async () => {
  const { DynamoRateLimiter, FixedWindowStrategy, RateLimiterError } = await importDist("index.js");

  const theorydb = new FakeTheorydb();
  theorydb.unprocessedKeys = [{ PK: "x", SK: "y" }];
  const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
  const limiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: { failOpen: false },
    strategy: new FixedWindowStrategy(60_000, 2),
  });

  const key = { identifier: "i1", resource: "/r", operation: "GET" };
  await assert.rejects(
    () => limiter.getUsage(key),
    (err) => err instanceof RateLimiterError && /failed to get minute usage/i.test(err.message),
  );
});

test("limited: multiwindow fails closed on an unrecognized transact error", async () => {
  // Row 59: failOpen admits one recognised TableTheory throttling failure and
  // nothing else. A generic storage error is not evidence that the store is
  // merely busy, so it refuses the request even with failOpen set — the
  // limiter's refusal is the safe answer, and a caller that wants the old
  // behaviour is asking for an admission it cannot justify.
  const { DynamoRateLimiter, MultiWindowStrategy } = await importDist("index.js");

  const clock = { now: () => new Date("2026-01-01T00:01:30.000Z") };
  const theorydb = new FakeTheorydb();
  theorydb.failTransact = new Error("boom");

  const limiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: { failOpen: true },
    strategy: new MultiWindowStrategy([
      { durationMs: 60_000, maxRequests: 2 },
      { durationMs: 3_600_000, maxRequests: 10 },
    ]),
  });

  const key = { identifier: "i1", resource: "/r", operation: "GET" };
  await assert.rejects(
    () => limiter.checkAndIncrement(key),
    (err) => err && err.name === "RateLimiterError",
    "an unrecognized storage failure must refuse the request rather than admit it",
  );
});

test("clock: ManualClock can set and advance", async () => {
  const { ManualClock } = await importDist("clock.js");

  const start = new Date("2026-01-01T00:00:00.000Z");
  const clock = new ManualClock(start);
  assert.equal(clock.now().toISOString(), start.toISOString());

  clock.advance(250);
  assert.equal(clock.now().toISOString(), new Date(start.valueOf() + 250).toISOString());

  const next = new Date("2026-01-01T00:00:10.000Z");
  clock.set(next);
  assert.equal(clock.now().toISOString(), next.toISOString());
});

test("sanitization: sanitizeLogString strips newlines", async () => {
  const { sanitizeLogString } = await importDist("sanitization.js");
  assert.equal(sanitizeLogString("a\nb\r\nc"), "abc");
});

test("sanitization: sanitizeFieldValue masks sensitive fields", async () => {
  const { sanitizeFieldValue } = await importDist("sanitization.js");

  assert.equal(sanitizeFieldValue("authorization", "Bearer secret"), "[REDACTED]");
  assert.equal(sanitizeFieldValue("client_secret", "x"), "[REDACTED]");
  assert.equal(sanitizeFieldValue("card_number", "4242 4242 4242 4242"), "424242******4242");
  assert.equal(sanitizeFieldValue("pan_value", "4242 4242 4242 4242"), "424242******4242");
  assert.equal(sanitizeFieldValue("pan", "4242 4242 4242 4242"), "424242******4242");
  assert.equal(
    sanitizeFieldValue("primary_account_number", "4242 4242 4242 4242"),
    "424242******4242",
  );

  const nested = sanitizeFieldValue("root", {
    password: "p\nw",
    ok: "a\r\nb",
    list: [{ api_key: "x" }, "fine"],
  });
  assert.deepEqual(nested, {
    password: "[REDACTED]",
    ok: "ab",
    list: [{ api_key: "[REDACTED]" }, "fine"],
  });
});

test("sanitization: sanitizeFieldValue context-aware accountNumber masking", async () => {
  const { sanitizeFieldValue } = await importDist("sanitization.js");

  const cardCtx = sanitizeFieldValue("root", {
    cardWithPanDetails: { accountNumber: "4111111111111111" },
  });
  assert.equal(cardCtx.cardWithPanDetails.accountNumber, "411111******1111");

  const bankCtx = sanitizeFieldValue("root", {
    achDetails: { accountNumber: "123456789" },
  });
  assert.equal(bankCtx.achDetails.accountNumber, "*****6789");

  const snakeCase = sanitizeFieldValue("root", {
    cardWithPanDetails: { account_number: "4111111111111111" },
  });
  assert.equal(snakeCase.cardWithPanDetails.account_number, "************1111");
});

test("sanitization: sanitizeFieldValue does not substring-redact business fields", async () => {
  const { sanitizeFieldValue } = await importDist("sanitization.js");

  assert.equal(sanitizeFieldValue("authorization_id", "auth_123"), "[REDACTED]");
  assert.equal(sanitizeFieldValue("authorizationId", "auth_123"), "[REDACTED]");
  assert.equal(sanitizeFieldValue("authorizationCode", "ok_1"), "ok_1");
  assert.equal(sanitizeFieldValue("tokenization_method", "apple_pay"), "apple_pay");

  assert.equal(sanitizeFieldValue("mid", "mid_1"), "mid_1");
  assert.equal(sanitizeFieldValue("acceptorId", "acceptor_1"), "acceptor_1");
  assert.equal(sanitizeFieldValue("tid", "tid_1"), "tid_1");
});

test("sanitization: Tesouro GraphQL fixture", async () => {
  const { sanitizeFieldValue } = await importDist("sanitization.js");

  const out = sanitizeFieldValue("root", {
    data: {
      transaction: {
        authorizationId: "auth_123",
        authorizationCode: "ok_1",
        tokenization_method: "apple_pay",
        accessToken: "secret",
        mid: "mid_1",
        cardWithPanDetails: { accountNumber: "4111111111111111", cvv: "123" },
        achDetails: { accountNumber: "123456789" },
      },
    },
  });

  const tx = out.data.transaction;
  assert.equal(tx.authorizationId, "[REDACTED]");
  assert.equal(tx.authorizationCode, "ok_1");
  assert.equal(tx.tokenization_method, "apple_pay");
  assert.equal(tx.accessToken, "[REDACTED]");
  assert.equal(tx.mid, "mid_1");
  assert.equal(tx.cardWithPanDetails.accountNumber, "411111******1111");
  assert.equal(tx.cardWithPanDetails.cvv, "[REDACTED]");
  assert.equal(tx.achDetails.accountNumber, "*****6789");
});

test("sanitization: sanitizeJSON sanitizes nested body JSON strings", async () => {
  const { sanitizeJSON } = await importDist("sanitization.js");

  assert.equal(sanitizeJSON(""), "(empty)");
  assert.match(sanitizeJSON("{"), /^\(malformed JSON: /);

  const out = sanitizeJSON(
    JSON.stringify({
      authorization: "Bearer secret",
      body: JSON.stringify({ card_number: "4242 4242 4242 4242" }),
    }),
  );
  assert.match(out, /"authorization": "\[REDACTED\]"/);
  assert.match(out, /424242\*{6}4242/);
});

test("sanitization: sanitizeXML applies payment patterns", async () => {
  const { sanitizeXML, paymentXMLPatterns } = await importDist("sanitization.js");

  const xml = "<CardNum>4242424242424242</CardNum><CVV>123</CVV><TransArmorToken>abcd1234</TransArmorToken>";
  const out = sanitizeXML(xml, paymentXMLPatterns);
  assert.equal(
    out,
    "<CardNum>424242******4242</CardNum><CVV>[REDACTED]</CVV><TransArmorToken>****1234</TransArmorToken>",
  );
});

test("sanitization: sanitizeXML Rapid Connect fixture", async () => {
  const { sanitizeXML, rapidConnectXMLPatterns } = await importDist("sanitization.js");

  const xml = "<AcctNum>4111111111111111</AcctNum><CVV2>123</CVV2><TransArmorToken>abcd1234</TransArmorToken>";
  const out = sanitizeXML(xml, rapidConnectXMLPatterns);
  assert.equal(
    out,
    "<AcctNum>411111******1111</AcctNum><CVV2>[REDACTED]</CVV2><TransArmorToken>****1234</TransArmorToken>",
  );
});

test("aws lambda streaming: CapturedHttpResponseStream captures init/write/end", async () => {
  const { CapturedHttpResponseStream } = await importDist("internal/aws-lambda-streaming.js");
  const { Buffer } = require("node:buffer");

  const s = new CapturedHttpResponseStream();
  s.init({ statusCode: 201, headers: { "x-test": "ok" }, cookies: ["a=b"] });
  s.write(Buffer.from("hi"));
  s.end(Buffer.from("!"));

  assert.equal(s.statusCode, 201);
  assert.deepEqual(s.headers, { "x-test": "ok" });
  assert.deepEqual(s.cookies, ["a=b"]);
  assert.equal(Buffer.concat(s.chunks).toString("utf8"), "hi!");
  assert.equal(s.ended, true);
});

test("aws lambda streaming: serveLambdaFunctionURLStreaming streams prefix + iterator chunks and returns stream error code", async (t) => {
  const { serveLambdaFunctionURLStreaming, CapturedHttpResponseStream } = await importDist(
    "internal/aws-lambda-streaming.js",
  );
  const { AppError } = await importDist("errors.js");
  const { Buffer } = require("node:buffer");

  const prevAws = globalThis.awslambda;
  t.after(() => {
    globalThis.awslambda = prevAws;
  });

  let sawMeta = null;
  globalThis.awslambda = {
    HttpResponseStream: {
      from: (responseStream, meta) => {
        sawMeta = meta;
        return responseStream;
      },
    },
  };

  const app = {
    async serve() {
      async function* stream() {
        yield Buffer.from("a");
        throw new AppError("app.stream", "boom");
      }
      return {
        status: 200,
        headers: { "x-request-id": ["req_1"] },
        cookies: [],
        body: Buffer.from("p"),
        bodyStream: stream(),
        isBase64: false,
      };
    },
  };

  const event = {
    version: "2.0",
    rawPath: "/",
    requestContext: { http: { method: "GET", path: "/" } },
  };

  const stream = new CapturedHttpResponseStream();
  const code = await serveLambdaFunctionURLStreaming(app, event, stream);

  assert.equal(code, "app.stream");
  assert.equal(sawMeta.statusCode, 200);
  assert.equal(Buffer.concat(stream.chunks).toString("utf8"), "pa");
});

test("websocket management: Fake client records calls and errors", async () => {
  const { FakeWebSocketManagementClient } = await importDist("websocket-management.js");
  const { Buffer } = require("node:buffer");

  const ws = new FakeWebSocketManagementClient({ endpoint: "https://example.com/dev" });

  await ws.postToConnection("c1", Buffer.from("hi"));
  ws.connections.set("c1", { ok: true });
  assert.deepEqual(await ws.getConnection("c1"), { ok: true });
  await ws.deleteConnection("c1");

  await assert.rejects(() => ws.postToConnection("", Buffer.from("x")), /connection id is empty/);
  await assert.rejects(() => ws.getConnection("missing"), /connection not found/);

  assert.equal(ws.calls.length, 4);
  assert.equal(ws.calls[0].op, "post_to_connection");
  assert.equal(ws.calls[1].op, "get_connection");
  assert.equal(ws.calls[2].op, "delete_connection");
  assert.equal(ws.calls[3].op, "get_connection");
});

test("websocket management: WebSocketManagementClient delegates to AWS SDK client and wraps errors", async () => {
  const { WebSocketManagementClient } = await importDist("websocket-management.js");

  const calls = [];
  const client = {
    send: async (command) => {
      const name = String(command?.constructor?.name ?? "");
      const input = command?.input ?? {};
      calls.push({ name, input });

      const id = String(input.ConnectionId ?? "");
      if (id === "bad") {
        const err = new Error("nope");
        err.$metadata = { httpStatusCode: 500 };
        throw err;
      }

      if (name === "GetConnectionCommand") {
        return { $metadata: { httpStatusCode: 200 }, ok: true };
      }
      return { $metadata: { httpStatusCode: 200 } };
    },
  };

  const c = new WebSocketManagementClient({
    endpoint: "wss://abc.execute-api.us-west-2.amazonaws.com/dev",
    client,
  });
  assert.equal(c.region, "us-west-2");
  assert.equal(c.endpoint, "https://abc.execute-api.us-west-2.amazonaws.com/dev");

  await c.postToConnection("good", new Uint8Array([1, 2, 3]));
  assert.deepEqual(await c.getConnection("good"), { ok: true });
  await c.deleteConnection("good");

  await assert.rejects(() => c.postToConnection("bad", new Uint8Array([0])), /post_to_connection failed/);
  assert.ok(calls.length >= 4);
  assert.ok(calls.some((c) => c.name === "PostToConnectionCommand"));
  assert.ok(calls.some((c) => c.name === "GetConnectionCommand"));
  assert.ok(calls.some((c) => c.name === "DeleteConnectionCommand"));
});

test("websocket management: WebSocketManagementClient validates config and wraps get/delete errors", async (t) => {
  const { WebSocketManagementClient } = await importDist("websocket-management.js");

  assert.throws(() => new WebSocketManagementClient({ endpoint: "   " }), /endpoint is empty/i);

  const prevAwsRegion = process.env.AWS_REGION;
  const prevAwsDefaultRegion = process.env.AWS_DEFAULT_REGION;
  t.after(() => {
    process.env.AWS_REGION = prevAwsRegion;
    process.env.AWS_DEFAULT_REGION = prevAwsDefaultRegion;
  });
  process.env.AWS_REGION = "";
  process.env.AWS_DEFAULT_REGION = "";

  assert.throws(
    () => new WebSocketManagementClient({ endpoint: "https://example.com/dev", region: " " }),
    /aws region is empty/i,
  );

  const client = {
    send: async (command) => {
      const name = String(command?.constructor?.name ?? "");
      if (name === "GetConnectionCommand") {
        throw { message: "gone", $metadata: { httpStatusCode: 410 } };
      }
      if (name === "DeleteConnectionCommand") {
        throw "oops";
      }
      return { $metadata: { httpStatusCode: 200 } };
    },
  };

  const c = new WebSocketManagementClient({
    endpoint: "ws://abc.execute-api.us-east-1.amazonaws.com/dev",
    credentials: { accessKeyId: "a", secretAccessKey: "b" },
    client,
  });
  assert.equal(c.region, "us-east-1");
  assert.equal(c.endpoint, "http://abc.execute-api.us-east-1.amazonaws.com/dev");

  await assert.rejects(() => c.getConnection("c1"), /get_connection failed.*410.*gone/i);
  await assert.rejects(() => c.deleteConnection("c1"), /delete_connection failed.*oops/i);
});

test("testkit: step functions task token helpers handle variants", async () => {
  const { stepFunctionsTaskToken, buildStepFunctionsTaskTokenEvent } = await importDist("testkit.js");

  assert.equal(stepFunctionsTaskToken(null), "");
  assert.equal(stepFunctionsTaskToken("x"), "");
  assert.equal(stepFunctionsTaskToken({ taskToken: "  abc " }), "abc");
  assert.equal(stepFunctionsTaskToken({ TaskToken: "DEF" }), "DEF");
  assert.equal(stepFunctionsTaskToken({ task_token: "ghi" }), "ghi");

  assert.deepEqual(buildStepFunctionsTaskTokenEvent("  tok_1  ", { ok: true }), { ok: true, taskToken: "tok_1" });
  assert.deepEqual(buildStepFunctionsTaskTokenEvent("tok_2", ["not-an-object"]), { taskToken: "tok_2" });
});

test("testkit: build* request helpers normalize method, query, and body", async () => {
  const { buildAPIGatewayV2Request, buildLambdaFunctionURLRequest, buildALBTargetGroupRequest } = await importDist(
    "testkit.js",
  );

  const v2 = buildAPIGatewayV2Request("get", "/hello?x=1", { body: "hi" });
  assert.equal(v2.requestContext.http.method, "GET");
  assert.equal(v2.rawPath, "/hello");
  assert.equal(v2.rawQueryString, "x=1");
  assert.equal(v2.body, "hi");
  assert.equal(v2.isBase64Encoded, false);

  const v2b64 = buildAPIGatewayV2Request("post", "/upload", { body: Buffer.from([1, 2, 3]), isBase64: true });
  assert.equal(v2b64.body, Buffer.from([1, 2, 3]).toString("base64"));
  assert.equal(v2b64.isBase64Encoded, true);

  const url = buildLambdaFunctionURLRequest("patch", "/a", {
    query: { b: ["2"], a: ["1"] },
    cookies: ["a=b"],
  });
  assert.equal(url.requestContext.http.method, "PATCH");
  assert.equal(url.rawQueryString, "a=1&b=2");
  assert.deepEqual(url.cookies, ["a=b"]);

  const alb = buildALBTargetGroupRequest("put", "/q?a=1&a=2", {
    headers: { "x-one": "h1" },
    multiHeaders: { "x-two": ["h2", "h3"], "x-one": ["override"] },
    body: "ok",
  });
  assert.equal(alb.httpMethod, "PUT");
  assert.equal(alb.path, "/q");
  assert.equal(alb.queryStringParameters.a, "1");
  assert.deepEqual(alb.multiValueQueryStringParameters.a, ["1", "2"]);
  assert.equal(alb.headers["x-one"], "h1");
  assert.deepEqual(alb.multiValueHeaders["x-one"], ["override"]);
  assert.deepEqual(alb.multiValueHeaders["x-two"], ["h2", "h3"]);
});

test("testkit: build* event helpers provide stable defaults", async () => {
  const {
    buildSQSEvent,
    buildEventBridgeEvent,
    buildDynamoDBStreamEvent,
    buildKinesisEvent,
    buildSNSEvent,
  } = await importDist("testkit.js");

  const sqs = buildSQSEvent("arn:aws:sqs:us-east-1:000000000000:queue/test", [{ body: "hi" }, { messageId: "m2" }]);
  assert.equal(sqs.Records.length, 2);
  assert.equal(sqs.Records[0].messageId, "msg-1");
  assert.equal(sqs.Records[0].eventSourceARN, "arn:aws:sqs:us-east-1:000000000000:queue/test");
  assert.equal(sqs.Records[1].messageId, "m2");

  const eb = buildEventBridgeEvent({ ruleArn: "arn:aws:events:us-east-1:000000000000:rule/test", resources: ["r1"] });
  assert.ok(eb.resources.includes("r1"));
  assert.ok(eb.resources.includes("arn:aws:events:us-east-1:000000000000:rule/test"));

  const ddb = buildDynamoDBStreamEvent("arn:aws:dynamodb:us-east-1:000000000000:table/t/stream/1", [
    { eventName: "INSERT" },
  ]);
  assert.equal(ddb.Records[0].eventName, "INSERT");
  assert.equal(ddb.Records[0].eventSourceARN, "arn:aws:dynamodb:us-east-1:000000000000:table/t/stream/1");

  const kin = buildKinesisEvent("arn:aws:kinesis:us-east-1:000000000000:stream/s", [
    { data: Buffer.from("hello") },
    { kinesis: { data: "aGVsbG8=" } },
  ]);
  assert.equal(kin.Records[0].kinesis.data, Buffer.from("hello").toString("base64"));
  assert.equal(kin.Records[1].kinesis.data, "aGVsbG8=");

  const sns = buildSNSEvent("arn:aws:sns:us-east-1:000000000000:topic/t", [
    { message: "m1" },
    { Sns: { MessageId: "m2", Message: "m2", TopicArn: "arn:custom", Timestamp: "2026-01-01T00:00:00Z" } },
  ]);
  assert.equal(sns.Records[0].Sns.Message, "m1");
  assert.equal(sns.Records[1].Sns.MessageId, "m2");
  assert.equal(sns.Records[1].Sns.TopicArn, "arn:custom");
});

test("testkit: TestEnv.invokeStreaming collects bytes and stream errors", async () => {
  const { createTestEnv } = await importDist("testkit.js");
  const { AppError } = await importDist("errors.js");

  const env = createTestEnv({ now: new Date("2026-01-01T00:00:00Z") });

  const okApp = {
    async serve() {
      async function* stream() {
        yield Buffer.from("b");
        yield Buffer.from("c");
      }
      return {
        status: 201,
        headers: { "x-one": "1", "x-two": ["2", 3] },
        cookies: ["a=b"],
        body: Buffer.from("a"),
        bodyStream: stream(),
        isBase64: false,
      };
    },
  };

  const ok = await env.invokeStreaming(okApp, { method: "GET", path: "/" });
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.headers, { "x-one": ["1"], "x-two": ["2", "3"] });
  assert.deepEqual(ok.cookies, ["a=b"]);
  assert.equal(Buffer.from(ok.body).toString("utf8"), "abc");
  assert.equal(ok.stream_error_code, "");

  const errApp = {
    async serve() {
      async function* stream() {
        yield Buffer.from("x");
        throw new AppError("app.stream", "boom");
      }
      return {
        status: 200,
        headers: {},
        cookies: [],
        body: Buffer.from("p"),
        bodyStream: stream(),
        isBase64: false,
      };
    },
  };

  const out = await env.invokeStreaming(errApp, { method: "GET", path: "/" });
  assert.equal(Buffer.from(out.body).toString("utf8"), "px");
  assert.equal(out.stream_error_code, "app.stream");
});

test("app: route helpers and tier p0 normalization errors", async () => {
  const { createApp } = await importDist("app.js");

  const app = createApp({ tier: "p0" });
  app.get("/", async () => ({ status: 200, body: "ok" }));
  app.post("/p", async () => ({ status: 201, body: "post" }));
  app.put("/u", async () => ({ status: 200, body: "put" }));
  app.delete("/d", async () => ({ status: 200, body: "del" }));
  app.use("not-a-function");
  app.useEvents(null);

  const ok = await app.serve({ method: "GET", path: "/", headers: {}, query: {}, body: "" });
  assert.equal(ok.status, 200);
  assert.equal(Buffer.from(ok.body).toString("utf8"), "ok");

  const bad = await app.serve({ method: "GET", path: "/", headers: {}, query: {}, body: { bad: true } });
  assert.equal(bad.status, 500);
});

test("app: cors preflight and allowlist headers/origins are applied", async () => {
  const { createApp } = await importDist("app.js");

  const app = createApp({
    cors: {
      allowedOrigins: ["*"],
      allowCredentials: true,
      allowHeaders: ["X-One", " X-Two ", ""],
      allowMethods: ["get", " POST ", "GET"],
    },
  });
  app.get("/", async () => ({ status: 200, body: "ok" }));

  const preflight = await app.serve({
    method: "OPTIONS",
    path: "/",
    headers: { origin: "https://example.com", "access-control-request-method": "GET" },
    query: {},
    body: "",
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"][0], "https://example.com");
  assert.equal(preflight.headers["access-control-allow-credentials"][0], "true");
  assert.equal(preflight.headers["access-control-allow-headers"][0], "X-One, X-Two");
  // Exactly the declared set, never the requested method.
  assert.equal(preflight.headers["access-control-allow-methods"][0], "GET, POST");
});

test("app: an undeclared cors preflight method is never admitted", async () => {
  const { createApp } = await importDist("app.js");

  const app = createApp({ cors: { allowedOrigins: ["*"], allowMethods: ["GET"] } });
  app.get("/", async () => ({ status: 200, body: "ok" }));

  const preflight = await app.serve({
    method: "OPTIONS",
    path: "/",
    headers: { origin: "https://example.com", "access-control-request-method": "DELETE" },
    query: {},
    body: "",
  });
  assert.equal(preflight.status, 204);
  assert.deepEqual(preflight.headers["access-control-allow-methods"], ["GET"]);
  for (const [name, values] of Object.entries(preflight.headers)) {
    assert.equal(name.toLowerCase().includes("request-method"), false);
    assert.equal(values.join(",").includes("DELETE"), false);
  }
});

test("app: a cors preflight fails closed when no method is declared", async () => {
  const { createApp } = await importDist("app.js");

  for (const cors of [
    { allowedOrigins: ["*"] },
    { allowedOrigins: ["*"], allowMethods: [] },
  ]) {
    const app = createApp({ cors });
    app.get("/", async () => ({ status: 200, body: "ok" }));

    const preflight = await app.serve({
      method: "OPTIONS",
      path: "/",
      headers: { origin: "https://example.com", "access-control-request-method": "GET" },
      query: {},
      body: "",
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      Object.prototype.hasOwnProperty.call(preflight.headers, "access-control-allow-methods"),
      false,
    );
  }
});

test("app: policy hook, authRequired, and invalid handler results are enforced", async () => {
  const { createApp } = await importDist("app.js");
  const { AppError } = await importDist("errors.js");

  const policyApp = createApp({
    tier: "p2",
    policyHook: async () => ({ code: "app.rate_limited" }),
  });
  policyApp.get("/", async () => ({ status: 200, body: "ok" }));
  const limited = await policyApp.serve({ method: "GET", path: "/", headers: {}, query: {}, body: "" });
  assert.equal(limited.status, 429);
  assert.deepEqual(JSON.parse(Buffer.from(limited.body).toString("utf8")).error.code, "app.rate_limited");

  const policyThrowApp = createApp({
    tier: "p2",
    policyHook: async () => {
      throw new AppError("app.overloaded", "nope");
    },
  });
  policyThrowApp.get("/", async () => ({ status: 200, body: "ok" }));
  const overloaded = await policyThrowApp.serve({ method: "GET", path: "/", headers: {}, query: {}, body: "" });
  assert.equal(overloaded.status, 503);

  const authMissingApp = createApp({ tier: "p2" });
  authMissingApp.handle("GET", "/secure", async () => ({ status: 200, body: "ok" }), { authRequired: true });
  const unauth = await authMissingApp.serve({ method: "GET", path: "/secure", headers: {}, query: {}, body: "" });
  assert.equal(unauth.status, 401);

  const authBlankApp = createApp({ tier: "p2", authHook: async () => "  " });
  authBlankApp.handle("GET", "/secure", async () => ({ status: 200, body: "ok" }), { authRequired: true });
  const unauth2 = await authBlankApp.serve({ method: "GET", path: "/secure", headers: {}, query: {}, body: "" });
  assert.equal(unauth2.status, 401);

  const invalidOutApp = createApp({ tier: "p2" });
  invalidOutApp.get("/", async () => null);
  const internal1 = await invalidOutApp.serve({ method: "GET", path: "/", headers: {}, query: {}, body: "" });
  assert.equal(internal1.status, 500);

  const invalidRespApp = createApp({ tier: "p2" });
  invalidRespApp.get("/", async () => ({
    status: 200,
    body: "x",
    bodyStream: [Buffer.from("y")],
    isBase64: true,
  }));
  const internal2 = await invalidRespApp.serve({ method: "GET", path: "/", headers: {}, query: {}, body: "" });
  assert.equal(internal2.status, 500);
});

test("testkit: invokeLambdaFunctionURLStreaming streams first chunk and handles errors", async () => {
  const { createTestEnv, buildLambdaFunctionURLRequest } = await importDist("testkit.js");
  const { AppError } = await importDist("errors.js");

  const env = createTestEnv();
  const event = buildLambdaFunctionURLRequest("GET", "/");

  const okApp = {
    async serve() {
      async function* stream() {
        yield Buffer.from("a");
        yield Buffer.from("b");
      }
      return {
        status: 200,
        headers: { "x-test": ["ok"] },
        cookies: ["a=b"],
        body: Buffer.alloc(0),
        bodyStream: stream(),
        isBase64: false,
      };
    },
  };

  const ok = await env.invokeLambdaFunctionURLStreaming(okApp, event);
  assert.equal(ok.status, 200);
  assert.equal(Buffer.from(ok.body).toString("utf8"), "ab");
  assert.deepEqual(ok.headers["x-test"], ["ok"]);
  assert.deepEqual(ok.cookies, ["a=b"]);
  assert.equal(ok.stream_error_code, "");

  const errorApp = {
    async serve() {
      async function* stream() {
        yield Buffer.from("x");
        throw new Error("boom");
      }
      return {
        status: 200,
        headers: { "x-request-id": ["req_1"] },
        cookies: [],
        body: Buffer.alloc(0),
        bodyStream: stream(),
        isBase64: false,
      };
    },
  };

  const err = await env.invokeLambdaFunctionURLStreaming(errorApp, event);
  assert.equal(Buffer.from(err.body).toString("utf8"), "x");
  assert.equal(err.stream_error_code, "app.internal");

  const earlyErrApp = {
    async serve() {
      const stream = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              throw new AppError("app.bad_request", "bad stream");
            },
          };
        },
      };
      return {
        status: 200,
        headers: { "x-request-id": ["req_2"] },
        cookies: [],
        body: Buffer.alloc(0),
        bodyStream: stream,
        isBase64: false,
      };
    },
  };

  const early = await env.invokeLambdaFunctionURLStreaming(earlyErrApp, event);
  assert.equal(early.status, 400);
  assert.match(Buffer.from(early.body).toString("utf8"), /app\.bad_request/);
});

test("ids: ManualIdGenerator supports queue, reset, and prefix sequencing", async () => {
  const { ManualIdGenerator } = await importDist("ids.js");

  const ids = new ManualIdGenerator({ prefix: "id", start: 3 });
  assert.equal(ids.newId(), "id-3");

  ids.queue("q1", "q2");
  assert.equal(ids.newId(), "q1");
  assert.equal(ids.newId(), "q2");

  ids.reset();
  assert.equal(ids.newId(), "id-1");
});

test("context: helpers, json parsing, and websocket client validation", async () => {
  const { Context, EventContext, WebSocketContext } = await importDist("context.js");
  const { AppError } = await importDist("errors.js");
  const { ManualIdGenerator } = await importDist("ids.js");

  const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
  const ids = new ManualIdGenerator({ prefix: "id", start: 1 });

  const request = {
    method: "POST",
    path: "/x",
    headers: { "content-type": ["application/json"] },
    query: {},
    body: Buffer.from(JSON.stringify({ a: 1 }), "utf8"),
  };

  const ctx = new Context({ request, params: { p: "v" }, clock, ids, requestId: "req_1" });
  assert.equal(ctx.now().toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(ctx.newId(), "id-1");
  assert.equal(ctx.param("p"), "v");

  ctx.set("k", 123);
  assert.equal(ctx.get("k"), 123);
  ctx.set("   ", "ignored");
  assert.equal(ctx.get("   "), undefined);

  assert.deepEqual(ctx.jsonValue(), { a: 1 });

  const bad = new Context({
    request: { ...request, headers: { "content-type": ["text/plain"] } },
    clock,
    ids,
  });
  assert.throws(
    () => bad.jsonValue(),
    (err) => err instanceof AppError && err.code === "app.bad_request",
  );

  const evt = new EventContext({ clock, ids });
  assert.equal(evt.now().toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(evt.newId(), "id-2");
  evt.set("x", "y");
  assert.equal(evt.get("x"), "y");
  evt.set("", "ignored");
  assert.equal(evt.get(""), undefined);

  const wsMissingFactory = new WebSocketContext({
    connectionId: "c1",
    managementEndpoint: "https://example.com/ws",
    clock,
    ids,
  });
  await assert.rejects(() => wsMissingFactory.sendMessage(Buffer.from("x")), /missing websocket client factory/i);
  await assert.rejects(() => wsMissingFactory.sendMessage(Buffer.from("x")), /missing websocket client factory/i);

  const wsNullClient = new WebSocketContext({
    connectionId: "c1",
    managementEndpoint: "https://example.com/ws",
    clock,
    ids,
    clientFactory: async () => null,
  });
  await assert.rejects(() => wsNullClient.sendMessage(Buffer.from("x")), /returned null/i);
  await assert.rejects(() => wsNullClient.sendMessage(Buffer.from("x")), /returned null/i);

  const wsNoPost = new WebSocketContext({
    connectionId: "c1",
    managementEndpoint: "https://example.com/ws",
    clock,
    ids,
    clientFactory: async () => ({}),
  });
  await assert.rejects(() => wsNoPost.sendMessage(Buffer.from("x")), /missing postToConnection/i);

  const calls = [];
  const wsOk = new WebSocketContext({
    connectionId: "c1",
    managementEndpoint: "https://example.com/ws",
    clock,
    ids,
    clientFactory: async () => ({
      postToConnection: async (id, data) => {
        calls.push({ id, data: Buffer.from(data).toString("utf8") });
      },
    }),
  });
  await wsOk.sendMessage(Buffer.from("hi"));
  await wsOk.sendJSONMessage({ ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, "c1");
});

test("response: serialization, streaming, and forwarded ip/origin parsing", async () => {
  const { clientIP, htmlStream, json, originURL, safeJSONForHTML } = await importDist("response.js");

  const circular = {};
  circular.self = circular;
  assert.throws(() => json(200, circular), /json serialization failed/i);
  assert.throws(() => safeJSONForHTML(circular), /json serialization failed/i);

  const streamResp = htmlStream(200, ["a", Buffer.from("b")]);
  const chunks = [];
  for await (const chunk of streamResp.bodyStream) {
    chunks.push(Buffer.from(chunk).toString("utf8"));
  }
  assert.deepEqual(chunks, ["a", "b"]);

  assert.equal(
    originURL({ forwarded: ["for=1.1.1.1;proto=http;host=example.com"] }),
    "http://example.com",
  );
  assert.equal(originURL({ host: ["example.com"] }), "https://example.com");
  assert.equal(originURL({}), "");

  assert.equal(clientIP({ "cloudfront-viewer-address": ['"[2001:db8::1]:12345"'] }), "2001:db8::1");
  assert.equal(clientIP({ "x-forwarded-for": ["1.2.3.4, 5.6.7.8"] }), "1.2.3.4");
  assert.equal(clientIP({}), "");
});

test("limited: metadata trimming, sliding currentCount, and failOpen behavior", async () => {
  const { DynamoRateLimiter, FixedWindowStrategy, SlidingWindowStrategy } = await importDist("index.js");

  const clock = { now: () => new Date("2026-01-01T00:01:30.000Z") };
  const theorydb = new FakeTheorydb();
  const limiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: { failOpen: false },
    strategy: new FixedWindowStrategy(60_000, 2),
  });

  await limiter.checkAndIncrement({
    identifier: "i1",
    resource: "/r",
    operation: "GET",
    metadata: { "": "ignored", " ip ": "127.0.0.1" },
  });

  const created = [...theorydb.items.values()][0];
  assert.ok(created?.Metadata);
  assert.ok(!("" in created.Metadata));
  assert.ok("ip" in created.Metadata);

  const sliding = new SlidingWindowStrategy(120_000, 5, 60_000);
  const now = clock.now();
  const windows = sliding.calculateWindows(now);
  const sk = "/r#GET";
  let expected = 0;
  windows.forEach((w, idx) => {
    const count = idx + 1;
    expected += count;
    const pk = `i1#${Math.floor(w.start.valueOf() / 1000)}`;
    theorydb.items.set(`${pk}||${sk}`, { PK: pk, SK: sk, Count: count });
  });

  const slidingLimiter = new DynamoRateLimiter({
    theorydb,
    clock,
    config: { failOpen: false },
    strategy: sliding,
  });
  const decision = await slidingLimiter.checkLimit({ identifier: "i1", resource: "/r", operation: "GET" });
  assert.equal(decision.allowed, true);
  assert.equal(decision.currentCount, expected);

  class FailingTheorydb {
    register() {
      return this;
    }

    updateBuilder() {
      throw new Error("boom");
    }
  }

  const failOpenLimiter = new DynamoRateLimiter({
    theorydb: new FailingTheorydb(),
    clock,
    config: { failOpen: true },
    strategy: new FixedWindowStrategy(60_000, 2),
  });
  await assert.rejects(
    () => failOpenLimiter.checkAndIncrement({ identifier: "i1", resource: "/r", operation: "GET" }),
    (err) => err && err.name === "RateLimiterError",
    "failOpen admits a recognised throttling failure only, never a generic storage error",
  );

  // The one failure failOpen does admit: TableTheory's own throttling error.
  class ThrottlingTheorydb {
    register() {
      return this;
    }

    updateBuilder() {
      // The exact shape TableTheory's adapter surfaces for a throttled write:
      // a TheorydbError whose code is ErrThrottled. A renamed generic Error is
      // deliberately NOT enough -- row 59 classifies on the adapter's own code,
      // so anything else stays unrecognized and refuses.
      const error = new Error("throughput exceeded");
      error.name = "ThrottledError";
      error.code = "ErrThrottled";
      throw error;
    }
  }

  const throttledLimiter = new DynamoRateLimiter({
    theorydb: new ThrottlingTheorydb(),
    clock,
    config: { failOpen: true },
    strategy: new FixedWindowStrategy(60_000, 2),
  });
  const admitted = await throttledLimiter.checkAndIncrement({
    identifier: "i1",
    resource: "/r",
    operation: "GET",
  });
  assert.equal(admitted.allowed, true, "a recognised throttling failure still admits under failOpen");

  const failClosedLimiter = new DynamoRateLimiter({
    theorydb: new FailingTheorydb(),
    clock,
    config: { failOpen: false },
    strategy: new FixedWindowStrategy(60_000, 2),
  });
  await assert.rejects(
    () => failClosedLimiter.checkAndIncrement({ identifier: "i1", resource: "/r", operation: "GET" }),
    (err) => err && err.name === "RateLimiterError",
  );
});

test("jobs: job ledger primitives (lease + idempotency + safe logging)", async () => {
  const { DynamoJobLedger } = await importDist("index.js");

  const clock = { now: () => new Date("2026-01-01T00:00:30.000Z") };
  const theorydb = new FakeTheorydb();
  const ledger = new DynamoJobLedger({
    theorydb,
    clock,
    config: { tableName: "jobs-test" },
  });

  const job = await ledger.createJob({ jobId: "j1", tenantId: "t1" });
  assert.equal(job.pk, "JOB#j1");
  assert.equal(job.sk, "META");
  assert.equal(job.status, "PENDING");
  assert.equal(job.version, 1);

  const running = await ledger.transitionJobStatus({
    jobId: "j1",
    expectedVersion: 1,
    fromStatus: "PENDING",
    toStatus: "RUNNING",
  });
  assert.equal(running.status, "RUNNING");
  assert.equal(running.version, 2);

  await assert.rejects(
    () =>
      ledger.transitionJobStatus({
        jobId: "j1",
        expectedVersion: 1,
        toStatus: "SUCCEEDED",
      }),
    (err) => err && err.name === "JobLedgerError" && err.type === "conflict",
  );

  const failed = await ledger.upsertRecordStatus({
    jobId: "j1",
    recordId: "r1",
    status: "FAILED",
    error: { message: "bad\nnews", fields: { pan: "4111111111111111" } },
  });
  assert.equal(failed.error.message, "badnews");
  assert.equal(failed.error.fields.pan, "411111******1111");

  const cleared = await ledger.upsertRecordStatus({
    jobId: "j1",
    recordId: "r1",
    status: "PROCESSING",
  });
  assert.equal(cleared.error, undefined);

  const lease1 = await ledger.acquireLease({
    jobId: "j1",
    owner: "w1",
    leaseDurationMs: 120_000,
  });
  assert.equal(lease1.leaseOwner, "w1");
  assert.ok((lease1.leaseExpiresAt ?? 0) > 0);

  await assert.rejects(
    () =>
      ledger.acquireLease({
        jobId: "j1",
        owner: "w2",
        leaseDurationMs: 120_000,
      }),
    (err) => err && err.name === "JobLedgerError" && err.type === "conflict",
  );

  const refreshed = await ledger.refreshLease({
    jobId: "j1",
    owner: "w1",
    leaseDurationMs: 120_000,
  });
  assert.equal(refreshed.leaseOwner, "w1");

  await ledger.releaseLease({ jobId: "j1", owner: "w1" });
  await ledger.releaseLease({ jobId: "j1", owner: "w1" }); // idempotent

  const idem1 = await ledger.createIdempotencyRecord({
    jobId: "j1",
    idempotencyKey: "k1",
  });
  assert.equal(idem1.outcome, "created");
  assert.equal(idem1.request.status, "IN_PROGRESS");

  const idem2 = await ledger.createIdempotencyRecord({
    jobId: "j1",
    idempotencyKey: "k1",
  });
  assert.equal(idem2.outcome, "already_in_progress");

  const completed = await ledger.completeIdempotencyRecord({
    jobId: "j1",
    idempotencyKey: "k1",
    result: { pan: "4111111111111111" },
  });
  assert.equal(completed.status, "COMPLETED");
  assert.equal(completed.result.pan, "411111******1111");

  const idem3 = await ledger.createIdempotencyRecord({
    jobId: "j1",
    idempotencyKey: "k1",
  });
  assert.equal(idem3.outcome, "already_completed");

  await assert.rejects(
    () =>
      ledger.completeIdempotencyRecord({
        jobId: "j1",
        idempotencyKey: "missing",
      }),
    (err) => err && err.name === "JobLedgerError" && err.type === "not_found",
  );
});
