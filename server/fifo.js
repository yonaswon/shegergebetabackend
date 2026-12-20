const { amountAtPrice } = require("./units");

function batchesOf(s, itemId) {
  return (s.batches || [])
    .filter((b) => b.itemId === itemId && b.remaining > 0)
    .sort((a, b) => a.id - b.id);
}

function valueOf(qty, unitCost) {
  return Math.round((qty * unitCost) / 1000);
}

// Fractions of a pack can cost less than a cent per base unit. Carry the
// actual remaining cents and give the final issue the rounding remainder.
function remainingValue(batch) {
  return batch.remainingValue ??
    (batch.remaining === batch.qty && batch.net != null
      ? batch.net : valueOf(batch.remaining, batch.unitCost));
}

function refreshItem(s, item) {
  const open = batchesOf(s, item.id);
  item.cost = open[0]?.unitCost ?? item.buyingPrice ?? 0;
  item.nextCost = open[1]?.unitCost ?? null;
  item.batchRemain = open[0]?.remaining || 0;
  item.batchValue = open.reduce((n, b) => n + remainingValue(b), 0);
}

function refreshAll(s) {
  for (const item of s.stock || []) refreshItem(s, item);
}

function nextId(s) {
  return (s.batches.at(-1)?.id || 0) + 1;
}

function receive(s, item, qty, net, source, date) {
  if (!(qty > 0)) throw Error("Receive quantity must be positive");
  const unitCost = Math.round((Number(net) * 1000) / qty);
  const batch = {
    id: nextId(s),
    itemId: item.id,
    qty,
    remaining: qty,
    unitCost,
    net: Number(net) || 0,
    remainingValue: Number(net) || 0,
    source: source || "Receive",
    date: date || "",
  };
  s.batches.push(batch);
  refreshItem(s, item);
  return batch;
}

function consume(s, item, qty) {
  if (!(qty > 0)) return { value: 0, layers: [] };
  let left = qty,
    value = 0;
  const layers = [];
  for (const batch of batchesOf(s, item.id)) {
    if (!left) break;
    const take = Math.min(left, batch.remaining);
    const available = remainingValue(batch);
    const layerValue = amountAtPrice(take, available, batch.remaining);
    batch.remainingValue = available - layerValue;
    batch.remaining -= take;
    left -= take;
    value += layerValue;
    layers.push({
      batchId: batch.id,
      qty: take,
      unitCost: batch.unitCost,
      value: layerValue,
    });
  }
  if (left > 0) {
    const unitCost = item.buyingPrice || item.cost || 0;
    const layerValue = valueOf(left, unitCost);
    value += layerValue;
    layers.push({ batchId: null, qty: left, unitCost, value: layerValue });
  }
  refreshItem(s, item);
  return { value, layers };
}

function estimate(s, item, qty) {
  if (!(qty > 0)) return 0;
  let left = qty,
    value = 0;
  for (const batch of batchesOf(s, item.id)) {
    if (!left) break;
    const take = Math.min(left, batch.remaining);
    value += amountAtPrice(take, remainingValue(batch), batch.remaining);
    left -= take;
  }
  if (left > 0) value += valueOf(left, item.buyingPrice || item.cost || 0);
  return value;
}

function restore(s, item, layers, source, date) {
  for (const layer of layers || []) {
    const batch = layer.batchId
      ? (s.batches || []).find((b) => b.id === layer.batchId && b.itemId === item.id)
      : null;
    if (batch) {
      batch.remainingValue = remainingValue(batch) + (layer.value ?? valueOf(layer.qty, batch.unitCost));
      batch.remaining += layer.qty;
    }
    else
      receive(
        s,
        item,
        layer.qty,
        layer.value ?? valueOf(layer.qty, layer.unitCost || item.cost || 0),
        source || "Restore",
        date,
      );
  }
  refreshItem(s, item);
}

function transfer(s, from, to, qty, date) {
  const taken = consume(s, from, qty);
  for (const layer of taken.layers)
    receive(s, to, layer.qty, layer.value, "Transfer from " + from.store, date);
  return taken;
}

function reverseBatch(s, item, batchId, qty) {
  const batch = (s.batches || []).find((b) => b.id === batchId && b.itemId === item.id);
  if (!batch) throw Error("Purchase batch is missing");
  if (batch.remaining < qty) throw Error("Stock moved after receiving. Use a supplier return.");
  const value = remainingValue(batch);
  batch.remainingValue = value - amountAtPrice(qty, value, batch.remaining);
  batch.remaining -= qty;
  refreshItem(s, item);
}

function init(s) {
  s.batches ||= [];
  if (!s.fifoVersion) {
    for (const item of s.stock || []) {
      item.buyingPrice ??= item.cost || 0;
      item.buyingUnit ??= item.unit;
      if (item.q > 0 && !s.batches.some((b) => b.itemId === item.id)) {
        s.batches.push({
          id: nextId(s),
          itemId: item.id,
          qty: item.q,
          remaining: item.q,
          unitCost: item.cost || 0,
          net: valueOf(item.q, item.cost || 0),
          source: "Opening",
          date: "",
        });
      }
    }
    s.fifoVersion = 1;
  }
  refreshAll(s);
}

function project(s, item, canCost) {
  if (!canCost) return {};
  const open = batchesOf(s, item.id);
  return {
    buyingPrice: item.buyingPrice ?? item.cost ?? 0,
    buyingUnit: item.buyingUnit || item.unit,
    buyingPriceExact: item.buyingPriceExact,
    buyingPriceFactor: item.buyingPriceFactor,
    nextCost: item.nextCost,
    batchRemain: item.batchRemain || 0,
    batches: open.map((b) => ({
      id: b.id,
      remaining: b.remaining,
      unitCost: b.unitCost,
      source: b.source,
      date: b.date,
    })),
  };
}

module.exports = {
  init,
  receive,
  consume,
  estimate,
  restore,
  transfer,
  reverseBatch,
  refreshItem,
  refreshAll,
  project,
  valueOf,
  batchesOf,
};
