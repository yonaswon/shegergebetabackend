// Customer return / refund requests. Station roles submit a request against a
// same-day voucher; the counter cashier approves (paying cash and restoring the
// exact recipe source stock) or rejects it. Stock is never touched until the
// cashier confirms the refund.
const business = require("./business");
const fifo = require("./fifo");
const stations = require("./stations");
const operations = require("./operations");

const milli = (n) => Math.round(Number(n) * 1000);
const text = (value) => String(value ?? "").trim();
const terminalOf = (s, r) => r.terminal || s.sales.find((x) => x.id === r.sale)?.terminal || "";
const isRejected = (r) => r.state === "Rejected" || r.state === "Cancelled";

function saleReturnedMilli(s, saleId, line) {
  let total = 0;
  const sale = s.sales.find((x) => x.id === saleId);
  for (const r of s.returns || []) {
    if (r.sale !== saleId || isRejected(r)) continue;
    if (Array.isArray(r.lines)) {
      for (const l of r.lines)
        if (l.product === line.product) total += milli(l.n);
    } else {
      for (const sl of sale?.lines || [])
        if (sl.product === line.product) total += milli(sl.n);
    }
  }
  return total;
}

function sourceStores(s, line) {
  const out = [];
  for (const z of line?.used || []) {
    const stockLine = (s.stock || []).find((i) => i.id === z.item);
    const store = z.store || stockLine?.store || "";
    if (store && !out.includes(store)) out.push(store);
  }
  return out;
}

function resolveWaiter(s, c, x, check) {
  const raw = c.waiterId !== undefined && c.waiterId !== null && c.waiterId !== ""
    ? c.waiterId
    : c.waiter;
  let person = null;
  if (raw !== undefined && raw !== null && raw !== "") {
    person =
      (s.people || []).find((p) => p.id === +raw) ||
      (s.people || []).find((p) => String(p.name || "").toLowerCase() === String(raw).toLowerCase()) ||
      null;
    check(person, "Choose a valid waiter");
    check(person.active !== false, "Choose an active waiter");
  } else {
    person = (s.people || []).find((p) => p.id === x.waiter) || null;
  }
  if (!x.mealInfo)
    check(person && person.active !== false, "Choose an active waiter");
  return person;
}

function request(ctx) {
  const { s, c, d, u, admin, check, find, add } = ctx;
  const late = ctx.late === true;
  if (late) {
    check(admin, "Only Admin can record a late refund");
    check(text(c.reason), "Enter a reason for the late refund");
  }
  const x = find(s.sales, c.id);
  const stationId = stations.stationForRole(s, u.role);
  const prepStation = stationId && stationId !== "StaffKitchen" ? stationId : null;
  const butcherDirect = u.role === "Butcher cashier";
  const mealReturn = x.mealInfo && ctx.canAct("correctMeal");
  check(
    admin || prepStation || butcherDirect || mealReturn,
    "Only station staff or the Butcher cashier can record returns",
  );
  if (butcherDirect)
    check(x.terminal === "Butcher", "Butcher cashier can refund Butcher vouchers only");
  const saleDay = business.saleDate(s.dailyConfig, x);
  check(saleDay === d, "Refunds are allowed on the same day only");
  check(
    ["Settled", "Partly refunded"].includes(x.state) &&
      (x.due > 0 || (x.mealInfo && !ctx.dateLocked?.(s, x.date))),
    "Only paid, settled sales with a refundable balance qualify",
  );
  check(x.special?.status !== "Pending", "Review special discount first");
  if (x.mealInfo) check(!ctx.dateLocked?.(s, x.date), "Original meal locked");
  const requested =
    Array.isArray(c.items) && c.items.length
      ? c.items
      : x.lines.map((l) => ({ product: l.product, n: l.n, condition: "Sealed" }));
  check(
    requested.length > 0 && requested.length <= 50,
    "Choose at least one item to return",
  );
  const seen = new Set();
  const lines = [];
  let totalUnits = 0;
  let grossTotal = 0;
  let sourceStoreSet = new Set();
  const priorReturns = s.returns.filter((r) => r.sale === x.id && !isRejected(r));
  for (const row of requested) {
    const product = +(row.product ?? row.productId);
    check(!seen.has(product), "Combine repeated return items");
    seen.add(product);
    const sl = x.lines.find((l) => l.product === product);
    check(sl, "Item is not on this sale");
    if (prepStation && !mealReturn && !admin)
      check(sl.station === prepStation, prepStation + " can request refunds for its own items only");
    const raw = String(row.n ?? row.qty ?? row.quantity ?? "");
    check(
      /^\d{1,6}(\.\d{1,3})?$/.test(raw),
      "Enter a return quantity with up to 3 decimals",
    );
    const nMilli = milli(raw);
    const lineMilli = milli(sl.n);
    check(nMilli > 0, "Enter a positive return quantity");
    if (sl.unit !== "kg")
      check(nMilli % 1000 === 0, "Return whole pieces only");
    const prior = saleReturnedMilli(s, x.id, sl);
    check(
      nMilli <= lineMilli - prior,
      "Return quantity exceeds the unreturned quantity",
    );
    const stores = sourceStores(s, sl);
    for (const store of stores) sourceStoreSet.add(store);
    if (butcherDirect)
      check(
        stores.length > 0 && stores.every((store) => store === "Butcher"),
        "Only Butcher-only preparation can be refunded directly. Ask the station to submit a refund request.",
      );
    const rawCondition =
      row.condition === undefined || row.condition === null || row.condition === ""
        ? "Sealed"
        : row.condition;
    check(rawCondition === "Sealed", "Only sealed returns are accepted");
    const condition = "Sealed";
    const gross = Math.round((sl.amount * nMilli) / lineMilli);
    let restored = 0;
    let staffCost = 0;
    if (x.mealInfo && sl.covered) {
      const previous = priorReturns
        .flatMap((r) => r.lines || [])
        .filter((l) => l.product === product);
      const priorCovered = previous.reduce((a, l) => a + (l.restored || 0), 0);
      const left = sl.covered - priorCovered;
      const remainingGross = Math.round((sl.amount * (lineMilli - prior - nMilli)) / lineMilli);
      restored = row.covered ? Math.min(left, gross) : Math.max(0, left - remainingGross);
      staffCost =
        Math.round((sl.staffCost * (priorCovered + restored)) / sl.covered) -
        Math.round((sl.staffCost * priorCovered) / sl.covered);
    }
    let cost = 0;
    const restock = [];
    if (condition === "Sealed") {
      for (const z of sl.used || []) {
        const rawQty = (z.q * nMilli) / lineMilli;
        const rq = Math.round(rawQty);
        check(
          Math.abs(rawQty - rq) < 1e-6,
          "This return quantity cannot be represented in recipe units",
        );
        const value =
          Math.round((z.value * (prior + nMilli)) / lineMilli) -
          Math.round((z.value * prior) / lineMilli);
        if (rq > 0) {
          const stockLine = (s.stock || []).find((i) => i.id === z.item);
          const store = z.store || stockLine?.store || "";
          check(store, "Recipe source inventory is missing");
          restock.push({
            item: z.item,
            qty: rq,
            value,
            store,
            materialId: stockLine?.materialId ?? null,
            name: stockLine?.name || sl.name,
            unit: stockLine?.unit || sl.unit || "",
          });
          cost += value;
        }
      }
    }
    lines.push({
      product,
      name: sl.name,
      n: nMilli / 1000,
      unit: sl.unit || "piece",
      station: sl.station,
      price: sl.price,
      amount: gross,
      condition,
      restored,
      staffCost: condition === "Sealed" ? staffCost : 0,
      gross,
      cost,
      restock,
      sourceStores: stores,
    });
    totalUnits += nMilli / 1000;
    grossTotal += gross;
  }
  check(lines.length, "Choose at least one item to return");
  check(
    totalUnits <= s.settings.cap &&
      s.returns
        .filter((r) => r.date === d && !isRejected(r))
        .reduce((a, r) => a + r.n, 0) +
        totalUnits <=
        s.settings.daily,
    "Return cap exceeded",
  );
  const waiter = resolveWaiter(s, c, x, check);
  const saleTotal = saleGross(x);
  const allDone = x.lines.every((l) => {
    const addMilli = lines
      .filter((r) => r.product === l.product)
      .reduce((a, r) => a + milli(r.n), 0);
    return saleReturnedMilli(s, x.id, l) + addMilli === milli(l.n);
  });
  const reservedAmount = priorReturns
    .filter((r) => r.state === "Received")
    .reduce((a, r) => a + (r.amount || 0), 0);
  const reservedTax = priorReturns
    .filter((r) => r.state === "Received")
    .reduce((a, r) => a + (r.tax || 0), 0);
  const returnedGross = priorReturns.reduce(
    (a, r) => a + (Number.isFinite(r.gross) ? r.gross : saleTotal),
    0,
  );
  const available = Math.max(
    0,
    x.due - (x.refundedAmount || 0) - reservedAmount,
  );
  const remainingGross = Math.max(1, saleTotal - returnedGross);
  const amount = x.mealInfo
    ? lines.reduce((a, l) => a + l.gross - l.restored, 0)
    : allDone
      ? available
      : Math.min(
          available,
          Math.round((available * grossTotal) / remainingGross),
        );
  check(amount <= available, "Refund exceeds personal payment");
  const availableTax = Math.max(
    0,
    x.tax - (x.refundedTax || 0) - reservedTax,
  );
  const tax = allDone
    ? availableTax
    : available > 0
      ? Math.min(
          availableTax,
          Math.round((availableTax * amount) / available),
        )
      : 0;
  const station = prepStation || (butcherDirect ? "Butcher" : lines[0]?.station || "");
  const ret = add(s.returns, {
    sale: x.id,
    terminal: x.terminal,
    station,
    requestRole: u.role,
    lines,
    n: totalUnits,
    gross: grossTotal,
    amount,
    tax,
    cost: lines.reduce((a, l) => a + l.cost, 0),
    reason: ctx.name ? ctx.name(c.reason) : text(c.reason),
    state: "Received",
    waiterId: waiter?.id ?? null,
    waiterName: waiter?.name || (x.mealInfo ? x.name || "" : ""),
    sourceStores: [...sourceStoreSet],
    restockDeferred: true,
    requestedAt: new Date().toISOString(),
    ...(text(c.note) ? { note: text(c.note).slice(0, 160) } : {}),
    ...(late
      ? {
          lateEntry: true,
          enteredBy: u.user,
          enteredOn: ctx.today || d,
          enteredAt: new Date().toISOString(),
        }
      : {}),
  });
  if (!late) {
    if (x.mealInfo)
      operations.notify(
        s.ops,
        ["Admin", "F&B", "Finance & Accounting"],
        "Review employee meal return #" + ret.id,
        d,
      );
    else
      operations.notify(
        s.ops,
        [x.terminal + " cashier", "Admin"],
        "Refund awaiting approval \u00b7 sale #" + x.id + " \u00b7 ETB " + ret.amount / 100,
        d,
        "refund:" + ret.id,
      );
  }
  return { detail: "Sale #" + x.id + " \u00b7 ETB " + ret.amount / 100, ret };
}

function decide(ctx) {
  const {
    s,
    c,
    d,
    u,
    admin,
    check,
    find,
    journal,
    balance,
    movement,
    stockLinesByStore,
  } = ctx;
  const late = ctx.late === true;
  if (late) check(admin, "Only Admin can record a late refund");
  const r = find(s.returns, c.id);
  if (r.lateEntry) check(late && admin, "Late refunds are recorded by Admin only");
  const x = find(s.sales, r.sale);
  const isCashier = String(u.role || "").endsWith("cashier");
  check(
    admin || (isCashier && r.terminal + " cashier" === u.role) || (isCashier && x.terminal + " cashier" === u.role),
    "Only the counter cashier can confirm or reject a refund",
  );
  const saleDay = business.saleDate(s.dailyConfig, x);
  check(saleDay === d, "Refunds are allowed on the same day only");
  check(
    r.state === "Received",
    r.state === "Rejected"
      ? "This refund request was rejected"
      : "Already refunded or not received",
  );
  const reject = c.decision === "Reject" || c.op === "reject" || c.reject === true;
  if (reject) {
    const reason = text(c.reason || c.note);
    check(reason, "Enter a reason for rejecting the refund");
    Object.assign(r, {
      state: "Rejected",
      rejectedBy: u.user,
      rejectedAt: new Date().toISOString(),
      rejectedDate: d,
      rejectReason: reason.slice(0, 250),
      reviewedBy: u.user,
      reviewedAt: new Date().toISOString(),
    });
    if (!x.mealInfo)
      operations.notify(
        s.ops,
        ["Admin", ...(r.requestRole ? [r.requestRole] : [])],
        "Refund rejected \u00b7 sale #" + x.id + " \u00b7 " + reason.slice(0, 80),
        d,
      );
    return "Rejected refund #" + r.id;
  }
  if (x.mealInfo) {
    check(ctx.canAct("correctMeal"), "Employee reversal approval required");
    check(!ctx.dateLocked?.(s, x.date), "Original meal locked");
  }
  check(
    ["Settled", "Partly refunded", "Refunded"].includes(x.state),
    "Check the original sale status",
  );
  check(
    !x.bank || x.replaced,
    "Pay the waiter replacement before refunding a bank-paid sale",
  );
  let amount, tax, cost;
  let restoreRows = [];
  if (Array.isArray(r.lines)) {
    amount = r.amount || 0;
    tax = r.tax || 0;
    cost = r.cost || 0;
    if (r.restockDeferred === true) {
      for (const l of r.lines)
        for (const z of l.restock || []) restoreRows.push(z);
      cost = restoreRows.reduce((a, z) => a + (z.value || 0), 0);
    }
  } else {
    // Old whole-order returns had not moved stock yet.
    amount = x.due - (x.refundedAmount || 0);
    tax = x.tax - (x.refundedTax || 0);
    cost = 0;
    for (const l of x.lines)
      for (const z of l.used) {
        movement(z.item, z.q, "Return #" + x.id);
        fifo.restore(s, find(s.stock, z.item), z.layers, "Return #" + x.id, d);
        cost += z.value;
      }
    r.lines = x.lines.map((l) => ({
      product: l.product,
      name: l.name,
      n: l.n,
      unit: l.unit || "piece",
      station: l.station,
      condition: "Sealed",
      gross: l.amount,
      cost: (l.used || []).reduce((a, z) => a + z.value, 0),
      restock: (l.used || []).map((z) => ({
        item: z.item,
        qty: z.q,
        value: z.value,
        store: find(s.stock, z.item).store,
      })),
    }));
    r.amount = amount;
    r.tax = tax;
    r.cost = cost;
    r.gross = saleGross(x);
    r.restockDeferred = false;
  }
  // A late entry records cash that already left the drawer on the sale day, so
  // the daily Main cashier position is the meaningful availability check.
  const lateCash =
    late && x.terminal === "Main" ? business.mainMoney(s, saleDay) : null;
  check(
    x.tender === "delivery" ||
      (lateCash ? lateCash.available >= amount : balance(x.drawer) >= amount),
    "Insufficient cash in drawer for this refund",
  );
  if (s.dailyConfig && s.ops && x.terminal === "Butcher" && x.tender !== "delivery")
    check(
      amount <= require("./cashier-audit").butcherAvailable(s, d),
      "Insufficient unreserved Butcher cash for this refund",
    );
  const costRows = [];
  for (const z of restoreRows) {
    if (!z.qty) continue;
    let item = (s.stock || []).find((i) => i.id === z.item);
    if (!item)
      item = (s.stock || []).find(
        (i) => i.store === z.store && i.name === z.name && i.unit === z.unit,
      );
    if (!item && z.store) {
      const def =
        (s.materials || []).find((m) => m.materialId === z.materialId) ||
        (s.materials || []).find((m) => m.name === z.name && m.unit === z.unit);
      if (def) item = ctx.productRulesAt?.(s, def, z.store) || null;
    }
    check(item, "Restore stock material is unavailable: " + (z.name || z.item));
    const reason = "Customer return \u00b7 sale #" + x.id + " \u00b7 return #" + r.id;
    movement(item.id, z.qty, reason);
    fifo.receive(s, item, z.qty, z.value || 0, reason, d);
    costRows.push({ store: item.store, value: z.value || 0 });
  }
  const barGross = r.lines
    .filter((l) => l.station === "Bar")
    .reduce((total, l) => total + l.gross, 0);
  const grossReturned = r.lines.reduce((total, l) => total + l.gross, 0);
  const beverageNet = grossReturned
    ? Math.round(((amount - tax) * barGross) / grossReturned)
    : 0;
  const staffReversal = r.lines.reduce((a, l) => a + (l.staffCost || 0), 0);
  if (x.mealInfo)
    x.restored = (x.restored || 0) + r.lines.reduce((a, l) => a + (l.restored || 0), 0);
  if (amount || cost)
    journal((r.lateEntry ? "Late cash refund (late entry)" : "Cash refund") + " \u00b7 sale #" + x.id + " \u00b7 return #" + r.id, [
      [x.tender === "delivery" ? 1070 : x.drawer, -amount],
      [4010, beverageNet],
      [4000, amount - tax - beverageNet],
      [2010, tax],
      ...stockLinesByStore(costRows, s),
      [5000, -cost + staffReversal],
      [5040, -staffReversal],
    ]);
  if (x.mealInfo && amount)
    ctx.cashEvent?.("Employee refund", {
      sale: x.id,
      employee: x.employee,
      amount: -amount,
      drawer: x.drawer,
    });
  r.state = "Refunded";
  r.businessDate = d;
  r.refundAmount = amount;
  r.refundedBy = u.user;
  r.refundedAt = new Date().toISOString();
  r.restoredAt = r.refundedAt;
  r.cost = cost;
  x.refundedAmount = (x.refundedAmount || 0) + amount;
  x.refundedTax = (x.refundedTax || 0) + tax;
  const allDone = x.lines.every(
    (l) => saleReturnedMilli(s, x.id, l) === milli(l.n),
  );
  const pending = s.returns.some(
    (z) => z.sale === x.id && z.state === "Received",
  );
  x.state =
    allDone && !pending
      ? "Refunded"
      : x.refundedAmount > 0
        ? "Partly refunded"
        : x.state;
  return "Sale #" + x.id + " \u00b7 ETB " + amount / 100;
}

function saleGross(sale) {
  return (
    sale.total ||
    sale.lines.reduce(
      (n, l) => n + (l.amount ?? Math.round(l.price * l.n)),
      0,
    )
  );
}

module.exports = {
  request,
  decide,
  saleReturnedMilli,
  sourceStores,
  terminalOf,
};
