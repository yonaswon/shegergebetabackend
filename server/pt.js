// PT costs: petty-cash-style fund deposited by Admin and spent by Finance/Admin.
// All values are integer cents. Records are immutable; corrections use reversals.
const crypto = require("node:crypto");

const ACCOUNT = 1150;
const DEFAULT_CATEGORIES = [
  { id: 1, name: "Direct purchase", account: 5100, active: true },
  { id: 2, name: "Transport fee", account: 5090, active: true },
  { id: 3, name: "Service cost", account: 5050, active: true },
  { id: 4, name: "Other cost", account: 5050, active: true },
];
const SOURCES = { 1000: "Safe", 1040: "Bank" };
const MIME = {
  "image/jpeg": { ext: "jpg", max: 1_500_000, magic: (b) => b.length > 2 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": { ext: "png", max: 1_500_000, magic: (b) => b.length > 7 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  "image/webp": { ext: "webp", max: 1_500_000, magic: (b) => b.length > 11 && b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP" },
  "application/pdf": { ext: "pdf", max: 4_000_000, magic: (b) => b.length > 4 && b.subarray(0, 5).toString() === "%PDF-" },
};
const KINDS = ["Receipt photo", "Bank slip / proof", "Document", "Other"];

function init(s) {
  Object.assign(s.accounts, {
    1150: s.accounts[1150] || "PT cash fund",
    5090: s.accounts[5090] || "Transport fees",
    5100: s.accounts[5100] || "PT direct purchases",
  });
  s.ptFiles ||= {};
  if (!s.pt) {
    s.pt = {
      version: 1,
      categories: DEFAULT_CATEGORIES.map((x) => ({ ...x })),
      deposits: [],
      costs: [],
    };
  }
  s.pt.categories ||= DEFAULT_CATEGORIES.map((x) => ({ ...x }));
  s.pt.deposits ||= [];
  s.pt.costs ||= [];
}

function balance(s, date) {
  return s.journals
    .filter((j) => j.state === "Posted" && (!date || j.date <= date))
    .flatMap((j) => j.lines)
    .reduce((n, [a, v]) => n + (+a === ACCOUNT ? v : 0), 0);
}

function hasActivity(s, date) {
  const p = s.pt;
  return !!p && (p.costs.some((x) => x.date === date) || p.deposits.some((x) => x.date === date));
}

function nextNo(prefix, list) {
  const max = list.reduce((n, x) => {
    const m = /^([A-Z]+)-(\d+)$/.exec(String(x.no || ""));
    return m && m[1] === prefix ? Math.max(n, +m[2]) : n;
  }, 0);
  return prefix + "-" + String(max + 1).padStart(4, "0");
}

function text(v, label, max = 200, required = true) {
  const out = String(v ?? "").trim();
  if (required) check(out, "Enter " + label);
  if (out.length > max) throw Error(label + " is too long");
  return out;
}

function check(v, message) {
  if (!v) throw Error(message);
}

function recordDay(s, date, today) {
  check(date === today, "PT entries use the current business day");
  const day = (s.ops?.days || []).find((d) => d.date === date);
  check(day && day.status === "Open", "Open the business day first");
  check(!day.checks?.["PT costs"], "PT costs are already confirmed for this day");
  return day;
}

function prepareFiles(s, input, fallbackKind) {
  const rows = Array.isArray(input) ? input : [];
  check(rows.length <= 5, "Attach up to 5 files");
  const meta = [], files = {};
  for (const row of rows) {
    const mime = String(row?.mime || "").toLowerCase();
    const spec = MIME[mime];
    check(spec, "Attach JPEG, PNG, WebP or PDF files only");
    const data = String(row?.data || "");
    check(/^[A-Za-z0-9+/]+={0,2}$/.test(data) && data.length < 8_000_000, "Invalid attachment");
    const buf = Buffer.from(data, "base64");
    check(buf.length > 0 && buf.length <= spec.max, "Attachment is too large");
    check(spec.magic(buf), "Attachment content does not match its file type");
    const fileName = String(row?.fileName || "attachment." + spec.ext).trim().replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) || "attachment." + spec.ext;
    const kind = KINDS.includes(row?.kind) ? row.kind : fallbackKind || "Document";
    const id = crypto.randomUUID();
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    meta.push({ fileId: id, fileName, mime, kind, bytes: buf.length, hash });
    files[id] = { mime, data };
  }
  return { meta, files };
}

function deposit(ctx) {
  const { s, c, d, today, user, check: ck, add, journal, balance: bal, money } = ctx;
  ck(ctx.admin, "Admin access required");
  recordDay(s, d, today);
  const n = money(c.amount);
  const source = +c.source;
  ck(Object.hasOwn(SOURCES, source), "Choose Safe or Bank as the PT funding source");
  ck(bal(source) >= n, "Insufficient " + SOURCES[source] + " balance");
  const reference = text(c.reference, "a reference", 100);
  const note = text(c.note, "a note", 300, false);
  const { meta, files } = prepareFiles(s, c.attachments, "Bank slip / proof");
  if (source === 1040) ck(meta.length > 0, "Attach the bank slip for a bank deposit");
  Object.assign(s.ptFiles, files);
  const j = journal("PT fund deposit Â· " + SOURCES[source] + " Â· " + reference, [
    [ACCOUNT, n],
    [source, -n],
  ]);
  const rec = add(s.pt.deposits, {
    no: nextNo("PTF", s.pt.deposits),
    amount: n,
    source,
    sourceName: SOURCES[source],
    reference,
    note,
    status: "Recorded",
    proof: meta.map((m) => ({ ...m, actor: user, at: new Date().toISOString() })),
    createdAt: new Date().toISOString(),
    journal: j.id,
  });
  // add() has already pushed the record; make sure date/actor are present for old callers.
  rec.date = d;
  rec.actor = user;
  const day = s.ops.days.find((x) => x.date === d);
  if (day) day.ptActivity = true;
  return "PT fund " + rec.no + " Â· ETB " + (n / 100).toFixed(2) + " from " + SOURCES[source];
}

function cost(ctx) {
  const { s, c, d, today, user, check: ck, add, journal, balance: bal, money } = ctx;
  recordDay(s, d, today);
  const n = money(c.amount);
  ck(n <= bal(ACCOUNT, today), "PT fund balance is ETB " + (bal(ACCOUNT, today) / 100).toFixed(2) + ". Deposit more or reduce the amount.");
  const category = s.pt.categories.find((x) => x.id === +c.categoryId && x.active);
  ck(category, "Choose an active PT category");
  ck(s.accounts[category.account] && +category.account >= 5000 && +category.account < 6000, "Category must use an expense account");
  const payee = text(c.payee, "who was paid", 120);
  const reason = text(c.reason, "a reason or description", 300);
  const reference = text(c.reference, "a reference", 80, false);
  const { meta, files } = prepareFiles(s, c.attachments, "Receipt photo");
  const exception = text(c.noDocumentReason, "why no document is available", 300, false);
  ck(meta.length > 0 || exception, "Attach proof or explain why no document is available");
  Object.assign(s.ptFiles, files);
  const j = journal("PT cost Â· " + category.name + " Â· " + payee, [
    [category.account, n],
    [ACCOUNT, -n],
  ]);
  const rec = add(s.pt.costs, {
    no: nextNo("PT", s.pt.costs),
    amount: n,
    categoryId: category.id,
    categoryName: category.name,
    account: category.account,
    payee,
    reason,
    reference,
    invoice: "Non-invoice",
    status: "Recorded",
    attachments: meta.map((m) => ({ ...m, actor: user, at: new Date().toISOString() })),
    proofException: meta.length ? null : { reason: exception, actor: user, at: new Date().toISOString() },
    createdAt: new Date().toISOString(),
    journal: j.id,
  });
  rec.date = d;
  rec.actor = user;
  const day = s.ops.days.find((x) => x.date === d);
  if (day) day.ptActivity = true;
  return "PT cost " + rec.no + " Â· ETB " + (n / 100).toFixed(2) + " Â· " + category.name;
}

function reverse(ctx) {
  const { s, c, d, today, user, check: ck, journal, balance: bal, name } = ctx;
  recordDay(s, d, today);
  const kind = c.kind === "deposit" ? "deposit" : "cost";
  const list = kind === "deposit" ? s.pt.deposits : s.pt.costs;
  const rec = list.find((x) => x.id === +c.id);
  ck(rec, "PT record not found");
  ck(rec.status === "Recorded" && !rec.reversed, "PT record is already reversed");
  ck(!rec.reversed, "PT record is already reversed");
  const reason = name(c.reason);
  if (kind === "deposit") {
    ck(ctx.admin, "Admin access required to reverse a PT deposit");
    ck(bal(ACCOUNT, today) >= rec.amount, "PT fund balance is too low to reverse this deposit");
    const j = journal("Reverse PT fund " + rec.no + " Â· " + reason, [
      [rec.source, rec.amount],
      [ACCOUNT, -rec.amount],
    ]);
    Object.assign(rec, { status: "Reversed", reversed: { actor: user, at: new Date().toISOString(), reason, journal: j.id, date: d } });
    return "Reversed " + rec.no;
  }
  const j = journal("Reverse PT cost " + rec.no + " Â· " + reason, [
    [ACCOUNT, rec.amount],
    [rec.account, -rec.amount],
  ]);
  Object.assign(rec, { status: "Reversed", reversed: { actor: user, at: new Date().toISOString(), reason, journal: j.id, date: d } });
  return "Reversed " + rec.no;
}

function category(ctx) {
  const { s, c, check: ck, name, admin } = ctx;
  ck(admin, "Admin access required");
  const label = name(c.name).replace(/\s+/g, " ").slice(0, 60);
  const account = +c.account;
  ck(s.accounts[account] && account >= 5000 && account < 6000, "Choose an expense account (5xxx)");
  ck(!s.pt.categories.some((x) => x.id !== +c.id && x.name.toLowerCase() === label.toLowerCase()), "Category name already in use");
  const activeCount = s.pt.categories.filter((x) => x.active && x.id !== +c.id).length;
  const active = c.active !== false;
  if (!active) ck(activeCount >= 1, "Keep at least one active PT category");
  if (c.id) {
    const row = s.pt.categories.find((x) => x.id === +c.id);
    ck(row, "Category not found");
    Object.assign(row, { name: label, account, active });
    return "PT category Â· " + label;
  }
  const id = s.pt.categories.reduce((n, x) => Math.max(n, x.id), 0) + 1;
  s.pt.categories.push({ id, name: label, account, active });
  return "PT category Â· " + label;
}

function apply(ctx) {
  if (ctx.action === "ptDeposit") return deposit(ctx);
  if (ctx.action === "ptCost") return cost(ctx);
  if (ctx.action === "ptReverse") return reverse(ctx);
  if (ctx.action === "ptCategory") return category(ctx);
  throw Error("Unknown PT action");
}

function evidence(s, record, id, fileId) {
  const kind = record === "deposit" ? "deposit" : "cost";
  const row = (kind === "deposit" ? s.pt?.deposits : s.pt?.costs)?.find((x) => x.id === +id);
  check(row, "PT record not found");
  const list = kind === "deposit" ? row.proof || [] : row.attachments || [];
  const file = list.find((x) => x.fileId === fileId);
  check(file && s.ptFiles?.[fileId], "Attachment not found");
  return { fileName: file.fileName, mime: file.mime, data: s.ptFiles[fileId].data };
}

function project(s, today) {
  const p = s.pt || { categories: [], deposits: [], costs: [] };
  const month = today.slice(0, 7);
  const activeCosts = p.costs.filter((x) => x.status === "Recorded");
  const activeDeposits = p.deposits.filter((x) => x.status === "Recorded");
  return {
    categories: p.categories,
    balance: balance(s, today),
    costs: p.costs,
    deposits: p.deposits,
    summary: {
      month,
      funded: activeDeposits.filter((x) => x.date.startsWith(month)).reduce((n, x) => n + x.amount, 0),
      spent: activeCosts.filter((x) => x.date.startsWith(month)).reduce((n, x) => n + x.amount, 0),
      costs: activeCosts.filter((x) => x.date.startsWith(month)).length,
    },
  };
}

module.exports = { ACCOUNT, DEFAULT_CATEGORIES, SOURCES, MIME, init, balance, hasActivity, apply, evidence, project };
