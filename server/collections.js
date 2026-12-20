// All amounts below are integer cents. Called inside the ledger's write transaction.
const menu = require("./menu");
const modes = ["float", "collection", "closing"];
const keyOf = (label) =>
  String(label || "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
function init(s) {
  if (!s.collectionsVersion) {
    // Historical labels do not establish that two vouchers belonged to the same party.
    for (const x of s.sales || [])
      if (x.table && !x.visit) x.legacyTable = true;
  }
  s.collectionsVersion = 1;
  s.collectionPolicy ||= { mode: "float", limits: {} };
  s.tables ||= [];
  // Each table keeps one permanent public key; existing tables are migrated once.
  menu.ensureTableKeys(s.tables);
  s.visits ||= [];
  s.cashEvents ||= [];
  s.openings ||= [];
}
function open(s, label) {
  return s.visits.find((v) => !v.closed && keyOf(v.label) === keyOf(label));
}
function remaining(x) {
  return x.replaced ? 0 : x.bank - (x.reimbursed || 0);
}
function project(s) {
  const groups = new Map();
  for (const x of s.sales)
    if (x.visit && x.state !== "Cancelled") {
      if (!groups.has(x.visit)) groups.set(x.visit, []);
      groups.get(x.visit).push(x);
    }
  const visits = s.visits.map((v) => {
    const rows = groups.get(v.key) || [];
    return {
      ...v,
      count: rows.length,
      total: rows.reduce((n, x) => n + x.due, 0),
      outstanding: rows
        .filter((x) => x.state === "Pending")
        .reduce((n, x) => n + x.due-x.cash-x.bank, 0),
      counters: [...new Set(rows.map((x) => x.terminal))],
      waiters: [...new Set(rows.map((x) => x.name))],
      awaiting: rows.some((x) => x.declaredBank > 0 && x.state === "Pending"),
    };
  });
  return visits;
}
function attach(s, c, d, check) {
  const label = String(c.table || "")
    .trim()
    .replace(/\s+/g, " ");
  check(label.length <= 32, "Use a table name up to 32 characters");
  if (!label)
    return { mode: (c.catalog && c.paymentMode) || s.collectionPolicy.mode };
  const table = s.tables.find((t) => keyOf(t.label) === keyOf(label));
  let visit = open(s, label);
  const stale =
    (c.visit && c.visit !== visit?.key) ||
    (c.newVisit && visit && visit.key !== c.key);
  if (stale && c.catalog)
    return { mode: c.paymentMode || "float", conflict: true, label };
  check(!stale, "Table changed. Select the table again.");
  check(!table || table.active || visit, "Inactive table");
  if (!visit) {
    visit = {
      key: c.key,
      label: table?.label || label,
      tableId: table?.id,
      date: d,
      time: new Date().toISOString(),
      mode: (c.catalog && c.paymentMode) || s.collectionPolicy.mode,
    };
    s.visits.push(visit);
  }
  return visit;
}
function apply(ctx) {
  const {
    s,
    c,
    d,
    user,
    u,
    check,
    find,
    add,
    journal,
    balance,
    money,
    verified,
    canAct,
    dateLocked,
  } = ctx;
  const time = new Date().toISOString(),
    cashier = u.role.endsWith("cashier");
  const record = (kind, fields) => add(s.cashEvents, { time, kind, ...fields });
  const allowed = (x) =>
    check(!cashier || x.terminal + " cashier" === u.role, "Wrong terminal");
  const enabled = (x) => {
    allowed(x);
    check(!dateLocked(s, x.date), "Original period locked");
  };
  const requireAction = (a) => check(canAct(a), "Permission denied: " + a);
  if (c.action === "paymentPolicy") {
    check(modes.includes(c.mode), "Choose a collection mode");
    s.collectionPolicy.mode = c.mode;
    if (c.account) {
      const id = String(c.account);
      check(
        ["Main", "Butcher"].includes(id) ||
          s.people.some((p) => p.role === "Waiter" && String(p.id) === id),
        "Unknown cash holder",
      );
      const minimum = money(c.minimum, true),
        target = money(c.target, true);
      check(minimum <= target, "Minimum exceeds target");
      s.collectionPolicy.limits[id] = { minimum, target };
    }
    return c.mode;
  }
  if (c.action === "rotateTableKey") {
    const table = find(s.tables, c.id);
    check(
      c.currentKey === undefined || table.publicKey === c.currentKey,
      "Table QR code already changed. Refresh and review.",
    );
    table.publicKey = menu.newTableKey(new Set(s.tables.map((t) => t.publicKey)));
    table.keyRotatedAt = time;
    return table.label;
  }
  if (c.action === "registerTable") {
    const count = Number(c.count || 1),
      capacity = Number(c.capacity || 4);
    check(
      Number.isInteger(count) &&
        count > 0 &&
        count <= 100 &&
        Number.isInteger(capacity) &&
        capacity > 0 &&
        capacity <= 999,
      "Invalid table count or capacity",
    );
    for (let i = 1; i <= count; i++) {
      const label =
        String(c.label || "")
          .trim()
          .replace(/\s+/g, " ") + (count > 1 ? String(i).padStart(2, "0") : "");
      check(
        label &&
          label.length <= 32 &&
          !s.tables.some(
            (t) => t.id !== +c.id && keyOf(t.label) === keyOf(label),
          ),
        "Invalid or duplicate table",
      );
      const fields = {
        label,
        area: String(c.area || "")
          .trim()
          .slice(0, 60),
        capacity,
        active: c.active !== false,
      };
      if (c.id) {
        const t = find(s.tables, c.id);
        check(count === 1 && !open(s, t.label), "Close this table first");
        Object.assign(t, fields);
      } else {
        add(s.tables, {
          ...fields,
          publicKey: menu.newTableKey(new Set(s.tables.map((t) => t.publicKey))),
          keyCreatedAt: time,
        });
      }
    }
    return c.label;
  }
  if (c.action === "openDay") {
    check(!s.openings.some((o) => o.date === d), "Day already opened");
    const holders = Object.fromEntries(
      s.people
        .filter((p) => p.active && p.role === "Waiter")
        .map((p) => [p.id, p.cash]),
    );
    Object.assign(holders, { Main: balance(1010), Butcher: balance(1020) });
    const counted = {};
    for (const [id, value] of Object.entries(holders)) {
      counted[id] = money(c.counted?.[id], true);
      check(
        counted[id] === value || String(c.reason || "").trim(),
        "Explain opening differences",
      );
    }
    add(s.openings, {
      time,
      firstEvent: s.cashEvents.length + 1,
      holders,
      counted,
      reason: String(c.reason || ""),
    });
    return d;
  }
  if (c.action === "replenish") {
    const person = find(s.people, c.person);
    let amount = money(c.amount);
    const selected = new Set(c.ids || []);
    for (const x of s.sales.filter(
      (x) =>
        x.waiter === person.id &&
        x.state === "Settled" &&
        remaining(x) > 0 &&
        (!selected.size || selected.has(x.id)),
    )) {
      if (!amount) break;
      allowed(x);
      const n = Math.min(amount, remaining(x));
      check(balance(x.drawer) >= n, "Insufficient cash in " + x.terminal);
      journal("Replenish " + person.name + " #" + x.id, [
        [x.drawer, -n],
        [1030, n],
      ]);
      person.cash += n;
      x.reimbursed = (x.reimbursed || 0) + n;
      x.replaced = x.reimbursed === x.bank;
      amount -= n;
      record("Reimbursement", {
        waiter: person.id,
        sale: x.id,
        drawer: x.drawer,
        amount: n,
      });
    }
    check(!amount, "Amount exceeds outstanding replacements");
    return person.name;
  }
  if (c.action === "correctPayment") {
    const x = find(s.sales, c.id);
    check(
      x.paymentKey && c.reason?.trim(),
      "Select a payment and enter a reason",
    );
    if(x.grouped)return reverseGroup(ctx,x,time,enabled,record);
    const rows = s.sales.filter((y) => y.paymentKey === x.paymentKey);
    for (const y of rows) {
      enabled(y);
      check(
        y.state === "Settled" && !y.grouped &&
          !y.reimbursed &&
          !y.tipPaid &&
          !(y.bank && y.replaced && y.mode === "float") &&
          !y.refundedAmount,
        "Paid or refunded payment requires financial review",
      );
      const w = find(s.people, y.waiter);
      if (y.mode === "float") {
        w.cash -= y.cash;
      } else check(balance(y.drawer) >= y.cash, "Insufficient drawer cash");
      const j = find(s.journals, y.settlementJournal);
      j.reversed = journal(
        "Reverse payment #" + y.id + " " + c.reason,
        j.lines.map(([a, n]) => [a, -n]),
        { reversal: j.id },
      ).id;
      if (y.proof) {
        const p = find(s.proofs, y.proof);
        p.state = "Reversed";
        p.reason = c.reason;
      }
      const v = s.visits.find((v) => v.key === y.visit);
      if (v && !v.deferred) {
        check(
          !open(s, v.label) || open(s, v.label) === v,
          "Table reused. Resolve active visit first",
        );
        delete v.closed;
      }
      record("Payment reversal", {
        sale: y.id,
        waiter: y.waiter,
        amount: y.mode === "float" ? -y.cash : 0,
        reason: c.reason,
        proof: y.proof,
      });
      Object.assign(y, {
        cash: 0,
        bank: 0,
        tip: 0,
        state: "Pending",
        replaced: false,
        proof: null,
        paymentKey: null,
      });
    }
    return c.reason;
  }
  const v = s.visits.find((v) => v.key === c.visit && !v.closed);
  if (c.action === "assignVisit") {
    check(v && !cashier, "Choose an active visit");
    const waiter = find(s.people, c.person);
    check(waiter.active && waiter.role === "Waiter", "Select an active waiter");
    v.responsible = waiter.name;
    v.responsibleId = waiter.id;
    return v.label + " · " + waiter.name;
  }
  if (c.action === "closeVisit") {
    check(v, "Visit already closed");
    const rows = s.sales.filter((x) => x.visit === v.key);
    const unpaid = rows.some((x) => x.state === "Pending");
    check(!unpaid || c.deferPayment === true, "Reconcile all counters first");
    check(!dateLocked(s, v.date), "Original period locked");
    check(
      !cashier || rows.some((x) => x.terminal + " cashier" === u.role),
      "Wrong counter",
    );
    v.closed = time;
    v.closedBy = user;
    // A deferred visit stays closed even if a later payment is reversed.
    if (unpaid) v.deferred = true;
    return v.label + (unpaid ? " · payment deferred" : "");
  }
  check(
    Array.isArray(c.ids) &&
      c.ids.length &&
      new Set(c.ids.map(Number)).size === c.ids.length,
    "Select distinct vouchers",
  );
  const rows = c.ids.map((id) => find(s.sales, id)).sort((a, b) => a.id - b.id);
  for (const x of rows) {
    enabled(x);
    check(x.state === "Pending", "Already settled");
    if(!c.grouped)check(x.visit === rows[0].visit, "Different table visits");
  }
  if(c.grouped||rows.some(x=>x.special?.outstanding)){
    if(!c.grouped){check(!c.provider,"Use Group matching for verified transfers");return grouped({...ctx,c:{...c,transfers:[]},verified:[]},rows,time,record)}
    return grouped(ctx,rows,time,record)
  }
  check(!rows.some(x=>x.grouped),"Use Group matching to complete a partial payment");
  if (c.action === "moveVisit") {
    check(
      rows.every((x) => (x.mode || "float") === (rows[0].mode || "float")),
      "Mixed collection workflows",
    );
    const label = String(c.label || "").trim();
    check(label && label.length <= 32, "Enter a destination");
    const target = attach(s, { label, table: label, key: c.key }, d, check);
    check(
      target.key !== rows[0].visit &&
        (!s.sales.some((x) => x.visit === target.key) ||
          target.mode === (rows[0].mode || "float")),
      "Choose a different table with the same payment mode",
    );
    target.mode = rows[0].mode || "float";
    const previous = rows[0].visit;
    for (const x of rows) {
      x.visit = target.key;
      x.table = target.label;
      delete x.tableConflict;
      for (const ticket of s.tickets.filter((t) => t.sale === x.id))
        ticket.table = x.table;
    }
    const old = s.visits.find((o) => o.key === previous);
    if (
      old &&
      !s.sales.some((x) => x.visit === previous && x.state !== "Cancelled")
    )
      old.closed = time;
    return label;
  }
  const deferred =
    rows[0].visit &&
    s.visits.find(
      (visit) =>
        visit.key === rows[0].visit && visit.closed && visit.deferred,
    );
  if (deferred)
    check(
      !c.close && (!c.visit || c.visit === deferred.key),
      "Collect the previous visit without closing another table",
    );
  if (!deferred && rows.some((x) => x.mode === "closing" && x.visit)) {
    check(
      c.action === "collect" &&
        c.close &&
        v &&
        v.key === rows[0].visit &&
        s.sales
          .filter((x) => x.visit === v.key && x.state === "Pending")
          .every((x) => rows.includes(x)),
      "Pay all outstanding vouchers when closing this visit",
    );
  }
  const total = rows.reduce((n, x) => n + x.due, 0),
    cash = money(c.cash, true),
    bank = total - cash;
  check(bank >= 0, "Cash exceeds amount due");
  let proof,
    tip = 0,
    recipient;
  if (c.action === "collect" && bank) {
    requireAction("fetchProof");
    check(
      s.payproof &&
        verified?.state === "Verified" &&
        verified.provider === String(c.provider),
      "Verified company payment required",
    );
    check(
      !s.proofs.some(
        (p) =>
          (p.provider === verified.provider ||
            (p.bank === verified.bank && p.ref === verified.ref)) &&
          p.state !== "Verified",
      ),
      "Already connected or under review",
    );
    const amount = money(verified.amount);
    check(amount >= bank, "Insufficient transfer");
    check(
      amount === money(c.confirmedAmount),
      "Transfer changed. Review amount again.",
    );
    tip = amount - bank;
    recipient = rows.find((x) => x.waiter === +c.tipWaiter);
    check(!tip || recipient, "Select the waiter receiving the tip");
    proof = s.proofs.find((p) => p.provider === verified.provider);
    check(
      !s.proofs.some(
        (p) =>
          p !== proof && p.bank === verified.bank && p.ref === verified.ref,
      ),
      "Duplicate bank reference",
    );
    const fields = {
      ...verified,
      amount,
      state: "Connected",
      sale: rows[0].id,
      sales: rows.map((x) => x.id),
      paymentKey: c.key,
    };
    if (proof) Object.assign(proof, fields);
    else proof = add(s.proofs, fields);
  } else if (c.action === "collect")
    check(!c.provider, "Remove transfer for cash settlement");
  let cumulative = 0,
    allocated = 0;
  for (const x of rows) {
    cumulative += x.due;
    const part =
      Number(
        (BigInt(bank) * BigInt(cumulative) + BigInt(Math.floor(total / 2))) /
          BigInt(total),
      ) - allocated;
    allocated += part;
    if (c.action === "declarePayment") {
      x.declaredBank = part;
      x.declaredCash = x.due - part;
      record("Split saved", {
        sale: x.id,
        waiter: x.waiter,
        amount: 0,
        declaredBank: part,
        declaredCash: x.declaredCash,
      });
      continue;
    }
    check(c.action === "collect", "Invalid action");
    const n = x.due - part,
      t = x === recipient ? tip : 0,
      float = (x.mode || "float") === "float";
    if (float) find(s.people, x.waiter).cash += n;
    const j = journal("Collection #" + x.id, [
      [float ? 1030 : x.drawer, n],
      [1050, part + t],
      [2020, -t],
      [1060, -x.due],
    ]);
    Object.assign(x, {
      mode: x.mode || "float",
      cash: n,
      bank: part,
      tip: t,
      proof: proof?.id,
      state: "Settled",
      paymentKey: c.key,
      settlementJournal: j.id,
      replaced: !float && part > 0,
      settledAt: time,
    });
    if (x.mealInfo)
      record("Employee payment", {
        sale: x.id,
        employee: x.employee,
        amount: float ? n : 0,
        cash: n,
        bank: part,
        tip: t,
        drawer: x.drawer,
        proof: proof?.id,
      });
    else
      record("Customer payment", {
        sale: x.id,
        waiter: x.waiter,
        amount: float ? n : 0,
        cash: n,
        bank: part,
        tip: t,
        drawer: x.drawer,
        proof: proof?.id,
      });
  }
  if (
    c.close &&
    v &&
    rows[0].visit === v.key &&
    !s.sales.some((x) => x.visit === v.key && x.state === "Pending") &&
    c.action === "collect"
  ) {
    v.closed = time;
    v.closedBy = user;
  }
  return rows.map((x) => x.id).join(",");
}
module.exports = { init, attach, project, apply, remaining };

function grouped(ctx, rows, time, record) {
  const { s, c, u, check, find, add, journal, money, verified, canAct, user } =
    ctx;
  check(
    canAct("settle") && c.action === "collect" && rows.length,
    "Payment permission required",
  );
  check(
    rows.every(
      (x) =>
        x.state === "Pending" &&
        (!x.special || x.special.outstanding) &&
        (x.mode || "float") === (rows[0].mode || "float"),
    ),
    "Select unpaid receipts using one collection mode",
  );
  check(
    Array.isArray(c.transfers) &&
      Array.isArray(verified) &&
      verified.length === c.transfers.length,
    "Refresh transfers",
  );
  const proofs = verified.map((p, i) => {
    const t = c.transfers[i];
    check(
      s.payproof &&
        canAct("fetchProof") &&
        p.state === "Verified" &&
        p.provider === t.provider &&
        p.ref === t.ref &&
        p.bank === t.bank &&
        String(p.receiverId || "") === String(t.receiverId || "") &&
        money(p.amount) === t.amount,
      "Transfer changed. Refresh PayProof.",
    );
    const prior = s.proofs.find((z) => z.provider === p.provider);
    check(
      (!prior || prior.state === "Verified") &&
        !s.proofs.some(
          (z) => z !== prior && z.bank === p.bank && z.ref === p.ref,
        ),
      "Transfer already connected or duplicate reference",
    );
    const fields = {
      ...p,
      amount: t.amount,
      state: "Connected",
      paymentKey: c.key,
      sales: [],
      allocations: [],
    };
    return prior ? Object.assign(prior, fields) : add(s.proofs, fields);
  });
  let bank = proofs.reduce((n, p) => n + p.amount, 0),
    cash = money(c.cash, true);
  const outstanding = (x) => x.due - x.cash - x.bank;
  const total = rows.reduce((n, x) => n + outstanding(x), 0);
  const tip = Math.max(0, bank + cash - total);
  check(
    bank + cash > 0 &&
      cash <= total &&
      tip <= bank &&
      tip === money(c.tip || 0, true),
    "Review totals and confirm any tip",
  );
  const recipient = rows.find((x) => x.waiter === +c.tipWaiter);
  check(!tip || (recipient && !recipient.employee), "Choose a tip recipient");
  const splits = c.allocations || [];
  check(
    Array.isArray(splits) &&
      splits.length <= rows.length &&
      new Set(splits.map((a) => a.id)).size === splits.length &&
      splits.every(
        (a) =>
          rows.some((x) => x.id === a.id) &&
          Number.isSafeInteger(a.bank) &&
          a.bank >= 0,
      ),
    "Invalid allocation",
  );
  const group = add((s.paymentGroups ??= []), {
    time,
    key: c.key,
    proofs: proofs.map((p) => p.id),
    cash,
    bank: bank - tip,
    tip,
    rows: [],
  });
  let left = proofs.map((p) => p.amount);
  bank -= tip;
  for (const x of rows) {
    const due = outstanding(x),
      part = splits.find((a) => a.id === x.id)?.bank ?? Math.min(due, bank),
      n = Math.min(due - part, cash),
      t = x === recipient ? tip : 0;
    check(part <= due && part <= bank, "Recheck receipt allocations");
    if (!part && !n && !t) continue;
    cash -= n;
    bank -= part;
    let need = part + t;
    for (const [i, p] of proofs.entries()) {
      const take = Math.min(need, left[i]);
      if (!take) continue;
      left[i] -= take;
      need -= take;
      p.sales.push(x.id);
      p.sale ??= x.id;
      p.allocations.push({ sale: x.id, amount: take });
      x.proofIds ??= [];
      x.proofIds.push(p.id);
      x.proof ??= p.id;
    }
    const float = !x.special && (x.mode || "float") === "float";
    if (float) find(s.people, x.waiter).cash += n;
    const j = journal("Grouped payment #" + x.id, [
      [float ? 1030 : x.drawer, n],
      [1050, part + t],
      [2020, -t],
      [1060, -part - n],
    ]);
    x.bank += part;
    x.cash += n;
    x.tip = (x.tip || 0) + t;
    if (part) x.replaced = !float;
    if (x.special) x.special.outstanding = outstanding(x);
    if (!outstanding(x)) {
      x.state = "Settled";
      x.settledAt = time;
    }
    x.paymentKey = c.key;
    x.grouped = true;
    x.settlementJournal = j.id;
    group.rows.push({
      sale: x.id,
      journal: j.id,
      cash: n,
      bank: part,
      tip: t,
      float,
    });
    record("Grouped customer payment", {
      sale: x.id,
      waiter: x.waiter,
      amount: float ? n : 0,
      cash: n,
      bank: part,
      tip: t,
      drawer: x.drawer,
      group: group.id,
    });
  }
  check(!cash && !bank && left.every((n) => !n), "Allocation mismatch");
  for (const key of new Set(rows.map((x) => x.visit).filter(Boolean))) {
    const v = s.visits.find((v) => v.key === key);
    if (
      v &&
      !v.closed &&
      (c.close ||
        (Array.isArray(c.closeVisits) && c.closeVisits.includes(key)) ||
        v.mode === "closing") &&
      !s.sales.some((x) => x.visit === key && x.state === "Pending")
    ) {
      v.closed = time;
      v.closedBy = user;
    }
  }
  return "Payment group " + group.id;
}

function reverseGroup(ctx, x, time, enabled, record) {
  const { s, c, u, user, check, find, journal, balance, dateLocked } = ctx;
  const g = s.paymentGroups.find((a) => a.key === x.paymentKey);
  check(
    u.role === "Admin" && g && !g.reversed && !dateLocked(s, g.date),
    "Select an unlocked payment group",
  );
  for (const row of g.rows) {
    const sale = find(s.sales, row.sale);
    enabled(sale);
    check(
      sale.paymentKey === g.key &&
        !sale.refundedAmount &&
        !sale.reimbursed &&
        !sale.retained &&
        !sale.tipPaid &&
        (!sale.shift ||
          s.ops.shifts.some((t) => t.id === sale.shift && !t.end)) &&
        !s.ops.days.some((a) => a.date === sale.date && a.status !== "Open"),
      "Review newer payments, closed shifts or payouts before reversing",
    );
    if (row.float) find(s.people, sale.waiter).cash -= row.cash;
    else check(balance(sale.drawer) >= row.cash, "Insufficient cash");
    const j = find(s.journals, row.journal);
    j.reversed = journal(
      "Reverse grouped payment #" + sale.id + " · " + c.reason,
      j.lines.map(([a, n]) => [a, -n]),
      { reversal: j.id },
    ).id;
    sale.cash -= row.cash;
    sale.bank -= row.bank;
    sale.tip -= row.tip;
    sale.state = "Pending";
    delete sale.settledAt;
    if (sale.special)
      sale.special.outstanding = sale.due - sale.cash - sale.bank;
    const prior = s.paymentGroups.findLast(
      (a) => a !== g && !a.reversed && a.rows.some((z) => z.sale === sale.id),
    );
    sale.paymentKey = prior?.key;
    sale.grouped = !!prior;
    sale.settlementJournal = prior?.rows.find(
      (z) => z.sale === sale.id,
    )?.journal;
    sale.proofIds = (sale.proofIds || []).filter(
      (id) => !g.proofs.includes(id),
    );
    sale.proof = sale.proofIds[0];
    if (!sale.bank) sale.replaced = false;
    const visit = s.visits.find((v) => v.key === sale.visit && v.closed);
    if (visit) visit.deferred = true;
    record("Grouped payment reversal", {
      sale: sale.id,
      group: g.id,
      reason: c.reason,
      amount: row.float ? -row.cash : 0,
    });
  }
  g.reversed = { time, user, reason: c.reason };
  for (const id of g.proofs) {
    const p = find(s.proofs, id);
    p.state = "Verified";
    p.history ??= [];
    p.history.push({ key: g.key, allocations: p.allocations, ...g.reversed });
    delete p.paymentKey;
    delete p.sales;
    delete p.sale;
    delete p.allocations;
  }
  return c.reason;
}
