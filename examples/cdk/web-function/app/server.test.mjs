// The Web Function example's own crash journey, run with `node --test`.
//
// A Web Function environment answers many requests from one long-lived process.
// That makes an unhandled exception in the request path a process kill rather
// than a failed request: one anonymous caller ends the environment for every
// co-resident request, and Lambda restarts it cold.
//
// `new URL(requestUrl, base)` throws on a network-path reference like `//`,
// because `//` starts an authority and the authority is empty. The example
// therefore parses every request target defensively, and the checks below drive
// the real server process over a raw socket — the only way to send a target a
// well-behaved client will never construct — and then prove the same process
// still serves its routes.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "server.mjs");

let child;
let port;
let stderr = "";

async function freePort() {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port: chosen } = probe.address();
      probe.close(() => resolve(chosen));
    });
  });
}

function waitForListen(stream) {
  return new Promise((resolve, reject) => {
    const onData = (chunk) => {
      if (chunk.toString().includes("listening on")) {
        stream.off("data", onData);
        resolve();
      }
    };
    stream.on("data", onData);
    child.once("exit", (code) => reject(new Error(`the server exited with ${code} before listening`)));
    setTimeout(() => reject(new Error("the server never printed its listening line")), 10_000);
  });
}

/** Sends one raw request target and returns the response bytes, or null if the peer closed. */
async function rawRequest(target, timeoutMs = 2000) {
  return await new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks = [];
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.on("connect", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: web-function.local\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => finish(Buffer.concat(chunks).toString("latin1")));
    socket.on("close", () => finish(chunks.length === 0 ? null : Buffer.concat(chunks).toString("latin1")));
    socket.on("error", () => finish(null));
  });
}

async function get(target) {
  const response = await fetch(`http://127.0.0.1:${port}${target}`);
  return { status: response.status, body: await response.text() };
}

before(async () => {
  port = await freePort();
  child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  await waitForListen(child.stdout);
});

after(() => {
  child?.kill("SIGKILL");
});

test("repro_AT_3_double_slash_target_is_a_controlled_refusal", async () => {
  const raw = await rawRequest("//");
  assert.ok(raw, `the server closed the connection on "//" instead of answering (stderr: ${stderr.trim()})`);
  assert.match(raw, /^HTTP\/1\.1 4\d\d /, `"//" must be a deliberate 4xx, got: ${raw.split("\r\n")[0]}`);
  assert.equal(child.exitCode, null, "the malformed target terminated the server process");
});

test("repro_AT_3_repeated_separators_are_controlled", async () => {
  for (const target of ["/a//b", "///", "//health", "/%zz"]) {
    const raw = await rawRequest(target);
    assert.ok(raw, `the server closed the connection on ${target} (stderr: ${stderr.trim()})`);
    assert.match(raw, /^HTTP\/1\.1 4\d\d /, `${target} must be a deliberate 4xx, got: ${raw.split("\r\n")[0]}`);
    assert.equal(child.exitCode, null, `${target} terminated the server process`);
  }
});

test("repro_AT_3_the_process_still_serves_after_the_malformed_target", async () => {
  await rawRequest("//");
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(child.exitCode, null, `the server exited after "//" (stderr: ${stderr.trim()})`);
  const health = await get("/health");
  assert.equal(health.status, 200, "the health route stopped answering after a malformed target");
  assert.equal(health.body, "ok");
  const page = await get("/");
  assert.equal(page.status, 200, "the page stopped answering after a malformed target");
  assert.match(page.body, /AppTheory Web Function/);
  const missing = await get("/missing");
  assert.equal(missing.status, 404, "unknown routes still 404 after a malformed target");
});
