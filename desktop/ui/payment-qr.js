/* Payment-confirmation QR parsing shared by the Windows/Android UI and server. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PaymentQr = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const BANKS = ["CBE", "Dashen", "Bank of Abyssinia", "telebirr", "CBE Birr"];
  const bankPatterns = [
    ["CBE Birr", /\bcbe\s*birr\b|\bcbebirr\b/i],
    [
      "Bank of Abyssinia",
      /\bbank\s+of\s+abyssinia\b|\babyssinia\s+bank\b|\bboa\b/i,
    ],
    ["Dashen", /\bdashen(?:\s+bank)?\b/i],
    ["telebirr", /\btelebirr\b/i],
    ["CBE", /\bcommercial\s+bank\s+of\s+ethiopia\b|\bcbe\b/i],
  ];
  const amountKeys = [
    "amount",
    "total",
    "paid",
    "paidamount",
    "transactionamount",
    "value",
  ];
  const referenceKeys = [
    "reference",
    "ref",
    "transactionreference",
    "transaction_reference",
    "txnref",
    "txn_ref",
    "transferreference",
    "transfer_reference",
    "ft",
    "transactionnumber",
    "transaction_number",
  ];
  const keyName = (value) =>
    String(value ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
  function amountCents(value) {
    const clean = String(value ?? "")
      .replace(/,/g, "")
      .trim();
    const match = clean.match(/^(\d{1,10})(?:\.(\d{1,2}))?$/);
    if (!match) return null;
    const cents =
      Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
    return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
  }
  function decodeText(raw) {
    const text = String(raw ?? "").trim();
    if (!text) return "";
    try {
      return decodeURIComponent(text.replace(/\+/g, " "));
    } catch {
      return text;
    }
  }
  function addFields(map, key, value) {
    if (!key || value == null) return;
    const name = keyName(key);
    if (!name) return;
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(String(value).trim());
  }
  function collectFields(text, map) {
    if (!text) return;
    if (/^[{[]/.test(text)) {
      try {
        const parsed = JSON.parse(text);
        const walk = (value, depth = 0) => {
          if (depth > 3 || value == null) return;
          if (Array.isArray(value)) {
            for (const item of value) walk(item, depth + 1);
          } else if (typeof value === "object") {
            for (const [key, item] of Object.entries(value)) {
              if (item != null && typeof item === "object")
                walk(item, depth + 1);
              else addFields(map, key, item);
            }
          }
        };
        walk(parsed);
      } catch {}
    }
    for (const match of text.matchAll(
      /([A-Za-z][A-Za-z0-9_-]{1,32})\s*=\s*([^&;\s]+)/g,
    ))
      addFields(map, match[1], match[2]);
    for (const match of text.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
      try {
        const url = new URL(match[0]);
        for (const [key, value] of url.searchParams) addFields(map, key, value);
        for (const part of url.hash.replace(/^#/, "").split("&")) {
          const [key, value] = part.split("=");
          if (key && value) addFields(map, key, value);
        }
      } catch {}
    }
  }
  function parse(raw) {
    const original = String(raw ?? "")
      .trim()
      .slice(0, 4000);
    const decoded = decodeText(original);
    const fields = new Map();
    collectFields(original, fields);
    collectFields(decoded, fields);
    const values = (keys) => {
      for (const key of keys) {
        const list = fields.get(keyName(key));
        if (list && list.length) return list;
      }
      return [];
    };
    let bank = "";
    for (const value of values([
      "bank",
      "bankName",
      "bank_name",
      "provider",
      "wallet",
    ])) {
      for (const [label, pattern] of bankPatterns) {
        if (pattern.test(value)) {
          bank = label;
          break;
        }
      }
      if (bank) break;
    }
    if (!bank) {
      const found = new Set();
      for (const [label, pattern] of bankPatterns)
        if (pattern.test(decoded)) found.add(label);
      if (found.size === 1) bank = [...found][0];
      else if (found.has("CBE Birr") && found.has("CBE") && found.size === 2)
        bank = "CBE Birr";
    }
    let reference = "";
    const ft = decoded.match(/\bFT[A-Z0-9]{5,}\b/i);
    if (ft) reference = ft[0].toUpperCase();
    if (!reference) {
      for (const value of values(referenceKeys)) {
        const clean = value.trim().slice(0, 60);
        if (/^[A-Za-z0-9-]{4,60}$/.test(clean)) {
          reference = clean;
          break;
        }
      }
    }
    let amount = null;
    for (const value of values(amountKeys)) {
      const cents = amountCents(decodeText(value));
      if (cents != null) {
        amount = cents;
        break;
      }
    }
    if (amount == null) {
      const match = decoded.match(
        /\b(?:ETB|Birr|Br\.?)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
      );
      if (match) amount = amountCents(match[1]);
    }
    if (amount == null) {
      const match = decoded.match(
        /\b(?:amount|total|paid)\b\s*[:=-]?\s*(?:ETB|Birr|Br\.?)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
      );
      if (match) amount = amountCents(match[1]);
    }
    return { bank, reference, amount };
  }
  const norm = (value) =>
    String(value ?? "")
      .normalize("NFKC")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
  function conflicts(reading, qr) {
    const warnings = [];
    if (!reading || reading.error || !qr) return warnings;
    if (qr.bank && reading.bank && qr.bank !== reading.bank)
      warnings.push(
        "QR bank " +
          qr.bank +
          " differs from the image reading (" +
          reading.bank +
          ").",
      );
    if (
      qr.reference &&
      reading.reference &&
      norm(qr.reference) !== norm(reading.reference)
    )
      warnings.push(
        "QR reference " +
          qr.reference +
          " differs from the image reading (" +
          reading.reference +
          ").",
      );
    if (
      qr.amount != null &&
      reading.amount != null &&
      qr.amount !== reading.amount
    )
      warnings.push(
        "QR amount ETB " +
          (qr.amount / 100).toFixed(2) +
          " differs from the image reading (ETB " +
          (reading.amount / 100).toFixed(2) +
          ").",
      );
    return warnings;
  }
  return { parse, conflicts, BANKS };
});
