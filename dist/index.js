import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import http from "http";
import { randomUUID } from "crypto";
import { createServer } from "./server.js";
import { startUploadWatch, watchConfigFromEnv } from "./uploadWatch.js";
import { startMentionWatch, mentionConfigFromEnv } from "./mentionWatch.js";
import { authConfigFromEnv, authenticate, challenge, clientIp, routeOAuth } from "./oauth.js";
// Login for /mcp (see src/oauth.ts). If the secrets aren't set, /mcp refuses
// everything rather than running open.
const authConfig = authConfigFromEnv();
const authReady = !("error" in authConfig);
if (!authReady)
    console.error(`MCP auth NOT configured, /mcp is closed: ${authConfig.error}`);
// Dream Claude @mentions in Karbon: off unless MENTION_WATCH_ENABLED=true (see src/mentionWatch.ts).
const mentionConfig = mentionConfigFromEnv();
const mentionWatch = mentionConfig ? startMentionWatch(mentionConfig) : null;
// Tools live in src/server.ts; the Karbon client (auth, retries, paging,
// write verification) in src/karbon.ts. This file is only the HTTP transport.
const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3000;
const sessions = new Map();
// Close sessions idle for 2 hours, so they don't pile up in memory.
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) {
        if (s.lastSeen < cutoff) {
            sessions.delete(id);
            s.transport.close().catch(() => { });
        }
    }
}, 10 * 60 * 1000).unref();
/** One log line per tool call: who, which tool, from where. Never arguments or tokens. */
function logToolCalls(parsed, caller, req) {
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
        const msg = m;
        if (msg?.method === "tools/call") {
            console.log(JSON.stringify({
                mcp: "tool", tool: String(msg.params?.name ?? "?"), who: caller.who, via: caller.via,
                client: caller.clientName, ip: clientIp(req), ua: String(req.headers["user-agent"] ?? "").slice(0, 80),
            }));
        }
        else if (msg?.method === "initialize") {
            console.log(JSON.stringify({ mcp: "connect", who: caller.who, via: caller.via, client: caller.clientName, ip: clientIp(req) }));
        }
    }
}
const httpServer = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
    if (req.method === "OPTIONS") {
        res.writeHead(200);
        res.end();
        return;
    }
    if (req.url === "/health") {
        res.writeHead(200);
        res.end("OK");
        return;
    }
    if (mentionWatch && await mentionWatch.route(req, res))
        return;
    if (authReady && await routeOAuth(authConfig, req, res))
        return;
    if (req.url === "/mcp" || req.url?.startsWith("/mcp?")) {
        if (!authReady) {
            res.writeHead(503, { "Content-Type": "text/plain" });
            res.end("Login is not configured on this server.");
            return;
        }
        const caller = authenticate(authConfig, req);
        if (!caller) {
            res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": challenge(authConfig) });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Sign in required" } }));
            return;
        }
        const sessionId = req.headers["mcp-session-id"];
        // A session belongs to whoever opened it.
        const owned = (id) => {
            const s = id ? sessions.get(id) : undefined;
            if (s && s.who !== caller.who)
                return undefined;
            if (s)
                s.lastSeen = Date.now();
            return s;
        };
        if (req.method === "POST") {
            const chunks = [];
            await new Promise(r => { req.on("data", c => chunks.push(c)); req.on("end", r); });
            let parsed;
            try {
                parsed = JSON.parse(Buffer.concat(chunks).toString());
            }
            catch {
                res.writeHead(400);
                res.end("Bad JSON");
                return;
            }
            logToolCalls(parsed, caller, req);
            let session = owned(sessionId);
            if (!session && isInitializeRequest(parsed)) {
                const transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: () => randomUUID(),
                    onsessioninitialized: (id) => { sessions.set(id, { transport, server: srv, who: caller.who, lastSeen: Date.now() }); },
                });
                const srv = createServer();
                await srv.connect(transport);
                session = { transport, server: srv, who: caller.who, lastSeen: Date.now() };
                await transport.handleRequest(req, res, parsed);
                return;
            }
            if (!session) {
                res.writeHead(400);
                res.end("No session");
                return;
            }
            await session.transport.handleRequest(req, res, parsed);
            return;
        }
        if (req.method === "GET") {
            const s = owned(sessionId);
            if (!s) {
                res.writeHead(400);
                res.end("No session");
                return;
            }
            await s.transport.handleRequest(req, res);
            return;
        }
        if (req.method === "DELETE") {
            const s = owned(sessionId);
            if (s && sessionId) {
                sessions.delete(sessionId);
                s.transport.close().catch(() => { });
            }
            res.writeHead(200);
            res.end();
            return;
        }
    }
    res.writeHead(404);
    res.end("Not found");
});
httpServer.listen(PORT, () => {
    console.log(`Karbon MCP server running on port ${PORT}`);
    if (authReady) {
        const c = authConfig;
        const modes = [c.password && c.signingSecret.length >= 32 ? "OAuth sign-in" : "", c.staticToken ? "fixed header token" : ""].filter(Boolean);
        console.log(`MCP auth: ${modes.join(" + ")} (issuer ${c.baseUrl})`);
    }
});
// Client portal upload watch: off unless UPLOAD_WATCH_ENABLED=true (see README).
const watchConfig = watchConfigFromEnv();
if (watchConfig)
    startUploadWatch(watchConfig);
// Railway sends SIGTERM when it replaces a deployment. Exit 0 so that isn't
// reported as a crash (it emailed "Deployment crashed" on every deploy once the
// volume meant the old container is stopped before the new one starts).
for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
        console.log(`${sig} received, shutting down`);
        httpServer.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3_000).unref();
    });
}
