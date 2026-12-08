// Residual row 56: the local-TLS example's hosted-auth form POST answered with a
// 303 whose Location was the `idp_authorize` form field, unvalidated.
//
// A caller could point the redirect anywhere — `https://attacker.example/`,
// `javascript:`, a scheme-relative `//attacker.example`, a userinfo trick
// `https://idp.localhost@attacker.example`, or a CRLF-injected header — and the
// example would send the browser there. A copy of this example in a real app is
// an open redirect.
//
// The fix: only an absolute http(s) URL whose host is on the example's IdP
// allow-list may be the Location. Everything else is a 400 with no Location at
// all, so the failure mode is "no redirect", never "redirect somewhere the
// caller chose".
//
// The handler is the real one: the stack ships it as inline code
// (`IssuerCode`), and this test evaluates that exact string the way the Lambda
// Node.js runtime does, so the assertion cannot drift from the deployed bytes.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const EXAMPLE = path.resolve(__dirname, "..", "..", "examples", "cdk", "local-tls");

require(path.join(EXAMPLE, "node_modules", "ts-node")).register({
  project: path.join(EXAMPLE, "tsconfig.json"),
  transpileOnly: true,
});

function issuerHandler() {
  const { ISSUER_CODE } = require(path.join(EXAMPLE, "lib", "local-tls-stack.ts"));
  assert.equal(typeof ISSUER_CODE, "string", "the stack must publish the inline issuer code it ships");
  const module_ = { exports: {} };
  // The Lambda Node.js runtime wraps the inline code as a CommonJS module: the
  // same `exports`, `require` and `module` are all it sees.
  new Function("exports", "require", "module", "__filename", "__dirname", ISSUER_CODE)(
    module_.exports,
    require,
    module_,
    path.join(EXAMPLE, "index.js"),
    EXAMPLE,
  );
  assert.equal(typeof module_.exports.handler, "function", "the inline code must export the handler");
  return module_.exports.handler;
}

function authorizePost(idpAuthorize, state = "local-state-303") {
  return {
    rawPath: "/auth/authorize",
    requestContext: { http: { method: "POST" } },
    headers: { host: "app.localhost:4443", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      action: "sso_local-oidc",
      idp_authorize: idpAuthorize,
      state,
      redirect_uri: "https://app.localhost:4443/auth/callback",
    }).toString(),
    isBase64Encoded: false,
  };
}

function locationOf(response) {
  const headers = response.headers ?? {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "location") return value;
  }
  return undefined;
}

test("repro row 56: a hostile idp_authorize cannot redirect the browser", () => {
  const handler = issuerHandler();
  const hostile = [
    "https://attacker.example/authorize",
    // The intended host as userinfo, the attacker's host as the target.
    "https://idp.localhost@attacker.example/authorize",
    // The intended host as a subdomain of the attacker's.
    "https://idp.localhost.attacker.example/authorize",
    // Scheme-relative: no scheme, so the browser resolves the attacker's host.
    "//attacker.example/authorize",
    // A relative path is not the IdP at all.
    "/authorize",
    // Script schemes are not http(s).
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    // Plain http is not the intended TLS IdP.
    "http://idp.localhost:4443/authorize",
    // Header injection: the value must never reach the Location header.
    "https://idp.localhost/authorize\r\nSet-Cookie: admin=1",
    "https://idp.localhost/authorize\nX-Injected: 1",
    "",
  ];

  return Promise.all(
    hostile.map(async (value) => {
      const response = await handler(authorizePost(value));
      assert.equal(
        response.statusCode,
        400,
        `idp_authorize ${JSON.stringify(value)} must be refused, got ${response.statusCode} ${JSON.stringify(response.headers)}`,
      );
      assert.equal(
        locationOf(response),
        undefined,
        `idp_authorize ${JSON.stringify(value)} must produce no Location at all`,
      );
      assert.equal(response.cookies, undefined, "a refused redirect sets no cookies either");
    }),
  ).then(() => undefined);
});

test("control row 56: the legitimate IdP URL still redirects exactly as before", () => {
  const handler = issuerHandler();
  const target = "https://idp.localhost:4443/authorize?client_id=local-tls-example";
  return handler(authorizePost(target)).then((response) => {
    assert.equal(response.statusCode, 303, "the SSO hand-off is a 303 See Other");
    assert.equal(
      locationOf(response),
      `${target}&state=local-state-303&code=local-code`,
      "the legitimate IdP URL reaches the viewer unchanged, with the state and code appended",
    );
    assert.deepEqual(response.cookies, [
      "sso=first; Path=/; HttpOnly",
      "sso=second; Path=/; SameSite=Lax",
    ]);
    assert.equal(response.body, "");
  });
});

test("control row 56: an absolute https URL with no query keeps its separator", () => {
  const handler = issuerHandler();
  const target = "https://idp.localhost:4443/authorize";
  return handler(authorizePost(target, "s-1")).then((response) => {
    assert.equal(response.statusCode, 303);
    assert.equal(locationOf(response), `${target}?state=s-1&code=local-code`);
  });
});

test("control row 56: the example's other issuer routes are unchanged", () => {
  const handler = issuerHandler();
  return handler({
    rawPath: "/.well-known/openid-configuration",
    requestContext: { http: { method: "GET" } },
    headers: { host: "app.localhost:4443" },
  }).then((response) => {
    assert.equal(response.statusCode, 200);
    const discovery = JSON.parse(response.body);
    assert.equal(discovery.issuer, "https://app.localhost:4443");
    assert.equal(discovery.token_endpoint, "https://app.localhost:4443/token");
  });
});
