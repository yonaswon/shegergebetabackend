// Menu presentation, table QR keys, public projection and poster settings.
// This module is intentionally free of database access so collections and the
// ledger can share the key and validation helpers.
const { randomBytes, createHash } = require("node:crypto");

const KEY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const KEY_LENGTH = 10;
const PAPER = {
  A4: { label: "A4", width: 210, height: 297 },
  A5: { label: "A5", width: 148, height: 210 },
  Letter: { label: "US Letter", width: 215.9, height: 279.4 },
};

function newTableKey(used = new Set()) {
  for (let attempt = 0; attempt < 100; attempt++) {
    let key = "";
    while (key.length < KEY_LENGTH) {
      for (const byte of randomBytes(KEY_LENGTH)) {
        // Rejection sampling keeps every character equally likely.
        if (byte < 248) key += KEY_ALPHABET[byte % KEY_ALPHABET.length];
        if (key.length === KEY_LENGTH) break;
      }
    }
    if (!used.has(key)) return key;
  }
  throw Error("Could not allocate a unique table QR key");
}

function validKey(value) {
  return (
    typeof value === "string" &&
    new RegExp("^[" + KEY_ALPHABET + "]{" + KEY_LENGTH + "}$").test(value)
  );
}

/** Assign a permanent key to every table that does not have one yet. */
function ensureTableKeys(tables = []) {
  const seen = new Set();
  for (const table of tables) {
    if (validKey(table.publicKey) && !seen.has(table.publicKey)) {
      seen.add(table.publicKey);
      continue;
    }
    const key = newTableKey(seen);
    table.publicKey = key;
    if (!table.keyCreatedAt) table.keyCreatedAt = new Date().toISOString();
    seen.add(key);
  }
  return tables;
}

function cleanText(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
}

function normalizeSiteUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Error("Enter a valid website address, for example https://menu.example.com");
  }
  if (!["http:", "https:"].includes(url.protocol))
    throw Error("The website address must start with http:// or https://");
  if (url.username || url.password)
    throw Error("Do not put a username or password in the website address");
  if (url.search || url.hash)
    throw Error("Enter only the website address, without a query or # section");
  const path = url.pathname.replace(/\/+$/, "");
  return url.origin + (path === "/" ? "" : path);
}

function defaultSiteUrl() {
  try {
    return normalizeSiteUrl(process.env.SG_SITE_URL || "http://localhost:3000");
  } catch {
    return "http://localhost:3000";
  }
}

function defaultPoster() {
  return {
    paper: "A4",
    qrSizeMm: 60,
    title: "Scan for our menu",
    subtitle: "Fresh food, freshly made",
    footer: "Prices in ETB · No app needed",
  };
}

function normalizePoster(input = {}, current = defaultPoster()) {
  const merged = { ...defaultPoster(), ...(current || {}), ...(input || {}) };
  check(Object.hasOwn(PAPER, merged.paper), "Choose A4, A5 or US Letter poster paper");
  const paper = merged.paper;
  const qrSizeMm = Math.round(Number(merged.qrSizeMm));
  check(
    Number.isFinite(qrSizeMm) && qrSizeMm >= 25 && qrSizeMm <= 130,
    "QR size must be between 25 and 130 mm",
  );
  if (paper === "A5") check(qrSizeMm <= 105, "QR size must be 105 mm or less on A5 paper");
  return {
    paper,
    qrSizeMm,
    title: cleanText(merged.title, 80) || defaultPoster().title,
    subtitle: cleanText(merged.subtitle, 120),
    footer: cleanText(merged.footer, 140),
  };
}

function normalizeSettings(input = {}, current = {}) {
  return {
    siteUrl: normalizeSiteUrl(input.siteUrl ?? current.siteUrl ?? defaultSiteUrl()) || defaultSiteUrl(),
    poster: normalizePoster(input.poster, current.poster || defaultPoster()),
  };
}

/** Public view of the stored website/poster configuration. */
function publicSiteSettings(stored) {
  const hasStored = !!stored?.siteUrl;
  return {
    siteUrl: hasStored ? stored.siteUrl : defaultSiteUrl(),
    source: hasStored ? "saved" : "default",
    poster: normalizePoster(stored?.poster, defaultPoster()),
  };
}

function menuUrl(siteUrl, tableKey = "") {
  const base = normalizeSiteUrl(siteUrl) || defaultSiteUrl();
  return base + "/menu" + (tableKey ? "?table=" + encodeURIComponent(tableKey) : "");
}

function imageHash(hash) {
  return /^[0-9a-f]{64}$/.test(String(hash || "")) ? String(hash) : "";
}

function assetForUpload(data, mime) {
  const allowed = ["image/jpeg", "image/png", "image/webp"];
  if (!allowed.includes(mime)) throw Error("Use a JPEG, PNG or WebP menu image");
  if (!Buffer.isBuffer(data) || !data.length) throw Error("Choose a menu image");
  if (data.length > 450_000) throw Error("Menu image is too large after compression");
  const magic =
    (mime === "image/jpeg" && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) ||
    (mime === "image/png" &&
      data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
    (mime === "image/webp" &&
      data.subarray(0, 4).toString("ascii") === "RIFF" &&
      data.subarray(8, 12).toString("ascii") === "WEBP");
  if (!magic) throw Error("The selected file is not a valid menu image");
  return {
    hash: createHash("sha256").update(data).digest("hex"),
    mime,
    bytes: data,
    size: data.length,
  };
}

function decodeImage(dataUrl) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(
    String(dataUrl || ""),
  );
  if (!match) throw Error("Choose a JPEG, PNG or WebP menu image");
  const raw = match[2].replace(/\r|\n/g, "");
  if (raw.length > 900_000) throw Error("Menu image is too large after compression");
  return assetForUpload(Buffer.from(raw, "base64"), match[1]);
}

/** Keep only public-safe fields for the website. No cost, stock, PII or secrets. */
function publicMenu(s, rawTableKey = "", assetLookup = null) {
  const key = String(rawTableKey || "").trim().toLowerCase();
  const table = key ? (s.tables || []).find((t) => t.publicKey === key) : null;
  const tableStatus = !key ? "none" : !table ? "unknown" : table.active === false ? "inactive" : "ok";
  const separate = (s.settings?.menuCategoryMode || "product") === "separate";
  const categories = (separate ? s.menuCategories || [] : s.categories || [])
    .filter((category) => category.active !== false)
    .slice()
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  const categoryIds = new Set(categories.map((category) => category.id));
  const products = [];
  for (const p of s.products || []) {
    if (p.active === false || p.menuVisible === false || p.allowanceOnly) continue;
    const menuCategoryId = separate ? p.menuCategoryId : p.categoryId;
    if (menuCategoryId == null || !categoryIds.has(menuCategoryId)) continue;
    const name = cleanText(p.menuName, 100) || String(p.name || "").trim();
    if (!name) continue;
    const description = cleanText(p.menuDescription, 320);
    const hash = p.menuImage ? imageHash(p.menuImage) : "";
    const asset = hash && assetLookup ? assetLookup(hash) : null;
    products.push({
      id: p.id,
      categoryId: menuCategoryId,
      name,
      description,
      price: p.price,
      unit: p.unit === "kg" ? "kg" : "piece",
      image: asset ? hash : null,
      imageWidth: asset?.width || null,
      imageHeight: asset?.height || null,
    });
  }
  const usedCategories = new Set(products.map((p) => p.categoryId));
  return {
    schemaVersion: 1,
    restaurant: {
      name: String(s.settings?.company || "Sheger Gebeta").trim().slice(0, 120) || "Sheger Gebeta",
      currency: "ETB",
    },
    categories: categories
      .filter((category) => usedCategories.has(category.id))
      .map((category) => ({ id: category.id, name: category.name, position: category.position })),
    products,
    table: tableStatus === "ok" ? { label: table.label } : null,
    tableStatus,
  };
}

function menuFields(input, existing) {
  const has = (key) => Object.prototype.hasOwnProperty.call(input || {}, key);
  const visible = has("menuVisible")
    ? input.menuVisible === true || input.menuVisible === "true" || input.menuVisible === "on" || input.menuVisible === 1
    : existing?.menuVisible !== false;
  const menuName = has("menuName") ? cleanText(input.menuName, 100) : existing?.menuName || "";
  const menuDescription = has("menuDescription")
    ? cleanText(input.menuDescription, 320)
    : existing?.menuDescription || "";
  let menuImage = has("menuImage") ? String(input.menuImage || "") : existing?.menuImage || "";
  if (menuImage) check(!!imageHash(menuImage), "Invalid menu image reference");
  const rawMenuCategory = has("menuCategoryId")
    ? input.menuCategoryId
    : existing?.menuCategoryId;
  const menuCategoryId =
    rawMenuCategory === "" ||
    rawMenuCategory === null ||
    rawMenuCategory === undefined ||
    rawMenuCategory === "0" ||
    rawMenuCategory === 0
      ? null
      : Number(rawMenuCategory);
  if (menuCategoryId !== null)
    check(
      Number.isSafeInteger(menuCategoryId) && menuCategoryId > 0,
      "Choose a valid menu category",
    );
  return {
    menuVisible: visible,
    menuName,
    menuDescription,
    menuImage,
    menuCategoryId,
  };
}

function check(value, message) {
  if (!value) throw Error(message);
}

module.exports = {
  KEY_ALPHABET,
  KEY_LENGTH,
  PAPER,
  newTableKey,
  validKey,
  ensureTableKeys,
  cleanText,
  normalizeSiteUrl,
  defaultSiteUrl,
  defaultPoster,
  normalizePoster,
  normalizeSettings,
  publicSiteSettings,
  menuUrl,
  imageHash,
  decodeImage,
  assetForUpload,
  publicMenu,
  menuFields,
};
