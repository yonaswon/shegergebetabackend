// PT costs: petty-cash-style fund deposited by Admin and spent through PT costs
// and PT material purchases. Materials are a separate catalog (not main inventory).
// All values are integer cents. Approved records post one journal; corrections use reversals.
const crypto = require("node:crypto");

const ACCOUNT = 1150;
const DEFAULT_CATEGORIES = [
  { id: 1, name: "Direct purchase", account: 5100, active: true, parentId: null },
  { id: 2, name: "Transport fee", account: 5090, active: true, parentId: null },
  { id: 3, name: "Service cost", account: 5050, active: true, parentId: null },
  { id: 4, name: "Other cost", account: 5050, active: true, parentId: null },
];
const SOURCES = { 1000: "Safe", 1040: "Bank" };
const MIME = {
  "image/jpeg": { ext: "jpg", max: 1_500_000, magic: (b) => b.length > 2 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": { ext: "png", max: 1_500_000, magic: (b) => b.length > 7 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  "image/webp": { ext: "webp", max: 1_500_000, magic: (b) => b.length > 11 && b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP" },
  "application/pdf": { ext: "pdf", max: 4_000_000, magic: (b) => b.length > 4 && b.subarray(0, 5).toString() === "%PDF-" },
};
const KINDS = ["Receipt photo", "Bank slip / proof", "Document", "Other"];
const PENDING_FB = "Pending F&B";
const PENDING_ADMIN = "Pending Admin";
const APPROVED = "Approved";
const ACTIVE_STATUS = new Set([APPROVED, "Recorded"]);
const PENDING_STATUS = new Set([PENDING_FB, PENDING_ADMIN]);

function init(s) {
  Object.assign(s.accounts, {
    1150: s.accounts[1150] || "PT cash fund",
    5090: s.accounts[5090] || "Transport fees",
    5100: s.accounts[5100] || "PT direct purchases",
  });
  s.ptFiles ||= {};
  if (!s.pt) {
    s.pt = {
      version: 2,
      categories: DEFAULT_CATEGORIES.map((x) => ({ ...x })),
      deposits: [],
      costs: [],
      materials: [],
      purchases: [],
    };
  }
  s.pt.version ||= 2;
  s.pt.categories ||= DEFAULT_CATEGORIES.map((x) => ({ ...x }));
  for (const c of s.pt.categories) c.parentId ??= null;
  s.pt.deposits ||= [];
  s.pt.costs ||= [];
  s.pt.materials ||= [];
  s.pt.purchases ||= [];
}

function balance(s, date) {
  return s.journals
    .filter((j) => j.state === "Posted" && (!date || j.date <= date))
    .flatMap((j) => j.lines)
    .reduce((n, [a, v]) => n + (+a === ACCOUNT ? v : 0), 0);
}

function hasActivity(s, date) {
  const p = s.pt;
  return !!p && (
    p.costs.some((x) => x.date === date) ||
    (p.purchases || []).some((x) => x.date === date) ||
    p.deposits.some((x) => x.date === date)
  );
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

function categoryAccount(s, categoryId) {
  const category = s.pt.categories.find((x) => x.id === +categoryId && x.active !== false);
  check(category, "Choose an active PT category");
  const account = +category.account || 0;
  check(s.accounts[account] && account >= 5000 && account < 6000, "Category must use an expense account");
  return category;
}

function materialById(s, id) {
  const row = s.pt.materials.find((x) => x.id === +id);
  check(row, "Choose a PT material or service");
  return row;
}

function roundQty(v) {
  const n = Number(v);
  check(Number.isFinite(n) && n > 0 && n <= 1_000_000_000, "Enter a positive quantity");
  return Math.round(n * 1000) / 1000;
}

function purchaseHistory(s, materialId) {
  const list = (s.pt.purchases || [])
    .filter((x) => x.materialId === +materialId && x.status !== "Rejected")
    .slice()
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || (b.id || 0) - (a.id || 0));
  const active = list.filter((x) => ACTIVE_STATUS.has(x.status) || PENDING_STATUS.has(x.status));
  const last = active[0] || null;
  const dates = [...new Set(active.map((x) => x.date))].sort();
  let avgIntervalDays = null;
  if (dates.length >= 2) {
    const diffs = [];
    for (let i = 1; i < dates.length; i++)
      diffs.push(Math.round((Date.parse(dates[i] + "T00:00:00Z") - Date.parse(dates[i - 1] + "T00:00:00Z")) / 86400000));
    avgIntervalDays = Math.round(diffs.reduce((n, v) => n + v, 0) / diffs.length);
  }
  const lastBought = last ? {
    date: last.date,
    vendor: last.vendor || last.payee || "",
    qty: last.qty,
    unit: last.unit,
    unitPrice: last.unitPrice,
    amount: last.amount,
    reference: last.reference || "",
    no: last.no,
    status: last.status,
  } : null;
  return {
    materialId: +materialId,
    count: active.length,
    totalSpent: active.filter((x) => ACTIVE_STATUS.has(x.status)).reduce((n, x) => n + x.amount, 0),
    lastBought,
    averageIntervalDays: avgIntervalDays,
    nextPurchaseDate: lastBought && avgIntervalDays
      ? new Date(Date.parse(lastBought.date + "T00:00:00Z") + avgIntervalDays * 86400000).toISOString().slice(0, 10)
      : null,
    history: list,
  };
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
  const j = journal("PT fund deposit · " + SOURCES[source] + " · " + reference, [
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
  rec.date = d;
  rec.actor = user;
  const day = s.ops.days.find((x) => x.date === d);
  if (day) day.ptActivity = true;
  return "PT fund " + rec.no + " · ETB " + (n / 100).toFixed(2) + " from " + SOURCES[source];
}

function cost(ctx) {
  const { s, c, d, today, user, check: ck, add, balance: bal, money } = ctx;
  recordDay(s, d, today);
  const n = money(c.amount);
  ck(n > 0, "Enter a positive PT amount");
  ck(n <= bal(ACCOUNT, today), "PT fund balance is ETB " + (bal(ACCOUNT, today) / 100).toFixed(2) + ". Deposit more or reduce the amount.");
  const materialId = c.materialId ? +c.materialId : null;
  const material = materialId ? materialById(s, materialId) : null;
  const category = categoryAccount(s, material ? material.categoryId : c.categoryId);
  const payee = text(c.payee || material?.name, "who was paid", 120);
  const reason = text(c.reason, "a reason or description", 300);
  const reference = text(c.reference, "a reference", 80, false);
  const { meta, files } = prepareFiles(s, c.attachments, "Receipt photo");
  const exception = text(c.noDocumentReason, "why no document is available", 300, false);
  ck(meta.length > 0 || exception, "Attach proof or explain why no document is available");
  Object.assign(s.ptFiles, files);
  const rec = add(s.pt.costs, {
    no: nextNo("PT", s.pt.costs),
    amount: n,
    categoryId: category.id,
    categoryName: category.name,
    account: category.account,
    materialId: material?.id || null,
    materialName: material?.name || "",
    materialKind: material?.kind || "",
    payee,
    reason,
    reference,
    invoice: "Non-invoice",
    status: PENDING_FB,
    approvals: [],
    attachments: meta.map((m) => ({ ...m, actor: user, at: new Date().toISOString() })),
    proofException: meta.length ? null : { reason: exception, actor: user, at: new Date().toISOString() },
    createdAt: new Date().toISOString(),
    journal: null,
  });
  rec.date = d;
  rec.actor = user;
  const day = s.ops.days.find((x) => x.date === d);
  if (day) day.ptActivity = true;
  return "PT cost " + rec.no + " · ETB " + (n / 100).toFixed(2) + " · " + category.name + " · sent to F&B approval";
}

function material(ctx) {
  const { s, c, user, check: ck, text: tx } = ctx;
  init(s);
  const name = (tx ? tx(c.name, "material name", 80) : text(c.name, "material name", 80)).replace(/\s+/g, " ");
  ck(name, "Enter a material or service name");
  ck(!s.pt.materials.some((x) => x.id !== +c.id && x.name.toLowerCase() === name.toLowerCase()), "PT material or service already exists");
  const kind = ["Material", "Service"].includes(c.kind) ? c.kind : "Material";
  const category = categoryAccount(s, c.categoryId);
  const unit = kind === "Material"
    ? text(c.unit, "a unit", 30)
    : (text(c.unit, "a unit", 30, false) || "service");
  const notes = text(c.notes, "notes", 300, false);
  const active = c.active !== false && c.active !== "false" && c.active !== "off";
  if (c.id) {
    const row = s.pt.materials.find((x) => x.id === +c.id);
    ck(row, "PT material not found");
    Object.assign(row, { name, kind, categoryId: category.id, unit, notes, active });
    return "PT material · " + name;
  }
  const id = s.pt.materials.reduce((n, x) => Math.max(n, +x.id || 0), 0) + 1;
  s.pt.materials.push({
    id, name, kind, categoryId: category.id, unit, notes, active,
    createdBy: user, createdAt: new Date().toISOString(),
  });
  return "PT material · " + name;
}

function purchase(ctx) {
  const { s, c, d, today, user, check: ck, add, balance: bal, money } = ctx;
  recordDay(s, d, today);
  const item = materialById(s, c.materialId);
  ck(item.active !== false, "This PT material is inactive");
  const category = categoryAccount(s, item.categoryId);
  const qty = roundQty(c.qty);
  const unit = text(c.unit || item.unit, "unit", 30, false) || item.unit;
  let amount = c.amount === undefined || c.amount === "" ? 0 : money(c.amount);
  let unitPrice = c.unitPrice === undefined || c.unitPrice === "" ? 0 : Math.round(Number(c.unitPrice) * 100);
  if (!amount) {
    ck(unitPrice > 0, "Enter the purchase amount or unit price");
    amount = Math.round(qty * unitPrice);
  }
  ck(amount > 0, "Enter a positive purchase amount");
  if (!unitPrice) unitPrice = Math.round(amount / qty);
  ck(amount <= bal(ACCOUNT, today), "PT fund balance is ETB " + (bal(ACCOUNT, today) / 100).toFixed(2) + ". Deposit more or reduce the amount.");
  const vendor = text(c.vendor || c.payee, "supplier or payee", 120);
  const reference = text(c.reference, "a reference", 80, false);
  const note = text(c.note, "a note", 300, false);
  const { meta, files } = prepareFiles(s, c.attachments, "Receipt photo");
  const exception = text(c.noDocumentReason, "why no document is available", 300, false);
  ck(meta.length > 0 || exception, "Attach proof or explain why no document is available");
  Object.assign(s.ptFiles, files);
  const rec = add(s.pt.purchases, {
    no: nextNo("PTP", s.pt.purchases),
    materialId: item.id,
    materialName: item.name,
    kind: item.kind,
    categoryId: category.id,
    categoryName: category.name,
    account: category.account,
    qty,
    unit,
    unitPrice,
    amount,
    vendor,
    payee: vendor,
    reference,
    note,
    status: PENDING_FB,
    approvals: [],
    invoice: "Non-invoice",
    attachments: meta.map((m) => ({ ...m, actor: user, at: new Date().toISOString() })),
    proofException: meta.length ? null : { reason: exception, actor: user, at: new Date().toISOString() },
    createdAt: new Date().toISOString(),
    journal: null,
  });
  rec.date = d;
  rec.actor = user;
  const day = s.ops.days.find((x) => x.date === d);
  if (day) day.ptActivity = true;
  return "PT purchase " + rec.no + " · " + item.name + " · ETB " + (amount / 100).toFixed(2) + " · sent to F&B approval";
}

function listsFor(kind) {
  // kind: cost | purchase | deposit
  return kind === "deposit" ? "deposits" : kind === "purchase" ? "purchases" : "costs";
}

function findRecord(s, c) {
  const kind = ["deposit", "purchase", "cost"].includes(c.kind) ? c.kind : "cost";
  const list = s.pt[listsFor(kind)] || [];
  const ids = Array.isArray(c.ids) ? c.ids : [c.id];
  return { kind, records: ids.map((id) => list.find((x) => x.id === +id)).filter(Boolean) };
}

function approveOne(ctx, kind, rec, decision) {
  const { s, d, today, user, role, check: ck, journal, name } = ctx;
  ck(rec, "PT record not found");
  ck(rec.status === PENDING_FB || rec.status === PENDING_ADMIN, "PT record is not waiting for approval");
  ck(decision === "approve" || decision === "reject", "Choose approve or reject");
  const reason = decision === "reject" ? text(ctx.c?.reason, "a rejection reason", 300) : "";
  if (rec.status === PENDING_FB) {
    ck(role === "F&B", "F&B approval is required first");
    const entry = { stage: "F&B", decision: decision === "approve" ? "Approved" : "Rejected", actor: user, at: new Date().toISOString(), ...(reason ? { note: reason } : {}) };
    rec.approvals = [...(rec.approvals || []), entry];
    rec.requestRole = "F&B";
    if (decision === "reject") {
      rec.status = "Rejected";
      rec.rejectReason = reason;
      rec.reviewedBy = user;
      rec.reviewedAt = entry.at;
      return "Rejected " + rec.no;
    }
    rec.status = PENDING_ADMIN;
    rec.fbApprovedBy = user;
    rec.fbApprovedAt = entry.at;
    return "F&B approved " + rec.no + " · sent to Admin";
  }
  ck(role === "Admin", "Admin final approval is required");
  recordDay(s, d, today);
  const entry = { stage: "Admin", decision: decision === "approve" ? "Approved" : "Rejected", actor: user, at: new Date().toISOString(), ...(reason ? { note: reason } : {}) };
  if (decision === "reject") {
    rec.approvals = [...(rec.approvals || []), entry];
    rec.status = "Rejected";
    rec.rejectReason = reason;
    rec.reviewedBy = user;
    rec.reviewedAt = entry.at;
    return "Rejected " + rec.no;
  }
  const category = s.pt.categories.find((x) => x.id === rec.categoryId) || { account: rec.account, name: rec.categoryName };
  const account = +rec.account || +category.account;
  ck(s.accounts[account] && account >= 5000 && account < 6000, "PT category expense account is missing");
  const available = ctx.balance(ACCOUNT, today);
  ck(available >= rec.amount, "PT fund balance is ETB " + (available / 100).toFixed(2) + ". Deposit more before approving this record.");
  const memo = kind === "purchase"
    ? "PT purchase · " + (rec.materialName || "") + " · " + (rec.vendor || "")
    : "PT cost · " + (rec.categoryName || category.name) + " · " + (rec.payee || "");
  const j = journal(memo, [[account, rec.amount], [ACCOUNT, -rec.amount]]);
  // Bulk approval can skip an unfunded record. Only log a successful posting.
  rec.approvals = [...(rec.approvals || []), entry];
  rec.journal = j.id;
  rec.account = account;
  rec.status = APPROVED;
  rec.approvedBy = user;
  rec.approvedAt = entry.at;
  if (name) rec.reviewNote = "";
  return "Approved " + rec.no + " · journal #" + j.id;
}

function approve(ctx) {
  const { s, c } = ctx;
  const { kind, records } = findRecord(s, c);
  check(records.length, "PT record not found");
  const detail = [];
  for (const rec of records) detail.push(approveOne(ctx, kind === "cost" ? "cost" : "purchase", rec, c.decision || "approve"));
  return detail.join("; ");
}

function approveAll(ctx) {
  const { s, role, check: ck } = ctx;
  ck(role === "F&B" || role === "Admin", "F&B or Admin approval is required");
  const status = role === "F&B" ? PENDING_FB : PENDING_ADMIN;
  // Older clients send no selection. New clients identify the displayed records
  // by kind and id because a cost and a purchase can share a numeric id.
  const keys = ctx.c.recordKeys;
  ck(keys === undefined || (Array.isArray(keys) && keys.length > 0), "Choose pending PT records");
  const selected = keys === undefined ? null : new Set(keys);
  const list = [];
  for (const [kind, records] of [["cost", s.pt.costs], ["purchase", s.pt.purchases]]) {
    for (const rec of records) {
      if (rec.status === status && (!selected || selected.has(kind + ":" + rec.id))) list.push({ kind, rec });
    }
  }
  ck(!selected || list.length === keys.length, "PT approvals changed. Refresh and review the pending records.");
  ck(list.length, "No pending PT costs for your approval");
  let approved = 0;
  const failed = [];
  for (const { kind, rec } of list) {
    try {
      approveOne(ctx, kind, rec, "approve");
      approved++;
    } catch (e) {
      failed.push(rec.no + ": " + e.message);
    }
  }
  return "Approved " + approved + " PT record" + (approved === 1 ? "" : "s") +
    (failed.length ? " · skipped " + failed.length + " (" + failed.slice(0, 3).join("; ") + ")" : "");
}

function reverse(ctx) {
  const { s, c, d, today, user, check: ck, journal, balance: bal, name } = ctx;
  recordDay(s, d, today);
  const kind = ["deposit", "purchase"].includes(c.kind) ? c.kind : "cost";
  const list = s.pt[listsFor(kind)] || [];
  const rec = list.find((x) => x.id === +c.id);
  ck(rec, "PT record not found");
  ck((ACTIVE_STATUS.has(rec.status) || (kind === "deposit" && rec.status === "Recorded")) && !rec.reversed, "PT record is already reversed or not approved");
  const reason = name(c.reason);
  if (kind === "deposit") {
    ck(ctx.admin, "Admin access required to reverse a PT deposit");
    ck(bal(ACCOUNT, today) >= rec.amount, "PT fund balance is too low to reverse this deposit");
    const j = journal("Reverse PT fund " + rec.no + " · " + reason, [
      [rec.source, rec.amount],
      [ACCOUNT, -rec.amount],
    ]);
    Object.assign(rec, { status: "Reversed", reversed: { actor: user, at: new Date().toISOString(), reason, journal: j.id, date: d } });
    return "Reversed " + rec.no;
  }
  ck(rec.journal, "Only posted PT records can be reversed");
  const j = journal("Reverse " + (kind === "purchase" ? "PT purchase " : "PT cost ") + rec.no + " · " + reason, [
    [ACCOUNT, rec.amount],
    [rec.account, -rec.amount],
  ]);
  Object.assign(rec, { status: "Reversed", reversed: { actor: user, at: new Date().toISOString(), reason, journal: j.id, date: d } });
  return "Reversed " + rec.no;
}

function category(ctx) {
  const { s, c, check: ck, name } = ctx;
  const label = name(c.name).replace(/\s+/g, " ").slice(0, 60);
  const account = +c.account;
  ck(s.accounts[account] && account >= 5000 && account < 6000, "Choose an expense account (5xxx)");
  ck(!s.pt.categories.some((x) => x.id !== +c.id && x.name.toLowerCase() === label.toLowerCase()), "Category name already in use");
  const activeCount = s.pt.categories.filter((x) => x.active && x.id !== +c.id).length;
  const active = c.active !== false;
  if (!active) ck(activeCount >= 1, "Keep at least one active PT category");
  let parentId = c.parentId === "" || c.parentId == null ? null : +c.parentId;
  if (parentId) {
    ck(parentId !== +c.id, "Category cannot be its own parent");
    ck(s.pt.categories.some((x) => x.id === parentId), "Parent category not found");
  }
  if (c.id) {
    const row = s.pt.categories.find((x) => x.id === +c.id);
    ck(row, "Category not found");
    Object.assign(row, { name: label, account, active, parentId });
    return "PT category · " + label;
  }
  const id = s.pt.categories.reduce((n, x) => Math.max(n, x.id), 0) + 1;
  s.pt.categories.push({ id, name: label, account, active, parentId });
  return "PT category · " + label;
}

function apply(ctx) {
  const action = ctx.action || ctx.c?.action;
  if (action === "ptDeposit") return deposit(ctx);
  if (action === "ptCost") return cost(ctx);
  if (action === "ptMaterial") return material(ctx);
  if (action === "ptPurchase") return purchase(ctx);
  if (action === "ptApprove") return approve(ctx);
  if (action === "ptApproveAll") return approveAll(ctx);
  if (action === "ptReverse") return reverse(ctx);
  if (action === "ptCategory") return category(ctx);
  throw Error("Unknown PT action");
}

function evidence(s, record, id, fileId) {
  const kind = ["deposit", "purchase"].includes(record) ? record : "cost";
  const row = (s.pt?.[listsFor(kind)] || []).find((x) => x.id === +id);
  check(row, "PT record not found");
  const list = kind === "deposit" ? row.proof || [] : row.attachments || [];
  const file = list.find((x) => x.fileId === fileId);
  check(file && s.ptFiles?.[fileId], "Attachment not found");
  return { fileName: file.fileName, mime: file.mime, data: s.ptFiles[fileId].data };
}

function project(s, today) {
  init(s);
  const p = s.pt;
  const month = today.slice(0, 7);
  const activeCosts = p.costs.filter((x) => ACTIVE_STATUS.has(x.status) && !x.reversed);
  const activePurchases = p.purchases.filter((x) => ACTIVE_STATUS.has(x.status) && !x.reversed);
  const activeDeposits = p.deposits.filter((x) => x.status === "Recorded");
  const pending = [...p.costs, ...p.purchases].filter((x) => PENDING_STATUS.has(x.status));
  const history = {};
  for (const m of p.materials) history[m.id] = purchaseHistory(s, m.id);
  return {
    categories: p.categories,
    materials: p.materials.map((m) => ({
      ...m,
      categoryName: p.categories.find((c) => c.id === m.categoryId)?.name || "",
      ...history[m.id],
    })),
    purchases: p.purchases,
    costs: p.costs,
    deposits: p.deposits,
    approvals: [
      ...p.costs.map((x) => ({ ...x, recordKind: "cost" })),
      ...p.purchases.map((x) => ({ ...x, recordKind: "purchase" })),
    ].filter((x) => PENDING_STATUS.has(x.status) || x.status === "Rejected" || x.approvals?.length)
      .sort((a, b) => String(b.createdAt || b.date).localeCompare(String(a.createdAt || a.date))),
    purchaseHistory: history,
    lastBought: Object.fromEntries(p.materials.map((m) => [m.id, history[m.id]?.lastBought || null])),
    balance: balance(s, today),
    pending: pending.map((x) => ({
      recordKind: p.purchases.includes(x) ? "purchase" : "cost",
      id: x.id, no: x.no, amount: x.amount, status: x.status,
      categoryName: x.categoryName, materialName: x.materialName || "",
    })),
    summary: {
      month,
      funded: activeDeposits.filter((x) => x.date.startsWith(month)).reduce((n, x) => n + x.amount, 0),
      spent: [...activeCosts, ...activePurchases].filter((x) => x.date.startsWith(month)).reduce((n, x) => n + x.amount, 0),
      costs: activeCosts.filter((x) => x.date.startsWith(month)).length + activePurchases.filter((x) => x.date.startsWith(month)).length,
      pending: pending.length,
      pendingAmount: pending.reduce((n, x) => n + x.amount, 0),
      materials: p.materials.length,
    },
  };
}

module.exports = { ACCOUNT, DEFAULT_CATEGORIES, SOURCES, MIME, init, balance, hasActivity, apply, evidence, project, purchaseHistory };
