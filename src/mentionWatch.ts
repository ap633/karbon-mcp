// Dream Claude @mentions in Karbon.
//
// Karbon doesn't email a user when they're @mentioned (tested 12 Nov 2026: the
// mention only lands in their Triage), so Dream Claude can't see Karbon tags by
// watching its mailbox. Instead:
//
//   1. Karbon pushes Note events (Inserted / Updated) to
//      POST /karbon/webhook/<MENTION_WEBHOOK_SECRET>.
//   2. We fetch the note (GET /v3/Notes/{id}, which includes its comments) and
//      queue any new note body or comment that @mentions Dream Claude, written
//      by a Dream staff member.
//   3. The iMac listener collects the queue over an outbound call:
//      GET /dream-claude/mentions?after=<seq> with Authorization: Bearer <MENTION_QUEUE_TOKEN>.
//      Nothing on the iMac is open to the internet.
//
// Karbon allows one subscription per webhook type, so we never overwrite a Note
// subscription pointing somewhere else. We check it at most every 3.5 hours and
// only create it when Karbon says it's gone (404), per Karbon's rules.
//
// Signing (optional): with MENTION_WEBHOOK_SIGNING_KEY set, a new subscription is
// created with that SigningKey and Karbon's `Signature` header is checked: HMAC-SHA256
// of the raw body with the key, hex. Karbon's spec only says "HMAC signature"; the
// example is 64 hex characters, which fits SHA-256. A delivery whose Signature
// doesn't match is refused. Unsigned deliveries are still accepted on the secret URL
// (subscriptions made before the key was set aren't signed) unless
// MENTION_REQUIRE_SIGNATURE=true.
//
// Off unless MENTION_WATCH_ENABLED=true.

import fs from "fs";
import { createHmac, timingSafeEqual } from "crypto";
import type http from "http";
import { kget, ksend, KarbonError, withKarbonSource, type Rec } from "./karbon.js";

export type MentionConfig = {
  webhookSecret: string;
  queueToken: string;
  publicUrl: string | null;
  userKey: string;
  name: string;
  staffDomain: string;
  botEmail: string;
  stateFile: string;
  subscribe: boolean;
  practiceKey: string;
  signingKey?: string | null;
  requireSignature?: boolean;
};

export type Mention = {
  seq: number;
  id: string; // "note:<NoteId>" or "comment:<CommentKey>"
  kind: "note" | "comment";
  // false: a comment in a thread Dream Claude is already part of, with no new tag
  // (e.g. "yes" to a proposed change). The listener decides whether to act on it.
  mentioned: boolean;
  noteId: string;
  commentKey: string | null;
  authorEmail: string;
  createdDate: string;
  text: string;
  subject: string;
  timelines: { entityType: string; entityKey: string; link: string | null }[];
  thread: { kind: "note" | "comment"; authorEmail: string; createdDate: string; text: string }[];
  queuedAt: string;
};

type State = {
  startedAt: string;
  nextSeq: number;
  seen: string[];
  queue: Mention[];
  events: { at: string; type: string; action: string; key: string; result: string }[];
  subscription: { checkedAt: string | null; status: string };
};

const MAX_QUEUE = 200;
const MAX_SEEN = 5000;
const MAX_EVENTS = 50;
const SUBSCRIPTION_CHECK_MS = 3.5 * 3600 * 1000;

export function mentionConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MentionConfig | null {
  if (env.MENTION_WATCH_ENABLED !== "true") return null;
  const webhookSecret = env.MENTION_WEBHOOK_SECRET ?? "";
  const queueToken = env.MENTION_QUEUE_TOKEN ?? "";
  if (webhookSecret.length < 16 || queueToken.length < 16) {
    console.log("Mention watch NOT started: MENTION_WEBHOOK_SECRET and MENTION_QUEUE_TOKEN must each be at least 16 characters.");
    return null;
  }
  const domain = env.MENTION_PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : "");
  // Karbon: at least 16 characters, letters, numbers, dashes or underscores.
  const signingKey = (env.MENTION_WEBHOOK_SIGNING_KEY ?? "").trim();
  if (signingKey && !/^[A-Za-z0-9_-]{16,}$/.test(signingKey)) {
    console.log("Mention watch NOT started: MENTION_WEBHOOK_SIGNING_KEY must be at least 16 letters, numbers, dashes or underscores.");
    return null;
  }
  const requireSignature = env.MENTION_REQUIRE_SIGNATURE === "true";
  if (requireSignature && !signingKey) {
    console.log("Mention watch NOT started: MENTION_REQUIRE_SIGNATURE=true needs MENTION_WEBHOOK_SIGNING_KEY.");
    return null;
  }
  return {
    signingKey: signingKey || null,
    requireSignature,
    webhookSecret,
    queueToken,
    publicUrl: domain ? domain.replace(/\/+$/, "") : null,
    userKey: env.MENTION_USER_KEY || "41d3VtRw8HxQ",
    name: env.MENTION_NAME || "Dream Claude",
    staffDomain: (env.MENTION_STAFF_DOMAIN || "dreamaccounting.com.au").toLowerCase(),
    botEmail: (env.MENTION_BOT_EMAIL || "dreamclaude@dreamaccounting.com.au").toLowerCase(),
    stateFile: env.MENTION_STATE_FILE || "/data/mention-state.json",
    subscribe: env.MENTION_SUBSCRIBE !== "false",
    practiceKey: env.KARBON_PRACTICE_KEY || "YJVCJnwyxrT",
  };
}

// ---------- text helpers ----------

export function htmlToText(html: string): string {
  return String(html ?? "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

// A mention either carries Dream Claude's Karbon user key in the HTML, or reads
// "@Dream Claude" in the text. Plain talk about Dream Claude (no @) doesn't count.
export function mentionsBot(rawHtml: string, cfg: Pick<MentionConfig, "userKey" | "name">): boolean {
  const raw = String(rawHtml ?? "");
  if (cfg.userKey && raw.includes(cfg.userKey)) return true;
  const words = cfg.name.trim().split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  return new RegExp(`@\\s*${words}\\b`, "i").test(htmlToText(raw));
}

function timelineLink(entityType: string, entityKey: string, practiceKey: string): string | null {
  const base = `https://app2.karbonhq.com/${practiceKey}`;
  if (/^work/i.test(entityType)) return `${base}/work/${entityKey}`;
  if (/^contact/i.test(entityType)) return `${base}#/contacts/${entityKey}`;
  if (/^organi[sz]ation/i.test(entityType)) return `${base}#/organizations/${entityKey}`;
  return null;
}

// ---------- state ----------

function freshState(): State {
  return { startedAt: new Date().toISOString(), nextSeq: 1, seen: [], queue: [], events: [], subscription: { checkedAt: null, status: "not checked" } };
}

export function loadState(file: string): State {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8")) as State;
    return { ...freshState(), ...s };
  } catch {
    return freshState();
  }
}

function saveState(file: string, s: State) {
  try {
    s.seen = s.seen.slice(-MAX_SEEN);
    s.queue = s.queue.slice(-MAX_QUEUE);
    s.events = s.events.slice(-MAX_EVENTS);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, file);
  } catch (e) {
    console.log("Mention watch: could not save state:", (e as Error).message);
  }
}

// ---------- processing ----------

type KarbonEvent = { key: string; type: string; action: string; parentKey: string | null };

// One event, { Events: [...] }, or (BatchSize > 1) a bare JSON array of events.
export function parseEvents(body: unknown): KarbonEvent[] {
  const b = (body ?? {}) as Rec;
  const list = Array.isArray(body) ? (body as Rec[]) : Array.isArray(b.Events) ? (b.Events as Rec[]) : [b];
  return list
    .filter(e => e && typeof e.ResourcePermaKey === "string")
    .map(e => ({ key: String(e.ResourcePermaKey), type: String(e.ResourceType ?? ""), action: String(e.ActionType ?? ""), parentKey: e.ParentEntityKey ? String(e.ParentEntityKey) : null }));
}

function isStaff(email: string, cfg: MentionConfig): boolean {
  const e = email.trim().toLowerCase();
  return !!e && e !== cfg.botEmail && e.endsWith(`@${cfg.staffDomain}`);
}

export async function processNote(noteId: string, s: State, cfg: MentionConfig): Promise<Mention[]> {
  const note = (await kget(`/Notes/${encodeURIComponent(noteId)}`) ?? {}) as Rec;
  const timelines = ((note.Timelines as Rec[] | undefined) ?? []).map(t => {
    const entityType = String(t.EntityType ?? ""), entityKey = String(t.EntityKey ?? "");
    return { entityType, entityKey, link: timelineLink(entityType, entityKey, cfg.practiceKey) };
  });
  const subject = String(note.Subject ?? "");
  const items: { id: string; kind: "note" | "comment"; commentKey: string | null; raw: string; authorEmail: string; createdDate: string }[] = [
    { id: `note:${noteId}`, kind: "note", commentKey: null, raw: String(note.Body ?? ""), authorEmail: String(note.AuthorEmailAddress ?? ""), createdDate: String(note.CreatedDate ?? "") },
    ...((note.Comments as Rec[] | undefined) ?? []).map(c => ({
      id: `comment:${c.CommentKey}`, kind: "comment" as const, commentKey: String(c.CommentKey ?? ""),
      raw: String(c.CommentBody ?? ""), authorEmail: String(c.AuthorEmailAddress ?? ""), createdDate: String(c.CreatedDate ?? ""),
    })),
  ];
  const thread = items.map(i => ({ kind: i.kind, authorEmail: i.authorEmail, createdDate: i.createdDate, text: htmlToText(i.raw) }));
  const seen = new Set(s.seen);
  // Items to answer: new, by staff, and either tagging Dream Claude or in a thread
  // Dream Claude is already part of (an earlier tag, or a comment it wrote).
  const due: { item: typeof items[number]; mentioned: boolean }[] = [];
  let partOfThread = false;
  for (const i of items) {
    const mentioned = mentionsBot(i.raw, cfg);
    const isBot = i.authorEmail.trim().toLowerCase() === cfg.botEmail;
    const fresh = !seen.has(i.id)
      // Only things written after the watch started, so turning it on doesn't replay old tags.
      && !!i.createdDate && Date.parse(i.createdDate) >= Date.parse(s.startedAt)
      && isStaff(i.authorEmail, cfg);
    if (fresh && (mentioned || partOfThread)) due.push({ item: i, mentioned });
    if (mentioned || isBot) partOfThread = true;
  }
  if (!due.length) return [];
  // One answer per thread per event: the latest item, with the whole thread as context.
  for (const d of due) { s.seen.push(d.item.id); seen.add(d.item.id); }
  const last = due[due.length - 1];
  const m: Mention = {
    seq: s.nextSeq++, id: last.item.id, kind: last.item.kind, mentioned: due.some(d => d.mentioned && d.item.authorEmail === last.item.authorEmail),
    noteId, commentKey: last.item.commentKey,
    authorEmail: last.item.authorEmail, createdDate: last.item.createdDate, text: htmlToText(last.item.raw), subject,
    timelines, thread, queuedAt: new Date().toISOString(),
  };
  s.queue.push(m);
  return [m];
}

export async function handleEvents(body: unknown, s: State, cfg: MentionConfig): Promise<Mention[]> {
  return withKarbonSource("mention-watch", async () => {
    const out: Mention[] = [];
    // A batch often holds several events for one note (the note, then its comments,
    // or repeated edits). processNote reads the whole note with its comments, so
    // fetch each note once per batch.
    const done = new Set<string>();
    for (const ev of parseEvents(body)) {
      let result = "ignored";
      try {
        // A new comment on an existing note comes as NoteComment, keyed by the comment,
        // with the note as its parent.
        const noteKey = /^note$/i.test(ev.type) ? ev.key : /^notecomment$/i.test(ev.type) ? ev.parentKey : null;
        if (noteKey && /^(inserted|updated)$/i.test(ev.action)) {
          if (done.has(noteKey)) {
            result = "note already read in this batch";
          } else {
            done.add(noteKey);
            const found = await processNote(noteKey, s, cfg);
            out.push(...found);
            result = found.length ? `queued ${found.map(f => f.id).join(", ")}` : "no new mention";
          }
        }
      } catch (e) {
        result = `error: ${(e as Error).message.slice(0, 200)}`;
      }
      s.events.push({ at: new Date().toISOString(), type: ev.type, action: ev.action, key: ev.key, result });
      console.log(`Mention watch: ${ev.type} ${ev.action} ${ev.key} → ${result}`);
    }
    saveState(cfg.stateFile, s);
    return out;
  });
}

// ---------- webhook subscription upkeep ----------

export function ensureSubscription(s: State, cfg: MentionConfig): Promise<string> {
  return withKarbonSource("mention-watch", () => checkSubscription(s, cfg));
}

async function checkSubscription(s: State, cfg: MentionConfig): Promise<string> {
  const target = cfg.publicUrl ? `${cfg.publicUrl}/karbon/webhook/${cfg.webhookSecret}` : null;
  let status: string;
  try {
    let existing: Rec | null = null;
    try {
      existing = (await kget("/WebhookSubscriptions/Note")) as Rec;
    } catch (e) {
      if (!(e instanceof KarbonError && e.status === 404)) throw e;
    }
    if (existing) {
      const url = String(existing.TargetUrl ?? "");
      status = url === target ? "active" : `CONFLICT: Karbon's Note webhook already points elsewhere (${url.replace(/\/karbon\/webhook\/.*/, "/karbon/webhook/…")}); not overwritten`;
    } else if (!cfg.subscribe) {
      status = "missing (MENTION_SUBSCRIBE=false, so not created)";
    } else if (!target) {
      status = "missing, and no public URL to subscribe (set MENTION_PUBLIC_URL)";
    } else {
      await ksend("POST", "/WebhookSubscriptions", { TargetUrl: target, WebhookType: "Note", ...(cfg.signingKey ? { SigningKey: cfg.signingKey } : {}) });
      status = "created";
    }
  } catch (e) {
    status = `check failed: ${(e as Error).message.slice(0, 200)}`;
  }
  s.subscription = { checkedAt: new Date().toISOString(), status };
  saveState(cfg.stateFile, s);
  console.log(`Mention watch: Note webhook ${status}`);
  return status;
}

// ---------- HTTP routes ----------

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", c => { size += c.length; if (size > 1_000_000) { req.destroy(); reject(new Error("too large")); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Karbon's Signature header: HMAC-SHA256 of the raw body keyed with the
// SigningKey, as hex. Case and an optional "sha256=" prefix are tolerated.
export function signatureFor(rawBody: Buffer | string, signingKey: string): string {
  return createHmac("sha256", signingKey).update(rawBody).digest("hex");
}

export function validSignature(rawBody: Buffer | string, header: string, signingKey: string): boolean {
  const given = header.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(signatureFor(rawBody, signingKey), "hex"));
}

// "ok", or why the delivery is refused. Never includes the key or the signature.
export function checkDelivery(rawBody: Buffer, signatureHeader: string | undefined, cfg: Pick<MentionConfig, "signingKey" | "requireSignature">): "ok" | "unsigned" | "bad signature" {
  if (!cfg.signingKey) return "ok";
  if (!signatureHeader) return cfg.requireSignature ? "unsigned" : "ok";
  return validSignature(rawBody, signatureHeader, cfg.signingKey) ? "ok" : "bad signature";
}

export type MentionWatch = { route: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>; state: State };

export function startMentionWatch(cfg: MentionConfig, opts: { timers?: boolean } = {}): MentionWatch {
  const s = loadState(cfg.stateFile);
  saveState(cfg.stateFile, s);
  let chain: Promise<unknown> = Promise.resolve();
  let warnedUnsigned = false;

  if (opts.timers !== false) {
    const check = () => { chain = chain.then(() => ensureSubscription(s, cfg)).catch(() => {}); };
    check();
    setInterval(check, SUBSCRIPTION_CHECK_MS).unref();
    console.log(`Mention watch on: queuing Karbon @${cfg.name} mentions since ${s.startedAt}`);
  }

  const route = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? "/", "http://x");

    if (url.pathname.startsWith("/karbon/webhook/")) {
      if (req.method !== "POST" || !sameSecret(url.pathname.slice("/karbon/webhook/".length), cfg.webhookSecret)) {
        res.writeHead(404); res.end("Not found"); return true;
      }
      let raw: Buffer;
      try { raw = await readBody(req); } catch { res.writeHead(400); res.end("Bad request"); return true; }
      const sig = req.headers["signature"];
      const check = checkDelivery(raw, Array.isArray(sig) ? sig[0] : sig, cfg);
      if (check !== "ok") {
        console.log(`Mention watch: webhook refused (${check})`);
        res.writeHead(401); res.end("Unauthorized"); return true;
      }
      if (cfg.signingKey && !sig && !warnedUnsigned) {
        warnedUnsigned = true;
        console.log("Mention watch: unsigned webhook accepted on the secret URL. The Note subscription was probably made before MENTION_WEBHOOK_SIGNING_KEY was set; recreate it to get signed deliveries.");
      }
      let body: unknown;
      try { body = JSON.parse(raw.toString("utf8")); } catch { res.writeHead(400); res.end("Bad JSON"); return true; }
      // Answer straight away so Karbon never times out and cancels the subscription.
      res.writeHead(200); res.end("OK");
      chain = chain.then(() => handleEvents(body, s, cfg)).catch(e => console.log("Mention watch error:", (e as Error).message));
      return true;
    }

    if (url.pathname === "/dream-claude/mentions") {
      const auth = String(req.headers.authorization ?? "");
      if (req.method !== "GET" || !auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), cfg.queueToken)) {
        res.writeHead(401); res.end("Unauthorized"); return true;
      }
      const after = Number(url.searchParams.get("after") ?? 0) || 0;
      const payload: Rec = { lastSeq: s.nextSeq - 1, items: s.queue.filter(m => m.seq > after) };
      if (url.searchParams.get("debug") === "1") Object.assign(payload, { startedAt: s.startedAt, subscription: s.subscription, events: s.events });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return true;
    }

    return false;
  };

  return { route, state: s };
}
