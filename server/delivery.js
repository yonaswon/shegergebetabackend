function init(s) {
  s.deliveryApps ||= [];
  s.deliverySettlements ||= [];
  for (const app of s.deliveryApps)
    if (!Array.isArray(app.defaultProducts)) app.defaultProducts = [];
}

function unpaid(sale) {
  if (sale.tender !== "delivery" || sale.state === "Cancelled") return 0;
  return Math.max(0, (sale.deliveryDue || sale.due || 0) - (sale.deliverySettled || 0));
}

function salesFor(s, appId, dates) {
  const set = dates && dates.length ? new Set(dates) : null;
  return (s.sales || []).filter(
    (x) =>
      x.tender === "delivery" &&
      x.deliveryAppId === +appId &&
      x.state !== "Cancelled" &&
      (!set || set.has(require("./business").saleDate(s.dailyConfig,x))),
  );
}

function outstanding(s, appId, dates) {
  return salesFor(s, appId, dates).reduce((n, x) => n + unpaid(x), 0);
}

function dayRows(s, date) {
  const apps = s.deliveryApps || [];
  return apps
    .map((app) => {
      const rows = salesFor(s, app.id, [date]);
      return {
        id: app.id,
        name: app.name,
        count: rows.length,
        total: rows.reduce((n, x) => n + (x.deliveryDue || x.due || 0), 0),
        unpaid: rows.reduce((n, x) => n + unpaid(x), 0),
      };
    })
    .filter((r) => r.count);
}

function applySettlement(s, app, dates, amount) {
  let left = amount;
  const allocations = [];
  const rows = salesFor(s, app.id, dates).sort(
    (a, b) => a.date.localeCompare(b.date) || a.id - b.id,
  );
  for (const sale of rows) {
    if (!left) break;
    const due = unpaid(sale);
    if (!due) continue;
    const take = Math.min(left, due);
    sale.deliverySettled = (sale.deliverySettled || 0) + take;
    allocations.push({ sale: sale.id, date: sale.date, amount: take });
    left -= take;
  }
  if (left) throw Error("Settlement exceeds the unpaid delivery total");
  return allocations;
}

function project(s, role, access = null) {
  const apps = (s.deliveryApps || []).map((app) => ({
    ...app,
    defaultProducts: (app.defaultProducts || []).map((item) => ({ ...item })),
    markup: app.markup || 0,
    commission: app.commission || 0,
    outstanding: outstanding(s, app.id),
    days: [
      ...new Set(
        salesFor(s, app.id)
          .filter((x) => unpaid(x))
          .map((x) => require("./business").saleDate(s.dailyConfig,x)),
      ),
    ].sort(),
  }));
  return {
    apps,
    settlements: (s.deliverySettlements || []).slice(-100).reverse(),
    canSettle: role === "Admin" || access?.permissions?.includes("delivery_apps.settle") || ["Admin", "Finance & Accounting"].includes(role),
    canConfigure: role === "Admin" || access?.permissions?.includes("delivery_apps.configure"),
  };
}

module.exports = {
  init,
  unpaid,
  salesFor,
  outstanding,
  dayRows,
  applySettlement,
  project,
};
