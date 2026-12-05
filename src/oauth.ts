// -----------------------------------------------------------------------------
// OAuth 2.1 login for /mcp.
//
// Claude's custom connectors (claude.ai chat, Cowork, Claude in Chrome) and
// Claude Code log in with OAuth: they discover this server's endpoints, register
// themselves (dynamic client registration), send the person to /authorize, and
// swap the code for a token (PKCE S256). The person signs in once with the Dream
// password and their name; every tool call is then logged against that name.
//
// Machines that can send a header (Dream Claude on the iMac, Copilot Studio) use
// a fixed token instead: "Authorization: Bearer <MCP_ACCESS_TOKEN>". Never in the
// URL, so it can't leak into logs or link previews.
//
// Everything is stateless and signed with OAUTH_SIGNING_SECRET, so a redeploy
// doesn't log anyone out. To cut every OAuth user off at once, change
// OAUTH_SIGNING_SECRET. To cut off the iMac/Copilot, change MCP_ACCESS_TOKEN.
//
//   MCP_LOGIN_PASSWORD     the password people type on the sign-in page
//   OAUTH_SIGNING_SECRET   at least 32 random characters
//   MCP_ACCESS_TOKEN       optional fixed token for header-only clients
//   PUBLIC_BASE_URL        e.g. https://karbon-mcp-production.up.railway.app
//   OAUTH_REDIRECT_ALLOW   optional extra allowed redirect URI prefixes, comma separated
//
// Secrets are never logged.
// -----------------------------------------------------------------------------
import type { IncomingMessage, ServerResponse } from "http";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";

export interface AuthConfig {
  password: string;
  signingSecret: string;
  staticToken: string;
  baseUrl: string;
  redirectAllow: string[];
}

export interface Caller { who: string; via: "oauth" | "token"; clientName?: string }

const ACCESS_TTL_S = 60 * 60;            // 1 hour
const REFRESH_TTL_S = 30 * 24 * 60 * 60; // 30 days
const CODE_TTL_S = 5 * 60;
const MAX_LOGIN_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

// Claude's hosted connectors and loopback redirects for desktop/CLI clients.
const DEFAULT_REDIRECT_ALLOW = [
  "https://claude.ai/",
  "https://claude.com/",
  "http://localhost:",
  "http://localhost/",
  "http://127.0.0.1:",
  "http://127.0.0.1/",
];

export function authConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig | { error: string } {
  const password = env.MCP_LOGIN_PASSWORD ?? "";
  const signingSecret = env.OAUTH_SIGNING_SECRET ?? "";
  const staticToken = env.MCP_ACCESS_TOKEN ?? "";
  if (!password || signingSecret.length < 32) {
    if (!staticToken) return { error: "MCP_LOGIN_PASSWORD and OAUTH_SIGNING_SECRET (32+ characters) must be set" };
  }
  const baseUrl = (env.PUBLIC_BASE_URL ?? (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : "http://localhost:3000")).replace(/\/+$/, "");
  const extra = (env.OAUTH_REDIRECT_ALLOW ?? "").split(",").map(s => s.trim()).filter(Boolean);
  return { password, signingSecret, staticToken, baseUrl, redirectAllow: [...DEFAULT_REDIRECT_ALLOW, ...extra] };
}

/** OAuth sign-in is on only when both the password and a strong signing secret are set. */
export function oauthEnabled(cfg: AuthConfig): boolean {
  return !!cfg.password && cfg.signingSecret.length >= 32;
}

// ── signed, stateless tokens ─────────────────────────────────────────────────
const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function sign(cfg: AuthConfig, payload: Record<string, unknown>): string {
  const body = b64u(JSON.stringify(payload));
  const mac = createHmac("sha256", cfg.signingSecret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

function verify<T extends Record<string, unknown>>(cfg: AuthConfig, token: string, typ: string): T | null {
  if (cfg.signingSecret.length < 32 || typeof token !== "string") return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const want = createHmac("sha256", cfg.signingSecret).update(body).digest("base64url");
  if (!same(mac, want)) return null;
  let p: any;
  try { p = JSON.parse(Buffer.from(body, "base64url").toString()); } catch { return null; }
  if (p?.typ !== typ) return null;
  if (typeof p.exp === "number" && p.exp < Math.floor(Date.now() / 1000)) return null;
  return p as T;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const now = () => Math.floor(Date.now() / 1000);

// Codes are single use. Kept in memory for their 5-minute life.
const usedCodes = new Map<string, number>();
function markUsed(jti: string): boolean {
  const t = Date.now();
  for (const [k, exp] of usedCodes) if (exp < t) usedCodes.delete(k);
  if (usedCodes.has(jti)) return false;
  usedCodes.set(jti, t + CODE_TTL_S * 1000);
  return true;
}

// ── login throttling ─────────────────────────────────────────────────────────
const failures = new Map<string, number[]>();
export function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd ?? "").split(",")[0].trim();
  return first || req.socket?.remoteAddress || "unknown";
}
function recentFailures(ip: string): number[] {
  const t = Date.now();
  const hits = (failures.get(ip) ?? []).filter(x => t - x < FAILURE_WINDOW_MS);
  failures.set(ip, hits);
  if (failures.size > 5000) failures.clear();
  return hits;
}

// ── helpers ──────────────────────────────────────────────────────────────────
async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString();
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra });
  res.end(JSON.stringify(body));
}

function oauthError(res: ServerResponse, status: number, error: string, description: string) {
  json(res, status, { error, error_description: description });
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export function redirectAllowed(cfg: AuthConfig, uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))) return false;
  return cfg.redirectAllow.some(p => uri.startsWith(p));
}

function metadata(cfg: AuthConfig) {
  return {
    issuer: cfg.baseUrl,
    authorization_endpoint: `${cfg.baseUrl}/authorize`,
    token_endpoint: `${cfg.baseUrl}/token`,
    registration_endpoint: `${cfg.baseUrl}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["karbon"],
  };
}

function resourceMetadata(cfg: AuthConfig) {
  return {
    resource: `${cfg.baseUrl}/mcp`,
    authorization_servers: [cfg.baseUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: ["karbon"],
    resource_name: "Dream Accounting Karbon",
  };
}

/** The WWW-Authenticate value for a 401 on /mcp, pointing clients at the login. */
export function challenge(cfg: AuthConfig): string {
  return `Bearer resource_metadata="${cfg.baseUrl}/.well-known/oauth-protected-resource"`;
}

// ── /mcp check ───────────────────────────────────────────────────────────────
/** Who is calling /mcp, or null if they aren't signed in. Header only, never the URL. */
export function authenticate(cfg: AuthConfig, req: IncomingMessage): Caller | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ""));
  if (!m) return null;
  const token = m[1];
  if (cfg.staticToken && same(token, cfg.staticToken)) return { who: "fixed token", via: "token" };
  const p = verify<{ sub: string; cn?: string; aud: string }>(cfg, token, "access");
  if (!p || p.aud !== `${cfg.baseUrl}/mcp`) return null;
  return { who: p.sub, via: "oauth", clientName: p.cn };
}

// ── routes ───────────────────────────────────────────────────────────────────
/** Handles the OAuth routes. Returns true if it answered the request. */
export async function routeOAuth(cfg: AuthConfig, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (!oauthEnabled(cfg)) return false;
  const url = new URL(req.url ?? "/", "http://x");
  const path = url.pathname;

  if (req.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
    json(res, 200, resourceMetadata(cfg)); return true;
  }
  if (req.method === "GET" && (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/oauth-authorization-server/mcp" || path === "/.well-known/openid-configuration")) {
    json(res, 200, metadata(cfg)); return true;
  }
  if (path === "/register" && req.method === "POST") { await register(cfg, req, res); return true; }
  if (path === "/authorize" && (req.method === "GET" || req.method === "POST")) { await authorize(cfg, req, res, url); return true; }
  if (path === "/token" && req.method === "POST") { await token(cfg, req, res); return true; }
  return false;
}

// Dynamic client registration (RFC 7591). The client id is the signed
// registration itself, so nothing needs storing.
async function register(cfg: AuthConfig, req: IncomingMessage, res: ServerResponse) {
  let body: any;
  try { body = JSON.parse(await readBody(req)); } catch { return oauthError(res, 400, "invalid_client_metadata", "Body must be JSON"); }
  const uris: unknown = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(u => typeof u === "string")) {
    return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris is required");
  }
  const bad = (uris as string[]).find(u => !redirectAllowed(cfg, u));
  if (bad) return oauthError(res, 400, "invalid_redirect_uri", `Redirect URI not allowed: ${bad}`);
  const name = typeof body.client_name === "string" ? body.client_name.slice(0, 80) : "MCP client";
  const issued = now();
  const clientId = sign(cfg, { typ: "client", ru: uris, cn: name, iat: issued });
  console.log(JSON.stringify({ oauth: "register", client: name, ip: clientIp(req) }));
  json(res, 201, {
    client_id: clientId,
    client_id_issued_at: issued,
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
}

interface AuthParams {
  client_id: string; redirect_uri: string; state: string;
  code_challenge: string; code_challenge_method: string; scope: string; resource: string;
}

function readAuthParams(src: URLSearchParams): AuthParams {
  const g = (k: string) => src.get(k) ?? "";
  return {
    client_id: g("client_id"), redirect_uri: g("redirect_uri"), state: g("state"),
    code_challenge: g("code_challenge"), code_challenge_method: g("code_challenge_method") || "S256",
    scope: g("scope"), resource: g("resource"),
  };
}

async function authorize(cfg: AuthConfig, req: IncomingMessage, res: ServerResponse, url: URL) {
  const isPost = req.method === "POST";
  let form = url.searchParams;
  if (isPost) {
    try { form = new URLSearchParams(await readBody(req)); } catch { res.writeHead(400); res.end("Bad request"); return; }
  }
  const p = readAuthParams(form);
  const client = verify<{ ru: string[]; cn: string }>(cfg, p.client_id, "client");
  // Errors before the redirect URI is trusted are shown, never redirected.
  if (!client) return page(res, 400, "This connector isn't registered. Remove it in Claude and add it again.");
  if (!client.ru.includes(p.redirect_uri)) return page(res, 400, "The redirect address doesn't match this connector's registration.");

  const back = (params: Record<string, string>) => {
    const u = new URL(p.redirect_uri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (p.state) u.searchParams.set("state", p.state);
    res.writeHead(302, { Location: u.toString(), "Cache-Control": "no-store" });
    res.end();
  };
  if ((url.searchParams.get("response_type") ?? form.get("response_type") ?? "code") !== "code") return back({ error: "unsupported_response_type" });
  if (!p.code_challenge || p.code_challenge_method !== "S256") return back({ error: "invalid_request", error_description: "PKCE S256 is required" });

  if (!isPost) return loginPage(res, p, client.cn, "");

  if (form.get("action") === "deny") return back({ error: "access_denied" });

  const ip = clientIp(req);
  if (recentFailures(ip).length >= MAX_LOGIN_FAILURES) return loginPage(res, p, client.cn, "Too many wrong attempts. Wait fifteen minutes and try again.", 429);
  const who = (form.get("who") ?? "").trim().slice(0, 60);
  const password = form.get("password") ?? "";
  if (!who) return loginPage(res, p, client.cn, "Enter your name.");
  if (!cfg.password || !same(password, cfg.password)) {
    recentFailures(ip).push(Date.now());
    console.log(JSON.stringify({ oauth: "login-failed", who, ip, client: client.cn }));
    return loginPage(res, p, client.cn, "That password isn't right.", 401);
  }
  const code = sign(cfg, {
    typ: "code", jti: randomBytes(12).toString("base64url"), sub: who, cid: hashId(p.client_id), cn: client.cn,
    ru: p.redirect_uri, cc: p.code_challenge, exp: now() + CODE_TTL_S,
  });
  console.log(JSON.stringify({ oauth: "login", who, ip, client: client.cn }));
  back({ code });
}

const hashId = (s: string) => createHash("sha256").update(s).digest("base64url").slice(0, 22);

async function token(cfg: AuthConfig, req: IncomingMessage, res: ServerResponse) {
  let form: URLSearchParams;
  try {
    const raw = await readBody(req);
    const ct = String(req.headers["content-type"] ?? "");
    form = ct.includes("application/json") ? new URLSearchParams(JSON.parse(raw)) : new URLSearchParams(raw);
  } catch { return oauthError(res, 400, "invalid_request", "Unreadable body"); }

  const grant = form.get("grant_type");
  const clientId = form.get("client_id") ?? "";
  if (!verify(cfg, clientId, "client")) return oauthError(res, 401, "invalid_client", "Unknown client");

  let sub: string, cn: string | undefined;
  if (grant === "authorization_code") {
    const c = verify<{ jti: string; sub: string; cid: string; cn: string; ru: string; cc: string }>(cfg, form.get("code") ?? "", "code");
    if (!c || c.cid !== hashId(clientId)) return oauthError(res, 400, "invalid_grant", "Code is invalid or expired");
    if ((form.get("redirect_uri") ?? c.ru) !== c.ru) return oauthError(res, 400, "invalid_grant", "redirect_uri mismatch");
    const verifier = form.get("code_verifier") ?? "";
    if (!verifier || createHash("sha256").update(verifier).digest("base64url") !== c.cc) return oauthError(res, 400, "invalid_grant", "PKCE check failed");
    if (!markUsed(c.jti)) return oauthError(res, 400, "invalid_grant", "Code already used");
    sub = c.sub; cn = c.cn;
  } else if (grant === "refresh_token") {
    const r = verify<{ sub: string; cid: string; cn: string }>(cfg, form.get("refresh_token") ?? "", "refresh");
    if (!r || r.cid !== hashId(clientId)) return oauthError(res, 400, "invalid_grant", "Refresh token is invalid or expired");
    sub = r.sub; cn = r.cn;
  } else {
    return oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token");
  }

  const t = now();
  const access = sign(cfg, { typ: "access", sub, cn, aud: `${cfg.baseUrl}/mcp`, iat: t, exp: t + ACCESS_TTL_S });
  const refresh = sign(cfg, { typ: "refresh", sub, cn, cid: hashId(clientId), iat: t, exp: t + REFRESH_TTL_S, n: randomBytes(6).toString("base64url") });
  json(res, 200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "karbon" });
}

// ── pages ────────────────────────────────────────────────────────────────────
const STYLE = `
:root{--bg:#f4f7f6;--card:#fff;--ink:#1d2b2a;--muted:#5b6b69;--teal:#0f6e6a;--line:#d6e0de;--err:#a32020}
@media (prefers-color-scheme:dark){:root{--bg:#121a19;--card:#1b2625;--ink:#e6eeec;--muted:#9fb0ad;--teal:#4fb3ac;--line:#2c3b39;--err:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 Arial,Helvetica,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px;max-width:380px;width:100%}
h1{font-size:20px;margin:0 0 4px}p{color:var(--muted);margin:0 0 18px;font-size:14px}
label{display:block;font-size:14px;margin:12px 0 4px}input{width:100%;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font-size:16px}
.row{display:flex;gap:8px;margin-top:20px}button{flex:1;padding:10px;border-radius:8px;border:1px solid var(--teal);font-size:15px;cursor:pointer}
.go{background:var(--teal);color:#fff}.no{background:transparent;color:var(--teal)}.err{color:var(--err);font-size:14px;margin-top:12px}`;

function page(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Karbon connector</title><style>${STYLE}</style></head><body><div class="card"><h1>Karbon connector</h1><p>${esc(message)}</p></div></body></html>`);
}

function loginPage(res: ServerResponse, p: AuthParams, clientName: string, error: string, status = 200) {
  const hidden = (Object.entries(p) as [string, string][])
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("") + `<input type="hidden" name="response_type" value="code">`;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*",
  });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Karbon sign in</title><style>${STYLE}</style></head><body>
<form class="card" method="post" action="/authorize">
<h1>Dream Accounting · Karbon</h1>
<p>${esc(clientName)} wants access to Dream's Karbon data.</p>
${hidden}
<label for="who">Your name</label><input id="who" name="who" autocomplete="name" required>
<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required>
${error ? `<div class="err">${esc(error)}</div>` : ""}
<div class="row"><button class="no" name="action" value="deny" formnovalidate>Cancel</button><button class="go" name="action" value="allow">Allow</button></div>
</form></body></html>`);
}
