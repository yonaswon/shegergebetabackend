// Shared pure calculation. All values are integer cents.
function staffQuote(account, items) {
  const rules = account.staff.available.map((r) => ({ ...r }));
  const limit = account.plan.limit,
    used = account.used;
  let remaining = Math.max(0, limit - used),
    covered = 0;
  const allocations = items.map(({ p, n, amount: retail }) => {
    const eligible = rules.filter((r) => r.products.includes(p.id));
    const section = eligible.find((r) => r.free),
      limits = eligible.filter((r) => !r.free);
    const usage = [];
    let free = section ? Math.min(n, section.qty) : 0;
    if (free) {
      section.qty -= free;
      usage.push({ id: section.id, qty: free, spent: 0 });
    }
    const allowance = Math.min(retail, Math.round(free * p.price) + remaining);
    remaining -= allowance - Math.round(free * p.price);
    covered += allowance;
    const left = Math.max(0, n - allowance / p.price);
    const cost = account.staff.prices[p.id];
    const step = p.unit === "kg" ? 1000 : 1;
    let discounted =
      limits.length && cost
        ? Math.min(
            left,
            ...limits.map((r) =>
              Math.min(
                r.qty ?? Infinity,
                r.money == null ? Infinity : r.money / cost,
              ),
            ),
          )
        : 0;
    discounted = Math.floor(discounted * step + 1e-8) / step;
    const spent = Math.round(discounted * (cost || 0));
    if (discounted)
      for (const r of limits) {
        if (r.qty != null) r.qty -= discounted;
        if (r.money != null) r.money -= spent;
        usage.push({ id: r.id, qty: discounted, spent });
      }
    const amount = retail - Math.round(discounted * p.price) + spent;
    return {
      product: p.id,
      amount,
      covered: allowance,
      usage,
      discounted,
      spent,
      missing: !!(limits.length && left && !cost),
    };
  });
  return {
    type: "staff",
    planName: account.plan.name,
    used,
    limit,
    remaining,
    covered,
    allocations,
  };
}
function mealQuote(account, items, chosen, categoryList = []) {
  if (account?.staff) return staffQuote(account, items);
  const { plan, used } = account || { used: 0 },
    single = plan?.type === "single",
    onceUsed = used > 0;
  const products = plan?.products || {},
    categories = plan?.categories || {},
    excluded = plan?.excludedProducts || {},
    defaultPercent = single ? (plan?.percent ?? 0) : 100;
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
  function percentFor(p) {
    if (!plan || p.isService) return 0;
    if (Object.hasOwn(excluded, p.id)) return 0;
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
if (typeof module !== "undefined") module.exports = mealQuote;
