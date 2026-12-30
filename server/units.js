const DEFAULT_UNITS = [
  { id: 1, name: "g", family: "mass", factor: 1, aliases: ["gram", "grams"] },
  { id: 2, name: "kg", family: "mass", factor: 1000, aliases: ["kilo", "kilogram", "kilograms"] },
  { id: 3, name: "quintal", family: "mass", factor: 100000, aliases: ["kuntal", "q", "quintals"] },
  { id: 4, name: "ml", family: "volume", factor: 1, aliases: ["millilitre", "milliliter"] },
  { id: 5, name: "L", family: "volume", factor: 1000, aliases: ["l", "liter", "litre", "liters", "litres"] },
  { id: 6, name: "piece", family: "count", factor: 1, aliases: ["pcs", "pc", "pieces"] },
  { id: 7, name: "bottle", family: "count", factor: 1, aliases: ["btl", "bottles"] },
  {
    id: 8,
    name: "crate",
    family: "pack",
    factor: 0,
    aliases: ["karte", "karete", "karate", "saten", "satén", "crates"],
  },
];

const norm = (v) =>
  String(v || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

function catalogOf(s) {
  return Array.isArray(s?.units) && s.units.length ? s.units : DEFAULT_UNITS;
}

function findCatalogUnit(catalog, text) {
  const t = norm(text);
  if (!t) return null;
  return (
    catalog.find((u) => norm(u.name) === t) ||
    catalog.find((u) => (u.aliases || []).some((a) => norm(a) === t)) ||
    null
  );
}

function packNames(pack) {
  return [pack.label, ...(pack.aliases || [])].map(norm).filter(Boolean);
}

function findPack(material, text) {
  const t = norm(text);
  if (!t || !material) return null;
  return (material.packs || []).find((p) => packNames(p).includes(t)) || null;
}

function cratePack(material, product) {
  const packs = material?.packs || [];
  if (!packs.length) return null;
  if (product?.cratePack) {
    const chosen = packs.find((p) => p.id === +product.cratePack);
    if (chosen) return chosen;
  }
  if (material.defaultPack) {
    const chosen = packs.find((p) => p.id === +material.defaultPack);
    if (chosen) return chosen;
  }
  return (
    packs.find((p) => p.factor === 24000) ||
    packs.find((p) => /crate|karte|saten/i.test(p.label)) ||
    packs[0]
  );
}

function productForMaterial(s, material, hint) {
  if (hint) return hint;
  const matches = (s.products || []).filter(
    (p) =>
      p.active !== false &&
      (p.recipe || []).some(([id]) => id === material.id) &&
      p.cratePack,
  );
  return matches.length === 1 ? matches[0] : null;
}

function unitFactorMilli(s, material, unitText, product) {
  const catalog = catalogOf(s);
  const text = unitText || material.unit;
  if (!text || norm(text) === norm(material.unit)) return 1000;
  const pack = findPack(material, text);
  if (pack) return pack.factor;
  const catalogUnit = findCatalogUnit(catalog, text);
  if (catalogUnit?.family === "pack") {
    const chosen = cratePack(material, productForMaterial(s, material, product));
    if (chosen) return chosen.factor;
  }
  const base = findCatalogUnit(catalog, material.unit);
  if (catalogUnit && base && catalogUnit.family === base.family && catalogUnit.family !== "pack") {
    const milli = Math.round((1000 * catalogUnit.factor) / base.factor);
    if (milli > 0) return milli;
  }
  if (catalogUnit && catalogUnit.family !== "pack") {
    throw Error("Cannot convert " + text + " to " + material.unit);
  }
  throw Error("Unknown unit " + text + " for " + material.name);
}

function toBaseMilli(s, material, qty, unitText, product) {
  const n = Number(qty);
  if (!(n > 0)) throw Error("Enter a positive quantity");
  const factor = unitFactorMilli(s, material, unitText, product);
  const milli = Math.round(n * factor);
  if (!Number.isSafeInteger(milli) || milli <= 0)
    throw Error("Check unit conversion precision");
  return milli;
}

function priceToBase(s, material, priceCents, unitText, product) {
  const factor = unitFactorMilli(s, material, unitText, product);
  return Math.round((Number(priceCents) * 1000) / factor);
}

function setBuyingPrice(s, material, priceCents, unitText) {
  const unit = String(unitText || material.unit || "").trim() || material.unit;
  const factor = unitFactorMilli(s, material, unit);
  const price = Number(priceCents);
  if (!Number.isSafeInteger(price) || price < 0)
    throw Error("Check buying price");
  const base = Math.round((price * 1000) / factor);
  if (!Number.isSafeInteger(base)) throw Error("Check buying price precision");
  material.buyingUnit = unit;
  material.buyingPriceExact = price;
  material.buyingPriceFactor = factor;
  material.buyingPrice = base;
  return material.buyingPrice;
}

function buyingRate(material) {
  if (
    Number.isSafeInteger(material?.buyingPriceExact) &&
    material.buyingPriceExact >= 0 &&
    Number.isSafeInteger(material?.buyingPriceFactor) &&
    material.buyingPriceFactor > 0
  )
    return {
      priceCents: material.buyingPriceExact,
      factor: material.buyingPriceFactor,
      unit: material.buyingUnit || material.unit,
      legacy: false,
    };
  return {
    priceCents: Number(material?.buyingPrice ?? material?.cost ?? 0),
    factor: 1000,
    unit: material?.unit || "",
    legacy: true,
  };
}

function amountAtPrice(qtyMilli, priceCents, factorMilli) {
  const qtyValue = Number(qtyMilli);
  const priceValue = Number(priceCents);
  const factorValue = Number(factorMilli);
  if (
    !Number.isSafeInteger(qtyValue) ||
    qtyValue < 0 ||
    !Number.isSafeInteger(priceValue) ||
    priceValue < 0 ||
    !Number.isSafeInteger(factorValue) ||
    !(factorValue > 0)
  )
    throw Error("Check purchase price precision");
  // Round once after extending the line, including large pack conversions.
  const f = BigInt(factorValue);
  const amount = Number((BigInt(qtyValue) * BigInt(priceValue) + f / 2n) / f);
  if (!Number.isSafeInteger(amount)) throw Error("Check purchase price precision");
  return amount;
}

function convertQty(s, material, qty, fromUnit, toUnit, product) {
  const base = toBaseMilli(s, material, qty, fromUnit, product);
  const factor = unitFactorMilli(s, material, toUnit, product);
  return base / factor;
}

function packLikeLine(s, material, line) {
  const unit = line?.unit;
  const text = String(unit || "") + " " + String(line?.description || "");
  if (findPack(material, unit)) return true;
  const catalogUnit = findCatalogUnit(catalogOf(s), unit);
  if (catalogUnit?.family === "pack") return true;
  if (/crate|karte|karete|saten|caret|box|boxes|pallet|pallets/i.test(text)) return true;
  return (material?.packs || []).some((p) =>
    packNames(p).some((n) => n && norm(text).includes(n)),
  );
}

function namedPack(material, unit) {
  const t = norm(unit);
  if (!t || !material) return null;
  return (material.packs || []).find((p) => norm(p.label) === t) || null;
}

function configuredPack(s, material, line, product) {
  return (
    namedPack(material, line?.unit) ||
    cratePack(material, productForMaterial(s, material, product))
  );
}

function ocrQuantity(s, material, line, product) {
  const printedPack = line.unitsPerPack;
  const packs = line.packs;
  const unit = line.unit;
  const packLike = packLikeLine(s, material, line);
  let warning = "";
  if (packs != null && printedPack != null) {
    const configured = configuredPack(s, material, line, product);
    const printed = Math.round(printedPack * 1000);
    if (
      configured &&
      printed !== configured.factor &&
      Number(printedPack) !== Number(configured.count)
    )
      warning =
        "Printed pack size " +
        printedPack +
        " differs from configured " +
        configured.factor / 1000;
    return { qty: packs * printedPack, unit: material.unit, warning };
  }
  if (line.quantity != null && unit && !packLike)
    return { qty: line.quantity, unit, warning };
  if (packs != null && packLike) {
    const chosen = configuredPack(s, material, line, product);
    const per = chosen ? chosen.factor / 1000 : 24;
    return { qty: packs * per, unit: material.unit, warning };
  }
  if (line.quantity != null) return { qty: line.quantity, unit: unit || material.unit, warning };
  return { qty: 1, unit: material.unit, warning };
}

function ocrPackChoice(s, material, line, product) {
  const mapped = ocrQuantity(s, material, line, product);
  const named = namedPack(material, line.unit);
  const packLike = packLikeLine(s, material, line);
  if (line.packs != null && (named || packLike)) {
    const chosen = named || configuredPack(s, material, line, product);
    return {
      pack: chosen?.id || "",
      qty: line.packs,
      unit: chosen?.label || material.unit,
      baseQty: mapped.qty,
      warning: mapped.warning,
    };
  }
  if (line.quantity != null && named)
    return {
      pack: named.id,
      qty: line.quantity,
      unit: named.label,
      baseQty: mapped.qty,
      warning: mapped.warning,
    };
  return {
    pack: "",
    qty: mapped.qty,
    unit: mapped.unit || material.unit,
    baseQty: mapped.qty,
    warning: mapped.warning,
  };
}

function assertCatalog(units) {
  const names = new Set();
  for (const u of units) {
    const keys = [u.name, ...(u.aliases || [])].map(norm);
    for (const k of keys) {
      if (!k) continue;
      if (names.has(k)) throw Error("Duplicate unit name or alias: " + k);
      names.add(k);
    }
    if (u.family !== "pack" && !(u.factor > 0)) throw Error("Unit factor must be positive");
  }
}

function parseAliases(value) {
  return String(value || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 12);
}

function treeById(s, id) {
  return (s.packTrees || []).find((t) => t.id === +id) || null;
}

function levelFactorMilli(levels, index) {
  let factor = 1000;
  for (let i = 0; i <= index; i++) {
    const count = Number(levels[i].count);
    factor = Math.round(factor * count);
    if (!Number.isSafeInteger(factor) || factor <= 0)
      throw Error("Check pack conversion precision");
  }
  return factor;
}

function packsFromTree(tree) {
  return (tree.levels || []).map((level, i) => ({
    id: i + 1,
    label: level.label,
    aliases: [...(level.aliases || [])],
    count: Number(level.count),
    parent: i ? i : null,
    factor: levelFactorMilli(tree.levels, i),
  }));
}

function describeTree(tree) {
  if (!tree) return "";
  const parts = ["1 " + (tree.levels.at(-1)?.label || tree.baseUnit)];
  let n = 1;
  for (let i = (tree.levels || []).length - 1; i >= 0; i--) {
    n *= Number(tree.levels[i].count);
    const next = i ? tree.levels[i - 1].label : tree.baseUnit;
    parts.push(n + " " + next);
  }
  return parts.join(" = ");
}

function assertTree(tree, others = []) {
  if (!tree.name) throw Error("Enter a pack hierarchy name");
  if (!tree.baseUnit) throw Error("Choose the base unit");
  if (!Array.isArray(tree.levels) || !tree.levels.length || tree.levels.length > 8)
    throw Error("Add between 1 and 8 pack levels");
  const names = new Set([norm(tree.baseUnit)]);
  for (const level of tree.levels) {
    const keys = [level.label, ...(level.aliases || [])].map(norm).filter(Boolean);
    if (!keys.length) throw Error("Enter a pack name");
    if (!(Number(level.count) > 0)) throw Error("Each pack level needs a positive count");
    for (const k of keys) {
      if (names.has(k)) throw Error("Duplicate pack name or alias: " + k);
      names.add(k);
    }
  }
  if (others.some((t) => t.id !== tree.id && norm(t.name) === norm(tree.name)))
    throw Error("Pack hierarchy name already in use");
  packsFromTree(tree);
}

function applyPackTree(s, material, treeId) {
  if (!treeId) {
    material.packTree = null;
    return material;
  }
  const tree = treeById(s, treeId);
  if (!tree) throw Error("Pack hierarchy missing");
  if (norm(material.unit) !== norm(tree.baseUnit))
    throw Error("Pack hierarchy base unit must match " + material.unit);
  const previousDefault = (material.packs || []).find((p) => p.id === +material.defaultPack)?.label;
  material.packTree = tree.id;
  material.packs = packsFromTree(tree);
  const preferred =
    material.packs.find((p) => p.label === previousDefault) ||
    material.packs.find((p) => /crate|karte|saten/i.test(p.label)) ||
    material.packs[0];
  material.defaultPack = preferred?.id || null;
  return material;
}

// Persist labels because hierarchy row IDs are renumbered when a level is removed.
function stockUnits(item, command={}) {
  const names=[item.unit,...(item.packs||[]).map(p=>p.label)];
  const display=command.displayUnit ?? item.displayUnit;
  if(command.displayUnit && !names.includes(display)) throw Error("Choose a display unit from this hierarchy");
  item.displayUnit=names.includes(display)?display:item.unit;
  const entries=command.entryUnits===undefined?item.entryUnits:command.entryUnits;
  if(command.entryUnits!=null && (!Array.isArray(entries)||!entries.length||entries.some(x=>!names.includes(x))))
    throw Error("Select at least one valid entry unit");
  const allowed=names.filter(n=>entries?.includes(n));
  // Never silently expand a restricted list after deleting a hierarchy level.
  item.entryUnits=entries?.length ? (allowed.length ? allowed : [item.unit]) : null;
}

function reapplyTree(s, tree, remove = false) {
  for (const item of [...(s.stock||[]),...(s.materials||[]),...(s.miniMaterials||[]).filter(m=>!m.deleted)]) {
    if (+item.packTree !== tree.id) continue;
    const oldPacks = item.packs || [];
    const crateLabel = oldPacks.find((p) => p.id === +item.defaultPack)?.label;
    if (remove) Object.assign(item,{packTree:null,packs:[],defaultPack:null});
    else applyPackTree(s, item, tree.id);
    if(item.displayUnit || item.entryUnits) stockUnits(item);
    if (item.buyingUnit && item.buyingUnit!==item.unit &&
        !item.packs.some(p=>p.label===item.buyingUnit && p.factor===item.buyingPriceFactor))
      setBuyingPrice(s,item,item.buyingPrice||0,item.unit);
    if(item.parentId) continue;
    for (const product of [...(s.products || []),...(s.staffFoodProducts||[])]) {
      for(const [index,[id,q]] of (product.recipe||[]).entries()){
        const input=product.recipeInputs?.[index];
        if(id===item.id && input && input.unit!==item.unit &&
           !item.packs.some(p=>p.label===input.unit && p.factor===input.factor))
          Object.assign(input,{unit:item.unit,qty:q/1000,factor:1000});
      }
      if(product.recipe?.[0]?.[0]!==item.id)continue;
      if (!product.cratePack) continue;
      const previous = oldPacks.find((p) => p.id === +product.cratePack);
      if (!previous) continue;
      const next = (item.packs || []).find((p) => p.label === previous.label);
      product.cratePack = next?.id ?? null;
    }
    if (crateLabel) {
      const next = item.packs.find((p) => p.label === crateLabel);
      if (next) item.defaultPack = next.id;
    }
  }
}

function levelsFromPacks(packs) {
  const sorted = [...(packs || [])].sort((a, b) => a.factor - b.factor);
  if (!sorted.length) return null;
  const levels = [];
  let prev = 1000;
  for (const pack of sorted) {
    if (!(pack.factor > prev) || pack.factor % prev !== 0) return null;
    levels.push({
      label: pack.label,
      count: pack.factor / prev,
      aliases: [...(pack.aliases || [])],
    });
    prev = pack.factor;
  }
  return levels;
}

function sameLevels(a, b) {
  return (
    a.length === b.length &&
    a.every(
      (level, i) =>
        norm(level.label) === norm(b[i].label) && Number(level.count) === Number(b[i].count),
    )
  );
}

function migrateLegacyPacks(s) {
  s.packTrees ||= [];
  for (const item of s.stock || []) {
    if (item.packTree || !(item.packs || []).length) continue;
    const levels = levelsFromPacks(item.packs);
    if (!levels) continue;
    let tree = s.packTrees.find(
      (t) => norm(t.baseUnit) === norm(item.unit) && sameLevels(t.levels || [], levels),
    );
    if (!tree) {
      let name = levels.map((level) => level.label).join(" · ");
      let n = 2;
      const base = name;
      while (s.packTrees.some((t) => norm(t.name) === norm(name))) name = base + " " + n++;
      const id = s.packTrees.reduce((max, t) => Math.max(max, +t.id || 0), s.lastTreeId||0) + 1;
      tree = { id, name, baseUnit: item.unit, levels };
      s.packTrees.push(tree);
    }
    item.packTree = tree.id;
  }
}

function defaultAllowDecimal(s, unit) {
  const found = findCatalogUnit(catalogOf(s), unit);
  return !found || found.family !== "count";
}

function parseAllowDecimal(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  return value === true || value === "true" || value === "on" || value === 1 || value === "1";
}

function init(s) {
  if (!Array.isArray(s.units) || !s.units.length) s.units = structuredClone(DEFAULT_UNITS);
  s.packTrees ||= [];
  for (const i of s.stock || []) {
    i.aliases ||= [];
    i.packs ||= [];
    i.packTree ??= null;
    for (const p of i.packs) p.aliases ||= [];
    i.buyingPrice ??= i.cost || 0;
    i.buyingUnit ??= i.unit;
    i.allowDecimal ??= true;
  }
  migrateLegacyPacks(s);
  for (const p of s.products || []) p.cratePack ??= null;
}

module.exports = {
  DEFAULT_UNITS,
  catalogOf,
  findCatalogUnit,
  findPack,
  cratePack,
  productForMaterial,
  unitFactorMilli,
  toBaseMilli,
  priceToBase,
  setBuyingPrice,
  buyingRate,
  amountAtPrice,
  convertQty,
  ocrQuantity,
  ocrPackChoice,
  packLikeLine,
  assertCatalog,
  parseAliases,
  treeById,
  stockUnits,
  packsFromTree,
  describeTree,
  assertTree,
  applyPackTree,
  reapplyTree,
  defaultAllowDecimal,
  parseAllowDecimal,
  init,
  norm,
};
