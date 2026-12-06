// Request volume (Karbon asked for < 50k requests/day): shared limiter, 429
// cooldown and backoff, per-source daily counter, and the 24-hour cache.
// Karbon is mocked by replacing fetch. Run: npm test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";
import {
  clientConfig, kget, ksend, karbonRequest, KarbonError, clearKarbonCache, getTenantSettings,
  withKarbonSource, karbonRequestStats, recordKarbonRequest, resetKarbonRequestStats, flushKarbonRequestStats,
  rateLimitDelayMs, backoffDelayMs, sydneyDay,
} from "../dist/karbon.js";

const logs = [];
console.log = (line) => { logs.push(String(line)); };

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

let handler, calls;
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const rec = { method: opts.method ?? "GET", path: decodeURIComponent(u.pathname).replace(/^\/v3/i, ""), url: u, at: Date.now() };
  calls.push(rec);
  return handler(rec, opts);
};

const realSleep = clientConfig.sleep;
beforeEach(() => {
  calls = [];
  logs.length = 0;
  handler = () => json({ value: [] });
  clientConfig.sleep = async () => {};
  clientConfig.spacingSleep = async () => {};
  clientConfig.minIntervalMs = 0;
  clientConfig.cacheTtlMs = 24 * 3_600_000;
  clientConfig.random = () => 0;
  clearKarbonCache();
  resetKarbonRequestStats(null);
});

// ── Limiter ──────────────────────────────────────────────────────────────────

test("never more than 3 requests in flight", async () => {
  let active = 0, peak = 0;
  handler = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 10));
    active--;
    return json({ value: [] });
  };
  await Promise.all(Array.from({ length: 10 }, (_, i) => kget(`/Contacts/C${i}`)));
  assert.equal(calls.length, 10);
  assert.equal(peak, 3);
});

test("requests start at least minIntervalMs apart", async () => {
  clientConfig.minIntervalMs = 1000;
  const waits = [];
  clientConfig.spacingSleep = async (ms) => { waits.push(ms); };
  await Promise.all(Array.from({ length: 4 }, (_, i) => kget(`/Contacts/S${i}`)));
  // Started together: the 2nd, 3rd and 4th wait about 1, 2 and 3 intervals.
  assert.equal(waits.length, 3);
  waits.forEach((w, i) => assert.ok(Math.abs(w - 1000 * (i + 1)) < 100, `waits ${waits.join(", ")}`));
});

// ── 429 ──────────────────────────────────────────────────────────────────────

test("429 delay: the longer of the message and Retry-After; null when neither", () => {
  assert.equal(rateLimitDelayMs("Try again in 10 seconds.", null), 10_000);
  assert.equal(rateLimitDelayMs("Try again in 10 seconds.", "30"), 30_000);
  assert.equal(rateLimitDelayMs("slow down", "3"), 3_000);
  assert.equal(rateLimitDelayMs("slow down", null), null);
  const now = Date.parse("2026-12-05T00:00:00Z");
  assert.equal(rateLimitDelayMs("slow down", "Sat, 05 Dec 2026 00:00:20 GMT", now), 20_000);
});

test("backoff is 2s, 4s, 8s, 16s plus up to 25% jitter", () => {
  assert.deepEqual([1, 2, 3, 4].map(n => backoffDelayMs(n, () => 0)), [2000, 4000, 8000, 16000]);
  assert.equal(backoffDelayMs(1, () => 1), 2500);
});

test("429 with no delay given: backs off 4 times, then throws", async () => {
  const sleeps = [];
  clientConfig.sleep = async (ms) => { sleeps.push(ms); };
  handler = () => json({ message: "slow down" }, 429);
  await assert.rejects(kget("/Contacts/X"), (e) => e instanceof KarbonError && e.status === 429);
  assert.equal(calls.length, 5, "1 try + 4 retries");
  assert.deepEqual(sleeps, [2000, 4000, 8000, 16000]);
});

test("while a 429 wait runs, other requests hold off (global cooldown)", async () => {
  let release;
  const sleeps = [];
  clientConfig.sleep = (ms) => { sleeps.push(ms); return new Promise(r => { release = r; }); };
  let first = true;
  handler = (rec) => {
    if (rec.path === "/Contacts/A" && first) { first = false; return json({ message: "Rate limit is exceeded. Try again in 10 seconds." }, 429); }
    return json({ ok: rec.path });
  };
  const a = kget("/Contacts/A");
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(sleeps, [10_000]);
  const b = kget("/Contacts/B");
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(calls.map(c => c.path), ["/Contacts/A"], "B waits for the cooldown");
  release();
  assert.deepEqual(await Promise.all([a, b]), [{ ok: "/Contacts/A" }, { ok: "/Contacts/B" }]);
  assert.equal(calls.length, 3);
  clientConfig.sleep = realSleep;
});

// ── Counter ──────────────────────────────────────────────────────────────────

test("every request, retries included, is counted under its source", async () => {
  let n = 0;
  handler = () => (n++ === 0 ? json({ message: "Try again in 1 seconds" }, 429) : json({}));
  await withKarbonSource("upload-watch", () => kget("/FileList/Contact?EntityKey=C1"));
  await kget("/Contacts/C1");
  await withKarbonSource("mention-watch", async () => { await kget("/Notes/N1"); await kget("/Notes/N2"); });
  const { today } = karbonRequestStats();
  assert.equal(today.day, sydneyDay());
  assert.deepEqual(today.bySource, { "upload-watch": 2, other: 1, "mention-watch": 2 });
  assert.equal(today.total, 5);
});

test("source tags survive concurrent work", async () => {
  handler = async () => { await new Promise(r => setTimeout(r, 5)); return json({}); };
  await Promise.all([
    withKarbonSource("a", () => Promise.all([kget("/Contacts/1"), kget("/Contacts/2")])),
    withKarbonSource("b", () => kget("/Contacts/3")),
  ]);
  assert.deepEqual(karbonRequestStats().today.bySource, { a: 2, b: 1 });
});

test("day rollover (Sydney time) logs the finished day's final total", () => {
  recordKarbonRequest("upload-watch", new Date("2026-12-07T12:00:00Z")); // 23:00 Mon Sydney
  recordKarbonRequest("tool:list_work", new Date("2026-12-07T12:30:00Z"));
  assert.equal(logs.length, 0);
  recordKarbonRequest("upload-watch", new Date("2026-12-07T13:05:00Z")); // 00:05 Tue Sydney
  const line = JSON.parse(logs.find(l => l.includes("karbonRequests")));
  assert.deepEqual(line, { karbonRequests: { day: "2026-12-07", total: 2, bySource: { "upload-watch": 1, "tool:list_work": 1 }, final: true } });
  const s = karbonRequestStats(new Date("2026-12-07T13:10:00Z"));
  assert.equal(s.today.day, "2026-12-08");
  assert.equal(s.today.total, 1);
  assert.deepEqual(s.days.map(d => d.day), ["2026-12-08", "2026-12-07"]);
});

test("counts are saved to the stats file and reloaded (a redeploy doesn't reset them); 60 days kept", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kstats-")), "karbon-requests.json");
  resetKarbonRequestStats(file);
  for (let i = 0; i < 65; i++) recordKarbonRequest("other", new Date(Date.UTC(2026, 9, 1 + i, 2)));
  recordKarbonRequest("upload-watch", new Date(Date.UTC(2026, 9, 65, 3)));
  flushKarbonRequestStats();
  resetKarbonRequestStats(file);
  const s = karbonRequestStats(new Date(Date.UTC(2026, 9, 65, 3)));
  assert.equal(s.days.length, 60);
  assert.deepEqual(s.today.bySource, { other: 1, "upload-watch": 1 });
  assert.ok(!logs.some(l => /tok|AccessKey/i.test(l)), "no secrets logged");
});

// ── Cache ────────────────────────────────────────────────────────────────────

test("users, work templates, tenant settings and custom field definitions are cached", async () => {
  for (const p of ["/Users", "/Users/U1", "/WorkTemplates?$top=10", "/TenantSettings", "/CustomFields"]) { await kget(p); await kget(p); }
  assert.equal(calls.length, 5);
  await kget("/CustomFieldValues/C1");
  await kget("/CustomFieldValues/C1");
  await kget("/Contacts/C1");
  await kget("/Contacts/C1");
  assert.equal(calls.length, 9, "values and contacts aren't cached");
});

test("a cached body can't be changed by the caller", async () => {
  handler = () => json({ value: [{ Id: "U1" }] });
  const a = await kget("/Users");
  a.value.push({ Id: "junk" });
  assert.deepEqual(await kget("/Users"), { value: [{ Id: "U1" }] });
});

test("a write to a collection clears its cache; other collections stay cached", async () => {
  await kget("/CustomFields");
  await kget("/Users");
  await ksend("POST", "/CustomFields", { Name: "x" });
  await kget("/CustomFields");
  await kget("/Users");
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ["GET /CustomFields", "GET /Users", "POST /CustomFields", "GET /CustomFields"]);
});

test("cache expires after the TTL, refresh and clearKarbonCache re-read, errors aren't cached", async () => {
  await getTenantSettings();
  await getTenantSettings();
  await getTenantSettings(true);
  assert.equal(calls.length, 2);
  clearKarbonCache("Users");
  handler = () => json({ message: "boom" }, 404);
  await assert.rejects(kget("/Users/U9"));
  handler = () => json({ Id: "U9" });
  assert.deepEqual(await kget("/Users/U9"), { Id: "U9" });
  clientConfig.cacheTtlMs = 0;
  await kget("/Users/U9");
  assert.equal(calls.length, 5);
});

// ── Tools ────────────────────────────────────────────────────────────────────

async function connect() {
  const server = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
}

test("tool calls are counted as tool:<name>, and list_users uses the cache unless refresh", async () => {
  handler = () => json({ value: [{ Id: "U1" }] });
  const call = await connect();
  await call("list_users");
  await call("list_users");
  assert.equal(calls.length, 1);
  await call("list_users", { refresh: true });
  assert.equal(calls.length, 2);
  await call("get_contact", { contactKey: "C1" });
  assert.deepEqual(karbonRequestStats().today.bySource, { "tool:list_users": 2, "tool:get_contact": 1 });
});

test("get_work_summary leaves Completed out unless includeCompleted", async () => {
  handler = () => json({ "@odata.count": 0, value: [] });
  const call = await connect();
  const r = await call("get_work_summary");
  assert.deepEqual(Object.keys(r), ["Planned", "Ready To Start", "In Progress", "Waiting"]);
  assert.ok(!calls.some(c => (c.url.searchParams.get("$filter") ?? "").includes("Completed")));
  const all = await call("get_work_summary", { includeCompleted: true });
  assert.ok("Completed" in all);
});
