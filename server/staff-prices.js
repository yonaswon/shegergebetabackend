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
function validate(s, cfg) {
  for (const group of cfg.groups) {
    for (const p of s.products) {
      const sections = group.sections.filter((r) => includes(s, r, p));
      if (sections.length > 1)
        throw Error(
          p.name +
            " belongs to multiple sections in " +
            group.name +
            ": " +
            sections.map((r) => r.name).join(", "),
        );
    }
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
function account(s, id, date) {
  const cfg = s.dailyConfig||s.allowanceConfig,
    assignment = cfg.assignments[id] || {},
    group = cfg.groups.find((g) => g.id === assignment.group);
  const past = s.sales.filter(
    (x) => x.employee === id && x.state !== "Cancelled" && x.date <= date,
  );
  const rules = [
    ...(cfg.mode === "product" ? group?.sections || [] : []),
    ...cfg.limits,
  ];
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
      free: !!group?.sections.includes(r),
      name: r.name,
      qty: r.qty ? Math.max(0, r.qty - qty) : null,
      money: r.money ? Math.max(0, r.money - spent) : null,
      products: s.products.filter((p) => includes(s, r, p)).map((p) => p.id),
    });
  }
  const used = past
    .filter((x) => x.date === date)
    .reduce((a, x) => a + x.covered - (x.restored || 0), 0);
  const limit = cfg.mode === "money" ? assignment.money || 0 : 0;
  return {
    id,
    used,
    plan: {
      name: cfg.mode === "money" ? "Daily money" : group?.name || "No group",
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
          .map((p) => [p.id, cfg.overrides[p.id] || price(s, p)]),
      ),
    },
  };
}
function checkout(ctx) {
  const { s, c, d, lines, find, check, add } = ctx;
  const person = find(s.people, c.employee);
  const a = account(s, person.id, d);
  const info = require("../desktop/ui/mealCalc")(
    a,
    lines.map((l) => ({
      p: find(s.products, l.product),
      n: l.n,
      amount: l.amount,
    })),
  );
  check(
    person.active && JSON.stringify(info) === c.quote,
    "Allowance changed. Refresh and confirm the new amount.",
  );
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
    if (v.missing)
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
module.exports = { includes, validate, period, price, account, checkout };
