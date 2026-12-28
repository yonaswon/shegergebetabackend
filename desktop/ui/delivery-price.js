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
  function defaultFor(app, id) {
    const list = Array.isArray(app?.defaultProducts) ? app.defaultProducts : [];
    return list.find((item) => +item.productId === +id) || null;
  }
  function price(app, id, base, applyMarkup) {
    const configured = defaultFor(app, id);
    const useMarkup =
      applyMarkup === undefined
        ? !configured || configured.applyMarkup !== false
        : applyMarkup !== false;
    if (!useMarkup) return base;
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
  function configureDefaults(s, app, incoming) {
    if (incoming === undefined) {
      app.defaultProducts = (app.defaultProducts || []).map((item) => ({
        productId: +item.productId,
        qty: +item.qty,
        applyMarkup: item.applyMarkup !== false,
      }));
      return;
    }
    if (!Array.isArray(incoming)) throw Error("Invalid default products");
    if (incoming.length > 50) throw Error("Use at most 50 default products");
    const seen = new Set();
    const next = [];
    for (const raw of incoming) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw Error("Invalid default product");
      const productId = +raw.productId;
      if (!Number.isInteger(productId) || productId <= 0)
        throw Error("Choose a valid default product");
      if (seen.has(productId)) throw Error("Duplicate default product");
      seen.add(productId);
      const product = (s.products || []).find((p) => p.id === productId);
      if (!product) throw Error("Unknown default product");
      if (product.active === false)
        throw Error("Default product is inactive: " + product.name);
      if (product.terminal !== "Main" && product.terminal !== "Both")
        throw Error(
          "Default product must be available at Main counter: " + product.name,
        );
      if (product.allowanceOnly)
        throw Error(
          "Default product cannot be employee allowance only: " + product.name,
        );
      if (product.age)
        throw Error(
          "Age-restricted products cannot be added automatically: " + product.name,
        );
      const qty = raw.qty === undefined ? 1 : Number(raw.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 1000)
        throw Error(
          "Default product quantity must be a whole number from 1 to 1000: " +
            product.name,
        );
      if (raw.applyMarkup !== undefined && typeof raw.applyMarkup !== "boolean")
        throw Error("Invalid delivery price option for " + product.name);
      next.push({ productId, qty, applyMarkup: raw.applyMarkup !== false });
    }
    app.defaultProducts = next;
  }
  return { fixedPrice, markupPrice, defaultFor, price, configureFixed, configureDefaults };
})();
if (typeof module !== "undefined") module.exports = GebetaDelivery;
