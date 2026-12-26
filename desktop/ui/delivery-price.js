// Delivery app prices use whole-percent markup and optional Birr overrides in cents.
const GebetaDelivery = (() => {
  function fixedPrice(value) {
    const text = String(value ?? "").trim();
    if (!text) return null;
    if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(text) || Number(text) <= 0)
      throw Error("Enter a positive delivery price in Birr with up to two decimals");
    return Math.round(Number(text) * 100);
  }
  function markupPrice(base, markup) {
    const rate = Number(markup) || 0;
    const amount = Math.round((base * (100 + rate)) / 100);
    if (!Number.isSafeInteger(amount) || amount < 0) throw Error("Invalid delivery price");
    return amount;
  }
  function price(app, id, base) {
    const fixed = app?.fixedPrices?.[id] ?? app?.fixedPrices?.[String(id)];
    return fixed ?? markupPrice(base, app?.markup);
  }
  function configureFixed(s, app, incoming) {
    if (incoming === undefined) {
      app.fixedPrices = { ...(app.fixedPrices || {}) };
      return;
    }
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming))
      throw Error("Invalid delivery prices");
    const ids = new Set((s.products || []).map((p) => String(p.id)));
    const next = {};
    for (const [id, value] of Object.entries(incoming)) {
      if (!ids.has(id)) throw Error("Unknown delivery product");
      const cents =
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
          ? value
          : fixedPrice(value);
      if (cents != null) next[id] = cents;
    }
    app.fixedPrices = next;
  }
  return { fixedPrice, markupPrice, price, configureFixed };
})();
if (typeof module !== "undefined") module.exports = GebetaDelivery;
