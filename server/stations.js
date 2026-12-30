const permissions = require("./permissions");

const BASE_LOCATIONS = ["Store", "Bar", "Kitchen", "Butcher"];
const RESERVED = new Set(["store", "bar", "kitchen", "butcher", "direct", "main", "admin", "staff kitchen", "staffkitchen", "staff-kitchen", "staff food", "stafffood"]);

function slug(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

function builtins() {
  return [
    {
      id: "Kitchen",
      name: "Kitchen",
      builtin: true,
      ownInventory: true,
      progress: false,
      role: "Chef",
      platforms: ["windows", "android"],
      account: 1082,
      active: true,
    },
    {
      id: "Bar",
      name: "Bar",
      builtin: true,
      ownInventory: true,
      progress: false,
      role: "Bar",
      platforms: ["android"],
      account: 1081,
      active: true,
    },
    {
      id: "StaffKitchen",
      name: "Staff Kitchen",
      builtin: true,
      ownInventory: true,
      progress: false,
      role: "Staff Kitchen",
      platforms: ["windows", "android"],
      account: 1084,
      active: true,
      staffFood: true,
    },
  ];
}

function list(s) {
  return Array.isArray(s?.stations) && s.stations.length ? s.stations : builtins();
}

function get(s, id) {
  return list(s).find((st) => st.id === id) || null;
}

function locations(s) {
  const extra = list(s)
    .filter((st) => st.ownInventory && st.active !== false && !BASE_LOCATIONS.includes(st.id))
    .map((st) => st.id);
  return [...BASE_LOCATIONS, ...extra];
}

function hasInventory(s, stationId) {
  if (stationId === "Direct") return true;
  const st = get(s, stationId);
  if (st) return !!st.ownInventory;
  return BASE_LOCATIONS.includes(stationId);
}

function ticketStations(s) {
  return list(s).filter((st) => st.active !== false && !st.staffFood).map((st) => st.id);
}

function stationForRole(s, role) {
  if (role === "Chef") return "Kitchen";
  if (role === "Bar") return "Bar";
  if (role === "Staff Kitchen") return "StaffKitchen";
  return list(s).find((st) => st.role === role)?.id || null;
}

function isPreparationInventory(s, store) {
  return store && store !== "Store" && locations(s).includes(store);
}

function accountFor(s, store) {
  if (store === "Store") return 1080;
  if (store === "Bar") return 1081;
  if (store === "Kitchen") return 1082;
  if (store === "Butcher") return 1083;
  if (store === "StaffKitchen") return get(s, "StaffKitchen")?.account || 1084;
  return get(s, store)?.account || 1080;
}

function nextAccount(s) {
  const used = new Set([
    1080, 1081, 1082, 1083, 1084,
    ...list(s).map((st) => st.account).filter(Boolean),
    ...Object.keys(s.accounts || {}).map(Number),
  ]);
  let code = 1085;
  while (used.has(code) && code < 1090) code++;
  if (code >= 1090) {
    code = 1300;
    while (used.has(code)) code++;
  }
  return code;
}

function registerStationPermissions(st) {
  if (!st || st.builtin) return;
  const key = slug(st.id);
  permissions.ensure("tickets.station." + key, "Operate " + st.name + " station tickets", "sales", {
    description: "See and advance " + st.name + " station tickets.",
  });
  if (st.ownInventory) {
    permissions.ensure(
      "inventory.location." + key + ".read",
      "Read " + st.name + " inventory",
      "inventory",
      { kind: "view", data: true },
    );
    permissions.ensure(
      "inventory.location." + key + ".write",
      "Write " + st.name + " inventory",
      "inventory",
      { risk: "medium" },
    );
  }
}

function rolePermissions(st) {
  const key = slug(st.id);
  const keys = ["tickets.view", "tickets.advance", "tickets.station." + key, "sales.return.receive"];
  if (st.ownInventory) {
    keys.push(
      "inventory.view",
      "inventory.request.view",
      "inventory.request.create",
      "inventory.transfer.create",
      "inventory.transfer.confirm",
      "inventory.location." + key + ".read",
      "inventory.location." + key + ".write",
    );
  }
  return permissions.expandDependencies(keys);
}

function migrate(s) {
  let changed = false;
  if (!Array.isArray(s.stations) || !s.stations.length) {
    s.stations = builtins();
    changed = true;
  }
  if (!s.stations.some((st) => st.id === "StaffKitchen")) {
    const staff = builtins().find((st) => st.id === "StaffKitchen");
    const taken = s.stations.some((st) => st.account === 1084) || (s.accounts && s.accounts[1084] && s.accounts[1084] !== "Staff Kitchen inventory");
    if (taken) staff.account = nextAccount({ ...s, stations: s.stations });
    s.stations.push(staff);
    changed = true;
  }
  if (s.roles) {
    if (!s.roles["Staff Kitchen"]) {
      s.roles["Staff Kitchen"] = ["staffFood", "stock", "request"];
      changed = true;
    }
    if (!s.roles["Staff Food"]) {
      s.roles["Staff Food"] = ["staffFood"];
      changed = true;
    }
  }
  for (const st of s.stations) {
    if (st.id === "Kitchen") st.progress = s.settings?.progressKitchen === true;
    if (st.id === "Bar") st.progress = s.settings?.progressBar === true;
    if (st.id === "StaffKitchen") {
      st.staffFood = true;
      st.builtin = true;
      st.role = "Staff Kitchen";
      st.ownInventory = true;
      st.name = "Staff Kitchen";
      if (!st.account) st.account = 1084;
      if (s.accounts) s.accounts[st.account] = "Staff Kitchen inventory";
    }
    st.ownInventory = st.ownInventory !== false;
    st.active = st.active !== false;
    registerStationPermissions(st);
  }
  s.wastageRecords ||= [];
  s.priceHistory ||= [];
  for (const material of s.materials || []) {
    if (material.wastageThreshold == null) {
      material.wastageThreshold = 5;
      changed = true;
    }
  }
  for (const row of s.stock || []) {
    if (row.wastageThreshold == null) row.wastageThreshold = 5;
  }
  if (!s.stationVersion) {
    s.stationVersion = 1;
    changed = true;
  }
  for (const product of s.products || []) {
    if (product.mixStations == null) {
      product.mixStations = product.terminal === "Butcher" && product.station === "Kitchen";
      changed = true;
    }
  }
  return changed;
}

function validName(value) {
  const name = String(value || "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 40) throw Error("Station name must be 2–40 characters");
  if (/[<>"'`\\\u0000-\u001f]/.test(name)) throw Error("Station name contains invalid characters");
  if (RESERVED.has(name.toLowerCase()) || RESERVED.has(slug(name)))
    throw Error("Choose a different station name");
  return name;
}

module.exports = {
  BASE_LOCATIONS,
  slug,
  builtins,
  list,
  get,
  locations,
  hasInventory,
  ticketStations,
  stationForRole,
  isPreparationInventory,
  accountFor,
  nextAccount,
  registerStationPermissions,
  rolePermissions,
  migrate,
  validName,
};
