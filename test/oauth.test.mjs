// End-to-end check of the /mcp login: runs the built server with test secrets
// (no Karbon keys; no Karbon calls are made) and walks the OAuth flow the way
// Claude's connector does.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

const PORT = 39000 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
const PASSWORD = "test-password-only";
const STATIC = "test-static-token-0123456789";
const SECRET = "s".repeat(40);
let child;
let logs = "";

before(async () => {
  child = spawn(process.execPath, ["dist/index.js"], {
    env: { PATH: process.env.PATH, PORT: String(PORT), PUBLIC_BASE_URL: BASE, MCP_LOGIN_PASSWORD: PASSWORD,
      OAUTH_SIGNING_SECRET: SECRET, MCP_ACCESS_TOKEN: STATIC },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", d => (logs += d));
  child.stderr.on("data", d => (logs += d));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("server did not start: " + logs);
});
after(() => child?.kill());

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const mcpHeaders = (token, extra = {}) => ({ "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function register(uris = [REDIRECT]) {
  return fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: uris }) });
}
async function signIn(clientId, { password = PASSWORD, who = "Andrea" } = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const form = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, state: "s1", code_challenge: challenge, code_challenge_method: "S256", response_type: "code", who, password, action: "allow" });
  const r = await fetch(`${BASE}/authorize`, { method: "POST", body: form, redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  return { r, verifier };
}
function exchange(clientId, code, verifier) {
  return fetch(`${BASE}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT }) });
}

test("unauthenticated /mcp gets 401 with a pointer to the login metadata", async () => {
  const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: mcpHeaders(), body: JSON.stringify(INIT) });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata="http:\/\/localhost:\d+\/\.well-known\/oauth-protected-resource"/);
  const bad = await fetch(`${BASE}/mcp`, { method: "POST", headers: mcpHeaders("nonsense"), body: JSON.stringify(INIT) });
  assert.equal(bad.status, 401);
  const get = await fetch(`${BASE}/mcp`);
  assert.equal(get.status, 401);
});

test("metadata documents are served", async () => {
  const pr = await (await fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
  assert.equal(pr.resource, `${BASE}/mcp`);
  const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.token_endpoint, `${BASE}/token`);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
});

test("registration refuses redirect addresses that aren't Claude or localhost", async () => {
  assert.equal((await register(["https://evil.example/cb"])).status, 400);
  assert.equal((await register(["http://claude.ai/cb"])).status, 400);
  assert.equal((await register(["https://claude.ai.evil.example/cb"])).status, 400);
  assert.equal((await register(["http://localhost:4567/callback"])).status, 201);
});

test("full sign-in: wrong password refused, right password gives a working token", async () => {
  const { client_id } = await (await register()).json();
  const page = await fetch(`${BASE}/authorize?` + new URLSearchParams({ client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: "abc", code_challenge_method: "S256", state: "s1" }));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Password/);

  const wrongRedirect = await fetch(`${BASE}/authorize?` + new URLSearchParams({ client_id, redirect_uri: "https://claude.ai/other", response_type: "code", code_challenge: "abc" }), { redirect: "manual" });
  assert.equal(wrongRedirect.status, 400, "never redirects to an unregistered address");

  const wrong = await signIn(client_id, { password: "nope" });
  assert.equal(wrong.r.status, 401);

  const { r, verifier } = await signIn(client_id);
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get("state"), "s1");
  const code = loc.searchParams.get("code");

  assert.equal((await exchange(client_id, code, "wrong-verifier")).status, 400);
  const tok = await (await exchange(client_id, code, verifier)).json();
  assert.ok(tok.access_token && tok.refresh_token);
  assert.equal((await exchange(client_id, code, verifier)).status, 400, "codes are single use");

  const init = await fetch(`${BASE}/mcp`, { method: "POST", headers: mcpHeaders(tok.access_token), body: JSON.stringify(INIT) });
  assert.equal(init.status, 200);
  const sid = init.headers.get("mcp-session-id");
  assert.ok(sid);
  await init.text();

  const list = await fetch(`${BASE}/mcp`, { method: "POST", headers: mcpHeaders(tok.access_token, { "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" }), body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
  assert.equal(list.status, 200);
  assert.match(await list.text(), /list_work/);

  // Another caller can't use Andrea's session.
  const hijack = await fetch(`${BASE}/mcp`, { method: "POST", headers: mcpHeaders(STATIC, { "mcp-session-id": sid }), body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) });
  assert.equal(hijack.status, 400);

  // Refresh gives a new access token.
  const ref = await (await fetch(`${BASE}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id, refresh_token: tok.refresh_token }) })).json();
  assert.ok(ref.access_token);
  // A refresh token isn't an access token.
  const misuse = await fetch(`${BASE}/mcp`, { method: "POST", headers: mcpHeaders(tok.refresh_token), body: JSON.stringify(INIT) });
  assert.equal(misuse.status, 401);
});

test("fixed header token works; the same token in the URL does not", async () => {
  const ok = await fetch(`${BASE}/mcp`, { method: "POST", headers: mcpHeaders(STATIC), body: JSON.stringify(INIT) });
  assert.equal(ok.status, 200);
  await ok.text();
  const inUrl = await fetch(`${BASE}/mcp?token=${STATIC}`, { method: "POST", headers: mcpHeaders(), body: JSON.stringify(INIT) });
  assert.equal(inUrl.status, 401);
});

test("secrets never appear in the logs; sign-ins and connects do", async () => {
  await new Promise(r => setTimeout(r, 200));
  assert.ok(!logs.includes(PASSWORD));
  assert.ok(!logs.includes(STATIC));
  assert.ok(!logs.includes(SECRET));
  assert.match(logs, /"oauth":"login","who":"Andrea"/);
  assert.match(logs, /"mcp":"connect"/);
});
