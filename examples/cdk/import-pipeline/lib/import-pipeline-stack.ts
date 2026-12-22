import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { Dirent } from "node:fs";
import * as path from "node:path";

import {
  AppTheoryCodeBuildJobRunner,
  AppTheoryEventBridgeRuleTarget,
  AppTheoryFunction,
  AppTheoryJobsTable,
  AppTheoryQueue,
  AppTheoryQueueConsumer,
  AppTheoryS3Ingest,
} from "@theory-cloud/apptheory-cdk";
import * as cdk from "aws-cdk-lib";
import type { StackProps } from "aws-cdk-lib";
import * as codebuild from "aws-cdk-lib/aws-codebuild";
import * as eventsTargets from "aws-cdk-lib/aws-events-targets";
import * as lambda from "aws-cdk-lib/aws-lambda";
import type { Construct } from "constructs";

function shouldSkipAssetEntry(name: string): boolean {
  return (
    name === "__pycache__" ||
    name.endsWith("_test.go") ||
    name.endsWith(".pyc") ||
    name.endsWith(".pyo") ||
    name.endsWith(".egg-info")
  );
}

function cleanOutputDir(outputDir: string): void {
  rmSync(outputDir, { force: true, recursive: true });
  mkdirSync(outputDir, { recursive: true });
}

// The asset hash is CUSTOM, over every input the compiled `bootstrap` really
// depends on: the handler's own directory, the repository packages it imports
// (`pkg/jobs` and `pkg/sanitization`) and the module's `go.mod` and `go.sum`.
// SOURCE hashing reads the handler directory alone, so a dependency bump in the
// module's `go.mod`/`go.sum` — which changes the binary the bundling step builds
// — left the asset key, and therefore the deployed Lambda code, unchanged.
// `s3-vectors-semantic-search` hashes the same shape for its handler.
function assetHashFor(paths: string[]): string {
  const hash = createHash("sha256");
  for (const inputPath of [...paths].sort()) {
    addPathToHash(hash, inputPath, inputPath);
  }
  return hash.digest("hex");
}

function addPathToHash(hash: ReturnType<typeof createHash>, root: string, current: string, entry?: Dirent): void {
  const name = entry?.name ?? path.basename(current);
  if (shouldSkipAssetEntry(name)) {
    return;
  }
  const rel = path.relative(path.dirname(root), current).replaceAll(path.sep, "/");
  hash.update(rel);
  if (!entry) {
    let children: Dirent[];
    try {
      children = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
        hash.update(readFileSync(current));
        return;
      }
      throw error;
    }
    addDirectoryEntriesToHash(hash, root, current, children);
    return;
  }
  if (entry.isDirectory()) {
    addDirectoryEntriesToHash(hash, root, current, readdirSync(current, { withFileTypes: true }));
    return;
  }
  if (entry.isFile()) {
    hash.update(readFileSync(current));
  }
}

function addDirectoryEntriesToHash(
  hash: ReturnType<typeof createHash>,
  root: string,
  current: string,
  children: Dirent[],
): void {
  for (const child of children.sort(compareDirentNames)) {
    addPathToHash(hash, root, path.join(current, child.name), child);
  }
}

function compareDirentNames(left: Dirent, right: Dirent): number {
  if (left.name === right.name) {
    return 0;
  }
  return left.name < right.name ? -1 : 1;
}

function goBootstrapCode(handlerDir: string, repoRoot: string): lambda.Code {
  return lambda.Code.fromAsset(handlerDir, {
    assetHashType: cdk.AssetHashType.CUSTOM,
    assetHash: assetHashFor([
      handlerDir,
      path.join(repoRoot, "pkg", "jobs"),
      path.join(repoRoot, "pkg", "sanitization"),
      path.join(repoRoot, "go.mod"),
      path.join(repoRoot, "go.sum"),
    ]),
    bundling: {
      image: cdk.DockerImage.fromRegistry("golang:1.27"),
      command: [
        "bash",
        "-c",
        [
          "set -euo pipefail",
          "cd /asset-input",
          "GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o /asset-output/bootstrap .",
        ].join(" && "),
      ],
      local: {
        tryBundle(outputDir: string) {
          cleanOutputDir(outputDir);
          execSync(
            "go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o " +
              path.join(outputDir, "bootstrap") +
              " .",
            {
              cwd: handlerDir,
              stdio: "inherit",
              env: {
                ...process.env,
                GOOS: "linux",
                GOARCH: "arm64",
                CGO_ENABLED: "0",
              },
            },
          );
          return true;
        },
      },
    },
  });
}

export class ImportPipelineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const repoRoot = path.resolve(__dirname, "../../../..");
    const tenantId = "demo";

    const jobs = new AppTheoryJobsTable(this, "Jobs");

    const ingest = new AppTheoryS3Ingest(this, "Ingest", {
      enableEventBridge: true,
    });

    const workQueue = new AppTheoryQueue(this, "WorkQueue", {
      queueName: "import-records",
      enableDlq: true,
    });

    const ingestFn = new AppTheoryFunction(this, "IngestHandler", {
      runtime: lambda.Runtime.PROVIDED_AL2023,
      handler: "bootstrap",
      code: goBootstrapCode(path.join(__dirname, "..", "handlers", "ingest"), repoRoot),
      environment: {
        TENANT_ID: tenantId,
        WORK_QUEUE_URL: workQueue.queueUrl,
        INGEST_BUCKET: ingest.bucket.bucketName,
      },
    });

    const workerFn = new AppTheoryFunction(this, "WorkerHandler", {
      runtime: lambda.Runtime.PROVIDED_AL2023,
      handler: "bootstrap",
      code: goBootstrapCode(path.join(__dirname, "..", "handlers", "worker"), repoRoot),
      environment: {
        TENANT_ID: tenantId,
      },
    });

    jobs.bindEnvironment(ingestFn.fn);
    jobs.bindEnvironment(workerFn.fn);
    jobs.grantReadWriteTo(ingestFn.fn);
    jobs.grantReadWriteTo(workerFn.fn);

    ingest.bucket.grantRead(ingestFn.fn);
    workQueue.grantSendMessages(ingestFn.fn);

    new AppTheoryQueueConsumer(this, "WorkConsumer", {
      queue: workQueue.queue,
      consumer: workerFn.fn,
      reportBatchItemFailures: true,
    });

    new AppTheoryEventBridgeRuleTarget(this, "IngestRule", {
      handler: ingestFn.fn,
      eventPattern: {
        source: ["aws.s3"],
        detailType: ["Object Created"],
        detail: {
          bucket: {
            name: [ingest.bucket.bucketName],
          },
          object: {
            key: [{ prefix: "incoming/" }],
          },
        },
      },
    });

    // The state-change rule needs a target for the local row to observe the
    // automatic delivery: the build events land on a real SQS queue.
    const buildEvents = new AppTheoryQueue(this, "BuildEvents", {
      queueName: "import-build-events",
    });
    const batchStep = new AppTheoryCodeBuildJobRunner(this, "BatchStep", {
      enableStateChangeRule: true,
      buildSpec: codebuild.BuildSpec.fromObject({
        version: "0.2",
        phases: {
          build: {
            commands: ["echo batch step placeholder"],
          },
        },
      }),
    });
    batchStep.stateChangeRule?.addTarget(new eventsTargets.SqsQueue(buildEvents.queue));
  }
}
