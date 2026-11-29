#!/usr/bin/env node
// Purpose: prove the release-please launcher retries a transient GitHub 5xx (and
// a network timeout) at the request level, so one bad history page retries that
// page instead of failing the whole multi-page walk, and prove a real error is
// never retried.
//
// The release lanes walk the target branch through GraphQL ten commits at a
// time. A 300-commit promotion needs ~33 clean pages, and release-please
// 17.11.2 only retries `err.status === 502`, so a single 503/504 on any page
// fails the lane (`scripts/run-release-please-pr.sh` then finds no release pull
// request because none was ever created).
//
// This test never touches the network. It builds a fake pinned release-please
// package whose transport is a programmable stand-in for @octokit/request, then
// runs the real `scripts/invoke-release-please-pr.mjs` launcher against it. The
// fakes mirror the pinned implementation's shape where the retry has to hold:
//
//   * @octokit/graphql captures `@octokit/request`'s `request` export at module
//     load time and builds its default `graphql` export from it, and
//     release-please builds its own `graphql` from that module-level export
//     (`build/src/github-api.js` create -> `graphql_1.graphql.defaults`).
//     So the retry patch must be installed before any of those modules load,
//     and the fake fails if it is not.
//   * release-please calls the transport once per history page, so a retried
//     page must be the identical request.
//   * The launcher must never log the credential or a request body.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const launcher = path.join(repoRoot, "scripts", "invoke-release-please-pr.mjs");

const TOKEN_SENTINEL = "ghs_release_please_transient_retry_token";
const BODY_SENTINEL = "GRAPHQL_BODY_SENTINEL_MUST_NOT_BE_LOGGED";

// The blob SHAs the config read and the manifest read resolve to. Pinned
// release-please loads both concurrently, they share one route template, and the
// SHA is the only thing that tells them apart -- which is exactly the page
// identity the budget has to key on.
const CONFIG_BLOB_SHA = "1111111111111111111111111111111111111111";
const MANIFEST_BLOB_SHA = "2222222222222222222222222222222222222222";

const failures = [];
function check(condition, message) {
  if (!condition) {
    failures.push(message);
  }
}

function writeFile(root, relativePath, contents) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

const FAKE_OCTOKIT_REQUEST = String.raw`
// Fake @octokit/request. Mirrors the surface release-please and the launcher's
// retry wrapper depend on: request.defaults(), request.endpoint.DEFAULTS, and a
// single-object call shape for GraphQL. Failure plans are injected per attempt
// so a test can fail one page and let the retry succeed.
const fs = require("node:fs");

const DEFAULTS = { baseUrl: "https://api.github.com", method: "GET", url: "/" };
const state = { attempts: 0, calls: [] };
const reportPath = process.env.FAKE_TRANSPORT_REPORT || "";

function writeReport() {
  if (!reportPath) {
    return;
  }
  try {
    fs.writeFileSync(reportPath, JSON.stringify(state));
  } catch (error) {
    // The report is test scaffolding; never mask the launcher's own result.
  }
}
process.on("exit", writeReport);

function failurePlan() {
  try {
    return JSON.parse(process.env.FAKE_TRANSPORT_FAILURES || "[]");
  } catch (error) {
    return [];
  }
}

// A route-scoped failure plan, keyed by the call's own identity, for the shapes
// pinned release-please issues two of at once. A positional plan cannot express
// that: two concurrent reads do not have a stable order.
function routeFailurePlan() {
  try {
    return JSON.parse(process.env.FAKE_TRANSPORT_ROUTE_FAILURES || "{}");
  } catch (error) {
    return {};
  }
}

const routeAttempts = {};

function routeKeyOf(options) {
  if (typeof options.file_sha === "string" && options.file_sha.length > 0) {
    return "blob:" + options.file_sha;
  }
  return "";
}

function routeFailure(options) {
  const key = routeKeyOf(options);
  if (key.length === 0) {
    return null;
  }
  const spec = routeFailurePlan()[key];
  if (spec === undefined || spec === null || typeof spec.status !== "number") {
    return null;
  }
  const seen = (routeAttempts[key] || 0) + 1;
  routeAttempts[key] = seen;
  if (seen > (typeof spec.attempts === "number" ? spec.attempts : 0)) {
    return null;
  }
  const error = new Error("blob backend timeout");
  error.status = spec.status;
  error.name = "HttpError";
  return error;
}

function normalize(defaults, route, parameters) {
  const merged = Object.assign({}, defaults);
  if (typeof route === "string") {
    const match = route.match(/^([A-Za-z]+)\s+(\S.*)$/);
    if (match) {
      merged.method = match[1].toUpperCase();
      merged.url = match[2];
    } else {
      merged.url = route;
    }
  } else if (route && typeof route === "object") {
    Object.assign(merged, route);
  }
  if (parameters && typeof parameters === "object") {
    Object.assign(merged, parameters);
  }
  return merged;
}

function createRequest(defaults) {
  const request = async (route, parameters) => {
    const options = normalize(defaults, route, parameters);
    state.attempts += 1;
    state.calls.push({
      attempt: state.attempts,
      method: options.method,
      url: options.url,
      graphql: typeof options.query === "string",
      variables: options.variables || null,
    });

    const plan = failurePlan();
    const failure = plan[state.attempts - 1];
    const routeFailureError = routeFailure(options);
    if (routeFailureError !== null) {
      throw routeFailureError;
    }
    if (failure && failure.name) {
      const error = new Error(failure.message || "fixture failure");
      error.name = failure.name;
      if (typeof failure.status === "number") {
        error.status = failure.status;
      }
      throw error;
    }
    if (failure && failure.code) {
      const error = new Error("request to " + options.url + " failed, reason: " + failure.code);
      error.code = failure.code;
      throw error;
    }
    if (failure && failure.status) {
      const error = new Error(failure.message || "server error while executing GraphQL query");
      error.status = failure.status;
      error.name = "HttpError";
      if (failure.resolvedRequest) {
        // A transport error carries the request that produced it after every
        // default was merged. The header and body sentinels prove the launcher
        // reads the method and path only.
        error.request = {
          method: failure.resolvedRequest.method,
          url: failure.resolvedRequest.url,
          headers: { authorization: "token " + process.env.FAKE_TRANSPORT_TOKEN_SENTINEL },
          body: process.env.FAKE_TRANSPORT_BODY_SENTINEL,
        };
      }
      throw error;
    }

    return {
      status: 200,
      headers: {},
      url: options.url,
      data: { data: { repository: { ref: { target: { history: { nodes: [] } } } } } },
    };
  };
  request.defaults = (newDefaults) => createRequest(Object.assign({}, defaults, newDefaults));
  request.endpoint = { DEFAULTS };
  return request;
}

const requestInstance = createRequest({});
const transportExport = {};
Object.defineProperty(transportExport, "request", {
  get: () => requestInstance,
  enumerable: true,
  configurable: false,
});
module.exports = transportExport;
`;

const FAKE_OCTOKIT_GRAPHQL = String.raw`
// Fake @octokit/graphql. The real package builds its default "graphql" export
// from the @octokit/request module's export at load time, and release-please
// builds the transport it walks history with from that module-level export
// (build/src/github-api.js: graphql_1.graphql.defaults({...})). A launcher that
// patches the request transport after this module loads therefore retries
// nothing on the history walk, and this fake reproduces exactly that.
const { request: moduleRequest } = require("@octokit/request");

function graphqlCall(requestFn, query, options) {
  if (!requestFn.endpoint || !requestFn.endpoint.DEFAULTS) {
    throw new Error("graphql transport endpoint is unavailable");
  }
  const parsed = typeof query === "string" ? Object.assign({ query }, options) : query;
  const requestOptions = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (["query", "headers", "method", "url", "baseUrl"].includes(key)) {
      requestOptions[key] = value;
    } else {
      if (!requestOptions.variables) {
        requestOptions.variables = {};
      }
      requestOptions.variables[key] = value;
    }
  }
  return requestFn(requestOptions).then((response) => response.data.data);
}

function withDefaults(requestFn, newDefaults) {
  const newRequest = requestFn.defaults(newDefaults);
  const newApi = (query, options) => graphqlCall(newRequest, query, options);
  return Object.assign(newApi, {
    defaults: withDefaults.bind(null, newRequest),
    endpoint: newRequest.endpoint,
  });
}

module.exports = { graphql: withDefaults(moduleRequest, { method: "POST", url: "/graphql" }) };
`;

const FAKE_RELEASE_PLEASE_PARSER = String.raw`
// Fake pinned release-please parser. It reproduces the transport shape the real
// implementation uses for the generated release pull request: a module-level
// graphql client authenticated with the in-memory token, one GraphQL request per
// page of target-branch history, then a commit through the vendored
// code-suggester transport.
const { graphql } = require("@octokit/graphql");
const { request } = require("@octokit/request");
const restEndpoints = require("@octokit/rest").endpoints;
const codeSuggester = require("../util/code-suggester");

const PAGES = Number.parseInt(process.env.FAKE_TRANSPORT_PAGES || "4", 10);
const SPECIAL = JSON.parse(process.env.FAKE_TRANSPORT_SPECIAL || "{}");

// The blob SHAs the config and manifest reads resolve to, injected by the test.
const CONFIG_BLOB_SHA = process.env.FAKE_TRANSPORT_CONFIG_BLOB || "";
const MANIFEST_BLOB_SHA = process.env.FAKE_TRANSPORT_MANIFEST_BLOB || "";

const QUERY =
  "query($cursor:String!){ repository(owner:$owner,name:$repo){ ref(qualifiedName:$targetBranch){ target { ... on Commit { history(first:$num, after:$cursor){ nodes { oid } } } } } } } /* " +
  process.env.FAKE_TRANSPORT_BODY_SENTINEL +
  " */";
const MUTATION =
  "mutation($id:ID!){ addLabelsToLabelable(input:{labelableId:$id, labelIds:[]}) { clientMutationId } } /* " +
  process.env.FAKE_TRANSPORT_BODY_SENTINEL +
  " */";

// release-please's own GraphQL retry loop (build/src/github.js:62-99,
// build/src/github-api.js:32-70): six attempts, 502 only, halving the batch
// size on the way, then rethrow. The fake models it so the test can count the
// COMBINED wire budget for a sustained 502, which is what the lane actually
// pays: a launcher that also retries 502 multiplies the two budgets.
async function graphqlRequest(call, options) {
  let maxRetries = 5;
  let variables = { ...options };
  for (;;) {
    try {
      return await call(variables);
    } catch (error) {
      if (error.status !== 502) {
        throw error;
      }
      if (maxRetries === 0) {
        throw error;
      }
      if (typeof variables.num === "number") {
        if (maxRetries === 1) {
          variables.num = 1;
        } else {
          const nextNum = Math.floor(variables.num / 2);
          if (nextNum >= 1) {
            variables.num = nextNum;
          }
        }
      }
      maxRetries -= 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
}

exports.parser = {
  parseAsync: async (args) => {
    const tokenIndex = args.indexOf("--token");
    const token = tokenIndex >= 0 ? args[tokenIndex + 1] : "";
    const api = graphql.defaults({
      headers: {
        authorization: "token " + token,
        "content-type": "application/vnd.github.v3+json",
      },
    });
    // The REST surface release-please uses goes through an Octokit instance's
    // defaults-returned request, exactly like @octokit/core builds its own.
    const rest = request.defaults({
      baseUrl: "https://api.github.com",
      headers: { authorization: "token " + token },
    });

    let cursor = "";
    for (let page = 1; page <= PAGES; page += 1) {
      if (SPECIAL.mutationAtPage === page) {
        await api(MUTATION, { id: "PR_kwDOtest" });
      } else if (SPECIAL.restGetAtPage === page) {
        await rest("GET /repos/{owner}/{repo}/commits/{ref}", {
          owner: "theory-cloud",
          repo: "AppTheory",
          ref: "f64c8674",
        });
      } else if (SPECIAL.parallelBlobAtPage === page) {
        // Pinned release-please loads the shipped config and the manifest
        // concurrently (build/src/manifest.js fromManifest: Promise.all), and each
        // read fetches its blob through octokit.git.getBlob. An outage of the blob
        // service therefore answers both reads at once, and they differ only in
        // the blob SHA inside the shared route template.
        await Promise.all(
          [CONFIG_BLOB_SHA, MANIFEST_BLOB_SHA].map((file_sha) =>
            restEndpoints(rest).git.getBlob({
              owner: "theory-cloud",
              repo: "AppTheory",
              file_sha,
            }),
          ),
        );
      } else if (SPECIAL.opaqueGetAtPage === page) {
        // No method and no URL anywhere in the call: neither the defaults nor
        // the arguments classify it, so only the error's resolved request can.
        await rest({ owner: "theory-cloud", repo: "AppTheory" });
      } else if (SPECIAL.restEndpointGetAtPage === page) {
        // A real Octokit endpoint method: method and URL come from the defaults
        // the method was built with, and the call passes only owner/repo.
        await restEndpoints(rest).repos.get({ owner: "theory-cloud", repo: "AppTheory" });
      } else if (SPECIAL.restEndpointWriteAtPage === page) {
        await restEndpoints(rest).issues.addLabels({
          owner: "theory-cloud",
          repo: "AppTheory",
          issue_number: 1,
          labels: ["autorelease: pending"],
        });
      } else if (SPECIAL.restPostAtPage === page) {
        await rest("POST /repos/{owner}/{repo}/pulls", {
          owner: "theory-cloud",
          repo: "AppTheory",
          title: "fix(premain): release 7.6.0-rc",
        });
      } else {
        await graphqlRequest(
          (variables) => api(QUERY, variables),
          {
            cursor,
            num: 10,
            owner: "theory-cloud",
            repo: "AppTheory",
            targetBranch: process.env.RELEASE_PLEASE_TARGET_BRANCH || "premain",
          },
        );
      }
      cursor = "cursor-" + page;
    }

    await codeSuggester.createPullRequest(null, [], { message: "fix(premain): release 7.6.0-rc" });
    console.log("fake-release-please: history walk completed over " + PAGES + " page(s)");
  },
};
`;

const FAKE_OCTOKIT_REST = String.raw`
// Fake @octokit/rest. The real package takes its endpoint methods from
// @octokit/plugin-rest-endpoint-methods, which binds each one as
// \`octokit.request.defaults({method, url})\` and then calls it with only the route
// parameters (plugin-rest-endpoint-methods/dist-node/index.js:2159-2168). The
// method and URL are therefore never in the call-time arguments -- the shape
// release-please's own \`GitHubApi.defaultBranch\` (\`octokit.repos.get({owner,
// repo})\`) uses, and the shape a call-time-only classifier silently misses.
const { request } = require("@octokit/request");

function endpointMethod(requestFn, endpointDefaults) {
  const bound = requestFn.defaults(endpointDefaults);
  return (parameters) => {
    // The fake must stay this restrictive: an endpoint method that handed the
    // method or URL to the call would pass a classifier that cannot merge
    // defaults, which is the bug this test exists to catch.
    if (parameters !== null && typeof parameters === "object" && (parameters.method || parameters.url)) {
      throw new Error("fake endpoint method must not pass method or url at call time");
    }
    return parameters === undefined ? bound() : bound(parameters);
  };
}

exports.endpoints = (requestFn) => ({
  repos: {
    get: endpointMethod(requestFn, { method: "GET", url: "/repos/{owner}/{repo}" }),
  },
  // Pinned release-please reads the shipped config and the manifest through
  // octokit.git.getBlob (@google-automations/git-file-utils fetchContents), so
  // the blob SHA is the only thing that separates those two reads: they share
  // this one route template.
  git: {
    getBlob: endpointMethod(requestFn, { method: "GET", url: "/repos/{owner}/{repo}/git/blobs/{file_sha}" }),
  },
  issues: {
    addLabels: endpointMethod(requestFn, {
      method: "POST",
      url: "/repos/{owner}/{repo}/issues/{issue_number}/labels",
    }),
  },
});
`;

const FAKE_CODE_SUGGESTER = String.raw`
// Mirrors release-please's vendored commit transport, which the launcher patches
// with the automated-commit policy. The fake proves the patch is still applied.
exports.createPullRequest = async (_octokit, _changes, options) => {
  if (typeof options?.message !== "string" || !options.message.endsWith("\n\n[skip ci]")) {
    throw new Error("release-please commit did not suppress redundant pull_request CI");
  }
};
`;

function stageFakePackage() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apptheory-release-please-retry."));
  const packageRoot = path.join(root, "node_modules", "release-please");
  const cliModule = path.join(packageRoot, "build", "src", "bin", "release-please.js");

  writeFile(root, "node_modules/release-please/package.json", JSON.stringify({ name: "release-please", version: "0.0.0-fake" }));
  writeFile(root, "node_modules/@octokit/request/index.js", FAKE_OCTOKIT_REQUEST);
  writeFile(root, "node_modules/@octokit/request/package.json", JSON.stringify({ name: "@octokit/request", version: "0.0.0-fake" }));
  writeFile(root, "node_modules/@octokit/graphql/index.js", FAKE_OCTOKIT_GRAPHQL);
  writeFile(root, "node_modules/@octokit/graphql/package.json", JSON.stringify({ name: "@octokit/graphql", version: "0.0.0-fake" }));
  writeFile(root, "node_modules/@octokit/rest/index.js", FAKE_OCTOKIT_REST);
  writeFile(root, "node_modules/@octokit/rest/package.json", JSON.stringify({ name: "@octokit/rest", version: "0.0.0-fake" }));
  writeFile(root, "node_modules/release-please/build/src/bin/release-please.js", FAKE_RELEASE_PLEASE_PARSER);
  writeFile(root, "node_modules/release-please/build/src/util/code-suggester/index.js", FAKE_CODE_SUGGESTER);

  return { root, packageRoot, cliModule };
}

function runLauncher(staged, { failures: plan, pages, routeFailures, ...special }) {
  const reportPath = path.join(staged.root, "transport-report.json");
  fs.rmSync(reportPath, { force: true });

  const result = spawnSync(process.execPath, [launcher], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      RELEASE_PLEASE_TOKEN: TOKEN_SENTINEL,
      RELEASE_PLEASE_REPO_URL: "theory-cloud/AppTheory",
      RELEASE_PLEASE_TARGET_BRANCH: "premain",
      RELEASE_PLEASE_CONFIG_FILE: "release-please-config.premain.json",
      RELEASE_PLEASE_MANIFEST_FILE: ".release-please-manifest.premain.json",
      RELEASE_PLEASE_PACKAGE_ROOT: staged.packageRoot,
      RELEASE_PLEASE_CLI_MODULE: staged.cliModule,
      FAKE_TRANSPORT_FAILURES: JSON.stringify(plan ?? []),
      FAKE_TRANSPORT_ROUTE_FAILURES: JSON.stringify(routeFailures ?? {}),
      FAKE_TRANSPORT_CONFIG_BLOB: CONFIG_BLOB_SHA,
      FAKE_TRANSPORT_MANIFEST_BLOB: MANIFEST_BLOB_SHA,
      FAKE_TRANSPORT_PAGES: String(pages ?? 4),
      FAKE_TRANSPORT_SPECIAL: JSON.stringify(special ?? {}),
      FAKE_TRANSPORT_BODY_SENTINEL: BODY_SENTINEL,
      FAKE_TRANSPORT_TOKEN_SENTINEL: TOKEN_SENTINEL,
      FAKE_TRANSPORT_REPORT: reportPath,
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
    },
  });

  let report = { attempts: 0, calls: [] };
  if (fs.existsSync(reportPath)) {
    report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { status: result.status, output, report };
}

function requireSilentTransport(run, scenario) {
  check(!run.output.includes(TOKEN_SENTINEL), `${scenario}: the credential reached the log`);
  check(!run.output.includes(BODY_SENTINEL), `${scenario}: a request body reached the log`);
}

function main() {
  const staged = stageFakePackage();

  // 1. A 504 on the third history page retries that page, and the walk finishes.
  //    This is the release-lane failure that blocked the 7.6.0 RC generation.
  const transient504 = runLauncher(staged, { failures: [null, null, { status: 504, message: "Unicorn! This is not the page you are looking for" }], pages: 4 });
  check(transient504.status === 0, `graphql 504 retry: launcher exited ${transient504.status}\n${transient504.output}`);
  check(transient504.report.attempts === 5, `graphql 504 retry: expected 5 transport attempts (4 pages + 1 retry), saw ${transient504.report.attempts}`);
  check(transient504.output.includes("history walk completed"), "graphql 504 retry: the history walk did not complete");
  const failedPage = transient504.report.calls[2];
  const retriedPage = transient504.report.calls[3];
  check(
    JSON.stringify(failedPage?.variables) === JSON.stringify(retriedPage?.variables),
    `graphql 504 retry: the retry did not replay the failed page (${JSON.stringify(failedPage?.variables)} vs ${JSON.stringify(retriedPage?.variables)})`,
  );
  check(/release-please-pr: retrying GraphQL request after status 504 \(attempt 1\/5\)/.test(transient504.output), `graphql 504 retry: missing the 504 retry log line\n${transient504.output}`);
  requireSilentTransport(transient504, "graphql 504 retry");

  // 2. 503 is transient too, and a network timeout with no status is the
  //    "no GraphQL response" case the lane also has to survive.
  const transient503 = runLauncher(staged, { failures: [null, { status: 503 }], pages: 3 });
  check(transient503.status === 0, `graphql 503 retry: launcher exited ${transient503.status}\n${transient503.output}`);
  check(transient503.report.attempts === 4, `graphql 503 retry: expected 4 transport attempts (3 pages + 1 retry), saw ${transient503.report.attempts}`);

  const transientTimeout = runLauncher(staged, { failures: [null, { code: "ETIMEDOUT" }], pages: 3 });
  check(transientTimeout.status === 0, `graphql timeout retry: launcher exited ${transientTimeout.status}\n${transientTimeout.output}`);
  check(transientTimeout.report.attempts === 4, `graphql timeout retry: expected 4 transport attempts (3 pages + 1 retry), saw ${transientTimeout.report.attempts}`);
  check(/release-please-pr: retrying GraphQL request after network error ETIMEDOUT \(attempt 1\/5\)/.test(transientTimeout.output), `graphql timeout retry: missing the timeout retry log line\n${transientTimeout.output}`);

  // 3. Real errors are never retried: the first failure fails the run at once.
  for (const status of [401, 403, 404, 422]) {
    const fatal = runLauncher(staged, { failures: [{ status }], pages: 4 });
    check(fatal.status !== 0, `graphql ${status}: launcher exited 0 for a fatal status`);
    check(fatal.report.attempts === 1, `graphql ${status}: expected exactly 1 transport attempt, saw ${fatal.report.attempts}`);
    check(!/release-please-pr: retrying/.test(fatal.output), `graphql ${status}: a fatal status was retried\n${fatal.output}`);
    check(fatal.output.includes(String(status)), `graphql ${status}: the real error message was not surfaced\n${fatal.output}`);
    requireSilentTransport(fatal, `graphql ${status}`);
  }

  // 4. Retries are bounded: a page that stays unavailable fails the run after
  //    the attempt budget instead of retrying forever.
  const exhausted = runLauncher(staged, { failures: Array.from({ length: 12 }, () => ({ status: 504 })), pages: 4 });
  check(exhausted.status !== 0, "graphql 504 exhaustion: launcher exited 0 while the transport never succeeded");
  check(exhausted.report.attempts === 5, `graphql 504 exhaustion: expected the 5-attempt budget, saw ${exhausted.report.attempts}`);

  // 5. A GraphQL mutation is never retried, even on a transient status: retrying
  //    a write would duplicate its effect.
  const mutation = runLauncher(staged, { failures: [null, { status: 504 }], pages: 3, mutationAtPage: 2 });
  check(mutation.status !== 0, "graphql mutation: launcher exited 0 for a failed mutation");

  // 6. REST reads are retried on the same policy; REST writes are not.
  const restRead = runLauncher(staged, { failures: [null, { status: 504 }], pages: 3, restGetAtPage: 2 });
  check(restRead.status === 0, `rest GET retry: launcher exited ${restRead.status}\n${restRead.output}`);
  check(/release-please-pr: retrying GET \/repos\/\{owner\}\/\{repo\}\/commits\/\{ref\}/.test(restRead.output), `rest GET retry: missing the request retry log line\n${restRead.output}`);

  const restWrite = runLauncher(staged, { failures: [{ status: 504 }], pages: 1, restPostAtPage: 1 });
  check(restWrite.status !== 0, "rest POST: launcher exited 0 for a failed write");
  check(restWrite.report.attempts === 1, `rest POST: a write was retried (${restWrite.report.attempts} attempts)`);

  // 7. Octokit endpoint methods retry their reads. release-please reads the
  //    repository's default branch before it walks history (`GitHubApi.
  //    defaultBranch` -> `octokit.repos.get({owner, repo})`), and the endpoint
  //    method carries its method and URL in the defaults it was built with, not
  //    in the call. A one-off 504 there used to abort both lanes before any
  //    history page was fetched, so the classifier has to read the merged
  //    endpoint (@octokit/plugin-rest-endpoint-methods binds every method with
  //    `octokit.request.defaults({method, url})`).
  const endpointRead = runLauncher(staged, { failures: [null, { status: 504 }], pages: 3, restEndpointGetAtPage: 2 });
  check(endpointRead.status === 0, `endpoint GET retry: launcher exited ${endpointRead.status}\n${endpointRead.output}`);
  check(endpointRead.report.attempts === 4, `endpoint GET retry: expected 4 transport attempts (3 pages + 1 retry), saw ${endpointRead.report.attempts}`);
  check(
    /release-please-pr: retrying GET \/repos\/\{owner\}\/\{repo\} after status 504 \(attempt 1\/5\)/.test(endpointRead.output),
    `endpoint GET retry: missing the merged-endpoint retry log line\n${endpointRead.output}`,
  );
  check(
    JSON.stringify(endpointRead.report.calls[1]?.url) === JSON.stringify(endpointRead.report.calls[2]?.url),
    `endpoint GET retry: the retry did not replay the same endpoint (${JSON.stringify(endpointRead.report.calls[1]?.url)} vs ${JSON.stringify(endpointRead.report.calls[2]?.url)})`,
  );
  requireSilentTransport(endpointRead, "endpoint GET retry");

  //    An endpoint-method 404 is still a real answer: one attempt, no retry.
  const endpointReadFatal = runLauncher(staged, { failures: [null, { status: 404 }], pages: 3, restEndpointGetAtPage: 2 });
  check(endpointReadFatal.status !== 0, "endpoint GET 404: launcher exited 0 for a fatal status");
  check(endpointReadFatal.report.attempts === 2, `endpoint GET 404: expected 2 transport attempts, saw ${endpointReadFatal.report.attempts}`);

  //    An endpoint-method write stays single-attempt: merging defaults must not
  //    turn a POST into a replayable request.
  const endpointWrite = runLauncher(staged, { failures: [{ status: 504 }], pages: 1, restEndpointWriteAtPage: 1 });
  check(endpointWrite.status !== 0, "endpoint POST: launcher exited 0 for a failed write");
  check(endpointWrite.report.attempts === 1, `endpoint POST: a write was retried (${endpointWrite.report.attempts} attempts)`);
  check(!/release-please-pr: retrying/.test(endpointWrite.output), `endpoint POST: a write was retried\n${endpointWrite.output}`);

  // 7b. When no default and no argument names the method, the error's resolved
  //     request still proves the wire method: a GET is replayable, a POST is not.
  //     The sentinels in that request's headers and body must never reach the log.
  const opaqueRead = runLauncher(staged, {
    failures: [
      null,
      { status: 504, resolvedRequest: { method: "GET", url: "https://api.github.com/repos/theory-cloud/AppTheory" } },
    ],
    pages: 3,
    opaqueGetAtPage: 2,
  });
  check(opaqueRead.status === 0, `opaque GET retry: launcher exited ${opaqueRead.status}\n${opaqueRead.output}`);
  check(opaqueRead.report.attempts === 4, `opaque GET retry: expected 4 transport attempts (3 pages + 1 retry), saw ${opaqueRead.report.attempts}`);
  check(
    /release-please-pr: retrying GET \/repos\/theory-cloud\/AppTheory after status 504 \(attempt 1\/5\)/.test(opaqueRead.output),
    `opaque GET retry: the resolved request did not label the retry\n${opaqueRead.output}`,
  );
  requireSilentTransport(opaqueRead, "opaque GET retry");

  const opaqueWrite = runLauncher(staged, {
    failures: [{ status: 504, resolvedRequest: { method: "POST", url: "https://api.github.com/repos/theory-cloud/AppTheory/pulls" } }],
    pages: 1,
    opaqueGetAtPage: 1,
  });
  check(opaqueWrite.status !== 0, "opaque POST: launcher exited 0 for a failed write");
  check(opaqueWrite.report.attempts === 1, `opaque POST: a write was replayed (${opaqueWrite.report.attempts} attempts)`);
  check(!/release-please-pr: retrying/.test(opaqueWrite.output), `opaque POST: a write was retried\n${opaqueWrite.output}`);
  requireSilentTransport(opaqueWrite, "opaque POST");

  // 8. The per-page wire budget is the documented one. release-please retries a
  //    GraphQL 502 itself, six attempts per document, halving the page as it
  //    goes; a launcher that retried 502 as well made that 6 x 5 = 30 requests
  //    for a single history page. The launcher now owns 500/503/504/network and
  //    leaves a GraphQL 502 alone, so the ceiling for one page is six requests.
  const sustained502 = runLauncher(staged, { failures: [null, ...Array.from({ length: 40 }, () => ({ status: 502 }))], pages: 4 });
  check(sustained502.status !== 0, "sustained 502: launcher exited 0 while the page never succeeded");
  check(
    sustained502.report.attempts === 1 + 6,
    `sustained 502: expected 1 healthy page + release-please's own 6 GraphQL attempts = 7 wire requests, saw ${sustained502.report.attempts}`,
  );
  check(
    !/retrying GraphQL request after status 502/.test(sustained502.output),
    `sustained 502: the launcher retried a GraphQL 502 on top of release-please's own loop\n${sustained502.output}`,
  );
  check(
    sustained502.output.includes("502"),
    `sustained 502: the real status was not surfaced after the budget\n${sustained502.output}`,
  );

  const sustained504 = runLauncher(staged, { failures: [null, ...Array.from({ length: 40 }, () => ({ status: 504 }))], pages: 4 });
  check(sustained504.status !== 0, "sustained 504: launcher exited 0 while the page never succeeded");
  check(
    sustained504.report.attempts === 1 + 5,
    `sustained 504: expected 1 healthy page + the 5-attempt budget = 6 wire requests, saw ${sustained504.report.attempts}`,
  );

  //    A partial outage does not answer one status per page: it answers a mix. The
  //    two loops then took turns on the same page — every 502 restarted the
  //    launcher's budget and every 504 restarted release-please's — which measured
  //    twelve wire requests on a single cursor, twice the documented ceiling. The
  //    page budget is now shared by both loops, so a mixed page costs the six
  //    requests a uniform page costs.
  const mixedStatuses = [null];
  for (let index = 0; index < 40; index += 1) {
    mixedStatuses.push({ status: index % 2 === 0 ? 504 : 502 });
  }
  const mixed502And504 = runLauncher(staged, { failures: mixedStatuses, pages: 4 });
  check(mixed502And504.status !== 0, "mixed 502/504: launcher exited 0 while the page never succeeded");
  check(
    mixed502And504.report.attempts === 1 + 6,
    `mixed 502/504: expected 1 healthy page + the shared 6-request page budget = 7 wire requests, saw ${mixed502And504.report.attempts}`,
  );
  check(
    /page request budget of 6/.test(mixed502And504.output),
    `mixed 502/504: the lane did not say the shared page budget was spent\n${mixed502And504.output}`,
  );
  check(
    mixed502And504.output.includes("502"),
    `mixed 502/504: the real status was not surfaced after the budget\n${mixed502And504.output}`,
  );
  requireSilentTransport(mixed502And504, "mixed 502/504");

  //    A REST read keeps the launcher's 502 retry: release-please has no loop of
  //    its own there, so the five-attempt budget is the only recovery.
  const sustained502Rest = runLauncher(staged, { failures: [null, ...Array.from({ length: 40 }, () => ({ status: 502 }))], pages: 3, restGetAtPage: 2 });
  check(sustained502Rest.status !== 0, "sustained 502 on a REST read: launcher exited 0 while the read never succeeded");
  check(
    sustained502Rest.report.attempts === 1 + 5,
    `sustained 502 on a REST read: expected 1 page + the 5-attempt budget = 6 wire requests, saw ${sustained502Rest.report.attempts}`,
  );

  // 8b. One budget per logical page, not one per process. Pinned release-please
  //     loads the shipped config and the manifest concurrently
  //     (build/src/manifest.js fromManifest: Promise.all) and both reads fetch a
  //     blob through octokit.git.getBlob, whose endpoint path carries the blob
  //     SHA. A brief blob-service outage therefore answers both reads at once.
  //     Charging them to one six suppressed *both* fourth attempts, which failed
  //     a promotion the looser round-1 accounting recovered: each read keeps its
  //     own budget.
  const blobSharedOutage = {
    [`blob:${CONFIG_BLOB_SHA}`]: { status: 504, attempts: 3 },
    [`blob:${MANIFEST_BLOB_SHA}`]: { status: 504, attempts: 3 },
  };
  const parallelBlob = runLauncher(staged, {
    failures: [],
    pages: 4,
    parallelBlobAtPage: 2,
    routeFailures: blobSharedOutage,
  });
  check(
    parallelBlob.status === 0,
    `parallel blob 504: launcher exited ${parallelBlob.status} instead of recovering both concurrent reads\n${parallelBlob.output}`,
  );
  check(
    parallelBlob.report.attempts === 1 + 2 + 4 + 4,
    `parallel blob 504: expected 3 history pages plus two independent 3-failure + 1-success reads = 11 wire requests, saw ${parallelBlob.report.attempts}`,
  );
  check(
    parallelBlob.output.includes("history walk completed"),
    `parallel blob 504: the history walk did not complete\n${parallelBlob.output}`,
  );
  check(
    !/page request budget of 6/.test(parallelBlob.output),
    `parallel blob 504: two distinct concurrent reads were charged to one page budget\n${parallelBlob.output}`,
  );
  requireSilentTransport(parallelBlob, "parallel blob 504");

  //     The per-page key is not an escape from the ceiling: one read that never
  //     answers still fails the lane on its own bounded budget.
  const parallelBlobExhausted = runLauncher(staged, {
    failures: [],
    pages: 4,
    parallelBlobAtPage: 2,
    routeFailures: { [`blob:${CONFIG_BLOB_SHA}`]: { status: 504, attempts: 40 } },
  });
  check(
    parallelBlobExhausted.status !== 0,
    `parallel blob exhaustion: launcher exited 0 while one read never answered\n${parallelBlobExhausted.output}`,
  );
  check(
    parallelBlobExhausted.report.attempts === 1 + 1 + 5,
    `parallel blob exhaustion: expected 3 history pages + 1 good read + the 5-attempt budget for the failing read = 7 wire requests, saw ${parallelBlobExhausted.report.attempts}`,
  );
  check(
    /release-please-pr: retrying GET \/repos\/\{owner\}\/\{repo\}\/git\/blobs\/\{file_sha\} after status 504 \(attempt 1\/5\)/.test(
      parallelBlobExhausted.output,
    ),
    `parallel blob exhaustion: the blob read was not classified as its own replayable page\n${parallelBlobExhausted.output}`,
  );
  requireSilentTransport(parallelBlobExhausted, "parallel blob exhaustion");

  // 9. A failure reports the safe part of its message, not only an error class
  //    name. Fail-closed setup errors and GraphqlResponseError's own diagnostic
  //    are the only places an operator learns why the lane stopped.
  const graphqlResponseError = runLauncher(staged, {
    failures: [
      null,
      {
        name: "GraphqlResponseError",
        message:
          "Request failed due to following response errors: - Resource not accessible by integration (fixture GraphQL error detail)",
      },
    ],
    pages: 3,
  });
  check(graphqlResponseError.status !== 0, "GraphqlResponseError: launcher exited 0");
  check(
    graphqlResponseError.output.includes("Resource not accessible by integration"),
    `GraphqlResponseError: the safe message did not reach the log\n${graphqlResponseError.output}`,
  );
  check(
    /FAIL \(release-please invocation failed \(GraphqlResponseError\): Request failed due to following response errors/.test(
      graphqlResponseError.output,
    ),
    `GraphqlResponseError: the failure line lost its shape\n${graphqlResponseError.output}`,
  );
  check(
    graphqlResponseError.report.attempts === 2,
    `GraphqlResponseError: a response error was retried (${graphqlResponseError.report.attempts} attempts)`,
  );
  requireSilentTransport(graphqlResponseError, "GraphqlResponseError");

  //    Credential- and header-shaped text inside a message is redacted, never
  //    printed: the message is the one field a server or proxy controls.
  const credentialedFailure = runLauncher(staged, {
    failures: [
      null,
      {
        name: "GraphqlResponseError",
        message: `Request failed: Authorization: token ${TOKEN_SENTINEL} rejected; also ghs_abcdefghijklmnopqrstuvwx was refused`,
      },
    ],
    pages: 3,
  });
  check(credentialedFailure.status !== 0, "credential redaction: launcher exited 0");
  check(!credentialedFailure.output.includes(TOKEN_SENTINEL), `credential redaction: the credential reached the log\n${credentialedFailure.output}`);
  check(
    !credentialedFailure.output.includes("ghs_abcdefghijklmnopqrstuvwx"),
    `credential redaction: a token-shaped string reached the log\n${credentialedFailure.output}`,
  );
  check(credentialedFailure.output.includes("<redacted>"), `credential redaction: nothing was redacted\n${credentialedFailure.output}`);
  requireSilentTransport(credentialedFailure, "credential redaction");

  //    A fail-closed setup error says what is missing instead of only "(Error)".
  const requestModule = path.join(staged.root, "node_modules", "@octokit", "request", "index.js");
  const requestModuleDisabled = `${requestModule}.disabled`;
  fs.renameSync(requestModule, requestModuleDisabled);
  const failClosed = runLauncher(staged, { failures: [], pages: 1 });
  fs.renameSync(requestModuleDisabled, requestModule);

  check(failClosed.status !== 0, "fail-closed setup: launcher exited 0 without a request transport");
  check(
    failClosed.output.includes("pinned release-please request transport is unavailable"),
    `fail-closed setup: the setup error did not say what is missing\n${failClosed.output}`,
  );

  fs.rmSync(staged.root, { recursive: true, force: true });

  if (failures.length > 0) {
    for (const message of failures) {
      console.error(`release-please-transient-retry: FAIL (${message})`);
    }
    process.exitCode = 1;
    return;
  }
  console.log("release-please-transient-retry: PASS");
}

main();
