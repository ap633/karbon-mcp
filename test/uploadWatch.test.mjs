// Client portal upload watch: scanning FileList for new shared files, the alert
// email, and the watermark/dedupe state between runs. Karbon and Graph are
// mocked by replacing fetch.
// Run: npm test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { scanUploads, runUploadWatch, alertEmail, watchConfigFromEnv, clearClientListCache, setClientListFile, clientsFor, runIsDue, inWindow, parseDays, parseHours, clientListFileFor } from "../dist/uploadWatch.js";
import { clientConfig } from "../dist/karbon.js";

clientConfig.sleep = async () => {};
clientConfig.minIntervalMs = 0; // spacing and caching are covered in test/volume.test.mjs
clientConfig.cacheTtlMs = 0;
console.log = () => {};

const API = "https://api.karbonhq.com/v3";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const baseContacts = [{ ContactKey: "C1", FullName: "Jane Smith" }, { ContactKey: "C2", FullName: "Bob Jones" }];
const orgs = [{ OrganizationKey: "O1", FullName: "Smith Pty Ltd" }];
let contacts, files, log, mail;

// Pages by $top/$skip and, like the live Contacts list, sends no @odata.nextLink.
const pageNoLink = (rows, u) => {
  const top = Number(u.searchParams.get("$top") ?? 100), skip = Number(u.searchParams.get("$skip") ?? 0);
  return json({ value: rows.slice(skip, skip + top) });
};

const file = (key, date, extra = {}) => ({ FileContextKey: key, FileName: `${key}.pdf`, FileSize: 20480, MimeType: "application/pdf", Source: "Contact", DateCreated: date, IsShared: true, IsArchived: false, ...extra });

beforeEach(() => {
  log = [];
  mail = [];
  contacts = baseContacts;
  files = { C1: [], C2: [], O1: [] };
  setClientListFile(null);
  clearClientListCache();
});

globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.hostname === "login.microsoftonline.com") return json({ access_token: "tok" });
  if (u.hostname === "graph.microsoft.com") { mail.push({ url: u, body: JSON.parse(opts.body) }); return new Response(null, { status: 202 }); }
  const p = decodeURIComponent(u.pathname).replace(/^\/v3/i, "");
  log.push(u);
  if (p === "/Contacts") return pageNoLink(contacts, u);
  if (p === "/Organizations") return pageNoLink(orgs, u);
  const m = p.match(/^\/FileList\/(Contact|Organization)$/);
  if (m) {
    const key = u.searchParams.get("EntityKey");
    const filter = u.searchParams.get("$filter") ?? "";
    let rows = files[key].filter(f => f.IsShared && !f.IsArchived);
    const src = filter.match(/Source eq '(\w+)'/);
    if (src) rows = rows.filter(f => f.Source === src[1]);
    rows = [...rows].sort((a, b) => b.DateCreated.localeCompare(a.DateCreated));
    const top = Number(u.searchParams.get("$top")), skip = Number(u.searchParams.get("$skip") ?? 0);
    return json({ EntityKey: key, EntityType: m[1], TotalCount: rows.length, Attachments: rows.slice(skip, skip + top) });
  }
  return json({ message: "not mocked" }, 404);
};

test("scan finds only shared files newer than since, and leaves out work-item files", async () => {
  files.C1 = [file("new1", "2026-10-30T02:00:00Z"), file("old1", "2026-10-29T00:00:00Z"), file("wi", "2026-10-30T03:00:00Z", { Source: "WorkItem" })];
  files.O1 = [file("orgnew", "2026-10-30T01:00:00Z", { Source: "Organization" })];
  const r = await scanUploads({ since: new Date("2026-10-30T00:00:00Z") });
  assert.deepEqual(r.uploads.map(u => u.fileKey), ["orgnew", "new1"]);
  assert.equal(r.uploads[1].entityName, "Jane Smith");
  assert.deepEqual(r.scanned, { Contact: 2, Organization: 1 });
  const fl = log.find(u => u.pathname.endsWith("/FileList/Contact"));
  assert.equal(fl.searchParams.get("$filter"), "IsShared eq true and IsArchived eq false and Source eq 'Contact'");
});

test("includeWorkItemFiles drops the Source filter", async () => {
  files.C1 = [file("wi", "2026-10-30T03:00:00Z", { Source: "WorkItem" })];
  const r = await scanUploads({ since: new Date("2026-10-30T00:00:00Z"), kinds: ["Contact"], includeWorkItemFiles: true });
  assert.deepEqual(r.uploads.map(u => u.fileKey), ["wi"]);
});

test("scan pages past 20 files when they are all new", async () => {
  files.C2 = Array.from({ length: 45 }, (_, i) => file(`f${i}`, new Date(Date.UTC(2026, 9, 30, 1, i)).toISOString()));
  const r = await scanUploads({ since: new Date("2026-10-30T00:00:00Z"), kinds: ["Contact"] });
  assert.equal(r.uploads.length, 45);
});

test("scans every client when Karbon sends no nextLink (live: first run stopped at 100)", async () => {
  contacts = Array.from({ length: 250 }, (_, i) => ({ ContactKey: `K${i}`, FullName: `Client ${i}` }));
  for (const c of contacts) files[c.ContactKey] = [];
  files.K249 = [file("last", "2026-10-30T02:00:00Z")];
  const r = await scanUploads({ since: new Date("2026-10-30T00:00:00Z"), kinds: ["Contact"], contactType: "Client" });
  assert.equal(r.scanned.Contact, 250);
  assert.deepEqual(r.uploads.map(u => u.fileKey), ["last"]);
  const listCalls = log.filter(u => u.pathname.endsWith("/Contacts"));
  assert.deepEqual(listCalls.map(u => u.searchParams.get("$skip")), [null, "100", "200"]);
  assert.ok(listCalls.every(u => u.searchParams.get("$filter") === "ContactType eq 'Client'"), "filter kept on every page");
});

test("contactType filters the client list on Karbon's side", async () => {
  await scanUploads({ since: new Date(), kinds: ["Contact"], contactType: "Client" });
  assert.equal(log.find(u => u.pathname.endsWith("/Contacts")).searchParams.get("$filter"), "ContactType eq 'Client'");
});

test("email groups files by client and links when a URL template is set", () => {
  const { subject, html } = alertEmail([
    { kind: "Contact", entityKey: "C1", entityName: "Jane <Smith>", fileKey: "a", fileName: "a.pdf", fileSize: 20480, mimeType: null, source: "Contact", dateCreated: "2026-10-30T01:00:00Z" },
    { kind: "Contact", entityKey: "C1", entityName: "Jane <Smith>", fileKey: "b", fileName: "b.pdf", fileSize: 3_145_728, mimeType: null, source: "Contact", dateCreated: "2026-10-30T02:00:00Z" },
  ], { Contact: "https://app.example/contacts/{key}" });
  assert.equal(subject, "Client portal: 2 new files from Jane <Smith>");
  assert.match(html, /href="https:\/\/app.example\/contacts\/C1">Jane &lt;Smith&gt;<\/a>/);
  assert.match(html, /3\.0 MB/);
});

function cfg(stateFile) {
  return {
    stateFile, intervalMinutes: 30, initialLookbackMinutes: 60, links: {},
    mail: { tenantId: "t", clientId: "c", clientSecret: "s", from: "info@dreamaccounting.com.au", to: ["info@dreamaccounting.com.au"] },
  };
}
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "uw-")), "state.json");

test("first run looks back initialLookbackMinutes, emails once, and does not repeat on the next run", async () => {
  const stateFile = tmpState();
  files.C1 = [file("recent", "2026-10-30T09:40:00Z"), file("tooOld", "2026-10-30T07:00:00Z")];
  const r1 = await runUploadWatch(cfg(stateFile), { now: () => new Date("2026-10-30T10:00:00Z") });
  assert.deepEqual(r1.newUploads.map(u => u.fileKey), ["recent"]);
  assert.equal(mail.length, 1);
  assert.equal(mail[0].url.pathname, "/v1.0/users/info%40dreamaccounting.com.au/sendMail");
  assert.equal(mail[0].body.message.toRecipients[0].emailAddress.address, "info@dreamaccounting.com.au");

  // Next run: "recent" is inside the overlap window but already alerted; a new file is.
  files.C2 = [file("later", "2026-10-30T10:10:00Z")];
  const r2 = await runUploadWatch(cfg(stateFile), { now: () => new Date("2026-10-30T10:30:00Z") });
  assert.deepEqual(r2.newUploads.map(u => u.fileKey), ["later"]);
  assert.equal(mail.length, 2);

  const r3 = await runUploadWatch(cfg(stateFile), { now: () => new Date("2026-10-30T11:00:00Z") });
  assert.equal(r3.newUploads.length, 0);
  assert.equal(mail.length, 2, "nothing new, no email");
});

test("a failed send leaves the watermark alone so the next run retries", async () => {
  const stateFile = tmpState();
  files.C1 = [file("x", "2026-10-30T09:50:00Z")];
  await assert.rejects(runUploadWatch(cfg(stateFile), { now: () => new Date("2026-10-30T10:00:00Z"), send: async () => { throw new Error("graph down"); } }));
  assert.equal(fs.existsSync(stateFile), false);
  const r = await runUploadWatch(cfg(stateFile), { now: () => new Date("2026-10-30T10:30:00Z") });
  assert.deepEqual(r.newUploads.map(u => u.fileKey), ["x"]);
});

test("config is off unless enabled, and needs the Graph settings", () => {
  assert.equal(watchConfigFromEnv({}), null);
  assert.equal(watchConfigFromEnv({ UPLOAD_WATCH_ENABLED: "true" }), null);
  const c = watchConfigFromEnv({ UPLOAD_WATCH_ENABLED: "true", GRAPH_TENANT_ID: "t", GRAPH_CLIENT_ID: "c", GRAPH_CLIENT_SECRET: "s", UPLOAD_ALERT_FROM: "info@dreamaccounting.com.au" });
  assert.deepEqual(c.mail.to, ["info@dreamaccounting.com.au"]);
  assert.equal(c.intervalMinutes, 60, "default hourly");
  assert.equal(c.contactType, "Client", "only clients by default");
  assert.deepEqual(c.days, [1, 2, 3, 4, 5]);
  assert.deepEqual(c.hours, { from: 7, to: 19 });
});

// ── Request volume: schedule, contact type, cached client list ──────────────

const env = (extra = {}) => ({ UPLOAD_WATCH_ENABLED: "true", GRAPH_TENANT_ID: "t", GRAPH_CLIENT_ID: "c", GRAPH_CLIENT_SECRET: "s", UPLOAD_ALERT_FROM: "info@dreamaccounting.com.au", ...extra });

test("interval below 60 minutes is raised to 60; 'all' restores every contact type", () => {
  assert.equal(watchConfigFromEnv(env({ UPLOAD_WATCH_INTERVAL_MINUTES: "30" })).intervalMinutes, 60);
  assert.equal(watchConfigFromEnv(env({ UPLOAD_WATCH_INTERVAL_MINUTES: "120" })).intervalMinutes, 120);
  assert.equal(watchConfigFromEnv(env({ UPLOAD_WATCH_CONTACT_TYPE: "all" })).contactType, undefined);
  assert.equal(watchConfigFromEnv(env({ UPLOAD_WATCH_CONTACT_TYPE: "Prospect" })).contactType, "Prospect");
  const c = watchConfigFromEnv(env({ UPLOAD_WATCH_DAYS: "Mon,Wed,Sat-Sun", UPLOAD_WATCH_HOURS: "8-17" }));
  assert.deepEqual(c.days, [0, 1, 3, 6]);
  assert.deepEqual(c.hours, { from: 8, to: 17 });
  assert.equal(watchConfigFromEnv(env({ UPLOAD_WATCH_HOURS: "nonsense" })), null, "bad window: not started");
});

test("parseDays and parseHours", () => {
  assert.deepEqual(parseDays(undefined), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDays("all"), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseDays("Fri-Mon"), [0, 1, 5, 6]);
  assert.throws(() => parseDays("Funday"));
  assert.deepEqual(parseHours("all"), { from: 0, to: 23 });
  assert.throws(() => parseHours("19-7"));
});

test("window is Sydney time, Mon–Fri 7:00–19:59 by default", () => {
  const w = { days: [1, 2, 3, 4, 5], hours: { from: 7, to: 19 } };
  // Sydney is UTC+11 in December.
  assert.equal(inWindow(w, new Date("2026-12-07T20:00:00Z")), true, "Tue 7:00 Sydney");
  assert.equal(inWindow(w, new Date("2026-12-07T19:59:00Z")), false, "Tue 6:59 Sydney");
  assert.equal(inWindow(w, new Date("2026-12-08T08:59:00Z")), true, "Tue 19:59 Sydney");
  assert.equal(inWindow(w, new Date("2026-12-08T09:00:00Z")), false, "Tue 20:00 Sydney");
  assert.equal(inWindow(w, new Date("2026-12-05T23:00:00Z")), false, "Sun 10:00 Sydney");
});

test("a run is due only in the window and an interval after the last one (so redeploys don't add scans)", () => {
  const c = { days: [1, 2, 3, 4, 5], hours: { from: 7, to: 19 }, intervalMinutes: 60 };
  const now = new Date("2026-12-08T00:00:00Z"); // Tue 11:00 Sydney
  assert.equal(runIsDue(c, null, now), true, "never run");
  assert.equal(runIsDue(c, now.getTime() - 20 * 60_000, now), false, "ran 20 min ago (e.g. before a redeploy)");
  assert.equal(runIsDue(c, now.getTime() - 60 * 60_000, now), true);
  assert.equal(runIsDue(c, now.getTime() - 59 * 60_000, now), true, "5-minute ticks: a little slack");
  assert.equal(runIsDue(c, null, new Date("2026-12-05T23:00:00Z")), false, "Sunday");
  // 13 hourly runs fit in a 7–19 window.
  let runs = 0, last = null;
  for (let t = Date.parse("2026-12-07T13:00:00Z"); t < Date.parse("2026-12-08T13:00:00Z"); t += 5 * 60_000) {
    if (runIsDue(c, last, new Date(t))) { runs++; last = t; }
  }
  assert.equal(runs, 13);
});

test("client list is read once and reused for 24 hours, by the watch and the tool alike", async () => {
  const t0 = new Date("2026-12-08T00:00:00Z");
  await scanUploads({ since: t0, kinds: ["Contact"], contactType: "Client", now: t0 });
  await scanUploads({ since: t0, kinds: ["Contact"], contactType: "Client", now: new Date(t0.getTime() + 23 * 3_600_000) });
  const lists = () => log.filter(u => u.pathname.endsWith("/Contacts")).length;
  assert.equal(lists(), 1, "second scan used the cached list");
  assert.equal(log.filter(u => u.pathname.endsWith("/FileList/Contact")).length, 4, "FileList still read for each client each run");
  await scanUploads({ since: t0, kinds: ["Contact"], contactType: "Client", now: new Date(t0.getTime() + 25 * 3_600_000) });
  assert.equal(lists(), 2, "re-read after 24 hours");
  await scanUploads({ since: t0, kinds: ["Contact"], contactType: "Client", refreshClients: true, now: new Date(t0.getTime() + 25 * 3_600_000) });
  assert.equal(lists(), 3, "refresh re-reads");
  await scanUploads({ since: t0, kinds: ["Contact"], now: new Date(t0.getTime() + 25 * 3_600_000) });
  assert.equal(lists(), 4, "a different contact type is its own list");
});

test("cached client list survives a restart through the file next to the state file", async () => {
  const stateFile = tmpState();
  const listFile = clientListFileFor(stateFile);
  assert.ok(listFile.endsWith("state-clients.json"));
  setClientListFile(listFile);
  const t0 = new Date();
  await clientsFor("Contact", "Client", { now: t0 });
  setClientListFile(listFile); // as after a redeploy
  const again = await clientsFor("Contact", "Client", { now: t0 });
  assert.equal(again.cached, true);
  assert.deepEqual(again.rows, [{ key: "C1", name: "Jane Smith" }, { key: "C2", name: "Bob Jones" }]);
  assert.equal(log.filter(u => u.pathname.endsWith("/Contacts")).length, 1);
});
