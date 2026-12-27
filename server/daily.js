const crypto = require("node:crypto");
const digest = (data) => crypto.createHash("sha256").update(data).digest("hex");
function complete(day) {
  return !!(
    day.status === "Audited" &&
    day.checks.Bar &&
    day.checks.Butcher &&
    (!day.dailyV2 || day.checks.Invoice) &&
    (!day.ptActivity || day.checks["PT costs"])
  );
}
function finalize(s, day) {
  if (complete(day) && !s.closed.includes(day.date)) s.closed.push(day.date);
}
function compare(s, d, report, mapping = {}) {
  const vouchers = s.sales.filter(
    (x) => require("./business").saleDate(s.dailyConfig,x) === d && x.invoice === "Invoice",
  );
  const items = new Map(),
    line = (k, label) => {
      if (!items.has(k))
        items.set(k, {
          key: k,
          label,
          qty: 0,
          net: 0,
          externalQty: 0,
          external: 0,
          codes: [],
        });
      return items.get(k);
    };
  let gross = 0,
    tax = 0,
    refunds = 0;
  for (const x of vouchers) {
    if (x.state === "Cancelled") continue;
    if (x.refundedAmount || x.state === "Refunded") refunds++;
    gross += x.due;
    tax += x.tax || 0;
    let running = 0,
      assigned = 0;
    const base = x.lines.reduce((n, l) => n + l.amount - (l.covered || 0), 0);
    for (const l of x.lines) {
      const row = line(l.product, l.name);
      running += l.amount - (l.covered || 0);
      const share = base
        ? Math.round(((x.due - (x.tax || 0)) * running) / base)
        : 0;
      row.net += share - assigned;
      assigned = share;
      row.qty += Math.round(l.n * 1000);
    }
  }
  for (const r of report?.rows || []) {
    const k = mapping[r.code] || r.code,
      row = line(k, r.label);
    row.codes.push(r.code);
    row.external += r.amount;
    row.externalQty += Math.round(Number(r.qty) * 1000);
  }
  const rows = [...items.values()];
  const mismatch = !!(
    refunds ||
    !report ||
    tax !== report.tax ||
    gross !== report.gross ||
    gross - tax !== report.net ||
    rows.some(
      (r) =>
        typeof r.key === "string" ||
        r.qty !== r.externalQty ||
        r.net !== r.external,
    )
  );
  return {
    vouchers: vouchers.map(
      ({
        id,
        time,
        terminal,
        name,
        table,
        due,
        cash,
        bank,
        tip,
        tax,
        total,
        discount,
        invoice,
        state,
        refundedAmount,
        lines,
        code,
      }) => ({
        id,
        time,
        terminal,
        name,
        table,
        due,
        cash,
        bank,
        tip,
        tax,
        total,
        discount,
        invoice,
        state,
        refundedAmount,
        lines,
        code,
      }),
    ),
    gross,
    tax,
    net: gross - tax,
    rows,
    refunds,
    mismatch,
  };
}
function project(s, d) {
  const a = s.ops.invoiceReviews?.[d] || {};
  return { ...a, ...compare(s, d, a.report, a.mapping) };
}
function apply(ctx, day, alert, post, record) {
  const { s, c, d, today, u, user, check, canAct, money, verified } = ctx;
  const o = s.ops,
    admin = u.role === "Admin",
    auditor = !admin && canAct("dailyAudit");
  const time = new Date().toISOString(),
    reason = String(c.reason || "").trim();
  if (["sendReserve", "receiveReserve"].includes(c.op)) {
    check(
      d === today && (!day || day.status === "Open"),
      "Use the current open day",
    );
    const r = o.funding?.find((x) => x.id === +c.id);
    check(r, "Missing reserve request");
    if (c.op === "sendReserve") {
      const amount = money(c.amount);
      check(
        admin && reason && amount <= r.amount - r.sent,
        "Check amount and source reference",
      );
      r.sent += amount;
      r.history.push({ user, time, amount, reason, kind: "Sent" });
      alert(["Main cashier"], "Confirm physical receipt of Admin funds");
    } else {
      const amount = money(c.amount);
      check(
        canAct("receiveCash") &&
          amount <= r.sent - r.received,
        "Check pending delivery",
      );
      post("Reserve restored by Admin #" + r.id, [
        [1010, amount],
        [2070, -amount],
      ]);
      r.received += amount;
      r.history.push({ user, time, amount, kind: "Received" });
      o.workingCash = (o.workingCash ?? day?.workingCash ?? 0) + amount;
      if(day) day.workingCash=o.workingCash;
      alert(["Admin"], "Main confirmed reserve receipt");
    }
    record(c.op, { request: r.id, amount:money(c.amount) });
    return c.op;
  }
  if (
    ![
      "startAudit",
      "invoiceUpload",
      "invoiceMap",
      "invoiceConfirm",
      "invoiceException",
      "invoiceApprove",
      "invoiceReject",
    ].includes(c.op)
  )
    return;
  check(
    (day?.closed || day?.legacy) && !complete(day),
    "Close the day first or request a correction",
  );
  check(admin || auditor, "Audit access required");
  if (c.op === "startAudit") {
    check(
      auditor && (!day.owner || day.owner === user),
      "Another Auditor owns this day",
    );
    day.owner = user;
    day.startedAt ??= time;
    record("Audit started");
    return d;
  }
  check(!day.checks.Invoice, "Invoice review already confirmed");
  const decision = ["invoiceApprove", "invoiceReject"].includes(c.op);
  check(
    decision ? admin : auditor && (!day.owner || day.owner === user),
    "Assigned Auditor required",
  );
  if (!decision) day.owner = user;
  o.invoiceReviews ??= {};
  const a = (o.invoiceReviews[d] ??= {
    mapping: { ...s.mapping },
    history: [],
  });
  if (c.op === "invoiceUpload") {
    const r = verified;
    check(
      r?.hash && digest(Buffer.from(c.pdf, "base64")) === r.hash,
      "Upload original PDF",
    );
    const next = new Date(Date.parse(d) + 86400000).toISOString().slice(0, 10);
    check(
      r.from === d + "T06:00:00" && r.to === next + "T06:00:00",
      "Export the selected day from 06:00 to next 06:00. Calendar or period totals cannot verify a day.",
    );
    check(!o.invoiceFiles?.[r.hash], "Report already used");
    o.invoiceFiles ??= {};
    o.invoiceFiles[r.hash] = c.pdf;
    a.report = r;
    a.status = "Needs review";
  } else if (c.op === "invoiceMap") {
    check(
      a.report?.rows.some((r) => r.code === c.code) &&
        s.products.some((p) => p.id === +c.product),
      "Check article and product",
    );
    a.mapping[c.code] = +c.product;
    a.status = "Needs review";
  } else {
    const v = compare(s, d, a.report, a.mapping);
    if (c.op === "invoiceException") {
      check(a.report && v.mismatch && reason, "Explain the differences");
      a.status = "Awaiting Admin";
      a.requester = user;
      alert(["Admin"], "Review invoice differences");
    } else if (c.op === "invoiceReject") {
      check(
        a.status === "Awaiting Admin" && reason && user !== a.requester,
        "Explain rejection",
      );
      a.status = "Needs review";
      alert(["Auditor"], "Invoice correction required");
    } else {
      check(
        decision
          ? a.status === "Awaiting Admin" && user !== a.requester && reason
          : a.report
            ? !v.mismatch
            : !v.vouchers.some((x) => x.state !== "Cancelled") &&
              c.zero === true &&
              reason,
        "Resolve differences or confirm no invoices on both systems",
      );
      a.status = a.report ? "Confirmed" : "No invoices";
      day.checks.Invoice = { time, user, reason, hash: a.report?.hash };
      finalize(s, day);
    }
  }
  a.history.push({
    time,
    user,
    reason,
    action: c.op,
    hash: a.report?.hash,
    code: c.code,
    product: c.product,
  });
  record(c.op);
  return a.status;
}
function request(s, day, alert) {
  const o = s.ops;
  o.funding ??= [];
  const open = o.funding.reduce((n, r) => n + r.amount - r.received, 0);
  const amount = day.shortage - open;
  if (amount > 0) {
    o.funding.push({
      id: o.funding.length + 1,
      date: day.date,
      amount,
      sent: 0,
      received: 0,
      history: [],
    });
    alert(["Admin"], "Reserve top-up required · ETB " + amount / 100);
  }
}
module.exports = { apply, project, complete, finalize, request };
