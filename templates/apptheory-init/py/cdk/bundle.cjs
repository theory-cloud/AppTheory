// Purpose: the one supported way to bundle an apptheory-init Python project into
// a Lambda code asset.
//
// The asset is the project's handler sources plus every runtime dependency
// installed at its root, which is exactly what the Lambda Python runtime puts on
// `sys.path`. The interpreter is the one the project was tested with: set
// `APPTHEORY_PYTHON` to pin it, otherwise `python3` from `PATH` is used.
//
// The file is plain CommonJS with no dependencies, because it runs twice: from
// the CDK app during local bundling, and inside the Python bundling image where
// the CDK mounts the project at /asset-input and collects the asset from
// /asset-output.

"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The paths the CDK mounts the asset input and collects the asset output at
// inside the bundling image.
const ASSET_INPUT = "/asset-input";
const ASSET_OUTPUT = "/asset-output";

// What the Lambda Python runtime expects to find at the root of the asset.
const REQUIREMENTS = "requirements.txt";
const PROJECT_FILES = ["app.py", "handler.py"];

// The interpreter that installs the requirements, resolved when the bundle runs
// so the caller can pin it (`APPTHEORY_PYTHON`) to the line it is proving.
function interpreter() {
  return process.env.APPTHEORY_PYTHON ?? "python3";
}

// Resolve a path through the deepest existing ancestor, so a target that does
// not exist yet (a nested package directory inside a freshly created output) is
// still resolved and compared, instead of failing to resolve at all.
function resolveAllowingMissing(target) {
  const parts = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return parts.length === 0 ? real : path.join(real, ...parts.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(target);
      }
      parts.push(path.basename(current));
      current = parent;
    }
  }
}

// A bundling output directory is emptied before it is refilled, and it arrives
// from the CDK bundler or from a command line, so it is proved to be a path this
// bundler may clear before anything is removed. Deleting the wrong directory
// here would delete an operator's home or project (Factory docs/162).
function assertClearableOutput(projectRoot, outputDir) {
  const rootReal = fs.realpathSync(path.resolve(projectRoot));
  const requested = path.resolve(outputDir);
  const refuse = (reason) => {
    throw new Error(`bundling: refusing to clear ${requested}: ${reason}`);
  };
  if (fs.existsSync(requested) && fs.lstatSync(requested).isSymbolicLink()) {
    refuse("it is a symlink");
  }
  const resolved = resolveAllowingMissing(requested);
  const catastrophic = [
    ["the filesystem root", path.parse(resolved).root],
    ["the home directory", os.homedir()],
    ["the project root", rootReal],
    ["the working directory", process.cwd()],
  ];
  for (const [name, candidate] of catastrophic) {
    let protectedReal;
    try {
      protectedReal = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (resolved === protectedReal) {
      refuse(`it is ${name}`);
    }
    if (protectedReal.startsWith(`${resolved}${path.sep}`)) {
      refuse(`it contains ${name} ${protectedReal}`);
    }
  }
  if (fs.existsSync(path.join(resolved, ".git"))) {
    refuse("it is a git checkout");
  }
  return resolved;
}

// Install the declared runtime dependencies and the handler sources at the root
// of the asset, so the handler imports them exactly as it does in the project.
function stage(projectRoot, outputDir) {
  const root = path.resolve(projectRoot);
  const output = assertClearableOutput(root, outputDir);
  const requirements = path.join(root, REQUIREMENTS);
  if (!fs.existsSync(requirements)) {
    throw new Error(`bundling: ${root} has no ${REQUIREMENTS} to bundle`);
  }

  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(output, { recursive: true });

  execFileSync(interpreter(), ["-m", "pip", "install", "-r", requirements, "-t", output], {
    stdio: "inherit",
  });

  for (const file of PROJECT_FILES) {
    const source = path.join(root, file);
    if (!fs.existsSync(source)) {
      throw new Error(`bundling: ${root} has no ${file} to bundle`);
    }
    fs.copyFileSync(source, path.join(output, file));
  }

  return { outputDir: output, files: PROJECT_FILES.length };
}

// The bundling props for `lambda.Code.fromAsset`. Both paths install the same
// requirements the same way, so the image and the local bundler stage the same
// asset.
function assetBundling(runtime, projectRoot) {
  const root = path.resolve(projectRoot);
  return {
    image: runtime.bundlingImage,
    command: [
      "bash",
      "-c",
      `${interpreter()} -m pip install -r ${path.posix.join(ASSET_INPUT, REQUIREMENTS)} -t ${ASSET_OUTPUT}` +
        ` && cp ${PROJECT_FILES.map((file) => path.posix.join(ASSET_INPUT, file)).join(" ")} ${ASSET_OUTPUT}/`,
    ],
    local: {
      tryBundle(outputDir) {
        stage(root, outputDir);
        return true;
      },
    },
  };
}

module.exports = { assetBundling, stage };

if (require.main === module) {
  const [projectRoot, outputDir] = process.argv.slice(2);
  if (!projectRoot || !outputDir) {
    console.error("bundling: usage: bundle.cjs <project-root> <output-dir>");
    process.exit(1);
  }
  const result = stage(projectRoot, outputDir);
  console.log(`bundling: staged ${result.files} handler files into ${result.outputDir}`);
}
