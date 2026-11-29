#!/usr/bin/env node
// Purpose: invoke release-please with its credential held in memory, never in npm or OS process arguments.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

class SafeInvocationError extends Error {}

function fail(message) {
  console.error(`release-please-pr: FAIL (${message})`);
  process.exitCode = 1;
}

// A failure is reported with its status or code, its error class name, and the
// sanitized part of its message. The message is the only place a fail-closed
// setup error ("pinned release-please request transport is unavailable") or
// GraphqlResponseError's own diagnostic ("Resource not accessible by
// integration") can reach a log, and without it the lane reports only an error
// class. Only `message` is read: a transport error's `request`, `headers` and
// response bodies are never touched, and anything credential- or header-shaped
// inside the message is redacted before it is printed.
const FAILURE_DETAIL_MAX_LENGTH = 300;
const CREDENTIAL_PATTERNS = [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g];
const HEADER_FRAGMENT = /\b(authorization|cookie|proxy-authorization|x-github-token)\s*[:=]\s*\S+/gi;

function safeFailureDetail(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (message.length === 0) {
    return "";
  }

  let detail = message.replace(/\s+/g, " ").trim();
  for (const pattern of CREDENTIAL_PATTERNS) {
    detail = detail.replace(pattern, "<redacted>");
  }
  detail = detail.replace(HEADER_FRAGMENT, "$1 <redacted>");

  const credential = process.env.RELEASE_PLEASE_TOKEN ?? "";
  if (credential.length > 0) {
    detail = detail.split(credential).join("<redacted>");
  }

  detail = detail.trim();
  if (detail.length === 0) {
    return "";
  }
  return detail.length > FAILURE_DETAIL_MAX_LENGTH ? `${detail.slice(0, FAILURE_DETAIL_MAX_LENGTH)}...` : detail;
}

function failureMessage(error) {
  if (error instanceof SafeInvocationError) {
    return error.message;
  }

  const name = typeof error?.name === "string" && SAFE_ERROR_CODE.test(error.name) ? ` (${error.name})` : "";
  const detail = safeFailureDetail(error);
  const suffix = detail.length > 0 ? `: ${detail}` : "";

  if (typeof error?.status === "number") {
    return `release-please invocation failed with GitHub status ${error.status}${name}${suffix}`;
  }

  const code = typeof error?.code === "string" && SAFE_ERROR_CODE.test(error.code) ? error.code : "";
  if (code.length > 0) {
    return `release-please invocation failed with transport error ${code}${name}${suffix}`;
  }

  return `release-please invocation failed${name}${suffix}`;
}

// Transient GitHub failures on the release PR walk.
//
// Pinned release-please 17.11.2 walks a target branch through GraphQL ten
// commits per page (build/src/github.js and build/src/github-api.js
// graphqlRequest) and retries only err.status === 502; a 503 or 504 is
// rethrown at once. A 300-commit promotion needs ~33 clean pages, and GitHub
// answers a small fraction of those pages with its hard server timeout, so one
// bad page used to fail the entire run — and run-release-please-pr.sh cannot
// fall back to an open draft release PR, because none was created.
//
// Load-order contract: release-please builds the client it walks history with
// from @octokit/graphql's module-level export, and @octokit/graphql captures
// @octokit/request's export when it loads. installTransientRequestRetry must
// therefore run before release-please, Octokit or @octokit/graphql load.
// scripts/test-release-please-transient-retry.mjs fails if that order regresses.

const TRANSPORT_MAX_ATTEMPTS = 5;
const TRANSPORT_RETRY_BASE_DELAY_MS = 500;
const TRANSPORT_RETRY_MAX_DELAY_MS = 4000;
const TRANSPORT_RETRY_MARKER = Symbol.for("apptheory.releasePlease.transientRequestRetry");

// Transient server answers. 501 and 505 are omitted on purpose: they are
// configuration answers, not load answers, and retrying them only delays the
// real failure.
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);

// A GraphQL 502 belongs to release-please, which retries that status — and only
// that status — six times per document while halving the page size
// (build/src/github.js:62-99 and build/src/github-api.js:32-70). Retrying it here
// as well multiplied the two budgets: a sustained 502 cost 6 x 5 = 30 requests
// for one history page. The launcher therefore leaves a GraphQL 502 to that loop
// and owns 500/503/504/network itself; REST reads have no such loop, so a REST
// 502 stays on the launcher's five-attempt budget.
const RELEASE_PLEASE_OWNED_STATUS = 502;

// The two loops are bounded by one page budget, not only by their own.
//
// Leaving a GraphQL 502 to release-please stopped a *sustained* 502 from being
// paid for twice, but a partial outage answers a mix: a 504 inside one of
// release-please's attempts restarts the launcher's budget, and the 502 that
// follows hands the page back to release-please with a fresh six. An alternating
// 502/504 measured twelve wire requests on a single cursor, twice the documented
// ceiling, and a page that answered four 504s before each 502 cost thirty. The
// launcher therefore counts wire attempts between successful responses — whichever
// loop is retrying — and stops the page when the budget is spent. release-please
// walks one page at a time and awaits each attempt, so that window is the page.
const PAGE_WIRE_BUDGET = 6;

// One budget per logical page, not one budget per process.
//
// Pinned release-please loads the shipped config and the manifest at startup with
// `Promise.all` (build/src/manifest.js `fromManifest`), so a brief blob-service
// outage answers both reads at once. A single process-wide counter charged both
// to one six, suppressed both fourth attempts, and failed a promotion that the
// looser round-1 accounting recovered: the two reads are not one page. The page
// key is therefore the page's own identity.
//
//   * A REST read is identified by its *resolved* endpoint. Both blob reads share
//     the template `GET /repos/{owner}/{repo}/git/blobs/{file_sha}`
//     (@google-automations/git-file-utils `fetchContents` ->
//     `octokit.git.getBlob`), so only the filled placeholder — the blob SHA —
//     separates them, while the config and manifest SHA differ.
//   * A GraphQL history page is identified by its cursor, not by its document
//     text and not by `num`. release-please retries a 502 six times while halving
//     `num` and keeps `after: $cursor` (build/src/github.js `graphqlRequest`), so
//     the halved retries stay on one page and a mixed 502/504 page still costs a
//     single six.
//
// A call shape that nothing classifies keeps one shared budget under
// UNCLASSIFIED_PAGE_KEY: it is the defensive fallback, and an untracked page
// would have no ceiling at all.
const UNCLASSIFIED_PAGE_KEY = "unclassified request";

// A page entry is dropped the moment that page answers, so this map only ever
// holds pages that are currently failing. The ceiling is a fail-closed guard
// against a caller shape nobody anticipated, not the ordinary size.
const PAGE_KEY_MAX_ENTRIES = 256;

const pageWireBudgets = new Map();

// Carries no status on purpose: release-please retries exactly `err.status ===
// 502`, and this error must end the page instead of starting a third loop.
class PageWireBudgetError extends Error {
  constructor(message) {
    super(message);
    // Subclassing Error does not name it, and the failure line reports the name.
    this.name = "PageWireBudgetError";
  }
}

// What GitHub answered, for the message a spent budget reports. The deferred
// case matters: release-please owns a GraphQL 502, so the launcher never logs it
// as a retry, but it is still the last answer this page gave.
function describeAnswer(error) {
  if (typeof error?.status === "number") {
    return `status ${error.status}`;
  }
  const code = typeof error?.code === "string" && SAFE_ERROR_CODE.test(error.code) ? error.code : "";
  return code.length > 0 ? `network error ${code}` : "an unclassified failure";
}

function pageBudget(pageKey) {
  const tracked = pageWireBudgets.get(pageKey);
  if (tracked !== undefined) {
    return tracked;
  }
  if (pageWireBudgets.size >= PAGE_KEY_MAX_ENTRIES) {
    // Refusing to track another page is the fail-closed answer: a page with no
    // budget would have no ceiling at all.
    throw new PageWireBudgetError(
      `page request budget cannot track more than ${PAGE_KEY_MAX_ENTRIES} distinct pages at once, so this page has no budget left to spend`,
    );
  }
  const budget = { attempts: 0, lastReason: "" };
  pageWireBudgets.set(pageKey, budget);
  return budget;
}

// Claiming is the gate, not a tally: a page that has spent its budget does not
// issue another request at all.
function claimWireAttempt(pageKey) {
  const budget = pageBudget(pageKey);
  if (budget.attempts >= PAGE_WIRE_BUDGET) {
    throw new PageWireBudgetError(
      `page request budget of ${PAGE_WIRE_BUDGET} wire requests between successful responses is spent; the last answer was ${budget.lastReason || "an unavailable request"}`,
    );
  }
  budget.attempts += 1;
}

// Keeps the last answer for the page it belongs to, so a spent budget reports the
// answer *that* page gave rather than whichever page failed most recently.
function recordPageAnswer(pageKey, answer) {
  const budget = pageWireBudgets.get(pageKey);
  if (budget !== undefined) {
    budget.lastReason = answer;
  }
}

// A successful response proves the page answered, which refills its budget — a
// long walk with one bad page must not fail early — and drops the entry, so the
// map only tracks pages that are failing.
function releasePageBudget(pageKey) {
  pageWireBudgets.delete(pageKey);
}

// A request that never produced a response at all ("no GraphQL response").
// Retried because the same page succeeds on an immediate retry.
const TRANSIENT_NETWORK_CODES = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNRESET",
  "ENOTFOUND",
  "EPIPE",
  "ESOCKETTIMEDOUT",
  "ETIMEDOUT",
]);

const TRANSPORT_ERROR_NAMES = new Set(["HttpError", "RequestError"]);
const SAFE_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const GRAPHQL_WRITE = /^(mutation|subscription)\b/;
const GRAPHQL_LEADING_TRIVIA = /^(?:\s+|#[^\n]*(?:\n|$))+/;

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Only the three fields classification reads are carried: an Octokit defaults
// object also holds headers and the authorization, and none of that is allowed
// to travel with a request label.
const ENDPOINT_FIELDS = ["method", "url", "query"];
const NO_ENDPOINT_DEFAULTS = { method: "", url: "", query: "" };

const ROUTE_PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function carryEndpoint(source, request) {
  if (source === null || typeof source !== "object") {
    return;
  }
  for (const field of ENDPOINT_FIELDS) {
    if (typeof source[field] === "string" && source[field].length > 0) {
      request[field] = field === "method" ? source[field].toUpperCase() : source[field];
    }
  }
}

// The values that fill a route placeholder, and nothing else: a page key may name
// the request the way a label does, never a header or a body.
function carryRouteValues(source, template, request) {
  if (source === null || typeof source !== "object") {
    return;
  }
  for (const [, name] of template.matchAll(ROUTE_PLACEHOLDER)) {
    const value = source[name];
    if (typeof value === "string" || typeof value === "number") {
      request.routeValues.set(name, String(value));
    }
  }
}

// @octokit/graphql folds every call option that is not one of its
// NON_VARIABLE_OPTIONS (method, baseUrl, url, headers, request, query, mediaType)
// into `request.variables` (dist-node/index.js), so the cursor of the history page
// being walked arrives as `variables.cursor` and nowhere else.
function carryGraphqlPage(request, source) {
  if (source === null || typeof source !== "object") {
    return;
  }
  const variables = source.variables;
  if (variables === null || typeof variables !== "object") {
    return;
  }
  const cursor = variables.cursor;
  if (typeof cursor === "string") {
    request.cursor = cursor;
  } else if (typeof cursor === "number") {
    request.cursor = String(cursor);
  }
}

// A request's identity is the *merged endpoint*, not the call arguments.
// @octokit/plugin-rest-endpoint-methods builds every endpoint method with
// `octokit.request.defaults({method, url})` and then calls it with only the route
// parameters (plugin-rest-endpoint-methods/dist-node/index.js:2159-2168), so the
// call-time arguments carry neither the method nor the URL. The wrapper
// therefore accumulates the defaults bound at each `.defaults()` level and merges
// them here in @octokit/request's own precedence: defaults, then route, then
// parameters (with-defaults.js: `endpoint2.merge(route, parameters)`).
function classifyRequest(inheritedDefaults, args) {
  const [route, parameters] = args;
  const request = { method: "", url: "", query: "", cursor: "", routeValues: new Map() };

  carryEndpoint(inheritedDefaults, request);

  if (typeof route === "string") {
    const match = /^([A-Za-z]+)\s+(\S.*)$/.exec(route);
    if (match) {
      request.method = match[1].toUpperCase();
      request.url = match[2];
    } else {
      request.url = route;
    }
  } else {
    carryEndpoint(route, request);
  }

  carryEndpoint(parameters, request);

  if (request.url.length > 0) {
    // Defaults, then route, then parameters: @octokit/request's own precedence, so
    // the page key names the endpoint the wire request actually reaches.
    carryRouteValues(inheritedDefaults, request.url, request);
    carryRouteValues(route, request.url, request);
    carryRouteValues(parameters, request.url, request);
  }

  carryGraphqlPage(request, inheritedDefaults);
  carryGraphqlPage(request, route);
  carryGraphqlPage(request, parameters);

  return request;
}

// The endpoint a request reaches, with its route placeholders filled from route
// parameters only, so the result is a path and never a credential.
function resolvedRoute(request) {
  let resolved = request.url;
  for (const [name, value] of request.routeValues) {
    resolved = resolved.split(`{${name}}`).join(value);
  }
  return resolved;
}

// A GraphQL document's identity, hashed: a page key can be reported in a
// diagnostic, and a document body must never be.
function documentDigest(document) {
  return createHash("sha256").update(document).digest("hex").slice(0, 16);
}

// The page a wire attempt belongs to. `num` is deliberately absent: release-please
// halves it while retrying the same cursor.
function requestPageKey(request, document) {
  const endpoint = `${request.method} ${resolvedRoute(request)}`;
  if (document === null) {
    return endpoint;
  }
  return `${endpoint} document ${documentDigest(document)} after-cursor ${request.cursor}`;
}

// A request may be replayed only when replaying it cannot duplicate an effect.
// release-please's branch walk, pull request sweep and commit-file paging are
// GraphQL read documents and REST reads; its writes (branch refs, pull
// requests, labels, commits) stay single-attempt so a 5xx that did reach GitHub
// still fails the lane instead of being applied twice.
//
// The same classification names the page each retry belongs to, so two reads that
// pinned release-please issues at once keep two budgets while a retry of one page
// stays on one.
function describeReplayableRequest(inheritedDefaults, args) {
  const request = classifyRequest(inheritedDefaults, args);

  if (request.query.length > 0) {
    const document = request.query.replace(GRAPHQL_LEADING_TRIVIA, "");
    if (GRAPHQL_WRITE.test(document)) {
      return null;
    }
    return { label: "GraphQL request", graphql: true, pageKey: requestPageKey(request, document) };
  }

  if (request.method === "GET" || request.method === "HEAD") {
    const target = request.url.length > 0 ? `${request.method} ${request.url}` : request.method;
    return { label: target, graphql: false, pageKey: requestPageKey(request, null) };
  }

  return null;
}

// The path of a resolved request URL, without the origin, the search string or
// the fragment: a label may name the endpoint, never the credential that rode in
// a header or the query string that carried request data.
function resolvedUrlPath(url) {
  if (typeof url !== "string" || url.length === 0) {
    return "";
  }
  const withoutFragment = url.split("#")[0].split("?")[0];
  const pathname = withoutFragment.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/, "");
  return pathname.startsWith("/") ? pathname : "";
}

// A transport error carries the request that produced it after every default was
// merged (`RequestError.request` is `{method, url, headers, body}`), so the wire
// method itself proves whether replaying is safe. This is the fallback for a
// binding shape the defaults merge does not see; it can only make a read
// replayable, never a write, and it reads no header and no body.
function describeResolvedFailure(error) {
  const resolved = error?.request;
  if (resolved === null || typeof resolved !== "object" || typeof resolved.method !== "string") {
    return null;
  }

  const method = resolved.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return null;
  }

  const pathname = resolvedUrlPath(resolved.url);
  return { label: pathname.length > 0 ? `${method} ${pathname}` : method, graphql: false };
}

function transientReason(error, target) {
  if (error === null || typeof error !== "object") {
    return null;
  }

  if (typeof error.status === "number") {
    if (error.status === RELEASE_PLEASE_OWNED_STATUS && target.graphql === true) {
      return null;
    }
    return TRANSIENT_STATUSES.has(error.status) ? `status ${error.status}` : null;
  }

  const code = typeof error.code === "string" && SAFE_ERROR_CODE.test(error.code) ? error.code : "";

  // A GraphQL response error is a real answer from GitHub, not a transport
  // failure, even though it carries no status.
  if (error.name === "GraphqlResponseError") {
    return null;
  }

  if (code.length > 0 && (TRANSIENT_NETWORK_CODES.has(code) || code.startsWith("UND_ERR_"))) {
    return `network error ${code}`;
  }

  if (code.length === 0 && TRANSPORT_ERROR_NAMES.has(error.name)) {
    return "network error";
  }

  return null;
}

// `targetFor` resolves the request label from the plan (when the call shape
// already proves what the request is) or, failing that, from the error the
// transport raised, so the budget still counts the first attempt. `pageKey` is
// the logical page every attempt of this call is charged to.
async function requestWithTransientRetry(originalRequest, args, targetFor, pageKey) {
  let delay = TRANSPORT_RETRY_BASE_DELAY_MS;

  for (let attempt = 1; ; attempt += 1) {
    // Claimed outside the try: a spent page budget ends the request, it is not
    // another failure this loop may retry.
    claimWireAttempt(pageKey);
    try {
      const response = await originalRequest(...args);
      releasePageBudget(pageKey);
      return response;
    } catch (error) {
      const target = targetFor(error);
      const reason = target === null ? null : transientReason(error, target);
      if (target !== null) {
        recordPageAnswer(pageKey, `${describeAnswer(error)} (${target.label})`);
      }
      if (reason === null || attempt >= TRANSPORT_MAX_ATTEMPTS) {
        throw error;
      }

      // Only the request label, the transient reason and the attempt count are
      // reported: a transport error's message, headers and body can carry the
      // credential.
      console.error(
        `release-please-pr: retrying ${target.label} after ${reason} (attempt ${attempt}/${TRANSPORT_MAX_ATTEMPTS}) in ${delay}ms`,
      );
      await sleep(delay);
      delay = Math.min(delay * 2, TRANSPORT_RETRY_MAX_DELAY_MS);
    }
  }
}

function wrapRequestTransport(originalRequest, inheritedDefaults) {
  const wrappedRequest = (...args) => {
    const planned = describeReplayableRequest(inheritedDefaults, args);
    return requestWithTransientRetry(
      originalRequest,
      args,
      (error) => planned ?? describeResolvedFailure(error),
      planned === null ? UNCLASSIFIED_PAGE_KEY : planned.pageKey,
    );
  };

  // release-please reaches this transport through three shapes, so the wrapper
  // keeps all of them: `request(...)` directly, the `.defaults(...)` request
  // @octokit/core assigns to every Octokit instance and that Octokit's endpoint
  // methods bind their method and URL with, and the `.endpoint.DEFAULTS` the
  // GraphQL client reads for its base URL.
  wrappedRequest.defaults = (defaults) =>
    wrapRequestTransport(originalRequest.defaults(defaults), mergeEndpointDefaults(inheritedDefaults, defaults));
  wrappedRequest.endpoint = originalRequest.endpoint;
  Object.defineProperty(wrappedRequest, TRANSPORT_RETRY_MARKER, { value: true });

  return wrappedRequest;
}

function mergeEndpointDefaults(inheritedDefaults, defaults) {
  const merged = { method: "", url: "", query: "" };
  carryEndpoint(inheritedDefaults, merged);
  carryEndpoint(defaults, merged);
  return merged;
}

// `packageRoot` is the staged pinned release-please package and `cliModule` its
// entry module. npm may hoist `@octokit/request` to the staged package root or
// keep a nested copy inside release-please, so every instance those two bases
// resolve is patched.
function installTransientRequestRetry(packageRoot, cliModule) {
  const modulePaths = new Set();
  let releasePleaseTransportPath = "";
  for (const base of [path.dirname(cliModule), path.dirname(path.dirname(cliModule)), packageRoot]) {
    try {
      const resolved = require.resolve("@octokit/request", { paths: [base] });
      modulePaths.add(resolved);
      if (releasePleaseTransportPath.length === 0) {
        // The first base is release-please's own entry directory, so this is the
        // instance release-please's requires reach first.
        releasePleaseTransportPath = resolved;
      }
    } catch {
      // A layout may not resolve from every base; at least one must work.
    }
  }

  let installed = 0;
  for (const modulePath of modulePaths) {
    const transport = require(modulePath);
    if (typeof transport?.request !== "function" || typeof transport.request.defaults !== "function") {
      continue;
    }
    if (transport.request[TRANSPORT_RETRY_MARKER] === true) {
      installed += 1;
      continue;
    }
    if (replaceCachedExports(modulePath, transport, wrapRequestTransport(transport.request, NO_ENDPOINT_DEFAULTS))) {
      installed += 1;
    }
  }

  if (installed === 0 || releasePleaseTransportPath.length === 0) {
    throw new Error("pinned release-please request transport is unavailable");
  }

  // Fail closed if the instance release-please itself resolves is not the one
  // that was replaced: a retry that silently does not apply is how this failure
  // mode comes back.
  if (require(releasePleaseTransportPath)?.request?.[TRANSPORT_RETRY_MARKER] !== true) {
    throw new Error("pinned release-please request transport could not be wrapped");
  }
}

// @octokit/request publishes its CommonJS exports through a getter-only interop
// object (`__toCommonJS`), so `exports.request = ...` throws in a module and is
// silently discarded in a script. Replacing the cached module's exports object
// is the one seam that holds: every later `require("@octokit/request")` reads
// `module.exports` from the module cache, including the copy @octokit/graphql
// captures when it loads and the copy @octokit/core reads when it builds each
// Octokit instance.
function replaceCachedExports(modulePath, transport, wrappedRequest) {
  const cachedModule = require.cache[modulePath];
  if (cachedModule === undefined || cachedModule === null) {
    return false;
  }

  const wrappedExports = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(transport))) {
    if (key === "request") {
      continue;
    }
    Object.defineProperty(wrappedExports, key, descriptor);
  }
  Object.defineProperty(wrappedExports, "request", {
    value: wrappedRequest,
    enumerable: true,
    configurable: true,
    writable: true,
  });

  cachedModule.exports = wrappedExports;
  return true;
}

function requiredEnvironment(name) {
  const value = process.env[name] ?? "";
  if (value.length === 0) {
    throw new SafeInvocationError(`missing ${name}`);
  }
  if (value.includes("\n") || value.includes("\r")) {
    throw new SafeInvocationError(`invalid ${name}`);
  }
  return value;
}

function buildReleasePleaseArgs() {
  const releasePleaseArgs = [
    "release-pr",
    "--token",
    requiredEnvironment("RELEASE_PLEASE_TOKEN"),
    "--repo-url",
    requiredEnvironment("RELEASE_PLEASE_REPO_URL"),
    "--target-branch",
    requiredEnvironment("RELEASE_PLEASE_TARGET_BRANCH"),
    "--config-file",
    requiredEnvironment("RELEASE_PLEASE_CONFIG_FILE"),
    "--manifest-file",
    requiredEnvironment("RELEASE_PLEASE_MANIFEST_FILE"),
    "--draft-pull-request",
  ];

  const releaseAs = process.env.RELEASE_PLEASE_RELEASE_AS ?? "";
  if (releaseAs.includes("\n") || releaseAs.includes("\r")) {
    throw new SafeInvocationError("invalid RELEASE_PLEASE_RELEASE_AS");
  }
  if (releaseAs.length > 0) {
    releasePleaseArgs.push("--release-as", releaseAs);
  }

  return releasePleaseArgs;
}

// release-please vendors its commit transport at build/src/util/code-suggester
// as of 17.11 instead of depending on the standalone `code-suggester` package.
// Both release-please call sites read `createPullRequest` off that module object
// at call time, so patching the resolved module instance enforces the
// automated-commit policy for the vendored transport too.
function resolveCommitTransport(packageRoot) {
  let transportModule;
  try {
    transportModule = require.resolve(`${packageRoot}/build/src/util/code-suggester/index.js`);
  } catch {
    throw new SafeInvocationError("pinned release-please commit transport is unavailable");
  }

  const transport = require(transportModule);
  if (typeof transport?.createPullRequest !== "function") {
    throw new SafeInvocationError("pinned release-please commit transport is unavailable");
  }
  return transport;
}

function installAutomatedCommitPolicy(packageRoot) {
  const codeSuggester = resolveCommitTransport(packageRoot);

  const createPullRequest = codeSuggester.createPullRequest;
  codeSuggester.createPullRequest = async (octokit, changes, options) => {
    if (typeof options?.message !== "string" || options.message.length === 0) {
      throw new SafeInvocationError("pinned release-please commit message is unavailable");
    }

    const message = options.message.includes("[skip ci]") ? options.message : `${options.message}\n\n[skip ci]`;
    return createPullRequest(octokit, changes, { ...options, message });
  };
}

const launcherArgs = process.argv.slice(2);
if (launcherArgs.length !== 0) {
  fail("environment-only launcher does not accept arguments");
} else {
  try {
    const releasePleaseArgs = buildReleasePleaseArgs();

    const releasePleasePackageRoot = requiredEnvironment("RELEASE_PLEASE_PACKAGE_ROOT");
    const releasePleaseModule = requiredEnvironment("RELEASE_PLEASE_CLI_MODULE");
    if (!fs.existsSync(releasePleasePackageRoot)) {
      throw new SafeInvocationError("pinned release-please package is unavailable");
    }
    if (!fs.existsSync(releasePleaseModule)) {
      throw new SafeInvocationError("pinned release-please module is unavailable");
    }

    // The request-level retry must be installed before release-please, Octokit
    // or @octokit/graphql load: @octokit/graphql captures the request transport
    // when it loads, and release-please walks history through that captured
    // client. Installing it afterwards would retry nothing.
    installTransientRequestRetry(releasePleasePackageRoot, releasePleaseModule);
    installAutomatedCommitPolicy(releasePleasePackageRoot);
    const { parser } = require(releasePleaseModule);
    if (typeof parser?.parseAsync !== "function") {
      throw new SafeInvocationError("pinned release-please parser is unavailable");
    }

    await parser.parseAsync(releasePleaseArgs);
  } catch (error) {
    fail(failureMessage(error));
  }
}
