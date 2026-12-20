// Shared pure calculation. All values are integer cents.
function mealQuote(account, items, chosen) {
  const { plan, used } = account || { used: 0 },
    single = plan?.type === "single",
    onceUsed = used > 0;
  let remaining = onceUsed ? 0 : Math.max(0, (plan?.limit || 0) - used),
    covered = 0,
    selected = null;
  const allocations = items.map(({ p, n, amount }) => {
    const eligible = !!plan && !p.isService && !p.alcohol;
    const percent = !eligible
      ? 0
      : single
        ? (plan.products[p.id] ?? plan.categories[p.categoryId] ?? (Object.hasOwn(plan.products,p.id)||Object.hasOwn(plan.categories,p.categoryId)?plan.percent:0))
        : plan.legacy
          ? plan.legacy[p.id] || 0
          : 100;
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
