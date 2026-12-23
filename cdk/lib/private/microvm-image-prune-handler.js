"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MICROVM_IMAGE_PRUNE_HANDLER_SOURCE = void 0;
/**
 * Self-contained Lambda handler for `AppTheoryMicrovmImage` version pruning.
 *
 * The handler source is embedded as a string constant so the construct can deploy
 * it as inline Lambda code from every jsii target (TypeScript, Python, Go) without
 * a bundling or asset step. It talks to the Lambda MicroVMs control plane
 * (`ListMicrovmImageVersions` / `DeleteMicrovmImageVersion`) with raw SigV4-signed
 * HTTPS requests and has no runtime dependencies beyond the Node standard library
 * and the platform `fetch` global.
 *
 * Request shapes below mirror the pinned `lambdamicrovms` AWS SDK v1.0.0
 * (aws-sdk-go-v2 service model, smithy REST-JSON protocol):
 *
 * - ListMicrovmImageVersions: GET /2025-09-09/microvm-images/{imageIdentifier}/versions
 *   with optional `maxResults` / `nextToken` query parameters; response body
 *   `{ "items": [...], "nextToken": "..." }`.
 * - DeleteMicrovmImageVersion: DELETE /2025-09-09/microvm-images/{imageIdentifier}/versions/{imageVersion}
 *   with an empty body; response body `{ "imageIdentifier": "...", "imageVersion": "...", "state": "..." }`.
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
 * created) and is treated as nothing to prune.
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

async function handler(event) {
  // Delete runs while CloudFormation deletes the whole image, so there is
  // nothing to prune and pruning must never block or fail deletion.
  // Create/Update both run the prune: on a fresh stack CREATE the image does
  // not exist yet, the version list 404s, and that is treated as nothing to
  // prune, so the create succeeds.
  if (event && event.RequestType === 'Delete') {
    return {};
  }
  var imageIdentifier = requiredEnv('APPTHEORY_MICROVM_IMAGE_ARN');
  var region = resolveRegion();
  var summary = await pruneMicrovmImageVersions({
    imageIdentifier: imageIdentifier,
    region: region,
    now: new Date(),
    fetchImpl: fetch,
    logImpl: log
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
  pruneMicrovmImageVersions: pruneMicrovmImageVersions,
  listMicrovmImageVersions: listMicrovmImageVersions,
  deleteMicrovmImageVersion: deleteMicrovmImageVersion,
  keepActiveVersions: keepActiveVersions,
  signV4: signV4,
  canonicalRequest: canonicalRequest,
  canonicalUriPath: canonicalUriPath,
  escapePathComponent: escapePathComponent
};
`;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWljcm92bS1pbWFnZS1wcnVuZS1oYW5kbGVyLmpzIiwic291cmNlcyI6WyJtaWNyb3ZtLWltYWdlLXBydW5lLWhhbmRsZXIudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7O0FBQUE7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OztHQW9DRztBQUNVLFFBQUEsa0NBQWtDLEdBQUc7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Q0EwYmpELENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyIvKipcbiAqIFNlbGYtY29udGFpbmVkIExhbWJkYSBoYW5kbGVyIGZvciBgQXBwVGhlb3J5TWljcm92bUltYWdlYCB2ZXJzaW9uIHBydW5pbmcuXG4gKlxuICogVGhlIGhhbmRsZXIgc291cmNlIGlzIGVtYmVkZGVkIGFzIGEgc3RyaW5nIGNvbnN0YW50IHNvIHRoZSBjb25zdHJ1Y3QgY2FuIGRlcGxveVxuICogaXQgYXMgaW5saW5lIExhbWJkYSBjb2RlIGZyb20gZXZlcnkganNpaSB0YXJnZXQgKFR5cGVTY3JpcHQsIFB5dGhvbiwgR28pIHdpdGhvdXRcbiAqIGEgYnVuZGxpbmcgb3IgYXNzZXQgc3RlcC4gSXQgdGFsa3MgdG8gdGhlIExhbWJkYSBNaWNyb1ZNcyBjb250cm9sIHBsYW5lXG4gKiAoYExpc3RNaWNyb3ZtSW1hZ2VWZXJzaW9uc2AgLyBgRGVsZXRlTWljcm92bUltYWdlVmVyc2lvbmApIHdpdGggcmF3IFNpZ1Y0LXNpZ25lZFxuICogSFRUUFMgcmVxdWVzdHMgYW5kIGhhcyBubyBydW50aW1lIGRlcGVuZGVuY2llcyBiZXlvbmQgdGhlIE5vZGUgc3RhbmRhcmQgbGlicmFyeVxuICogYW5kIHRoZSBwbGF0Zm9ybSBgZmV0Y2hgIGdsb2JhbC5cbiAqXG4gKiBSZXF1ZXN0IHNoYXBlcyBiZWxvdyBtaXJyb3IgdGhlIHBpbm5lZCBgbGFtYmRhbWljcm92bXNgIEFXUyBTREsgdjEuMC4wXG4gKiAoYXdzLXNkay1nby12MiBzZXJ2aWNlIG1vZGVsLCBzbWl0aHkgUkVTVC1KU09OIHByb3RvY29sKTpcbiAqXG4gKiAtIExpc3RNaWNyb3ZtSW1hZ2VWZXJzaW9uczogR0VUIC8yMDI1LTA5LTA5L21pY3Jvdm0taW1hZ2VzL3tpbWFnZUlkZW50aWZpZXJ9L3ZlcnNpb25zXG4gKiAgIHdpdGggb3B0aW9uYWwgYG1heFJlc3VsdHNgIC8gYG5leHRUb2tlbmAgcXVlcnkgcGFyYW1ldGVyczsgcmVzcG9uc2UgYm9keVxuICogICBgeyBcIml0ZW1zXCI6IFsuLi5dLCBcIm5leHRUb2tlblwiOiBcIi4uLlwiIH1gLlxuICogLSBEZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uOiBERUxFVEUgLzIwMjUtMDktMDkvbWljcm92bS1pbWFnZXMve2ltYWdlSWRlbnRpZmllcn0vdmVyc2lvbnMve2ltYWdlVmVyc2lvbn1cbiAqICAgd2l0aCBhbiBlbXB0eSBib2R5OyByZXNwb25zZSBib2R5IGB7IFwiaW1hZ2VJZGVudGlmaWVyXCI6IFwiLi4uXCIsIFwiaW1hZ2VWZXJzaW9uXCI6IFwiLi4uXCIsIFwic3RhdGVcIjogXCIuLi5cIiB9YC5cbiAqXG4gKiBTaWdWNCBzaWduaW5nIG5hbWUgaXMgYGxhbWJkYWAgYW5kIHRoZSBlbmRwb2ludCBob3N0IGlzIGBsYW1iZGEue3JlZ2lvbn0uYW1hem9uYXdzLmNvbWAsXG4gKiBib3RoIHRha2VuIGZyb20gdGhlIHBpbm5lZCBTREsgKHNlcnZpY2UgYXV0aCB0cmFpdCBhbmQgZW5kcG9pbnQgcnVsZXNldCkuXG4gKiBQYXRoIHBhcmFtZXRlcnMgYXJlIGVzY2FwZWQgd2l0aCB0aGUgU0RLJ3MgQW1hem9uIHBhdGgtZXNjYXBlIHN0eWxlIChldmVyeSBieXRlXG4gKiBvdXRzaWRlIGBBLVphLXowLTktLl9+YCBwZXJjZW50LWVuY29kZWQsIGluY2x1ZGluZyBgL2ApLiBUaGUgU2lnVjQgY2Fub25pY2FsIFVSSSBpc1xuICogdGhlIFNESydzIERPVUJMRS1lbmNvZGVkIGZvcm06IHRoZSBzaWduZXIgcmUtZXNjYXBlcyB0aGUgYWxyZWFkeS1lc2NhcGVkIHdpcmUgcGF0aFxuICogKGBlc2NhcGVQYXRoKHVyaVBhdGgsIGZhbHNlKWApLCBzbyBgJTNBYCBpbiB0aGUgd2lyZSBwYXRoIGJlY29tZXMgYCUyNTNBYCBpbiB0aGVcbiAqIGNhbm9uaWNhbCByZXF1ZXN0OyB0aGUgd2lyZSBwYXRoIHNlbnQgdG8gdGhlIHNlcnZpY2Ugc3RheXMgc2luZ2xlLWVuY29kZWQuXG4gKlxuICogQSA0MDQgKGBSZXNvdXJjZU5vdEZvdW5kRXhjZXB0aW9uYCkgZnJvbSB0aGUgdmVyc2lvbiBsaXN0IG1lYW5zIHRoZSBpbWFnZSBkb2VzIG5vdFxuICogZXhpc3QgeWV0IChmcmVzaCBzdGFjayBDUkVBVEUgcnVucyB0aGUgcHJ1bmUgYmVmb3JlIGBBV1M6OkxhbWJkYTo6TWljcm92bUltYWdlYCBpc1xuICogY3JlYXRlZCkgYW5kIGlzIHRyZWF0ZWQgYXMgbm90aGluZyB0byBwcnVuZS5cbiAqXG4gKiBUaGlzIG1vZHVsZSBpcyBpbnRlcm5hbCB0byB0aGUgQ0RLIHBhY2thZ2UgYW5kIGludGVudGlvbmFsbHkgTk9UIGV4cG9ydGVkIGZyb21cbiAqIGBpbmRleC50c2AsIHNvIGl0IG5ldmVyIGFwcGVhcnMgaW4gdGhlIGpzaWkgYXNzZW1ibHkgb3IgZ2VuZXJhdGVkIGJpbmRpbmdzLiBUaGVcbiAqIGNvbXBpbGVkIGAuanNgIGlzIGxvYWRlZCBkaXJlY3RseSBieSB0aGUgY29uc3RydWN0IGFuZCBieSB0aGUgaGFuZGxlciB1bml0IHRlc3RzLlxuICpcbiAqIEBpbnRlcm5hbFxuICovXG5leHBvcnQgY29uc3QgTUlDUk9WTV9JTUFHRV9QUlVORV9IQU5ETEVSX1NPVVJDRSA9IGAndXNlIHN0cmljdCc7XG5cbnZhciBjcnlwdG8gPSByZXF1aXJlKCdub2RlOmNyeXB0bycpO1xuXG52YXIgU0VSVklDRV9OQU1FID0gJ2xhbWJkYSc7XG52YXIgQVBJX1BBVEhfUFJFRklYID0gJy8yMDI1LTA5LTA5L21pY3Jvdm0taW1hZ2VzJztcbi8vIFRoZSBsaXZlIExhbWJkYSBNaWNyb1ZNcyBjb250cm9sIHBsYW5lIGNhcHMgTGlzdE1pY3Jvdm1JbWFnZVZlcnNpb25zXG4vLyBtYXhSZXN1bHRzIGF0IDUwIGFuZCByZWplY3RzIGxhcmdlciB2YWx1ZXMgd2l0aCBIVFRQIDQwMC4gU3RheSBhdCBvclxuLy8gYmVsb3cgdGhlIGNhcDsgdGhlIGhhbmRsZXIgYWxyZWFkeSBwYWdpbmF0ZXMgdmlhIG5leHRUb2tlbi5cbnZhciBNQVhfUkVTVUxUUyA9IDUwO1xudmFyIEVNUFRZX1NIQTI1NiA9ICdlM2IwYzQ0Mjk4ZmMxYzE0OWFmYmY0Yzg5OTZmYjkyNDI3YWU0MWU0NjQ5YjkzNGNhNDk1OTkxYjc4NTJiODU1JztcblxuZnVuY3Rpb24gbG9nKG1lc3NhZ2UpIHtcbiAgY29uc29sZS5sb2coJ1ttaWNyb3ZtLWltYWdlLXBydW5lXSAnICsgbWVzc2FnZSk7XG59XG5cbmZ1bmN0aW9uIHJlcXVpcmVkRW52KG5hbWUpIHtcbiAgdmFyIHZhbHVlID0gcHJvY2Vzcy5lbnZbbmFtZV07XG4gIGlmICghdmFsdWUpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoJ21pY3Jvdm0taW1hZ2UtcHJ1bmU6IG1pc3NpbmcgcmVxdWlyZWQgZW52aXJvbm1lbnQgdmFyaWFibGUgJyArIG5hbWUpO1xuICB9XG4gIHJldHVybiB2YWx1ZTtcbn1cblxuZnVuY3Rpb24gcmVzb2x2ZVJlZ2lvbigpIHtcbiAgdmFyIHJlZ2lvbiA9IHByb2Nlc3MuZW52LkFQUFRIRU9SWV9NSUNST1ZNX0lNQUdFX1JFR0lPTiB8fCBwcm9jZXNzLmVudi5BV1NfUkVHSU9OIHx8IHByb2Nlc3MuZW52LkFXU19ERUZBVUxUX1JFR0lPTjtcbiAgaWYgKCFyZWdpb24pIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoJ21pY3Jvdm0taW1hZ2UtcHJ1bmU6IHVuYWJsZSB0byBkZXRlcm1pbmUgQVdTIHJlZ2lvbicpO1xuICB9XG4gIHJldHVybiByZWdpb247XG59XG5cbmZ1bmN0aW9uIGNyZWRlbnRpYWxzKCkge1xuICB2YXIgYWNjZXNzS2V5SWQgPSBwcm9jZXNzLmVudi5BV1NfQUNDRVNTX0tFWV9JRDtcbiAgdmFyIHNlY3JldEFjY2Vzc0tleSA9IHByb2Nlc3MuZW52LkFXU19TRUNSRVRfQUNDRVNTX0tFWTtcbiAgaWYgKCFhY2Nlc3NLZXlJZCB8fCAhc2VjcmV0QWNjZXNzS2V5KSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKCdtaWNyb3ZtLWltYWdlLXBydW5lOiBBV1MgY3JlZGVudGlhbHMgYXJlIG5vdCBhdmFpbGFibGUgaW4gdGhlIExhbWJkYSBlbnZpcm9ubWVudCcpO1xuICB9XG4gIHJldHVybiB7XG4gICAgYWNjZXNzS2V5SWQ6IGFjY2Vzc0tleUlkLFxuICAgIHNlY3JldEFjY2Vzc0tleTogc2VjcmV0QWNjZXNzS2V5LFxuICAgIHNlc3Npb25Ub2tlbjogcHJvY2Vzcy5lbnYuQVdTX1NFU1NJT05fVE9LRU4gfHwgJydcbiAgfTtcbn1cblxuZnVuY3Rpb24gZXNjYXBlUGF0aENvbXBvbmVudCh2YWx1ZSkge1xuICAvLyBNaXJyb3JzIHRoZSBwaW5uZWQgU0RLJ3MgQW1hem9uIHBhdGgtZXNjYXBlIHN0eWxlOiBldmVyeSBieXRlIG91dHNpZGVcbiAgLy8gQS1aYS16MC05LS5ffiBpcyBwZXJjZW50LWVuY29kZWQgKGluY2x1ZGluZyAnLycpLCB1cHBlcmNhc2UgaGV4LlxuICB2YXIgb3V0ID0gJyc7XG4gIGZvciAodmFyIGkgPSAwOyBpIDwgdmFsdWUubGVuZ3RoOyBpKyspIHtcbiAgICB2YXIgYyA9IHZhbHVlLmNoYXJDb2RlQXQoaSk7XG4gICAgaWYgKChjID49IDY1ICYmIGMgPD0gOTApIHx8IChjID49IDk3ICYmIGMgPD0gMTIyKSB8fCAoYyA+PSA0OCAmJiBjIDw9IDU3KSB8fCBjID09PSA0NSB8fCBjID09PSA0NiB8fCBjID09PSA5NSB8fCBjID09PSAxMjYpIHtcbiAgICAgIG91dCArPSB2YWx1ZVtpXTtcbiAgICB9IGVsc2Uge1xuICAgICAgb3V0ICs9ICclJyArIGMudG9TdHJpbmcoMTYpLnRvVXBwZXJDYXNlKCkucGFkU3RhcnQoMiwgJzAnKTtcbiAgICB9XG4gIH1cbiAgcmV0dXJuIG91dDtcbn1cblxuZnVuY3Rpb24gY2Fub25pY2FsVXJpUGF0aChwYXRoKSB7XG4gIC8vIFNpZ1Y0IGNhbm9uaWNhbCBVUkk6IHRoZSBTREsgc2lnbmVyIHJlLWVzY2FwZXMgdGhlIGFscmVhZHktZXNjYXBlZCB3aXJlXG4gIC8vIHBhdGggKGh0dHBiaW5kaW5nLkVzY2FwZVBhdGgodXJpUGF0aCwgZmFsc2UpKTogJy8nIHNlcGFyYXRvcnMgYXJlIGxlZnRcbiAgLy8gYXMtaXMgYW5kIGV2ZXJ5IG90aGVyIGJ5dGUgb3V0c2lkZSBBLVphLXowLTktLl9+IGlzIHBlcmNlbnQtZW5jb2RlZCwgc29cbiAgLy8gdGhlICclJyBvZiBhbiBleGlzdGluZyBlc2NhcGUgYmVjb21lcyAnJTI1JyAoZG91YmxlLWVuY29kZWQpLiBUaGUgd2lyZVxuICAvLyBwYXRoIGlzIHVuY2hhbmdlZC4gVGhlIHdpcmUgcGF0aCBpcyBwdXJlIEFTQ0lJIGF0IHRoaXMgcG9pbnQsIHNvIGFcbiAgLy8gcGVyLWNvZGUtdW5pdCBwYXNzIGlzIGJ5dGUtYWNjdXJhdGUuXG4gIHZhciBvdXQgPSAnJztcbiAgZm9yICh2YXIgaSA9IDA7IGkgPCBwYXRoLmxlbmd0aDsgaSsrKSB7XG4gICAgdmFyIGMgPSBwYXRoW2ldO1xuICAgIGlmIChjID09PSAnLycpIHtcbiAgICAgIG91dCArPSBjO1xuICAgIH0gZWxzZSB7XG4gICAgICBvdXQgKz0gZXNjYXBlUGF0aENvbXBvbmVudChjKTtcbiAgICB9XG4gIH1cbiAgcmV0dXJuIG91dDtcbn1cblxuZnVuY3Rpb24gZXNjYXBlUXVlcnkodmFsdWUpIHtcbiAgLy8gUkZDIDM5ODYgcGVyY2VudC1lbmNvZGluZyBmb3IgcXVlcnkgbmFtZXMgYW5kIHZhbHVlcy5cbiAgdmFyIG91dCA9ICcnO1xuICBmb3IgKHZhciBpID0gMDsgaSA8IHZhbHVlLmxlbmd0aDsgaSsrKSB7XG4gICAgdmFyIGMgPSB2YWx1ZS5jaGFyQ29kZUF0KGkpO1xuICAgIGlmICgoYyA+PSA2NSAmJiBjIDw9IDkwKSB8fCAoYyA+PSA5NyAmJiBjIDw9IDEyMikgfHwgKGMgPj0gNDggJiYgYyA8PSA1NykgfHwgYyA9PT0gNDUgfHwgYyA9PT0gNDYgfHwgYyA9PT0gOTUgfHwgYyA9PT0gMTI2KSB7XG4gICAgICBvdXQgKz0gdmFsdWVbaV07XG4gICAgfSBlbHNlIHtcbiAgICAgIG91dCArPSAnJScgKyBjLnRvU3RyaW5nKDE2KS50b1VwcGVyQ2FzZSgpLnBhZFN0YXJ0KDIsICcwJyk7XG4gICAgfVxuICB9XG4gIHJldHVybiBvdXQ7XG59XG5cbmZ1bmN0aW9uIHNoYTI1NkhleChkYXRhKSB7XG4gIHJldHVybiBjcnlwdG8uY3JlYXRlSGFzaCgnc2hhMjU2JykudXBkYXRlKGRhdGEsICd1dGY4JykuZGlnZXN0KCdoZXgnKTtcbn1cblxuZnVuY3Rpb24gaG1hY1NoYTI1NihrZXksIGRhdGEpIHtcbiAgcmV0dXJuIGNyeXB0by5jcmVhdGVIbWFjKCdzaGEyNTYnLCBrZXkpLnVwZGF0ZShkYXRhLCAndXRmOCcpLmRpZ2VzdCgpO1xufVxuXG5mdW5jdGlvbiBpc284NjAxQmFzaWMoZGF0ZSkge1xuICByZXR1cm4gZGF0ZS50b0lTT1N0cmluZygpLnJlcGxhY2UoL1s6LV0vZywgJycpLnJlcGxhY2UoL1xcXFwuXFxcXGR7M30vZywgJycpO1xufVxuXG5mdW5jdGlvbiBjYW5vbmljYWxRdWVyeShxdWVyeSkge1xuICBpZiAoIXF1ZXJ5KSB7XG4gICAgcmV0dXJuICcnO1xuICB9XG4gIHZhciBrZXlzID0gT2JqZWN0LmtleXMocXVlcnkpLnNvcnQoKTtcbiAgdmFyIHBhcnRzID0gW107XG4gIGZvciAodmFyIGkgPSAwOyBpIDwga2V5cy5sZW5ndGg7IGkrKykge1xuICAgIHZhciBrZXkgPSBlc2NhcGVRdWVyeShrZXlzW2ldKTtcbiAgICB2YXIgdmFsdWUgPSBxdWVyeVtrZXlzW2ldXTtcbiAgICBwYXJ0cy5wdXNoKGtleSArICc9JyArIGVzY2FwZVF1ZXJ5KHZhbHVlID09PSB1bmRlZmluZWQgfHwgdmFsdWUgPT09IG51bGwgPyAnJyA6IFN0cmluZyh2YWx1ZSkpKTtcbiAgfVxuICByZXR1cm4gcGFydHMuam9pbignJicpO1xufVxuXG5mdW5jdGlvbiBjYW5vbmljYWxSZXF1ZXN0KG1ldGhvZCwgcGF0aCwgcXVlcnlTdHJpbmcsIGhlYWRlcnMsIHBheWxvYWRIYXNoKSB7XG4gIHZhciBuYW1lcyA9IE9iamVjdC5rZXlzKGhlYWRlcnMpLnNvcnQoKTtcbiAgdmFyIGNhbm9uaWNhbEhlYWRlcnMgPSAnJztcbiAgdmFyIHNpZ25lZEhlYWRlcnMgPSBbXTtcbiAgZm9yICh2YXIgaSA9IDA7IGkgPCBuYW1lcy5sZW5ndGg7IGkrKykge1xuICAgIHZhciBuYW1lID0gbmFtZXNbaV0udG9Mb3dlckNhc2UoKTtcbiAgICBjYW5vbmljYWxIZWFkZXJzICs9IG5hbWUgKyAnOicgKyBTdHJpbmcoaGVhZGVyc1tuYW1lc1tpXV0pLnRyaW0oKSArICdcXFxcbic7XG4gICAgc2lnbmVkSGVhZGVycy5wdXNoKG5hbWUpO1xuICB9XG4gIHJldHVybiBbbWV0aG9kLCBwYXRoLCBxdWVyeVN0cmluZywgY2Fub25pY2FsSGVhZGVycywgc2lnbmVkSGVhZGVycy5qb2luKCc7JyksIHBheWxvYWRIYXNoXS5qb2luKCdcXFxcbicpO1xufVxuXG5mdW5jdGlvbiBzaWduVjQob3B0aW9ucykge1xuICB2YXIgYW16RGF0ZSA9IGlzbzg2MDFCYXNpYyhvcHRpb25zLm5vdyk7XG4gIHZhciBkYXRlU3RhbXAgPSBhbXpEYXRlLnNsaWNlKDAsIDgpO1xuICB2YXIgc2lnbmluZ0hlYWRlcnMgPSB7XG4gICAgJ2hvc3QnOiBvcHRpb25zLmhvc3QsXG4gICAgJ3gtYW16LWNvbnRlbnQtc2hhMjU2Jzogb3B0aW9ucy5wYXlsb2FkSGFzaCxcbiAgICAneC1hbXotZGF0ZSc6IGFtekRhdGVcbiAgfTtcbiAgaWYgKG9wdGlvbnMuY3JlZGVudGlhbHMuc2Vzc2lvblRva2VuKSB7XG4gICAgc2lnbmluZ0hlYWRlcnNbJ3gtYW16LXNlY3VyaXR5LXRva2VuJ10gPSBvcHRpb25zLmNyZWRlbnRpYWxzLnNlc3Npb25Ub2tlbjtcbiAgfVxuICB2YXIgcXVlcnlTdHJpbmcgPSBjYW5vbmljYWxRdWVyeShvcHRpb25zLnF1ZXJ5KTtcbiAgdmFyIGNhbm9uaWNhbCA9IGNhbm9uaWNhbFJlcXVlc3Qob3B0aW9ucy5tZXRob2QsIGNhbm9uaWNhbFVyaVBhdGgob3B0aW9ucy5wYXRoKSwgcXVlcnlTdHJpbmcsIHNpZ25pbmdIZWFkZXJzLCBvcHRpb25zLnBheWxvYWRIYXNoKTtcbiAgdmFyIHNjb3BlID0gZGF0ZVN0YW1wICsgJy8nICsgb3B0aW9ucy5yZWdpb24gKyAnLycgKyBTRVJWSUNFX05BTUUgKyAnL2F3czRfcmVxdWVzdCc7XG4gIHZhciBzdHJpbmdUb1NpZ24gPSAnQVdTNC1ITUFDLVNIQTI1NlxcXFxuJyArIGFtekRhdGUgKyAnXFxcXG4nICsgc2NvcGUgKyAnXFxcXG4nICsgc2hhMjU2SGV4KGNhbm9uaWNhbCk7XG4gIHZhciBkYXRlS2V5ID0gaG1hY1NoYTI1NignQVdTNCcgKyBvcHRpb25zLmNyZWRlbnRpYWxzLnNlY3JldEFjY2Vzc0tleSwgZGF0ZVN0YW1wKTtcbiAgdmFyIHJlZ2lvbktleSA9IGhtYWNTaGEyNTYoZGF0ZUtleSwgb3B0aW9ucy5yZWdpb24pO1xuICB2YXIgc2VydmljZUtleSA9IGhtYWNTaGEyNTYocmVnaW9uS2V5LCBTRVJWSUNFX05BTUUpO1xuICB2YXIgc2lnbmluZ0tleSA9IGhtYWNTaGEyNTYoc2VydmljZUtleSwgJ2F3czRfcmVxdWVzdCcpO1xuICB2YXIgc2lnbmF0dXJlID0gY3J5cHRvLmNyZWF0ZUhtYWMoJ3NoYTI1NicsIHNpZ25pbmdLZXkpLnVwZGF0ZShzdHJpbmdUb1NpZ24sICd1dGY4JykuZGlnZXN0KCdoZXgnKTtcbiAgdmFyIHNpZ25lZEhlYWRlcnMgPSBPYmplY3Qua2V5cyhzaWduaW5nSGVhZGVycykuc29ydCgpLmpvaW4oJzsnKTtcbiAgcmV0dXJuIHtcbiAgICBoZWFkZXJzOiBPYmplY3QuYXNzaWduKHt9LCBzaWduaW5nSGVhZGVycywge1xuICAgICAgYXV0aG9yaXphdGlvbjogJ0FXUzQtSE1BQy1TSEEyNTYgQ3JlZGVudGlhbD0nICsgb3B0aW9ucy5jcmVkZW50aWFscy5hY2Nlc3NLZXlJZCArICcvJyArIHNjb3BlICtcbiAgICAgICAgJywgU2lnbmVkSGVhZGVycz0nICsgc2lnbmVkSGVhZGVycyArICcsIFNpZ25hdHVyZT0nICsgc2lnbmF0dXJlXG4gICAgfSksXG4gICAgcXVlcnlTdHJpbmc6IHF1ZXJ5U3RyaW5nLFxuICAgIGNhbm9uaWNhbFJlcXVlc3Q6IGNhbm9uaWNhbFxuICB9O1xufVxuXG5mdW5jdGlvbiBidWlsZFVybChob3N0LCBwYXRoLCBxdWVyeVN0cmluZykge1xuICB2YXIgdXJsID0gJ2h0dHBzOi8vJyArIGhvc3QgKyBwYXRoO1xuICBpZiAocXVlcnlTdHJpbmcpIHtcbiAgICB1cmwgKz0gJz8nICsgcXVlcnlTdHJpbmc7XG4gIH1cbiAgcmV0dXJuIHVybDtcbn1cblxuYXN5bmMgZnVuY3Rpb24gbWljcm92bVJlcXVlc3Qob3B0aW9ucykge1xuICAvLyBvcHRpb25zOiBtZXRob2QsIHBhdGgsIHF1ZXJ5LCByZWdpb24sIG5vdywgZmV0Y2hJbXBsXG4gIHZhciBob3N0ID0gJ2xhbWJkYS4nICsgb3B0aW9ucy5yZWdpb24gKyAnLmFtYXpvbmF3cy5jb20nO1xuICB2YXIgc2lnbmVkID0gc2lnblY0KHtcbiAgICBtZXRob2Q6IG9wdGlvbnMubWV0aG9kLFxuICAgIHBhdGg6IG9wdGlvbnMucGF0aCxcbiAgICBxdWVyeTogb3B0aW9ucy5xdWVyeSB8fCB7fSxcbiAgICBob3N0OiBob3N0LFxuICAgIHJlZ2lvbjogb3B0aW9ucy5yZWdpb24sXG4gICAgbm93OiBvcHRpb25zLm5vdyxcbiAgICBwYXlsb2FkSGFzaDogRU1QVFlfU0hBMjU2LFxuICAgIGNyZWRlbnRpYWxzOiBjcmVkZW50aWFscygpXG4gIH0pO1xuICB2YXIgdXJsID0gYnVpbGRVcmwoaG9zdCwgb3B0aW9ucy5wYXRoLCBzaWduZWQucXVlcnlTdHJpbmcpO1xuICB2YXIgcmVzcG9uc2UgPSBhd2FpdCBvcHRpb25zLmZldGNoSW1wbCh1cmwsIHtcbiAgICBtZXRob2Q6IG9wdGlvbnMubWV0aG9kLFxuICAgIGhlYWRlcnM6IHNpZ25lZC5oZWFkZXJzXG4gIH0pO1xuICB2YXIgYm9keVRleHQgPSBhd2FpdCByZXNwb25zZS50ZXh0KCk7XG4gIHZhciBwYXJzZWQgPSBudWxsO1xuICBpZiAoYm9keVRleHQpIHtcbiAgICB0cnkge1xuICAgICAgcGFyc2VkID0gSlNPTi5wYXJzZShib2R5VGV4dCk7XG4gICAgfSBjYXRjaCAoZXJyKSB7XG4gICAgICBwYXJzZWQgPSBudWxsO1xuICAgIH1cbiAgfVxuICBpZiAoIXJlc3BvbnNlLm9rKSB7XG4gICAgdmFyIGVycm9yID0gbmV3IEVycm9yKCdtaWNyb3ZtLWltYWdlLXBydW5lOiAnICsgb3B0aW9ucy5tZXRob2QgKyAnICcgKyBvcHRpb25zLnBhdGggKyAnIGZhaWxlZCB3aXRoIEhUVFAgJyArIHJlc3BvbnNlLnN0YXR1cyArICc6ICcgKyBib2R5VGV4dCk7XG4gICAgZXJyb3Iuc3RhdHVzQ29kZSA9IHJlc3BvbnNlLnN0YXR1cztcbiAgICB0aHJvdyBlcnJvcjtcbiAgfVxuICByZXR1cm4gcGFyc2VkO1xufVxuXG5hc3luYyBmdW5jdGlvbiBsaXN0TWljcm92bUltYWdlVmVyc2lvbnMob3B0aW9ucykge1xuICAvLyBvcHRpb25zOiBpbWFnZUlkZW50aWZpZXIsIHJlZ2lvbiwgbm93LCBmZXRjaEltcGwsIG5leHRUb2tlbiwgbWF4UmVzdWx0cywgbG9nSW1wbFxuICB2YXIgbG9nSW1wbCA9IG9wdGlvbnMubG9nSW1wbCB8fCBsb2c7XG4gIHZhciBxdWVyeSA9IHt9O1xuICBpZiAob3B0aW9ucy5tYXhSZXN1bHRzICE9PSB1bmRlZmluZWQgJiYgb3B0aW9ucy5tYXhSZXN1bHRzICE9PSBudWxsKSB7XG4gICAgcXVlcnkubWF4UmVzdWx0cyA9IFN0cmluZyhvcHRpb25zLm1heFJlc3VsdHMpO1xuICB9XG4gIGlmIChvcHRpb25zLm5leHRUb2tlbikge1xuICAgIHF1ZXJ5Lm5leHRUb2tlbiA9IG9wdGlvbnMubmV4dFRva2VuO1xuICB9XG4gIHZhciBwYXRoID0gQVBJX1BBVEhfUFJFRklYICsgJy8nICsgZXNjYXBlUGF0aENvbXBvbmVudChvcHRpb25zLmltYWdlSWRlbnRpZmllcikgKyAnL3ZlcnNpb25zJztcbiAgdmFyIHBhcnNlZDtcbiAgdHJ5IHtcbiAgICBwYXJzZWQgPSBhd2FpdCBtaWNyb3ZtUmVxdWVzdCh7XG4gICAgICBtZXRob2Q6ICdHRVQnLFxuICAgICAgcGF0aDogcGF0aCxcbiAgICAgIHF1ZXJ5OiBxdWVyeSxcbiAgICAgIHJlZ2lvbjogb3B0aW9ucy5yZWdpb24sXG4gICAgICBub3c6IG9wdGlvbnMubm93LFxuICAgICAgZmV0Y2hJbXBsOiBvcHRpb25zLmZldGNoSW1wbFxuICAgIH0pO1xuICB9IGNhdGNoIChlcnIpIHtcbiAgICAvLyBBIGZyZXNoIHN0YWNrIENSRUFURSBydW5zIHRoZSBwcnVuZSBjdXN0b20gcmVzb3VyY2UgYmVmb3JlXG4gICAgLy8gQVdTOjpMYW1iZGE6Ok1pY3Jvdm1JbWFnZSBleGlzdHMsIHNvIHRoZSBjb250cm9sIHBsYW5lIGFuc3dlcnMgdGhlXG4gICAgLy8gdmVyc2lvbiBsaXN0IHdpdGggNDA0IChSZXNvdXJjZU5vdEZvdW5kRXhjZXB0aW9uKS4gVGhlcmUgaXMgbm90aGluZ1xuICAgIC8vIHRvIHBydW5lIHlldDogdHJlYXQgYSA0MDQgb24gdGhlIGxpc3QgYXMgc3VjY2VzcyB3aXRoIHplcm8gdmVyc2lvbnMuXG4gICAgLy8gVGhpcyBpcyBkZWxpYmVyYXRlbHkgbm90IGEgYmxhbmtldCBDcmVhdGUgc2tpcCwgc28gYSByZS1pbnZvY2F0aW9uXG4gICAgLy8gYWZ0ZXIgcGFydGlhbCBzdGF0ZSAoaW1hZ2UgZXhpc3RzLCBsaXN0IHN1Y2NlZWRzKSBzdGlsbCBwcnVuZXMuXG4gICAgLy8gQW55IG90aGVyIGxpc3QgZmFpbHVyZSAoYXV0aCwgdHJhbnNwb3J0LCBzZXJ2aWNlKSBzdGlsbCBmYWlscyBsb3VkbHkuXG4gICAgaWYgKGVyciAmJiBlcnIuc3RhdHVzQ29kZSA9PT0gNDA0KSB7XG4gICAgICBsb2dJbXBsKCdsaXN0IHJldHVybmVkIDQwNDogaW1hZ2Ugbm90IHByZXNlbnQ7IG5vdGhpbmcgdG8gcHJ1bmUnKTtcbiAgICAgIHJldHVybiB7IGl0ZW1zOiBbXSwgbmV4dFRva2VuOiB1bmRlZmluZWQgfTtcbiAgICB9XG4gICAgdGhyb3cgZXJyO1xuICB9XG4gIHJldHVybiB7XG4gICAgaXRlbXM6IHBhcnNlZCAmJiBBcnJheS5pc0FycmF5KHBhcnNlZC5pdGVtcykgPyBwYXJzZWQuaXRlbXMgOiBbXSxcbiAgICBuZXh0VG9rZW46IHBhcnNlZCAmJiBwYXJzZWQubmV4dFRva2VuID8gcGFyc2VkLm5leHRUb2tlbiA6IHVuZGVmaW5lZFxuICB9O1xufVxuXG5hc3luYyBmdW5jdGlvbiBkZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uKG9wdGlvbnMpIHtcbiAgLy8gb3B0aW9uczogaW1hZ2VJZGVudGlmaWVyLCBpbWFnZVZlcnNpb24sIHJlZ2lvbiwgbm93LCBmZXRjaEltcGxcbiAgdmFyIHBhdGggPSBBUElfUEFUSF9QUkVGSVggKyAnLycgKyBlc2NhcGVQYXRoQ29tcG9uZW50KG9wdGlvbnMuaW1hZ2VJZGVudGlmaWVyKSArICcvdmVyc2lvbnMvJyArIGVzY2FwZVBhdGhDb21wb25lbnQob3B0aW9ucy5pbWFnZVZlcnNpb24pO1xuICBhd2FpdCBtaWNyb3ZtUmVxdWVzdCh7XG4gICAgbWV0aG9kOiAnREVMRVRFJyxcbiAgICBwYXRoOiBwYXRoLFxuICAgIHF1ZXJ5OiB7fSxcbiAgICByZWdpb246IG9wdGlvbnMucmVnaW9uLFxuICAgIG5vdzogb3B0aW9ucy5ub3csXG4gICAgZmV0Y2hJbXBsOiBvcHRpb25zLmZldGNoSW1wbFxuICB9KTtcbn1cblxuYXN5bmMgZnVuY3Rpb24gbGlzdEFsbFZlcnNpb25zKG9wdGlvbnMpIHtcbiAgdmFyIHZlcnNpb25zID0gW107XG4gIHZhciBuZXh0VG9rZW4gPSB1bmRlZmluZWQ7XG4gIHZhciBwYWdlTnVtYmVyID0gMDtcbiAgd2hpbGUgKHRydWUpIHtcbiAgICBwYWdlTnVtYmVyICs9IDE7XG4gICAgaWYgKHBhZ2VOdW1iZXIgPiAxMDAwKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoJ21pY3Jvdm0taW1hZ2UtcHJ1bmU6IHZlcnNpb24gbGlzdGluZyBleGNlZWRlZCBwYWdpbmF0aW9uIGd1YXJkJyk7XG4gICAgfVxuICAgIHZhciBwYWdlID0gYXdhaXQgbGlzdE1pY3Jvdm1JbWFnZVZlcnNpb25zKHtcbiAgICAgIGltYWdlSWRlbnRpZmllcjogb3B0aW9ucy5pbWFnZUlkZW50aWZpZXIsXG4gICAgICByZWdpb246IG9wdGlvbnMucmVnaW9uLFxuICAgICAgbm93OiBvcHRpb25zLm5vdyxcbiAgICAgIGZldGNoSW1wbDogb3B0aW9ucy5mZXRjaEltcGwsXG4gICAgICBuZXh0VG9rZW46IG5leHRUb2tlbixcbiAgICAgIG1heFJlc3VsdHM6IE1BWF9SRVNVTFRTLFxuICAgICAgbG9nSW1wbDogb3B0aW9ucy5sb2dJbXBsXG4gICAgfSk7XG4gICAgdmVyc2lvbnMgPSB2ZXJzaW9ucy5jb25jYXQocGFnZS5pdGVtcyB8fCBbXSk7XG4gICAgbmV4dFRva2VuID0gcGFnZS5uZXh0VG9rZW47XG4gICAgaWYgKCFuZXh0VG9rZW4pIHtcbiAgICAgIGJyZWFrO1xuICAgIH1cbiAgfVxuICByZXR1cm4gdmVyc2lvbnM7XG59XG5cbmZ1bmN0aW9uIGNyZWF0ZWRBdEVwb2NoU2Vjb25kcyhpdGVtKSB7XG4gIHZhciB2YWx1ZSA9IGl0ZW0gJiYgaXRlbS5jcmVhdGVkQXQ7XG4gIGlmICh0eXBlb2YgdmFsdWUgPT09ICdudW1iZXInKSB7XG4gICAgcmV0dXJuIHZhbHVlO1xuICB9XG4gIGlmICh0eXBlb2YgdmFsdWUgPT09ICdzdHJpbmcnKSB7XG4gICAgdmFyIHBhcnNlZCA9IERhdGUucGFyc2UodmFsdWUpO1xuICAgIGlmICghaXNOYU4ocGFyc2VkKSkge1xuICAgICAgcmV0dXJuIHBhcnNlZCAvIDEwMDA7XG4gICAgfVxuICB9XG4gIHJldHVybiAwO1xufVxuXG5mdW5jdGlvbiB2ZXJzaW9uTnVtYmVyKHZhbHVlKSB7XG4gIGlmICgvXlxcXFxkKyQvLnRlc3QodmFsdWUpKSB7XG4gICAgcmV0dXJuIHBhcnNlSW50KHZhbHVlLCAxMCk7XG4gIH1cbiAgcmV0dXJuIE5hTjtcbn1cblxuZnVuY3Rpb24gY29tcGFyZVZlcnNpb25zKGEsIGIpIHtcbiAgdmFyIG5hID0gdmVyc2lvbk51bWJlcihhKTtcbiAgdmFyIG5iID0gdmVyc2lvbk51bWJlcihiKTtcbiAgaWYgKCFpc05hTihuYSkgJiYgIWlzTmFOKG5iKSkge1xuICAgIHJldHVybiBuYSAtIG5iO1xuICB9XG4gIGlmIChhID09PSBiKSB7XG4gICAgcmV0dXJuIDA7XG4gIH1cbiAgcmV0dXJuIGEgPCBiID8gLTEgOiAxO1xufVxuXG5mdW5jdGlvbiBrZWVwQWN0aXZlVmVyc2lvbnModmVyc2lvbnMpIHtcbiAgLy8gS2VlcHMgdGhlIHR3byBuZXdlc3QgQUNUSVZFIHZlcnNpb25zIChuZXdlc3QgZmlyc3QpLiBSdW5uaW5nIE1pY3JvVk1zIG1heVxuICAvLyBzdGlsbCByZWZlcmVuY2UgdGhlIHByZXZpb3VzbHkgYWN0aXZlIHZlcnNpb24sIHNvIGtlZXBpbmcgb25seSB0aGUgbmV3ZXN0XG4gIC8vIHdvdWxkIHJlbHkgZW50aXJlbHkgb24gc2VydmljZS1zaWRlIHJlZnVzYWwgKDQwOSkgdG8gcHJvdGVjdCBydW5uaW5nIFZNcztcbiAgLy8ga2VlcGluZyB0aGUgcHJldmlvdXMgQUNUSVZFIHZlcnNpb24gYXMgYSBzYWZldHkgY29weSBzdGlsbCBib3VuZHMgdGhlXG4gIC8vIHZlcnNpb24gY291bnQgKGV2ZXJ5dGhpbmcgb2xkZXIgaXMgcHJ1bmVkIG9uIGV2ZXJ5IGRlcGxveSkuXG4gIHZhciBhY3RpdmUgPSBbXTtcbiAgZm9yICh2YXIgaSA9IDA7IGkgPCB2ZXJzaW9ucy5sZW5ndGg7IGkrKykge1xuICAgIHZhciBpdGVtID0gdmVyc2lvbnNbaV07XG4gICAgaWYgKCFpdGVtKSB7XG4gICAgICBjb250aW51ZTtcbiAgICB9XG4gICAgaWYgKFN0cmluZyhpdGVtLnN0YXR1cyB8fCAnJykudG9VcHBlckNhc2UoKSAhPT0gJ0FDVElWRScpIHtcbiAgICAgIGNvbnRpbnVlO1xuICAgIH1cbiAgICBhY3RpdmUucHVzaChpdGVtKTtcbiAgfVxuICBhY3RpdmUuc29ydChmdW5jdGlvbiAoYSwgYikge1xuICAgIHZhciBhYyA9IGNyZWF0ZWRBdEVwb2NoU2Vjb25kcyhhKTtcbiAgICB2YXIgYmMgPSBjcmVhdGVkQXRFcG9jaFNlY29uZHMoYik7XG4gICAgaWYgKGFjICE9PSBiYykge1xuICAgICAgcmV0dXJuIGJjIC0gYWM7XG4gICAgfVxuICAgIC8vIFNhbWUgY3JlYXRlZEF0OiBoaWdoZXIgdmVyc2lvbiBudW1iZXIgZmlyc3QuXG4gICAgcmV0dXJuIGNvbXBhcmVWZXJzaW9ucyhTdHJpbmcoYi5pbWFnZVZlcnNpb24gfHwgJycpLCBTdHJpbmcoYS5pbWFnZVZlcnNpb24gfHwgJycpKTtcbiAgfSk7XG4gIHJldHVybiBhY3RpdmUuc2xpY2UoMCwgMik7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHBydW5lTWljcm92bUltYWdlVmVyc2lvbnMob3B0aW9ucykge1xuICAvLyBvcHRpb25zOiBpbWFnZUlkZW50aWZpZXIsIHJlZ2lvbiwgbm93LCBmZXRjaEltcGwsIGxvZ0ltcGxcbiAgdmFyIGxvZ0ltcGwgPSBvcHRpb25zLmxvZ0ltcGwgfHwgbG9nO1xuICAvLyBBIGxpc3QgZmFpbHVyZSAoYXV0aCwgdHJhbnNwb3J0LCBzZXJ2aWNlKSBtdXN0IGZhaWwgdGhlIGRlcGxveW1lbnQgbG91ZGx5O1xuICAvLyBzaWxlbnQgcXVvdGEgZGVidCBpcyB0aGUgZmFpbHVyZSBtb2RlIHRoaXMgaGFuZGxlciBleGlzdHMgdG8gcHJldmVudC4gVGhlXG4gIC8vIHNpbmdsZSBleGNlcHRpb24gaXMgYSA0MDQgb24gdGhlIGxpc3QsIGhhbmRsZWQgaW5zaWRlIGxpc3RNaWNyb3ZtSW1hZ2VWZXJzaW9uczpcbiAgLy8gdGhlIGltYWdlIGRvZXMgbm90IGV4aXN0IHlldCAoZnJlc2ggc3RhY2sgQ1JFQVRFKSBhbmQgdGhlcmUgaXMgbm90aGluZyB0byBwcnVuZS5cbiAgdmFyIHZlcnNpb25zID0gYXdhaXQgbGlzdEFsbFZlcnNpb25zKG9wdGlvbnMpO1xuICB2YXIga2VlcCA9IGtlZXBBY3RpdmVWZXJzaW9ucyh2ZXJzaW9ucyk7XG4gIHZhciBrZWVwU2V0ID0ge307XG4gIHZhciBrZXB0TGFiZWwgPSAnPG5vbmU+JztcbiAgZm9yICh2YXIgaiA9IDA7IGogPCBrZWVwLmxlbmd0aDsgaisrKSB7XG4gICAgdmFyIGtlcHRWZXJzaW9uID0gU3RyaW5nKGtlZXBbal0uaW1hZ2VWZXJzaW9uIHx8ICcnKTtcbiAgICBrZWVwU2V0W2tlcHRWZXJzaW9uXSA9IHRydWU7XG4gICAga2VwdExhYmVsID0ga2VwdExhYmVsID09PSAnPG5vbmU+JyA/IGtlcHRWZXJzaW9uIDoga2VwdExhYmVsICsgJywnICsga2VwdFZlcnNpb247XG4gIH1cbiAgdmFyIGRlbGV0ZWQgPSAwO1xuICB2YXIgc2tpcHBlZCA9IDA7XG4gIGZvciAodmFyIGkgPSAwOyBpIDwgdmVyc2lvbnMubGVuZ3RoOyBpKyspIHtcbiAgICB2YXIgaXRlbSA9IHZlcnNpb25zW2ldO1xuICAgIGlmICghaXRlbSkge1xuICAgICAgY29udGludWU7XG4gICAgfVxuICAgIHZhciB2ZXJzaW9uID0gU3RyaW5nKGl0ZW0uaW1hZ2VWZXJzaW9uIHx8ICcnKTtcbiAgICBpZiAoIXZlcnNpb24pIHtcbiAgICAgIGNvbnRpbnVlO1xuICAgIH1cbiAgICBpZiAoa2VlcFNldFt2ZXJzaW9uXSkge1xuICAgICAgY29udGludWU7XG4gICAgfVxuICAgIHRyeSB7XG4gICAgICBhd2FpdCBkZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uKHtcbiAgICAgICAgaW1hZ2VJZGVudGlmaWVyOiBvcHRpb25zLmltYWdlSWRlbnRpZmllcixcbiAgICAgICAgaW1hZ2VWZXJzaW9uOiB2ZXJzaW9uLFxuICAgICAgICByZWdpb246IG9wdGlvbnMucmVnaW9uLFxuICAgICAgICBub3c6IG9wdGlvbnMubm93LFxuICAgICAgICBmZXRjaEltcGw6IG9wdGlvbnMuZmV0Y2hJbXBsXG4gICAgICB9KTtcbiAgICAgIGRlbGV0ZWQgKz0gMTtcbiAgICB9IGNhdGNoIChlcnIpIHtcbiAgICAgIC8vIFRoZSBzZXJ2aWNlIGNhbiByZWZ1c2UgYSBkZWxldGlvbiB3aGlsZSBhIHZlcnNpb24gaXMgc3RpbGwgaW4gdXNlIGJ5XG4gICAgICAvLyBydW5uaW5nIE1pY3JvVk1zLiBBIHJlZnVzYWwgbXVzdCBub3QgZmFpbCB0aGUgZGVwbG95bWVudDogbG9nIGl0IGFuZFxuICAgICAgLy8ga2VlcCBnb2luZy4gVGhlIG5leHQgZGVwbG95bWVudCByZXRyaWVzIHRoZSB2ZXJzaW9uLlxuICAgICAgc2tpcHBlZCArPSAxO1xuICAgICAgbG9nSW1wbCgnc2tpcHBpbmcgdmVyc2lvbiAnICsgdmVyc2lvbiArICc6ICcgKyAoZXJyICYmIGVyci5tZXNzYWdlID8gZXJyLm1lc3NhZ2UgOiBTdHJpbmcoZXJyKSkpO1xuICAgIH1cbiAgfVxuICB2YXIgc3VtbWFyeSA9IHtcbiAgICB2ZXJzaW9uc1NlZW46IHZlcnNpb25zLmxlbmd0aCxcbiAgICB2ZXJzaW9uc0RlbGV0ZWQ6IGRlbGV0ZWQsXG4gICAgdmVyc2lvbnNTa2lwcGVkOiBza2lwcGVkXG4gIH07XG4gIGxvZ0ltcGwoJ3BydW5lIHN1bW1hcnk6IHZlcnNpb25zIHNlZW49JyArIHN1bW1hcnkudmVyc2lvbnNTZWVuICsgJyBkZWxldGVkPScgKyBzdW1tYXJ5LnZlcnNpb25zRGVsZXRlZCArICcgc2tpcHBlZD0nICsgc3VtbWFyeS52ZXJzaW9uc1NraXBwZWQgKyAnIGtlcHQ9JyArIGtlcHRMYWJlbCk7XG4gIHJldHVybiBzdW1tYXJ5O1xufVxuXG5hc3luYyBmdW5jdGlvbiBoYW5kbGVyKGV2ZW50KSB7XG4gIC8vIERlbGV0ZSBydW5zIHdoaWxlIENsb3VkRm9ybWF0aW9uIGRlbGV0ZXMgdGhlIHdob2xlIGltYWdlLCBzbyB0aGVyZSBpc1xuICAvLyBub3RoaW5nIHRvIHBydW5lIGFuZCBwcnVuaW5nIG11c3QgbmV2ZXIgYmxvY2sgb3IgZmFpbCBkZWxldGlvbi5cbiAgLy8gQ3JlYXRlL1VwZGF0ZSBib3RoIHJ1biB0aGUgcHJ1bmU6IG9uIGEgZnJlc2ggc3RhY2sgQ1JFQVRFIHRoZSBpbWFnZSBkb2VzXG4gIC8vIG5vdCBleGlzdCB5ZXQsIHRoZSB2ZXJzaW9uIGxpc3QgNDA0cywgYW5kIHRoYXQgaXMgdHJlYXRlZCBhcyBub3RoaW5nIHRvXG4gIC8vIHBydW5lLCBzbyB0aGUgY3JlYXRlIHN1Y2NlZWRzLlxuICBpZiAoZXZlbnQgJiYgZXZlbnQuUmVxdWVzdFR5cGUgPT09ICdEZWxldGUnKSB7XG4gICAgcmV0dXJuIHt9O1xuICB9XG4gIHZhciBpbWFnZUlkZW50aWZpZXIgPSByZXF1aXJlZEVudignQVBQVEhFT1JZX01JQ1JPVk1fSU1BR0VfQVJOJyk7XG4gIHZhciByZWdpb24gPSByZXNvbHZlUmVnaW9uKCk7XG4gIHZhciBzdW1tYXJ5ID0gYXdhaXQgcHJ1bmVNaWNyb3ZtSW1hZ2VWZXJzaW9ucyh7XG4gICAgaW1hZ2VJZGVudGlmaWVyOiBpbWFnZUlkZW50aWZpZXIsXG4gICAgcmVnaW9uOiByZWdpb24sXG4gICAgbm93OiBuZXcgRGF0ZSgpLFxuICAgIGZldGNoSW1wbDogZmV0Y2gsXG4gICAgbG9nSW1wbDogbG9nXG4gIH0pO1xuICByZXR1cm4ge1xuICAgIERhdGE6IHtcbiAgICAgIFZlcnNpb25zU2Vlbjogc3VtbWFyeS52ZXJzaW9uc1NlZW4sXG4gICAgICBWZXJzaW9uc0RlbGV0ZWQ6IHN1bW1hcnkudmVyc2lvbnNEZWxldGVkLFxuICAgICAgVmVyc2lvbnNTa2lwcGVkOiBzdW1tYXJ5LnZlcnNpb25zU2tpcHBlZFxuICAgIH1cbiAgfTtcbn1cblxubW9kdWxlLmV4cG9ydHMgPSB7XG4gIGhhbmRsZXI6IGhhbmRsZXIsXG4gIHBydW5lTWljcm92bUltYWdlVmVyc2lvbnM6IHBydW5lTWljcm92bUltYWdlVmVyc2lvbnMsXG4gIGxpc3RNaWNyb3ZtSW1hZ2VWZXJzaW9uczogbGlzdE1pY3Jvdm1JbWFnZVZlcnNpb25zLFxuICBkZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uOiBkZWxldGVNaWNyb3ZtSW1hZ2VWZXJzaW9uLFxuICBrZWVwQWN0aXZlVmVyc2lvbnM6IGtlZXBBY3RpdmVWZXJzaW9ucyxcbiAgc2lnblY0OiBzaWduVjQsXG4gIGNhbm9uaWNhbFJlcXVlc3Q6IGNhbm9uaWNhbFJlcXVlc3QsXG4gIGNhbm9uaWNhbFVyaVBhdGg6IGNhbm9uaWNhbFVyaVBhdGgsXG4gIGVzY2FwZVBhdGhDb21wb25lbnQ6IGVzY2FwZVBhdGhDb21wb25lbnRcbn07XG5gO1xuIl19