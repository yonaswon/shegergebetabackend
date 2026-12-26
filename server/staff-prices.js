const units = require("./units");
function includes(s, rule, p) {
  if (rule.all || rule.products?.includes(p.id)) return true;
  let id = p.categoryId;
  const seen = new Set();
  while (id) {
    if (seen.has(id)) throw Error("Circular product category");
    seen.add(id);
    if (rule.categories?.includes(id)) return true;
    id = s.categories.find((g) => g.id === id)?.parentId;
  }
  return false;
}
function checkSections(s, rules, label) {
  for (const p of s.products) {
    const sections = (rules || []).filter((r) => includes(s, r, p));
    if (sections.length > 1)
      throw Error(
        p.name +
          " belongs to multiple sections in " +
          label +
          ": " +
          sections.map((r) => r.name).join(", "),
      );
  }
}
function validate(s, cfg) {
  for (const group of cfg.groups || [])
    checkSections(s, group.sections, group.name);
  for (const [id, a] of Object.entries(cfg.assignments || {})) {
    if (!Array.isArray(a.sections)) continue;
    const person = (s.people || []).find((p) => p.id === +id);
    checkSections(s, a.sections, (person?.name || "Employee") + " allowance");
  }
}
function period(rule, date) {
  if (rule.period === "custom")
    return date >= rule.from && date <= rule.to ? rule.from : null;
  if (rule.period === "monthly") return date.slice(0, 7) + "-01";
  if (rule.period === "weekly") {
    const d = new Date(date);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
  }
  return date;
}
function price(s, p) {
  if (!p.recipe?.length) return null;
  let cents = 0;
  for (const [id, q] of p.recipe) {
    const item = s.stock.find((x) => x.id === id);
    if (!item || !(item.buyingPrice > 0 || item.buyingPriceExact > 0))
      return null;
    const rate = units.buyingRate(item);
    cents += (q * rate.priceCents) / rate.factor;
  }
  return Math.round(cents) || null;
}
function allowanceView(s, cfg, id) {
  const assignment = cfg.assignments?.[id] || {};
  const group = cfg.groups?.find((g) => g.id === assignment.group);
  const setting =
    assignment.mode && assignment.mode !== "inherit"
      ? assignment.mode
      : "inherit";
  const globalMode = cfg.mode || "money";
  const mode = setting === "inherit" ? globalMode : setting;
  const sections =
    assignment.sections !== undefined
      ? assignment.sections || []
      : group?.sections || [];
  const limits =
    assignment.limits !== undefined
      ? assignment.limits || []
      : cfg.limits || [];
  const overrides =
    assignment.overrides !== undefined
      ? assignment.overrides || {}
      : cfg.overrides || {};
  return {
    assignment,
    group,
    mode,
    modeSetting: setting,
    globalMode,
    sections,
    limits,
    overrides,
  };
}
function account(s, id, date, options = {}) {
  const discountOnly = !!options.discountOnly;
  const cfg = s.dailyConfig || s.allowanceConfig,
    {
      assignment,
      group,
      mode,
      modeSetting,
      globalMode,
      sections,
      limits,
      overrides,
    } = allowanceView(s, cfg, id);
  const past = s.sales.filter(
    (x) => x.employee === id && x.state !== "Cancelled" && x.date <= date,
  );
  const rules = discountOnly
    ? [...limits]
    : mode === "none"
      ? []
      : [...(mode === "product" ? sections : []), ...limits];
  const available = [];
  for (const r of rules) {
    const from = period(r, date);
    if (!from) continue;
    let qty = 0,
      spent = 0;
    for (const x of past)
      if (x.date >= from)
        for (const l of x.mealInfo?.allocations || []) {
          const applied = l.usage?.find((a) => a.id === r.id);
          if (applied) {
            qty += applied.qty;
            spent += applied.spent;
          }
        }
    available.push({
      id: r.id,
      free: !discountOnly && mode === "product" && sections.includes(r),
      name: r.name,
      period: r.period,
      from,
      qty: r.qty ? Math.max(0, r.qty - qty) : null,
      money: r.money ? Math.max(0, r.money - spent) : null,
      qtyLimit: r.qty || 0,
      moneyLimit: r.money || 0,
      usedQty: qty,
      usedMoney: spent,
      locked:
        (!!r.qty && qty >= r.qty - 1e-9) ||
        (!!r.money && spent >= r.money - 0.5),
      products: s.products.filter((p) => includes(s, r, p)).map((p) => p.id),
    });
  }
  const used = past
    .filter((x) => x.date === date)
    .reduce((a, x) => a + x.covered - (x.restored || 0), 0);
  const effectiveMode = discountOnly ? "product" : mode;
  const limit =
    !discountOnly && mode === "money" ? assignment.money || 0 : 0;
  const active = discountOnly
    ? available.length > 0
    : mode === "money"
      ? (assignment.money || 0) > 0
      : mode === "product"
        ? available.length > 0
        : false;
  const allowedProducts = discountOnly
    ? s.products
        .filter((p) => available.some((r) => r.products.includes(p.id)))
        .map((p) => p.id)
    : mode === "money"
      ? null
      : mode === "product"
        ? s.products
            .filter((p) => available.some((r) => r.products.includes(p.id)))
            .map((p) => p.id)
        : [];
  return {
    id,
    used,
    mode: effectiveMode,
    discountOnly,
    modeSetting,
    globalMode,
    active,
    allowedProducts,
    templateName: assignment.templateName || "",
    plan: {
      name: discountOnly
        ? "Employee discount"
        : mode === "money"
          ? "Daily money"
          : assignment.templateName ||
            group?.name ||
            (rules.length ? "Custom allowance" : "No allowance"),
      limit,
      type: "staff",
    },
    staff: {
      available,
      prices: Object.fromEntries(
        s.products
          .filter((p) =>
            available.some((r) => !r.free && r.products.includes(p.id)),
          )
          .map((p) => [p.id, overrides[p.id] || price(s, p)]),
      ),
    },
  };
}
function checkout(ctx) {
  const { s, c, d, lines, find, check } = ctx;
  const person = find(s.people, c.employee);
  // The paired replica includes usage from both counters and previous periods.
  const cached = s.mealReplica?.accounts?.find(x => x.id === person.id);
  if (s.mealReplica) check(cached?.staff && s.mealReplica.day === d, "Refresh employee allowances");
  let a = cached || account(s, person.id, d, { discountOnly: !!c.discountOnly });
  if (cached && c.discountOnly) {
    const available = cached.staff.available.filter(r => !r.free);
    a = { ...cached, mode:"product", discountOnly:true,
      allowedProducts:available.flatMap(r => r.products),
      plan:{ ...cached.plan, name:"Employee discount", limit:0 },
      staff:{ ...cached.staff, available } };
  }
  if (a.mode === "product") {
    const allowed = new Set(a.allowedProducts || []);
    check(
      lines.every((l) => allowed.has(+l.product)),
      c.discountOnly
        ? "Select only products in this employee discount"
        : "Select only foods in this employee's allowance",
    );
  } else if (a.mode === "none") {
    check(
      lines.every((l) => !find(s.products, l.product).allowanceOnly),
      "This product requires an employee allowance",
    );
  }
  const info = require("../desktop/ui/mealCalc")(
    a,
    lines.map((l) => ({
      p: find(s.products, l.product),
      n: l.n,
      amount: l.amount,
    })),
  );
  check(
    !info.blocked,
    info.blocked?.message || "Stop: allowance limit reached",
  );
  // Concurrent counters may have changed usage since printing. Recalculate
  // eligibility and require the same products, allocations, prices and totals.
  let expected = c.quote;
  if (c.queuedAllowance && !cached) {
    const printed = JSON.parse(c.quote);
    expected = JSON.stringify({ ...printed, used:info.used, remaining:info.remaining });
  }
  check(
    person.active && JSON.stringify(info) === expected,
    "Allowance changed. Refresh and confirm the new amount.",
  );
  if (cached) {
    cached.used = (cached.used || 0) + info.covered;
    cached.paid = (cached.paid || 0) + info.allocations.reduce(
      (n, line) => n + line.amount - line.covered, 0,
    );
    for (const line of info.allocations) for (const use of line.usage || []) {
      const rule = cached.staff.available.find(r => r.id === use.id);
      rule.usedQty = (rule.usedQty || 0) + use.qty;
      rule.usedMoney = (rule.usedMoney || 0) + use.spent;
      if (rule.qty != null) rule.qty = Math.max(0, rule.qty - use.qty);
      if (rule.money != null) rule.money = Math.max(0, rule.money - use.spent);
      rule.locked = (rule.qty != null && rule.qty < 1e-9) || (rule.money != null && rule.money < 0.5);
    }
  }
  let staffCost = 0;
  for (const l of lines) {
    const v = info.allocations.find((x) => x.product === l.product);
    Object.assign(l, {
      covered: v.covered,
      amount: v.amount,
      price: Math.round(v.amount / l.n),
      staffCost: v.amount
        ? Math.round(
            (l.used.reduce((n, z) => n + z.value, 0) * v.covered) / v.amount,
          )
        : 0,
    });
    staffCost += l.staffCost;
    if (v.missing && !cached)
      require("./operations").notify(
        s.ops,
        ["Admin"],
        "Missing buying price or recipe cost: " + l.name,
        d,
        d + ":missing:" + l.product,
      );
  }
  return {
    mealInfo: {
      ...info,
      name: person.name,
      role: person.role,
      code: person.code,
    },
    planSnapshot: a.plan,
    staffCost,
    cash: 0,
    bank: 0,
    replaced: true,
    state: "Settled",
  };
}
module.exports = {
  includes,
  validate,
  period,
  price,
  account,
  allowanceView,
  checkout,
};
