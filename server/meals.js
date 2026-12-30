const quote = require("../desktop/ui/mealCalc");
function migrateEligibility(s, plan) {
  if (plan.eligibilityVersion === 2) return;
  const flagged = (s.products || [])
    .filter((p) => p.alcohol)
    .map((p) => p.id);
  if (plan.type === "daily") {
    if (plan.legacy) {
      const products = {};
      for (const [id, rate] of Object.entries(plan.legacy))
        products[id] = +rate || 0;
      for (const id of flagged) products[id] = 0;
      plan.products = products;
      plan.categories = {};
      plan.legacy = null;
    } else {
      const categories = {};
      for (const c of s.categories || []) categories[c.id] = null;
      const products = {};
      for (const p of s.products || []) {
        if (p.alcohol) products[p.id] = 0;
        else if (!p.isService && !Object.hasOwn(categories, p.categoryId))
          products[p.id] = null;
      }
      plan.products = products;
      plan.categories = categories;
      plan.legacy = null;
    }
  } else {
    const products = { ...(plan.products || {}) };
    for (const id of flagged) products[id] = 0;
    plan.products = products;
    plan.categories = { ...(plan.categories || {}) };
    plan.legacy = null;
  }
  plan.eligibilityVersion = 2;
}
function init(s) {
  for (const p of s.products || []) {
    if(!s.productRulesVersion) p.alcohol ??=
      !!p.age || /\b(beer|wine|whisky|whiskey|vodka|rum|gin)\b/i.test(p.name);
    if (p.terminal === "Butcher" && p.unit === "kg") {
      p.unit = "piece";
      p.defaultQty = 1;
      p.reviewRecipe = true;
    }
  }
  if (!s.allowancePlans) {
    s.allowancePlans = [];
    s.employeeAllowanceAssignments = [];
    s.allowancePlanVersions = [];
    for (const p of s.people.filter((p) => p.meal > 0)) {
      const legacy = Object.keys(p.mealRates || {}).length ? p.mealRates : null;
      let plan = s.allowancePlans.find(
        (x) =>
          x.limit === p.meal &&
          JSON.stringify(x.legacy) === JSON.stringify(legacy),
      );
      if (!plan) {
        plan = {
          id: s.allowancePlans.length + 1,
          name:
            "Existing · " +
            p.meal / 100 +
            " ETB" +
            (legacy ? " · " + p.code : ""),
          type: "daily",
          limit: p.meal,
          legacy,
          active: true,
          version: 1,
          products: {},
          categories: {},
        };
        s.allowancePlans.push(plan);
        s.allowancePlanVersions.push({ ...plan });
      }
      s.employeeAllowanceAssignments.push({
        employee: p.id,
        plan: plan.id,
        effective: "0000-01-01",
        actor: "Migration",
      });
    }
  }
  for (const plan of s.allowancePlans) migrateEligibility(s, plan);
}
function account(s, p, date) {
  const assignment = s.employeeAllowanceAssignments.findLast(
    (a) => a.employee === p.id && a.effective <= date,
  );
  let plan = s.allowancePlans.find(
    (a) => a.id === assignment?.plan && a.active,
  );
  const rows = s.sales.filter(
    (x) =>
      x.employee === p.id &&
      x.date === date &&
      !["Cancelled", "Refunded"].includes(x.state),
  );
  const used = rows.reduce((n, x) => n + x.covered - (x.restored || 0), 0);
  const usedPlan = rows.find(
    (x) => x.mealInfo && x.covered > (x.restored || 0),
  )?.planSnapshot;
  if (plan && usedPlan && usedPlan.id === plan.id) plan = usedPlan;
  let unavailability = { unavailable: false, reason: "" };
  try {
    unavailability = require("./work-schedule").unavailable(s, p.id, date);
  } catch {}
  return {
    id: p.id,
    name: p.name,
    role: p.role,
    code: p.code,
    department: p.department,
    plan,
    available: !unavailability.unavailable,
    availability: unavailability.reason || "Available",
    used,
    paid: rows.reduce(
      (n, x) =>
        n +
        (x.state === "Pending"
          ? (x.cash || 0) + (x.bank || 0)
          : (x.due || 0) - (x.refundedAmount || 0)),
      0,
    ),
  };
}
function project(s, date, role, assign = false, access = null) {
  const admin = role === "Admin",
    pos = role.endsWith("cashier"),
    custom = s?.roleMeta?.[role]?.builtin === false;
  const canAssign = admin || assign || (access?.permissions || []).includes("allowances.assign") || (custom && (s.rolePermissions?.[role] || []).includes("allowances.assign"));
  const canManagePlans = admin || (access?.permissions || []).includes("allowances.plan.manage") || (custom && (s.rolePermissions?.[role] || []).includes("allowances.plan.manage"));
  return {
    day: date,
    accounts: s.people.filter((p) => p.active).map((p) => account(s, p, date)),
    plans: canAssign || canManagePlans ? s.allowancePlans : undefined,
    assignments: canAssign || canManagePlans ? s.employeeAllowanceAssignments : undefined,
    history: s.sales
      .filter((x) => x.mealInfo && (!pos || x.terminal + " cashier" === role))
      .map(
        ({
          date,
          id,
          actor,
          time,
          terminal,
          employee,
          mealInfo,
          total,
          covered,
          due,
          cash,
          bank,
          refundedAmount,
          restored,
          state,
          reference,
          lines,
          staffCost,
        }) => ({
          date,
          id,
          actor,
          time,
          terminal,
          employee,
          mealInfo,
          total,
          covered,
          due,
          cash,
          bank,
          refundedAmount,
          restored,
          state,
          reference,
          staffCost: role === "HR" || pos ? undefined : staffCost,
          lines: lines.map(({ name, n, amount }) => ({ name, n, amount })),
        }),
      ),
  };
}
function configure({ s, c, d, add, money, find, check, notify }) {
  const time = new Date().toISOString();
  if (c.action === "assignMeals") {
    check(Array.isArray(c.people) && c.people.length, "Select employees");
    const plan = c.plan ? find(s.allowancePlans, c.plan) : null;
    check(!plan || plan.active, "Plan inactive");
    for (const id of new Set(c.people)) {
      const p = find(s.people, id);
      check(p.active, "Inactive employee");
      const effective = account(s, p, d).used
        ? new Date(Date.parse(d) + 86400000).toISOString().slice(0, 10)
        : d;
      add(s.employeeAllowanceAssignments, {
        employee: p.id,
        plan: plan?.id || 0,
        effective,
        time,
      });
    }
    notify(
      s.ops,
      ["Admin", "HR"],
      "Allowance assignment · " + c.people.length + " employees",
      d,
    );
    return;
  }
  const old = c.id ? find(s.allowancePlans, c.id) : null;
  const rate = (v) => {
    check(
      v !== "" && Number.isFinite(+v) && +v >= 0 && +v <= 100,
      "Percentage must be 0–100",
    );
    return +v;
  };
  const name = String(c.name || "").trim();
  check(name && name.length <= 100, "Enter plan name");
  const single = c.type === "single";
  const fields = {
    name,
    type: single ? "single" : "daily",
    limit: single ? 0 : money(c.limit),
    active: c.active !== false,
    version: (old?.version || 0) + 1,
    percent: single ? rate(c.percent) : 100,
    products: {},
    categories: {},
    legacy: null,
    eligibilityVersion: 2,
  };
  for (const k of ["products", "categories"])
    for (const [id, v] of Object.entries(c[k] || {})) {
      const item = find(s[k], id);
      fields[k][item.id] =
        v === "" || v === null || v === undefined ? null : rate(v);
    }
  check(
    Object.keys(fields.products).length +
      Object.keys(fields.categories).length,
    "Choose eligible products or categories",
  );
  const plan = old ? Object.assign(old, fields) : add(s.allowancePlans, fields);
  if (old) {
    delete plan.legacyAll;
    delete plan.excludedProducts;
  }
  add(s.allowancePlanVersions, {
    planId: plan.id,
    time,
    settings: structuredClone(fields),
  });
  notify(s.ops, ["Admin"], "Allowance plan · " + name, d);
}
function checkout({
  s,
  c,
  d,
  lines,
  total,
  check,
  find,
  verified,
  money,
  add,
  id,
}) {
  const p = find(s.people, c.employee);
  const unavailability = require("./work-schedule").unavailable(s, p.id, d);
  check(!unavailability.unavailable, unavailability.reason === "Leave" ? "Employee is on approved leave today" : "Employee is off duty today");
  // A terminal stores only its own vouchers. Its provisioned account also
  // includes allowance already consumed at other counters on this day.
  const cached = s.mealReplica?.accounts?.find((x) => x.id === p.id);
  if (s.mealReplica)
    check(s.mealReplica.day === d && cached && !cached.staff,
      "Refresh today's employee allowance before checkout.");
  const a = cached || account(s, p, d);
  const info = quote(
    a,
    lines.map((l) => ({
      p: find(s.products, l.product),
      n: l.n,
      amount: l.amount,
    })),
    c.chosen,
    s.categories || [],
  );
  check(
    p.active &&
      c.expectedDue === total - info.covered &&
      c.quote === JSON.stringify(info),
    "Allowance changed. Refresh and confirm the new amount.",
  );
  if(info.type==="single"&&!info.used&&info.allocations.some((a,i)=>a.percent&&lines[i].n>=1)){
    check(info.selected,"Select the covered portion")
  }
  const due = total - info.covered,
    paymentRequested = c.cash !== undefined || c.provider !== undefined;
  const cash = paymentRequested ? money(c.cash ?? 0, true) : 0,
    bank = paymentRequested ? due - cash : 0;
  if (paymentRequested)
    check(bank >= 0 && !!bank === !!c.provider, "Check personal payment split");
  let proof;
  if (bank) {
    check(
      s.payproof &&
        verified?.state === "Verified" &&
        verified.provider === String(c.provider) &&
        money(verified.amount) === bank,
      "Exact verified bank payment required. Review any excess.",
    );
    proof = s.proofs.find((x) => x.provider === verified.provider);
    check(
      (!proof || proof.state === "Verified") &&
        !s.proofs.some(
          (x) =>
            x !== proof && x.bank === verified.bank && x.ref === verified.ref,
        ),
      "Duplicate payment",
    );
    const fields = {
      ...verified,
      amount: bank,
      state: "Connected",
      sale: id,
      sales: [id],
      paymentKey: c.key,
    };
    if (proof) Object.assign(proof, fields);
    else proof = add(s.proofs, fields);
  }
  let staffCost = 0;
  lines.forEach((l, i) => {
    l.covered = info.allocations[i].covered;
    check(l.amount>0,"Product value below one cent");
    l.staffCost = Math.round(
      (l.used.reduce((n, z) => n + z.value, 0) * l.covered) / l.amount,
    );
    staffCost += l.staffCost;
  });
  if (cached) {
    cached.used = (cached.used || 0) + info.covered;
    cached.paid = (cached.paid || 0) + cash + bank;
  }
  return {
    planSnapshot: a.plan,
    mealInfo: { ...info, name: p.name, code: p.code, role: p.role },
    staffCost,
    cash,
    bank,
    proof: proof?.id,
    reference: proof?.ref,
    replaced: paymentRequested,
    state: paymentRequested ? "Settled" : due > 0 ? "Pending" : "Settled",
  };
}
module.exports = { init, project, configure, checkout };
