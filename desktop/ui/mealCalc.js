// Shared pure calculation. All values are integer cents.
function mealQuote(account, items, chosen) {
  const { plan, used } = account || { used: 0 },
    single = plan?.type === "single",
    onceUsed = used > 0;
  const products = plan?.products || {},
    categories = plan?.categories || {},
    excluded = plan?.excludedProducts || {},
    defaultPercent = single ? plan?.percent ?? 0 : 100;
  function percentFor(p) {
    if (!plan || p.isService) return 0;
    if (Object.hasOwn(excluded, p.id)) return 0;
    if (Object.hasOwn(products, p.id)) {
      const value = products[p.id];
      if (value !== null && value !== undefined) return +value || 0;
      if (Object.hasOwn(categories, p.categoryId)) {
        const category = categories[p.categoryId];
        return category === null || category === undefined
          ? defaultPercent
          : +category || 0;
      }
      return defaultPercent;
    }
    if (plan.legacy) return +plan.legacy[p.id] || 0;
    if (Object.hasOwn(categories, p.categoryId)) {
      const category = categories[p.categoryId];
      return category === null || category === undefined
        ? defaultPercent
        : +category || 0;
    }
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
