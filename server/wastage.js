function priceAt(s, materialId, at) {
  const history = (s.priceHistory || [])
    .filter((row) => row.materialId === materialId && (!at || row.at <= at))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  if (history.length) return history.at(-1);
  const material = (s.materials || []).find((m) => m.materialId === materialId);
  return {
    buyingPrice: material?.buyingPrice || 0,
    buyingUnit: material?.buyingUnit || material?.unit || "",
    at: at || "",
  };
}

function recordPrice(s, material, actor, at) {
  s.priceHistory ||= [];
  s.priceHistory.push({
    id: (s.priceHistory.at(-1)?.id || 0) + 1,
    materialId: material.materialId,
    name: material.name,
    buyingPrice: material.buyingPrice || 0,
    buyingUnit: material.buyingUnit || material.unit,
    buyingPriceExact: material.buyingPriceExact,
    buyingPriceFactor: material.buyingPriceFactor,
    actor: actor || "",
    at: at || new Date().toISOString(),
  });
}

function lastRecord(s, stockId) {
  return (s.wastageRecords || []).filter((row) => row.stockId === stockId).at(-1) || null;
}

function usageSince(s, item, afterSaleId) {
  const foods = new Map();
  const vouchers = [];
  let used = 0;
  let foodCount = 0;
  for (const sale of s.sales || []) {
    if (sale.state === "Cancelled" || sale.id <= (afterSaleId || 0)) continue;
    let saleUsed = 0;
    const lines = [];
    for (const line of sale.lines || []) {
      const qty = (line.used || [])
        .filter((z) => z.item === item.id)
        .reduce((n, z) => n + (z.q || 0), 0);
      if (!qty) continue;
      saleUsed += qty;
      foodCount += line.n || 0;
      const prev = foods.get(line.name) || { name: line.name, count: 0, used: 0 };
      prev.count += line.n || 0;
      prev.used += qty;
      foods.set(line.name, prev);
      lines.push({ name: line.name, n: line.n || 0, used: qty });
    }
    if (!saleUsed) continue;
    used += saleUsed;
    vouchers.push({
      sale: sale.id,
      code: sale.code || sale.id,
      date: sale.date,
      terminal: sale.terminal,
      used: saleUsed,
      lines,
    });
  }
  return { used, foodCount, foods: [...foods.values()], vouchers };
}

function allocate(vouchers, wastage, price) {
  const totalUsed = vouchers.reduce((n, v) => n + v.used, 0);
  if (!wastage) return vouchers.map((v) => ({ ...v, wastage: 0, wastageValue: 0, buyingPrice: price }));
  if (!totalUsed)
    return vouchers.map((v) => ({ ...v, wastage: 0, wastageValue: 0, buyingPrice: price }));
  let left = wastage;
  return vouchers.map((v, i) => {
    const share = i === vouchers.length - 1 ? left : Math.round((wastage * v.used) / totalUsed);
    left -= share;
    return {
      ...v,
      wastage: share,
      buyingPrice: price,
      wastageValue: Math.round((share * price) / 1000),
    };
  });
}

function percent(used, wastage) {
  const denom = used + wastage;
  if (!denom) return 0;
  return Math.round((wastage * 10000) / denom) / 100;
}

function thresholdOf(s, item) {
  const material = (s.materials || []).find((m) => m.materialId === item.materialId);
  const value = material?.wastageThreshold ?? item.wastageThreshold ?? 5;
  return Number(value);
}

function buildRecord(s, item, { counted, wastage, actor, date, transferQty }) {
  const previous = lastRecord(s, item.id);
  const usage = usageSince(s, item, previous?.lastSaleId || 0);
  const price = priceAt(s, item.materialId, new Date().toISOString()).buyingPrice || item.buyingPrice || item.cost || 0;
  const pct = percent(usage.used, wastage);
  const threshold = thresholdOf(s, item);
  const vouchers = allocate(usage.vouchers, wastage, price);
  return {
    stockId: item.id,
    materialId: item.materialId,
    name: item.name,
    unit: item.unit,
    store: item.store,
    book: item.q,
    counted,
    wastage,
    used: usage.used,
    remaining: counted,
    transferQty,
    foodCount: usage.foodCount,
    foods: usage.foods,
    vouchers,
    wastagePercent: pct,
    threshold,
    overThreshold: pct > threshold,
    buyingPrice: price,
    wastageValue: Math.round((wastage * price) / 1000),
    lastSaleId: (s.sales || []).at(-1)?.id || 0,
    state: pct > threshold ? "Pending" : "Recorded",
    actor,
    date,
    createdAt: new Date().toISOString(),
  };
}

module.exports = { priceAt, recordPrice, lastRecord, usageSince, allocate, percent, thresholdOf, buildRecord };
