// Per-stock material category visibility. A target is an inventory location
// (Store, Bar, Kitchen, Butcher, StaffKitchen or a custom station). Only
// explicitly hidden keys are stored, so every category - including new ones -
// is visible by default.
const stations = require("./stations");

const NONE = "none";

function targetForRole(s, role) {
  if (!role || role === "Admin" || role === "F&B") return null;
  if (role === "Butcher cashier") return "Butcher";
  if (role === "Stock") return "Store";
  if (role === "Bar") return "Bar";
  const id = stations.stationForRole(s, role);
  if (!id) return null;
  return stations.locations(s).includes(id) ? id : null;
}

function hiddenSet(s, target) {
  const raw = s?.categoryVisibility?.hidden?.[target];
  return new Set(Array.isArray(raw) ? raw.map(String) : []);
}

function categoryKey(s, categoryId) {
  if (categoryId === null || categoryId === undefined || categoryId === "") return null;
  const found = (s.materialCategories || []).find((g) => +g.id === +categoryId);
  return found ? +found.id : null;
}

function categoryAllowed(s, target, categoryId) {
  if (!target) return true;
  const hidden = hiddenSet(s, target);
  if (!hidden.size) return true;
  const id = categoryKey(s, categoryId);
  if (id == null) return !hidden.has(NONE);
  let cur = id;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    if (hidden.has(String(cur))) return false;
    seen.add(cur);
    const group = (s.materialCategories || []).find((g) => +g.id === cur);
    cur = group?.parentId ? +group.parentId : null;
  }
  return true;
}

function materialAllowed(s, target, material) {
  if (!target) return true;
  return categoryAllowed(s, target, material?.materialCategory ?? null);
}

function materialAllowedById(s, target, materialId) {
  if (!target) return true;
  const def =
    (s.materials || []).find((m) => m.materialId === +materialId) ||
    (s.stock || []).find((m) => m.materialId === +materialId);
  return materialAllowed(s, target, def);
}

function filterCategories(s, target, categories) {
  const list = Array.isArray(categories) ? categories : s.materialCategories || [];
  if (!target) return list;
  return list.filter((g) => categoryAllowed(s, target, g.id));
}

function normalizeHidden(s, input) {
  const valid = new Set([NONE, ...(s.materialCategories || []).map((g) => String(g.id))]);
  const out = [];
  for (const raw of Array.isArray(input) ? input : []) {
    const key = String(raw);
    if (valid.has(key) && !out.includes(key)) out.push(key);
  }
  return out;
}

function saveHidden(s, target, hidden) {
  s.categoryVisibility ||= { version: 1, hidden: {} };
  s.categoryVisibility.version = 1;
  s.categoryVisibility.hidden ||= {};
  const keys = normalizeHidden(s, hidden);
  if (keys.length) s.categoryVisibility.hidden[target] = keys;
  else delete s.categoryVisibility.hidden[target];
  return keys;
}

function init(s) {
  if (
    !s.categoryVisibility ||
    typeof s.categoryVisibility !== "object" ||
    !s.categoryVisibility.hidden ||
    typeof s.categoryVisibility.hidden !== "object"
  ) {
    s.categoryVisibility = { version: 1, hidden: {} };
    return true;
  }
  if (s.categoryVisibility.version !== 1) {
    s.categoryVisibility.version = 1;
    return true;
  }
  return false;
}

module.exports = {
  NONE,
  targetForRole,
  hiddenSet,
  categoryAllowed,
  materialAllowed,
  materialAllowedById,
  filterCategories,
  normalizeHidden,
  saveHidden,
  init,
};
