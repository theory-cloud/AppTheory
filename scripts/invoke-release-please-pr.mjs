#!/usr/bin/env node
// Purpose: invoke release-please with its credential held in memory, never in npm or OS process arguments.

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

class SafeInvocationError extends Error {}

function fail(message) {
  console.error(`release-please-pr: FAIL (${message})`);
  process.exitCode = 1;
}

// Only a status number, an error code, and an error class name are ever
// reported: a transport error's message, headers and request body can carry the
// credential.
function failureMessage(error) {
  if (error instanceof SafeInvocationError) {
    return error.message;
  }

  const name = typeof error?.name === "string" && SAFE_ERROR_CODE.test(error.name) ? ` (${error.name})` : "";

  if (typeof error?.status === "number") {
    return `release-please invocation failed with GitHub status ${error.status}${name}`;
  }

  const code = typeof error?.code === "string" && SAFE_ERROR_CODE.test(error.code) ? error.code : "";
  if (code.length > 0) {
    return `release-please invocation failed with transport error ${code}${name}`;
  }

  return `release-please invocation failed${name}`;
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

function classifyRequest(args) {
  const [route, parameters] = args;
  const request = { method: "", url: "", query: "" };

  if (typeof route === "string") {
    const match = /^([A-Za-z]+)\s+(\S.*)$/.exec(route);
    if (match) {
      request.method = match[1].toUpperCase();
      request.url = match[2];
    } else {
      request.url = route;
    }
  } else if (route !== null && typeof route === "object") {
    if (typeof route.method === "string") {
      request.method = route.method.toUpperCase();
    }
    if (typeof route.url === "string") {
      request.url = route.url;
    }
    if (typeof route.query === "string") {
      request.query = route.query;
    }
  }

  if (parameters !== null && typeof parameters === "object") {
    if (typeof parameters.method === "string") {
      request.method = parameters.method.toUpperCase();
    }
    if (typeof parameters.url === "string") {
      request.url = parameters.url;
    }
    if (typeof parameters.query === "string") {
      request.query = parameters.query;
    }
  }

  return request;
}

// A request may be replayed only when replaying it cannot duplicate an effect.
// release-please's branch walk, pull request sweep and commit-file paging are
// GraphQL read documents and REST reads; its writes (branch refs, pull
// requests, labels, commits) stay single-attempt so a 5xx that did reach GitHub
// still fails the lane instead of being applied twice.
function describeReplayableRequest(args) {
  const request = classifyRequest(args);

  if (request.query.length > 0) {
    const document = request.query.replace(GRAPHQL_LEADING_TRIVIA, "");
    if (GRAPHQL_WRITE.test(document)) {
      return null;
    }
    return { label: "GraphQL request" };
  }

  if (request.method === "GET" || request.method === "HEAD") {
    const target = request.url.length > 0 ? `${request.method} ${request.url}` : request.method;
    return { label: target };
  }

  return null;
}

function transientReason(error) {
  if (error === null || typeof error !== "object") {
    return null;
  }

  if (typeof error.status === "number") {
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

async function requestWithTransientRetry(originalRequest, args, target) {
  let delay = TRANSPORT_RETRY_BASE_DELAY_MS;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await originalRequest(...args);
    } catch (error) {
      const reason = transientReason(error);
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

function wrapRequestTransport(originalRequest) {
  const wrappedRequest = (...args) => {
    const target = describeReplayableRequest(args);
    if (target === null) {
      return Promise.resolve().then(() => originalRequest(...args));
    }
    return requestWithTransientRetry(originalRequest, args, target);
  };

  // release-please reaches this transport through three shapes, so the wrapper
  // keeps all of them: `request(...)` directly, the `.defaults(...)` request
  // @octokit/core assigns to every Octokit instance, and the
  // `.endpoint.DEFAULTS` the GraphQL client reads for its base URL.
  wrappedRequest.defaults = (defaults) => wrapRequestTransport(originalRequest.defaults(defaults));
  wrappedRequest.endpoint = originalRequest.endpoint;
  Object.defineProperty(wrappedRequest, TRANSPORT_RETRY_MARKER, { value: true });

  return wrappedRequest;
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
    if (replaceCachedExports(modulePath, transport, wrapRequestTransport(transport.request))) {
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
