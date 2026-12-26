"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MICROVM_IMAGE_PRUNE_HANDLER_SOURCE = void 0;
/**
 * Self-contained Lambda handler for `AppTheoryMicrovmImage` version pruning.
 *
 * The handler source is embedded as a string constant so the construct can deploy
 * it as inline Lambda code from every jsii target (TypeScript, Python, Go) without
 * a bundling or asset step. It talks to the Lambda MicroVMs control plane
 * (`ListMicrovmImageVersions` / `DeleteMicrovmImageVersion` / `GetMicrovmImage`)
 * with raw SigV4-signed HTTPS requests and has no runtime dependencies beyond the
 * Node standard library and the platform `fetch` global.
 *
 * Request shapes below mirror the pinned `lambdamicrovms` AWS SDK (aws-sdk-go-v2
 * service model, smithy REST-JSON protocol; `request_snapshot` bindings of the
 * pinned module):
 *
 * - ListMicrovmImageVersions: GET /2025-09-09/microvm-images/{imageIdentifier}/versions
 *   with optional `maxResults` / `nextToken` query parameters; response body
 *   `{ "items": [...], "nextToken": "..." }`.
 * - DeleteMicrovmImageVersion: DELETE /2025-09-09/microvm-images/{imageIdentifier}/versions/{imageVersion}
 *   with an empty body; response body `{ "imageIdentifier": "...", "imageVersion": "...", "state": "..." }`.
 * - GetMicrovmImage: GET /2025-09-09/microvm-images/{imageIdentifier} with no
 *   query parameters; response body carries the parent image `state` field.
 *
 * The prune deletes versions and then waits for the PARENT image to reach a
 * stable state: `DeleteMicrovmImageVersion` is asynchronous with respect to the
 * parent image state, so the image leaves its stable state for several seconds
 * after the delete call returns. CloudFormation `DependsOn` only orders custom
 * resource completion, not the downstream image state settling, so an update
 * issued immediately after a delete is refused by the control plane
 * ("Cannot update MicroVM Image in its current state"). Waiting here makes the
 * `DependsOn` sufficient: the handler returns only once the parent image is
 * terminal and updatable again, or fails closed on a failed image state or on a
 * deadline. The state allowlists are taken from the pinned model's
 * `MicrovmImageState` enum (CREATING, CREATED, CREATE_FAILED, UPDATING, UPDATED,
 * UPDATE_FAILED, DELETING, DELETE_FAILED, DELETED): `CREATED` and `UPDATED` are
 * the terminal non-transitional updatable states, the `*_FAILED` states plus
 * `DELETED` are terminal and not updatable, `CREATING` / `UPDATING` / `DELETING`
 * are transitional, and any unrecognized state is treated as not yet settled.
 *
 * SigV4 signing name is `lambda` and the endpoint host is `lambda.{region}.amazonaws.com`,
 * both taken from the pinned SDK (service auth trait and endpoint ruleset).
 * Path parameters are escaped with the SDK's Amazon path-escape style (every byte
 * outside `A-Za-z0-9-._~` percent-encoded, including `/`). The SigV4 canonical URI is
 * the SDK's DOUBLE-encoded form: the signer re-escapes the already-escaped wire path
 * (`escapePath(uriPath, false)`), so `%3A` in the wire path becomes `%253A` in the
 * canonical request; the wire path sent to the service stays single-encoded.
 *
 * A 404 (`ResourceNotFoundException`) from the version list means the image does not
 * exist yet (fresh stack CREATE runs the prune before `AWS::Lambda::MicrovmImage` is
 * created) and is treated as nothing to prune. A 404 from `GetMicrovmImage` after
 * versions were deleted means the image vanished under the prune and fails the
 * deployment loudly; with nothing deleted there is nothing to settle and the run
 * succeeds.
 *
 * This module is internal to the CDK package and intentionally NOT exported from
 * `index.ts`, so it never appears in the jsii assembly or generated bindings. The
 * compiled `.js` is loaded directly by the construct and by the handler unit tests.
 *
 * @internal
 */
exports.MICROVM_IMAGE_PRUNE_HANDLER_SOURCE = `'use strict';

var crypto = require('node:crypto');

var SERVICE_NAME = 'lambda';
var API_PATH_PREFIX = '/2025-09-09/microvm-images';
// The live Lambda MicroVMs control plane caps ListMicrovmImageVersions
// maxResults at 50 and rejects larger values with HTTP 400. Stay at or
// below the cap; the handler already paginates via nextToken.
var MAX_RESULTS = 50;
var EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
// Settle-wait pacing is encoded behavior, not a deploy-time knob: the prune
// Lambda waits for the parent image to reach a terminal updatable state after
// deleting versions, polling every 2.5s and failing closed after 4 minutes. The
// construct's 5-minute Lambda timeout leaves margin for listing, deleting and
// the custom-resource round trip around that deadline.
var IMAGE_SETTLE_POLL_INTERVAL_MS = 2500;
var IMAGE_SETTLE_DEADLINE_MS = 240000;
// Pinned MicrovmImageState model enum: CREATING, CREATED, CREATE_FAILED,
// UPDATING, UPDATED, UPDATE_FAILED, DELETING, DELETE_FAILED, DELETED.
// Terminal non-transitional updatable states (UPDATED is live-verified as the
// resting state after an update):
var IMAGE_STABLE_STATES = { CREATED: true, UPDATED: true };
// Terminal states the image cannot be updated from: the *_FAILED states plus
// DELETED (the image is gone, so there is nothing left to update).
var IMAGE_FAILED_STATES = { CREATE_FAILED: true, UPDATE_FAILED: true, DELETE_FAILED: true, DELETED: true };

function log(message) {
  console.log('[microvm-image-prune] ' + message);
}

function requiredEnv(name) {
  var value = process.env[name];
  if (!value) {
    throw new Error('microvm-image-prune: missing required environment variable ' + name);
  }
  return value;
}

function resolveRegion() {
  var region = process.env.APPTHEORY_MICROVM_IMAGE_REGION || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (!region) {
    throw new Error('microvm-image-prune: unable to determine AWS region');
  }
  return region;
}

function credentials() {
  var accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  var secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('microvm-image-prune: AWS credentials are not available in the Lambda environment');
  }
  return {
    accessKeyId: accessKeyId,
    secretAccessKey: secretAccessKey,
    sessionToken: process.env.AWS_SESSION_TOKEN || ''
  };
}

function escapePathComponent(value) {
  // Mirrors the pinned SDK's Amazon path-escape style: every byte outside
  // A-Za-z0-9-._~ is percent-encoded (including '/'), uppercase hex.
  var out = '';
  for (var i = 0; i < value.length; i++) {
    var c = value.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 46 || c === 95 || c === 126) {
      out += value[i];
    } else {
      out += '%' + c.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

function canonicalUriPath(path) {
  // SigV4 canonical URI: the SDK signer re-escapes the already-escaped wire
  // path (httpbinding.EscapePath(uriPath, false)): '/' separators are left
  // as-is and every other byte outside A-Za-z0-9-._~ is percent-encoded, so
  // the '%' of an existing escape becomes '%25' (double-encoded). The wire
  // path is unchanged. The wire path is pure ASCII at this point, so a
  // per-code-unit pass is byte-accurate.
  var out = '';
  for (var i = 0; i < path.length; i++) {
    var c = path[i];
    if (c === '/') {
      out += c;
    } else {
      out += escapePathComponent(c);
    }
  }
  return out;
}

function escapeQuery(value) {
  // RFC 3986 percent-encoding for query names and values.
  var out = '';
  for (var i = 0; i < value.length; i++) {
    var c = value.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 46 || c === 95 || c === 126) {
      out += value[i];
    } else {
      out += '%' + c.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function iso8601Basic(date) {
  return date.toISOString().replace(/[:-]/g, '').replace(/\\.\\d{3}/g, '');
}

function canonicalQuery(query) {
  if (!query) {
    return '';
  }
  var keys = Object.keys(query).sort();
  var parts = [];
  for (var i = 0; i < keys.length; i++) {
    var key = escapeQuery(keys[i]);
    var value = query[keys[i]];
    parts.push(key + '=' + escapeQuery(value === undefined || value === null ? '' : String(value)));
  }
  return parts.join('&');
}

function canonicalRequest(method, path, queryString, headers, payloadHash) {
  var names = Object.keys(headers).sort();
  var canonicalHeaders = '';
  var signedHeaders = [];
  for (var i = 0; i < names.length; i++) {
    var name = names[i].toLowerCase();
    canonicalHeaders += name + ':' + String(headers[names[i]]).trim() + '\\n';
    signedHeaders.push(name);
  }
  return [method, path, queryString, canonicalHeaders, signedHeaders.join(';'), payloadHash].join('\\n');
}

function signV4(options) {
  var amzDate = iso8601Basic(options.now);
  var dateStamp = amzDate.slice(0, 8);
  var signingHeaders = {
    'host': options.host,
    'x-amz-content-sha256': options.payloadHash,
    'x-amz-date': amzDate
  };
  if (options.credentials.sessionToken) {
    signingHeaders['x-amz-security-token'] = options.credentials.sessionToken;
  }
  var queryString = canonicalQuery(options.query);
  var canonical = canonicalRequest(options.method, canonicalUriPath(options.path), queryString, signingHeaders, options.payloadHash);
  var scope = dateStamp + '/' + options.region + '/' + SERVICE_NAME + '/aws4_request';
  var stringToSign = 'AWS4-HMAC-SHA256\\n' + amzDate + '\\n' + scope + '\\n' + sha256Hex(canonical);
  var dateKey = hmacSha256('AWS4' + options.credentials.secretAccessKey, dateStamp);
  var regionKey = hmacSha256(dateKey, options.region);
  var serviceKey = hmacSha256(regionKey, SERVICE_NAME);
  var signingKey = hmacSha256(serviceKey, 'aws4_request');
  var signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');
  var signedHeaders = Object.keys(signingHeaders).sort().join(';');
  return {
    headers: Object.assign({}, signingHeaders, {
      authorization: 'AWS4-HMAC-SHA256 Credential=' + options.credentials.accessKeyId + '/' + scope +
        ', SignedHeaders=' + signedHeaders + ', Signature=' + signature
    }),
    queryString: queryString,
    canonicalRequest: canonical
  };
}

function buildUrl(host, path, queryString) {
  var url = 'https://' + host + path;
  if (queryString) {
    url += '?' + queryString;
  }
  return url;
}

async function microvmRequest(options) {
  // options: method, path, query, region, now, fetchImpl
  var host = 'lambda.' + options.region + '.amazonaws.com';
  var signed = signV4({
    method: options.method,
    path: options.path,
    query: options.query || {},
    host: host,
    region: options.region,
    now: options.now,
    payloadHash: EMPTY_SHA256,
    credentials: credentials()
  });
  var url = buildUrl(host, options.path, signed.queryString);
  var response = await options.fetchImpl(url, {
    method: options.method,
    headers: signed.headers
  });
  var bodyText = await response.text();
  var parsed = null;
  if (bodyText) {
    try {
      parsed = JSON.parse(bodyText);
    } catch (err) {
      parsed = null;
    }
  }
  if (!response.ok) {
    var error = new Error('microvm-image-prune: ' + options.method + ' ' + options.path + ' failed with HTTP ' + response.status + ': ' + bodyText);
    error.statusCode = response.status;
    throw error;
  }
  return parsed;
}

async function listMicrovmImageVersions(options) {
  // options: imageIdentifier, region, now, fetchImpl, nextToken, maxResults, logImpl
  var logImpl = options.logImpl || log;
  var query = {};
  if (options.maxResults !== undefined && options.maxResults !== null) {
    query.maxResults = String(options.maxResults);
  }
  if (options.nextToken) {
    query.nextToken = options.nextToken;
  }
  var path = API_PATH_PREFIX + '/' + escapePathComponent(options.imageIdentifier) + '/versions';
  var parsed;
  try {
    parsed = await microvmRequest({
      method: 'GET',
      path: path,
      query: query,
      region: options.region,
      now: options.now,
      fetchImpl: options.fetchImpl
    });
  } catch (err) {
    // A fresh stack CREATE runs the prune custom resource before
    // AWS::Lambda::MicrovmImage exists, so the control plane answers the
    // version list with 404 (ResourceNotFoundException). There is nothing
    // to prune yet: treat a 404 on the list as success with zero versions.
    // This is deliberately not a blanket Create skip, so a re-invocation
    // after partial state (image exists, list succeeds) still prunes.
    // Any other list failure (auth, transport, service) still fails loudly.
    if (err && err.statusCode === 404) {
      logImpl('list returned 404: image not present; nothing to prune');
      return { items: [], nextToken: undefined };
    }
    throw err;
  }
  return {
    items: parsed && Array.isArray(parsed.items) ? parsed.items : [],
    nextToken: parsed && parsed.nextToken ? parsed.nextToken : undefined
  };
}

async function deleteMicrovmImageVersion(options) {
  // options: imageIdentifier, imageVersion, region, now, fetchImpl
  var path = API_PATH_PREFIX + '/' + escapePathComponent(options.imageIdentifier) + '/versions/' + escapePathComponent(options.imageVersion);
  await microvmRequest({
    method: 'DELETE',
    path: path,
    query: {},
    region: options.region,
    now: options.now,
    fetchImpl: options.fetchImpl
  });
}

async function getMicrovmImage(options) {
  // options: imageIdentifier, region, now, fetchImpl
  // Same path/URL construction as the version list, minus the '/versions'
  // suffix: GET /2025-09-09/microvm-images/{imageIdentifier} with no query.
  var path = API_PATH_PREFIX + '/' + escapePathComponent(options.imageIdentifier);
  return microvmRequest({
    method: 'GET',
    path: path,
    query: {},
    region: options.region,
    now: options.now,
    fetchImpl: options.fetchImpl
  });
}

async function listAllVersions(options) {
  var versions = [];
  var nextToken = undefined;
  var pageNumber = 0;
  while (true) {
    pageNumber += 1;
    if (pageNumber > 1000) {
      throw new Error('microvm-image-prune: version listing exceeded pagination guard');
    }
    var page = await listMicrovmImageVersions({
      imageIdentifier: options.imageIdentifier,
      region: options.region,
      now: options.now,
      fetchImpl: options.fetchImpl,
      nextToken: nextToken,
      maxResults: MAX_RESULTS,
      logImpl: options.logImpl
    });
    versions = versions.concat(page.items || []);
    nextToken = page.nextToken;
    if (!nextToken) {
      break;
    }
  }
  return versions;
}

function createdAtEpochSeconds(item) {
  var value = item && item.createdAt;
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    var parsed = Date.parse(value);
    if (!isNaN(parsed)) {
      return parsed / 1000;
    }
  }
  return 0;
}

function versionNumber(value) {
  if (/^\\d+$/.test(value)) {
    return parseInt(value, 10);
  }
  return NaN;
}

function compareVersions(a, b) {
  var na = versionNumber(a);
  var nb = versionNumber(b);
  if (!isNaN(na) && !isNaN(nb)) {
    return na - nb;
  }
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function keepActiveVersions(versions) {
  // Keeps the two newest ACTIVE versions (newest first). Running MicroVMs may
  // still reference the previously active version, so keeping only the newest
  // would rely entirely on service-side refusal (409) to protect running VMs;
  // keeping the previous ACTIVE version as a safety copy still bounds the
  // version count (everything older is pruned on every deploy).
  var active = [];
  for (var i = 0; i < versions.length; i++) {
    var item = versions[i];
    if (!item) {
      continue;
    }
    if (String(item.status || '').toUpperCase() !== 'ACTIVE') {
      continue;
    }
    active.push(item);
  }
  active.sort(function (a, b) {
    var ac = createdAtEpochSeconds(a);
    var bc = createdAtEpochSeconds(b);
    if (ac !== bc) {
      return bc - ac;
    }
    // Same createdAt: higher version number first.
    return compareVersions(String(b.imageVersion || ''), String(a.imageVersion || ''));
  });
  return active.slice(0, 2);
}

async function pruneMicrovmImageVersions(options) {
  // options: imageIdentifier, region, now, fetchImpl, logImpl
  var logImpl = options.logImpl || log;
  // A list failure (auth, transport, service) must fail the deployment loudly;
  // silent quota debt is the failure mode this handler exists to prevent. The
  // single exception is a 404 on the list, handled inside listMicrovmImageVersions:
  // the image does not exist yet (fresh stack CREATE) and there is nothing to prune.
  var versions = await listAllVersions(options);
  var keep = keepActiveVersions(versions);
  var keepSet = {};
  var keptLabel = '<none>';
  for (var j = 0; j < keep.length; j++) {
    var keptVersion = String(keep[j].imageVersion || '');
    keepSet[keptVersion] = true;
    keptLabel = keptLabel === '<none>' ? keptVersion : keptLabel + ',' + keptVersion;
  }
  var deleted = 0;
  var skipped = 0;
  for (var i = 0; i < versions.length; i++) {
    var item = versions[i];
    if (!item) {
      continue;
    }
    var version = String(item.imageVersion || '');
    if (!version) {
      continue;
    }
    if (keepSet[version]) {
      continue;
    }
    try {
      await deleteMicrovmImageVersion({
        imageIdentifier: options.imageIdentifier,
        imageVersion: version,
        region: options.region,
        now: options.now,
        fetchImpl: options.fetchImpl
      });
      deleted += 1;
    } catch (err) {
      // The service can refuse a deletion while a version is still in use by
      // running MicroVMs. A refusal must not fail the deployment: log it and
      // keep going. The next deployment retries the version.
      skipped += 1;
      logImpl('skipping version ' + version + ': ' + (err && err.message ? err.message : String(err)));
    }
  }
  var summary = {
    versionsSeen: versions.length,
    versionsDeleted: deleted,
    versionsSkipped: skipped
  };
  logImpl('prune summary: versions seen=' + summary.versionsSeen + ' deleted=' + summary.versionsDeleted + ' skipped=' + summary.versionsSkipped + ' kept=' + keptLabel);
  return summary;
}

function defaultSleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function classifyImageState(state) {
  var normalized = String(state === undefined || state === null ? '' : state).toUpperCase();
  if (IMAGE_STABLE_STATES[normalized]) {
    return 'stable';
  }
  if (IMAGE_FAILED_STATES[normalized]) {
    return 'failed';
  }
  // Transitional states (CREATING, UPDATING, DELETING) and any state string
  // the pinned model does not name are never treated as settled.
  return 'unsettled';
}

async function waitForMicrovmImageSettled(options) {
  // options: imageIdentifier, region, now, fetchImpl, logImpl, nowMsFn,
  //          sleepImpl, versionsDeleted
  //
  // DeleteMicrovmImageVersion is asynchronous with respect to the parent image
  // state: the image leaves its stable state for several seconds after the
  // delete call returns, and an update issued in that window is refused by the
  // control plane. Poll the parent image until it is terminal and updatable
  // again so the custom resource (and therefore the DependsOn edge to the
  // image resource) only completes once the image can be updated.
  var logImpl = options.logImpl || log;
  var nowMsFn = options.nowMsFn || function () { return Date.now(); };
  var sleepImpl = options.sleepImpl || defaultSleep;
  var startedAt = nowMsFn();
  var attempt = 0;
  while (true) {
    attempt += 1;
    var image = null;
    var readFailed = false;
    try {
      image = await getMicrovmImage({
        imageIdentifier: options.imageIdentifier,
        region: options.region,
        now: options.now,
        fetchImpl: options.fetchImpl
      });
    } catch (err) {
      var status = err && typeof err.statusCode === 'number' ? err.statusCode : 0;
      if (status === 404) {
        if (!options.versionsDeleted) {
          // Nothing was deleted and the image is not there: a fresh stack
          // CREATE runs the prune before AWS::Lambda::MicrovmImage exists, so
          // there is no parent image state to settle.
          logImpl('image not present after a prune that deleted nothing; nothing to settle');
          return { state: '', attempts: attempt };
        }
        throw new Error('microvm-image-prune: image disappeared while waiting for a stable state after deleting ' + options.versionsDeleted + ' version(s): ' + (err && err.message ? err.message : String(err)));
      }
      if (status >= 500) {
        // A 5xx read is a transient control-plane blip: log it and keep
        // polling until the deadline.
        readFailed = true;
        logImpl('image state read failed with HTTP ' + status + ' (attempt ' + attempt + '); retrying');
      } else {
        // Any other read failure (403 IAM misconfiguration, transport error)
        // fails the deployment immediately: polling would only hide it.
        throw err;
      }
    }
    if (!readFailed) {
      var state = String(image && image.state !== undefined && image.state !== null ? image.state : '').toUpperCase();
      logImpl('image state after prune: ' + (state || '<none>') + ' (attempt ' + attempt + ')');
      var kind = classifyImageState(state);
      if (kind === 'stable') {
        return { state: state, attempts: attempt };
      }
      if (kind === 'failed') {
        throw new Error('microvm-image-prune: image state ' + state + ' cannot be updated; refusing to continue');
      }
    }
    var elapsed = nowMsFn() - startedAt;
    if (elapsed >= IMAGE_SETTLE_DEADLINE_MS) {
      throw new Error('microvm-image-prune: image state did not settle within ' + IMAGE_SETTLE_DEADLINE_MS + 'ms (attempts=' + attempt + ')');
    }
    var remaining = IMAGE_SETTLE_DEADLINE_MS - elapsed;
    await sleepImpl(remaining < IMAGE_SETTLE_POLL_INTERVAL_MS ? remaining : IMAGE_SETTLE_POLL_INTERVAL_MS);
  }
}

async function pruneAndSettle(options) {
  // options: imageIdentifier, region, now, fetchImpl, logImpl, nowMsFn, sleepImpl
  var summary = await pruneMicrovmImageVersions({
    imageIdentifier: options.imageIdentifier,
    region: options.region,
    now: options.now,
    fetchImpl: options.fetchImpl,
    logImpl: options.logImpl
  });
  await waitForMicrovmImageSettled({
    imageIdentifier: options.imageIdentifier,
    region: options.region,
    now: options.now,
    fetchImpl: options.fetchImpl,
    logImpl: options.logImpl,
    nowMsFn: options.nowMsFn,
    sleepImpl: options.sleepImpl,
    versionsDeleted: summary.versionsDeleted
  });
  return summary;
}

async function handler(event) {
  // Delete runs while CloudFormation deletes the whole image, so there is
  // nothing to prune and pruning must never block or fail deletion.
  // Create/Update both run the prune AND wait for the parent image to reach a
  // terminal updatable state before returning: on a fresh stack CREATE the
  // image does not exist yet, the version list 404s, and that is treated as
  // nothing to prune, so the create succeeds.
  if (event && event.RequestType === 'Delete') {
    return {};
  }
  var imageIdentifier = requiredEnv('APPTHEORY_MICROVM_IMAGE_ARN');
  var region = resolveRegion();
  var summary = await pruneAndSettle({
    imageIdentifier: imageIdentifier,
    region: region,
    now: new Date(),
    fetchImpl: fetch,
    logImpl: log,
    nowMsFn: function () { return Date.now(); },
    sleepImpl: defaultSleep
  });
  return {
    Data: {
      VersionsSeen: summary.versionsSeen,
      VersionsDeleted: summary.versionsDeleted,
      VersionsSkipped: summary.versionsSkipped
    }
  };
}

module.exports = {
  handler: handler,
  pruneAndSettle: pruneAndSettle,
  pruneMicrovmImageVersions: pruneMicrovmImageVersions,
  waitForMicrovmImageSettled: waitForMicrovmImageSettled,
  classifyImageState: classifyImageState,
  getMicrovmImage: getMicrovmImage,
  listMicrovmImageVersions: listMicrovmImageVersions,
  deleteMicrovmImageVersion: deleteMicrovmImageVersion,
  keepActiveVersions: keepActiveVersions,
  signV4: signV4,
  canonicalRequest: canonicalRequest,
  canonicalUriPath: canonicalUriPath,
  escapePathComponent: escapePathComponent
};
`;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWljcm92bS1pbWFnZS1wcnVuZS1oYW5kbGVyLmpzIiwic291cmNlcyI6WyJtaWNyb3ZtLWltYWdlLXBydW5lLWhhbmRsZXIudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7O0FBQUE7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0EwREc7QUFDVSxRQUFBLGtDQUFrQyxHQUFHOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0NBNmtCakQsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbIi8qKlxuICogU2VsZi1jb250YWluZWQgTGFtYmRhIGhhbmRsZXIgZm9yIGBBcHBUaGVvcnlNaWNyb3ZtSW1hZ2VgIHZlcnNpb24gcHJ1bmluZy5cbiAqXG4gKiBUaGUgaGFuZGxlciBzb3VyY2UgaXMgZW1iZWRkZWQgYXMgYSBzdHJpbmcgY29uc3RhbnQgc28gdGhlIGNvbnN0cnVjdCBjYW4gZGVwbG95XG4gKiBpdCBhcyBpbmxpbmUgTGFtYmRhIGNvZGUgZnJvbSBldmVyeSBqc2lpIHRhcmdldCAoVHlwZVNjcmlwdCwgUHl0aG9uLCBHbykgd2l0aG91dFxuICogYSBidW5kbGluZyBvciBhc3NldCBzdGVwLiBJdCB0YWxrcyB0byB0aGUgTGFtYmRhIE1pY3JvVk1zIGNvbnRyb2wgcGxhbmVcbiAqIChgTGlzdE1pY3Jvdm1JbWFnZVZlcnNpb25zYCAvIGBEZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uYCAvIGBHZXRNaWNyb3ZtSW1hZ2VgKVxuICogd2l0aCByYXcgU2lnVjQtc2lnbmVkIEhUVFBTIHJlcXVlc3RzIGFuZCBoYXMgbm8gcnVudGltZSBkZXBlbmRlbmNpZXMgYmV5b25kIHRoZVxuICogTm9kZSBzdGFuZGFyZCBsaWJyYXJ5IGFuZCB0aGUgcGxhdGZvcm0gYGZldGNoYCBnbG9iYWwuXG4gKlxuICogUmVxdWVzdCBzaGFwZXMgYmVsb3cgbWlycm9yIHRoZSBwaW5uZWQgYGxhbWJkYW1pY3Jvdm1zYCBBV1MgU0RLIChhd3Mtc2RrLWdvLXYyXG4gKiBzZXJ2aWNlIG1vZGVsLCBzbWl0aHkgUkVTVC1KU09OIHByb3RvY29sOyBgcmVxdWVzdF9zbmFwc2hvdGAgYmluZGluZ3Mgb2YgdGhlXG4gKiBwaW5uZWQgbW9kdWxlKTpcbiAqXG4gKiAtIExpc3RNaWNyb3ZtSW1hZ2VWZXJzaW9uczogR0VUIC8yMDI1LTA5LTA5L21pY3Jvdm0taW1hZ2VzL3tpbWFnZUlkZW50aWZpZXJ9L3ZlcnNpb25zXG4gKiAgIHdpdGggb3B0aW9uYWwgYG1heFJlc3VsdHNgIC8gYG5leHRUb2tlbmAgcXVlcnkgcGFyYW1ldGVyczsgcmVzcG9uc2UgYm9keVxuICogICBgeyBcIml0ZW1zXCI6IFsuLi5dLCBcIm5leHRUb2tlblwiOiBcIi4uLlwiIH1gLlxuICogLSBEZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uOiBERUxFVEUgLzIwMjUtMDktMDkvbWljcm92bS1pbWFnZXMve2ltYWdlSWRlbnRpZmllcn0vdmVyc2lvbnMve2ltYWdlVmVyc2lvbn1cbiAqICAgd2l0aCBhbiBlbXB0eSBib2R5OyByZXNwb25zZSBib2R5IGB7IFwiaW1hZ2VJZGVudGlmaWVyXCI6IFwiLi4uXCIsIFwiaW1hZ2VWZXJzaW9uXCI6IFwiLi4uXCIsIFwic3RhdGVcIjogXCIuLi5cIiB9YC5cbiAqIC0gR2V0TWljcm92bUltYWdlOiBHRVQgLzIwMjUtMDktMDkvbWljcm92bS1pbWFnZXMve2ltYWdlSWRlbnRpZmllcn0gd2l0aCBub1xuICogICBxdWVyeSBwYXJhbWV0ZXJzOyByZXNwb25zZSBib2R5IGNhcnJpZXMgdGhlIHBhcmVudCBpbWFnZSBgc3RhdGVgIGZpZWxkLlxuICpcbiAqIFRoZSBwcnVuZSBkZWxldGVzIHZlcnNpb25zIGFuZCB0aGVuIHdhaXRzIGZvciB0aGUgUEFSRU5UIGltYWdlIHRvIHJlYWNoIGFcbiAqIHN0YWJsZSBzdGF0ZTogYERlbGV0ZU1pY3Jvdm1JbWFnZVZlcnNpb25gIGlzIGFzeW5jaHJvbm91cyB3aXRoIHJlc3BlY3QgdG8gdGhlXG4gKiBwYXJlbnQgaW1hZ2Ugc3RhdGUsIHNvIHRoZSBpbWFnZSBsZWF2ZXMgaXRzIHN0YWJsZSBzdGF0ZSBmb3Igc2V2ZXJhbCBzZWNvbmRzXG4gKiBhZnRlciB0aGUgZGVsZXRlIGNhbGwgcmV0dXJucy4gQ2xvdWRGb3JtYXRpb24gYERlcGVuZHNPbmAgb25seSBvcmRlcnMgY3VzdG9tXG4gKiByZXNvdXJjZSBjb21wbGV0aW9uLCBub3QgdGhlIGRvd25zdHJlYW0gaW1hZ2Ugc3RhdGUgc2V0dGxpbmcsIHNvIGFuIHVwZGF0ZVxuICogaXNzdWVkIGltbWVkaWF0ZWx5IGFmdGVyIGEgZGVsZXRlIGlzIHJlZnVzZWQgYnkgdGhlIGNvbnRyb2wgcGxhbmVcbiAqIChcIkNhbm5vdCB1cGRhdGUgTWljcm9WTSBJbWFnZSBpbiBpdHMgY3VycmVudCBzdGF0ZVwiKS4gV2FpdGluZyBoZXJlIG1ha2VzIHRoZVxuICogYERlcGVuZHNPbmAgc3VmZmljaWVudDogdGhlIGhhbmRsZXIgcmV0dXJucyBvbmx5IG9uY2UgdGhlIHBhcmVudCBpbWFnZSBpc1xuICogdGVybWluYWwgYW5kIHVwZGF0YWJsZSBhZ2Fpbiwgb3IgZmFpbHMgY2xvc2VkIG9uIGEgZmFpbGVkIGltYWdlIHN0YXRlIG9yIG9uIGFcbiAqIGRlYWRsaW5lLiBUaGUgc3RhdGUgYWxsb3dsaXN0cyBhcmUgdGFrZW4gZnJvbSB0aGUgcGlubmVkIG1vZGVsJ3NcbiAqIGBNaWNyb3ZtSW1hZ2VTdGF0ZWAgZW51bSAoQ1JFQVRJTkcsIENSRUFURUQsIENSRUFURV9GQUlMRUQsIFVQREFUSU5HLCBVUERBVEVELFxuICogVVBEQVRFX0ZBSUxFRCwgREVMRVRJTkcsIERFTEVURV9GQUlMRUQsIERFTEVURUQpOiBgQ1JFQVRFRGAgYW5kIGBVUERBVEVEYCBhcmVcbiAqIHRoZSB0ZXJtaW5hbCBub24tdHJhbnNpdGlvbmFsIHVwZGF0YWJsZSBzdGF0ZXMsIHRoZSBgKl9GQUlMRURgIHN0YXRlcyBwbHVzXG4gKiBgREVMRVRFRGAgYXJlIHRlcm1pbmFsIGFuZCBub3QgdXBkYXRhYmxlLCBgQ1JFQVRJTkdgIC8gYFVQREFUSU5HYCAvIGBERUxFVElOR2BcbiAqIGFyZSB0cmFuc2l0aW9uYWwsIGFuZCBhbnkgdW5yZWNvZ25pemVkIHN0YXRlIGlzIHRyZWF0ZWQgYXMgbm90IHlldCBzZXR0bGVkLlxuICpcbiAqIFNpZ1Y0IHNpZ25pbmcgbmFtZSBpcyBgbGFtYmRhYCBhbmQgdGhlIGVuZHBvaW50IGhvc3QgaXMgYGxhbWJkYS57cmVnaW9ufS5hbWF6b25hd3MuY29tYCxcbiAqIGJvdGggdGFrZW4gZnJvbSB0aGUgcGlubmVkIFNESyAoc2VydmljZSBhdXRoIHRyYWl0IGFuZCBlbmRwb2ludCBydWxlc2V0KS5cbiAqIFBhdGggcGFyYW1ldGVycyBhcmUgZXNjYXBlZCB3aXRoIHRoZSBTREsncyBBbWF6b24gcGF0aC1lc2NhcGUgc3R5bGUgKGV2ZXJ5IGJ5dGVcbiAqIG91dHNpZGUgYEEtWmEtejAtOS0uX35gIHBlcmNlbnQtZW5jb2RlZCwgaW5jbHVkaW5nIGAvYCkuIFRoZSBTaWdWNCBjYW5vbmljYWwgVVJJIGlzXG4gKiB0aGUgU0RLJ3MgRE9VQkxFLWVuY29kZWQgZm9ybTogdGhlIHNpZ25lciByZS1lc2NhcGVzIHRoZSBhbHJlYWR5LWVzY2FwZWQgd2lyZSBwYXRoXG4gKiAoYGVzY2FwZVBhdGgodXJpUGF0aCwgZmFsc2UpYCksIHNvIGAlM0FgIGluIHRoZSB3aXJlIHBhdGggYmVjb21lcyBgJTI1M0FgIGluIHRoZVxuICogY2Fub25pY2FsIHJlcXVlc3Q7IHRoZSB3aXJlIHBhdGggc2VudCB0byB0aGUgc2VydmljZSBzdGF5cyBzaW5nbGUtZW5jb2RlZC5cbiAqXG4gKiBBIDQwNCAoYFJlc291cmNlTm90Rm91bmRFeGNlcHRpb25gKSBmcm9tIHRoZSB2ZXJzaW9uIGxpc3QgbWVhbnMgdGhlIGltYWdlIGRvZXMgbm90XG4gKiBleGlzdCB5ZXQgKGZyZXNoIHN0YWNrIENSRUFURSBydW5zIHRoZSBwcnVuZSBiZWZvcmUgYEFXUzo6TGFtYmRhOjpNaWNyb3ZtSW1hZ2VgIGlzXG4gKiBjcmVhdGVkKSBhbmQgaXMgdHJlYXRlZCBhcyBub3RoaW5nIHRvIHBydW5lLiBBIDQwNCBmcm9tIGBHZXRNaWNyb3ZtSW1hZ2VgIGFmdGVyXG4gKiB2ZXJzaW9ucyB3ZXJlIGRlbGV0ZWQgbWVhbnMgdGhlIGltYWdlIHZhbmlzaGVkIHVuZGVyIHRoZSBwcnVuZSBhbmQgZmFpbHMgdGhlXG4gKiBkZXBsb3ltZW50IGxvdWRseTsgd2l0aCBub3RoaW5nIGRlbGV0ZWQgdGhlcmUgaXMgbm90aGluZyB0byBzZXR0bGUgYW5kIHRoZSBydW5cbiAqIHN1Y2NlZWRzLlxuICpcbiAqIFRoaXMgbW9kdWxlIGlzIGludGVybmFsIHRvIHRoZSBDREsgcGFja2FnZSBhbmQgaW50ZW50aW9uYWxseSBOT1QgZXhwb3J0ZWQgZnJvbVxuICogYGluZGV4LnRzYCwgc28gaXQgbmV2ZXIgYXBwZWFycyBpbiB0aGUganNpaSBhc3NlbWJseSBvciBnZW5lcmF0ZWQgYmluZGluZ3MuIFRoZVxuICogY29tcGlsZWQgYC5qc2AgaXMgbG9hZGVkIGRpcmVjdGx5IGJ5IHRoZSBjb25zdHJ1Y3QgYW5kIGJ5IHRoZSBoYW5kbGVyIHVuaXQgdGVzdHMuXG4gKlxuICogQGludGVybmFsXG4gKi9cbmV4cG9ydCBjb25zdCBNSUNST1ZNX0lNQUdFX1BSVU5FX0hBTkRMRVJfU09VUkNFID0gYCd1c2Ugc3RyaWN0JztcblxudmFyIGNyeXB0byA9IHJlcXVpcmUoJ25vZGU6Y3J5cHRvJyk7XG5cbnZhciBTRVJWSUNFX05BTUUgPSAnbGFtYmRhJztcbnZhciBBUElfUEFUSF9QUkVGSVggPSAnLzIwMjUtMDktMDkvbWljcm92bS1pbWFnZXMnO1xuLy8gVGhlIGxpdmUgTGFtYmRhIE1pY3JvVk1zIGNvbnRyb2wgcGxhbmUgY2FwcyBMaXN0TWljcm92bUltYWdlVmVyc2lvbnNcbi8vIG1heFJlc3VsdHMgYXQgNTAgYW5kIHJlamVjdHMgbGFyZ2VyIHZhbHVlcyB3aXRoIEhUVFAgNDAwLiBTdGF5IGF0IG9yXG4vLyBiZWxvdyB0aGUgY2FwOyB0aGUgaGFuZGxlciBhbHJlYWR5IHBhZ2luYXRlcyB2aWEgbmV4dFRva2VuLlxudmFyIE1BWF9SRVNVTFRTID0gNTA7XG52YXIgRU1QVFlfU0hBMjU2ID0gJ2UzYjBjNDQyOThmYzFjMTQ5YWZiZjRjODk5NmZiOTI0MjdhZTQxZTQ2NDliOTM0Y2E0OTU5OTFiNzg1MmI4NTUnO1xuLy8gU2V0dGxlLXdhaXQgcGFjaW5nIGlzIGVuY29kZWQgYmVoYXZpb3IsIG5vdCBhIGRlcGxveS10aW1lIGtub2I6IHRoZSBwcnVuZVxuLy8gTGFtYmRhIHdhaXRzIGZvciB0aGUgcGFyZW50IGltYWdlIHRvIHJlYWNoIGEgdGVybWluYWwgdXBkYXRhYmxlIHN0YXRlIGFmdGVyXG4vLyBkZWxldGluZyB2ZXJzaW9ucywgcG9sbGluZyBldmVyeSAyLjVzIGFuZCBmYWlsaW5nIGNsb3NlZCBhZnRlciA0IG1pbnV0ZXMuIFRoZVxuLy8gY29uc3RydWN0J3MgNS1taW51dGUgTGFtYmRhIHRpbWVvdXQgbGVhdmVzIG1hcmdpbiBmb3IgbGlzdGluZywgZGVsZXRpbmcgYW5kXG4vLyB0aGUgY3VzdG9tLXJlc291cmNlIHJvdW5kIHRyaXAgYXJvdW5kIHRoYXQgZGVhZGxpbmUuXG52YXIgSU1BR0VfU0VUVExFX1BPTExfSU5URVJWQUxfTVMgPSAyNTAwO1xudmFyIElNQUdFX1NFVFRMRV9ERUFETElORV9NUyA9IDI0MDAwMDtcbi8vIFBpbm5lZCBNaWNyb3ZtSW1hZ2VTdGF0ZSBtb2RlbCBlbnVtOiBDUkVBVElORywgQ1JFQVRFRCwgQ1JFQVRFX0ZBSUxFRCxcbi8vIFVQREFUSU5HLCBVUERBVEVELCBVUERBVEVfRkFJTEVELCBERUxFVElORywgREVMRVRFX0ZBSUxFRCwgREVMRVRFRC5cbi8vIFRlcm1pbmFsIG5vbi10cmFuc2l0aW9uYWwgdXBkYXRhYmxlIHN0YXRlcyAoVVBEQVRFRCBpcyBsaXZlLXZlcmlmaWVkIGFzIHRoZVxuLy8gcmVzdGluZyBzdGF0ZSBhZnRlciBhbiB1cGRhdGUpOlxudmFyIElNQUdFX1NUQUJMRV9TVEFURVMgPSB7IENSRUFURUQ6IHRydWUsIFVQREFURUQ6IHRydWUgfTtcbi8vIFRlcm1pbmFsIHN0YXRlcyB0aGUgaW1hZ2UgY2Fubm90IGJlIHVwZGF0ZWQgZnJvbTogdGhlICpfRkFJTEVEIHN0YXRlcyBwbHVzXG4vLyBERUxFVEVEICh0aGUgaW1hZ2UgaXMgZ29uZSwgc28gdGhlcmUgaXMgbm90aGluZyBsZWZ0IHRvIHVwZGF0ZSkuXG52YXIgSU1BR0VfRkFJTEVEX1NUQVRFUyA9IHsgQ1JFQVRFX0ZBSUxFRDogdHJ1ZSwgVVBEQVRFX0ZBSUxFRDogdHJ1ZSwgREVMRVRFX0ZBSUxFRDogdHJ1ZSwgREVMRVRFRDogdHJ1ZSB9O1xuXG5mdW5jdGlvbiBsb2cobWVzc2FnZSkge1xuICBjb25zb2xlLmxvZygnW21pY3Jvdm0taW1hZ2UtcHJ1bmVdICcgKyBtZXNzYWdlKTtcbn1cblxuZnVuY3Rpb24gcmVxdWlyZWRFbnYobmFtZSkge1xuICB2YXIgdmFsdWUgPSBwcm9jZXNzLmVudltuYW1lXTtcbiAgaWYgKCF2YWx1ZSkge1xuICAgIHRocm93IG5ldyBFcnJvcignbWljcm92bS1pbWFnZS1wcnVuZTogbWlzc2luZyByZXF1aXJlZCBlbnZpcm9ubWVudCB2YXJpYWJsZSAnICsgbmFtZSk7XG4gIH1cbiAgcmV0dXJuIHZhbHVlO1xufVxuXG5mdW5jdGlvbiByZXNvbHZlUmVnaW9uKCkge1xuICB2YXIgcmVnaW9uID0gcHJvY2Vzcy5lbnYuQVBQVEhFT1JZX01JQ1JPVk1fSU1BR0VfUkVHSU9OIHx8IHByb2Nlc3MuZW52LkFXU19SRUdJT04gfHwgcHJvY2Vzcy5lbnYuQVdTX0RFRkFVTFRfUkVHSU9OO1xuICBpZiAoIXJlZ2lvbikge1xuICAgIHRocm93IG5ldyBFcnJvcignbWljcm92bS1pbWFnZS1wcnVuZTogdW5hYmxlIHRvIGRldGVybWluZSBBV1MgcmVnaW9uJyk7XG4gIH1cbiAgcmV0dXJuIHJlZ2lvbjtcbn1cblxuZnVuY3Rpb24gY3JlZGVudGlhbHMoKSB7XG4gIHZhciBhY2Nlc3NLZXlJZCA9IHByb2Nlc3MuZW52LkFXU19BQ0NFU1NfS0VZX0lEO1xuICB2YXIgc2VjcmV0QWNjZXNzS2V5ID0gcHJvY2Vzcy5lbnYuQVdTX1NFQ1JFVF9BQ0NFU1NfS0VZO1xuICBpZiAoIWFjY2Vzc0tleUlkIHx8ICFzZWNyZXRBY2Nlc3NLZXkpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoJ21pY3Jvdm0taW1hZ2UtcHJ1bmU6IEFXUyBjcmVkZW50aWFscyBhcmUgbm90IGF2YWlsYWJsZSBpbiB0aGUgTGFtYmRhIGVudmlyb25tZW50Jyk7XG4gIH1cbiAgcmV0dXJuIHtcbiAgICBhY2Nlc3NLZXlJZDogYWNjZXNzS2V5SWQsXG4gICAgc2VjcmV0QWNjZXNzS2V5OiBzZWNyZXRBY2Nlc3NLZXksXG4gICAgc2Vzc2lvblRva2VuOiBwcm9jZXNzLmVudi5BV1NfU0VTU0lPTl9UT0tFTiB8fCAnJ1xuICB9O1xufVxuXG5mdW5jdGlvbiBlc2NhcGVQYXRoQ29tcG9uZW50KHZhbHVlKSB7XG4gIC8vIE1pcnJvcnMgdGhlIHBpbm5lZCBTREsncyBBbWF6b24gcGF0aC1lc2NhcGUgc3R5bGU6IGV2ZXJ5IGJ5dGUgb3V0c2lkZVxuICAvLyBBLVphLXowLTktLl9+IGlzIHBlcmNlbnQtZW5jb2RlZCAoaW5jbHVkaW5nICcvJyksIHVwcGVyY2FzZSBoZXguXG4gIHZhciBvdXQgPSAnJztcbiAgZm9yICh2YXIgaSA9IDA7IGkgPCB2YWx1ZS5sZW5ndGg7IGkrKykge1xuICAgIHZhciBjID0gdmFsdWUuY2hhckNvZGVBdChpKTtcbiAgICBpZiAoKGMgPj0gNjUgJiYgYyA8PSA5MCkgfHwgKGMgPj0gOTcgJiYgYyA8PSAxMjIpIHx8IChjID49IDQ4ICYmIGMgPD0gNTcpIHx8IGMgPT09IDQ1IHx8IGMgPT09IDQ2IHx8IGMgPT09IDk1IHx8IGMgPT09IDEyNikge1xuICAgICAgb3V0ICs9IHZhbHVlW2ldO1xuICAgIH0gZWxzZSB7XG4gICAgICBvdXQgKz0gJyUnICsgYy50b1N0cmluZygxNikudG9VcHBlckNhc2UoKS5wYWRTdGFydCgyLCAnMCcpO1xuICAgIH1cbiAgfVxuICByZXR1cm4gb3V0O1xufVxuXG5mdW5jdGlvbiBjYW5vbmljYWxVcmlQYXRoKHBhdGgpIHtcbiAgLy8gU2lnVjQgY2Fub25pY2FsIFVSSTogdGhlIFNESyBzaWduZXIgcmUtZXNjYXBlcyB0aGUgYWxyZWFkeS1lc2NhcGVkIHdpcmVcbiAgLy8gcGF0aCAoaHR0cGJpbmRpbmcuRXNjYXBlUGF0aCh1cmlQYXRoLCBmYWxzZSkpOiAnLycgc2VwYXJhdG9ycyBhcmUgbGVmdFxuICAvLyBhcy1pcyBhbmQgZXZlcnkgb3RoZXIgYnl0ZSBvdXRzaWRlIEEtWmEtejAtOS0uX34gaXMgcGVyY2VudC1lbmNvZGVkLCBzb1xuICAvLyB0aGUgJyUnIG9mIGFuIGV4aXN0aW5nIGVzY2FwZSBiZWNvbWVzICclMjUnIChkb3VibGUtZW5jb2RlZCkuIFRoZSB3aXJlXG4gIC8vIHBhdGggaXMgdW5jaGFuZ2VkLiBUaGUgd2lyZSBwYXRoIGlzIHB1cmUgQVNDSUkgYXQgdGhpcyBwb2ludCwgc28gYVxuICAvLyBwZXItY29kZS11bml0IHBhc3MgaXMgYnl0ZS1hY2N1cmF0ZS5cbiAgdmFyIG91dCA9ICcnO1xuICBmb3IgKHZhciBpID0gMDsgaSA8IHBhdGgubGVuZ3RoOyBpKyspIHtcbiAgICB2YXIgYyA9IHBhdGhbaV07XG4gICAgaWYgKGMgPT09ICcvJykge1xuICAgICAgb3V0ICs9IGM7XG4gICAgfSBlbHNlIHtcbiAgICAgIG91dCArPSBlc2NhcGVQYXRoQ29tcG9uZW50KGMpO1xuICAgIH1cbiAgfVxuICByZXR1cm4gb3V0O1xufVxuXG5mdW5jdGlvbiBlc2NhcGVRdWVyeSh2YWx1ZSkge1xuICAvLyBSRkMgMzk4NiBwZXJjZW50LWVuY29kaW5nIGZvciBxdWVyeSBuYW1lcyBhbmQgdmFsdWVzLlxuICB2YXIgb3V0ID0gJyc7XG4gIGZvciAodmFyIGkgPSAwOyBpIDwgdmFsdWUubGVuZ3RoOyBpKyspIHtcbiAgICB2YXIgYyA9IHZhbHVlLmNoYXJDb2RlQXQoaSk7XG4gICAgaWYgKChjID49IDY1ICYmIGMgPD0gOTApIHx8IChjID49IDk3ICYmIGMgPD0gMTIyKSB8fCAoYyA+PSA0OCAmJiBjIDw9IDU3KSB8fCBjID09PSA0NSB8fCBjID09PSA0NiB8fCBjID09PSA5NSB8fCBjID09PSAxMjYpIHtcbiAgICAgIG91dCArPSB2YWx1ZVtpXTtcbiAgICB9IGVsc2Uge1xuICAgICAgb3V0ICs9ICclJyArIGMudG9TdHJpbmcoMTYpLnRvVXBwZXJDYXNlKCkucGFkU3RhcnQoMiwgJzAnKTtcbiAgICB9XG4gIH1cbiAgcmV0dXJuIG91dDtcbn1cblxuZnVuY3Rpb24gc2hhMjU2SGV4KGRhdGEpIHtcbiAgcmV0dXJuIGNyeXB0by5jcmVhdGVIYXNoKCdzaGEyNTYnKS51cGRhdGUoZGF0YSwgJ3V0ZjgnKS5kaWdlc3QoJ2hleCcpO1xufVxuXG5mdW5jdGlvbiBobWFjU2hhMjU2KGtleSwgZGF0YSkge1xuICByZXR1cm4gY3J5cHRvLmNyZWF0ZUhtYWMoJ3NoYTI1NicsIGtleSkudXBkYXRlKGRhdGEsICd1dGY4JykuZGlnZXN0KCk7XG59XG5cbmZ1bmN0aW9uIGlzbzg2MDFCYXNpYyhkYXRlKSB7XG4gIHJldHVybiBkYXRlLnRvSVNPU3RyaW5nKCkucmVwbGFjZSgvWzotXS9nLCAnJykucmVwbGFjZSgvXFxcXC5cXFxcZHszfS9nLCAnJyk7XG59XG5cbmZ1bmN0aW9uIGNhbm9uaWNhbFF1ZXJ5KHF1ZXJ5KSB7XG4gIGlmICghcXVlcnkpIHtcbiAgICByZXR1cm4gJyc7XG4gIH1cbiAgdmFyIGtleXMgPSBPYmplY3Qua2V5cyhxdWVyeSkuc29ydCgpO1xuICB2YXIgcGFydHMgPSBbXTtcbiAgZm9yICh2YXIgaSA9IDA7IGkgPCBrZXlzLmxlbmd0aDsgaSsrKSB7XG4gICAgdmFyIGtleSA9IGVzY2FwZVF1ZXJ5KGtleXNbaV0pO1xuICAgIHZhciB2YWx1ZSA9IHF1ZXJ5W2tleXNbaV1dO1xuICAgIHBhcnRzLnB1c2goa2V5ICsgJz0nICsgZXNjYXBlUXVlcnkodmFsdWUgPT09IHVuZGVmaW5lZCB8fCB2YWx1ZSA9PT0gbnVsbCA/ICcnIDogU3RyaW5nKHZhbHVlKSkpO1xuICB9XG4gIHJldHVybiBwYXJ0cy5qb2luKCcmJyk7XG59XG5cbmZ1bmN0aW9uIGNhbm9uaWNhbFJlcXVlc3QobWV0aG9kLCBwYXRoLCBxdWVyeVN0cmluZywgaGVhZGVycywgcGF5bG9hZEhhc2gpIHtcbiAgdmFyIG5hbWVzID0gT2JqZWN0LmtleXMoaGVhZGVycykuc29ydCgpO1xuICB2YXIgY2Fub25pY2FsSGVhZGVycyA9ICcnO1xuICB2YXIgc2lnbmVkSGVhZGVycyA9IFtdO1xuICBmb3IgKHZhciBpID0gMDsgaSA8IG5hbWVzLmxlbmd0aDsgaSsrKSB7XG4gICAgdmFyIG5hbWUgPSBuYW1lc1tpXS50b0xvd2VyQ2FzZSgpO1xuICAgIGNhbm9uaWNhbEhlYWRlcnMgKz0gbmFtZSArICc6JyArIFN0cmluZyhoZWFkZXJzW25hbWVzW2ldXSkudHJpbSgpICsgJ1xcXFxuJztcbiAgICBzaWduZWRIZWFkZXJzLnB1c2gobmFtZSk7XG4gIH1cbiAgcmV0dXJuIFttZXRob2QsIHBhdGgsIHF1ZXJ5U3RyaW5nLCBjYW5vbmljYWxIZWFkZXJzLCBzaWduZWRIZWFkZXJzLmpvaW4oJzsnKSwgcGF5bG9hZEhhc2hdLmpvaW4oJ1xcXFxuJyk7XG59XG5cbmZ1bmN0aW9uIHNpZ25WNChvcHRpb25zKSB7XG4gIHZhciBhbXpEYXRlID0gaXNvODYwMUJhc2ljKG9wdGlvbnMubm93KTtcbiAgdmFyIGRhdGVTdGFtcCA9IGFtekRhdGUuc2xpY2UoMCwgOCk7XG4gIHZhciBzaWduaW5nSGVhZGVycyA9IHtcbiAgICAnaG9zdCc6IG9wdGlvbnMuaG9zdCxcbiAgICAneC1hbXotY29udGVudC1zaGEyNTYnOiBvcHRpb25zLnBheWxvYWRIYXNoLFxuICAgICd4LWFtei1kYXRlJzogYW16RGF0ZVxuICB9O1xuICBpZiAob3B0aW9ucy5jcmVkZW50aWFscy5zZXNzaW9uVG9rZW4pIHtcbiAgICBzaWduaW5nSGVhZGVyc1sneC1hbXotc2VjdXJpdHktdG9rZW4nXSA9IG9wdGlvbnMuY3JlZGVudGlhbHMuc2Vzc2lvblRva2VuO1xuICB9XG4gIHZhciBxdWVyeVN0cmluZyA9IGNhbm9uaWNhbFF1ZXJ5KG9wdGlvbnMucXVlcnkpO1xuICB2YXIgY2Fub25pY2FsID0gY2Fub25pY2FsUmVxdWVzdChvcHRpb25zLm1ldGhvZCwgY2Fub25pY2FsVXJpUGF0aChvcHRpb25zLnBhdGgpLCBxdWVyeVN0cmluZywgc2lnbmluZ0hlYWRlcnMsIG9wdGlvbnMucGF5bG9hZEhhc2gpO1xuICB2YXIgc2NvcGUgPSBkYXRlU3RhbXAgKyAnLycgKyBvcHRpb25zLnJlZ2lvbiArICcvJyArIFNFUlZJQ0VfTkFNRSArICcvYXdzNF9yZXF1ZXN0JztcbiAgdmFyIHN0cmluZ1RvU2lnbiA9ICdBV1M0LUhNQUMtU0hBMjU2XFxcXG4nICsgYW16RGF0ZSArICdcXFxcbicgKyBzY29wZSArICdcXFxcbicgKyBzaGEyNTZIZXgoY2Fub25pY2FsKTtcbiAgdmFyIGRhdGVLZXkgPSBobWFjU2hhMjU2KCdBV1M0JyArIG9wdGlvbnMuY3JlZGVudGlhbHMuc2VjcmV0QWNjZXNzS2V5LCBkYXRlU3RhbXApO1xuICB2YXIgcmVnaW9uS2V5ID0gaG1hY1NoYTI1NihkYXRlS2V5LCBvcHRpb25zLnJlZ2lvbik7XG4gIHZhciBzZXJ2aWNlS2V5ID0gaG1hY1NoYTI1NihyZWdpb25LZXksIFNFUlZJQ0VfTkFNRSk7XG4gIHZhciBzaWduaW5nS2V5ID0gaG1hY1NoYTI1NihzZXJ2aWNlS2V5LCAnYXdzNF9yZXF1ZXN0Jyk7XG4gIHZhciBzaWduYXR1cmUgPSBjcnlwdG8uY3JlYXRlSG1hYygnc2hhMjU2Jywgc2lnbmluZ0tleSkudXBkYXRlKHN0cmluZ1RvU2lnbiwgJ3V0ZjgnKS5kaWdlc3QoJ2hleCcpO1xuICB2YXIgc2lnbmVkSGVhZGVycyA9IE9iamVjdC5rZXlzKHNpZ25pbmdIZWFkZXJzKS5zb3J0KCkuam9pbignOycpO1xuICByZXR1cm4ge1xuICAgIGhlYWRlcnM6IE9iamVjdC5hc3NpZ24oe30sIHNpZ25pbmdIZWFkZXJzLCB7XG4gICAgICBhdXRob3JpemF0aW9uOiAnQVdTNC1ITUFDLVNIQTI1NiBDcmVkZW50aWFsPScgKyBvcHRpb25zLmNyZWRlbnRpYWxzLmFjY2Vzc0tleUlkICsgJy8nICsgc2NvcGUgK1xuICAgICAgICAnLCBTaWduZWRIZWFkZXJzPScgKyBzaWduZWRIZWFkZXJzICsgJywgU2lnbmF0dXJlPScgKyBzaWduYXR1cmVcbiAgICB9KSxcbiAgICBxdWVyeVN0cmluZzogcXVlcnlTdHJpbmcsXG4gICAgY2Fub25pY2FsUmVxdWVzdDogY2Fub25pY2FsXG4gIH07XG59XG5cbmZ1bmN0aW9uIGJ1aWxkVXJsKGhvc3QsIHBhdGgsIHF1ZXJ5U3RyaW5nKSB7XG4gIHZhciB1cmwgPSAnaHR0cHM6Ly8nICsgaG9zdCArIHBhdGg7XG4gIGlmIChxdWVyeVN0cmluZykge1xuICAgIHVybCArPSAnPycgKyBxdWVyeVN0cmluZztcbiAgfVxuICByZXR1cm4gdXJsO1xufVxuXG5hc3luYyBmdW5jdGlvbiBtaWNyb3ZtUmVxdWVzdChvcHRpb25zKSB7XG4gIC8vIG9wdGlvbnM6IG1ldGhvZCwgcGF0aCwgcXVlcnksIHJlZ2lvbiwgbm93LCBmZXRjaEltcGxcbiAgdmFyIGhvc3QgPSAnbGFtYmRhLicgKyBvcHRpb25zLnJlZ2lvbiArICcuYW1hem9uYXdzLmNvbSc7XG4gIHZhciBzaWduZWQgPSBzaWduVjQoe1xuICAgIG1ldGhvZDogb3B0aW9ucy5tZXRob2QsXG4gICAgcGF0aDogb3B0aW9ucy5wYXRoLFxuICAgIHF1ZXJ5OiBvcHRpb25zLnF1ZXJ5IHx8IHt9LFxuICAgIGhvc3Q6IGhvc3QsXG4gICAgcmVnaW9uOiBvcHRpb25zLnJlZ2lvbixcbiAgICBub3c6IG9wdGlvbnMubm93LFxuICAgIHBheWxvYWRIYXNoOiBFTVBUWV9TSEEyNTYsXG4gICAgY3JlZGVudGlhbHM6IGNyZWRlbnRpYWxzKClcbiAgfSk7XG4gIHZhciB1cmwgPSBidWlsZFVybChob3N0LCBvcHRpb25zLnBhdGgsIHNpZ25lZC5xdWVyeVN0cmluZyk7XG4gIHZhciByZXNwb25zZSA9IGF3YWl0IG9wdGlvbnMuZmV0Y2hJbXBsKHVybCwge1xuICAgIG1ldGhvZDogb3B0aW9ucy5tZXRob2QsXG4gICAgaGVhZGVyczogc2lnbmVkLmhlYWRlcnNcbiAgfSk7XG4gIHZhciBib2R5VGV4dCA9IGF3YWl0IHJlc3BvbnNlLnRleHQoKTtcbiAgdmFyIHBhcnNlZCA9IG51bGw7XG4gIGlmIChib2R5VGV4dCkge1xuICAgIHRyeSB7XG4gICAgICBwYXJzZWQgPSBKU09OLnBhcnNlKGJvZHlUZXh0KTtcbiAgICB9IGNhdGNoIChlcnIpIHtcbiAgICAgIHBhcnNlZCA9IG51bGw7XG4gICAgfVxuICB9XG4gIGlmICghcmVzcG9uc2Uub2spIHtcbiAgICB2YXIgZXJyb3IgPSBuZXcgRXJyb3IoJ21pY3Jvdm0taW1hZ2UtcHJ1bmU6ICcgKyBvcHRpb25zLm1ldGhvZCArICcgJyArIG9wdGlvbnMucGF0aCArICcgZmFpbGVkIHdpdGggSFRUUCAnICsgcmVzcG9uc2Uuc3RhdHVzICsgJzogJyArIGJvZHlUZXh0KTtcbiAgICBlcnJvci5zdGF0dXNDb2RlID0gcmVzcG9uc2Uuc3RhdHVzO1xuICAgIHRocm93IGVycm9yO1xuICB9XG4gIHJldHVybiBwYXJzZWQ7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIGxpc3RNaWNyb3ZtSW1hZ2VWZXJzaW9ucyhvcHRpb25zKSB7XG4gIC8vIG9wdGlvbnM6IGltYWdlSWRlbnRpZmllciwgcmVnaW9uLCBub3csIGZldGNoSW1wbCwgbmV4dFRva2VuLCBtYXhSZXN1bHRzLCBsb2dJbXBsXG4gIHZhciBsb2dJbXBsID0gb3B0aW9ucy5sb2dJbXBsIHx8IGxvZztcbiAgdmFyIHF1ZXJ5ID0ge307XG4gIGlmIChvcHRpb25zLm1heFJlc3VsdHMgIT09IHVuZGVmaW5lZCAmJiBvcHRpb25zLm1heFJlc3VsdHMgIT09IG51bGwpIHtcbiAgICBxdWVyeS5tYXhSZXN1bHRzID0gU3RyaW5nKG9wdGlvbnMubWF4UmVzdWx0cyk7XG4gIH1cbiAgaWYgKG9wdGlvbnMubmV4dFRva2VuKSB7XG4gICAgcXVlcnkubmV4dFRva2VuID0gb3B0aW9ucy5uZXh0VG9rZW47XG4gIH1cbiAgdmFyIHBhdGggPSBBUElfUEFUSF9QUkVGSVggKyAnLycgKyBlc2NhcGVQYXRoQ29tcG9uZW50KG9wdGlvbnMuaW1hZ2VJZGVudGlmaWVyKSArICcvdmVyc2lvbnMnO1xuICB2YXIgcGFyc2VkO1xuICB0cnkge1xuICAgIHBhcnNlZCA9IGF3YWl0IG1pY3Jvdm1SZXF1ZXN0KHtcbiAgICAgIG1ldGhvZDogJ0dFVCcsXG4gICAgICBwYXRoOiBwYXRoLFxuICAgICAgcXVlcnk6IHF1ZXJ5LFxuICAgICAgcmVnaW9uOiBvcHRpb25zLnJlZ2lvbixcbiAgICAgIG5vdzogb3B0aW9ucy5ub3csXG4gICAgICBmZXRjaEltcGw6IG9wdGlvbnMuZmV0Y2hJbXBsXG4gICAgfSk7XG4gIH0gY2F0Y2ggKGVycikge1xuICAgIC8vIEEgZnJlc2ggc3RhY2sgQ1JFQVRFIHJ1bnMgdGhlIHBydW5lIGN1c3RvbSByZXNvdXJjZSBiZWZvcmVcbiAgICAvLyBBV1M6OkxhbWJkYTo6TWljcm92bUltYWdlIGV4aXN0cywgc28gdGhlIGNvbnRyb2wgcGxhbmUgYW5zd2VycyB0aGVcbiAgICAvLyB2ZXJzaW9uIGxpc3Qgd2l0aCA0MDQgKFJlc291cmNlTm90Rm91bmRFeGNlcHRpb24pLiBUaGVyZSBpcyBub3RoaW5nXG4gICAgLy8gdG8gcHJ1bmUgeWV0OiB0cmVhdCBhIDQwNCBvbiB0aGUgbGlzdCBhcyBzdWNjZXNzIHdpdGggemVybyB2ZXJzaW9ucy5cbiAgICAvLyBUaGlzIGlzIGRlbGliZXJhdGVseSBub3QgYSBibGFua2V0IENyZWF0ZSBza2lwLCBzbyBhIHJlLWludm9jYXRpb25cbiAgICAvLyBhZnRlciBwYXJ0aWFsIHN0YXRlIChpbWFnZSBleGlzdHMsIGxpc3Qgc3VjY2VlZHMpIHN0aWxsIHBydW5lcy5cbiAgICAvLyBBbnkgb3RoZXIgbGlzdCBmYWlsdXJlIChhdXRoLCB0cmFuc3BvcnQsIHNlcnZpY2UpIHN0aWxsIGZhaWxzIGxvdWRseS5cbiAgICBpZiAoZXJyICYmIGVyci5zdGF0dXNDb2RlID09PSA0MDQpIHtcbiAgICAgIGxvZ0ltcGwoJ2xpc3QgcmV0dXJuZWQgNDA0OiBpbWFnZSBub3QgcHJlc2VudDsgbm90aGluZyB0byBwcnVuZScpO1xuICAgICAgcmV0dXJuIHsgaXRlbXM6IFtdLCBuZXh0VG9rZW46IHVuZGVmaW5lZCB9O1xuICAgIH1cbiAgICB0aHJvdyBlcnI7XG4gIH1cbiAgcmV0dXJuIHtcbiAgICBpdGVtczogcGFyc2VkICYmIEFycmF5LmlzQXJyYXkocGFyc2VkLml0ZW1zKSA/IHBhcnNlZC5pdGVtcyA6IFtdLFxuICAgIG5leHRUb2tlbjogcGFyc2VkICYmIHBhcnNlZC5uZXh0VG9rZW4gPyBwYXJzZWQubmV4dFRva2VuIDogdW5kZWZpbmVkXG4gIH07XG59XG5cbmFzeW5jIGZ1bmN0aW9uIGRlbGV0ZU1pY3Jvdm1JbWFnZVZlcnNpb24ob3B0aW9ucykge1xuICAvLyBvcHRpb25zOiBpbWFnZUlkZW50aWZpZXIsIGltYWdlVmVyc2lvbiwgcmVnaW9uLCBub3csIGZldGNoSW1wbFxuICB2YXIgcGF0aCA9IEFQSV9QQVRIX1BSRUZJWCArICcvJyArIGVzY2FwZVBhdGhDb21wb25lbnQob3B0aW9ucy5pbWFnZUlkZW50aWZpZXIpICsgJy92ZXJzaW9ucy8nICsgZXNjYXBlUGF0aENvbXBvbmVudChvcHRpb25zLmltYWdlVmVyc2lvbik7XG4gIGF3YWl0IG1pY3Jvdm1SZXF1ZXN0KHtcbiAgICBtZXRob2Q6ICdERUxFVEUnLFxuICAgIHBhdGg6IHBhdGgsXG4gICAgcXVlcnk6IHt9LFxuICAgIHJlZ2lvbjogb3B0aW9ucy5yZWdpb24sXG4gICAgbm93OiBvcHRpb25zLm5vdyxcbiAgICBmZXRjaEltcGw6IG9wdGlvbnMuZmV0Y2hJbXBsXG4gIH0pO1xufVxuXG5hc3luYyBmdW5jdGlvbiBnZXRNaWNyb3ZtSW1hZ2Uob3B0aW9ucykge1xuICAvLyBvcHRpb25zOiBpbWFnZUlkZW50aWZpZXIsIHJlZ2lvbiwgbm93LCBmZXRjaEltcGxcbiAgLy8gU2FtZSBwYXRoL1VSTCBjb25zdHJ1Y3Rpb24gYXMgdGhlIHZlcnNpb24gbGlzdCwgbWludXMgdGhlICcvdmVyc2lvbnMnXG4gIC8vIHN1ZmZpeDogR0VUIC8yMDI1LTA5LTA5L21pY3Jvdm0taW1hZ2VzL3tpbWFnZUlkZW50aWZpZXJ9IHdpdGggbm8gcXVlcnkuXG4gIHZhciBwYXRoID0gQVBJX1BBVEhfUFJFRklYICsgJy8nICsgZXNjYXBlUGF0aENvbXBvbmVudChvcHRpb25zLmltYWdlSWRlbnRpZmllcik7XG4gIHJldHVybiBtaWNyb3ZtUmVxdWVzdCh7XG4gICAgbWV0aG9kOiAnR0VUJyxcbiAgICBwYXRoOiBwYXRoLFxuICAgIHF1ZXJ5OiB7fSxcbiAgICByZWdpb246IG9wdGlvbnMucmVnaW9uLFxuICAgIG5vdzogb3B0aW9ucy5ub3csXG4gICAgZmV0Y2hJbXBsOiBvcHRpb25zLmZldGNoSW1wbFxuICB9KTtcbn1cblxuYXN5bmMgZnVuY3Rpb24gbGlzdEFsbFZlcnNpb25zKG9wdGlvbnMpIHtcbiAgdmFyIHZlcnNpb25zID0gW107XG4gIHZhciBuZXh0VG9rZW4gPSB1bmRlZmluZWQ7XG4gIHZhciBwYWdlTnVtYmVyID0gMDtcbiAgd2hpbGUgKHRydWUpIHtcbiAgICBwYWdlTnVtYmVyICs9IDE7XG4gICAgaWYgKHBhZ2VOdW1iZXIgPiAxMDAwKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoJ21pY3Jvdm0taW1hZ2UtcHJ1bmU6IHZlcnNpb24gbGlzdGluZyBleGNlZWRlZCBwYWdpbmF0aW9uIGd1YXJkJyk7XG4gICAgfVxuICAgIHZhciBwYWdlID0gYXdhaXQgbGlzdE1pY3Jvdm1JbWFnZVZlcnNpb25zKHtcbiAgICAgIGltYWdlSWRlbnRpZmllcjogb3B0aW9ucy5pbWFnZUlkZW50aWZpZXIsXG4gICAgICByZWdpb246IG9wdGlvbnMucmVnaW9uLFxuICAgICAgbm93OiBvcHRpb25zLm5vdyxcbiAgICAgIGZldGNoSW1wbDogb3B0aW9ucy5mZXRjaEltcGwsXG4gICAgICBuZXh0VG9rZW46IG5leHRUb2tlbixcbiAgICAgIG1heFJlc3VsdHM6IE1BWF9SRVNVTFRTLFxuICAgICAgbG9nSW1wbDogb3B0aW9ucy5sb2dJbXBsXG4gICAgfSk7XG4gICAgdmVyc2lvbnMgPSB2ZXJzaW9ucy5jb25jYXQocGFnZS5pdGVtcyB8fCBbXSk7XG4gICAgbmV4dFRva2VuID0gcGFnZS5uZXh0VG9rZW47XG4gICAgaWYgKCFuZXh0VG9rZW4pIHtcbiAgICAgIGJyZWFrO1xuICAgIH1cbiAgfVxuICByZXR1cm4gdmVyc2lvbnM7XG59XG5cbmZ1bmN0aW9uIGNyZWF0ZWRBdEVwb2NoU2Vjb25kcyhpdGVtKSB7XG4gIHZhciB2YWx1ZSA9IGl0ZW0gJiYgaXRlbS5jcmVhdGVkQXQ7XG4gIGlmICh0eXBlb2YgdmFsdWUgPT09ICdudW1iZXInKSB7XG4gICAgcmV0dXJuIHZhbHVlO1xuICB9XG4gIGlmICh0eXBlb2YgdmFsdWUgPT09ICdzdHJpbmcnKSB7XG4gICAgdmFyIHBhcnNlZCA9IERhdGUucGFyc2UodmFsdWUpO1xuICAgIGlmICghaXNOYU4ocGFyc2VkKSkge1xuICAgICAgcmV0dXJuIHBhcnNlZCAvIDEwMDA7XG4gICAgfVxuICB9XG4gIHJldHVybiAwO1xufVxuXG5mdW5jdGlvbiB2ZXJzaW9uTnVtYmVyKHZhbHVlKSB7XG4gIGlmICgvXlxcXFxkKyQvLnRlc3QodmFsdWUpKSB7XG4gICAgcmV0dXJuIHBhcnNlSW50KHZhbHVlLCAxMCk7XG4gIH1cbiAgcmV0dXJuIE5hTjtcbn1cblxuZnVuY3Rpb24gY29tcGFyZVZlcnNpb25zKGEsIGIpIHtcbiAgdmFyIG5hID0gdmVyc2lvbk51bWJlcihhKTtcbiAgdmFyIG5iID0gdmVyc2lvbk51bWJlcihiKTtcbiAgaWYgKCFpc05hTihuYSkgJiYgIWlzTmFOKG5iKSkge1xuICAgIHJldHVybiBuYSAtIG5iO1xuICB9XG4gIGlmIChhID09PSBiKSB7XG4gICAgcmV0dXJuIDA7XG4gIH1cbiAgcmV0dXJuIGEgPCBiID8gLTEgOiAxO1xufVxuXG5mdW5jdGlvbiBrZWVwQWN0aXZlVmVyc2lvbnModmVyc2lvbnMpIHtcbiAgLy8gS2VlcHMgdGhlIHR3byBuZXdlc3QgQUNUSVZFIHZlcnNpb25zIChuZXdlc3QgZmlyc3QpLiBSdW5uaW5nIE1pY3JvVk1zIG1heVxuICAvLyBzdGlsbCByZWZlcmVuY2UgdGhlIHByZXZpb3VzbHkgYWN0aXZlIHZlcnNpb24sIHNvIGtlZXBpbmcgb25seSB0aGUgbmV3ZXN0XG4gIC8vIHdvdWxkIHJlbHkgZW50aXJlbHkgb24gc2VydmljZS1zaWRlIHJlZnVzYWwgKDQwOSkgdG8gcHJvdGVjdCBydW5uaW5nIFZNcztcbiAgLy8ga2VlcGluZyB0aGUgcHJldmlvdXMgQUNUSVZFIHZlcnNpb24gYXMgYSBzYWZldHkgY29weSBzdGlsbCBib3VuZHMgdGhlXG4gIC8vIHZlcnNpb24gY291bnQgKGV2ZXJ5dGhpbmcgb2xkZXIgaXMgcHJ1bmVkIG9uIGV2ZXJ5IGRlcGxveSkuXG4gIHZhciBhY3RpdmUgPSBbXTtcbiAgZm9yICh2YXIgaSA9IDA7IGkgPCB2ZXJzaW9ucy5sZW5ndGg7IGkrKykge1xuICAgIHZhciBpdGVtID0gdmVyc2lvbnNbaV07XG4gICAgaWYgKCFpdGVtKSB7XG4gICAgICBjb250aW51ZTtcbiAgICB9XG4gICAgaWYgKFN0cmluZyhpdGVtLnN0YXR1cyB8fCAnJykudG9VcHBlckNhc2UoKSAhPT0gJ0FDVElWRScpIHtcbiAgICAgIGNvbnRpbnVlO1xuICAgIH1cbiAgICBhY3RpdmUucHVzaChpdGVtKTtcbiAgfVxuICBhY3RpdmUuc29ydChmdW5jdGlvbiAoYSwgYikge1xuICAgIHZhciBhYyA9IGNyZWF0ZWRBdEVwb2NoU2Vjb25kcyhhKTtcbiAgICB2YXIgYmMgPSBjcmVhdGVkQXRFcG9jaFNlY29uZHMoYik7XG4gICAgaWYgKGFjICE9PSBiYykge1xuICAgICAgcmV0dXJuIGJjIC0gYWM7XG4gICAgfVxuICAgIC8vIFNhbWUgY3JlYXRlZEF0OiBoaWdoZXIgdmVyc2lvbiBudW1iZXIgZmlyc3QuXG4gICAgcmV0dXJuIGNvbXBhcmVWZXJzaW9ucyhTdHJpbmcoYi5pbWFnZVZlcnNpb24gfHwgJycpLCBTdHJpbmcoYS5pbWFnZVZlcnNpb24gfHwgJycpKTtcbiAgfSk7XG4gIHJldHVybiBhY3RpdmUuc2xpY2UoMCwgMik7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHBydW5lTWljcm92bUltYWdlVmVyc2lvbnMob3B0aW9ucykge1xuICAvLyBvcHRpb25zOiBpbWFnZUlkZW50aWZpZXIsIHJlZ2lvbiwgbm93LCBmZXRjaEltcGwsIGxvZ0ltcGxcbiAgdmFyIGxvZ0ltcGwgPSBvcHRpb25zLmxvZ0ltcGwgfHwgbG9nO1xuICAvLyBBIGxpc3QgZmFpbHVyZSAoYXV0aCwgdHJhbnNwb3J0LCBzZXJ2aWNlKSBtdXN0IGZhaWwgdGhlIGRlcGxveW1lbnQgbG91ZGx5O1xuICAvLyBzaWxlbnQgcXVvdGEgZGVidCBpcyB0aGUgZmFpbHVyZSBtb2RlIHRoaXMgaGFuZGxlciBleGlzdHMgdG8gcHJldmVudC4gVGhlXG4gIC8vIHNpbmdsZSBleGNlcHRpb24gaXMgYSA0MDQgb24gdGhlIGxpc3QsIGhhbmRsZWQgaW5zaWRlIGxpc3RNaWNyb3ZtSW1hZ2VWZXJzaW9uczpcbiAgLy8gdGhlIGltYWdlIGRvZXMgbm90IGV4aXN0IHlldCAoZnJlc2ggc3RhY2sgQ1JFQVRFKSBhbmQgdGhlcmUgaXMgbm90aGluZyB0byBwcnVuZS5cbiAgdmFyIHZlcnNpb25zID0gYXdhaXQgbGlzdEFsbFZlcnNpb25zKG9wdGlvbnMpO1xuICB2YXIga2VlcCA9IGtlZXBBY3RpdmVWZXJzaW9ucyh2ZXJzaW9ucyk7XG4gIHZhciBrZWVwU2V0ID0ge307XG4gIHZhciBrZXB0TGFiZWwgPSAnPG5vbmU+JztcbiAgZm9yICh2YXIgaiA9IDA7IGogPCBrZWVwLmxlbmd0aDsgaisrKSB7XG4gICAgdmFyIGtlcHRWZXJzaW9uID0gU3RyaW5nKGtlZXBbal0uaW1hZ2VWZXJzaW9uIHx8ICcnKTtcbiAgICBrZWVwU2V0W2tlcHRWZXJzaW9uXSA9IHRydWU7XG4gICAga2VwdExhYmVsID0ga2VwdExhYmVsID09PSAnPG5vbmU+JyA/IGtlcHRWZXJzaW9uIDoga2VwdExhYmVsICsgJywnICsga2VwdFZlcnNpb247XG4gIH1cbiAgdmFyIGRlbGV0ZWQgPSAwO1xuICB2YXIgc2tpcHBlZCA9IDA7XG4gIGZvciAodmFyIGkgPSAwOyBpIDwgdmVyc2lvbnMubGVuZ3RoOyBpKyspIHtcbiAgICB2YXIgaXRlbSA9IHZlcnNpb25zW2ldO1xuICAgIGlmICghaXRlbSkge1xuICAgICAgY29udGludWU7XG4gICAgfVxuICAgIHZhciB2ZXJzaW9uID0gU3RyaW5nKGl0ZW0uaW1hZ2VWZXJzaW9uIHx8ICcnKTtcbiAgICBpZiAoIXZlcnNpb24pIHtcbiAgICAgIGNvbnRpbnVlO1xuICAgIH1cbiAgICBpZiAoa2VlcFNldFt2ZXJzaW9uXSkge1xuICAgICAgY29udGludWU7XG4gICAgfVxuICAgIHRyeSB7XG4gICAgICBhd2FpdCBkZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uKHtcbiAgICAgICAgaW1hZ2VJZGVudGlmaWVyOiBvcHRpb25zLmltYWdlSWRlbnRpZmllcixcbiAgICAgICAgaW1hZ2VWZXJzaW9uOiB2ZXJzaW9uLFxuICAgICAgICByZWdpb246IG9wdGlvbnMucmVnaW9uLFxuICAgICAgICBub3c6IG9wdGlvbnMubm93LFxuICAgICAgICBmZXRjaEltcGw6IG9wdGlvbnMuZmV0Y2hJbXBsXG4gICAgICB9KTtcbiAgICAgIGRlbGV0ZWQgKz0gMTtcbiAgICB9IGNhdGNoIChlcnIpIHtcbiAgICAgIC8vIFRoZSBzZXJ2aWNlIGNhbiByZWZ1c2UgYSBkZWxldGlvbiB3aGlsZSBhIHZlcnNpb24gaXMgc3RpbGwgaW4gdXNlIGJ5XG4gICAgICAvLyBydW5uaW5nIE1pY3JvVk1zLiBBIHJlZnVzYWwgbXVzdCBub3QgZmFpbCB0aGUgZGVwbG95bWVudDogbG9nIGl0IGFuZFxuICAgICAgLy8ga2VlcCBnb2luZy4gVGhlIG5leHQgZGVwbG95bWVudCByZXRyaWVzIHRoZSB2ZXJzaW9uLlxuICAgICAgc2tpcHBlZCArPSAxO1xuICAgICAgbG9nSW1wbCgnc2tpcHBpbmcgdmVyc2lvbiAnICsgdmVyc2lvbiArICc6ICcgKyAoZXJyICYmIGVyci5tZXNzYWdlID8gZXJyLm1lc3NhZ2UgOiBTdHJpbmcoZXJyKSkpO1xuICAgIH1cbiAgfVxuICB2YXIgc3VtbWFyeSA9IHtcbiAgICB2ZXJzaW9uc1NlZW46IHZlcnNpb25zLmxlbmd0aCxcbiAgICB2ZXJzaW9uc0RlbGV0ZWQ6IGRlbGV0ZWQsXG4gICAgdmVyc2lvbnNTa2lwcGVkOiBza2lwcGVkXG4gIH07XG4gIGxvZ0ltcGwoJ3BydW5lIHN1bW1hcnk6IHZlcnNpb25zIHNlZW49JyArIHN1bW1hcnkudmVyc2lvbnNTZWVuICsgJyBkZWxldGVkPScgKyBzdW1tYXJ5LnZlcnNpb25zRGVsZXRlZCArICcgc2tpcHBlZD0nICsgc3VtbWFyeS52ZXJzaW9uc1NraXBwZWQgKyAnIGtlcHQ9JyArIGtlcHRMYWJlbCk7XG4gIHJldHVybiBzdW1tYXJ5O1xufVxuXG5mdW5jdGlvbiBkZWZhdWx0U2xlZXAobXMpIHtcbiAgcmV0dXJuIG5ldyBQcm9taXNlKGZ1bmN0aW9uIChyZXNvbHZlKSB7XG4gICAgc2V0VGltZW91dChyZXNvbHZlLCBtcyk7XG4gIH0pO1xufVxuXG5mdW5jdGlvbiBjbGFzc2lmeUltYWdlU3RhdGUoc3RhdGUpIHtcbiAgdmFyIG5vcm1hbGl6ZWQgPSBTdHJpbmcoc3RhdGUgPT09IHVuZGVmaW5lZCB8fCBzdGF0ZSA9PT0gbnVsbCA/ICcnIDogc3RhdGUpLnRvVXBwZXJDYXNlKCk7XG4gIGlmIChJTUFHRV9TVEFCTEVfU1RBVEVTW25vcm1hbGl6ZWRdKSB7XG4gICAgcmV0dXJuICdzdGFibGUnO1xuICB9XG4gIGlmIChJTUFHRV9GQUlMRURfU1RBVEVTW25vcm1hbGl6ZWRdKSB7XG4gICAgcmV0dXJuICdmYWlsZWQnO1xuICB9XG4gIC8vIFRyYW5zaXRpb25hbCBzdGF0ZXMgKENSRUFUSU5HLCBVUERBVElORywgREVMRVRJTkcpIGFuZCBhbnkgc3RhdGUgc3RyaW5nXG4gIC8vIHRoZSBwaW5uZWQgbW9kZWwgZG9lcyBub3QgbmFtZSBhcmUgbmV2ZXIgdHJlYXRlZCBhcyBzZXR0bGVkLlxuICByZXR1cm4gJ3Vuc2V0dGxlZCc7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHdhaXRGb3JNaWNyb3ZtSW1hZ2VTZXR0bGVkKG9wdGlvbnMpIHtcbiAgLy8gb3B0aW9uczogaW1hZ2VJZGVudGlmaWVyLCByZWdpb24sIG5vdywgZmV0Y2hJbXBsLCBsb2dJbXBsLCBub3dNc0ZuLFxuICAvLyAgICAgICAgICBzbGVlcEltcGwsIHZlcnNpb25zRGVsZXRlZFxuICAvL1xuICAvLyBEZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uIGlzIGFzeW5jaHJvbm91cyB3aXRoIHJlc3BlY3QgdG8gdGhlIHBhcmVudCBpbWFnZVxuICAvLyBzdGF0ZTogdGhlIGltYWdlIGxlYXZlcyBpdHMgc3RhYmxlIHN0YXRlIGZvciBzZXZlcmFsIHNlY29uZHMgYWZ0ZXIgdGhlXG4gIC8vIGRlbGV0ZSBjYWxsIHJldHVybnMsIGFuZCBhbiB1cGRhdGUgaXNzdWVkIGluIHRoYXQgd2luZG93IGlzIHJlZnVzZWQgYnkgdGhlXG4gIC8vIGNvbnRyb2wgcGxhbmUuIFBvbGwgdGhlIHBhcmVudCBpbWFnZSB1bnRpbCBpdCBpcyB0ZXJtaW5hbCBhbmQgdXBkYXRhYmxlXG4gIC8vIGFnYWluIHNvIHRoZSBjdXN0b20gcmVzb3VyY2UgKGFuZCB0aGVyZWZvcmUgdGhlIERlcGVuZHNPbiBlZGdlIHRvIHRoZVxuICAvLyBpbWFnZSByZXNvdXJjZSkgb25seSBjb21wbGV0ZXMgb25jZSB0aGUgaW1hZ2UgY2FuIGJlIHVwZGF0ZWQuXG4gIHZhciBsb2dJbXBsID0gb3B0aW9ucy5sb2dJbXBsIHx8IGxvZztcbiAgdmFyIG5vd01zRm4gPSBvcHRpb25zLm5vd01zRm4gfHwgZnVuY3Rpb24gKCkgeyByZXR1cm4gRGF0ZS5ub3coKTsgfTtcbiAgdmFyIHNsZWVwSW1wbCA9IG9wdGlvbnMuc2xlZXBJbXBsIHx8IGRlZmF1bHRTbGVlcDtcbiAgdmFyIHN0YXJ0ZWRBdCA9IG5vd01zRm4oKTtcbiAgdmFyIGF0dGVtcHQgPSAwO1xuICB3aGlsZSAodHJ1ZSkge1xuICAgIGF0dGVtcHQgKz0gMTtcbiAgICB2YXIgaW1hZ2UgPSBudWxsO1xuICAgIHZhciByZWFkRmFpbGVkID0gZmFsc2U7XG4gICAgdHJ5IHtcbiAgICAgIGltYWdlID0gYXdhaXQgZ2V0TWljcm92bUltYWdlKHtcbiAgICAgICAgaW1hZ2VJZGVudGlmaWVyOiBvcHRpb25zLmltYWdlSWRlbnRpZmllcixcbiAgICAgICAgcmVnaW9uOiBvcHRpb25zLnJlZ2lvbixcbiAgICAgICAgbm93OiBvcHRpb25zLm5vdyxcbiAgICAgICAgZmV0Y2hJbXBsOiBvcHRpb25zLmZldGNoSW1wbFxuICAgICAgfSk7XG4gICAgfSBjYXRjaCAoZXJyKSB7XG4gICAgICB2YXIgc3RhdHVzID0gZXJyICYmIHR5cGVvZiBlcnIuc3RhdHVzQ29kZSA9PT0gJ251bWJlcicgPyBlcnIuc3RhdHVzQ29kZSA6IDA7XG4gICAgICBpZiAoc3RhdHVzID09PSA0MDQpIHtcbiAgICAgICAgaWYgKCFvcHRpb25zLnZlcnNpb25zRGVsZXRlZCkge1xuICAgICAgICAgIC8vIE5vdGhpbmcgd2FzIGRlbGV0ZWQgYW5kIHRoZSBpbWFnZSBpcyBub3QgdGhlcmU6IGEgZnJlc2ggc3RhY2tcbiAgICAgICAgICAvLyBDUkVBVEUgcnVucyB0aGUgcHJ1bmUgYmVmb3JlIEFXUzo6TGFtYmRhOjpNaWNyb3ZtSW1hZ2UgZXhpc3RzLCBzb1xuICAgICAgICAgIC8vIHRoZXJlIGlzIG5vIHBhcmVudCBpbWFnZSBzdGF0ZSB0byBzZXR0bGUuXG4gICAgICAgICAgbG9nSW1wbCgnaW1hZ2Ugbm90IHByZXNlbnQgYWZ0ZXIgYSBwcnVuZSB0aGF0IGRlbGV0ZWQgbm90aGluZzsgbm90aGluZyB0byBzZXR0bGUnKTtcbiAgICAgICAgICByZXR1cm4geyBzdGF0ZTogJycsIGF0dGVtcHRzOiBhdHRlbXB0IH07XG4gICAgICAgIH1cbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKCdtaWNyb3ZtLWltYWdlLXBydW5lOiBpbWFnZSBkaXNhcHBlYXJlZCB3aGlsZSB3YWl0aW5nIGZvciBhIHN0YWJsZSBzdGF0ZSBhZnRlciBkZWxldGluZyAnICsgb3B0aW9ucy52ZXJzaW9uc0RlbGV0ZWQgKyAnIHZlcnNpb24ocyk6ICcgKyAoZXJyICYmIGVyci5tZXNzYWdlID8gZXJyLm1lc3NhZ2UgOiBTdHJpbmcoZXJyKSkpO1xuICAgICAgfVxuICAgICAgaWYgKHN0YXR1cyA+PSA1MDApIHtcbiAgICAgICAgLy8gQSA1eHggcmVhZCBpcyBhIHRyYW5zaWVudCBjb250cm9sLXBsYW5lIGJsaXA6IGxvZyBpdCBhbmQga2VlcFxuICAgICAgICAvLyBwb2xsaW5nIHVudGlsIHRoZSBkZWFkbGluZS5cbiAgICAgICAgcmVhZEZhaWxlZCA9IHRydWU7XG4gICAgICAgIGxvZ0ltcGwoJ2ltYWdlIHN0YXRlIHJlYWQgZmFpbGVkIHdpdGggSFRUUCAnICsgc3RhdHVzICsgJyAoYXR0ZW1wdCAnICsgYXR0ZW1wdCArICcpOyByZXRyeWluZycpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgLy8gQW55IG90aGVyIHJlYWQgZmFpbHVyZSAoNDAzIElBTSBtaXNjb25maWd1cmF0aW9uLCB0cmFuc3BvcnQgZXJyb3IpXG4gICAgICAgIC8vIGZhaWxzIHRoZSBkZXBsb3ltZW50IGltbWVkaWF0ZWx5OiBwb2xsaW5nIHdvdWxkIG9ubHkgaGlkZSBpdC5cbiAgICAgICAgdGhyb3cgZXJyO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoIXJlYWRGYWlsZWQpIHtcbiAgICAgIHZhciBzdGF0ZSA9IFN0cmluZyhpbWFnZSAmJiBpbWFnZS5zdGF0ZSAhPT0gdW5kZWZpbmVkICYmIGltYWdlLnN0YXRlICE9PSBudWxsID8gaW1hZ2Uuc3RhdGUgOiAnJykudG9VcHBlckNhc2UoKTtcbiAgICAgIGxvZ0ltcGwoJ2ltYWdlIHN0YXRlIGFmdGVyIHBydW5lOiAnICsgKHN0YXRlIHx8ICc8bm9uZT4nKSArICcgKGF0dGVtcHQgJyArIGF0dGVtcHQgKyAnKScpO1xuICAgICAgdmFyIGtpbmQgPSBjbGFzc2lmeUltYWdlU3RhdGUoc3RhdGUpO1xuICAgICAgaWYgKGtpbmQgPT09ICdzdGFibGUnKSB7XG4gICAgICAgIHJldHVybiB7IHN0YXRlOiBzdGF0ZSwgYXR0ZW1wdHM6IGF0dGVtcHQgfTtcbiAgICAgIH1cbiAgICAgIGlmIChraW5kID09PSAnZmFpbGVkJykge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ21pY3Jvdm0taW1hZ2UtcHJ1bmU6IGltYWdlIHN0YXRlICcgKyBzdGF0ZSArICcgY2Fubm90IGJlIHVwZGF0ZWQ7IHJlZnVzaW5nIHRvIGNvbnRpbnVlJyk7XG4gICAgICB9XG4gICAgfVxuICAgIHZhciBlbGFwc2VkID0gbm93TXNGbigpIC0gc3RhcnRlZEF0O1xuICAgIGlmIChlbGFwc2VkID49IElNQUdFX1NFVFRMRV9ERUFETElORV9NUykge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKCdtaWNyb3ZtLWltYWdlLXBydW5lOiBpbWFnZSBzdGF0ZSBkaWQgbm90IHNldHRsZSB3aXRoaW4gJyArIElNQUdFX1NFVFRMRV9ERUFETElORV9NUyArICdtcyAoYXR0ZW1wdHM9JyArIGF0dGVtcHQgKyAnKScpO1xuICAgIH1cbiAgICB2YXIgcmVtYWluaW5nID0gSU1BR0VfU0VUVExFX0RFQURMSU5FX01TIC0gZWxhcHNlZDtcbiAgICBhd2FpdCBzbGVlcEltcGwocmVtYWluaW5nIDwgSU1BR0VfU0VUVExFX1BPTExfSU5URVJWQUxfTVMgPyByZW1haW5pbmcgOiBJTUFHRV9TRVRUTEVfUE9MTF9JTlRFUlZBTF9NUyk7XG4gIH1cbn1cblxuYXN5bmMgZnVuY3Rpb24gcHJ1bmVBbmRTZXR0bGUob3B0aW9ucykge1xuICAvLyBvcHRpb25zOiBpbWFnZUlkZW50aWZpZXIsIHJlZ2lvbiwgbm93LCBmZXRjaEltcGwsIGxvZ0ltcGwsIG5vd01zRm4sIHNsZWVwSW1wbFxuICB2YXIgc3VtbWFyeSA9IGF3YWl0IHBydW5lTWljcm92bUltYWdlVmVyc2lvbnMoe1xuICAgIGltYWdlSWRlbnRpZmllcjogb3B0aW9ucy5pbWFnZUlkZW50aWZpZXIsXG4gICAgcmVnaW9uOiBvcHRpb25zLnJlZ2lvbixcbiAgICBub3c6IG9wdGlvbnMubm93LFxuICAgIGZldGNoSW1wbDogb3B0aW9ucy5mZXRjaEltcGwsXG4gICAgbG9nSW1wbDogb3B0aW9ucy5sb2dJbXBsXG4gIH0pO1xuICBhd2FpdCB3YWl0Rm9yTWljcm92bUltYWdlU2V0dGxlZCh7XG4gICAgaW1hZ2VJZGVudGlmaWVyOiBvcHRpb25zLmltYWdlSWRlbnRpZmllcixcbiAgICByZWdpb246IG9wdGlvbnMucmVnaW9uLFxuICAgIG5vdzogb3B0aW9ucy5ub3csXG4gICAgZmV0Y2hJbXBsOiBvcHRpb25zLmZldGNoSW1wbCxcbiAgICBsb2dJbXBsOiBvcHRpb25zLmxvZ0ltcGwsXG4gICAgbm93TXNGbjogb3B0aW9ucy5ub3dNc0ZuLFxuICAgIHNsZWVwSW1wbDogb3B0aW9ucy5zbGVlcEltcGwsXG4gICAgdmVyc2lvbnNEZWxldGVkOiBzdW1tYXJ5LnZlcnNpb25zRGVsZXRlZFxuICB9KTtcbiAgcmV0dXJuIHN1bW1hcnk7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIGhhbmRsZXIoZXZlbnQpIHtcbiAgLy8gRGVsZXRlIHJ1bnMgd2hpbGUgQ2xvdWRGb3JtYXRpb24gZGVsZXRlcyB0aGUgd2hvbGUgaW1hZ2UsIHNvIHRoZXJlIGlzXG4gIC8vIG5vdGhpbmcgdG8gcHJ1bmUgYW5kIHBydW5pbmcgbXVzdCBuZXZlciBibG9jayBvciBmYWlsIGRlbGV0aW9uLlxuICAvLyBDcmVhdGUvVXBkYXRlIGJvdGggcnVuIHRoZSBwcnVuZSBBTkQgd2FpdCBmb3IgdGhlIHBhcmVudCBpbWFnZSB0byByZWFjaCBhXG4gIC8vIHRlcm1pbmFsIHVwZGF0YWJsZSBzdGF0ZSBiZWZvcmUgcmV0dXJuaW5nOiBvbiBhIGZyZXNoIHN0YWNrIENSRUFURSB0aGVcbiAgLy8gaW1hZ2UgZG9lcyBub3QgZXhpc3QgeWV0LCB0aGUgdmVyc2lvbiBsaXN0IDQwNHMsIGFuZCB0aGF0IGlzIHRyZWF0ZWQgYXNcbiAgLy8gbm90aGluZyB0byBwcnVuZSwgc28gdGhlIGNyZWF0ZSBzdWNjZWVkcy5cbiAgaWYgKGV2ZW50ICYmIGV2ZW50LlJlcXVlc3RUeXBlID09PSAnRGVsZXRlJykge1xuICAgIHJldHVybiB7fTtcbiAgfVxuICB2YXIgaW1hZ2VJZGVudGlmaWVyID0gcmVxdWlyZWRFbnYoJ0FQUFRIRU9SWV9NSUNST1ZNX0lNQUdFX0FSTicpO1xuICB2YXIgcmVnaW9uID0gcmVzb2x2ZVJlZ2lvbigpO1xuICB2YXIgc3VtbWFyeSA9IGF3YWl0IHBydW5lQW5kU2V0dGxlKHtcbiAgICBpbWFnZUlkZW50aWZpZXI6IGltYWdlSWRlbnRpZmllcixcbiAgICByZWdpb246IHJlZ2lvbixcbiAgICBub3c6IG5ldyBEYXRlKCksXG4gICAgZmV0Y2hJbXBsOiBmZXRjaCxcbiAgICBsb2dJbXBsOiBsb2csXG4gICAgbm93TXNGbjogZnVuY3Rpb24gKCkgeyByZXR1cm4gRGF0ZS5ub3coKTsgfSxcbiAgICBzbGVlcEltcGw6IGRlZmF1bHRTbGVlcFxuICB9KTtcbiAgcmV0dXJuIHtcbiAgICBEYXRhOiB7XG4gICAgICBWZXJzaW9uc1NlZW46IHN1bW1hcnkudmVyc2lvbnNTZWVuLFxuICAgICAgVmVyc2lvbnNEZWxldGVkOiBzdW1tYXJ5LnZlcnNpb25zRGVsZXRlZCxcbiAgICAgIFZlcnNpb25zU2tpcHBlZDogc3VtbWFyeS52ZXJzaW9uc1NraXBwZWRcbiAgICB9XG4gIH07XG59XG5cbm1vZHVsZS5leHBvcnRzID0ge1xuICBoYW5kbGVyOiBoYW5kbGVyLFxuICBwcnVuZUFuZFNldHRsZTogcHJ1bmVBbmRTZXR0bGUsXG4gIHBydW5lTWljcm92bUltYWdlVmVyc2lvbnM6IHBydW5lTWljcm92bUltYWdlVmVyc2lvbnMsXG4gIHdhaXRGb3JNaWNyb3ZtSW1hZ2VTZXR0bGVkOiB3YWl0Rm9yTWljcm92bUltYWdlU2V0dGxlZCxcbiAgY2xhc3NpZnlJbWFnZVN0YXRlOiBjbGFzc2lmeUltYWdlU3RhdGUsXG4gIGdldE1pY3Jvdm1JbWFnZTogZ2V0TWljcm92bUltYWdlLFxuICBsaXN0TWljcm92bUltYWdlVmVyc2lvbnM6IGxpc3RNaWNyb3ZtSW1hZ2VWZXJzaW9ucyxcbiAgZGVsZXRlTWljcm92bUltYWdlVmVyc2lvbjogZGVsZXRlTWljcm92bUltYWdlVmVyc2lvbixcbiAga2VlcEFjdGl2ZVZlcnNpb25zOiBrZWVwQWN0aXZlVmVyc2lvbnMsXG4gIHNpZ25WNDogc2lnblY0LFxuICBjYW5vbmljYWxSZXF1ZXN0OiBjYW5vbmljYWxSZXF1ZXN0LFxuICBjYW5vbmljYWxVcmlQYXRoOiBjYW5vbmljYWxVcmlQYXRoLFxuICBlc2NhcGVQYXRoQ29tcG9uZW50OiBlc2NhcGVQYXRoQ29tcG9uZW50XG59O1xuYDtcbiJdfQ==