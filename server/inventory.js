const fifo = require("./fifo");
const stations = require("./stations");
const categoryVisibility = require("./category-visibility");
const locations = ["Store", "Bar", "Kitchen", "Butcher"];
function locationsOf(s) {
  return stations.locations(s);
}
const none = (s) => Object.fromEntries(locationsOf(s).map((l) => [l, "none"]));
function rights(user, state = null) {
  const locs = locationsOf(state);
  if (user.role === "Admin")
    return {
      ...Object.fromEntries(locs.map((l) => [l, "write"])),
      cost: true,
      value: true,
    };
  // The Butcher casher only ever works in Butcher inventory, even if the
  // account also carries other roles or extra location grants.
  const finish = (r) => {
    if(user.role==="F&B")for(const loc of locs)if(r[loc]==="write")r[loc]="read";
    if (user.role === "Butcher cashier") {
      for (const loc of locs) if (loc !== "Butcher") r[loc] = "none";
    }
    return r;
  };
  const base = { ...none(state), ...user.inventory };
  if (state?.rolePermissions?.[user.role]) {
    const keys = state.rolePermissions[user.role];
    const fromRole = { ...none(state) };
    let anyLocation = false;
    for (const loc of locs) {
      const lower = stations.slug(loc);
      if (keys.includes(`inventory.location.${lower}.write`)) { fromRole[loc] = "write"; anyLocation = true; }
      else if (keys.includes(`inventory.location.${lower}.read`)) { fromRole[loc] = "read"; anyLocation = true; }
    }
    const explicit = user.inventory && (
      locs.some((loc) => user.inventory[loc] && user.inventory[loc] !== "none") ||
      user.inventory.cost || user.inventory.value
    );
    if (anyLocation && !explicit) {
      base.cost = keys.includes("inventory.materials.cost.view");
      base.value = keys.includes("inventory.materials.value.view");
      return finish({ ...base, ...fromRole });
    }
    if (anyLocation) {
      for (const loc of locs) {
        if (!base[loc] || base[loc] === "none") base[loc] = fromRole[loc];
      }
    }
  }
  return finish(base);
}
function migrate(s, accessOf) {
  if (s.inventoryVersion) return;
  for (const user of s.users) {
    const a = accessOf(s, user.role);
    const canWrite = a.actions.some((x) =>
      [
        "stock",
        "pack",
        "transfer",
        "waste",
        "count",
        "purchase",
        "receiveOrder",
        "supplierReturn",
        "cancelPurchase",
      ].includes(x),
    );
    const read =
      canWrite ||
      a.views.some((x) =>
        ["stock", "request", "purchases", "close"].includes(x),
      ) ||
      a.actions.some((x) => ["request", "asset", "order"].includes(x));
    user.inventory = none();
    if (read && user.role !== "Admin") {
      for (const loc of locations) {
        if (
          (user.role === "Bar" && loc !== "Bar") ||
          (user.role === "Butcher cashier" && loc !== "Butcher")
        )
          continue;
        user.inventory[loc] = canWrite ? "write" : "read";
      }
      user.inventory.cost = user.inventory.value =
        a.views.includes("stock") && user.role !== "Butcher cashier";
    }
  }
  const lines = new Map();
  for (const i of s.stock) {
    const key = JSON.stringify([i.name, i.store, i.unit]);
    lines.set(key, lines.has(key) ? undefined : i.id);
  }
  for (const m of s.moves)
    m.stockId ??= lines.get(JSON.stringify([m.item, m.store, m.unit]));
  s.inventoryVersion = 1;
}
const typeOf = (action, n) =>
  ({
    purchase: "Purchase",
    receiveOrder: "Purchase",
    cancelPurchase: "Purchase reversal",
    sale: "Sale",
    cancelSale: "Cancelled sale",
    transfer: n > 0 ? "Transfer in" : "Transfer out",
    waste: "Waste",
    count: "Count adjustment",
    return: "Customer return",
    refund: "Customer return",
    supplierReturn: "Supplier return",
    staffFoodServe: "Staff food",
  })[action] || "Unclassified";
function menu(s, visible, role) {
  const byId = new Map(s.stock.map((i) => [i.id, i]));
  return s.products
    .filter(
      (p) =>
        p.active !== false &&
        !p.isService &&
        (!role.endsWith("cashier") || p.terminal==="Both" || p.terminal === role.split(" ")[0]),
    )
    .map((p) => {
      const base = {
        id: p.id,
        name: p.name,
        terminal: p.terminal,
        unit: p.unit || "portion",
      };
      const need = new Map();
      for (const [id, n] of p.recipe || [])
        need.set(id, (need.get(id) || 0) + n);
      if (!need.size || [...need].some(([id, n]) => !byId.has(id) || !(n > 0)))
        return { ...base, status: "Recipe incomplete" };
      if ([...need.keys()].some((id) => !visible.has(id)))
        return { ...base, status: "Restricted" };
      const ingredients = [...need]
        .map(([id, required]) => {
          const { name, q, unit, store } = byId.get(id);
          return {
            name,
            q,
            unit,
            store,
            required,
            possible: Math.floor(q / required),
          };
        })
        .sort((a, b) => a.possible - b.possible);
      const portions = ingredients[0].possible;
      return {
        ...base,
        ingredients,
        portions,
        limit: ingredients[0].name,
        status: !portions ? "Unavailable" : portions <= 5 ? "Low" : "Available",
      };
    });
}
function stockStatus(q, minimum) {
  if (q <= 0) return "Out of stock";
  return minimum != null && q <= minimum ? "Low" : "Available";
}
function query(s, u, day, params = {}) {
  const access = rights(u, s);
  // Main Store is the Stock workspace. Dispatch is authorized separately by
  // stock-ops, so a missing location grant never enables counts or waste.
  if(u.role==="Stock"){
    for(const loc of locationsOf(s))if(loc!=="Store")access[loc]="none";
    if(access.Store!=="write")access.Store="read";
  }
  const stores = locationsOf(s).filter((l) => ["read", "write"].includes(access[l]));
  const complete = stores.length === locationsOf(s).length;
  const totals = new Map();
  for (const line of s.stock) {
    if (stores.includes(line.store))
      totals.set(line.materialId, (totals.get(line.materialId) || 0) + line.q);
  }
  const stockLimits = {};
  for (const m of s.materials || []) {
    const total = complete ? m.stockLimits?.total ?? null : null;
    const visible = Object.fromEntries(Object.entries(m.stockLimits?.stores || {})
      .filter(([store]) => stores.includes(store)));
    const q = totals.get(m.materialId);
    const status = q == null ? null : stockStatus(q, total);
    if (status || total !== null || Object.keys(visible).length)
      stockLimits[m.materialId] = { total, stores: visible, status };
  }
  const categories=new Map((s.materials||[]).map(m=>[m.materialId,m.materialCategory]));
  const visibilityTarget = categoryVisibility.targetForRole(s, u.role);
  const stock = s.stock
    .filter((i) => stores.includes(i.store))
    .filter((i) => categoryVisibility.materialAllowedById(s, visibilityTarget, i.materialId))
    .map(({ cost, batches, ...i }) => {
      const limits = stockLimits[i.materialId];
      const minimum = limits?.stores[i.store] ?? i.minimum ?? null;
      if (limits && minimum !== null) limits.stores[i.store] = minimum;
      return {
        ...i,
        materialCategory:categories.has(i.materialId)?categories.get(i.materialId):i.materialCategory,
        minimum,
        status: stockStatus(i.q, minimum),
        ...(access.cost ? { cost, ...fifo.project(s, { ...i, cost }, true) } : {}),
        ...(access.value
          ? { value: i.batchValue ?? Math.round((i.q * cost) / 1000) }
          : {}),
      };
    });
  const visible = new Set(stock.map((i) => i.id));
  // Scope the ledger before calculating balances, counts and 50-row pages.
  const group = String(params.materialGroup || "");
  const byCategory = group && group !== "all";
  const allowedMaterials = new Set();
  if (byCategory) {
    const parents = new Map((s.materialCategories || []).map(g=>[g.id,g.parentId]));
    for (const material of s.materials || []) {
      let id = material.materialCategory;
      const seen = new Set();
      let include = group === "special" ? !!material.special :
        group === "none" && !parents.has(id);
      while (!include && parents.has(id) && !seen.has(id)) {
        seen.add(id);
        include = String(id) === group;
        id = parents.get(id);
      }
      if (include) allowedMaterials.add(material.materialId);
    }
  }
  const lines = stock.filter(
    (i) =>
      (!byCategory || allowedMaterials.has(i.materialId)) &&
      (!params.store || params.store === i.store) &&
      (!params.item || (params.item === i.name && params.unit === i.unit)),
  );
  const balances = new Map(
    lines.map((i) => [
      i.id,
      {
        stockId: i.id,
        item: i.name,
        store: i.store,
        unit: i.unit,
        opening: i.q,
        closing: i.q,
        in: 0,
        out: 0,
      },
    ]),
  );
  const from = params.from || "",
    to = params.to || day;
  if (
    from > to ||
    [from, to].some(
      (d) =>
        d &&
        (!/^\d{4}-\d\d-\d\d$/.test(d) ||
          !Number.isFinite(Date.parse(d)) ||
          !new Date(d).toISOString().startsWith(d)),
    )
  )
    throw Error("Check date range");
  const today = { in: Object.create(null), out: Object.create(null) },
    actors = new Set(),
    types = new Set(),
    events = [];
  const moveLine = (m) =>
    (s.stock || []).find((x) => x.id === m.stockId) ||
    (s.stock || []).find((x) => x.store === m.store && x.name === m.item && x.unit === m.unit);
  for (const m of s.moves) {
    if (!stores.includes(m.store)) continue;
    if (visibilityTarget) {
      const line = moveLine(m);
      if (!line || !categoryVisibility.materialAllowedById(s, visibilityTarget, line.materialId)) continue;
    }
    if (m.date === day) {
      const total = today[m.qty > 0 ? "in" : "out"];
      total[m.unit] = (total[m.unit] || 0) + Math.abs(m.qty);
    }
    if (
      !balances.has(m.stockId) &&
      (m.stockId || byCategory || params.item || (params.store && params.store !== m.store))
    )
      continue;
    const type = m.type || "Unclassified";
    actors.add(m.actor);
    types.add(type);
    const b = balances.get(m.stockId);
    if (b && m.date >= from) b.opening -= m.qty;
    if (m.date > to) {
      if (b) b.closing -= m.qty;
      continue;
    }
    if (m.date < from) continue;
    if (b) b[m.qty > 0 ? "in" : "out"] += Math.abs(m.qty);
    events.push({ ...m, type });
  }
  // Business-date balances include all actors and types, even when a filter hides rows.
  events.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  const offset = Math.max(0, Math.floor(+params.offset || 0)),
    moves = [];
  let count = 0;
  for (const m of events) {
    const b = balances.get(m.stockId);
    if (b) {
      m.balance = b.cursor ?? b.closing;
      b.cursor = m.balance - m.qty;
      m.previous = b.cursor;
    }
    if (
      (params.actor && params.actor !== m.actor) ||
      (params.type && params.type !== m.type)
    )
      continue;
    if (count++ >= offset && moves.length < 50) moves.push(m);
  }
  for (const b of balances.values()) delete b.cursor;
  return {
    access,
    stores,
    stockLimits,
    stock,
    today,
    menu: menu(s, visible, u.role),
    history: {
      moves,
      offset,
      count,
      actors: [...actors],
      types: [...types],
      balances: [...balances.values()].filter(
        (b) => params.item || b.in || b.out,
      ),
    },
    syncedAt: s.syncedAt || new Date().toISOString(),
  };
}
module.exports = { locations, locationsOf, rights, none, migrate, query, typeOf };
