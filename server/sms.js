// SMS source registry, SQLite storage and receipt-link enrichment worker.
// Parsing is pure and lives in sms-parser.js; link scraping lives in sms-links.js.
require("../desktop/runtime/legacy-compat");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("../desktop/runtime/sqlite");
const crypto = require("node:crypto");
const parser = require("./sms-parser");
const links = require("./sms-links");
const permissionCatalog = require("./permissions");

let dbCache = null;
let dbFileCache = null;
const enrichmentQueue = [];
const enrichmentSet = new Set();
let enrichmentActive = false;
let enrichmentIdleWaiters = [];
const ENRICHMENT_QUEUE_LIMIT = 5000;
const ENRICHMENT_DELAY_MS = Number(process.env.SG_SMS_ENRICH_DELAY_MS || 250);
const PARSED_SCHEMA_VERSION = 2;
const READ_ROLES = new Set(["Admin", "Finance & Accounting"]);
const TRACKED_BANKS = ["cbe", "telebirr"];
const TRACKED_BANK_SET = new Set(TRACKED_BANKS);

function resolveDbPath() {
  if (process.env.SG_SMS_DB) return process.env.SG_SMS_DB;
  if (process.env.SG_DB && process.env.SG_DB !== ":memory:") {
    return path.join(path.dirname(path.resolve(process.env.SG_DB)), "sms.sqlite");
  }
  return path.join(__dirname, "..", "data", "sms.sqlite");
}

function openDb() {
  const file = resolveDbPath();
  if (dbCache && dbFileCache === file) return dbCache;
  if (dbCache) {
    try { dbCache.close(); } catch {}
    dbCache = null;
  }
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("pragma busy_timeout=15000;");
  db.exec("pragma journal_mode=WAL;");
  db.exec([
    "create table if not exists sms_sources (id text primary key, token_hash text not null unique, user text not null, role text not null, platform text not null, label text, device_id text, created_at text not null, last_seen_at text, active integer not null default 1);",
    "create index if not exists idx_sms_sources_user on sms_sources(user);",
    "create index if not exists idx_sms_sources_device on sms_sources(device_id);",
    "create table if not exists sms_messages (id integer primary key autoincrement, dedupe_key text not null unique, external_id text, source_id text, sender text not null, body text not null, body_hash text not null, sms_timestamp_ms integer, received_at text, bank_key text, bank_id integer, kind text not null, status text not null, category text, direction text, amount real, balance real, fee real, vat real, total_amount real, account_number text, reference text, counterparty text, link text, pattern_id text, parsed_json text not null, enrichment_status text default 'none', enrichment_json text, enriched_at text, created_at text not null);",
    "create index if not exists idx_sms_messages_bank on sms_messages(bank_key, kind, direction);",
    "create index if not exists idx_sms_messages_received on sms_messages(received_at);",
    "create index if not exists idx_sms_messages_source on sms_messages(source_id);",
    "create index if not exists idx_sms_messages_enrichment on sms_messages(enrichment_status);",
    "create index if not exists idx_sms_messages_ts on sms_messages(sms_timestamp_ms);",
    "create index if not exists idx_sms_messages_kind_dir_ts on sms_messages(kind, direction, sms_timestamp_ms);",
    "create index if not exists idx_sms_messages_bank_ts on sms_messages(bank_key, sms_timestamp_ms);",
    "create table if not exists sms_transactions (id integer primary key autoincrement, message_id integer not null unique, bank_key text not null, direction text not null, amount real, currency text default 'ETB', fee real, vat real, total_amount real, balance real, account_number text, reference text, counterparty text, occurred_at text, sms_timestamp_ms integer, link text, pattern_id text, category text, details_json text not null, created_at text not null);",
    "create index if not exists idx_sms_tx_bank_dir on sms_transactions(bank_key, direction);",
    "create index if not exists idx_sms_tx_occurred on sms_transactions(occurred_at);",
    "create index if not exists idx_sms_tx_ref on sms_transactions(reference);",
    "create table if not exists sms_link_cache (url text primary key, status text not null, http_status integer, fetched_at text not null, details_json text);",
    "create table if not exists sms_meta (key text primary key, value text);",
    "create table if not exists sms_uploads (id text primary key, source_id text, received integer default 0, stored integer default 0, duplicates integer default 0, ignored integer default 0, invalid integer default 0, enrichment_queued integer default 0, status text not null, created_at text not null, completed_at text);",
    "create table if not exists sms_links (message_id integer primary key, purchase_id integer, payment_id integer, state text not null default 'unlinked', category text, reason text, linked_by text, linked_at text, created_at text not null);",
    "create index if not exists idx_sms_links_purchase on sms_links(purchase_id);",
    "create unique index if not exists idx_sms_links_unique_purchase on sms_links(purchase_id, payment_id) where purchase_id is not null;",
  ].join("\n"));
  dbCache = db;
  dbFileCache = file;
  try {
    const version = Number(db.prepare("pragma user_version").get()?.user_version || 0);
    if (version < PARSED_SCHEMA_VERSION) reparseStoredMessages(db);
  } catch {
    // Leave the old parsed rows intact if a migration pass fails; the next open retries.
  }
  return db;
}

function nowIso() { return new Date().toISOString(); }
function getMeta(db, key) {
  const row = db.prepare("select value from sms_meta where key=?").get(key);
  return row ? row.value : null;
}
function setMeta(db, key, value) {
  if (value == null) db.prepare("delete from sms_meta where key=?").run(key);
  else db.prepare("insert into sms_meta(key,value) values(?,?) on conflict(key) do update set value=excluded.value").run(key, String(value));
}
function trackingStartMs(db = openDb()) {
  const raw = getMeta(db, "tracking_start");
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : null;
}
function trackingSettings({ db = openDb() } = {}) {
  const start = getMeta(db, "tracking_start");
  return {
    ok: true,
    trackingStart: start || null,
    updatedBy: getMeta(db, "tracking_start_by") || null,
    updatedAt: getMeta(db, "tracking_start_at") || null,
    requiredBanks: [...TRACKED_BANKS],
    bankNames: { cbe: "CBE", telebirr: "telebirr" },
    history: (() => { try { return JSON.parse(getMeta(db, "tracking_start_history") || "[]"); } catch { return []; } })(),
  };
}
function setTrackingStart({ user, role, command = {} }) {
  if (role !== "Admin") return { error: "Administrator required" };
  const db = openDb();
  const now = nowIso();
  const previous = getMeta(db, "tracking_start");
  const history = (() => { try { return JSON.parse(getMeta(db, "tracking_start_history") || "[]"); } catch { return []; } })();
  history.push({ previous: previous || null, trackingStart: now, actor: user, at: now });
  setMeta(db, "tracking_start", now);
  setMeta(db, "tracking_start_by", user);
  setMeta(db, "tracking_start_at", now);
  setMeta(db, "tracking_start_history", JSON.stringify(history.slice(-20)));
  return trackingSettings({ db });
}
function sha256(value) { return crypto.createHash("sha256").update(String(value)).digest("hex"); }
function cleanText(value, max) { return String(value == null ? "" : value).trim().slice(0, max || 65535); }

function sourceSummary(row) {
  return {
    id: row.id,
    user: row.user,
    role: row.role,
    platform: row.platform,
    label: row.label || null,
    deviceId: row.device_id || null,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at || null,
    active: !!row.active,
  };
}

function registerSource({ user, role, platform = "android", command = {} }) {
  const db = openDb();
  const label = cleanText(command.label || command.deviceName || "Android phone", 120);
  const deviceId = cleanText(command.deviceId || command.device_id || "", 120);
  const createdAt = nowIso();
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = sha256(token);
  if (deviceId) {
    db.prepare("update sms_sources set active=0 where device_id=? and active=1").run(deviceId);
  }
  db.prepare("insert into sms_sources(id,token_hash,user,role,platform,label,device_id,created_at,last_seen_at,active) values(?,?,?,?,?,?,?,?,?,1)")
    .run(id, tokenHash, user, role, platform, label, deviceId || null, createdAt, null);
  return {
    ok: true,
    sourceId: id,
    token,
    websocketPath: "/sms-source",
    source: sourceSummary(db.prepare("select * from sms_sources where id=?").get(id)),
  };
}

function sourceStatus({ user, role, command = {} }) {
  const db = openDb();
  const isAdmin = role === "Admin";
  let rows = db.prepare("select * from sms_sources where user=? order by active desc, created_at desc limit 20").all(user);
  if (isAdmin && command.all) rows = db.prepare("select * from sms_sources order by active desc, created_at desc limit 100").all();
  const sources = rows.map((row) => {
    const counts = db.prepare("select count(*) as messages, sum(case when kind='transaction' then 1 else 0 end) as transactions, sum(case when kind='notice' then 1 else 0 end) as notices, sum(case when direction='debit' then 1 else 0 end) as debits, sum(case when direction='credit' then 1 else 0 end) as credits, sum(case when enrichment_status='ok' then 1 else 0 end) as enriched from sms_messages where source_id=?").get(row.id) || {};
    const last = db.prepare("select received_at, created_at from sms_messages where source_id=? order by id desc limit 1").get(row.id);
    return {
      ...sourceSummary(row),
      counts: {
        messages: Number(counts.messages || 0),
        transactions: Number(counts.transactions || 0),
        notices: Number(counts.notices || 0),
        debits: Number(counts.debits || 0),
        credits: Number(counts.credits || 0),
        enriched: Number(counts.enriched || 0),
      },
      lastMessageAt: last ? (last.received_at || last.created_at) : null,
    };
  });
  return {
    ok: true,
    sources,
    enrichmentQueue: { pending: enrichmentQueue.length, active: enrichmentActive },
    tracking: trackingSettings({ db }),
    uploads: db.prepare("select * from sms_uploads order by created_at desc limit 10").all().map(u => ({ id: u.id, sourceId: u.source_id, received: u.received, stored: u.stored, duplicates: u.duplicates, ignored: u.ignored, invalid: u.invalid, enrichmentQueued: u.enrichment_queued, status: u.status, createdAt: u.created_at, completedAt: u.completed_at })),
    readRoles: [...READ_ROLES],
  };
}

function revokeSource({ user, role, command = {} }) {
  const db = openDb();
  const id = cleanText(command.id || command.sourceId || "", 120);
  if (id) {
    const row = db.prepare("select * from sms_sources where id=?").get(id);
    if (!row || (row.user !== user && role !== "Admin")) return { error: "SMS source not found" };
    db.prepare("update sms_sources set active=0 where id=?").run(id);
    return { ok: true, revoked: id };
  }
  db.prepare("update sms_sources set active=0 where user=? and active=1").run(user);
  return { ok: true, revoked: "all" };
}

function authSource(token) {
  if (!token || typeof token !== "string") return { ok: false, error: "Missing SMS source token" };
  const db = openDb();
  const row = db.prepare("select * from sms_sources where token_hash=? and active=1").get(sha256(token));
  if (!row) return { ok: false, error: "Invalid SMS source token" };
  return { ok: true, source: sourceSummary(row) };
}

function touchSource(token) {
  const auth = authSource(token);
  if (!auth.ok) return auth;
  openDb().prepare("update sms_sources set last_seen_at=? where id=?").run(nowIso(), auth.source.id);
  return { ok: true, at: nowIso() };
}

function resultSummary(parsed) {
  const counterparty = parsed.counterparty && parsed.counterparty.name ? parsed.counterparty.name : parsed.counterparty && parsed.counterparty.account ? parsed.counterparty.account : null;
  return {
    matched: !!parsed.matched,
    kind: parsed.kind,
    status: parsed.status,
    category: parsed.category || null,
    direction: parsed.direction || null,
    bankKey: parsed.bankKey || null,
    amount: parsed.amount == null ? null : parsed.amount,
    balance: parsed.balance == null ? null : parsed.balance,
    reference: parsed.reference || null,
    transactionId: parsed.transactionId || parsed.reference || null,
    receiptHash: parsed.receiptHash || parsed.receiptToken || null,
    senderName: parsed.senderName || parsed.sender || null,
    receiverName: parsed.receiverName || parsed.receiver || null,
    reason: parsed.reason || parsed.description || null,
    note: parsed.receiverNote || parsed.note || null,
    accountNumber: parsed.accountNumber || null,
    counterparty,
    link: parsed.link || null,
    linkSource: parsed.linkSource || null,
    patternId: parsed.patternId || parsed.noticePatternId || null,
    patternDescription: parsed.patternDescription || parsed.title || null,
    needsEnrichment: !!parsed.enrichmentNeeded,
  };
}

function enrichmentText(...values) {
  for (const value of values) {
    if (value == null || typeof value === "object") continue;
    const text = String(value).replace(/\s+/g, " ").trim();
    if (!text || text === "-" || text === "--" || /^-\s*-$/.test(text)) continue;
    if (/^(?:is|was|the|none|null|n\/a)$/i.test(text)) continue;
    return text;
  }
  return null;
}

function applyEnrichment(parsed, enrichment) {
  const summary = { status: enrichment.status || "unknown", provider: enrichment.provider || enrichment.details?.provider || null, url: enrichment.url || null, fetchedAt: enrichment.fetchedAt || null };
  if (enrichment.status !== "ok") {
    parsed.linkEnrichment = { ...summary, error: enrichment.error || enrichment.details?.reason || null };
    return parsed;
  }
  const d = enrichment.details || {};
  parsed.linkEnrichment = { ...summary, details: { ...d, rawText: undefined }, httpStatus: enrichment.httpStatus || null };
  parsed.enriched = true;

  const receiptRef =
    parser.validReferenceValue(d.reference) ||
    parser.validReferenceValue(d.transactionId) ||
    parser.validReferenceValue(d.receiptNo) ||
    null;
  const receiptHash = parsed.receiptHash || parsed.receiptToken || null;
  const currentRefIsHash =
    Boolean(parsed.reference) &&
    (parsed.referenceSource === "link_token" ||
      parsed.referenceSource === "url_hash" ||
      (receiptHash && parsed.reference === receiptHash));
  const currentIsFt = /^(?:FT|TT|CFT|DTT)/i.test(parsed.reference || "");
  const receiptIsFt = /^(?:FT|TT|CFT|DTT)/i.test(receiptRef || "");
  const shouldReplaceRef =
    Boolean(receiptRef) &&
    (!parsed.reference || currentRefIsHash || (receiptIsFt && parsed.reference !== receiptRef));
  if (shouldReplaceRef) {
    if (parsed.reference && parsed.reference !== receiptRef && !currentRefIsHash) {
      parsed.references = Array.isArray(parsed.references) ? parsed.references : [];
      if (!parsed.references.includes(parsed.reference)) parsed.references.push(parsed.reference);
    }
    parsed.reference = receiptRef;
    parsed.transactionId = receiptRef;
    parsed.referenceSource = "link_enrichment";
  } else if (!parsed.reference) {
    parsed.transactionId = null;
  }
  if (parsed.reference) {
    parsed.transactionId = parsed.reference;
    if (/^(?:FT|TT|CFT|DTT)/i.test(parsed.reference)) parsed.ftReference = parsed.reference;
  }
  if (receiptHash) {
    parsed.receiptHash = receiptHash;
    if (!parsed.receiptToken) parsed.receiptToken = receiptHash;
  }

  if (parsed.balance == null && d.balance != null) {
    parsed.balance = d.balance;
    parsed.currentBalance = d.balance;
  }
  const feeValue = d.fee != null ? d.fee : (d.serviceFee != null ? d.serviceFee : d.charge);
  if (parsed.fee == null && feeValue != null) parsed.fee = feeValue;
  if (parsed.serviceCharge == null && feeValue != null) parsed.serviceCharge = feeValue;
  if (parsed.vat == null && d.vat != null) parsed.vat = d.vat;
  if (parsed.disasterRecovery == null && (d.edrrf != null || d.disasterRecovery != null)) {
    parsed.disasterRecovery = d.edrrf != null ? d.edrrf : d.disasterRecovery;
  }
  const totalValue = d.totalAmount != null ? d.totalAmount : d.total;
  if (parsed.totalAmount == null && totalValue != null) parsed.totalAmount = totalValue;
  if (d.amount != null && parsed.amount != null && Math.abs(Number(d.amount) - Number(parsed.amount)) > 0.009) {
    parsed.amountMismatch = { smsAmount: parsed.amount, receiptAmount: d.amount };
  } else if (d.amount != null && parsed.amount != null) {
    delete parsed.amountMismatch;
  }
  if (parsed.amount == null && d.amount != null) parsed.amount = d.amount;
  if (!parsed.currency && d.currency) parsed.currency = String(d.currency).toUpperCase();

  const payerName = enrichmentText(d.payerName, d.senderName, d.payer?.name, typeof d.payer === "string" ? d.payer : null, d.sender);
  const payerAccount = enrichmentText(d.payerAccount, d.senderAccount, d.payer?.account, d.fromAccount);
  const payerBank = enrichmentText(d.payerBank, d.senderBank, d.payer?.bank);
  const receiverName = enrichmentText(d.receiverName, d.beneficiaryName, d.receiver?.name, typeof d.receiver === "string" ? d.receiver : null, d.beneficiary);
  const receiverAccount = enrichmentText(d.receiverAccount, d.beneficiaryAccount, d.receiver?.account);
  const receiverBank = enrichmentText(d.receiverBank, d.beneficiaryBank, d.receiver?.bank);
  const reason = enrichmentText(d.reason, d.paymentReason, d.serviceDescription, d.narrative, d.description);
  const note = enrichmentText(d.receiverNote, d.customerNote, d.note, d.remarks);
  const receiptDate = enrichmentText(d.date, d.paymentDate, d.transactionDate);

  if (!parsed.sender) parsed.sender = payerName;
  if (!parsed.senderName) parsed.senderName = payerName || parsed.sender || null;
  if (!parsed.senderAccount) parsed.senderAccount = payerAccount;
  if (!parsed.senderBank) parsed.senderBank = payerBank;
  if (!parsed.receiver) parsed.receiver = receiverName;
  if (!parsed.receiverName) parsed.receiverName = receiverName || parsed.receiver || null;
  if (!parsed.receiverAccount) parsed.receiverAccount = receiverAccount;
  if (!parsed.receiverBank) parsed.receiverBank = receiverBank;
  if (!parsed.reason) parsed.reason = reason;
  if (!parsed.description) parsed.description = reason;
  if (!parsed.note) parsed.note = note;
  if (!parsed.receiverNote) parsed.receiverNote = note;
  if (!parsed.date && receiptDate) parsed.date = receiptDate;

  const isCredit = parsed.direction === "credit";
  const counterName = isCredit ? payerName : receiverName;
  const counterAccount = isCredit ? payerAccount : receiverAccount;
  const counterBank = isCredit ? payerBank : receiverBank;
  if (counterName || counterAccount || counterBank) {
    if (!parsed.counterparty) parsed.counterparty = { role: isCredit ? "creditor" : "receiver", name: null, account: null, bank: null };
    if (!parsed.counterparty.name && counterName) parsed.counterparty.name = counterName;
    if (!parsed.counterparty.account && counterAccount) parsed.counterparty.account = counterAccount;
    if (!parsed.counterparty.bank && counterBank) parsed.counterparty.bank = counterBank;
  }
  if (isCredit) {
    if (!parsed.creditor) parsed.creditor = counterName;
    if (!parsed.sender) parsed.sender = counterName;
    if (!parsed.senderName) parsed.senderName = counterName;
    if (!parsed.receiver && parsed.holder) parsed.receiver = parsed.holder;
  } else {
    if (!parsed.receiver) parsed.receiver = counterName;
    if (!parsed.receiverName) parsed.receiverName = counterName;
  }
  if (!parsed.accountNumber) {
    const ownAccount = isCredit ? (d.receiverAccount || d.account) : (d.payerAccount || d.senderAccount || d.account);
    if (ownAccount) parsed.accountNumber = ownAccount;
  }
  if (Array.isArray(parsed.missingDetails)) {
    const missing = parsed.missingDetails.filter((item) => {
      if (item === "reference") return !parsed.reference;
      if (item === "balance") return parsed.balance == null;
      if (item === "account") return !parsed.accountNumber;
      if (item === "counterparty") return !parsed.counterparty || (!parsed.counterparty.name && !parsed.counterparty.account);
      if (item === "fee") return parsed.fee == null && parsed.serviceCharge == null;
      if (item === "receiptLink") return !parsed.link;
      return true;
    });
    parsed.missingDetails = missing;
  }
  return parsed;
}

function counterpartyLabel(parsed) {
  return parsed && parsed.counterparty && (parsed.counterparty.name || parsed.counterparty.account)
    ? [parsed.counterparty.name, parsed.counterparty.account].filter(Boolean).join(" / ")
    : null;
}

function enrichTransactionRow(db, messageId, parsed) {
  const counterparty = counterpartyLabel(parsed);
  db.prepare("update sms_transactions set amount=?, fee=?, vat=?, total_amount=?, balance=?, account_number=?, reference=?, counterparty=?, details_json=? where message_id=?")
    .run(parsed.amount == null ? null : parsed.amount, parsed.fee == null ? null : parsed.fee, parsed.vat == null ? null : parsed.vat, parsed.totalAmount == null ? null : parsed.totalAmount, parsed.balance == null ? null : parsed.balance, parsed.accountNumber || null, parsed.reference || null, counterparty, JSON.stringify(parsed), messageId);
  db.prepare("update sms_messages set amount=?, balance=?, fee=?, vat=?, total_amount=?, account_number=?, reference=?, counterparty=?, parsed_json=? where id=?")
    .run(parsed.amount == null ? null : parsed.amount, parsed.balance == null ? null : parsed.balance, parsed.fee == null ? null : parsed.fee, parsed.vat == null ? null : parsed.vat, parsed.totalAmount == null ? null : parsed.totalAmount, parsed.accountNumber || null, parsed.reference || null, counterparty, JSON.stringify(parsed), messageId);
}

function reparseStoredMessages(db, options = {}) {
  const version = Number(db.prepare("pragma user_version").get()?.user_version || 0);
  if (!options.force && version >= PARSED_SCHEMA_VERSION) return { updated: 0, skipped: true };
  const rows = db.prepare("select id, sender, body, sms_timestamp_ms, parsed_json, enrichment_json, enrichment_status, link from sms_messages").all();
  let updated = 0;
  const updateMessage = db.prepare("update sms_messages set bank_key=?, bank_id=?, kind=?, status=?, category=?, direction=?, amount=?, balance=?, fee=?, vat=?, total_amount=?, account_number=?, reference=?, counterparty=?, link=?, pattern_id=?, parsed_json=? where id=?");
  const updateTx = db.prepare("update sms_transactions set bank_key=?, direction=?, amount=?, fee=?, vat=?, total_amount=?, balance=?, account_number=?, reference=?, counterparty=?, occurred_at=?, sms_timestamp_ms=?, link=?, pattern_id=?, category=?, details_json=? where message_id=?");
  db.exec("begin");
  try {
    for (const row of rows) {
      const missingTimestamp = Date.parse(row.sms_timestamp_ms || "") || null;
      const parsed = parser.parseMessage({ sender: row.sender, body: row.body, date: row.sms_timestamp_ms ?? missingTimestamp });
      if (!parsed.matched) continue;
      const oldLink = row.link || null;
      if (!parsed.link && oldLink) {
        parsed.link = oldLink;
        parsed.transactionLink = oldLink;
        try { parsed.linkHost = new URL(oldLink).hostname.toLowerCase(); } catch {}
      }
      if (row.enrichment_json) {
        try {
          const enrichment = JSON.parse(row.enrichment_json);
          if (enrichment && enrichment.status) applyEnrichment(parsed, enrichment);
        } catch {}
      }
      const counterparty = counterpartyLabel(parsed);
      const link = parsed.link || oldLink || null;
      updateMessage.run(
        parsed.bankKey || null, parsed.bankId ?? null, parsed.kind, parsed.status, parsed.category || null,
        parsed.direction || null, parsed.amount ?? null, parsed.balance ?? null, parsed.fee ?? null,
        parsed.vat ?? null, parsed.totalAmount ?? null, parsed.accountNumber || parsed.account || null,
        parsed.reference || null, counterparty, link, parsed.patternId || parsed.noticePatternId || null,
        JSON.stringify(parsed), row.id
      );
      if (parsed.kind === "transaction") {
        updateTx.run(
          parsed.bankKey, parsed.direction, parsed.amount ?? null, parsed.fee ?? null, parsed.vat ?? null,
          parsed.totalAmount ?? null, parsed.balance ?? null, parsed.accountNumber || null, parsed.reference || null,
          counterparty, parsed.occurredAt || null, row.sms_timestamp_ms ?? null, link, parsed.patternId || null,
          parsed.category || "transaction", JSON.stringify(parsed), row.id
        );
      }
      updated++;
    }
    db.exec("commit");
  } catch (error) {
    try { db.exec("rollback"); } catch {}
    throw error;
  }
  try { db.exec("pragma user_version = " + PARSED_SCHEMA_VERSION); } catch {}
  return { updated };
}
function enqueuePendingEnrichment(options = {}) {
  const db = openDb();
  const limit = Math.max(1, Math.min(ENRICHMENT_QUEUE_LIMIT, Number(options.limit) || 200));
  const where = ["link is not null", "link <> ''", "enrichment_status in ('none','skipped_backlog')"];
  if (options.inferredOnly !== false) where.push("parsed_json like '%\"linkSource\":\"inferred\"%'");
  const rows = db.prepare("select id, link from sms_messages where " + where.join(" and ") + " order by id asc limit ?").all(limit);
  let queued = 0;
  for (const row of rows) {
    if (!links.isAllowedHost(row.link)) continue;
    if (!enqueueEnrichment(row.id)) break;
    db.prepare("update sms_messages set enrichment_status='queued' where id=?").run(row.id);
    queued++;
  }
  return { ok: true, queued, scanned: rows.length };
}
async function enrichMessage(messageId, options = {}) {
  const db = openDb();
  const row = db.prepare("select id, link, parsed_json, enrichment_status, enrichment_json from sms_messages where id=?").get(messageId);
  if (!row) return { error: "SMS message not found" };
  if (!row.link) return { status: "unsupported", reason: "Message has no receipt link" };
  if (!links.isAllowedHost(row.link)) return { status: "unsupported", reason: "Link host is not allowlisted" };
  let enrichment = null;
  if (!options.force) {
    const cached = db.prepare("select * from sms_link_cache where url=?").get(row.link);
    if (cached) {
      const ageMs = Date.now() - Date.parse(cached.fetched_at);
      const fresh = cached.status === "ok" ? ageMs < 30 * 86400000 : ageMs < 6 * 3600000;
      if (fresh) {
        enrichment = { ...JSON.parse(cached.details_json || "{}"), fromCache: true };
      }
    }
  }
  if (!enrichment) {
    enrichment = await links.enrichUrl(row.link);
    const storable = { ...enrichment };
    if (storable.details && storable.details.rawText) storable.details = { ...storable.details, rawText: undefined };
    db.prepare("insert into sms_link_cache(url,status,http_status,fetched_at,details_json) values(?,?,?,?,?) on conflict(url) do update set status=excluded.status,http_status=excluded.http_status,fetched_at=excluded.fetched_at,details_json=excluded.details_json")
      .run(row.link, enrichment.status || "unknown", enrichment.httpStatus || null, enrichment.fetchedAt || nowIso(), JSON.stringify(storable));
  }
  const parsed = JSON.parse(row.parsed_json || "{}");
  applyEnrichment(parsed, enrichment);
  db.prepare("update sms_messages set enrichment_status=?, enrichment_json=?, enriched_at=?, parsed_json=? where id=?")
    .run(enrichment.status || "unknown", JSON.stringify(enrichment), enrichment.fetchedAt || nowIso(), JSON.stringify(parsed), messageId);
  if (parsed.kind === "transaction") enrichTransactionRow(db, messageId, parsed);
  return enrichment;
}

function processEnrichmentQueue() {
  if (enrichmentActive || !enrichmentQueue.length) return;
  enrichmentActive = true;
  const job = enrichmentQueue.shift();
  enrichmentSet.delete(job.id);
  enrichMessage(job.id, { force: !!job.force }).catch(() => {}).finally(() => {
    enrichmentActive = false;
    if (!enrichmentQueue.length) {
      const waiters = enrichmentIdleWaiters;
      enrichmentIdleWaiters = [];
      for (const resolve of waiters) resolve();
    }
    if (enrichmentQueue.length) setTimeout(processEnrichmentQueue, ENRICHMENT_DELAY_MS);
  });
}

function enqueueEnrichment(id, force = false) {
  if (enrichmentSet.has(id)) return true;
  if (enrichmentQueue.length >= ENRICHMENT_QUEUE_LIMIT) return false;
  enrichmentSet.add(id);
  enrichmentQueue.push({ id, force });
  if (!enrichmentActive) setImmediate(processEnrichmentQueue);
  return true;
}

function waitForEnrichmentIdle() {
  if (!enrichmentActive && !enrichmentQueue.length) return Promise.resolve();
  return new Promise((resolve) => enrichmentIdleWaiters.push(resolve));
}

function ingest(token, payload) {
  const auth = authSource(token);
  if (!auth.ok) return { error: auth.error || "Invalid SMS source token" };
  const source = auth.source;
  const db = openDb();
  const touchNow = nowIso();
  db.prepare("update sms_sources set last_seen_at=? where id=?").run(touchNow, source.id);
  const input = payload && typeof payload === "object" ? payload : {};
  const messages = Array.isArray(input.messages) ? input.messages : (input.message ? [input.message] : []);
  if (!messages.length) return { error: "No SMS messages in payload" };
  if (messages.length > 500) return { error: "Too many SMS messages in one batch (max 500)" };
  const allowEnrich = input.enrich !== false;
  const now = nowIso();
  const startMs = trackingStartMs(db);
  const batchId = cleanText(input.batchId || input.batch_id || crypto.randomUUID(), 120) || crypto.randomUUID();
  db.prepare("insert into sms_uploads(id,source_id,status,created_at) values(?,?,?,?) on conflict(id) do update set source_id=excluded.source_id, status='uploading', created_at=excluded.created_at")
    .run(batchId, source.id, "uploading", now);
  const results = [];
  const counts = { received: messages.length, stored: 0, duplicates: 0, ignored: 0, invalid: 0, transactions: 0, notices: 0, enrichmentQueued: 0, beforeTrackingStart: 0 };
  const selectDedupe = db.prepare("select id, kind, enrichment_status from sms_messages where dedupe_key=?");
  const queueCandidates = [];
  for (let index = 0; index < messages.length; index++) {
    const raw = messages[index] || {};
    const sender = cleanText(raw.sender || raw.address || "", 120);
    const body = cleanText(raw.body || raw.text || "", 65535);
    if (!sender || !body) {
      counts.invalid++;
      results.push({ index, status: "invalid", reason: "sender and body are required" });
      continue;
    }
    let timestampMs = raw.date != null ? raw.date : raw.timestampMillis;
    if (typeof timestampMs === "string" && /^\d+$/.test(timestampMs)) timestampMs = Number(timestampMs);
    if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) {
      const parsedDate = Date.parse(raw.date || raw.receivedAt || "");
      timestampMs = Number.isFinite(parsedDate) ? parsedDate : null;
    }
    const externalId = raw.id != null ? String(raw.id) : (raw.externalId != null ? String(raw.externalId) : null);
    const dedupeKey = sha256(sender.toLowerCase() + "|" + (timestampMs != null ? timestampMs : (externalId || "")) + "|" + body);
    const existing = selectDedupe.get(dedupeKey);
    if (existing) {
      counts.duplicates++;
      results.push({ index, status: "duplicate", messageId: existing.id, kind: existing.kind });
      continue;
    }
    const parsed = parser.parseMessage({ sender, body, date: timestampMs, id: externalId });
    if (!parsed.matched) {
      counts.ignored++;
      results.push({ index, status: "ignored", reason: parsed.reason || "unknown_sender", sender });
      continue;
    }
    const counterpartyValue = parsed.counterparty
      ? (parsed.counterparty.name || parsed.counterparty.account || null)
      : null;
    const link = parsed.link || null;
    const canEnrich = allowEnrich && link && links.isAllowedHost(link) && parsed.enrichmentNeeded !== false;
    const eventMs = timestampMs != null ? timestampMs : Date.parse(parsed.occurredAt || now);
    const tracked = startMs == null || (Number.isFinite(eventMs) ? eventMs >= startMs : true);
    if (!tracked) {
      parsed.tracked = false;
      parsed.trackingStatus = "before_tracking_start";
      counts.beforeTrackingStart++;
    } else {
      parsed.tracked = true;
      parsed.trackingStatus = "tracked";
    }
    const enrichmentStatus = !tracked ? "before_tracking_start" : canEnrich ? "pending" : "none";
    const insertSql = "insert into sms_messages(dedupe_key,external_id,source_id,sender,body,body_hash,sms_timestamp_ms,received_at,bank_key,bank_id,kind,status,category,direction,amount,balance,fee,vat,total_amount,account_number,reference,counterparty,link,pattern_id,parsed_json,enrichment_status,created_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    const messageId = Number(db.prepare(insertSql).run(
      dedupeKey, externalId, source.id, sender, body, sha256(body), timestampMs, parsed.occurredAt || now,
      parsed.bankKey || null, parsed.bankId || null, parsed.kind, parsed.status, parsed.category || null,
      parsed.direction || null, parsed.amount ?? null, parsed.balance ?? null, parsed.fee ?? null,
      parsed.vat ?? null, parsed.totalAmount ?? null, parsed.accountNumber || parsed.account || null,
      parsed.reference || null, counterpartyValue, link, parsed.patternId || parsed.noticePatternId || null,
      JSON.stringify(parsed), enrichmentStatus, now
    ).lastInsertRowid);
    if (parsed.kind === "transaction") {
      counts.transactions++;
      db.prepare("insert into sms_transactions(message_id,bank_key,direction,amount,currency,fee,vat,total_amount,balance,account_number,reference,counterparty,occurred_at,sms_timestamp_ms,link,pattern_id,category,details_json,created_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(messageId, parsed.bankKey, parsed.direction, parsed.amount ?? null, "ETB", parsed.fee ?? null, parsed.vat ?? null, parsed.totalAmount ?? null, parsed.balance ?? null, parsed.accountNumber || null, parsed.reference || null, counterpartyValue, parsed.occurredAt || null, timestampMs, link, parsed.patternId || null, parsed.category || "transaction", JSON.stringify(parsed), now);
    } else {
      counts.notices++;
    }
    if (canEnrich && tracked && parsed.kind === "transaction" && ["credit", "debit"].includes(parsed.direction)) {
      queueCandidates.push({ messageId, timestampMs: Number.isFinite(eventMs) ? eventMs : 0, bankKey: parsed.bankKey || "", resultIndex: results.length });
    }
    counts.stored++;
    results.push({ index, status: "stored", messageId, enrichmentQueued: false, trackingStatus: parsed.trackingStatus, parsed: { ...resultSummary(parsed), matched: undefined } });
  }
  // Bulk upload is fully stored before any bank receipt link is fetched.
  // Fetch tracked credits/money-out messages in bank timestamp order.
  queueCandidates.sort((a, b) => (a.timestampMs - b.timestampMs) || (a.messageId - b.messageId));
  for (const candidate of queueCandidates) {
    if (!TRACKED_BANK_SET.has(candidate.bankKey)) {
      db.prepare("update sms_messages set enrichment_status=? where id=?").run("skipped_bank", candidate.messageId);
      continue;
    }
    if (enqueueEnrichment(candidate.messageId)) {
      db.prepare("update sms_messages set enrichment_status='queued' where id=?").run(candidate.messageId);
      counts.enrichmentQueued++;
      if (results[candidate.resultIndex]) results[candidate.resultIndex].enrichmentQueued = true;
    } else {
      db.prepare("update sms_messages set enrichment_status='skipped_backlog' where id=?").run(candidate.messageId);
    }
  }
  db.prepare("update sms_uploads set received=?,stored=?,duplicates=?,ignored=?,invalid=?,enrichment_queued=?,status='completed',completed_at=? where id=?")
    .run(counts.received, counts.stored, counts.duplicates, counts.ignored, counts.invalid, counts.enrichmentQueued, nowIso(), batchId);
  return { ok: true, batchId, source: { id: source.id, label: source.label, role: source.role }, results, counts, trackingStart: startMs == null ? null : new Date(startMs).toISOString() };
}
function permissionAllowed({ role, permissionKeys }, key) {
  if (role === "Admin") return true;
  if(role==="F&B")return false;
  if (Array.isArray(permissionKeys)) return permissionKeys.includes(key);
  // Compatibility for direct module callers/tests that only pass a role name.
  if (key === "bank_sms.settings.view" || key === "bank_sms.source.manage")
    return role === "SMS";
  if (READ_ROLES.has(role)) {
    return ![
      "bank_sms.sources.view",
      "bank_sms.sources.revoke_any",
    ].includes(key);
  }
  return false;
}

function requireSmsPermission(ctx, ...keys) {
  for (const key of keys) {
    if (!permissionAllowed(ctx, key)) return { error: "Permission denied" };
  }
  return null;
}

function addisDayString(ms = Date.now()) {
  return new Date(ms + 3 * 3600000).toISOString().slice(0, 10);
}
function localDayRange(date) {
  const start = Date.parse(String(date) + "T00:00:00+03:00");
  if (!Number.isFinite(start)) return null;
  return [start, start + 86400000];
}
function smsTimestampExpr() {
  return "coalesce(sms_timestamp_ms, cast(strftime('%s', created_at) as integer) * 1000)";
}
function roundMoney(value) {
  const n = Number(value || 0);
  return Math.round(n * 100) / 100;
}
function summaryFromRow(row) {
  return {
    debitTotal: roundMoney(row?.debitTotal),
    creditTotal: roundMoney(row?.creditTotal),
    net: roundMoney(Number(row?.creditTotal || 0) - Number(row?.debitTotal || 0)),
    debitCount: Number(row?.debitCount || 0),
    creditCount: Number(row?.creditCount || 0),
    transactionCount: Number(row?.transactionCount || 0),
    noticeCount: Number(row?.noticeCount || 0),
    messageCount: Number(row?.messageCount || 0),
  };
}
function summaryQuery(db, where, args) {
  const sql = `select
    sum(case when kind='transaction' and direction='debit' then amount else 0 end) as debitTotal,
    sum(case when kind='transaction' and direction='credit' then amount else 0 end) as creditTotal,
    sum(case when kind='transaction' and direction='debit' then 1 else 0 end) as debitCount,
    sum(case when kind='transaction' and direction='credit' then 1 else 0 end) as creditCount,
    sum(case when kind='transaction' then 1 else 0 end) as transactionCount,
    sum(case when kind='notice' then 1 else 0 end) as noticeCount,
    count(*) as messageCount
    from sms_messages${where.length ? " where " + where.join(" and ") : ""}`;
  return summaryFromRow(db.prepare(sql).get(...args));
}
function isSensitiveCategory(category) {
  return ["otp", "credential_notice", "transfer_code"].includes(String(category || ""));
}
function redactSensitiveText(text) {
  return String(text || "")
    .replace(/\b(?:pin|otp|passcode|password|secret(?:\s+code)?|code)\s*(?:is|:|=)?\s*[A-Za-z0-9@#*-]{3,}/gi, (m) =>
      m.replace(/[A-Za-z0-9@#*-]{3,}\s*$/, "••••"),
    )
    .replace(/\b\d{4,8}\b/g, "••••");
}
function messageSummary(row, { bodyAllowed = false, sensitiveAllowed = false, light = false, trackingStart = null, purchaseLink = null } = {}) {
  const parsed = JSON.parse(row.parsed_json || "{}");
  const sensitive = isSensitiveCategory(row.category);
  const ts = row.sms_timestamp_ms ?? null;
  const out = {
    id: row.id,
    sourceId: row.source_id,
    externalId: row.external_id,
    sender: row.sender,
    receivedAt: row.received_at,
    smsTimestampMs: ts,
    smsAt: ts ? new Date(ts).toISOString() : row.received_at,
    bankKey: row.bank_key,
    bankName: parsed.bankName || parsed.bank?.name || row.bank_key || null,
    kind: row.kind,
    status: row.status,
    category: row.category,
    direction: row.direction,
    amount: row.amount,
    balance: row.balance,
    fee: row.fee,
    vat: row.vat,
    totalAmount: row.total_amount,
    accountNumber: row.account_number,
    reference: row.reference,
    transactionId: parsed.transactionId || row.reference || null,
    ftReference: parsed.ftReference || null,
    receiptToken: parsed.receiptToken || null,
    receiptHash: parsed.receiptHash || parsed.receiptToken || null,
    senderName: parsed.senderName || parsed.sender || null,
    senderAccount: parsed.senderAccount || null,
    senderBank: parsed.senderBank || null,
    receiverName: parsed.receiverName || parsed.receiver || null,
    receiverAccount: parsed.receiverAccount || null,
    receiverBank: parsed.receiverBank || null,
    reason: parsed.reason || parsed.description || null,
    note: parsed.receiverNote || parsed.note || null,
    description: parsed.description || null,
    paymentCategory: parsed.paymentCategory || null,
    merchant: parsed.merchant || null,
    plate: parsed.plate || null,
    loanId: parsed.loanId || null,
    loanAmount: parsed.loanAmount ?? null,
    date: parsed.date || null,
    currency: parsed.currency || "ETB",
    counterparty: row.counterparty,
    link: row.link,
    linkSource: parsed.linkSource || null,
    hasLink: !!row.link,
    enrichmentStatus: row.enrichment_status,
    enrichedAt: row.enriched_at,
    uploadStatus: row.source_id ? "uploaded" : "local",
    trackingStatus: parsed.trackingStatus || (trackingStart != null && ts != null && ts < trackingStart ? "before_tracking_start" : "tracked"),
    linkReferenceHint: parsed.linkReferenceHint || null,
    connectionStatus: purchaseLink ? purchaseLink.state : "unlinked",
    purchaseLink: purchaseLink ? { state: purchaseLink.state, purchaseId: purchaseLink.purchase_id, paymentId: purchaseLink.payment_id, category: purchaseLink.category || null, reason: purchaseLink.reason || null, linkedBy: purchaseLink.linked_by || null, linkedAt: purchaseLink.linked_at || null } : null,
    isSensitive: sensitive,
    rawBodyAvailable: bodyAllowed,
  };
  if (!light) out.parsed = parsed;
  if (row.body != null) {
    if (bodyAllowed) out.body = sensitive && !sensitiveAllowed ? redactSensitiveText(row.body) : row.body;
    else if (sensitive) out.bodyPreview = null;
  }
  return out;
}

function listMessages({ user, role, command = {}, permissionKeys = null }) {
  const ctx = { role, permissionKeys };
  const denied = requireSmsPermission(ctx, "bank_sms.messages.view");
  if (denied) return denied;
  const canSummary = permissionAllowed(ctx, "bank_sms.messages.summary.view");
  const canFilter = permissionAllowed(ctx, "bank_sms.messages.filter");
  const canSearch = permissionAllowed(ctx, "bank_sms.messages.search");
  const canBody = permissionAllowed(ctx, "bank_sms.messages.body.view");
  const canSensitive = permissionAllowed(ctx, "bank_sms.messages.sensitive.view");
  const db = openDb();
  const limit = Math.max(1, Math.min(200, Number(command.limit) || 50));
  const where = [];
  const args = [];
  const hasFilters = ["direction", "kind", "bankKey", "category", "from", "to"].some((k) => command[k] && command[k] !== "all") || !!command.search;
  if (hasFilters && !canFilter && !canSearch) return { error: "Permission denied" };
  if (!command.includeAllBanks) where.push("bank_key in ('cbe','telebirr')");
  if (command.unlinked === true) where.push("id not in (select message_id from sms_links where state='linked')");
  if (command.trackedOnly === true) {
    const start = trackingStartMs(db);
    if (start != null) { where.push(smsTimestampExpr() + " >= ?"); args.push(start); }
  }
  if (command.bankKey && command.bankKey !== "all") { where.push("bank_key=?"); args.push(String(command.bankKey)); }
  if (command.kind && command.kind !== "all") { where.push("kind=?"); args.push(String(command.kind)); }
  if (command.direction && command.direction !== "all") {
    if (!canFilter) return { error: "Permission denied" };
    if (!["debit", "credit"].includes(command.direction)) return { error: "Invalid direction filter" };
    where.push("direction=?");
    args.push(command.direction);
  }
  if (command.category && command.category !== "all") { where.push("category=?"); args.push(String(command.category)); }
  if (command.from || command.to) {
    if (!canFilter) return { error: "Permission denied" };
    const from = localDayRange(command.from || command.to);
    const toRaw = command.to || command.from;
    const toRange = localDayRange(toRaw);
    if (!from || !toRange) return { error: "Invalid date filter" };
    if (command.from && command.to) {
      const fromRange = localDayRange(command.from);
      if (!fromRange || fromRange[0] > toRange[0]) return { error: "From date must be before To date" };
    }
    const start = localDayRange(command.from || command.to)[0];
    const end = localDayRange(command.to || command.from)[1];
    where.push(smsTimestampExpr() + " >= ? and " + smsTimestampExpr() + " < ?");
    args.push(start, end);
  }
  if (command.search != null && String(command.search).trim()) {
    if (!canSearch) return { error: "Permission denied" };
    const term = "%" + String(command.search).trim().replace(/[\\%_]/g, (m) => "\\" + m) + "%";
    const fields = ["sender", "reference", "counterparty", "account_number", "bank_key"];
    if (canBody) fields.push("body");
    where.push("(" + fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(" or ") + ")");
    for (let i = 0; i < fields.length; i++) args.push(term);
  }
  if (command.sinceId) { where.push("id>?"); args.push(Number(command.sinceId)); }
  if (command.beforeId) { where.push("id<?"); args.push(Number(command.beforeId)); }
  const whereSql = where.length ? " where " + where.join(" and ") : "";
  const sql = "select * from sms_messages" + whereSql + " order by id desc limit ?";
  args.push(limit + 1);
  const rows = db.prepare(sql).all(...args);
  const hasMore = rows.length > limit;
  if (hasMore) rows.length = limit;
  const light = command.light === true;
  const tracking = trackingSettings({ db });
  const startMs = trackingStartMs(db);
  const linkMap = new Map();
  if (rows.length) {
    const placeholders = rows.map(() => "?").join(",");
    for (const link of db.prepare("select * from sms_links where message_id in (" + placeholders + ")").all(...rows.map(r => r.id))) linkMap.set(link.message_id, link);
  }
  const messages = rows.map((row) => messageSummary(row, {
    bodyAllowed: canBody && !!command.includeBody,
    sensitiveAllowed: canSensitive,
    light,
    trackingStart: startMs,
    purchaseLink: linkMap.get(row.id) || null,
  }));
  const result = { ok: true, messages, page: { limit, hasMore, nextBeforeId: hasMore ? rows.at(-1).id : null }, tracking };
  if (command.includeBody) result.includesBody = canBody;
  if (canSummary) {
    const today = addisDayString();
    const todayRange = localDayRange(today);
    const todayWhere = [smsTimestampExpr() + " >= ? and " + smsTimestampExpr() + " < ?"];
    const todayArgs = [todayRange[0], todayRange[1]];
    result.summary = {
      today: {
        date: today,
        timezone: "Africa/Addis_Ababa",
        ...summaryQuery(db, todayWhere, todayArgs),
      },
      filtered: {
        from: command.from || null,
        to: command.to || null,
        ...summaryQuery(db, where, args.slice(0, args.length - 1)),
      },
    };
  } else {
    result.summary = null;
  }
  // Keep legacy counts shape for existing callers.
  const totals = db.prepare("select count(*) as messages, sum(case when kind='transaction' then 1 else 0 end) as transactions, sum(case when kind='notice' then 1 else 0 end) as notices, sum(case when direction='debit' then 1 else 0 end) as debits, sum(case when direction='credit' then 1 else 0 end) as credits, sum(case when enrichment_status='ok' then 1 else 0 end) as enriched from sms_messages").get() || {};
  result.counts = {
    messages: Number(totals.messages || 0),
    transactions: Number(totals.transactions || 0),
    notices: Number(totals.notices || 0),
    debits: Number(totals.debits || 0),
    credits: Number(totals.credits || 0),
    enriched: Number(totals.enriched || 0),
  };
  return result;
}

function getMessage({ user, role, command = {}, permissionKeys = null }) {
  const ctx = { role, permissionKeys };
  const denied = requireSmsPermission(ctx, "bank_sms.messages.detail");
  if (denied) return denied;
  const id = Number(command.id);
  if (!Number.isFinite(id)) return { error: "Provide a message id" };
  const db = openDb();
  const row = db.prepare("select * from sms_messages where id=?").get(id);
  if (!row) return { error: "SMS message not found" };
  const canBody = permissionAllowed(ctx, "bank_sms.messages.body.view");
  const canSensitive = permissionAllowed(ctx, "bank_sms.messages.sensitive.view");
  const tracking = trackingSettings({ db });
  const purchaseLink = db.prepare("select * from sms_links where message_id=?").get(id) || null;
  const out = messageSummary(row, { bodyAllowed: canBody, sensitiveAllowed: canSensitive, light: false, trackingStart: trackingStartMs(db), purchaseLink });
  out.body = canBody ? (out.isSensitive && !canSensitive ? redactSensitiveText(row.body) : row.body) : undefined;
  if (!canBody) out.bodyRestricted = true;
  out.sensitiveRedacted = out.isSensitive && !canSensitive;
  out.enrichment = (() => { try { return JSON.parse(row.enrichment_json || "null"); } catch { return null; } })();
  return { ok: true, message: out, tracking };
}

async function requestEnrich({ user, role, command = {}, permissionKeys = null }) {
  const denied = requireSmsPermission({ role, permissionKeys }, "bank_sms.messages.enrich");
  if (denied) return denied;
  if (command.url) {
    const result = await links.enrichUrl(command.url);
    return { ok: true, enrichment: result };
  }
  const ids = Array.isArray(command.ids) ? command.ids.slice(0, 20) : (command.id ? [command.id] : []);
  if (!ids.length) return { error: "Provide a message id or url" };
  const out = [];
  for (const id of ids) out.push(await enrichMessage(Number(id), { force: !!command.force }));
  return { ok: true, results: out };
}

function linkRow(db, messageId) {
  return db.prepare("select * from sms_links where message_id=?").get(messageId) || null;
}
function linkTransaction({ user, role, command = {}, permissionKeys = null, state = null }) {
  const allowed = role === "Admin" || role === "Finance & Accounting";
  if (!allowed) return { error: "Permission denied" };
  const db = openDb();
  const messageId = Number(command.messageId ?? command.id);
  const purchaseId = Number(command.purchaseId);
  if (!Number.isFinite(messageId) || !Number.isFinite(purchaseId)) return { error: "Provide an SMS message and purchase" };
  const message = db.prepare("select * from sms_messages where id=?").get(messageId);
  if (!message) return { error: "SMS message not found" };
  if (message.kind !== "transaction") return { error: "Only transaction messages can connect to a purchase" };
  if (message.direction !== "credit") return { error: "Only credited payments can connect to a purchase" };
  const existing = linkRow(db, messageId);
  if (existing && existing.state === "linked") return { error: "This SMS transaction is already connected" };
  if (existing && existing.state === "classified") return { error: "This SMS transaction has already been classified" };
  const purchase = state && Array.isArray(state.purchases) ? state.purchases.find(p => p.id === purchaseId) : null;
  if (state && !purchase) return { error: "Purchase not found" };
  if (purchase && purchase.state === "Reversed") return { error: "Reversed purchases cannot connect to an SMS transaction" };
  let paymentId = command.paymentId != null ? Number(command.paymentId) : null;
  if (paymentId == null && purchase) {
    const payments = Array.isArray(purchase.payments) ? purchase.payments : purchase.payment ? [purchase.payment] : [];
    paymentId = payments.length ? (payments.at(-1).id || payments.length) : null;
  }
  if (purchase) {
    const duplicate = db.prepare("select * from sms_links where state='linked' and purchase_id=? and message_id<>? and (payment_id is ? or payment_id=?)")
      .get(purchaseId, messageId, paymentId, paymentId);
    if (duplicate) return { error: "This purchase payment is already connected to another SMS transaction" };
  }
  const messageRef = canonicalReference(message.reference);
  if (messageRef && state && Array.isArray(state.purchases)) {
    for (const other of state.purchases) {
      if (!other || other.id === purchaseId || other.state === "Reversed") continue;
      const payments = Array.isArray(other.payments) && other.payments.length ? other.payments : other.payment ? [other.payment] : [];
      if (payments.some(p => canonicalReference(p.reference) === messageRef)) {
        return { error: "Transaction ID already recorded ? Open purchase #" + other.id };
      }
    }
  }
  const now = nowIso();
  db.prepare("insert into sms_links(message_id,purchase_id,payment_id,state,category,reason,linked_by,linked_at,created_at) values(?,?,?,'linked',null,?,?,?,?) on conflict(message_id) do update set purchase_id=excluded.purchase_id,payment_id=excluded.payment_id,state='linked',category=null,reason=excluded.reason,linked_by=excluded.linked_by,linked_at=excluded.linked_at")
    .run(messageId, purchaseId, paymentId, cleanText(command.reason || "", 300) || null, user, now, now);
  return { ok: true, link: { messageId, purchaseId, paymentId, state: "linked", linkedBy: user, linkedAt: now } };
}
function classifyTransaction({ user, role, command = {} }) {
  if (role !== "Admin") return { error: "Administrator required" };
  const db = openDb();
  const messageId = Number(command.messageId ?? command.id);
  if (!Number.isFinite(messageId)) return { error: "Provide an SMS message id" };
  const message = db.prepare("select * from sms_messages where id=?").get(messageId);
  if (!message) return { error: "SMS message not found" };
  if (message.kind !== "transaction") return { error: "Only transaction messages can be classified" };
  const existing = linkRow(db, messageId);
  if (existing && existing.state === "linked") return { error: "Connected transactions cannot be classified" };
  const category = cleanText(command.category || "Other", 80) || "Other";
  const reason = cleanText(command.reason || "", 300);
  if (!reason) return { error: "Give a reason for classifying this transaction" };
  const now = nowIso();
  db.prepare("insert into sms_links(message_id,purchase_id,payment_id,state,category,reason,linked_by,linked_at,created_at) values(?,null,null,'classified',?,?,?,?,?) on conflict(message_id) do update set state='classified',category=excluded.category,reason=excluded.reason,linked_by=excluded.linked_by,linked_at=excluded.linked_at")
    .run(messageId, category, reason, user, now, now);
  return { ok: true, classification: { messageId, category, reason, state: "classified", classifiedBy: user, classifiedAt: now } };
}
function canonicalReference(value) {
  return String(value ?? "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]+/g, "");
}
function matchPurchases({ user, role, command = {}, permissionKeys = null, state = null }) {
  const allowed = role === "Admin" || role === "Finance & Accounting" || role === "F&B"
    || (Array.isArray(permissionKeys) && permissionKeys.includes("bank_sms.messages.view"));
  if (!allowed) return { error: "Permission denied" };
  if (!state) return { error: "Workspace state is unavailable" };
  const db = openDb();
  const messageId = command.messageId != null ? Number(command.messageId) : null;
  let target = null;
  if (messageId != null) {
    const row = db.prepare("select * from sms_messages where id=?").get(messageId);
    if (!row) return { error: "SMS message not found" };
    target = { id: row.id, reference: row.reference, amount: row.amount, direction: row.direction, bankKey: row.bank_key, counterparty: row.counterparty, occurredAt: row.occurred_at };
  } else {
    target = { reference: command.reference || null, amount: command.amount ?? null, bankKey: command.bankKey || null, direction: command.direction || "credit" };
  }
  const targetRef = canonicalReference(target.reference);
  const linkedElsewhere = new Set();
  for (const link of db.prepare("select * from sms_links where state='linked'").all()) if (link.message_id !== messageId) linkedElsewhere.add(link.purchase_id);
  const candidates = [];
  for (const b of state.purchases || []) {
    if (!b || b.state === "Reversed" || linkedElsewhere.has(b.id)) continue;
    const payments = Array.isArray(b.payments) ? b.payments : b.payment ? [b.payment] : [];
    let score = 0;
    const reasons = [];
    const refs = [b.ref, b.invoiceReference, ...payments.map(p => p.reference)].filter(Boolean);
    if (targetRef && refs.some(r => canonicalReference(r) === targetRef)) { score += 100; reasons.push("Reference matches"); }
    const total = Number(b.net || 0) + Number(b.vat || 0);
    const amount = Number(target.amount || 0) * 100;
    if (amount > 0 && (Math.abs(total - amount) < 1 || payments.some(p => Math.abs(Number(p.amount || 0) - amount) < 1))) { score += 40; reasons.push("Amount matches"); }
    const targetName = canonicalReference(target.counterparty);
    const supplier = (state.suppliers || []).find(x => x.id === +b.supplierId);
    const names = [supplier?.name, ...(supplier?.bankAccounts || []).map(a => a.holderName)].filter(Boolean).map(canonicalReference);
    if (targetName && names.some(n => n && (n === targetName || n.includes(targetName) || targetName.includes(n)))) { score += 20; reasons.push("Receiver name matches"); }
    if (score > 0) candidates.push({ purchaseId: b.id, supplier: b.supplier, ref: b.ref, amount: total, paid: Number(b.paidAmount || 0), balanceDue: Math.max(0, total - Number(b.paidAmount || b.payment?.amount || 0)), purchaseType: b.purchaseType, score, reasons });
  }
  candidates.sort((a, b) => b.score - a.score || b.purchaseId - a.purchaseId);
  return { ok: true, target, candidates: candidates.slice(0, 20) };
}
function autoLinkReference({ reference, purchaseId, paymentId = null, user = "system", purchase = null }) {
  const ref = canonicalReference(reference);
  if (!ref || !purchaseId) return { ok: true, linked: false };
  const db = openDb();
  const startMs = trackingStartMs(db);
  const rows = db.prepare("select id, reference, direction, parsed_json, sms_timestamp_ms from sms_messages where kind='transaction' and direction='credit' and reference is not null order by id desc limit 500").all();
  const match = rows.find(row => canonicalReference(row.reference) === ref && !linkRow(db, row.id) && (startMs == null || row.sms_timestamp_ms == null || row.sms_timestamp_ms >= startMs));
  if (!match) return { ok: true, linked: false };
  const existing = db.prepare("select * from sms_links where state='linked' and purchase_id=? and payment_id is ? and message_id<>?").get(Number(purchaseId), paymentId, match.id);
  if (existing) return { ok: true, linked: false, reason: "already connected" };
  const now = nowIso();
  db.prepare("insert into sms_links(message_id,purchase_id,payment_id,state,category,reason,linked_by,linked_at,created_at) values(?,?,?,'linked',null,?,?,?,?) on conflict(message_id) do nothing")
    .run(match.id, Number(purchaseId), paymentId, "Auto-connected by transaction reference", user, now, now);
  return { ok: true, linked: true, messageId: match.id, purchaseId: Number(purchaseId), paymentId };
}
function findUnlinkedMatches({ user, role, command = {}, permissionKeys = null }) {
  const allowed = role === "Admin" || role === "Finance & Accounting" || role === "F&B"
    || (Array.isArray(permissionKeys) && permissionKeys.includes("bank_sms.messages.view"));
  if (!allowed) return { error: "Permission denied" };
  const db = openDb();
  const ref = canonicalReference(command.reference);
  const amount = command.amount != null && Number.isFinite(Number(command.amount)) ? Number(command.amount) : null;
  const rows = db.prepare("select m.* from sms_messages m left join sms_links l on l.message_id=m.id where m.kind='transaction' and m.direction='credit' and (l.message_id is null or l.state='unlinked') order by m.id desc limit 200").all();
  const matches = [];
  for (const row of rows) {
    let score = 0;
    const reasons = [];
    if (ref && canonicalReference(row.reference) === ref) { score += 100; reasons.push("Reference matches"); }
    const rowAmount = Number(row.amount || 0) * 100;
    if (amount != null && rowAmount > 0 && Math.abs(rowAmount - amount * 100) < 1) { score += 50; reasons.push("Amount matches"); }
    if (!ref && amount == null) continue;
    if (score > 0) matches.push({ messageId: row.id, bankKey: row.bank_key, amount: row.amount, reference: row.reference, counterparty: row.counterparty, direction: row.direction, score, reasons, tracked: trackingStartMs(db) == null || (row.sms_timestamp_ms == null || row.sms_timestamp_ms >= trackingStartMs(db)) });
  }
  matches.sort((a, b) => b.score - a.score || b.messageId - a.messageId);
  return { ok: true, matches: matches.slice(0, 20) };
}
module.exports = {
  registerSource,
  sourceStatus,
  revokeSource,
  authSource,
  touchSource,
  ingest,
  listMessages,
  getMessage,
  requestEnrich,
  permissionAllowed,
  enrichMessage,
  enqueueEnrichment,
  waitForEnrichmentIdle,
  _applyEnrichment: applyEnrichment,
  reparseStoredMessages,
  enqueuePendingEnrichment,
  _resolveDbPath: resolveDbPath,
  _openDb: openDb,
  trackingSettings,
  setTrackingStart,
  trackingStartMs,
  linkTransaction,
  classifyTransaction,
  matchPurchases,
  autoLinkReference,
  findUnlinkedMatches,
};

