// Purpose: validate the reviewed AWS CDK dependency graph - cdk/package-lock.json
// plus every example lockfile the governance gate routes here - and prove that
// the only vulnerability finding visible to the cdk npm-audit / OSV audit
// surface is the one reviewed, self-expiring exception documented below.
//
// ===========================================================================
// Reviewed, self-expiring dependency-audit exception
// ===========================================================================
// Operator ruling quoted verbatim. This is the ruling that
// gov-infra/planning/apptheory-10of10-rubric.md SEC-2 ("none may be added
// without an operator ruling") requires:
//
//   * 2026-10-04: an AWS-published build-toolchain transitive chain with no
//     upstream fix gets the same treatment as an AWS-published bundled
//     dependency ("if a vulnerable dependency is bundled in AWS we make an
//     exception until its updated there", 2026-10-03).
//
// Five exceptions remain: E2 below, the 2026-11-17 picomatch dev-chain
// exception (E5), the 2026-12-30 bundled minimatch exception (E7) granted under
// the operator's SEC-2 Option A ruling, and the two 2026-12-31 bundled
// exceptions (E8, E9) granted under the operator's 2026-12-31 AWS-bundling
// ruling. The 2026-12-07 bundled minimatch
// exception (E6) was retired on 2026-12-13 when the pin moved to the first
// aws-cdk-lib release whose tarball bundles the fixed minimatch; E7 covers a
// DIFFERENT advisory on the same bundled path, so it is a NEW operator-ruled
// exception and never a renewal of E6. The npm scanner path and the OSV scanner
// path match findings against that list and nothing else; no other code path
// can suppress a finding.
//
// ---------------------------------------------------------------------------
// E2 - braces 3.0.3 in the jsii build toolchain
// ---------------------------------------------------------------------------
// Finding   GHSA-vfj7-8cjw-p6xm (high) on braces@3.0.3 at node_modules/braces,
//           reached only via jsii-pacmak -> jsii-rosetta -> fast-glob ->
//           micromatch -> braces - the dev toolchain of the cdk devDependency
//           jsii-pacmak. Build-time only; no AppTheory runtime package or Lambda
//           ships it. npm also lists the derived micromatch, fast-glob,
//           jsii-rosetta, and jsii-pacmak entries, which are pure propagation
//           of this single braces advisory.
// Why an upgrade cannot resolve it (2026-10-04): the advisory's range is
//           "affected <= 3.0.3" and npm publishes NO patched braces release, so
//           no installable version pair clears it; the jsii-pacmak /
//           jsii-rosetta / fast-glob / micromatch chain has no newer release
//           that drops the braces dependency.
// Ruling:   2026-10-04 (AWS-published build-toolchain transitive chain with no
//           upstream fix).
// Removal condition: a patched braces (> 3.0.3) is published, or the jsii
//           toolchain no longer resolves braces <= 3.0.3.
// Renewal:  2026-11-01 - recheck_by moved from 2026-11-02 to 2026-12-01 as
//           standard maintenance under the same 2026-10-04 ruling (no new
//           exception grant). The registry was checked 2026-11-01: the latest
//           published braces is still 3.0.3, so no patched release exists and
//           the removal condition remains unmet.
// Renewal:  2026-12-07 - recheck_by moved from 2026-12-01 to 2026-12-14 as
//           standard maintenance under the same 2026-10-04 ruling (no new
//           exception grant), on operator decision receipt
//           m3-at-e2-operator-decision.md. The registry was checked 2026-12-07
//           with `npm view braces version` (3.0.3) and the full published
//           version list (the highest published braces is 3.0.3; 3.0.4 does
//           not exist), so no patched release exists and the removal condition
//           is still unmet.
//
// ---------------------------------------------------------------------------
// E3 (retired 2026-11-21) - minimatch bundled inside aws-cdk-lib
// ---------------------------------------------------------------------------
// The former E3 exception covered GHSA-g3hv-75wg-m249 (moderate,
// CVE-2026-118764) on minimatch@10.2.6 at
// node_modules/aws-cdk-lib/node_modules/minimatch (inBundle), reached only
// through aws-cdk-lib's own bundled minimatch. Its documented removal condition
// - "the pinned aws-cdk-lib bundles minimatch >= 11.0.1" - is now met: this
// repository pins aws-cdk-lib 2.278.0, whose published tarball (integrity-checked
// against the npm registry) bundles minimatch 11.0.9. Retiring the exception is
// STANDARD MAINTENANCE, not a new exception grant.
//
// Nothing excuses the bundled path any more. The fixed-graph anchor below
// asserts the bundled graph positively (exact minimatch 11.0.9, never below the
// 11.0.1 floor, and brace-expansion 5.0.13), so a vulnerable bundled copy, a
// second minimatch instance, or any node-path drift fails closed as an
// unexpected finding.
//
// ---------------------------------------------------------------------------
// E5 - picomatch 2.3.2 in the jsii build toolchain (added 2026-11-17)
// ---------------------------------------------------------------------------
// Finding   GHSA-fc5q-39xc-vjpf (high, CVE-2026-112366) on picomatch@2.3.2 at
//           node_modules/picomatch, reached only via jsii-rosetta -> fast-glob
//           -> micromatch -> picomatch - the dev toolchain of the cdk
//           devDependency jsii-pacmak. Build-time only; cdk/ declares no
//           runtime dependencies at all. npm also lists the derived micromatch,
//           fast-glob, jsii-rosetta, and jsii-pacmak entries, which are pure
//           propagation of this single picomatch advisory.
// Why an upgrade cannot resolve it (2026-11-17): the advisory's range is
//           "affected <= 4.0.7" with NO fixed event, and npm publishes no
//           picomatch above 4.0.7, so nothing installable clears it. The cdk
//           override pins picomatch 2.3.2 for micromatch ^2.3.1, and no newer
//           micromatch / fast-glob / jsii-rosetta release drops that edge.
// Ruling:   2026-11-17 operator ruling (Factory docs/058 DEPS-20261117): a
//           scoped, expiring exception for this exact dev-only chain while the
//           advisory has no patched upstream release.
// Removal condition: the jsii toolchain resolves picomatch >= 4.0.8 (the first
//           release above the advisory's last affected 4.0.7). Lockfile-local:
//           no registry read, because a published 4.0.8 cannot reach the cdk
//           graph until micromatch changes its picomatch range.
// Renewal:  2026-12-07 - recheck_by moved from 2026-12-01 to 2026-12-14 as
//           standard maintenance under the same 2026-11-17 ruling (no new
//           exception grant), on operator decision receipt
//           m3-at-e5-operator-decision.md. The registry was checked 2026-12-07
//           with `npm view picomatch version` (4.0.7) and the full published
//           version list (the highest published picomatch is 4.0.7; 4.0.8 does
//           not exist), and the cdk lockfile still resolves picomatch 2.3.2 for
//           micromatch, so the removal condition is still unmet.
//
// ---------------------------------------------------------------------------
// E6 (retired 2026-12-13) - minimatch bundled inside aws-cdk-lib
// ---------------------------------------------------------------------------
// The former E6 exception (`cdk-bundled-minimatch-ghsa-3924`) covered
// GHSA-3924-r96c-gp9w (low, CVE-2026-141514, CWE-1321) on minimatch@11.0.9 at
// node_modules/aws-cdk-lib/node_modules/minimatch (inBundle), reached only
// through aws-cdk-lib's own bundled minimatch. Its documented removal condition
// - "the aws-cdk-lib release this repository pins bundles minimatch >=
// 11.0.10" - is now met: this repository pins aws-cdk-lib 2.279.0, whose public
// tarball (downloaded from the npm registry on 2026-12-13 and integrity-checked
// against the registry record: sha1 6352066c2880fe32c38b61b566a71bd9628b1ca9,
// sha512 beYzen9rzw7GAtLypYJAC3jEGlH9jLtI0bx/dHt2EP74nZhvd3dJGSsUGSfxYRPzMo1ZngxMQKQEd/7/opUDNg==)
// carries exactly one node_modules/minimatch at 11.0.12, with
// brace-expansion 5.1.4 and balanced-match 4.0.4. Retiring the exception is
// STANDARD MAINTENANCE of a RESOLVABLE occurrence, not a new exception grant.
//
// The bundled path carries no exception any more. The fixed-graph anchor below
// asserts the FIXED bundle positively (exact minimatch 11.0.12, never below the
// 11.0.10 advisory floor, and brace-expansion 5.1.4), so a bundled minimatch
// below 11.0.10, an unexpected brace-expansion, a second minimatch instance, or
// any node-path drift fails closed as an unexpected finding rather than being
// excepted. The self-test pins both directions: a bundled 11.0.9 fails the
// anchor and a bundled 11.0.12 satisfies it.
//
// ---------------------------------------------------------------------------
// E7 - minimatch 11.0.12 bundled inside aws-cdk-lib (added 2026-12-30)
// ---------------------------------------------------------------------------
// Finding   GHSA-p9q2-3w37-w9wr (moderate, CVE-2026-162207, CWE-407,
//           "Superlinear Compile-Time CPU DoS in mergeRows via Repeated
//           #mergeKeys Recomputation"), advisory range >= 11.0.0 < 11.0.25 with
//           a fixed event at 11.0.25, on minimatch@11.0.12 at
//           node_modules/aws-cdk-lib/node_modules/minimatch (inBundle), reached
//           only through aws-cdk-lib's own bundled minimatch. npm reports it on
//           every lockfile in AWS_CDK_LOCKFILES as the root `minimatch` entry
//           (effects ["aws-cdk-lib"]) plus one pure propagation entry
//           `aws-cdk-lib` (via ["minimatch"], effects []); osv-scanner reports
//           only the root package entry. Build-time only: the bundle is a
//           dependency of the cdk devDependency aws-cdk-lib, and no AppTheory
//           runtime package or Lambda ships it.
// Why an upgrade cannot resolve it (2026-12-30): the bundled copy is shipped
//           inside the aws-cdk-lib tarball and is not resolvable by any
//           lockfile edit or override. The newest published aws-cdk-lib
//           (2.280.1, probed from the registry tarball) still bundles minimatch
//           11.0.22, which is inside the advisory range. Only AWS can publish a
//           tarball that bundles >= 11.0.25.
// Ruling:   2026-12-30 operator ruling, SEC-2 bundled minimatch Option A: allow
//           exactly GHSA-p9q2-3w37-w9wr on the bundled aws-cdk-lib minimatch
//           path through the existing visible, self-expiring mechanism, until
//           2027-01-06, with removal when aws-cdk-lib bundles minimatch >=
//           11.0.25. This is a NEW exception under a 2026-12-30 ruling, NOT a
//           renewal of the retired E6 exception, and it does not touch
//           GHSA-3924-r96c-gp9w (still unexceptable, see E6 above). Findings
//           stay printed in the SEC-2 / audit evidence; NO bare suppression id
//           and no npm audit config override is introduced, and the GitHub
//           Dependabot alerts stay open and undismissed.
// Removal condition: the aws-cdk-lib release this repository pins bundles
//           minimatch >= 11.0.25, or it no longer bundles minimatch at
//           node_modules/aws-cdk-lib/node_modules/minimatch. Lockfile-local:
//           whether the pinned tarball bundles a patched copy is a property of
//           the lockfile's own bundled graph, so the probe reads no registry.
// Scope:    exactly package minimatch, exactly version 11.0.12, exactly the
//           bundled node path, exactly advisory GHSA-p9q2-3w37-w9wr (plus its
//           exact CVE alias in OSV mode), exactly the two npm finding shapes
//           above, and only the 27 lockfiles in AWS_CDK_LOCKFILES. Anything
//           else still fails closed, including the retired E6 shape
//           (GHSA-3924-r96c-gp9w on 11.0.9), a bundled 11.0.9 or 11.0.24, a
//           non-bundled or second minimatch node, and any lockfile outside the
//           reviewed set.
//
// ---------------------------------------------------------------------------
// E8 - the bundled aws-cdk-lib minimatch 11.0.12 (added 2026-12-31)
// ---------------------------------------------------------------------------
// Operator ruling quoted verbatim (2026-12-31): "if we cannot resolve a
// vulnerability because of AWS bundling we make an exception". It extends the
// operator's 2026-12-30 SEC-2 bundled minimatch Option A ruling (E7, which
// covers GHSA-p9q2-3w37-w9wr on the same bundled path) to the two advisories
// AWS published afterwards on that same AWS-bundled copy.
//
// Findings observed on 2026-12-31 by the two scanners SEC-2 actually runs
// (`npm --prefix cdk audit --audit-level=moderate --json` and
// `osv-scanner scan --lockfile=... --format=json`), which emit DIFFERENT entry
// sets for the same bundled copy:
//   * npm reports ONE entry per installed node listing EVERY advisory that
//     affects it, so `minimatch` arrives as a three-advisory aggregate on the
//     bundled node: GHSA-p9q2-3w37-w9wr (moderate, CVE-2026-162207, fixed
//     11.0.25), GHSA-69rp-mmxg-f33g (moderate, CVE-2026-162208, "DFA cache
//     eviction bypass causes excessive memory retention in minimatch with fixed
//     patterns", fixed 11.0.23), and GHSA-x3pc-7mcg-p4r2 (moderate,
//     CVE-2026-162209, "minimatch cache weight ignores optimizationLevel:2 row
//     expansion", fixed 11.0.14), with effects ["aws-cdk-lib"] and nodes
//     ["node_modules/aws-cdk-lib/node_modules/minimatch"]. This record's
//     advisory list is that exact observed aggregate; GHSA-p9q2-3w37-w9wr keeps
//     its own 2026-12-30 ruling and record (E7) and STILL expires on
//     2027-01-06, and in OSV mode E7 is matched first, so nothing about E7's
//     scope changes. npm also emits one pure propagation entry `aws-cdk-lib`
//     (via ["minimatch"], effects []), which E7's chain link already pins.
//   * osv-scanner reports one entry per (package, version, advisory): on
//     minimatch 11.0.12 it reports GHSA-69rp-mmxg-f33g (alias CVE-2026-162208),
//     GHSA-p9q2-3w37-w9wr (alias CVE-2026-162207, E7) and GHSA-x3pc-7mcg-p4r2
//     (alias CVE-2026-162209) as three separate entries.
// Why an upgrade cannot resolve it (2026-12-31): both copies ship INSIDE the
//           aws-cdk-lib tarball and are not resolvable by any lockfile edit or
//           override. The newest aws-cdk-lib probed from the registry tarball
//           (2.280.1, 2026-12-30) still bundles minimatch 11.0.22, which is
//           inside GHSA-69rp-mmxg-f33g's affected range (fixed 11.0.23) and
//           inside GHSA-p9q2-3w37-w9wr's (fixed 11.0.25). Only AWS can publish a
//           tarball that bundles >= 11.0.25.
// Ruling:   2026-12-31 operator ruling (verbatim above): a vulnerability that
//           cannot be resolved because AWS bundles the vulnerable copy gets an
//           exception. Scoped, visible and self-expiring exactly like E7.
// Removal condition: the aws-cdk-lib release this repository pins bundles
//           minimatch >= 11.0.25 (the highest fixed version among the three
//           advisories in this record), or it no longer bundles minimatch at
//           node_modules/aws-cdk-lib/node_modules/minimatch. Lockfile-local:
//           what the pinned tarball bundles is a property of the lockfile's own
//           bundled graph, so the probe reads no registry.
// Scope:    exactly package minimatch, exactly version 11.0.12, exactly the
//           bundled node path, exactly the three observed advisories (and their
//           exact CVE aliases in OSV mode), exactly the observed npm node /
//           effects shape, and only the 27 lockfiles in AWS_CDK_LOCKFILES. A
//           NON-bundled minimatch node is never excepted - the bundled-graph
//           anchor pins the whole minimatch node set, and the npm match pins the
//           node path.
//
// ---------------------------------------------------------------------------
// E9 - the bundled aws-cdk-lib @isaacs/nonrecursive-glob-match 1.1.0 (added
//      2026-12-31)
// ---------------------------------------------------------------------------
// Same 2026-12-31 operator ruling quoted verbatim above, same advisory as E8's
// second: GHSA-69rp-mmxg-f33g (moderate, CVE-2026-162208) also affects
// @isaacs/nonrecursive-glob-match >= 1.0.1 <= 1.1.10 (fixed 1.1.11), and the
// pinned aws-cdk-lib 2.279.0 tarball bundles that package at 1.1.0 as a
// dependency of its bundled minimatch.
// Findings observed on 2026-12-31:
//   * npm reports the node `@isaacs/nonrecursive-glob-match` itself with via
//     [{url: .../GHSA-69rp-mmxg-f33g}], effects [] and nodes
//     ["node_modules/aws-cdk-lib/node_modules/@isaacs/nonrecursive-glob-match"].
//     Because its effects list is empty, npm emits NO propagation entry for it -
//     which is why this record carries no chain links.
//   * osv-scanner reports @isaacs/nonrecursive-glob-match 1.1.0 with
//     GHSA-69rp-mmxg-f33g (alias CVE-2026-162208).
// Why an upgrade cannot resolve it (2026-12-31): the copy ships inside the
//           aws-cdk-lib tarball; no lockfile edit or override reaches it.
// Ruling:   2026-12-31 operator ruling (verbatim above), extending the 2026-12-30
//           Option A ruling to this AWS-bundled copy.
// Removal condition: the aws-cdk-lib release this repository pins bundles
//           @isaacs/nonrecursive-glob-match >= 1.1.11, or it no longer bundles it
//           at node_modules/aws-cdk-lib/node_modules/@isaacs/nonrecursive-glob-match.
//           Lockfile-local, same reasoning as E8.
// Scope:    exactly package @isaacs/nonrecursive-glob-match, exactly version
//           1.1.0, exactly the bundled node path, exactly advisory
//           GHSA-69rp-mmxg-f33g (plus its exact CVE alias in OSV mode), exactly
//           the observed npm shape, and only the 27 lockfiles in
//           AWS_CDK_LOCKFILES. The bundled-graph anchor asserts the bundled
//           @isaacs node set positively, so a non-bundled or second copy fails
//           closed even though OSV reports carry no node paths.
//
// ---------------------------------------------------------------------------
// Retired 2026-10-10 - brace-expansion bundled inside aws-cdk-lib
// ---------------------------------------------------------------------------
// The former E1 exception covered GHSA-6j4f-fj2g-mc7p, GHSA-q2hr-2g5m-vwhr, and
// GHSA-qhr7-859c-m2p7 on brace-expansion@5.0.9 at
// node_modules/aws-cdk-lib/node_modules/brace-expansion (inBundle), reached only
// through aws-cdk-lib's own bundled minimatch. Its documented removal condition -
// "the aws-cdk-lib version this repository pins bundles brace-expansion >=
// 5.0.12" - is now met: this repository pins aws-cdk-lib 2.277.0, whose
// published tarball bundles brace-expansion 5.0.13. Retiring the exception is
// STANDARD MAINTENANCE, not a new exception grant.
//
// Nothing excuses the bundled path any more. Exactly as before, every routed
// lockfile must satisfy the reviewed bundled-graph anchor below, and that anchor
// now asserts the FIXED graph positively (brace-expansion >= 5.0.12). A
// vulnerable bundle, an advisory on the bundled path, or any graph / node-path
// drift fails closed as an unexpected finding.
//
// ---------------------------------------------------------------------------
// Enforcement
// ---------------------------------------------------------------------------
// Each remaining exception is exact: lockfile, package, version, node path /
// dependency chain, and advisory ids. Each is ALSO self-expiring and fail
// closed:
//   * recheck_by - E2 2027-01-12 (renewed 2026-12-13), E5 2027-01-12 (renewed
//     2026-12-13), E7 2027-01-06 (granted 2026-12-30, never renewed), E8 and E9
//     2027-01-06 (granted 2026-12-31, never renewed) - after that date the
//     exception no longer applies and the checker fails, forcing a fresh
//     review;
//   * a removal probe runs on every invocation (never only when a finding
//     happens to appear), so a stale exception cannot survive by simply never
//     matching again; when a removal condition is met the checker fails with a
//     clear "removal condition met" message.
// The bundled-graph anchor is lockfile-local and needs no network: it asserts
// the fixed bundle positively and fails closed on a vulnerable bundle (any
// version below the patched floor), a different bundled version, or any
// node-path drift. E5's removal probe is lockfile-local too, because a published
// picomatch >= 4.0.8 cannot reach the cdk graph until micromatch changes its
// range; E7's is lockfile-local as well, because a patched bundled minimatch can
// only arrive inside a new aws-cdk-lib tarball and never through a lockfile
// edit; E8's and E9's are the same probe family over the bundled minimatch and
// bundled @isaacs/nonrecursive-glob-match nodes. The E2 removal probe reads the
// npm registry, and an unreachable
// registry is reported as BLOCKED (exit 2), never assumed clean.
// Machine contract: when an exception is applied the checker prints one line to
// stdout per exception beginning "exception-applied: " so a calling gate can
// prove that a non-zero scanner exit was caused by exactly the reviewed finding.
// ===========================================================================
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const registryBaseUrl = "https://registry.npmjs.org";
const registryTimeoutMs = 20000;
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const argv = process.argv.slice(2);
const selfTest = argv[0] === "--self-test";
const [mode, reportPath, lockfilePath] = argv;

if (!selfTest && (!new Set(["npm", "osv"]).has(mode) || !reportPath || !lockfilePath)) {
  console.error(
    "usage: node scripts/check-visible-aws-cdk-finding.mjs <npm|osv> <report-json> <package-lock.json>",
  );
  process.exit(2);
}

function fail(message) {
  console.error(`${mode ?? "self-test"}-scanner: FAIL (${message})`);
  process.exit(1);
}

function blocked(message) {
  console.error(`${mode ?? "self-test"}-scanner: BLOCKED (${message})`);
  process.exit(2);
}

function readJson(file, description) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    fail(`could not parse ${description} ${file}: ${err.message}`);
  }
}

function normalizePath(value) {
  return String(value ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function sameStringSet(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
  if (actual.length !== expected.length) return false;
  const actualSorted = [...actual].sort();
  const expectedSorted = [...expected].sort();
  return actualSorted.every((value, index) => value === expectedSorted[index]);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Pure: the OSV report entries this checker can honestly evaluate. Returns
// { entries, problems }; a non-empty `problems` means the report shape would
// otherwise hide findings from the loop below (a missing results array, a
// malformed result entry, a non-array packages list, a malformed package
// entry, or a non-array vulnerabilities list). A string-valued `packages`
// used to iterate character by character and read as "no findings". Pure so
// the self-test can drive it offline.
function collectOsvEntries(report) {
  const entries = [];
  const problems = [];
  if (!isRecord(report)) {
    return {
      entries,
      problems: [`OSV report is not a JSON object (got ${JSON.stringify(report)})`],
    };
  }
  if (!Array.isArray(report.results)) {
    return { entries, problems: ["OSV report is missing its results array"] };
  }
  for (const result of report.results) {
    if (!isRecord(result)) {
      problems.push(`OSV report has a malformed result entry (got ${JSON.stringify(result)})`);
      continue;
    }
    const packages = result.packages;
    if (packages === undefined || packages === null) continue;
    if (!Array.isArray(packages)) {
      problems.push(`OSV report result.packages must be an array (got ${JSON.stringify(packages)})`);
      continue;
    }
    for (const pkg of packages) {
      if (!isRecord(pkg)) {
        problems.push(`OSV report has a malformed package entry (got ${JSON.stringify(pkg)})`);
        continue;
      }
      const vulnerabilities = pkg.vulnerabilities;
      if (vulnerabilities === undefined || vulnerabilities === null) continue;
      if (!Array.isArray(vulnerabilities)) {
        problems.push(
          `OSV report package.vulnerabilities must be an array (got ${JSON.stringify(vulnerabilities)})`,
        );
        continue;
      }
      for (const vuln of vulnerabilities) {
        if (!isRecord(vuln)) {
          problems.push(`OSV report has a malformed vulnerability entry (got ${JSON.stringify(vuln)})`);
          continue;
        }
        entries.push({ result, pkg, vuln });
      }
    }
  }
  return { entries, problems };
}

function stringList(value) {
  return Array.isArray(value) ? value.map(String) : [];
}

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    String(value ?? "").trim(),
  );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? "",
  };
}

function compareParsedVersions(left, right) {
  for (const part of ["major", "minor", "patch"]) {
    if (left[part] !== right[part]) return left[part] - right[part];
  }
  return 0;
}

function compareVersionStrings(left, right) {
  const parsedLeft = parseVersion(left);
  const parsedRight = parseVersion(right);
  if (!parsedLeft || !parsedRight) return String(left).localeCompare(String(right));
  return compareParsedVersions(parsedLeft, parsedRight);
}

// A release counts only when it is stable (no prerelease component) and at or
// above the floor. Prereleases never satisfy a stable floor.
function isStableAtLeast(version, floor) {
  const parsed = parseVersion(version);
  const parsedFloor = parseVersion(floor);
  if (!parsed || !parsedFloor) return false;
  if (parsed.prerelease !== "") return false;
  return compareParsedVersions(parsed, parsedFloor) >= 0;
}

function stableVersionsAtLeast(versions, floor) {
  return versions.filter((version) => isStableAtLeast(version, floor)).sort(compareVersionStrings);
}

function fixedVersions(vuln, packageName) {
  const versions = [];
  for (const affected of vuln.affected ?? []) {
    if (affected?.package?.ecosystem !== "npm" || affected.package.name !== packageName) {
      continue;
    }
    for (const range of affected.ranges ?? []) {
      for (const event of range.events ?? []) {
        if (event?.fixed) versions.push(String(event.fixed));
      }
    }
  }
  return [...new Set(versions)];
}

// Identity of the lockfile this checker was handed, expressed relative to this
// repository so the PASS record names the file that was actually checked rather
// than the caller's spelling of it.
function canonicalLockfilePath(value) {
  const raw = String(value ?? "").trim();
  if (raw === "") return "";
  return path.relative(repositoryRoot, path.resolve(raw)).split(path.sep).join("/");
}

// ---------------------------------------------------------------------------
// The one shared exception list.
// ---------------------------------------------------------------------------

// The reviewed bundled graph anchor: the exact AWS CDK bundled graph this
// repository resolves after the aws-cdk-lib 2.279.0 bump, whose published,
// integrity-checked tarball bundles minimatch 11.0.12 (at or above
// GHSA-3924-r96c-gp9w's 11.0.10 fixed version, which is why the retired E6
// exception is gone) and brace-expansion 5.1.4. It is not an exception; it is
// the integrity assertion every routed lockfile must satisfy. It fails closed
// on a vulnerable bundle (any minimatch below 11.0.10 or any brace-expansion
// version below its patched floor), on a different bundled version, on any
// node-path drift, and on any second minimatch instance, so no non-bundled copy
// can hide behind the bundled path. The anchor is unchanged by the 2026-12-30
// Option A ruling: 11.0.12 stays the one accepted bundled copy, and the
// GHSA-p9q2-3w37-w9wr advisory that copy still carries is excepted by E7
// instead of being anchored away.
const AWS_CDK_BUNDLE = {
  packageName: "brace-expansion",
  packagePath: "node_modules/aws-cdk-lib/node_modules/brace-expansion",
  packageVersion: "5.1.4",
  cdkVersion: "2.279.0",
  isaacsPath: "node_modules/aws-cdk-lib/node_modules/@isaacs/nonrecursive-glob-match",
  isaacsVersion: "1.1.0",
  minimatchPath: "node_modules/aws-cdk-lib/node_modules/minimatch",
  minimatchVersion: "11.0.12",
  minimatchBraceExpansionRange: "^5.0.12",
  minimatchIsaacsRange: "^1.1.0",
  minimatchPatchedFloor: "11.0.10",
  patchedFloor: "5.0.12",
};

const expectation = {
  advisoryId: "GHSA-rgw5-rvv9-x895",
  advisoryUrl: "https://github.com/advisories/GHSA-rgw5-rvv9-x895",
  alias: "CVE-2026-69152",
  cdkVersion: AWS_CDK_BUNDLE.cdkVersion,
  // Asserted, not derived: the advisory's published fixed versions, recorded for the PASS record.
  fixedVersions: ["1.1.18", "2.1.4", "3.0.6", "5.0.9"],
  minimatchVersion: AWS_CDK_BUNDLE.minimatchVersion,
  packageName: AWS_CDK_BUNDLE.packageName,
  packagePath: AWS_CDK_BUNDLE.packagePath,
  packageVersion: AWS_CDK_BUNDLE.packageVersion,
};

// Every npm lockfile in this repository whose installed tree carries the
// bundled AWS CDK path. Each resolves exactly one brace-expansion, at
// node_modules/aws-cdk-lib/node_modules/brace-expansion inside the pinned
// aws-cdk-lib tarball, and the SEC-2 gate scans this same set (plus
// ts/package-lock.json, whose class routes to the TypeScript checker instead).
// This list must stay identical to the Node lockfile set gov-verify-rubric.sh
// scans; any lockfile outside this list that starts routing here still fails
// closed, because the bundled-graph anchor above is enforced on every routed
// lockfile. The self-test also compares this list with every tracked npm
// lockfile, so a new example lockfile cannot be left unscanned.
const AWS_CDK_LOCKFILES = [
  "cdk/package-lock.json",
  "examples/cdk/codebuild-job-runner/package-lock.json",
  "examples/cdk/edge-gateway/package-lock.json",
  "examples/cdk/hello-world/package-lock.json",
  "examples/cdk/import-pipeline/package-lock.json",
  "examples/cdk/kinesis-cloudwatch-logs/package-lock.json",
  "examples/cdk/lambda-packaging/package-lock.json",
  "examples/cdk/lambda-role/package-lock.json",
  "examples/cdk/lesser-parity/package-lock.json",
  "examples/cdk/local-resources/package-lock.json",
  "examples/cdk/local-iam/package-lock.json",
  "examples/cdk/local-iam-peer/package-lock.json",
  "examples/cdk/local-mcp-auth-facade/package-lock.json",
  "examples/cdk/local-tls/package-lock.json",
  "examples/cdk/media-cdn/package-lock.json",
  "examples/cdk/microvm-controller/package-lock.json",
  "examples/cdk/multilang/package-lock.json",
  "examples/cdk/path-routed-frontend/package-lock.json",
  "examples/cdk/protected-public-api-http/package-lock.json",
  "examples/cdk/protected-public-api-rest/package-lock.json",
  "examples/cdk/restv1-router/package-lock.json",
  "examples/cdk/s3-vectors-semantic-search/package-lock.json",
  "examples/cdk/sqs-queue/package-lock.json",
  "examples/cdk/ssr-only-provided-assets-site/package-lock.json",
  "examples/cdk/ssr-site/package-lock.json",
  "examples/cdk/web-function/package-lock.json",
  "examples/cdk/web-function-python/package-lock.json",
];

const E2 = {
  exceptionId: "jsii-toolchain-braces",
  kind: "dev-chain",
  lockfiles: ["cdk/package-lock.json"],
  packageName: "braces",
  packagePath: "node_modules/braces",
  packageVersion: "3.0.3",
  patchedFloor: "3.0.4",
  effects: ["micromatch"],
  // The exact npm propagation chain, root first: braces <- micromatch <-
  // fast-glob <- jsii-rosetta <- jsii-pacmak. npm reports each link as a pure
  // propagation of the single braces advisory.
  chain: [
    { name: "micromatch", path: "node_modules/micromatch", via: "braces", effects: ["fast-glob"] },
    { name: "fast-glob", path: "node_modules/fast-glob", via: "micromatch", effects: ["jsii-rosetta"] },
    { name: "jsii-rosetta", path: "node_modules/jsii-rosetta", via: "fast-glob", effects: ["jsii-pacmak"] },
    { name: "jsii-pacmak", path: "node_modules/jsii-pacmak", via: "jsii-rosetta", effects: [] },
  ],
  advisories: [
    {
      id: "GHSA-vfj7-8cjw-p6xm",
      alias: "CVE-2026-93687",
      url: "https://github.com/advisories/GHSA-vfj7-8cjw-p6xm",
    },
  ],
  operatorRuling: "2026-10-04",
  owner: "theory-cloud/AppTheory steward (Factory dependency sweeps)",
  recheckBy: "2027-01-12",
  renewal:
    "Renewed 2026-12-13 from 2026-12-14 to 2027-01-12 under the operator's standing exception policy of 2026-12-07 (Factory docs/001-current-decisions.md, \"Unresolvable vulnerabilities use the standing exception policy\"; per-occurrence re-approval is not required). Standard maintenance under the existing 2026-10-04 ruling; no new exception grant, and the exact scope (advisory, package, version, node) and removal condition are unchanged. Evidence checked 2026-12-13: `npm view braces version` answers 3.0.3 (published 2024-05-21T08:59:11.390Z) and the registry's full published version list ends at 3.0.3, so NO patched braces (> 3.0.3) exists and the removal condition is unmet. The aws-cdk-lib 2.278.0 -> 2.279.0 move did not touch this finding: cdk/package-lock.json still resolves exactly one dev braces 3.0.3 at node_modules/braces through the same jsii-pacmak / jsii-rosetta / fast-glob / micromatch chain. Earlier renewals: 2026-12-07 from 2026-12-01 (receipt m3-at-e2-operator-decision.md), 2026-11-01 from 2026-11-02.",
  justification:
    "AWS-published build-toolchain transitive chain with no upstream fix: braces <= 3.0.3 is affected and npm publishes no patched release, so the jsii-pacmak dev toolchain cannot be upgraded out of it. Build-time only; AppTheory ships no runtime package or Lambda with it. Operator-ruled 2026-10-04, same treatment as the retired bundled-dependency exception. Self-expiring; see the removal condition in this file.",
  removalCondition:
    "a patched braces (> 3.0.3) is published, or the jsii toolchain no longer resolves braces <= 3.0.3",
};

const E5 = {
  exceptionId: "cdk-dev-picomatch",
  kind: "dev-chain",
  lockfiles: ["cdk/package-lock.json"],
  packageName: "picomatch",
  packagePath: "node_modules/picomatch",
  packageVersion: "2.3.2",
  patchedFloor: "4.0.8",
  effects: ["micromatch"],
  // npm propagation chain, root first: picomatch <- micromatch <- fast-glob <-
  // jsii-rosetta <- jsii-pacmak. Each link is a pure propagation of the single
  // picomatch advisory.
  chain: [
    { name: "micromatch", path: "node_modules/micromatch", via: "picomatch", effects: ["fast-glob"] },
    { name: "fast-glob", path: "node_modules/fast-glob", via: "micromatch", effects: ["jsii-rosetta"] },
    { name: "jsii-rosetta", path: "node_modules/jsii-rosetta", via: "fast-glob", effects: ["jsii-pacmak"] },
    { name: "jsii-pacmak", path: "node_modules/jsii-pacmak", via: "jsii-rosetta", effects: [] },
  ],
  advisories: [
    {
      id: "GHSA-fc5q-39xc-vjpf",
      alias: "CVE-2026-112366",
      url: "https://github.com/advisories/GHSA-fc5q-39xc-vjpf",
    },
  ],
  operatorRuling: "2026-11-17",
  owner: "theory-cloud/AppTheory steward (Factory dependency sweeps)",
  recheckBy: "2027-01-12",
  renewal:
    "Renewed 2026-12-13 from 2026-12-14 to 2027-01-12 under the operator's standing exception policy of 2026-12-07 (Factory docs/001-current-decisions.md, \"Unresolvable vulnerabilities use the standing exception policy\"; per-occurrence re-approval is not required). Standard maintenance under the existing 2026-11-17 ruling; no new exception grant, and the exact scope (advisory, package, version, node) and removal condition are unchanged. Evidence checked 2026-12-13: `npm view picomatch version` answers 4.0.7 (published 2026-08-24T14:36:23.690Z) and the registry's full published version list ends at 4.0.7, so no release above the advisory's last affected 4.0.7 exists, and the cdk lockfile still resolves picomatch 2.3.2 for micromatch, so the removal condition is unmet. The aws-cdk-lib 2.278.0 -> 2.279.0 move did not touch this node. Earlier renewal: 2026-12-07 from 2026-12-01 (receipt m3-at-e5-operator-decision.md).",
  justification:
    "Operator-ruled 2026-11-17 (Factory docs/058 DEPS-20261117): picomatch <= 4.0.7 is affected by GHSA-fc5q-39xc-vjpf and npm publishes NO patched picomatch (latest 4.0.7, no fixed event), so the jsii dev toolchain cannot be upgraded out of it. Build-time only; cdk/ declares no runtime dependencies and no AppTheory runtime package or Lambda ships it. Self-expiring; see the removal condition.",
  removalCondition:
    "a picomatch release patches GHSA-fc5q-39xc-vjpf (a stable picomatch >= 4.0.8 is published) and the jsii toolchain resolves it, or cdk/ no longer resolves picomatch <= 4.0.7",
};

// E7 (added 2026-12-30) - GHSA-p9q2-3w37-w9wr on the minimatch 11.0.12 that the
// pinned aws-cdk-lib 2.279.0 bundles. NEW operator-ruled exception under the
// 2026-12-30 SEC-2 bundled minimatch Option A ruling: it is NOT a renewal of the
// retired E6 exception and it does not touch GHSA-3924-r96c-gp9w. Exact scope
// only: the bundled node path at exactly 11.0.12, exactly one advisory (its
// exact CVE alias in OSV mode), the exact npm root shape (effects
// ["aws-cdk-lib"]) plus npm's single pure propagation entry (`aws-cdk-lib`, via
// ["minimatch"], effects []), and only the 27 lockfiles in AWS_CDK_LOCKFILES.
// The bundled-graph anchor above is unchanged and still fails closed on any
// other bundled version, a second or non-bundled minimatch node, or node-path
// drift.
const E7 = {
  exceptionId: "cdk-bundled-minimatch-p9q2",
  kind: "bundled-chain",
  lockfiles: [...AWS_CDK_LOCKFILES],
  packageName: "minimatch",
  packagePath: "node_modules/aws-cdk-lib/node_modules/minimatch",
  packageVersion: "11.0.12",
  patchedFloor: "11.0.25",
  effects: ["aws-cdk-lib"],
  // npm's only other entry for this finding is a pure propagation of the single
  // minimatch advisory: aws-cdk-lib itself, via minimatch, with no further
  // effects. It carries no advisory identity of its own, exactly like the E2 and
  // E5 chain links, so the root entry's exact advisory is what pins identity.
  chain: [{ name: "aws-cdk-lib", path: "node_modules/aws-cdk-lib", via: "minimatch", effects: [] }],
  advisories: [
    {
      id: "GHSA-p9q2-3w37-w9wr",
      alias: "CVE-2026-162207",
      url: "https://github.com/advisories/GHSA-p9q2-3w37-w9wr",
    },
  ],
  operatorRuling: "2026-12-30 (SEC-2 bundled minimatch Option A)",
  owner: "theory-cloud/AppTheory steward (Factory dependency sweeps)",
  recheckBy: "2027-01-06",
  justification:
    "Operator-ruled 2026-12-30 (SEC-2 bundled minimatch Option A; Factory docs/058 P-THE-129): GHSA-p9q2-3w37-w9wr affects minimatch >= 11.0.0 < 11.0.25 and the pinned aws-cdk-lib 2.279.0 tarball bundles minimatch 11.0.12, which no lockfile edit or override can resolve - only AWS can publish a tarball that bundles >= 11.0.25, and the newest published aws-cdk-lib (2.280.1) still bundles 11.0.22. Build-time only: no AppTheory runtime package or Lambda ships it. Exactly this advisory on exactly this bundled node path, in the 27 AWS_CDK_LOCKFILES lockfiles, self-expiring on 2027-01-06. A NEW exception under the 2026-12-30 ruling, not a renewal of the retired E6 exception, and it does not touch GHSA-3924-r96c-gp9w. The finding stays printed in the SEC-2 / audit evidence and the GitHub Dependabot alerts stay open.",
  removalCondition:
    "the aws-cdk-lib release this repository pins bundles minimatch >= 11.0.25 (or no longer bundles minimatch at node_modules/aws-cdk-lib/node_modules/minimatch)",
};

// E8 (added 2026-12-31) - the two advisories AWS published after the Option A
// ruling, on the same AWS-bundled aws-cdk-lib minimatch 11.0.12 (GHSA-69rp-mmxg-f33g
// and GHSA-x3pc-7mcg-p4r2). Operator ruling, quoted verbatim: "if we cannot
// resolve a vulnerability because of AWS bundling we make an exception"
// (2026-12-31), extending the 2026-12-30 SEC-2 bundled minimatch Option A
// ruling. Exact scope only: the bundled node path at exactly 11.0.12, the exact
// advisory set npm reports for that node on 2026-12-31 (the three-advisory
// aggregate - npm emits ONE entry per installed node, so GHSA-p9q2-3w37-w9wr,
// which keeps its own E7 record and ruling, is part of that observed aggregate
// and nothing more), the exact npm node/effects shape, the three exact CVE
// aliases in OSV mode, and only the 27 lockfiles in AWS_CDK_LOCKFILES. E7 stays
// in the list BEFORE this record, so in OSV mode the GHSA-p9q2-3w37-w9wr entry
// is still attributed to E7. The bundled-graph anchor is unchanged and still
// fails closed on any other bundled version, a second or non-bundled minimatch
// node, or node-path drift.
const E8 = {
  exceptionId: "cdk-bundled-minimatch-69rp-x3pc",
  kind: "bundled-chain",
  lockfiles: [...AWS_CDK_LOCKFILES],
  packageName: "minimatch",
  packagePath: "node_modules/aws-cdk-lib/node_modules/minimatch",
  packageVersion: "11.0.12",
  // The highest fixed version among the three advisories this record covers
  // (GHSA-p9q2-3w37-w9wr fixes at 11.0.25, GHSA-69rp-mmxg-f33g at 11.0.23,
  // GHSA-x3pc-7mcg-p4r2 at 11.0.14), so the removal condition is met only when
  // the pinned aws-cdk-lib bundles a copy that clears all of them.
  patchedFloor: "11.0.25",
  effects: ["aws-cdk-lib"],
  // npm's only other entry for these findings is the pure propagation of the
  // single minimatch node: aws-cdk-lib itself, via minimatch, with no further
  // effects. E7's chain link already pins exactly that shape, so this record
  // carries no additional chain links of its own.
  chain: [],
  // The exact advisory set npm reports for this bundled node on 2026-12-31. The
  // first two entries are the advisories THIS record rules and are what the OSV
  // matcher attributes to it; the third is the same node's pre-existing E7
  // advisory, which npm aggregates into the same entry and which stays owned by
  // E7 (2026-12-30 ruling, recheck_by 2027-01-06).
  advisories: [
    {
      id: "GHSA-69rp-mmxg-f33g",
      alias: "CVE-2026-162208",
      url: "https://github.com/advisories/GHSA-69rp-mmxg-f33g",
    },
    {
      id: "GHSA-x3pc-7mcg-p4r2",
      alias: "CVE-2026-162209",
      url: "https://github.com/advisories/GHSA-x3pc-7mcg-p4r2",
    },
    {
      id: "GHSA-p9q2-3w37-w9wr",
      alias: "CVE-2026-162207",
      url: "https://github.com/advisories/GHSA-p9q2-3w37-w9wr",
    },
  ],
  operatorRuling:
    '2026-12-31 ("if we cannot resolve a vulnerability because of AWS bundling we make an exception")',
  owner: "theory-cloud/AppTheory steward (Factory dependency sweeps)",
  recheckBy: "2027-01-06",
  justification:
    'Operator-ruled 2026-12-31, verbatim: "if we cannot resolve a vulnerability because of AWS bundling we make an exception" - extending the 2026-12-30 SEC-2 bundled minimatch Option A ruling (E7). GHSA-69rp-mmxg-f33g (moderate, CVE-2026-162208, fixed 11.0.23) and GHSA-x3pc-7mcg-p4r2 (moderate, CVE-2026-162209, fixed 11.0.14) land on the minimatch 11.0.12 copy that the pinned aws-cdk-lib 2.279.0 tarball bundles, which no lockfile edit or override can resolve - only AWS can publish a tarball that bundles the fixed copies (the newest aws-cdk-lib probed 2026-12-30, 2.280.1, still bundles 11.0.22). Build-time only: no AppTheory runtime package or Lambda ships it. Exactly these advisories as npm reports them on exactly this bundled node path, in the 27 AWS_CDK_LOCKFILES lockfiles, self-expiring on 2027-01-06. Findings stay printed in the SEC-2 / audit evidence; NO bare suppression id and no npm audit config override is introduced, and the GitHub Dependabot alerts stay open and undismissed.',
  removalCondition:
    "the aws-cdk-lib release this repository pins bundles minimatch >= 11.0.25 (or no longer bundles minimatch at node_modules/aws-cdk-lib/node_modules/minimatch)",
};

// E9 (added 2026-12-31) - the same GHSA-69rp-mmxg-f33g on the second copy the
// pinned aws-cdk-lib bundles: @isaacs/nonrecursive-glob-match 1.1.0, reached
// through the bundled minimatch's own `^1.1.0` edge. Same 2026-12-31 operator
// ruling, quoted verbatim in E8 above. Exact scope only: that bundled node path
// at exactly 1.1.0, exactly one advisory (its exact CVE alias in OSV mode), the
// exact npm shape (effects [], so npm emits no propagation entry - hence the
// empty chain), and only the 27 lockfiles in AWS_CDK_LOCKFILES.
const E9 = {
  exceptionId: "cdk-bundled-nonrecursive-glob-match-69rp",
  kind: "bundled-chain",
  lockfiles: [...AWS_CDK_LOCKFILES],
  packageName: "@isaacs/nonrecursive-glob-match",
  packagePath: "node_modules/aws-cdk-lib/node_modules/@isaacs/nonrecursive-glob-match",
  packageVersion: "1.1.0",
  patchedFloor: "1.1.11",
  effects: [],
  // npm reports this node with via [{url: GHSA-69rp-mmxg-f33g}] and effects [],
  // so there is no propagation entry to pin: the chain is genuinely empty.
  chain: [],
  advisories: [
    {
      id: "GHSA-69rp-mmxg-f33g",
      alias: "CVE-2026-162208",
      url: "https://github.com/advisories/GHSA-69rp-mmxg-f33g",
    },
  ],
  operatorRuling:
    '2026-12-31 ("if we cannot resolve a vulnerability because of AWS bundling we make an exception")',
  owner: "theory-cloud/AppTheory steward (Factory dependency sweeps)",
  recheckBy: "2027-01-06",
  justification:
    'Operator-ruled 2026-12-31, verbatim: "if we cannot resolve a vulnerability because of AWS bundling we make an exception". GHSA-69rp-mmxg-f33g (moderate, CVE-2026-162208) affects @isaacs/nonrecursive-glob-match >= 1.0.1 <= 1.1.10 (fixed 1.1.11), and the pinned aws-cdk-lib 2.279.0 tarball bundles that package at 1.1.0 as a dependency of its bundled minimatch, so no lockfile edit or override reaches it - only AWS can publish a tarball that bundles >= 1.1.11. Build-time only: no AppTheory runtime package or Lambda ships it. Exactly this advisory on exactly this bundled node path, in the 27 AWS_CDK_LOCKFILES lockfiles, self-expiring on 2027-01-06. Findings stay printed in the SEC-2 / audit evidence; NO bare suppression id and no npm audit config override is introduced, and the GitHub Dependabot alerts stay open and undismissed.',
  removalCondition:
    "the aws-cdk-lib release this repository pins bundles @isaacs/nonrecursive-glob-match >= 1.1.11 (or no longer bundles it at node_modules/aws-cdk-lib/node_modules/@isaacs/nonrecursive-glob-match)",
};

const EXCEPTIONS = [E2, E5, E7, E8, E9];

function exceptionById(exceptionId) {
  return EXCEPTIONS.find((exception) => exception.exceptionId === exceptionId) ?? null;
}

// ---------------------------------------------------------------------------
// npm-audit finding matcher
// ---------------------------------------------------------------------------

// Advisory objects carry a url; propagation entries are bare package-name
// strings. Returns the url list only when the via list is purely advisory
// objects, otherwise null (an unmatchable shape).
function npmViaAdvisoryUrls(via) {
  const entries = Array.isArray(via) ? via : [];
  const urls = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || typeof entry.url !== "string" || entry.url === "") {
      return null;
    }
    urls.push(normalizePath(entry.url));
  }
  return urls;
}

// Returns the propagation parent names only when the via list is purely
// package-name strings, otherwise null.
function npmViaPropagationNames(via) {
  const entries = Array.isArray(via) ? via : [];
  if (entries.length === 0) return null;
  if (!entries.every((entry) => typeof entry === "string")) return null;
  return entries.slice();
}

// The reviewed finding shapes are E2's braces root and exact propagation chain
// (cdk lockfile only), E5's picomatch root and exact propagation chain, E7's
// bundled aws-cdk-lib minimatch root (the GHSA-p9q2-3w37-w9wr-only shape) plus
// npm's single pure propagation entry, E8's bundled minimatch root in the exact
// three-advisory aggregate npm reports for that node (E7 is tried first and
// does not match an aggregate, so the aggregate falls through to E8 and nothing
// else), and E9's bundled @isaacs/nonrecursive-glob-match root (every lockfile
// in AWS_CDK_LOCKFILES). Findings on the retired E1 bundled brace-expansion, E3
// bundled minimatch and E6 bundled minimatch shapes still match nothing here:
// the bundled graph is asserted positively by the fixed-graph anchor instead.
function npmMatchingException(name, vuln, canonicalLockfile) {
  for (const exception of EXCEPTIONS) {
    if (!exception.lockfiles.includes(canonicalLockfile)) continue;
    if (name === exception.packageName) {
      const urls = npmViaAdvisoryUrls(vuln.via);
      if (
        vuln.name === exception.packageName &&
        urls !== null &&
        sameStringSet(urls, exception.advisories.map((advisory) => advisory.url)) &&
        sameStringSet(stringList(vuln.nodes), [exception.packagePath]) &&
        sameStringSet(stringList(vuln.effects), exception.effects)
      ) {
        return exception;
      }
      continue;
    }
    const link = exception.chain.find((candidate) => candidate.name === name);
    if (!link) continue;
    const propagation = npmViaPropagationNames(vuln.via);
    if (
      vuln.name === link.name &&
      propagation !== null &&
      sameStringSet(propagation, [link.via]) &&
      sameStringSet(stringList(vuln.nodes), [link.path]) &&
      sameStringSet(stringList(vuln.effects), link.effects)
    ) {
      return exception;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// OSV finding matcher
// ---------------------------------------------------------------------------

function osvSourceMatchesLockfile(sourcePath, canonicalLockfile) {
  const normalized = normalizePath(sourcePath);
  if (normalized === "") return false;
  if (normalized === canonicalLockfile) return true;
  if (normalized.endsWith(`/${canonicalLockfile}`)) return true;
  return canonicalLockfilePath(normalized) === canonicalLockfile;
}

function osvMatchingException(result, pkg, vuln, canonicalLockfile) {
  const packageInfo = pkg?.package ?? {};
  for (const exception of EXCEPTIONS) {
    if (!exception.lockfiles.includes(canonicalLockfile)) continue;
    if (!osvSourceMatchesLockfile(result?.source?.path, canonicalLockfile)) continue;
    if (packageInfo.ecosystem !== "npm") continue;
    if (packageInfo.name !== exception.packageName) continue;
    if (packageInfo.version !== exception.packageVersion) continue;
    const advisory = exception.advisories.find((candidate) => candidate.id === vuln.id);
    if (!advisory) continue;
    if (!sameStringSet(stringList(vuln.aliases), [advisory.alias])) continue;
    return exception;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lockfile graph assertions (the fail-closed anchors)
// ---------------------------------------------------------------------------

// Problems with the fixed bundled AWS CDK brace-expansion graph. An empty list
// means the lockfile matches the reviewed fixed bundle exactly. Pure so the
// self-test can drive it.
function awsCdkBundleGraphProblems(packages) {
  const problems = [];
  const bracePaths = Object.keys(packages).filter(
    (key) =>
      key === `node_modules/${expectation.packageName}` ||
      key.endsWith(`/node_modules/${expectation.packageName}`),
  );
  const minimatchPaths = Object.keys(packages).filter(
    (key) => key === "node_modules/minimatch" || key.endsWith("/node_modules/minimatch"),
  );
  const isaacsPaths = Object.keys(packages).filter(
    (key) =>
      key === "node_modules/@isaacs/nonrecursive-glob-match" ||
      key.endsWith("/node_modules/@isaacs/nonrecursive-glob-match"),
  );
  const cdkPackage = packages["node_modules/aws-cdk-lib"];
  const minimatchPackage = packages[AWS_CDK_BUNDLE.minimatchPath];
  const bracePackage = packages[expectation.packagePath];
  const isaacsPackage = packages[AWS_CDK_BUNDLE.isaacsPath];

  const graphMatches =
    sameStringSet(bracePaths, [expectation.packagePath]) &&
    sameStringSet(minimatchPaths, [AWS_CDK_BUNDLE.minimatchPath]) &&
    sameStringSet(isaacsPaths, [AWS_CDK_BUNDLE.isaacsPath]) &&
    cdkPackage?.version === expectation.cdkVersion &&
    Array.isArray(cdkPackage?.bundleDependencies) &&
    cdkPackage.bundleDependencies.includes("minimatch") &&
    minimatchPackage?.version === expectation.minimatchVersion &&
    minimatchPackage?.inBundle === true &&
    minimatchPackage?.dependencies?.[expectation.packageName] ===
      AWS_CDK_BUNDLE.minimatchBraceExpansionRange &&
    minimatchPackage?.dependencies?.["@isaacs/nonrecursive-glob-match"] ===
      AWS_CDK_BUNDLE.minimatchIsaacsRange &&
    isaacsPackage?.version === AWS_CDK_BUNDLE.isaacsVersion &&
    isaacsPackage?.inBundle === true &&
    bracePackage?.inBundle === true &&
    bracePackage?.dependencies?.["balanced-match"] === "^4.0.2";

  if (!graphMatches) {
    const bundledMinimatchVersion = minimatchPackage?.version;
    if (
      bundledMinimatchVersion &&
      compareVersionStrings(bundledMinimatchVersion, AWS_CDK_BUNDLE.minimatchPatchedFloor) < 0
    ) {
      problems.push(
        `the bundled aws-cdk-lib minimatch ${bundledMinimatchVersion} is below the fixed floor ${AWS_CDK_BUNDLE.minimatchPatchedFloor}; the vulnerable bundle must not ship`,
      );
    } else {
      problems.push(
        `lockfile graph no longer matches the reviewed fixed AWS CDK bundled ${expectation.packageName} path`,
      );
    }
    return problems;
  }

  const bundledVersion = bracePackage?.version;
  if (bundledVersion !== expectation.packageVersion) {
    if (bundledVersion && compareVersionStrings(bundledVersion, AWS_CDK_BUNDLE.patchedFloor) < 0) {
      problems.push(
        `the bundled aws-cdk-lib ${expectation.packageName} ${bundledVersion} is below the fixed floor ${AWS_CDK_BUNDLE.patchedFloor}; the vulnerable bundle must not ship`,
      );
    } else {
      problems.push(
        `lockfile graph no longer matches the reviewed fixed AWS CDK bundled ${expectation.packageName} path`,
      );
    }
  }
  return problems;
}

// Problems with the reviewed jsii braces chain. An empty list means the cdk
// lockfile matches the reviewed chain exactly. Pure so the self-test can drive
// it.
function jsiiBracesChainProblems(packages) {
  const problems = [];
  const bracePaths = Object.keys(packages).filter(
    (key) => key === `node_modules/${E2.packageName}` || key.endsWith(`/node_modules/${E2.packageName}`),
  );
  const bracePackage = packages[E2.packagePath];

  if (!sameStringSet(bracePaths, [E2.packagePath]) || bracePackage?.dev !== true) {
    problems.push(
      `lockfile graph no longer matches the reviewed ${E2.exceptionId} exception (expected exactly one dev ${E2.packageName} at ${E2.packagePath})`,
    );
    return problems;
  }

  // braces always depends on fill-range; a braces package without it is not the
  // reviewed release.
  if (bracePackage?.dependencies?.["fill-range"] === undefined) {
    problems.push(
      `lockfile graph no longer matches the reviewed ${E2.exceptionId} exception (${E2.packageName} is missing its fill-range dependency)`,
    );
  }

  const version = bracePackage?.version;
  if (version && compareVersionStrings(version, E2.patchedFloor) >= 0) {
    problems.push(
      `reviewed exception ${E2.exceptionId} removal condition met: the jsii toolchain now resolves ${E2.packageName} ${version} >= ${E2.patchedFloor}; remove the exception`,
    );
  } else if (version !== E2.packageVersion) {
    problems.push(
      `lockfile graph no longer matches the reviewed ${E2.exceptionId} exception (expected ${E2.packageName} ${E2.packageVersion})`,
    );
  }

  for (const link of E2.chain) {
    const linkPackage = packages[link.path];
    if (linkPackage?.dev !== true) {
      problems.push(
        `lockfile graph no longer matches the reviewed ${E2.exceptionId} exception (expected the dev ${link.name} at ${link.path})`,
      );
      continue;
    }
    if (!linkPackage.dependencies?.[link.via] && !linkPackage.peerDependencies?.[link.via]) {
      problems.push(
        `lockfile graph no longer matches the reviewed ${E2.exceptionId} exception (${link.name} no longer depends on ${link.via})`,
      );
    }
  }
  return problems;
}

// Problems with the reviewed jsii picomatch chain. An empty list means the cdk
// lockfile matches the reviewed chain exactly. Pure so the self-test can drive
// it.
function jsiiPicomatchChainProblems(packages) {
  const problems = [];
  const picomatchPaths = Object.keys(packages).filter(
    (key) => key === E5.packagePath || key.endsWith(`/${E5.packagePath}`),
  );
  const node = packages[E5.packagePath];

  if (!sameStringSet(picomatchPaths, [E5.packagePath]) || node?.dev !== true) {
    problems.push(
      `lockfile graph no longer matches the reviewed ${E5.exceptionId} exception (expected exactly one dev ${E5.packageName} at ${E5.packagePath})`,
    );
    return problems;
  }

  const version = node?.version;
  if (version && compareVersionStrings(version, E5.patchedFloor) >= 0) {
    problems.push(
      `reviewed exception ${E5.exceptionId} removal condition met: the jsii toolchain now resolves ${E5.packageName} ${version} >= ${E5.patchedFloor}; remove the exception`,
    );
  } else if (version !== E5.packageVersion) {
    problems.push(
      `lockfile graph no longer matches the reviewed ${E5.exceptionId} exception (expected ${E5.packageName} ${E5.packageVersion})`,
    );
  }

  // Dev-only proof, structural half: the cdk package must not declare
  // picomatch as a runtime dependency.
  if (Object.keys(packages[""]?.dependencies ?? {}).includes(E5.packageName)) {
    problems.push(
      `lockfile graph no longer matches the reviewed ${E5.exceptionId} exception (${E5.packageName} is declared as a runtime dependency)`,
    );
  }

  for (const link of E5.chain) {
    const linkPackage = packages[link.path];
    if (linkPackage?.dev !== true) {
      problems.push(
        `lockfile graph no longer matches the reviewed ${E5.exceptionId} exception (expected the dev ${link.name} at ${link.path})`,
      );
      continue;
    }
    if (!linkPackage.dependencies?.[link.via] && !linkPackage.peerDependencies?.[link.via]) {
      problems.push(
        `lockfile graph no longer matches the reviewed ${E5.exceptionId} exception (${link.name} no longer depends on ${link.via})`,
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Removal conditions (pure, so the self-test can drive them without network)
// ---------------------------------------------------------------------------

function recheckExpired(nowIso, recheckBy) {
  return Date.parse(nowIso) >= Date.parse(`${recheckBy}T00:00:00Z`);
}

function e2RemovalReasons({ publishedStablePatchedBraces }) {
  const reasons = [];
  if (publishedStablePatchedBraces.length > 0) {
    reasons.push(
      `a patched ${E2.packageName} (>= ${E2.patchedFloor}) is published to npm: ${publishedStablePatchedBraces.join(", ")}`,
    );
  }
  return reasons;
}

// E5's removal condition is lockfile-local: a published picomatch >= 4.0.8
// cannot reach the cdk graph until micromatch changes its `^2.3.1` range, so a
// registry read would trigger the removal message while no installable fix
// exists. The graph anchor and this probe both fail when the toolchain actually
// resolves a patched picomatch. Pure so the self-test can drive it.
function e5RemovalReasons(packages) {
  const reasons = [];
  const version = packages[E5.packagePath]?.version;
  if (version && compareVersionStrings(version, E5.patchedFloor) >= 0) {
    reasons.push(
      `the jsii toolchain now resolves ${E5.packageName} ${version} >= ${E5.patchedFloor}`,
    );
  }
  return reasons;
}

// E7's removal condition is lockfile-local too: a patched bundled minimatch can
// only arrive inside a new aws-cdk-lib tarball, so the pinned copy is a property
// of the lockfile's own bundled graph and no registry read is involved (there is
// no network flakiness and no BLOCKED path to get wrong). The probe fires on
// BOTH halves of the removal condition: the bundled copy reaching the patched
// floor, or the bundled node path disappearing altogether - either way the
// exception is stale and must be removed. Pure so the self-test can drive it.
function bundledNodeRemovalReasons(exception, packages) {
  const reasons = [];
  const node = packages[exception.packagePath];
  if (!node) {
    reasons.push(
      `the pinned aws-cdk-lib no longer bundles ${exception.packageName} at ${exception.packagePath}`,
    );
    return reasons;
  }
  const version = node.version;
  if (version && compareVersionStrings(version, exception.patchedFloor) >= 0) {
    reasons.push(
      `the pinned aws-cdk-lib now bundles ${exception.packageName} ${version} >= ${exception.patchedFloor}`,
    );
  }
  return reasons;
}

function e7RemovalReasons(packages) {
  return bundledNodeRemovalReasons(E7, packages);
}

// E8 (the bundled minimatch 11.0.12 under the 2026-12-31 AWS-bundling ruling)
// and E9 (the bundled @isaacs/nonrecursive-glob-match 1.1.0 under the same
// ruling) use the same lockfile-local probe: a patched copy can only arrive
// inside a new aws-cdk-lib tarball, so both halves of each removal condition -
// the bundled copy reaching the patched floor, or the bundled node path
// disappearing - are decided from the lockfile alone, with no registry read.
function e8RemovalReasons(packages) {
  return bundledNodeRemovalReasons(E8, packages);
}

function e9RemovalReasons(packages) {
  return bundledNodeRemovalReasons(E9, packages);
}

// ---------------------------------------------------------------------------
// Registry-backed removal probe
// ---------------------------------------------------------------------------

async function fetchRegistryDocument(url, description, accept = "application/json") {
  let response;
  try {
    response = await fetch(url, {
      headers: { accept },
      signal: AbortSignal.timeout(registryTimeoutMs),
    });
  } catch (err) {
    blocked(`could not reach the npm registry for ${description} (${url}): ${err.message}`);
  }
  if (!response.ok) {
    blocked(`npm registry returned HTTP ${response.status} for ${description} (${url})`);
  }
  try {
    return await response.json();
  } catch (err) {
    blocked(`could not parse the npm registry response for ${description} (${url}): ${err.message}`);
  }
}

async function e2RemovalProbe() {
  const bracesDocument = await fetchRegistryDocument(
    `${registryBaseUrl}/${E2.packageName}`,
    `${E2.packageName} versions`,
    "application/vnd.npm.install-v1+json",
  );
  return e2RemovalReasons({
    publishedStablePatchedBraces: stableVersionsAtLeast(
      Object.keys(bracesDocument.versions ?? {}),
      E2.patchedFloor,
    ),
  });
}

// ---------------------------------------------------------------------------
// Self-test (offline, deterministic: exercises every negative the gate relies
// on, plus the recheck_by boundary and each removal condition).
// ---------------------------------------------------------------------------

// Reads the SEC-2 Node scan set out of the governance verifier, so the scanned
// lockfile scope and the gate's scan surface cannot drift apart silently.
// Returns null when the array cannot be found, which fails the comparison that
// uses it.
function rubricNodeLockfiles() {
  const verifierPath = path.join(repositoryRoot, "gov-infra/verifiers/gov-verify-rubric.sh");
  let source;
  try {
    source = fs.readFileSync(verifierPath, "utf8");
  } catch {
    return null;
  }
  const block = /local -a node_lockfiles=\(([\s\S]*?)\n\s*\)/.exec(source);
  if (!block) return null;
  const entries = [];
  for (const line of block[1].split("\n")) {
    const match = /^\s*"([^"]+)"\s*$/.exec(line);
    if (match) entries.push(match[1]);
  }
  return entries.length > 0 ? entries : null;
}

// Fallback for the release-build snapshot, which has no `.git`. Every npm
// lockfile lives under these three source roots; dependency trees and build
// output are pruned, so the walk matches the tracked set.
function filesystemNodeLockfiles() {
  const roots = ["cdk", "ts", "examples"];
  const skipped = new Set([
    "node_modules",
    ".git",
    "dist",
    ".cdk-asset-stage",
    "__pycache__",
    ".venv",
    ".ruff_cache",
  ]);
  const found = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skipped.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (
        entry.isFile() &&
        (entry.name === "package-lock.json" || entry.name === "npm-shrinkwrap.json")
      ) {
        found.push(path.relative(repositoryRoot, full).split(path.sep).join("/"));
      }
    }
  };
  for (const root of roots) visit(path.join(repositoryRoot, root));
  return found.length > 0 ? found.sort() : null;
}

// Enumerates every tracked npm lockfile, the authority for "no lockfile may go
// unscanned". Git is authoritative; when it is unavailable (the source snapshot
// the deterministic-build gate checks), fall back to the same bounded walk.
// Returns null when neither source produces a lockfile, which fails the
// completeness comparison rather than silently skipping it.
function trackedNodeLockfiles() {
  let output;
  try {
    output = execFileSync("git", ["ls-files", "*package-lock.json", "*npm-shrinkwrap.json"], {
      cwd: repositoryRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return filesystemNodeLockfiles();
  }
  const entries = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return entries.length > 0 ? entries : filesystemNodeLockfiles();
}

function runSelfTest() {
  const now = "2026-10-04T00:00:00Z";
  const canonical = "cdk/package-lock.json";
  const otherLockfile = "examples/cdk/multilang/package-lock.json";
  // A lockfile that is deliberately NOT in AWS_CDK_LOCKFILES. It stands in for
  // an npm lockfile that starts routing to this checker without being reviewed.
  const unroutedLockfile = "examples/cdk/not-yet-routed-site/package-lock.json";
  const cases = [];

  const osvResult = (lockfile) => ({ source: { path: lockfile } });
  const osvPkg = (name, version) => ({ package: { ecosystem: "npm", name, version } });

  // A synthetic lockfile that matches the reviewed fixed bundle exactly, used to
  // drive the graph assertions.
  const validPackages = () => ({
    "node_modules/aws-cdk-lib": { version: expectation.cdkVersion, bundleDependencies: ["minimatch"] },
    "node_modules/aws-cdk-lib/node_modules/minimatch": {
      version: expectation.minimatchVersion,
      inBundle: true,
      dependencies: { "brace-expansion": "^5.0.12", "@isaacs/nonrecursive-glob-match": "^1.1.0" },
    },
    "node_modules/aws-cdk-lib/node_modules/@isaacs/nonrecursive-glob-match": {
      version: "1.1.0",
      inBundle: true,
    },
    "node_modules/aws-cdk-lib/node_modules/brace-expansion": {
      version: "5.1.4",
      inBundle: true,
      dependencies: { "balanced-match": "^4.0.2" },
    },
    "node_modules/braces": { version: "3.0.3", dev: true, dependencies: { "fill-range": "^7.1.1" } },
    "node_modules/micromatch": { version: "4.0.8", dev: true, dependencies: { braces: "^3.0.3" } },
    "node_modules/fast-glob": { version: "3.3.3", dev: true, dependencies: { micromatch: "^4.0.8" } },
    "node_modules/jsii-rosetta": { version: "6.0.16", dev: true, dependencies: { "fast-glob": "^3.3.3" } },
    "node_modules/jsii-pacmak": {
      version: "1.140.0",
      dev: true,
      peerDependencies: { "jsii-rosetta": ">=5.9.0" },
    },
  });

  const expectNpm = (label, name, vuln, lockfile, expected) =>
    cases.push({
      label,
      actual: npmMatchingException(name, vuln, lockfile) !== null,
      expected,
    });
  const expectOsv = (label, result, pkg, vuln, lockfile, expected) =>
    cases.push({
      label,
      actual: osvMatchingException(result, pkg, vuln, lockfile) !== null,
      expected,
    });

  // Real positive shape: E2's exact braces chain, on the cdk lockfile only.
  expectNpm(
    "npm E2 root real shape matches",
    "braces",
    { name: "braces", nodes: [E2.packagePath], effects: ["micromatch"], via: [{ url: E2.advisories[0].url }] },
    canonical,
    true,
  );
  for (const link of E2.chain) {
    expectNpm(
      `npm E2 chain link ${link.name} matches`,
      link.name,
      { name: link.name, nodes: [link.path], effects: link.effects, via: [link.via] },
      canonical,
      true,
    );
  }
  expectOsv(
    "osv E2 real shape matches",
    osvResult(canonical),
    osvPkg("braces", "3.0.3"),
    { id: E2.advisories[0].id, aliases: [E2.advisories[0].alias] },
    canonical,
    true,
  );

  // E5 (picomatch dev chain): the exact root and chain shapes match on the cdk
  // lockfile, and the graph anchor fails closed on every deviation.
  const e5RootVuln = {
    name: E5.packageName,
    nodes: [E5.packagePath],
    effects: E5.effects,
    via: [{ url: E5.advisories[0].url }],
  };
  expectNpm("npm E5 root real shape matches", E5.packageName, e5RootVuln, canonical, true);
  for (const link of E5.chain) {
    expectNpm(
      `npm E5 chain link ${link.name} matches`,
      link.name,
      { name: link.name, nodes: [link.path], effects: link.effects, via: [link.via] },
      canonical,
      true,
    );
  }
  expectOsv(
    "osv E5 real shape matches",
    osvResult(canonical),
    osvPkg(E5.packageName, E5.packageVersion),
    { id: E5.advisories[0].id, aliases: [E5.advisories[0].alias] },
    canonical,
    true,
  );
  // (a) another advisory on picomatch still fails.
  expectNpm(
    "(a5) npm E5 a different advisory url fails",
    E5.packageName,
    { ...e5RootVuln, via: [{ url: "https://github.com/advisories/GHSA-0000-0000-0000" }] },
    canonical,
    false,
  );
  expectOsv(
    "(a5) osv E5 a different advisory id fails",
    osvResult(canonical),
    osvPkg(E5.packageName, E5.packageVersion),
    { id: "GHSA-0000-0000-0000", aliases: [E5.advisories[0].alias] },
    canonical,
    false,
  );
  // The same GHSA on another package still fails.
  expectOsv(
    "osv E5 the same GHSA on another package fails",
    osvResult(canonical),
    osvPkg("fast-glob", "3.3.3"),
    { id: E5.advisories[0].id, aliases: [E5.advisories[0].alias] },
    canonical,
    false,
  );
  // (b) a different version still fails.
  expectOsv(
    "(b5) osv E5 a different version fails",
    osvResult(canonical),
    osvPkg(E5.packageName, "2.3.1"),
    { id: E5.advisories[0].id, aliases: [E5.advisories[0].alias] },
    canonical,
    false,
  );
  // (d) E5 is scoped to the cdk lockfile only.
  expectNpm("(d5) npm E5 the root shape on a routed example lockfile fails", E5.packageName, e5RootVuln, otherLockfile, false);
  expectOsv(
    "(d5) osv E5 on a routed example lockfile fails",
    osvResult(otherLockfile),
    osvPkg(E5.packageName, E5.packageVersion),
    { id: E5.advisories[0].id, aliases: [E5.advisories[0].alias] },
    otherLockfile,
    false,
  );

  // (c5) the E5 graph anchor: dev-only, single path, exact version and chain.
  const validPicomatchPackages = () => {
    const packages = validPackages();
    packages[""] = { devDependencies: { "jsii-pacmak": "^1.140.0" } };
    packages["node_modules/picomatch"] = { version: E5.packageVersion, dev: true };
    packages["node_modules/micromatch"] = {
      version: "4.0.8",
      dev: true,
      dependencies: { braces: "^3.0.3", picomatch: "^2.3.1" },
    };
    return packages;
  };
  cases.push({
    label: "(c5) the reviewed E5 picomatch graph itself must be clean",
    actual: jsiiPicomatchChainProblems(validPicomatchPackages()).length,
    expected: 0,
  });
  const nonDevPicomatch = validPicomatchPackages();
  nonDevPicomatch["node_modules/picomatch"].dev = false;
  cases.push({
    label: "(c5) a non-dev picomatch fails the E5 graph",
    actual: jsiiPicomatchChainProblems(nonDevPicomatch).length > 0,
    expected: true,
  });
  const nestedPicomatch = validPicomatchPackages();
  delete nestedPicomatch["node_modules/picomatch"];
  nestedPicomatch["node_modules/fast-glob/node_modules/picomatch"] = { version: E5.packageVersion, dev: true };
  cases.push({
    label: "(c5) a picomatch at a nested path fails the E5 graph",
    actual: jsiiPicomatchChainProblems(nestedPicomatch).length > 0,
    expected: true,
  });
  const runtimePicomatch = validPicomatchPackages();
  runtimePicomatch[""].dependencies = { picomatch: "^2.3.1" };
  cases.push({
    label: "(c5) a runtime picomatch dependency fails the E5 graph",
    actual: jsiiPicomatchChainProblems(runtimePicomatch).length > 0,
    expected: true,
  });
  const driftedPicomatch = validPicomatchPackages();
  driftedPicomatch["node_modules/picomatch"].version = "2.3.1";
  cases.push({
    label: "(c5) a drifted picomatch version fails the E5 graph",
    actual: jsiiPicomatchChainProblems(driftedPicomatch).length > 0,
    expected: true,
  });
  const nonDevChainLink = validPicomatchPackages();
  nonDevChainLink["node_modules/micromatch"].dev = false;
  cases.push({
    label: "(c5) a non-dev E5 chain link fails the graph",
    actual: jsiiPicomatchChainProblems(nonDevChainLink).length > 0,
    expected: true,
  });
  const severedChain = validPicomatchPackages();
  delete severedChain["node_modules/fast-glob"].dependencies.micromatch;
  cases.push({
    label: "(c5) a severed E5 chain edge fails the graph",
    actual: jsiiPicomatchChainProblems(severedChain).length > 0,
    expected: true,
  });

  // (e) after recheck_by E5 stops applying. E5's deadline was renewed from
  // 2026-12-01 to 2026-12-14 on 2026-12-07, so the cases below pin the renewed
  // boundary AND prove the superseded deadline no longer expires.
  cases.push({
    label: "(e) E5 recheck_by boundary: the day before is live",
    actual: recheckExpired("2027-01-11T23:59:59Z", E5.recheckBy),
    expected: false,
  });
  cases.push({
    label: "(e) E5 recheck_by boundary: the deadline itself expires",
    actual: recheckExpired("2027-01-12T00:00:00Z", E5.recheckBy),
    expected: true,
  });
  cases.push({
    label: "(e) E5 recheck_by boundary: a past deadline is expired",
    actual: recheckExpired("2027-01-13T00:00:00Z", E5.recheckBy),
    expected: true,
  });
  cases.push({
    label: "(e) E5 recheck_by boundary: the superseded 2026-12-01 deadline no longer expires",
    actual: recheckExpired("2026-12-01T00:00:00Z", E5.recheckBy),
    expected: false,
  });
  cases.push({
    label: "(e) E5 recheck_by boundary: the superseded 2026-12-14 deadline no longer expires",
    actual: recheckExpired("2026-12-14T00:00:00Z", E5.recheckBy),
    expected: false,
  });

  // (f) the E5 removal condition is detected.
  const patchedPicomatch = validPicomatchPackages();
  patchedPicomatch[E5.packagePath].version = "4.0.8";
  cases.push({
    label: "(f) E5 removal: the jsii toolchain resolves picomatch 4.0.8",
    actual: e5RemovalReasons(patchedPicomatch).length > 0,
    expected: true,
  });
  cases.push({
    label: "(f) E5 stays live: the jsii toolchain resolves picomatch 2.3.2",
    actual: e5RemovalReasons(validPicomatchPackages()).length === 0,
    expected: true,
  });

  // The retired E6 exception must excuse nothing: the exact bundled minimatch
  // shapes it used to cover now fail on every routed lockfile, so a regression
  // to an affected 11.0.6 - 11.0.9 bundled copy cannot hide behind it.
  const retiredE6RootVuln = {
    name: "minimatch",
    nodes: [AWS_CDK_BUNDLE.minimatchPath],
    effects: ["aws-cdk-lib"],
    via: [{ url: "https://github.com/advisories/GHSA-3924-r96c-gp9w" }],
  };
  expectNpm(
    "retired E6: the former bundled minimatch npm shape is no longer excepted",
    "minimatch",
    retiredE6RootVuln,
    canonical,
    false,
  );
  expectNpm(
    "retired E6: the former bundled npm shape is not excepted for a routed example lockfile",
    "minimatch",
    retiredE6RootVuln,
    otherLockfile,
    false,
  );
  expectOsv(
    "retired E6: an osv minimatch 11.0.9 finding is no longer excepted",
    osvResult(canonical),
    osvPkg("minimatch", "11.0.9"),
    { id: "GHSA-3924-r96c-gp9w", aliases: ["CVE-2026-141514"] },
    canonical,
    false,
  );

  // The retired E1 exception must excuse nothing: the exact bundled
  // brace-expansion shapes it used to cover now fail on every routed lockfile.
  const retiredE1Vuln = {
    name: "brace-expansion",
    nodes: [expectation.packagePath],
    effects: [],
    via: [
      { url: "https://github.com/advisories/GHSA-6j4f-fj2g-mc7p" },
      { url: "https://github.com/advisories/GHSA-q2hr-2g5m-vwhr" },
      { url: "https://github.com/advisories/GHSA-qhr7-859c-m2p7" },
    ],
  };
  expectNpm(
    "retired E1: the former bundled brace-expansion npm shape is no longer excepted",
    "brace-expansion",
    retiredE1Vuln,
    canonical,
    false,
  );
  expectNpm(
    "retired E1: the former bundled npm shape is not excepted for a routed example lockfile",
    "brace-expansion",
    retiredE1Vuln,
    otherLockfile,
    false,
  );
  expectOsv(
    "retired E1: an osv brace-expansion 5.0.9 finding is no longer excepted",
    osvResult(canonical),
    osvPkg("brace-expansion", "5.0.9"),
    { id: "GHSA-6j4f-fj2g-mc7p", aliases: ["CVE-2026-102276"] },
    canonical,
    false,
  );

  // The retired E3 exception must excuse nothing: the exact bundled minimatch
  // shapes it used to cover now fail on every routed lockfile, so a regression
  // to an affected 10.x bundled copy cannot hide behind it.
  const retiredE3RootVuln = {
    name: "minimatch",
    nodes: ["node_modules/aws-cdk-lib/node_modules/minimatch"],
    effects: ["aws-cdk-lib"],
    via: [{ url: "https://github.com/advisories/GHSA-g3hv-75wg-m249" }],
  };
  // npm's pure propagation entry for a bundled minimatch finding. It carries no
  // advisory identity at all, so it cannot on its own say WHICH advisory is
  // being propagated.
  const e7PropagationVuln = {
    name: "aws-cdk-lib",
    nodes: ["node_modules/aws-cdk-lib"],
    effects: [],
    via: ["minimatch"],
  };
  expectNpm(
    "retired E3: the former bundled minimatch npm shape is no longer excepted",
    "minimatch",
    retiredE3RootVuln,
    canonical,
    false,
  );
  expectNpm(
    "retired E3: the former bundled npm shape is not excepted for a routed example lockfile",
    "minimatch",
    retiredE3RootVuln,
    otherLockfile,
    false,
  );
  // This case used to pin the opposite. Until 2026-12-30 no record excused the
  // aws-cdk-lib propagation entry, so it was asserted unmatched. The 2026-12-30
  // SEC-2 bundled minimatch Option A ruling (E7) brings exactly this shape into
  // scope for exactly one advisory, so it is now the positive control for that
  // shape. The fail-closed guarantee moved, it did not disappear: the ROOT
  // entry must still match E7's exact advisory, so the retired E6 and E3 shapes
  // pinned directly above - and a bundled 11.0.9, pinned below - still refuse,
  // and anything outside E7's exact shape refuses too.
  expectNpm(
    "(p7) npm E7 the aws-cdk-lib propagation entry is excused in its exact shape",
    "aws-cdk-lib",
    e7PropagationVuln,
    canonical,
    true,
  );
  expectOsv(
    "retired E3: an osv minimatch 10.2.6 finding is no longer excepted",
    osvResult(canonical),
    osvPkg("minimatch", "10.2.6"),
    { id: "GHSA-g3hv-75wg-m249", aliases: ["CVE-2026-118764"] },
    canonical,
    false,
  );
  expectOsv(
    "retired E3: an osv minimatch 10.2.6 finding on a routed example lockfile is no longer excepted",
    osvResult(otherLockfile),
    osvPkg("minimatch", "10.2.6"),
    { id: "GHSA-g3hv-75wg-m249", aliases: ["CVE-2026-118764"] },
    otherLockfile,
    false,
  );

  // -------------------------------------------------------------------------
  // E7 (added 2026-12-30 under the SEC-2 bundled minimatch Option A ruling):
  // exactly GHSA-p9q2-3w37-w9wr on the minimatch 11.0.12 the pinned
  // aws-cdk-lib bundles, on the AWS_CDK_LOCKFILES lockfiles only. Positive
  // controls first, then the negative controls (a7)-(h7).
  // -------------------------------------------------------------------------
  const e7RootVuln = {
    name: E7.packageName,
    nodes: [E7.packagePath],
    effects: E7.effects,
    via: [{ url: E7.advisories[0].url }],
  };
  const e7OsvVuln = { id: E7.advisories[0].id, aliases: [E7.advisories[0].alias] };

  // The exception's own scope is pinned, so a widening cannot ship silently.
  cases.push({
    label: "(p7) E7 scope: the exception names exactly the reviewed lockfile set",
    actual: sameStringSet(E7.lockfiles, AWS_CDK_LOCKFILES),
    expected: true,
  });
  cases.push({
    label: "(p7) E7 scope: exactly one advisory, GHSA-p9q2-3w37-w9wr",
    actual: E7.advisories.map((advisory) => advisory.id).join(","),
    expected: "GHSA-p9q2-3w37-w9wr",
  });
  cases.push({
    label: "(p7) E7 scope: the exception is pinned to the bundled node path and version",
    actual: `${E7.packagePath}@${E7.packageVersion}`,
    expected: "node_modules/aws-cdk-lib/node_modules/minimatch@11.0.12",
  });
  cases.push({
    label: "(p7) E7 scope: the hard recheck_by deadline is 2027-01-06",
    actual: E7.recheckBy,
    expected: "2027-01-06",
  });

  // Positive controls: the exact reviewed finding shape is accepted, in both
  // scanner modes, on the cdk lockfile and on a routed example lockfile.
  expectNpm(
    "(p7) npm E7 root real shape matches on the cdk lockfile",
    E7.packageName,
    e7RootVuln,
    canonical,
    true,
  );
  expectNpm(
    "(p7) npm E7 root real shape matches on a routed example lockfile",
    E7.packageName,
    e7RootVuln,
    otherLockfile,
    true,
  );
  expectOsv(
    "(p7) osv E7 real shape matches on the cdk lockfile",
    osvResult(canonical),
    osvPkg(E7.packageName, E7.packageVersion),
    e7OsvVuln,
    canonical,
    true,
  );
  expectOsv(
    "(p7) osv E7 real shape matches on a routed example lockfile",
    osvResult(otherLockfile),
    osvPkg(E7.packageName, E7.packageVersion),
    e7OsvVuln,
    otherLockfile,
    true,
  );

  // (a7) a non-bundled minimatch copy still fails, even at the reviewed
  // version, because the bundled-graph anchor pins the whole minimatch node set.
  const nonBundledMinimatch = validPackages();
  nonBundledMinimatch["node_modules/minimatch"] = { version: "11.0.12", dev: true };
  cases.push({
    label: "(a7) a non-bundled node_modules/minimatch 11.0.12 fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(nonBundledMinimatch).length > 0,
    expected: true,
  });
  const secondBundledMinimatch = validPackages();
  secondBundledMinimatch["node_modules/aws-cdk-lib/node_modules/jsii/node_modules/minimatch"] = {
    version: "11.0.12",
    inBundle: true,
  };
  cases.push({
    label: "(a7) a second nested minimatch instance under aws-cdk-lib fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(secondBundledMinimatch).length > 0,
    expected: true,
  });

  // (b7) a bundled 11.0.24 still fails: the anchor pins 11.0.12 exactly, and the
  // OSV matcher pins the version too. The Option A exception covers 11.0.12
  // only, never "any affected version".
  const bumpedBundledMinimatch = validPackages();
  bumpedBundledMinimatch[E7.packagePath].version = "11.0.24";
  cases.push({
    label: "(b7) a bundled minimatch 11.0.24 fails the fixed-graph anchor with E7 live",
    actual: awsCdkBundleGraphProblems(bumpedBundledMinimatch).length > 0,
    expected: true,
  });
  expectOsv(
    "(b7) osv E7 a bundled minimatch 11.0.24 finding is not excepted",
    osvResult(canonical),
    osvPkg(E7.packageName, "11.0.24"),
    e7OsvVuln,
    canonical,
    false,
  );

  // (c7) the retired E6 version still fails on both halves: the anchor refuses a
  // bundle below the 11.0.10 floor, and the OSV matcher refuses the version.
  const retiredE6BundledMinimatch = validPackages();
  retiredE6BundledMinimatch[E7.packagePath].version = "11.0.9";
  cases.push({
    label: "(c7) a bundled minimatch 11.0.9 still fails the fixed-graph anchor with E7 live",
    actual: awsCdkBundleGraphProblems(retiredE6BundledMinimatch).length > 0,
    expected: true,
  });
  expectOsv(
    "(c7) osv E7 a bundled minimatch 11.0.9 finding is still not excepted",
    osvResult(canonical),
    osvPkg(E7.packageName, "11.0.9"),
    e7OsvVuln,
    canonical,
    false,
  );

  // (d7) a different advisory, a mixed via list, and a different CVE alias all
  // still fail: E7 names exactly one advisory and exactly its alias.
  expectNpm(
    "(d7) npm E7 a different advisory url fails",
    E7.packageName,
    { ...e7RootVuln, via: [{ url: "https://github.com/advisories/GHSA-3924-r96c-gp9w" }] },
    canonical,
    false,
  );
  expectNpm(
    "(d7) npm E7 the reviewed advisory plus a second one in via fails",
    E7.packageName,
    {
      ...e7RootVuln,
      via: [
        { url: E7.advisories[0].url },
        { url: "https://github.com/advisories/GHSA-3924-r96c-gp9w" },
      ],
    },
    canonical,
    false,
  );
  expectOsv(
    "(d7) osv E7 a different advisory id fails",
    osvResult(canonical),
    osvPkg(E7.packageName, E7.packageVersion),
    { id: "GHSA-3924-r96c-gp9w", aliases: [E7.advisories[0].alias] },
    canonical,
    false,
  );
  expectOsv(
    "(d7) osv E7 a different CVE alias fails",
    osvResult(canonical),
    osvPkg(E7.packageName, E7.packageVersion),
    { id: E7.advisories[0].id, aliases: ["CVE-2026-141514"] },
    canonical,
    false,
  );
  expectOsv(
    "(d7) osv E7 the reviewed advisory on another package fails",
    osvResult(canonical),
    osvPkg("aws-cdk-lib", "2.279.0"),
    e7OsvVuln,
    canonical,
    false,
  );

  // (e7) the hard deadline: live the instant before 2027-01-06T00:00:00Z (with
  // the exact finding still accepted), expired at that instant and after.
  cases.push({
    label: "(e7) E7 recheck_by boundary: the instant before the deadline is live",
    actual: recheckExpired("2027-01-05T23:59:59Z", E7.recheckBy),
    expected: false,
  });
  cases.push({
    label: "(e7) E7 recheck_by boundary: the deadline instant itself expires",
    actual: recheckExpired("2027-01-06T00:00:00Z", E7.recheckBy),
    expected: true,
  });
  cases.push({
    label: "(e7) E7 recheck_by boundary: after the deadline is expired",
    actual: recheckExpired("2027-01-07T00:00:00Z", E7.recheckBy),
    expected: true,
  });
  cases.push({
    label: "(e7) the day before the deadline the exact finding is still accepted",
    actual:
      !recheckExpired("2027-01-05T23:59:59Z", E7.recheckBy) &&
      npmMatchingException(E7.packageName, e7RootVuln, canonical) !== null,
    expected: true,
  });

  // (f7) the removal probe fires on both halves of the removal condition, and a
  // bundled 11.0.24 (below the 11.0.25 floor) does NOT fire it.
  const patchedBundledMinimatch = validPackages();
  patchedBundledMinimatch[E7.packagePath].version = "11.0.25";
  cases.push({
    label: "(f7) E7 removal: aws-cdk-lib now bundles minimatch 11.0.25",
    actual: e7RemovalReasons(patchedBundledMinimatch).length > 0,
    expected: true,
  });
  const removedBundledMinimatch = validPackages();
  delete removedBundledMinimatch[E7.packagePath];
  cases.push({
    label: "(f7) E7 removal: the bundled minimatch node path is gone",
    actual: e7RemovalReasons(removedBundledMinimatch).length > 0,
    expected: true,
  });
  cases.push({
    label: "(f7) E7 stays live: aws-cdk-lib bundles minimatch 11.0.12",
    actual: e7RemovalReasons(validPackages()).length === 0,
    expected: true,
  });
  cases.push({
    label: "(f7) E7 stays live: a bundled minimatch 11.0.24 is below the 11.0.25 removal floor",
    actual: e7RemovalReasons(bumpedBundledMinimatch).length === 0,
    expected: true,
  });

  // (g7) missing or unexpected effects, or an extra / moved node path, fails.
  expectNpm(
    "(g7) npm E7 root with no effects fails",
    E7.packageName,
    { ...e7RootVuln, effects: [] },
    canonical,
    false,
  );
  expectNpm(
    "(g7) npm E7 root with an extra effect fails",
    E7.packageName,
    { ...e7RootVuln, effects: ["aws-cdk-lib", "micromatch"] },
    canonical,
    false,
  );
  expectNpm(
    "(g7) npm E7 root with an extra node path fails",
    E7.packageName,
    { ...e7RootVuln, nodes: [E7.packagePath, "node_modules/minimatch"] },
    canonical,
    false,
  );
  expectNpm(
    "(g7) npm E7 root at a non-bundled node path fails",
    E7.packageName,
    { ...e7RootVuln, nodes: ["node_modules/minimatch"] },
    canonical,
    false,
  );
  expectNpm(
    "(g7) npm E7 the propagation entry with an unexpected effect fails",
    "aws-cdk-lib",
    { ...e7PropagationVuln, effects: ["minimatch"] },
    canonical,
    false,
  );
  expectNpm(
    "(g7) npm E7 the propagation entry from a different via fails",
    "aws-cdk-lib",
    { ...e7PropagationVuln, via: ["brace-expansion"] },
    canonical,
    false,
  );
  expectNpm(
    "(g7) npm E7 the propagation entry at another node path fails",
    "aws-cdk-lib",
    { ...e7PropagationVuln, nodes: ["node_modules/aws-cdk-lib/node_modules/minimatch"] },
    canonical,
    false,
  );

  // (h7) E7 is scoped to the 27 AWS_CDK_LOCKFILES lockfiles: an unrouted npm
  // lockfile and the TypeScript lockfile (which has its own checker) both fail.
  expectNpm(
    "(h7) npm E7 root on an unrouted lockfile fails",
    E7.packageName,
    e7RootVuln,
    unroutedLockfile,
    false,
  );
  expectNpm(
    "(h7) npm E7 root on the TypeScript lockfile fails",
    E7.packageName,
    e7RootVuln,
    "ts/package-lock.json",
    false,
  );
  expectOsv(
    "(h7) osv E7 on an unrouted lockfile fails",
    osvResult(unroutedLockfile),
    osvPkg(E7.packageName, E7.packageVersion),
    e7OsvVuln,
    unroutedLockfile,
    false,
  );

  // -------------------------------------------------------------------------
  // E8 and E9 (added 2026-12-31 under the operator's AWS-bundling ruling, "if we
  // cannot resolve a vulnerability because of AWS bundling we make an
  // exception"): GHSA-69rp-mmxg-f33g and GHSA-x3pc-7mcg-p4r2 on the minimatch
  // 11.0.12 the pinned aws-cdk-lib bundles (E8), and GHSA-69rp-mmxg-f33g on the
  // bundled @isaacs/nonrecursive-glob-match 1.1.0 (E9). Positive controls first,
  // then the scope pins and the negative controls (a8)-(h9).
  // -------------------------------------------------------------------------
  // The exact npm shape observed on 2026-12-31: ONE entry per installed node,
  // so npm reports all three advisories on the bundled minimatch at once
  // (GHSA-p9q2-3w37-w9wr is E7's, the other two are E8's).
  const e8RootVuln = {
    name: E8.packageName,
    nodes: [E8.packagePath],
    effects: E8.effects,
    via: E8.advisories.map((advisory) => ({ url: advisory.url })),
  };
  const e9RootVuln = {
    name: E9.packageName,
    nodes: [E9.packagePath],
    effects: E9.effects,
    via: [{ url: E9.advisories[0].url }],
  };
  const e8Osv69rp = { id: E8.advisories[0].id, aliases: [E8.advisories[0].alias] };
  const e8OsvX3pc = { id: E8.advisories[1].id, aliases: [E8.advisories[1].alias] };
  const e8OsvP9q2 = { id: E8.advisories[2].id, aliases: [E8.advisories[2].alias] };

  // The records' own scope is pinned, so a widening cannot ship silently.
  cases.push({
    label: "(p8) E8 scope: the exception names exactly the reviewed lockfile set",
    actual: sameStringSet(E8.lockfiles, AWS_CDK_LOCKFILES),
    expected: true,
  });
  cases.push({
    label: "(p8) E8 scope: the exact npm aggregate advisory set observed on 2026-12-31",
    actual: E8.advisories.map((advisory) => advisory.id).join(","),
    expected: "GHSA-69rp-mmxg-f33g,GHSA-x3pc-7mcg-p4r2,GHSA-p9q2-3w37-w9wr",
  });
  cases.push({
    label: "(p8) E8 scope: the exception is pinned to the bundled node path and version",
    actual: `${E8.packagePath}@${E8.packageVersion}`,
    expected: "node_modules/aws-cdk-lib/node_modules/minimatch@11.0.12",
  });
  cases.push({
    label: "(p8) E8 scope: the hard recheck_by deadline is 2027-01-06",
    actual: E8.recheckBy,
    expected: "2027-01-06",
  });
  cases.push({
    label: "(p8) E8 scope: the removal floor is the highest fixed version, 11.0.25",
    actual: E8.patchedFloor,
    expected: "11.0.25",
  });
  cases.push({
    label: "(p9) E9 scope: the exception names exactly the reviewed lockfile set",
    actual: sameStringSet(E9.lockfiles, AWS_CDK_LOCKFILES),
    expected: true,
  });
  cases.push({
    label: "(p9) E9 scope: exactly one advisory, GHSA-69rp-mmxg-f33g",
    actual: E9.advisories.map((advisory) => advisory.id).join(","),
    expected: "GHSA-69rp-mmxg-f33g",
  });
  cases.push({
    label: "(p9) E9 scope: the exception is pinned to the bundled node path and version",
    actual: `${E9.packagePath}@${E9.packageVersion}`,
    expected: "node_modules/aws-cdk-lib/node_modules/@isaacs/nonrecursive-glob-match@1.1.0",
  });
  cases.push({
    label: "(p9) E9 scope: the hard recheck_by deadline is 2027-01-06",
    actual: E9.recheckBy,
    expected: "2027-01-06",
  });
  cases.push({
    label: "(p9) E9 scope: the removal floor is 1.1.11",
    actual: E9.patchedFloor,
    expected: "1.1.11",
  });

  // Positive controls: the exact observed npm shapes match, on the cdk lockfile
  // and on a routed example lockfile, and the observed OSV entries match.
  expectNpm(
    "(p8) npm E8 aggregate root shape matches on the cdk lockfile",
    E8.packageName,
    e8RootVuln,
    canonical,
    true,
  );
  expectNpm(
    "(p8) npm E8 aggregate root shape matches on a routed example lockfile",
    E8.packageName,
    e8RootVuln,
    otherLockfile,
    true,
  );
  expectNpm(
    "(p9) npm E9 root shape matches on the cdk lockfile",
    E9.packageName,
    e9RootVuln,
    canonical,
    true,
  );
  expectNpm(
    "(p9) npm E9 root shape matches on a routed example lockfile",
    E9.packageName,
    e9RootVuln,
    otherLockfile,
    true,
  );
  expectOsv(
    "(p8) osv E8 GHSA-69rp-mmxg-f33g on the bundled minimatch matches",
    osvResult(canonical),
    osvPkg(E8.packageName, E8.packageVersion),
    e8Osv69rp,
    canonical,
    true,
  );
  expectOsv(
    "(p8) osv E8 GHSA-x3pc-7mcg-p4r2 on the bundled minimatch matches",
    osvResult(otherLockfile),
    osvPkg(E8.packageName, E8.packageVersion),
    e8OsvX3pc,
    otherLockfile,
    true,
  );
  expectOsv(
    "(p9) osv E9 GHSA-69rp-mmxg-f33g on the bundled @isaacs copy matches",
    osvResult(canonical),
    osvPkg(E9.packageName, E9.packageVersion),
    { id: E9.advisories[0].id, aliases: [E9.advisories[0].alias] },
    canonical,
    true,
  );
  // Attribution stays exact: in OSV mode E7 is matched first, so the
  // pre-existing GHSA-p9q2-3w37-w9wr entry is still E7's, never E8's.
  cases.push({
    label: "(p8) osv GHSA-p9q2-3w37-w9wr on the bundled minimatch stays E7's",
    actual:
      osvMatchingException(
        osvResult(canonical),
        osvPkg("minimatch", "11.0.12"),
        e8OsvP9q2,
        canonical,
      )?.exceptionId,
    expected: E7.exceptionId,
  });
  cases.push({
    label: "(p8) osv the 2026-12-31 advisories are attributed to E8, not E7",
    actual: [
      osvMatchingException(
        osvResult(canonical),
        osvPkg("minimatch", "11.0.12"),
        e8Osv69rp,
        canonical,
      )?.exceptionId,
      osvMatchingException(
        osvResult(canonical),
        osvPkg("minimatch", "11.0.12"),
        e8OsvX3pc,
        canonical,
      )?.exceptionId,
    ].join(","),
    expected: `${E8.exceptionId},${E8.exceptionId}`,
  });

  // (a8) a narrowed or widened npm advisory set fails: the aggregate is exact.
  expectNpm(
    "(a8) npm E8 a narrowed single-advisory via set fails",
    E8.packageName,
    { ...e8RootVuln, via: [{ url: E8.advisories[0].url }] },
    canonical,
    false,
  );
  expectNpm(
    "(a8) npm E8 a two-advisory via set fails",
    E8.packageName,
    { ...e8RootVuln, via: [{ url: E8.advisories[0].url }, { url: E8.advisories[1].url }] },
    canonical,
    false,
  );
  expectNpm(
    "(a8) npm E8 an extra advisory in the via set fails",
    E8.packageName,
    {
      ...e8RootVuln,
      via: [...e8RootVuln.via, { url: "https://github.com/advisories/GHSA-0000-0000-0000" }],
    },
    canonical,
    false,
  );
  expectNpm(
    "(a9) npm E9 a second advisory in the via set fails",
    E9.packageName,
    {
      ...e9RootVuln,
      via: [{ url: E9.advisories[0].url }, { url: "https://github.com/advisories/GHSA-0000-0000-0000" }],
    },
    canonical,
    false,
  );

  // (b8) a different version or CVE alias still fails.
  expectOsv(
    "(b8) osv E8 GHSA-69rp-mmxg-f33g on a bundled minimatch 11.0.24 fails",
    osvResult(canonical),
    osvPkg(E8.packageName, "11.0.24"),
    e8Osv69rp,
    canonical,
    false,
  );
  expectOsv(
    "(b8) osv E8 GHSA-x3pc-7mcg-p4r2 on a bundled minimatch 11.0.13 fails",
    osvResult(canonical),
    osvPkg(E8.packageName, "11.0.13"),
    e8OsvX3pc,
    canonical,
    false,
  );
  expectOsv(
    "(b8) osv E8 a different CVE alias fails",
    osvResult(canonical),
    osvPkg(E8.packageName, E8.packageVersion),
    { id: E8.advisories[0].id, aliases: ["CVE-2026-162207"] },
    canonical,
    false,
  );
  expectOsv(
    "(b9) osv E9 the reviewed advisory on @isaacs/nonrecursive-glob-match 1.1.10 fails",
    osvResult(canonical),
    osvPkg(E9.packageName, "1.1.10"),
    { id: E9.advisories[0].id, aliases: [E9.advisories[0].alias] },
    canonical,
    false,
  );
  expectOsv(
    "(b9) osv E9 a different CVE alias fails",
    osvResult(canonical),
    osvPkg(E9.packageName, E9.packageVersion),
    { id: E9.advisories[0].id, aliases: ["CVE-2026-162209"] },
    canonical,
    false,
  );

  // (c8) the retired E6 version still excuses nothing under E8 or E9.
  expectOsv(
    "(c8) osv E8 a bundled minimatch 11.0.9 carrying GHSA-69rp-mmxg-f33g fails",
    osvResult(canonical),
    osvPkg(E8.packageName, "11.0.9"),
    e8Osv69rp,
    canonical,
    false,
  );

  // (d8) node paths, effects and propagation shapes are pinned: a NON-bundled
  // minimatch node is never excepted, by either scanner path.
  expectNpm(
    "(d8) npm E8 the aggregate shape at a non-bundled minimatch node fails",
    E8.packageName,
    { ...e8RootVuln, nodes: ["node_modules/minimatch"] },
    canonical,
    false,
  );
  expectNpm(
    "(d8) npm E8 the aggregate shape with a second node path fails",
    E8.packageName,
    { ...e8RootVuln, nodes: [E8.packagePath, "node_modules/minimatch"] },
    canonical,
    false,
  );
  expectNpm(
    "(d8) npm E8 the aggregate shape with no effects fails",
    E8.packageName,
    { ...e8RootVuln, effects: [] },
    canonical,
    false,
  );
  expectNpm(
    "(d9) npm E9 the shape at a non-bundled @isaacs node fails",
    E9.packageName,
    { ...e9RootVuln, nodes: ["node_modules/@isaacs/nonrecursive-glob-match"] },
    canonical,
    false,
  );
  expectNpm(
    "(d9) npm E9 the shape with an effect fails",
    E9.packageName,
    { ...e9RootVuln, effects: ["aws-cdk-lib"] },
    canonical,
    false,
  );
  // The bundled-graph anchor pins the whole bundled node set positively, so a
  // non-bundled or second @isaacs copy fails closed even though OSV reports
  // carry no node paths at all.
  const nonBundledIsaacs = validPackages();
  nonBundledIsaacs["node_modules/@isaacs/nonrecursive-glob-match"] = {
    version: AWS_CDK_BUNDLE.isaacsVersion,
  };
  cases.push({
    label: "(d9) a non-bundled @isaacs/nonrecursive-glob-match fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(nonBundledIsaacs).length > 0,
    expected: true,
  });
  const secondBundledIsaacs = validPackages();
  secondBundledIsaacs["node_modules/aws-cdk-lib/node_modules/minimatch/node_modules/@isaacs/nonrecursive-glob-match"] =
    { version: AWS_CDK_BUNDLE.isaacsVersion, inBundle: true };
  cases.push({
    label: "(d9) a second nested @isaacs/nonrecursive-glob-match fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(secondBundledIsaacs).length > 0,
    expected: true,
  });
  const driftedIsaacs = validPackages();
  driftedIsaacs[AWS_CDK_BUNDLE.isaacsPath].version = "1.0.9";
  cases.push({
    label: "(d9) a drifted bundled @isaacs/nonrecursive-glob-match version fails the anchor",
    actual: awsCdkBundleGraphProblems(driftedIsaacs).length > 0,
    expected: true,
  });
  const severedIsaacsEdge = validPackages();
  delete severedIsaacsEdge[AWS_CDK_BUNDLE.minimatchPath].dependencies[
    "@isaacs/nonrecursive-glob-match"
  ];
  cases.push({
    label: "(d9) a bundled minimatch without its @isaacs edge fails the anchor",
    actual: awsCdkBundleGraphProblems(severedIsaacsEdge).length > 0,
    expected: true,
  });
  cases.push({
    label: "(d9) the reviewed bundled @isaacs graph itself must be clean",
    actual: awsCdkBundleGraphProblems(validPackages()).length,
    expected: 0,
  });

  // (e8) the hard deadline: live the instant before 2027-01-06T00:00:00Z,
  // expired at that instant and after - for both 2026-12-31 records.
  for (const [label, exception] of [
    ["E8", E8],
    ["E9", E9],
  ]) {
    cases.push({
      label: `(e8) ${label} recheck_by boundary: the instant before the deadline is live`,
      actual: recheckExpired("2027-01-05T23:59:59Z", exception.recheckBy),
      expected: false,
    });
    cases.push({
      label: `(e8) ${label} recheck_by boundary: the deadline instant itself expires`,
      actual: recheckExpired("2027-01-06T00:00:00Z", exception.recheckBy),
      expected: true,
    });
    cases.push({
      label: `(e8) ${label} recheck_by boundary: after the deadline is expired`,
      actual: recheckExpired("2027-01-07T00:00:00Z", exception.recheckBy),
      expected: true,
    });
  }
  cases.push({
    label: "(e8) the day before the deadline the exact E8 finding is still accepted",
    actual:
      !recheckExpired("2027-01-05T23:59:59Z", E8.recheckBy) &&
      npmMatchingException(E8.packageName, e8RootVuln, canonical) !== null,
    expected: true,
  });

  // (f8) the removal probes fire on both halves for both records, and a copy
  // just below each floor does NOT fire them.
  const patchedBundledMinimatchE8 = validPackages();
  patchedBundledMinimatchE8[E8.packagePath].version = "11.0.25";
  cases.push({
    label: "(f8) E8 removal: aws-cdk-lib now bundles minimatch 11.0.25",
    actual: e8RemovalReasons(patchedBundledMinimatchE8).length > 0,
    expected: true,
  });
  const removedBundledMinimatchE8 = validPackages();
  delete removedBundledMinimatchE8[E8.packagePath];
  cases.push({
    label: "(f8) E8 removal: the bundled minimatch node path is gone",
    actual: e8RemovalReasons(removedBundledMinimatchE8).length > 0,
    expected: true,
  });
  cases.push({
    label: "(f8) E8 stays live: aws-cdk-lib bundles minimatch 11.0.12",
    actual: e8RemovalReasons(validPackages()).length === 0,
    expected: true,
  });
  const belowFloorBundledMinimatchE8 = validPackages();
  belowFloorBundledMinimatchE8[E8.packagePath].version = "11.0.24";
  cases.push({
    label: "(f8) E8 stays live: a bundled minimatch 11.0.24 is below the 11.0.25 removal floor",
    actual: e8RemovalReasons(belowFloorBundledMinimatchE8).length === 0,
    expected: true,
  });
  const patchedIsaacs = validPackages();
  patchedIsaacs[E9.packagePath].version = "1.1.11";
  cases.push({
    label: "(f9) E9 removal: aws-cdk-lib now bundles @isaacs/nonrecursive-glob-match 1.1.11",
    actual: e9RemovalReasons(patchedIsaacs).length > 0,
    expected: true,
  });
  const removedIsaacs = validPackages();
  delete removedIsaacs[E9.packagePath];
  cases.push({
    label: "(f9) E9 removal: the bundled @isaacs node path is gone",
    actual: e9RemovalReasons(removedIsaacs).length > 0,
    expected: true,
  });
  cases.push({
    label: "(f9) E9 stays live: aws-cdk-lib bundles @isaacs/nonrecursive-glob-match 1.1.0",
    actual: e9RemovalReasons(validPackages()).length === 0,
    expected: true,
  });
  const belowFloorIsaacs = validPackages();
  belowFloorIsaacs[E9.packagePath].version = "1.1.10";
  cases.push({
    label: "(f9) E9 stays live: a bundled 1.1.10 is below the 1.1.11 removal floor",
    actual: e9RemovalReasons(belowFloorIsaacs).length === 0,
    expected: true,
  });

  // (h8) both 2026-12-31 records are scoped to the 27 AWS_CDK_LOCKFILES
  // lockfiles: an unrouted npm lockfile, the TypeScript lockfile, and a
  // non-bundled node path all still fail.
  expectNpm(
    "(h8) npm E8 aggregate root on an unrouted lockfile fails",
    E8.packageName,
    e8RootVuln,
    unroutedLockfile,
    false,
  );
  expectNpm(
    "(h8) npm E8 aggregate root on the TypeScript lockfile fails",
    E8.packageName,
    e8RootVuln,
    "ts/package-lock.json",
    false,
  );
  expectNpm(
    "(h9) npm E9 root on an unrouted lockfile fails",
    E9.packageName,
    e9RootVuln,
    unroutedLockfile,
    false,
  );
  expectOsv(
    "(h9) osv E9 on an unrouted lockfile fails",
    osvResult(unroutedLockfile),
    osvPkg(E9.packageName, E9.packageVersion),
    { id: E9.advisories[0].id, aliases: [E9.advisories[0].alias] },
    unroutedLockfile,
    false,
  );

  // Every lockfile in AWS_CDK_LOCKFILES is a real, reviewed file: a named
  // lockfile that does not exist in the worktree would be a silent hole in the
  // scanned set, so every entry must resolve to a real file.
  for (const routedLockfile of AWS_CDK_LOCKFILES) {
    cases.push({
      label: `AWS_CDK_LOCKFILES named lockfile exists: ${routedLockfile}`,
      actual: fs.existsSync(path.join(repositoryRoot, routedLockfile)),
      expected: true,
    });
  }
  // The reviewed bundled lockfile set and the SEC-2 gate's Node scan set must
  // not drift apart: a lockfile the gate scans but this checker omits fails the
  // gate, and one this checker names but the gate never scans is unexamined.
  cases.push({
    label: "AWS_CDK_LOCKFILES and gov-verify-rubric.sh node_lockfiles agree",
    actual: sameStringSet(rubricNodeLockfiles(), [...AWS_CDK_LOCKFILES, "ts/package-lock.json"]),
    expected: true,
  });
  // Completeness is judged against the repository tree, not just against the
  // other list: a newly tracked example lockfile that neither set names must
  // fail the self-test instead of being silently unscanned.
  cases.push({
    label: "AWS_CDK_LOCKFILES covers every tracked npm lockfile except ts/package-lock.json",
    actual: sameStringSet(trackedNodeLockfiles(), [...AWS_CDK_LOCKFILES, "ts/package-lock.json"]),
    expected: true,
  });

  // (a) a different advisory id on the same package still fails.
  expectNpm(
    "(a) npm E2 a different advisory url fails",
    "braces",
    { name: "braces", nodes: [E2.packagePath], effects: ["micromatch"], via: [{ url: "https://github.com/advisories/GHSA-0000-0000-0000" }] },
    canonical,
    false,
  );
  expectOsv(
    "(a) osv E2 a different advisory id fails",
    osvResult(canonical),
    osvPkg("braces", "3.0.3"),
    { id: "GHSA-0000-0000-0000", aliases: [E2.advisories[0].alias] },
    canonical,
    false,
  );

  // (b) a different version still fails.
  expectOsv(
    "(b) osv E2 a different version fails",
    osvResult(canonical),
    osvPkg("braces", "3.0.2"),
    { id: E2.advisories[0].id, aliases: [E2.advisories[0].alias] },
    canonical,
    false,
  );

  // (c) a different-path copy still fails. OSV reports carry no node paths, so
  // the bundled-vs-elsewhere distinction is enforced by the lockfile graph
  // assertions, which the cases below drive directly.
  const nonBundledPackages = { ...validPackages(), "node_modules/brace-expansion": { version: "5.0.12" } };
  cases.push({
    label: "(c) a non-bundled copy of brace-expansion fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(nonBundledPackages).length > 0,
    expected: true,
  });
  const plantedTopLevel = { ...validPackages(), "node_modules/brace-expansion": { version: "5.0.12" } };
  cases.push({
    label: "(c) a planted top-level brace-expansion fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(plantedTopLevel).length > 0,
    expected: true,
  });
  const plantedMinimatch = { ...validPackages(), "node_modules/minimatch": { version: "11.0.12", dev: true } };
  cases.push({
    label: "(c) a planted top-level minimatch fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(plantedMinimatch).length > 0,
    expected: true,
  });
  const nestedBraces = { ...validPackages() };
  delete nestedBraces["node_modules/braces"];
  nestedBraces["node_modules/jsii-rosetta/node_modules/braces"] = {
    version: "3.0.3",
    dev: true,
    dependencies: { "fill-range": "^7.1.1" },
  };
  cases.push({
    label: "(c) E2 braces at a nested path fails the graph",
    actual: jsiiBracesChainProblems(nestedBraces).length > 0,
    expected: true,
  });
  cases.push({
    label: "(c) the reviewed fixed graph itself must be clean",
    actual:
      awsCdkBundleGraphProblems(validPackages()).length === 0 &&
      jsiiBracesChainProblems(validPackages()).length === 0,
    expected: true,
  });

  // (d) any other package or lockfile still fails.
  expectOsv(
    "(d) osv an unrelated package fails",
    osvResult(canonical),
    osvPkg("lodash", "4.17.0"),
    { id: "GHSA-0000-0000-0000", aliases: [] },
    canonical,
    false,
  );
  expectNpm(
    "(d) npm E2 chain link from an unrouted lockfile fails",
    "micromatch",
    { name: "micromatch", nodes: ["node_modules/micromatch"], effects: ["fast-glob"], via: ["braces"] },
    otherLockfile,
    false,
  );

  // (d2) the fixed-graph anchor fails closed on a vulnerable bundle, a drifted
  // bundled version, or a drifted bundled minimatch.
  const vulnerableBundle = { ...validPackages() };
  vulnerableBundle["node_modules/aws-cdk-lib/node_modules/brace-expansion"] = {
    version: "5.0.9",
    inBundle: true,
    dependencies: { "balanced-match": "^4.0.2" },
  };
  cases.push({
    label: "(d2) a vulnerable bundled brace-expansion (5.0.9) fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(vulnerableBundle).length > 0,
    expected: true,
  });
  const driftedBundleVersion = { ...validPackages() };
  driftedBundleVersion["node_modules/aws-cdk-lib/node_modules/brace-expansion"].version = "5.1.5";
  cases.push({
    label: "(d2) a drifted bundled brace-expansion version fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(driftedBundleVersion).length > 0,
    expected: true,
  });
  const driftedBundleMinimatch = { ...validPackages() };
  driftedBundleMinimatch["node_modules/aws-cdk-lib/node_modules/minimatch"].version = "10.2.4";
  cases.push({
    label: "(d2) a drifted bundled minimatch version fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(driftedBundleMinimatch).length > 0,
    expected: true,
  });
  const driftedBundleMinimatchRange = { ...validPackages() };
  driftedBundleMinimatchRange["node_modules/aws-cdk-lib/node_modules/minimatch"].dependencies = {
    "brace-expansion": "^5.0.8",
  };
  cases.push({
    label: "(d2) a drifted bundled minimatch brace-expansion range fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(driftedBundleMinimatchRange).length > 0,
    expected: true,
  });
  const driftedCdk = { ...validPackages() };
  driftedCdk["node_modules/aws-cdk-lib"].version = "2.272.0";
  cases.push({
    label: "(d2) a drifted aws-cdk-lib version fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(driftedCdk).length > 0,
    expected: true,
  });

  // (e) after recheck_by an exception stops applying. E2's deadline was renewed
  // from 2026-11-02 to 2026-12-01 on 2026-11-01, from 2026-12-01 to 2026-12-14
  // on 2026-12-07, and from 2026-12-14 to 2027-01-12 on 2026-12-13, so the
  // cases below pin the renewed boundary AND prove each superseded date no
  // longer expires.
  cases.push({
    label: "(e) E2 recheck_by boundary: the day before is live",
    actual: recheckExpired("2027-01-11T23:59:59Z", E2.recheckBy),
    expected: false,
  });
  cases.push({
    label: "(e) E2 recheck_by boundary: the superseded 2026-11-02 deadline no longer expires",
    actual: recheckExpired("2026-11-02T00:00:00Z", E2.recheckBy),
    expected: false,
  });
  cases.push({
    label: "(e) E2 recheck_by boundary: the superseded 2026-12-01 deadline no longer expires",
    actual: recheckExpired("2026-12-01T00:00:00Z", E2.recheckBy),
    expected: false,
  });
  cases.push({
    label: "(e) E2 recheck_by boundary: the superseded 2026-12-14 deadline no longer expires",
    actual: recheckExpired("2026-12-14T00:00:00Z", E2.recheckBy),
    expected: false,
  });
  cases.push({
    label: "(e) E2 recheck_by boundary: the deadline itself expires",
    actual: recheckExpired("2027-01-12T00:00:00Z", E2.recheckBy),
    expected: true,
  });
  cases.push({
    label: "(e) E2 recheck_by boundary: after the deadline expires",
    actual: recheckExpired("2027-01-13T00:00:00Z", E2.recheckBy),
    expected: true,
  });

  // (f) the removal condition is detected.
  cases.push({
    label: "(f) E2 removal: a patched braces is published",
    actual: e2RemovalReasons({ publishedStablePatchedBraces: ["3.0.4"] }).length > 0,
    expected: true,
  });
  cases.push({
    label: "(f) E2 stays live: no patched braces published",
    actual: e2RemovalReasons({ publishedStablePatchedBraces: [] }).length === 0,
    expected: true,
  });
  const legacyBundledMinimatch = validPackages();
  legacyBundledMinimatch[AWS_CDK_BUNDLE.minimatchPath].version = "10.2.6";
  cases.push({
    label: "(f) a bundled minimatch 10.2.6 fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(legacyBundledMinimatch).length > 0,
    expected: true,
  });
  const belowFloorBundledMinimatch = validPackages();
  belowFloorBundledMinimatch[AWS_CDK_BUNDLE.minimatchPath].version = "11.0.0";
  cases.push({
    label: "(f) a bundled minimatch 11.0.0 below the 11.0.10 floor fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(belowFloorBundledMinimatch).length > 0,
    expected: true,
  });
  // The retired E6 exception's exact affected version: with the exception gone
  // the anchor itself must refuse it, which is the fail-closed control the
  // retirement rests on.
  const lastAffectedBundledMinimatch = validPackages();
  lastAffectedBundledMinimatch[AWS_CDK_BUNDLE.minimatchPath].version = "11.0.9";
  cases.push({
    label: "(f) the last affected bundled minimatch 11.0.9 fails the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(lastAffectedBundledMinimatch).length > 0,
    expected: true,
  });
  cases.push({
    label: "(f) the reviewed bundled minimatch 11.0.12 satisfies the fixed-graph anchor",
    actual: awsCdkBundleGraphProblems(validPackages()).length,
    expected: 0,
  });

  // (g) the OSV report contract: any shape that could hide a finding is a
  // problem, and a well-formed finding is collected so the matcher can judge it.
  const expectOsvEntries = (label, report, expectedEntries, expectedProblemCount) => {
    const collected = collectOsvEntries(report);
    cases.push({ label: `${label}: entries`, actual: collected.entries.length, expected: expectedEntries });
    cases.push({
      label: `${label}: problems`,
      actual: collected.problems.length,
      expected: expectedProblemCount,
    });
  };
  expectOsvEntries("(g) an empty results array", { results: [] }, 0, 0);
  expectOsvEntries("(g) a missing results array", {}, 0, 1);
  expectOsvEntries("(g) a non-object report", null, 0, 1);
  expectOsvEntries("(g) a null result entry", { results: [null] }, 0, 1);
  expectOsvEntries("(g) a string-valued packages list", { results: [{ packages: "nope" }] }, 0, 1);
  expectOsvEntries("(g) a result with no packages", { results: [{}] }, 0, 0);
  expectOsvEntries(
    "(g) a package with no vulnerabilities",
    { results: [{ packages: [{ package: { ecosystem: "npm", name: "braces", version: "3.0.3" } }] }] },
    0,
    0,
  );
  expectOsvEntries(
    "(g) a string-valued vulnerabilities list",
    { results: [{ packages: [{ vulnerabilities: "nope" }] }] },
    0,
    1,
  );
  expectOsvEntries(
    "(g) a null vulnerability entry",
    { results: [{ packages: [{ vulnerabilities: [null] }] }] },
    0,
    1,
  );
  expectOsvEntries(
    "(g) a well-formed finding",
    {
      results: [
        {
          source: { path: canonical },
          packages: [
            {
              package: { ecosystem: "npm", name: "braces", version: "3.0.3" },
              vulnerabilities: [{ id: E2.advisories[0].id, aliases: [E2.advisories[0].alias] }],
            },
          ],
        },
      ],
    },
    1,
    0,
  );

  // The clock the fake-cases above assume must be the real one's relative order.
  cases.push({
    label: "self-test: the fixture clock is before recheck_by",
    actual: recheckExpired(now, E2.recheckBy),
    expected: false,
  });

  let failures = 0;
  for (const testCase of cases) {
    if (testCase.actual !== testCase.expected) {
      console.error(
        `  self-test: ${testCase.label} expected ${testCase.expected}, got ${testCase.actual}`,
      );
      failures += 1;
    }
  }
  if (failures > 0) {
    console.error(`self-test: FAIL (${failures} of ${cases.length} cases)`);
    return 1;
  }
  console.log(`self-test: PASS (${cases.length} cases; exception matcher, recheck_by, removal condition, fixed-graph anchor)`);
  return 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const report = readJson(reportPath, "scanner report");
  const lock = readJson(lockfilePath, "lockfile");
  const packages = lock.packages ?? {};
  const canonicalLockfile = canonicalLockfilePath(lockfilePath);
  const inScopeExceptions = EXCEPTIONS.filter((exception) =>
    exception.lockfiles.includes(canonicalLockfile),
  );

  // Hard recheck deadline: shared, and enforced before anything can be excused.
  const nowIso = new Date().toISOString();
  for (const exception of inScopeExceptions) {
    if (recheckExpired(nowIso, exception.recheckBy)) {
      fail(
        `reviewed exception ${exception.exceptionId} reached its recheck_by deadline ${exception.recheckBy}; re-review and remove or renew it before the gate can pass`,
      );
    }
  }

  // Lockfile-local removal probes for E5, E7, E8 and E9. They run before the graph
  // anchors so that a patched dependency yields the actionable "remove the
  // exception" message instead of a generic graph-drift failure. E6 has no
  // probe left because the exception is retired; a bundle below the 11.0.10
  // floor now fails the fixed-graph anchor instead.
  const localRemovalReasons = [];
  if (inScopeExceptions.includes(E5)) {
    localRemovalReasons.push(...e5RemovalReasons(packages));
  }
  if (inScopeExceptions.includes(E7)) {
    localRemovalReasons.push(...e7RemovalReasons(packages));
  }
  if (inScopeExceptions.includes(E8)) {
    localRemovalReasons.push(...e8RemovalReasons(packages));
  }
  if (inScopeExceptions.includes(E9)) {
    localRemovalReasons.push(...e9RemovalReasons(packages));
  }
  if (localRemovalReasons.length > 0) {
    for (const reason of localRemovalReasons) {
      console.error(`${mode}-scanner: exception removal condition met - ${reason}`);
    }
    fail(
      `reviewed AWS CDK dependency-audit exception removal condition met; remove the exception(s) before the gate can pass`,
    );
  }

  // Fail-closed integrity anchors. The bundled-graph anchor runs for every
  // routed lockfile; the jsii chain anchor only where its exception is in scope.
  const graphProblems = awsCdkBundleGraphProblems(packages);
  if (inScopeExceptions.includes(E2)) {
    graphProblems.push(...jsiiBracesChainProblems(packages));
  }
  if (inScopeExceptions.includes(E5)) {
    graphProblems.push(...jsiiPicomatchChainProblems(packages));
  }
  if (graphProblems.length > 0) {
    for (const problem of graphProblems) {
      console.error(`${mode}-scanner: ${problem}`);
    }
    fail("lockfile graph does not match the reviewed AWS CDK dependency-audit scope");
  }

  // Registry-backed removal probe: unconditional for every in-scope exception,
  // so a stale exception cannot survive by simply never matching a finding.
  const removalReasons = [];
  if (inScopeExceptions.includes(E2)) {
    removalReasons.push(...(await e2RemovalProbe()));
  }
  if (removalReasons.length > 0) {
    for (const reason of removalReasons) {
      console.error(`${mode}-scanner: exception removal condition met - ${reason}`);
    }
    fail(
      `reviewed AWS CDK dependency-audit exception removal condition met; remove the exception(s) before the gate can pass`,
    );
  }

  // Parse the scanner report into findings, tagging each with the exception (if
  // any) that reviewed it.
  const findings = [];
  if (mode === "npm") {
    if (report.error || !report.vulnerabilities || typeof report.vulnerabilities !== "object") {
      fail("npm audit report is missing its vulnerability map");
    }
    for (const [name, vuln] of Object.entries(report.vulnerabilities)) {
      const exception = npmMatchingException(name, vuln, canonicalLockfile);
      findings.push({
        exceptionId: exception?.exceptionId ?? null,
        id:
          (vuln.via ?? [])
            .map((entry) =>
              entry && typeof entry === "object" ? entry.url || entry.title || entry.name : entry,
            )
            .filter(Boolean)
            .join(", ") || "<unknown>",
        packageName: vuln.name ?? "<unknown>",
        source: canonicalLockfile,
        version: (vuln.nodes ?? []).join(", ") || "<unknown>",
      });
    }
  } else {
    const collected = collectOsvEntries(report);
    for (const problem of collected.problems) {
      console.error(`${mode}-scanner: ${problem}`);
    }
    if (collected.problems.length > 0) {
      fail("OSV report shape is not one this gate can evaluate");
    }
    for (const { result, pkg, vuln } of collected.entries) {
      const packageInfo = pkg?.package ?? {};
      const exception = osvMatchingException(result, pkg, vuln, canonicalLockfile);
      findings.push({
        exceptionId: exception?.exceptionId ?? null,
        fixedVersions: fixedVersions(vuln, packageInfo.name ?? "<unknown>"),
        id: vuln.id ?? "<unknown>",
        packageName: packageInfo.name ?? "<unknown>",
        source: result?.source?.path ?? "<unknown>",
        version: packageInfo.version ?? "<unknown>",
      });
    }
  }

  const unexpected = findings.filter((finding) => finding.exceptionId === null);
  const applied = findings.filter((finding) => finding.exceptionId !== null);

  if (unexpected.length > 0) {
    for (const vuln of unexpected) {
      const fixed = vuln.fixedVersions
        ? ` (fixed versions: ${JSON.stringify(vuln.fixedVersions)})`
        : "";
      console.error(
        `${mode}-scanner: unexpected vulnerability ${vuln.id} in ${vuln.packageName}@${vuln.version} from ${vuln.source}${fixed}`,
      );
    }
    fail(`AWS CDK findings outside the reviewed dependency-audit exceptions`);
  }

  const appliedIds = [...new Set(applied.map((finding) => finding.exceptionId))].sort();
  for (const exceptionId of appliedIds) {
    const exception = exceptionById(exceptionId);
    const count = applied.filter((finding) => finding.exceptionId === exceptionId).length;
    console.log(
      `exception-applied: ${exceptionId} advisories=${exception.advisories
        .map((advisory) => advisory.id)
        .join(",")} findings=${count}`,
    );
    console.error(
      `${mode}-scanner: WARN ${JSON.stringify({
        recordType: "reviewed-vulnerability-exception",
        exceptionId,
        advisoryIds: exception.advisories.map((advisory) => advisory.id),
        operatorRuling: exception.operatorRuling,
        recheckBy: exception.recheckBy,
        removalCondition: exception.removalCondition,
        lockfile: canonicalLockfile,
        package: { name: exception.packageName, path: exception.packagePath, version: exception.packageVersion },
      })}`,
    );
  }

  console.error(
    `${mode}-scanner: PASS ${JSON.stringify({
      recordType: "verified-patched-dependency",
      checkId: "aws-cdk-lib-bundled-brace-expansion",
      advisoryId: expectation.advisoryId,
      advisoryUrl: expectation.advisoryUrl,
      alias: expectation.alias,
      fixedVersions: expectation.fixedVersions,
      lockfile: canonicalLockfile,
      package: {
        name: expectation.packageName,
        path: expectation.packagePath,
        version: expectation.packageVersion,
      },
      reviewedExceptions: appliedIds,
      provenance: {
        awsCdkLib: {
          path: "node_modules/aws-cdk-lib",
          version: expectation.cdkVersion,
        },
        minimatch: {
          dependencyRange: "^5.0.12",
          path: "node_modules/aws-cdk-lib/node_modules/minimatch",
          version: expectation.minimatchVersion,
        },
      },
    })}`,
  );
}

if (selfTest) {
  process.exit(runSelfTest());
}

await main();
