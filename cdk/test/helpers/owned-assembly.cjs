"use strict";

// Every CDK-app test in this suite synthesizes a real app, and this preload makes
// each synthesis write into an assembly directory the test run owns.
//
// `new cdk.App()` with no outdir (and no CDK_OUTDIR) makes aws-cdk-lib's
// cloud-assembly-api fall back to `fs.mkdtempSync(os.tmpdir() + "/cdk.out")`, a
// temporary assembly it deletes only from a `process.on("exit")` handler. A
// killed, timed-out or crashed test process never runs that handler, so a run
// leaves one `$TMPDIR/cdk.outXXXXXX` behind per CDK-app synthesis - the residue
// Factory docs/173 item 29 (THE-3929) records.
//
// This preload replaces the fallback: `cdk.App` is re-declared so every App the
// suite constructs gets its own directory under one run-owned root, and the root
// is removed when the process leaves - on a normal exit and when the run is
// interrupted - so the run synthesizes into a directory it owns and takes away.
//
// Loaded through `cdk/package.json`'s test script (`node --require`), which is
// the only entry point the repository's gates use to run this suite.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT_PREFIX = "apptheory-cdk-assemblies-";
const INTERRUPT_SIGNALS = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
];

let ownedRoot = null;

function removeOwnedRoot() {
  if (ownedRoot === null) return;
  const root = ownedRoot;
  ownedRoot = null;
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // A cleanup that cannot run must not replace the test result. The root is
    // named for this run, so an undeleted one is attributable and is not the
    // library's anonymous `cdk.out*` fallback.
  }
}

function root() {
  if (ownedRoot === null) {
    ownedRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), ROOT_PREFIX));
    process.on("exit", removeOwnedRoot);
    for (const [signal, code] of INTERRUPT_SIGNALS) {
      process.once(signal, () => {
        removeOwnedRoot();
        process.exit(code);
      });
    }
  }
  return ownedRoot;
}

function ownedAssemblyDirectory() {
  return fs.mkdtempSync(path.join(root(), "assembly-"));
}

const cdk = require("aws-cdk-lib");
const App = cdk.App;

// The App constructor reads `props.outdir ?? process.env.CDK_OUTDIR` once, so a
// subclass that always supplies an outdir owns every synthesis the suite runs.
class OwnedAssemblyApp extends App {
  constructor(props = {}) {
    super({ ...props, outdir: props.outdir ?? ownedAssemblyDirectory() });
  }
}

Object.defineProperty(cdk, "App", {
  value: OwnedAssemblyApp,
  writable: true,
  configurable: true,
  enumerable: true,
});

module.exports = { ownedAssemblyDirectory, removeOwnedRoot };
