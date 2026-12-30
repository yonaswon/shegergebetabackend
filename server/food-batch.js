// Quantities are thousandths of the base unit. Monetary values are cents.
const fifo = require("./fifo"),
  catalog = require("./product-rules"),
  inventory = require("./inventory");
const visibility = require("./category-visibility"),
  audit = require("./station-audit");
const allowed = (s, loc, m) => visibility.materialAllowed(s, loc, m);
function validateRecipe(s, recipe) {
  for (const [id] of recipe) {
    const m = s.stock.find((x) => x.id === id);
    if (s.processing?.flags?.[m?.materialId]?.direct === false)
      throw Error(m.name + " requires preprocessing");
  }
}
function project(s, out, filters = {}) {
  if (out.products && s.processing)
    out.processingOnly = Object.keys(s.processing.flags)
      .filter((id) => !s.processing.flags[id].direct)
      .map(Number);
  if (!["Admin", "F&B"].includes(out.role)) return;
  const p = s.processing || { flags: {}, processes: [], batches: [] };
  const admin = out.role === "Admin";
  const pending = (s.ops?.reports || []).filter(
    (x) => x.food && x.status === "Pending",
  );
  out.food = {
    flags: p.flags,
    processes: p.processes,
    batches: p.batches
      .filter((x) => x.state !== "Finished")
      .map(({ cost, ...batch }) => batch),
    pending: admin
      ? pending.map((r) => ({
          ...r,
          suggested: fifo.estimate(s, catalog.source(s, r.stock), -r.diff),
        }))
      : pending,
    locations: inventory.locationsOf(s),
    materials: (s.materials || [])
      .filter((m) => !m.retired)
      .map(({ materialId: id, name, unit, packs, materialCategory }) => ({
        id,
        name,
        unit,
        packs,
        materialCategory,
      })),
    employees: admin
      ? s.people
          .filter((x) => x.active && x.salary > 0)
          .map((x) => [x.id, x.name])
      : [],
  };
  if (
    admin &&
    /^\d{4}-\d\d-\d\d$/.test(filters.foodDate) &&
    out.food.locations.includes(filters.foodStore)
  )
    out.foodReport = audit.ledger(s, filters.foodDate, filters.foodStore);
}
function setUse(s, m, enabled, direct) {
  const p = (s.processing ??= { flags: {}, processes: [], batches: [] });
  if (
    enabled &&
    !direct &&
    s.products.some(
      (x) =>
        x.active &&
        x.recipe?.some(
          ([id]) =>
            s.stock.find((i) => i.id === id)?.materialId === m.materialId,
        ),
    )
  )
    throw Error("Remove this material from active product recipes first");
  if (enabled) p.flags[m.materialId] = { direct: direct === true };
  else delete p.flags[m.materialId];
}
function apply(ctx) {
  const {
    s,
    c,
    u,
    d,
    check,
    find,
    add,
    journal,
    stockAccount,
    dateLocked,
    qtyFor,
    money,
  } = ctx;
  const admin = u.role === "Admin",
    fb = u.role === "F&B",
    cashier = u.role === "Butcher cashier";
  const time = new Date().toISOString(),
    o = s.ops;
  const p = (s.processing ??= { flags: {}, processes: [], batches: [] });
  function mat(id) {
    const m = s.materials.find((x) => x.materialId === +id && !x.retired);
    check(m, "Select an active material");
    return m;
  }
  function move(item, n, type, ref, date = d) {
    const before = item.q;
    check(
      n !== 0 && Number.isSafeInteger(before + n) && (n > 0 || before + n >= 0),
      "Check stock for " + item.name,
    );
    item.q += n;
    add(s.moves, {
      stockId: item.id,
      store: item.store,
      item: item.name,
      unit: item.unit,
      date,
      time,
      qty: n,
      before,
      after: item.q,
      type,
      reason: type,
      transaction: c.key,
      reference: ref,
    });
  }
  if (
    ["cashierWaste", "extraWaste", "confirmWaste", "resolveWaste"].includes(
      c.op,
    )
  ) {
    const reviewing = ["confirmWaste", "resolveWaste"].includes(c.op);
    const r = reviewing ? find(o.reports, c.id) : null;
    const extra = r ? r.food === "extra" : c.op === "extraWaste";
    check(
      r
        ? r.status === "Pending" &&
            (extra
              ? admin && c.op === "resolveWaste"
              : r.food === "cashier" && fb && c.op === "confirmWaste")
        : extra
          ? fb
          : cashier,
      "Permission denied or already reviewed",
    );
    const date = r?.date || (extra ? c.businessDay : d);
    const day = o.days.find((x) => x.date === date);
    check(
      day &&
        date <= d &&
        !dateLocked(s, date) &&
        !["Submitted", "Audited"].includes(day.status),
      "Choose an open audit date",
    );
    const item = find(s.stock, r?.stock || c.item);
    check(
      item.store === "Butcher" &&
        (reviewing || allowed(s, "Butcher", mat(item.materialId))),
      "Select an allowed butcher material",
    );
    const row = audit
      .ledger(s, date, "Butcher")
      .rows.find((x) => x.id === item.id);
    // Keep unresolved reports separate from posted stock.
    const reserved = o.reports.filter(
      (x) => x.food && x.stock === item.id && x.status === "Pending" && x !== r,
    );
    const correcting = extra && reviewing && c.decision === "Correct";
    const n = r
      ? correcting
        ? String(c.qty) === "0"
          ? 0
          : qtyFor(item, c.qty)
        : -r.diff
      : qtyFor(item, c.qty);
    check(
      (correcting && n === 0) ||
        (n > 0 &&
          n <=
            row.closing +
              reserved
                .filter((x) => x.date <= date)
                .reduce((v, x) => v + x.diff, 0) &&
          n <= item.q + reserved.reduce((v, x) => v + x.diff, 0)),
      "Check wastage against available stock",
    );
    if (!r) {
      check(!audit.review(s, date, "Butcher"), "Already audited");
      check(String(c.reason || "").trim(), "Enter a reason");
      add(o.reports, {
        date,
        time,
        store: "Butcher",
        stock: item.id,
        name: item.name,
        unit: item.unit,
        food: extra ? "extra" : "cashier",
        diff: -n,
        reason: String(c.reason).slice(0, 250),
        status: "Pending",
      });
      return "Wastage pending review";
    }
    check(
      r.unit === item.unit && r.actor !== u.user,
      "Independent review required",
    );
    const decision = extra ? c.decision : "Approve";
    check(
      ["Approve", "Correct", "Penalty"].includes(decision),
      "Choose one decision",
    );
    const penalty = decision === "Penalty";
    const value = fifo.consume(s, item, n).value;
    if (penalty) {
      const employee = find(s.people, c.person);
      check(
        employee.active && employee.salary > 0,
        "Choose an active salaried employee",
      );
      const amount = money(c.amount);
      check(amount > 0, "Enter penalty amount");
      r.penalty = add(s.penalties, {
        person: employee.id,
        name: employee.name,
        amount,
        state: "Approved",
        reason: "Butcher shortage · " + r.reason,
        evidence: "Wastage #" + r.id,
        reviewedBy: u.user,
        reviewedAt: time,
      }).id;
    }
    if (n) move(item, -n, penalty ? "Audit shortage" : "Waste", r.id, date);
    const snap = day.snapshot?.find((x) => x.id === item.id);
    if (snap) snap.q -= n;
    if (value)
      ctx.postOn(date, "Butcher " + decision + " #" + r.id, [
        [stockAccount("Butcher", s), -value],
        [penalty ? 5060 : 5010, value],
      ]);
    Object.assign(r, {
      status: "Approved",
      decision,
      reported: r.diff,
      diff: -n,
      reviewer: u.user,
      reviewed: time,
      value,
    });
    return "Butcher " + decision + " #" + r.id;
  }
  check(admin || fb, "Permission denied");
  if (c.op === "flag") {
    check(admin, "Admin required");
    const m = mat(c.material);
    setUse(s, m, c.enabled, c.direct);
    return "Updated preprocessing · " + m.name;
  }
  if (c.op === "define") {
    check(
      admin &&
        Array.isArray(c.inputs) &&
        c.inputs.length &&
        String(c.name || "").trim(),
      "Admin, process name and inputs required",
    );
    const output = mat(c.output),
      dest = c.destination;
    check(
      inventory.locationsOf(s).includes(dest) && allowed(s, dest, output),
      "Invalid destination",
    );
    const unit = c.unit || output.unit;
    const factor =
      unit === output.unit
        ? 1000
        : output.packs?.find((x) => x.label === unit)?.factor;
    check(factor, "Select an output unit");
    const expected = qtyFor(output, c.expected),
      tolerance = String(c.tolerance) === "0" ? 0 : qtyFor(output, c.tolerance);
    check(tolerance <= expected, "Check yield tolerance");
    const inputs = c.inputs.map((x) => {
      const m = mat(x.material);
      check(p.flags[m.materialId], "Select a preprocessing input");
      return {
        material: m.materialId,
        name: m.name,
        unit: m.unit,
        qty: qtyFor(m, x.qty),
      };
    });
    check(
      new Set(inputs.map((x) => x.material)).size === inputs.length,
      "Combine repeated inputs",
    );
    const def = {
      name: String(c.name).trim().slice(0, 100),
      inputs,
      output: output.materialId,
      outputName: output.name,
      base: output.unit,
      unit,
      factor,
      expected,
      tolerance,
      destination: dest,
    };
    if (c.id) Object.assign(find(p.processes, c.id), def);
    else add(p.processes, def);
    return "Saved process · " + def.name;
  }
  check(fb || (admin && c.op === "finalize"), "F&B required");
  const start = c.op === "start";
  if (start && c.revision != null)
    check(
      c.revision === s.version,
      "Process changed. Refresh the recipe before starting",
    );
  const batch = start
    ? add(p.batches, {
        process: structuredClone(find(p.processes, c.id)),
        state: "Active",
        cost: 0,
        extras: [],
        started: time,
      })
    : find(p.batches, c.id);
  const def = batch.process,
    output = mat(def.output);
  check(
    output.unit === def.base && allowed(s, def.destination, output),
    "Check output material and destination",
  );
  function issue(line) {
    const m = mat(line.material);
    check(
      m.unit === line.unit && (!start || p.flags[m.materialId]),
      "Check process inputs",
    );
    const item = catalog.at(s, m, "Store");
    move(item, -line.qty, "Process input", batch.id);
    batch.cost += fifo.consume(s, item, line.qty).value;
  }
  if (start) {
    def.inputs.forEach(issue);
    return "Started " + def.name;
  }
  if (c.op === "extra") {
    const line = def.inputs.find((x) => x.material === +c.material);
    check(
      batch.state === "Active" && line,
      "Choose a listed ingredient on an active batch",
    );
    const extra = {
      ...line,
      qty: qtyFor(mat(line.material), c.qty),
      actor: u.user,
      time,
    };
    issue(extra);
    batch.extras.push(extra);
    return "Added " + line.name;
  }
  const review = c.op === "finalize";
  check(
    review
      ? admin && batch.state === "Pending"
      : fb && c.op === "finish" && batch.state === "Active",
    "Invalid batch decision",
  );
  const qty = qtyFor(output, c.qty);
  const n = (qty * def.factor) / 1000;
  check(
    Number.isSafeInteger(n) &&
      n > 0 &&
      (output.allowDecimal !== false || n % 1000 === 0),
    "Check output precision",
  );
  if (!review) {
    Object.assign(batch, {
      reported: qty,
      submittedBy: u.user,
      submitted: time,
    });
    if (batch.extras.length || Math.abs(qty - def.expected) > def.tolerance) {
      batch.state = "Pending";
      return "Awaiting admin approval";
    }
  }
  const item = catalog.at(s, output, def.destination);
  move(item, n, "Process output", batch.id);
  fifo.receive(s, item, n, batch.cost, "Processing #" + batch.id, d);
  const from = stockAccount("Store", s),
    to = stockAccount(def.destination, s);
  if (batch.cost && from !== to)
    journal("Processing #" + batch.id, [
      [from, -batch.cost],
      [to, batch.cost],
    ]);
  Object.assign(batch, {
    state: "Finished",
    actual: qty,
    finished: time,
    finishedBy: u.user,
  });
  return "Finished " + def.name;
}
module.exports = { setUse, apply, project, validateRecipe };
