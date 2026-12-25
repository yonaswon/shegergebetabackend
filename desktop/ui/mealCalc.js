// Shared pure calculation. All values are integer cents.
function staffQuote(account, items) {
  const mode =
    account.mode === "inherit"
      ? account.globalMode || "money"
      : account.mode || "money";
  const rules = (account.staff?.available || []).map((r) => ({ ...r }));
  const prices = account.staff?.prices || {};
  const limit = account.plan?.limit || 0;
  const used = account.used || 0;
  const planName = account.plan?.name || "No allowance";
  const blockedQuote = (blocked) => ({
    type: "staff",
    mode,
    planName,
    used,
    limit,
    remaining: mode === "money" ? Math.max(0, limit - used) : 0,
    covered: 0,
    blocked,
    allocations: items.map(({ p, n, amount }) => ({
      product: p.id,
      amount,
      covered: 0,
      usage: [],
      discounted: 0,
      spent: 0,
      missing: false,
    })),
  });
  if (mode === "none")
    return blockedQuote({
      code: "none",
      message: "Stop: no allowance is configured for this employee",
    });
  if (mode === "money") {
    const gross = items.reduce((n, x) => n + x.amount, 0);
    const remaining = Math.max(0, limit - used);
    if (gross > remaining)
      return blockedQuote({
        code: "money",
        message:
          "Stop: money allowance limit reached (ETB " +
          (remaining / 100).toFixed(2) +
          " left)",
        remaining,
        requested: gross,
      });
    let covered = 0;
    const allocations = items.map(({ p, amount }) => {
      covered += amount;
      return {
        product: p.id,
        amount,
        covered: amount,
        usage: [],
        discounted: 0,
        spent: 0,
        missing: false,
      };
    });
    return {
      type: "staff",
      mode,
      planName,
      used,
      limit,
      remaining: Math.max(0, remaining - gross),
      covered,
      blocked: null,
      allocations,
    };
  }
  if (mode !== "product")
    return blockedQuote({
      code: "none",
      message: "Stop: no allowance is configured for this employee",
    });
  const itemRules = items.map((item) => {
    const eligible = rules.filter((r) => r.products.includes(item.p.id));
    const section = eligible.find((r) => r.free) || null;
    const limits = eligible.filter((r) => !r.free);
    return { item, section, limits };
  });
  const sectionTotals = new Map();
  for (const { item, section } of itemRules)
    if (section)
      sectionTotals.set(
        section.id,
        (sectionTotals.get(section.id) || 0) + item.n,
      );
  for (const { section } of itemRules)
    if (section) {
      const requested = sectionTotals.get(section.id) || 0;
      if (section.qty != null && requested > section.qty + 1e-9)
        return blockedQuote({
          code: "section",
          ruleId: section.id,
          message:
            "Stop: " +
            section.name +
            " allowance limit reached (" +
            section.qty +
            " left, " +
            requested +
            " requested)",
          remaining: section.qty,
          requested,
        });
    }
  const limitQty = new Map(),
    limitSpent = new Map();
  for (const { item, section, limits } of itemRules) {
    if (section) continue;
    if (!limits.length)
      return blockedQuote({
        code: "not_allowed",
        message:
          "Stop: " + item.p.name + " is not in this employee's allowance",
      });
    const cost = prices[item.p.id];
    if (!(cost > 0))
      return blockedQuote({
        code: "missing_price",
        productId: item.p.id,
        message: "Stop: buying price missing for " + item.p.name,
      });
    for (const r of limits) {
      limitQty.set(r.id, (limitQty.get(r.id) || 0) + item.n);
      limitSpent.set(
        r.id,
        (limitSpent.get(r.id) || 0) + Math.round(item.n * cost),
      );
    }
  }
  for (const r of rules.filter((r) => !r.free)) {
    const qty = limitQty.get(r.id) || 0;
    const spent = limitSpent.get(r.id) || 0;
    if (r.qty != null && qty > r.qty + 1e-9)
      return blockedQuote({
        code: "limit_qty",
        ruleId: r.id,
        message:
          "Stop: " +
          r.name +
          " purchase limit reached (" +
          r.qty +
          " left, " +
          qty +
          " requested)",
        remaining: r.qty,
        requested: qty,
      });
    if (r.money != null && spent > r.money + 0.5)
      return blockedQuote({
        code: "limit_money",
        ruleId: r.id,
        message:
          "Stop: " +
          r.name +
          " purchase limit reached (ETB " +
          (r.money / 100).toFixed(2) +
          " left)",
        remaining: r.money,
        requested: spent,
      });
  }
  let covered = 0;
  const allocations = itemRules.map(({ item, section, limits }) => {
    const { p, n, amount } = item;
    if (section) {
      covered += amount;
      return {
        product: p.id,
        amount,
        covered: amount,
        usage: [{ id: section.id, qty: n, spent: 0 }],
        discounted: 0,
        spent: 0,
        missing: false,
      };
    }
    const cost = prices[p.id];
    const spent = Math.round(n * cost);
    return {
      product: p.id,
      amount: spent,
      covered: 0,
      usage: limits.map((r) => ({ id: r.id, qty: n, spent })),
      discounted: n,
      spent,
      missing: false,
    };
  });
  return {
    type: "staff",
    mode,
    planName,
    used,
    limit,
    remaining: 0,
    covered,
    blocked: null,
    allocations,
  };
}
function mealProductPercent(account, p, categoryList = []) {
  const plan = account?.plan;
  if (!plan || !p || p.isService) return 0;
  const single = plan.type === "single",
    defaultPercent = single ? (plan.percent ?? 0) : 100,
    products = plan.products || {},
    categories = plan.categories || {},
    excluded = plan.excludedProducts || {};
  if (Object.hasOwn(excluded, p.id)) return 0;
  function categoryPercent(categoryId) {
    let id = categoryId,
      seen = new Set();
    while (id && !seen.has(id)) {
      seen.add(id);
      if (Object.hasOwn(categories, id)) {
        const category = categories[id];
        return category === null || category === undefined
          ? defaultPercent
          : +category || 0;
      }
      id = (categoryList || []).find((g) => g.id === id)?.parentId || null;
    }
    return null;
  }
  if (Object.hasOwn(products, p.id)) {
    const value = products[p.id];
    if (value !== null && value !== undefined) return +value || 0;
    const category = categoryPercent(p.categoryId);
    return category === null ? defaultPercent : category;
  }
  if (plan.legacy) return +plan.legacy[p.id] || 0;
  const category = categoryPercent(p.categoryId);
  if (category !== null) return category;
  if (plan.legacyAll) return defaultPercent;
  return 0;
}
function mealQuote(account, items, chosen, categoryList = []) {
  if (account?.staff) return staffQuote(account, items);
  const { plan, used } = account || { used: 0 },
    single = plan?.type === "single",
    onceUsed = used > 0;
  const percentFor = (p) => mealProductPercent(account, p, categoryList);
  let remaining = onceUsed ? 0 : Math.max(0, (plan?.limit || 0) - used),
    covered = 0,
    selected = null;
  const allocations = items.map(({ p, n, amount }) => {
    const percent = percentFor(p);
    const apply = onceUsed
      ? 0
      : single
        ? +chosen === p.id && n >= 1
          ? Math.round((p.price * percent) / 100)
          : 0
        : Math.min(remaining, Math.round((amount * percent) / 100));
    if (single && apply) selected = p.name;
    covered += apply;
    if (!single) remaining -= apply;
    return {
      product: p.id,
      percent,
      covered: apply,
      portion: single && apply ? 1 : 0,
    };
  });
  // Employee allowance is usable once per business day; any unused part expires for the day.
  if (!single && (onceUsed || covered > 0)) remaining = 0;
  return {
    planId: plan?.id || 0,
    version: plan?.version || 0,
    planName: plan?.name || "No allowance",
    type: plan?.type || "none",
    limit: plan?.limit || 0,
    used,
    remaining,
    covered,
    selected,
    allocations,
  };
}
if (typeof module !== "undefined") {
  module.exports = mealQuote;
  mealQuote.productPercent = mealProductPercent;
}
