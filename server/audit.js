// Audit projection: turns existing day records, checks and ledgers into one
// role-safe checklist used by the calendar and the day workspace.
const delivery = require("./delivery");
const pt = require("./pt");
const { saleDate } = require("./business");

// Wallet receipts satisfy the checklist without entering legacy custody again.
function checksFor(s, day) {
  const checks = {...day?.checks};
  if (!day?.automaticSales) return checks;
  for (const r of s.ops.cashCollections || []) {
    if (r.businessDay !== day.date) continue;
    const key = r.terminal + " cash";
    checks[key] = {user:r.actor, time:r.time, amount:(checks[key]?.amount || 0) + r.amount};
  }
  return checks;
}

const sum = (rows, key) => rows.reduce((n, x) => n + (typeof key === "function" ? key(x) : x[key] || 0), 0);

function complete(s, day) {
  if (!day) return false;
  return !!(
    day.status === "Audited" &&
    day.checks?.Bar &&
    day.checks?.Butcher &&
    (!day.dailyV2 || day.checks?.Invoice) &&
    (!day.date || !pt.hasActivity(s, day.date) || day.checks?.["PT costs"])
  );
}

function deliveryReady(s, day) {
  const rows = delivery.dayRows(s, day.date);
  return !rows.length || rows.every((r) => day.deliveryChecks?.[r.id]);
}

function requiredChecks(s, day) {
  const keys = ["Sales", "Main cash", "Butcher cash", "Waiters", "Bank"];
  const meal = s.sales.some((x) => saleDate(s.dailyConfig,x) === day.date && x.mealInfo && x.state !== "Cancelled");
  if (meal) keys.push("Employee allowances");
  if (delivery.dayRows(s, day.date).length) keys.push("Delivery apps");
  if (pt.hasActivity(s, day.date)) keys.push("PT costs");
  return keys;
}

function submitReady(s, day) {
  const checks = checksFor(s,day);
  return (
    requiredChecks(s, day).every((k) => !!checks[k]) &&
    deliveryReady(s, day)
  );
}

function localComplete(s, day) {
  if (!day) return false;
  if (day.legacy)
    return day.status === "Audited";
  return complete(s, day);
}

function summary(s, date, today) {
  const o = s.ops || { days: [], archives: [] };
  const record = (o.days || []).find((x) => x.date === date);
  const archive = (o.archives || []).find((x) => x.date === date);
  const sales = (s.sales || []).filter((x) => saleDate(s.dailyConfig,x) === date && x.state !== "Cancelled");
  const meal = sales.some((x) => x.mealInfo);
  const ptHas = pt.hasActivity(s, date);
  const ptCosts = ((s.pt?.costs) || []).filter((x) => x.date === date);
  const ptDeposits = ((s.pt?.deposits) || []).filter((x) => x.date === date);
  const apps = delivery.dayRows(s, date);
  const shifts = (o.shifts || []).filter((t) => t.date === date);
  const transfers = (o.transfers || []).filter(
    (t) => t.date === date || (t.version !== 2 && ["In transit", "Disputed"].includes(t.status)),
  );
  const differences = (o.differences || []).filter((d) => d.date === date);
  const unresolved = differences.filter((d) => !d.resolved);
  let rec = record;
  let legacy = false;
  if (!rec && archive) rec = archive;
  if (!rec && (sales.length || ptHas || s.closed?.includes(date))) {
    rec = {
      date,
      legacy: true,
      status: archive?.status || "Unaudited",
      checks: archive?.checks || {},
      cashierClosed: (s.closed || []).includes(date),
      ...(archive || {}),
    };
  }
  if (rec?.legacy) legacy = true;

  const activity =
    !!rec || sales.length > 0 || ptHas || apps.length > 0 || shifts.length > 0 ||
    transfers.length > 0 || differences.length > 0 || (o.archives || []).some((a) => a.date === date);
  if (!activity) {
    return {
      date,
      state: "no_activity",
      label: "No activity",
      pending: 0,
      required: 0,
      items: [],
      nextAction: null,
      totals: { sales: 0, bank: 0, counted: 0, retained: 0, handover: 0, pendingVouchers: 0, ptCosts: 0, ptDeposits: 0 },
    };
  }

  const checks = checksFor(s,rec);
  const closed =
    !!rec && (legacy ? ["Submitted", "Audited"].includes(rec.status) || rec.cashierClosed || rec.checks?.Main : ["Closed", "Review", "Submitted", "Audited"].includes(rec.status));
  const reviewable = !!rec && (rec.status === "Closed" || rec.status === "Review" || (legacy && rec.status !== "Audited" && rec.status !== "Submitted"));
  const items = [];
  const item = (key, group, label, state, summaryText, extra = {}) =>
    items.push({ key, group, label, state, summary: summaryText || "", count: 0, amount: 0, ...extra });
  const pendingState = closed ? "blocked" : "blocked";

  if (legacy) {
    for (const counter of ["Main", "Butcher"]) {
      const done = !!checks[counter] || !!checks[counter + " cash"];
      item(
        "legacy-" + counter,
        "Cash & custody",
        "Verify " + counter + " historical cash",
        done ? "done" : reviewable ? "action" : "blocked",
        done ? "Accepted by " + (checks[counter]?.user || checks[counter + " cash"]?.user || "Auditor") : rec.cashierClosed ? "Cashier closed · waiting for receipt review" : "No saved cashier closing",
        { section: "cash", action: "archiveReceipt", owner: "Auditor", amount: counter === "Main" ? rec.main || 0 : rec.countedButcher || 0, done },
      );
    }
    if (meal || s.meals?.history?.some((x) => x.date === date && x.state !== "Cancelled")) {
      const done = !!checks["Employee allowances"];
      item("allowances", "Sales & payments", "Employee allowances", done ? "done" : reviewable ? "action" : "blocked", done ? "Reviewed" : "Review employee allowances", { section: "sales", action: "archiveMeals", owner: "Auditor", done });
    }
    const submitted = rec.status === "Submitted" || rec.status === "Audited";
    item("legacy-submit", "Handover & sign-off", "Submit historical audit", submitted ? "done" : "action", submitted ? "Submitted by " + (rec.submittedBy || "Auditor") : "Verify both drawers and submit", { section: "handover", action: "archiveSubmit", owner: "Auditor", done: submitted });
    const audited = rec.status === "Audited";
    item("admin-confirm", "Handover & sign-off", "Admin confirmation", audited ? "done" : rec.status === "Submitted" ? "awaiting_admin" : "blocked", audited ? "Confirmed by " + (rec.reviewedBy || "Admin") : rec.status === "Submitted" ? "Independent Admin review" : "Wait for Auditor submission", { section: "handover", action: "archiveConfirm", owner: "Admin", done: audited });
    const required = items.filter((x) => x.key !== "admin-confirm").length;
    const done = items.filter((x) => x.done).length;
    return finish({
      date, state: audited ? "audited" : rec.status === "Submitted" ? "awaiting_admin" : "awaiting_audit",
      label: audited ? "Audited" : rec.status === "Submitted" ? "Awaiting Admin" : reviewable ? "Historical review" : "Not opened",
      items, pending: Math.max(0, required - done), required, done, legacy: true,
      totals: totalsOf({ rec, sales, ptCosts, ptDeposits, legacy: true }),
    });
  }

  // Cash close / counts is informational for the Auditor and actionable for others.
  const closedOk = !!rec && ["Closed", "Review", "Submitted", "Audited"].includes(rec.status);
  item(
    "close",
    "Cash & custody",
    "Cashier close & counts",
    closedOk ? "done" : rec?.status === "Open" ? "blocked" : "blocked",
    closedOk
      ? "Main " + ((rec.main || 0) / 100).toFixed(2) + " · Butcher " + ((rec.countedButcher || 0) / 100).toFixed(2) + " counted"
      : rec?.status === "Open" ? "Day still open · waiting for cashier close" : "Business day not opened",
    { section: "cash", owner: "Main cashier", done: closedOk },
  );

  if (differences.length) {
    item(
      "differences",
      "Cash & custody",
      "Cash differences",
      unresolved.length ? "action" : "done",
      unresolved.length ? unresolved.length + " drawer count difference(s) awaiting recount" : "All differences resolved",
      { section: "cash", action: "cash", owner: "Auditor", count: unresolved.length, done: !unresolved.length },
    );
  }

  const pendingTransfers = transfers.filter((r) =>
    r.version === 2 ? r.status === "Pending" : ["In transit", "Disputed"].includes(r.status),
  );
  if (pendingTransfers.length) {
    item(
      "transfers",
      "Cash & custody",
      "Butcher → Main transfers",
      "action",
      pendingTransfers.length + " request(s) waiting for Main acceptance · ETB " + (sum(pendingTransfers, "amount") / 100).toFixed(2),
      { section: "cash", action: "transfer", owner: "Main cashier", count: pendingTransfers.length, amount: sum(pendingTransfers, "amount"), done: false },
    );
  }

  const cashItem = (counter) => {
    const key = counter + " cash";
    const done = !!checks[key];
    const account = counter === "Main" ? 1010 : 1020;
    const amount = rec?.reserved?.find(([a]) => a === account)?.[1] || 0;
    item(
      key,
      "Cash & custody",
      counter + " drawer cash",
      done ? "done" : reviewable ? "action" : "blocked",
      done
        ? "Accepted by " + checks[key].user + " · ETB " + ((checks[key].amount || amount) / 100).toFixed(2)
        : closedOk ? "ETB " + (amount / 100).toFixed(2) + " to count and accept" : "Available after cashier close",
      { section: "cash", action: "cash", counter, owner: "Auditor", amount, done },
    );
  };
  cashItem("Main");
  cashItem("Butcher");

  const checkItem = (key, group, label, section, text, extra = {}) => {
    const done = !!checks[key];
    item(key, group, label, done ? "done" : reviewable ? "action" : "blocked", done ? "Confirmed by " + (checks[key].user || "Auditor") : closedOk ? text || "Review the list and confirm" : "Available after cashier close", { section, action: "verify", owner: "Auditor", done, ...extra });
  };
  const unverified = shifts.filter((t) => t.unverified);
  item(
    "Waiters",
    "Cash & custody",
    "Waiter shifts & returns",
    checks.Waiters ? "done" : unverified.length ? "action" : reviewable ? "action" : "blocked",
    checks.Waiters ? "Confirmed by " + checks.Waiters.user : unverified.length ? unverified.length + " automatic return(s) waiting verification" : closedOk ? shifts.length + " shift(s) on this day" : "Available after cashier close",
    { section: "sales", action: "verify", owner: "Auditor", count: unverified.length, done: !!checks.Waiters },
  );

  checkItem("Sales", "Sales & payments", "Sales & receipts", "sales", "Review all vouchers and totals");
  checkItem("Bank", "Sales & payments", "Bank & PayProof", "sales", "Review verified bank payments");
  if (meal) checkItem("Employee allowances", "Sales & payments", "Employee allowances", "sales");

  if (apps.length) {
    const confirmed = apps.filter((a) => rec.deliveryChecks?.[a.id]).length;
    const done = confirmed === apps.length;
    item(
      "Delivery apps",
      "Delivery apps",
      "Delivery apps",
      done ? "done" : reviewable ? "action" : "blocked",
      done ? apps.length + " app(s) confirmed" : confirmed + " of " + apps.length + " apps confirmed · ETB " + (sum(apps, "total") / 100).toFixed(2),
      { section: "delivery", action: "delivery", owner: "Auditor", count: apps.length - confirmed, amount: sum(apps, "total"), done, confirmed, total: apps.length },
    );
  }

  if (ptHas) {
    const activeCosts = ptCosts.filter((x) => x.status !== "Reversed");
    const activeDep = ptDeposits.filter((x) => x.status !== "Reversed");
    const done = !!checks["PT costs"];
    item(
      "PT costs",
      "PT costs & funding",
      "PT costs & funding",
      done ? "done" : reviewable ? "action" : "blocked",
      done ? "Confirmed by " + checks["PT costs"].user : activeCosts.length + " cost(s) · ETB " + (sum(activeCosts, "amount") / 100).toFixed(2) + " · " + activeDep.length + " deposit(s)",
      { section: "pt", action: "verify", owner: "Auditor", count: activeCosts.length, amount: sum(activeCosts, "amount"), done },
    );
  }

  const inv = o.invoiceReviews?.[date];
  if (rec?.dailyV2) {
    const done = !!checks.Invoice;
    let state = done ? "done" : inv?.status === "Awaiting Admin" ? "awaiting_admin" : reviewable ? "action" : "blocked";
    let text = done ? "Confirmed" : inv?.status === "Awaiting Admin" ? "Exception awaiting Admin" : closedOk ? (inv?.report ? "Report uploaded · compare and confirm" : "Upload cutter PDF or confirm no invoices") : "Available after cashier close";
    if (inv?.status === "Confirmed" || inv?.status === "No invoices") { state = "done"; text = inv.status; }
    item("Invoice", "Invoice reconciliation", "Invoice reconciliation", state, text, { section: "invoice", action: "invoice", owner: "Auditor", done, hash: inv?.report?.hash });
  }

  for (const store of ["Bar", "Butcher"]) {
    const done = !!checks[store];
    item(
      store,
      "Stock",
      store + " stock audit",
      done ? "done" : closedOk && rec?.status !== "Open" ? "action" : "blocked",
      done ? "Confirmed by " + (checks[store].user || "Auditor") : closedOk ? "Review count, wastage and pending reports" : "Available after cashier close",
      { section: "stock", action: "stock", owner: "Auditor", store, done },
    );
  }

  const requiredKeys = requiredChecks(s, rec || { date, checks: {} }).filter((k) => !(k === "Delivery apps" && rec?.dailyV2 === false));
  const allChecks = requiredKeys.every((k) => k === "Delivery apps" ? (apps.length ? apps.every((a) => rec.deliveryChecks?.[a.id]) : true) : !!checks[k]);
  const status = rec?.status || "Not opened";
  const submitted = status === "Submitted" || (status === "Review" && !!rec?.handover && !!rec?.submitted);
  const audited = status === "Audited";
  const fullyDone = complete(s, rec);
  const handoverDone = submitted || audited;
  item(
    "handover",
    "Handover & sign-off",
    "Submit revenue handover",
    handoverDone ? "done" : reviewable && allChecks && !rec?.assignment ? "action" : "blocked",
    handoverDone ? "Submitted by " + (rec?.actor || rec?.owner || "Auditor") : allChecks ? "ETB " + ((rec?.hold || 0) / 100).toFixed(2) + " ready to hand over" : "Complete all required checks first",
    { section: "handover", action: "submit", owner: "Auditor", amount: rec?.hold || 0, done: handoverDone },
  );
  item(
    "admin-confirm",
    "Handover & sign-off",
    "Admin confirmation",
    audited && fullyDone ? "done" : submitted || inv?.status === "Awaiting Admin" ? "awaiting_admin" : "blocked",
    audited && fullyDone ? "Confirmed by " + (rec.admin || "Admin") : submitted ? "Review handover and confirm receipt" : inv?.status === "Awaiting Admin" ? "Review invoice exception" : "Wait for Auditor submission",
    { section: "handover", action: "confirm", owner: "Admin", done: audited && fullyDone },
  );

  const countable = items.filter((x) => ["Sales", "Main cash", "Butcher cash", "Waiters", "Bank", "Employee allowances", "Delivery apps", "PT costs", "Invoice", "Bar", "Butcher"].includes(x.key));
  const required = countable.length;
  const done = countable.filter((x) => x.done).length;
  const pending = Math.max(0, required - done);
  let state, label;
  if (audited && fullyDone) { state = "audited"; label = "Audited"; }
  else if (audited && !fullyDone) { state = "needs_action"; label = "Checks pending"; }
  else if (submitted || inv?.status === "Awaiting Admin") { state = "awaiting_admin"; label = "Awaiting Admin"; }
  else if (unresolved.length) { state = "needs_action"; label = "Needs action"; }
  else if (rec && ["Closed", "Review"].includes(rec.status)) { state = "awaiting_audit"; label = "Awaiting audit"; }
  else if (rec && rec.status === "Open") { state = date < today ? "open" : "open"; label = date < today ? "Overdue close" : "Open"; }
  else if (!rec) { state = "needs_action"; label = date < today ? "Not audited" : "Not opened"; }
  else { state = "needs_action"; label = status; }
  return finish({ date, state, label, items, pending, required, done, legacy: false, totals: totalsOf({ rec, sales, ptCosts, ptDeposits }) });
}

function finish(out) {
  const order = { action: 0, awaiting_admin: 1, blocked: 2, done: 3 };
  const next = out.items
    .filter((x) => x.state === "action" || x.state === "awaiting_admin")
    .sort((a, b) => order[a.state] - order[b.state])[0];
  out.nextAction = next ? { item: next.key, label: next.label, section: next.section, state: next.state } : null;
  return out;
}

function totalsOf({ rec, sales, ptCosts, ptDeposits, legacy }) {
  const counted = rec ? (rec.main || 0) + (rec.countedButcher || 0) : 0;
  const handover = rec?.hold || 0;
  const pendingVouchers = sales.filter((x) => x.state === "Pending").length;
  return {
    sales: sum(sales, "due"),
    bank: sum(sales, "bank"),
    counted,
    retained: rec && ["Closed", "Review", "Submitted", "Audited"].includes(rec.status) && !legacy ? counted - handover : 0,
    handover,
    pendingVouchers,
    ptCosts: sum(ptCosts.filter((x) => x.status !== "Reversed"), "amount"),
    ptDeposits: sum(ptDeposits.filter((x) => x.status !== "Reversed"), "amount"),
  };
}

function days(s, today) {
  const o = s.ops || {};
  const dates = new Set([
    ...(o.days || []).map((x) => x.date),
    ...(o.archives || []).map((x) => x.date),
    ...(s.sales || []).map((x) => saleDate(s.dailyConfig,x)),
    ...(s.closed || []),
    ...((s.pt?.costs || []).map((x) => x.date)),
    ...((s.pt?.deposits || []).map((x) => x.date)),
    ...((o.shifts || []).map((x) => x.date)),
  ]);
  const out = {};
  for (const date of [...dates].filter((d) => d && d <= today).sort()) {
    out[date] = summary(s, date, today);
  }
  return out;
}

module.exports = { complete, deliveryReady, requiredChecks, submitReady, summary, days };
