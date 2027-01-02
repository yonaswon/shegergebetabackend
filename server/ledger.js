const fixedAssets = require("./fixed-assets");
const supplierCategories = require("./supplier-categories");
require("../desktop/runtime/legacy-compat");
const vipPricing=require("../desktop/ui/vip");
const deliveryPricing=require("../desktop/ui/delivery-price");
const collections=require("./collections");
const menu = require("./menu");
const productsV2 = require("./product-rules");
function saleVoucherCount(sale) {
  if (Number.isSafeInteger(sale?.voucherCount) && sale.voucherCount > 0)
    return sale.voucherCount;
  return Math.max(1, receiptSplit.splitSale(sale).length);
}
function saleTimestamp(value) {
  const business = require("./business");
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && Math.abs(Date.now() - parsed) < 32 * 24 * 3600 * 1000) {
      return business.addisIso(parsed);
    }
  }
  return business.addisIso(Date.now());
}
function nextSaleCode(s, date, terminal, series) {
  return (
    (s.sales || [])
      .filter(
        (x) =>
          x.date === date &&
          x.terminal === terminal &&
          (x.series || 0) === series,
      )
      .reduce((total, x) => total + saleVoucherCount(x), 0) + 1
  );
}
function materialSource(s, c) {
  const id = c?.item ?? c?.id;
  let found = null;
  if (id !== undefined && id !== null && id !== "") {
    found = (+id < 0 ? s.materials || [] : s.stock || []).find(
      (i) => i.id === +id,
    );
  }
  if (!found && c?.materialId !== undefined && c?.materialId !== null) {
    found =
      (s.materials || []).find((m) => m.materialId === +c.materialId) ||
      (s.stock || []).find((i) => i.materialId === +c.materialId);
  }
  if (!found) throw Error("Material is unavailable");
  return found;
}
const inventory = require("./inventory");
const units = require("./units");
const fifo = require("./fifo");
const delivery = require("./delivery");
const attendance = require("./attendance");
const permissions = require("./permissions");
const stations = require("./stations");
const stockOps = require("./stock-ops");
const categoryVisibility = require("./category-visibility");
const receiptSplit = require("../desktop/ui/receiptSplit");
const wastage = require("./wastage");
const staffFood = require("./staff-food");
const { DatabaseSync } = require("../desktop/runtime/sqlite");
const {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createCipheriv,
  createDecipheriv,
} = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
function backupDir(file) {
  return path.join(path.dirname(path.resolve(file)), "backups");
}
function writeEncryptedBackup(file, state, passphrase) {
  const dir = backupDir(file);
  fs.mkdirSync(dir, { recursive: true });
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = scryptSync(String(passphrase), salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([
    cipher.update(JSON.stringify(state), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([Buffer.from("SGB1"), salt, iv, tag, data]);
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  let fileName = "backup-" + stamp + ".sgbackup", n = 1;
  while (fs.existsSync(path.join(dir, fileName)))
    fileName = "backup-" + stamp + "-" + ++n + ".sgbackup";
  fs.writeFileSync(path.join(dir, fileName), payload);
  return {
    fileName,
    createdAt: new Date().toISOString(),
    version: state.version,
    bytes: payload.length,
    sha256: require("node:crypto").createHash("sha256").update(payload).digest("hex"),
  };
}
function readEncryptedBackup(file, fileName, passphrase) {
  const safe = path.basename(String(fileName || ""));
  if (!/^backup-[A-Za-z0-9-]+\.sgbackup$/.test(safe))
    throw Error("Choose a valid backup file");
  const full = path.join(backupDir(file), safe);
  if (!fs.existsSync(full)) throw Error("Backup file not found");
  const payload = fs.readFileSync(full);
  if (payload.length < 48 || payload.subarray(0, 4).toString() !== "SGB1")
    throw Error("Not a Sheger Gebeta backup file");
  const salt = payload.subarray(4, 20), iv = payload.subarray(20, 32), tag = payload.subarray(32, 48);
  const key = scryptSync(String(passphrase || ""), salt, 32);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(payload.subarray(48)), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
  } catch {
    throw Error("Wrong backup passphrase or corrupted backup file");
  }
}
const accounts = {
  1000: "Safe",
  1010: "Main drawer",
  1020: "Butcher drawer",
  1030: "Waiter cash",
  1040: "Bank",
  1050: "Bank clearing",
  1060: "Customer settlement",
  1070: "Receivables",
  1080: "Store inventory",
  1081: "Bar inventory",
  1082: "Kitchen inventory",
  1083: "Butcher inventory",
  1084: "Staff Kitchen inventory",
  1090: "Input VAT",
  1100: "Staff loans",
  1200: "Equipment",
  1210: "Accumulated depreciation",
  2000: "Supplier payables",
  2010: "Output VAT",
  2020: "Tips payable",
  2030: "Payroll payable",
  2040: "PAYE payable",
  2050: "Pension payable",
  3000: "Opening equity",
  4000: "Food sales",
  4010: "Beverage sales",
  4020: "Penalty deductions",
  4030: "Attendance deductions",
  5000: "Cost of sales",
  5010: "Waste",
  5020: "Wages",
  5030: "Employer pension",
  5040: "Staff meals",
  5050: "Operating expenses",
  5060: "Stock variance",
  5070: "Depreciation expense",
};
const roles = {
  Supervisor: [],
  Admin: ["*"],
  "Finance & Accounting": [
    "overview",
    "sales",
    "funds",
    "bank",
    "purchases",
    "ledger",
    "journal",
    "reports",
    "close",
    "payroll",
    "pay",
  ],
  "Main cashier": ["pos", "sales", "bank", "refund"],
  "Butcher cashier": ["pos", "sales", "bank", "refund", "stock"],
  Bar: ["tickets", "request"],
  Chef: ["tickets"],
  "Staff Kitchen": ["staffFood", "stock", "request"],
  "Staff Food": ["staffFood"],
  "F&B": ["overview", "sales", "stock", "purchases", "tickets", "request", "close", "ledger", "reports", "audit"],
  Stock: ["stock"],
  SMS: [],
  HR: ["employees", "payroll"],
  Waiter: [],
};
// Every sidebar page is a view. Every state-changing command is an action.
// A role receives an explicit list of each, so "can open the page" never
// silently implies "can do everything on the page".
const VIEW_DEFS = [
  ["overview", "Overview"],
  ["pos", "Point of sale"],
  ["sales", "Sales & collections"],
  ["funds", "Waiter funds"],
  ["bank", "Bank proofs"],
  ["tickets", "Station tickets"],
  ["refund", "Returns & refunds"],
  ["close", "Daily close"],
  ["products", "Products"],
  ["categories", "Categories"],
  ["stock", "Stock & transfers"],
  ["units", "Units"],
  ["delivery", "Delivery apps"],
  ["request", "Stock requests"],
  ["purchases", "Purchases & assets"],
  ["orders", "Purchase orders"],
  ["suppliers", "Suppliers"],
  ["ledger", "General ledger"],
  ["journal", "Journal entries"],
  ["reports", "Financial statements"],
  ["taxes", "Tax report"],
  ["cashflow", "Cash flow"],
  ["ptcosts", "PT costs"],
  ["assets", "Fixed assets"],
  ["bankrec", "Bank reconciliation"],
  ["budgets", "Budgets"],
  ["periods", "Accounting periods"],
  ["aging", "AR / AP aging"],
  ["customers", "Customers"],
  ["employees", "Employees"],
  ["leaves", "Leave"],
  ["penalties", "Penalties"],
  ["attendance", "Attendance"],
  ["payroll", "Payroll"],
  ["users", "Roles & users"],
  ["audit", "Audit history"],
  ["settings", "Settings"],
  ["staffFood", "Staff food"],
];
const operations=require('./operations');
const pt=require('./pt');
const workSchedule=require('./work-schedule');
const auditBoard=require('./audit');
const ACTION_DEFS = {
  fixedAsset: "Fixed asset damage and penalties",
  ...operations.defs,
  ptDeposit: "Deposit PT funds (Admin)",
  ptCost: "Record PT cost",
  ptPurchase: "Record PT purchase",
  ptMaterial: "Manage PT materials and services",
  ptApprove: "Approve or reject PT costs",
  ptApproveAll: "Approve all pending PT costs",
  ptReverse: "Reverse PT cost or deposit",
  ptCategory: "Manage PT categories",
  employeeCategory: "Manage employee categories",
  employeeWork: "Manage employee work calendar and times",
  reviewSpecial:"Review special discount",sale: "Create sale",
  correctMeal:"Review staff meal reversals",assignMeals:"Assign employee allowances (HR)",mealPlan:"Manage employee allowance plans",
  discount: "Apply order discount",
  paymentPolicy:"Payment settings", registerTable:"Manage tables", rotateTableKey:"Reset table QR code", menuSettings:"Edit menu website and QR poster", correctPayment:"Reverse payment",
  settle: "Classify customer payment",
  cancelSale: "Cancel sale before preparation",
  return: "Receive bar return",
  refund: "Pay refund",
  resetCode: "Reset pickup series",
  ticket: "Advance station ticket",
  fund: "Issue or return waiter cash",
  replace: "Pay waiter replacement",
  tip: "Pay tips",
  countCash: "Count drawer or safe",
  cashMove: "Transfer cash",
  fetchProof: "Verify bank transfer",
  purchase: "Receive inventory purchase",
  purchasePriceOverride: "Override purchase price",
  asset: "Register equipment purchase",
  purchaseDoc: "Attach purchase document",
  cancelPurchase: "Reverse supplier bill",
  payBill: "Pay supplier bill",
  order: "Create purchase order",
  approveOrder: "Approve purchase order",
  receiveOrder: "Receive against purchase order",
  cancelOrder: "Cancel purchase order",
  depreciate: "Post monthly depreciation",
  supplierReturn: "Return goods to supplier",
  customer: "Create or edit customer",
  supplier: "Create or edit supplier",
  stock: "Register material",
  materialUpdate: "Update material",
  pack: "Define pack unit",
  unitCatalog: "Configure units",
  materialPrice: "Edit material buying price",
  deliveryApp: "Configure delivery apps",
  deliverySettle: "Settle delivery app balances",
  waste: "Record waste",
  count: "Adjust stock count",
  transfer: "Transfer stock",
  request: "Request stock",
  approveRequest: "Approve stock request",
  confirmTransfer: "Confirm and receive transferred stock",
  product: "Create or edit product",
  category: "Create or edit category",
  mergeCategory: "Merge categories",
  receiptSettings: "Edit receipt design",
  person: "Create or edit employee",
  employeeDoc: "Add employee document",
  punch: "Record attendance",
  attendanceShift: "Manage shifts and holidays",
  attendanceGroup: "Manage attendance groups",
  attendanceAssign: "Assign shifts to employees or groups",
  attendanceHoliday: "Manage attendance holidays",
  attendanceMap: "Map device users to employees",
  attendancePolicy: "Edit attendance rules and penalties",
  attendanceCorrection: "Add attendance punch corrections",
  attendanceRecalculate: "Recalculate attendance",
  attendanceCollector: "Choose the attendance computer",
  leave: "Request employee leave",
  reviewLeave: "Approve or reject leave",
  penalty: "Record employee penalty",
  approvePenalty: "Approve employee penalty",
  payroll: "Calculate payroll",
  release: "Post payroll",
  loan: "Issue staff loan",
  repay: "Record loan repayment",
  draft: "Draft journal entry",
  post: "Post journal entry",
  reject: "Reject journal entry",
  reverse: "Reverse journal entry",
  account: "Add account",
  importReport: "Import invoice summary",
  mapArticle: "Map invoice article",
  extractReceipt: "Read supplier receipt with AI",
  backup: "Create encrypted backup",
  restoreBackup: "Restore encrypted backup",
  bankAccount: "Add or edit bank account",
  bankLine: "Add bank statement line",
  deleteBankLine: "Delete unmatched bank line",
  reconcileBank: "Match or unmatch bank statement",
  depositBank: "Record bank deposit from clearing",
  budget: "Create or edit budget",
  approveBudget: "Approve budget",
  closePeriod: "Close accounting period",
  reopenPeriod: "Reopen accounting period",
  close: "Close business day",
  reopen: "Reopen business day",
  configureProof: "Configure PayProof",
  disableProof: "Disable PayProof",
  configureGemini: "Configure receipt reader",
  disableGemini: "Disable receipt reader",
  user: "Create or edit user",
  role: "Edit role permissions",
  settings: "Edit company settings",
  proof: "Simulated proof (training only)",
  station: "Manage preparation stations",
  wastageApprove: "Approve station wastage",
  staffFoodProduct: "Edit staff food products",
  staffFoodProgram: "Edit staff food program",
  staffFoodLimit: "Edit staff food limits",
  staffFoodServe: "Issue staff food",
  staffFoodReprint: "Reprint staff food slip",
};
const VIEW_KEYS = VIEW_DEFS.map((x) => x[0]);
const ACTION_KEYS = Object.keys(ACTION_DEFS);
const ADMIN_ONLY = new Set(["reviewSpecial","mealPlan","paymentPolicy","registerTable","rotateTableKey","menuSettings","correctPayment",
  "ptDeposit",
  "reopen",
  "reopenPeriod",
  "unitCatalog",
  "deliveryApp",
  "receiptSettings",
  "configureProof",
  "disableProof",
  "configureGemini",
  "disableGemini",
  "attendancePolicy",
  "attendanceCollector",
  "backup",
  "restoreBackup",
  "user",
  "role",
  "settings",
  "proof",
  "station",
  "wastageApprove",
]);
const LEGACY_ACTIONS = {
  pos: ["sale", "resetCode"],
  bank: ["settle", "fetchProof"],
  refund: ["cancelSale", "refund"],
  pay: [
    "replace",
    "tip",
    "cashMove",
    "payBill",
    "cancelPurchase",
    "loan",
    "repay",
    "release",
  ],
  funds: ["fund"],
  close: ["countCash", "close", "importReport", "mapArticle"],
  purchases: ["purchase", "asset", "purchaseDoc"],
  stock: ["stock", "materialUpdate", "pack", "transfer", "count", "waste"],
  request: ["request"],
  employees: ["person", "punch"],
  payroll: ["payroll"],
  journal: ["draft", "post", "reject", "reverse", "account"],
  tickets: ["ticket", "return"],
};
const ACCESS_SCHEMA = 7;
const ACCESS_EXTENSIONS_V6 = {
  "Finance & Accounting": { views: ["ptcosts"], actions: ["ptCost", "ptReverse"] },
  "F&B": { views: ["ptcosts"], actions: [] },
};
const ACCESS_EXTENSIONS_V5 = {
  "Finance & Accounting": {
    views: ["delivery"],
    actions: ["deliverySettle", "materialPrice"],
  },
  "F&B": { views: ["units", "delivery"], actions: ["materialPrice"] },
};
const ACCESS_EXTENSIONS_V7 = {
  HR: {
    views: ["attendance"],
    actions: [
      "attendanceMapping",
      "attendanceSchedule",
      "attendanceHoliday",
      "attendanceCorrection",
      "attendanceRecalculate",
    ],
  },
};
// New capabilities added after earlier releases. Each extension table is
// applied once when an existing company database upgrades, so later Admin
// edits and revocations are never overwritten.
const ACCESS_EXTENSIONS_V2 = {
  "Finance & Accounting": {
    views: ["customers", "suppliers", "orders", "taxes", "assets"],
    actions: [
      "discount",
      "customer",
      "supplier",
      "order",
      "approveOrder",
      "receiveOrder",
      "cancelOrder",
      "depreciate",
    ],
  },
  "Main cashier": { views: [], actions: ["discount"] },
  "Butcher cashier": { views: [], actions: ["discount"] },
  "F&B": {
    views: ["orders", "suppliers", "taxes", "assets", "customers"],
    actions: ["supplier", "order", "receiveOrder"],
  },
};
const ACCESS_EXTENSIONS_V3 = {
  "Finance & Accounting": {
    views: ["bankrec", "budgets", "periods", "aging", "leaves", "penalties"],
    actions: [
      "approvePenalty",
      "reviewLeave",
      "bankAccount",
      "bankLine",
      "deleteBankLine",
      "reconcileBank",
      "depositBank",
      "budget",
      "approveBudget",
      "closePeriod",
      "supplierReturn",
      "extractReceipt",
      "leave",
    ],
  },
  HR: {
    views: ["leaves", "penalties"],
    actions: ["employeeDoc", "leave", "reviewLeave", "penalty"],
  },
  "F&B": {
    views: ["bankrec", "budgets", "periods", "aging"],
    actions: ["leave", "supplierReturn", "extractReceipt"],
  },
};
function extendAccess(role, base, table) {
  const extra = table[role];
  if (!extra) return base;
  return {
    views: [...new Set([...base.views, ...extra.views])],
    actions: [...new Set([...base.actions, ...extra.actions])],
  };
}
function legacyAccess(modules = [], denied = []) {
  const views = [...new Set(VIEW_KEYS.filter((v) => modules.includes(v)))];
  const actions = new Set();
  for (const m of modules) for (const a of LEGACY_ACTIONS[m] || []) actions.add(a);
  for (const d of denied) actions.delete(d);
  return {
    views,
    actions: [...actions].filter((a) => ACTION_KEYS.includes(a) && !ADMIN_ONLY.has(a)),
  };
}
const ACCESS_EXTENSIONS_V8 = {
  "F&B": { views: [], actions: ["approveRequest"] },
};
function defaultAccess(role) {
  if (role === "Stock")
    return { views: ["stock"], actions: ["transfer", "confirmTransfer", "approveRequest"] };
  if (role === "SMS") return { views: [], actions: [] };
  let access = legacyAccess(roles[role] || []);
  access = extendAccess(role, access, ACCESS_EXTENSIONS_V2);
  access = extendAccess(role, access, ACCESS_EXTENSIONS_V3);
  access=extendAccess(role,access,operations.extensions);
  access = extendAccess(role, access, ACCESS_EXTENSIONS_V5);
  access = extendAccess(role, access, ACCESS_EXTENSIONS_V6);
  access = extendAccess(role, access, ACCESS_EXTENSIONS_V7);
  access = extendAccess(role, access, ACCESS_EXTENSIONS_V8);
  return access;
}
const nonPosViews = () => VIEW_KEYS.filter((v) => v !== "pos");
const PERMISSION_SCHEMA = 1;
const BUILTIN_ROLE_NAMES = new Set(Object.keys(roles));
const ROLE_PURPOSE = {
  Supervisor: "In Use damage reports and employee penalties",
  Admin: "Company dashboard, accounting, people and settings",
  "Finance & Accounting": "Finance, accounting, purchasing, wallet and reconciliation",
  "Main cashier": "Main counter point of sale and collections",
  "Butcher cashier": "Butcher counter point of sale and collections",
  Bar: "Bar station tickets and requests",
  Chef: "Kitchen station tickets",
  "Staff Kitchen": "Staff food preparation, stock and requests",
  "Staff Food": "Staff food post and meal slips",
  "F&B": "Food and beverage operations, daily audit and stock verification",
  Stock: "Stock balances, transfers and requests",
  SMS: "Bank SMS source on this phone",
  HR: "Employees, leave, penalties and payroll",
  Waiter: "Mobile inbox and service requests",
};
function validRoleName(value) {
  const label = String(value ?? "").trim().replace(/\s+/g, " ");
  check(label.length >= 2 && label.length <= 40, "Role name must be 2–40 characters");
  check(!/[<>"'`\\\u0000-\u001f]/.test(label), "Role name contains invalid characters");
  return label;
}
function normalizePermissionInput(input) {
  check(Array.isArray(input), "Permissions required");
  const unknown = input.filter((k) => !permissions.isKnown(k));
  check(!unknown.length, "Unknown permission: " + String(unknown[0]));
  const expanded = permissions.expandDependencies(input);
  const blocked = expanded.filter((k) => permissions.get(k)?.adminOnly);
  check(!blocked.length, "That permission can only be used by Admin: " + String(blocked[0]));
  const set = new Set(expanded);
  return permissions.allKeys().filter((k) => set.has(k));
}
function validateRolePlatforms(value, permissionKeys) {
  const derived = permissions.platformsForPermissions(permissionKeys);
  if (value === undefined || value === null) return derived;
  check(
    Array.isArray(value) && value.length && value.every((p) => ["windows", "android"].includes(p)),
    "Choose valid platforms",
  );
  const out = [...new Set(value)];
  if (permissionKeys.some((k) => k.startsWith("pos."))) check(out.includes("windows"), "POS permissions require Windows");
  return out;
}
function permissionMetaFor(role, extra = {}) {
  const builtin = BUILTIN_ROLE_NAMES.has(role);
  return {
    builtin,
    description: extra.description || ROLE_PURPOSE[role] || "Custom role",
    platforms: extra.platforms || permissions.BUILTIN_PLATFORMS[role] || ["windows", "android"],
    createdAt: extra.createdAt || null,
    updatedAt: extra.updatedAt || null,
    createdBy: extra.createdBy || null,
  };
}
function adminPermissions() {
  return permissions.allKeys();
}
const MERGED_ROLE_TARGETS = { Auditor: "F&B", Purchaser: "Finance & Accounting" };
function migrateMergedRoles(s) {
  const aliases = MERGED_ROLE_TARGETS;
  let changed = false;
  s.roles ||= {};
  s.rolePermissions ||= {};
  s.roleMeta ||= {};
  s.access ||= {};
  const roleKeys = (role) => {
    const saved = s.rolePermissions?.[role];
    if (Array.isArray(saved)) return permissions.expandDependencies(saved.filter((k) => permissions.isKnown(k)));
    const cur = s.access?.[role];
    if (cur) {
      let base = permissions.permissionsFromLegacy(cur.views || [], cur.actions || [], role);
      if (role === "F&B" || role === "Auditor") base = [...base, ...(permissions.BUILTIN_EXTRA_PERMISSIONS["F&B"] || [])];
      return permissions.expandDependencies(base);
    }
    const def = defaultAccess(role);
    return permissions.permissionsFromLegacy(def.views, def.actions, role);
  };
  for (const [oldRole, target] of Object.entries(aliases)) {
    if (!Object.hasOwn(s.roles, oldRole)) continue;
    changed = true;
    s.roles[target] ||= Array.isArray(roles[target]) ? [...roles[target]] : [];
    s.roles[target] = [...new Set([...(s.roles[target] || []), ...(s.roles[oldRole] || [])])];
    const mergedKeys = permissions.expandDependencies([...new Set([...roleKeys(target), ...roleKeys(oldRole)])]);
    s.rolePermissions[target] = mergedKeys;
    s.roleMeta[target] = {
      ...(s.roleMeta[target] || {}),
      ...(s.roleMeta[oldRole] || {}),
      builtin: true,
      description: ROLE_PURPOSE[target],
      platforms: ["windows", "android"],
    };
    s.access[target] = permissions.deriveLegacyPermissions(mergedKeys);
    delete s.roles[oldRole];
    delete s.rolePermissions[oldRole];
    delete s.roleMeta[oldRole];
    delete s.access[oldRole];
  }
  for (const u of s.users || []) {
    const hadRoles = Array.isArray(u.roles) && u.roles.length;
    const originalList = hadRoles ? u.roles : u.role ? [u.role] : [];
    const mapped = [...new Set(originalList.map((r) => aliases[r] || r))];
    if (u.role && aliases[u.role]) {
      u.role = aliases[u.role];
      changed = true;
    }
    if (hadRoles) {
      if (u.role && !mapped.includes(u.role)) mapped.unshift(u.role);
      if (mapped.length !== u.roles.length || mapped.some((r, i) => r !== u.roles[i])) {
        u.roles = mapped;
        changed = true;
      }
    }
  }
  for (const alert of s.ops?.alerts || []) {
    if (Array.isArray(alert.who)) {
      const next = [...new Set(alert.who.map((r) => aliases[r] || r))];
      if (next.join("|") !== alert.who.join("|")) {
        alert.who = next;
        changed = true;
      }
    }
    if (alert.forRole && aliases[alert.forRole]) {
      alert.forRole = aliases[alert.forRole];
      changed = true;
    }
  }
  if (changed || s.roleMergeVersion !== 1) s.roleMergeVersion = 1;
  return changed;
}
function normalizeAccess(s) {
  s.access ||= {};
  s.roles ||= {};
  s.rolePermissions ||= {};
  s.roleMeta ||= {};
  migrateMergedRoles(s);
  s.roles.Supervisor ??= [];
  const from = s.accessSchema || 1;
  const migrating = !s.permissionSchema;
  for (const role of Object.keys(s.roles)) {
    if (role === "Admin") {
      s.rolePermissions[role] = adminPermissions();
      s.access[role] = { views: nonPosViews(), actions: [...ACTION_KEYS] };
      s.roleMeta[role] = permissionMetaFor(role, { ...s.roleMeta[role], builtin: true, platforms: ["windows", "android"] });
      continue;
    }
    let cur = s.access[role];
    if (!cur || !Array.isArray(cur.views) || !Array.isArray(cur.actions)) {
      cur = defaultAccess(role);
    } else {
      if (from < 2) cur = extendAccess(role, cur, ACCESS_EXTENSIONS_V2);
      if (from < 3) cur = extendAccess(role, cur, ACCESS_EXTENSIONS_V3);
      if (from < 4) cur = extendAccess(role, cur, operations.extensions);
      if (from < 5) cur = extendAccess(role, cur, ACCESS_EXTENSIONS_V5);
      if (from < 6) cur = extendAccess(role, cur, ACCESS_EXTENSIONS_V6);
      if (!s.attendanceAccessMigrated) cur = extendAccess(role, cur, ACCESS_EXTENSIONS_V7);
    }
    // POS belongs to roles explicitly allowed to use the Point of Sale.
    // Built-in compatibility keeps POS off non-cashier roles until new
    // permission-based custom roles explicitly receive pos permissions.
    if (BUILTIN_ROLE_NAMES.has(role) && !role.endsWith("cashier"))
      cur = { ...cur, views: cur.views.filter((v) => v !== "pos") };
    let keys = s.rolePermissions[role];
    if (!Array.isArray(keys)) {
      keys = permissions.permissionsFromLegacy(cur.views, cur.actions, role);
    } else {
      keys = permissions.expandDependencies(keys.filter((k) => permissions.isKnown(k)));
      if (!keys.length && migrating && cur.views.length === 0 && cur.actions.length === 0) keys = [];
    }
    if (!s.workPtSchema) {
      const extra = {
        "F&B": ["pt_costs.approve"],
        "Finance & Accounting": ["pt_costs.cost.record", "pt_costs.reverse", "pt_costs.materials.manage", "pt_costs.purchase.record", "pt_costs.categories.manage", "employees.categories.manage", "employees.work.manage"],
        HR: ["employees.categories.manage", "employees.work.manage"],
      }[role] || [];
      keys = permissions.expandDependencies([...new Set([...keys, ...extra.filter((k) => permissions.isKnown(k))])]);
    }
    if(role==="Stock" && !keys.includes("buy_requests.view")) keys.push("buy_requests.view");
    keys = permissions.restrictRoleKeys(role, keys);
    // Keep legacy views/actions exact so existing clients and tests retain
    // their saved role capabilities.
    const derived = permissions.deriveLegacyPermissions(keys);
    s.rolePermissions[role] = keys;
    s.access[role] = { views: derived.views, actions: derived.actions };
    const existingMeta = s.roleMeta[role] || {};
    s.roleMeta[role] = permissionMetaFor(role, {
      ...existingMeta,
      builtin: BUILTIN_ROLE_NAMES.has(role),
      platforms: existingMeta.platforms || permissions.BUILTIN_PLATFORMS[role] || ["windows", "android"],
    });
  }
  // Remove stale role metadata and permission lists.
  for (const map of [s.access, s.rolePermissions, s.roleMeta])
    for (const role of Object.keys(map))
      if (!Object.hasOwn(s.roles, role)) delete map[role];
  s.accessSchema = ACCESS_SCHEMA;
  s.permissionSchema = PERMISSION_SCHEMA;
  s.workPtSchema = 1;
  s.attendanceAccessMigrated = true;
  return s.access;
}
function accessOf(s, role) {
  const all = normalizeAccess(s);
  if (role === "Admin")
    return {
      views: nonPosViews(),
      actions: [...ACTION_KEYS],
      permissions: adminPermissions(),
      traits: permissions.traitsFor(adminPermissions(), role),
      platforms: ["windows", "android"],
    };
  const legacy = all[role];
  if (!legacy) return { views: [], actions: [], permissions: [], traits: {}, platforms: [] };
  const keys = s.rolePermissions?.[role] || [];
  return {
    views: role==="Stock"?legacy.views.filter(x=>x!=="request"):legacy.views,
    actions: role==="Stock"?legacy.actions.filter(x=>x!=="request"):legacy.actions,
    permissions: role==="Stock"?keys.filter(x=>!["inventory.request.view","inventory.request.create"].includes(x)):keys,
    traits: permissions.traitsFor(keys, role),
    platforms: s.roleMeta?.[role]?.platforms || ["windows", "android"],
  };
}
// Kept for clients that still read the old module-permission list.
function legacyTokens(access) {
  const tokens = new Set();
  for (const v of access.views)
    if (
      [
        "overview",
        "pos",
        "sales",
        "funds",
        "bank",
        "tickets",
        "refund",
        "close",
        "stock",
        "request",
        "purchases",
        "ledger",
        "journal",
        "reports",
        "employees",
        "attendance",
        "payroll",
        "audit",
      ].includes(v)
    )
      tokens.add(v);
  for (const [module, actions] of Object.entries(LEGACY_ACTIONS))
    if (actions.some((a) => access.actions.includes(a))) tokens.add(module);
  return [...tokens];
}
const day = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
const STOCK_ACCOUNTS = { Store: 1080, Bar: 1081, Kitchen: 1082, Butcher: 1083, StaffKitchen: 1084 };
const stockAccount = (store, state) => stations.accountFor(state, store) || STOCK_ACCOUNTS[store] || 1080;
const dateLocked = (s, date) =>
  (s.closed || []).includes(date) ||
  (s.periods || []).some(
    (p) => p.status === "Closed" && date >= p.start && date <= p.end,
  );
const eachDate = (start, end) => {
  const out = [];
  let t = Date.parse(start + "T00:00:00Z");
  const last = Date.parse(end + "T00:00:00Z");
  while (t <= last && out.length < 1000) {
    out.push(new Date(t).toISOString().slice(0, 10));
    t += 86400000;
  }
  return out;
};
function stockLinesByStore(rows, state) {
  const totals = {};
  for (const row of rows) {
    const acct = stockAccount(row.store, state);
    totals[acct] = (totals[acct] || 0) + row.value;
  }
  return Object.entries(totals)
    .filter(([, value]) => value !== 0)
    .map(([acct, value]) => [+acct, value]);
}
function check(v, msg = "Invalid value") {
  if (!v) throw Error(msg);
}
function money(v, zero = false) {
  check(
    /^\d{1,10}(\.\d{1,2})?$/.test(String(v)),
    "Use a positive ETB amount with up to two decimals",
  );
  const n = Math.round(Number(v) * 100);
  check(zero || n > 0, "Amount must be positive");
  return n;
}
function qty(v) {
  check(
    /^\d{1,7}(\.\d{1,3})?$/.test(String(v)) && +v > 0,
    "Enter a positive quantity (up to 3 decimals)",
  );
  return Math.round(+v * 1000);
}
function setStockLimits(s, material, limits, admin) {
  if (limits === undefined) return;
  check(admin, "Administrator required");
  check(limits && typeof limits.stores === "object" && limits.stores && !Array.isArray(limits.stores), "Check stock minimums");
  const locations = inventory.locationsOf(s);
  const parse = value => {
    const text = String(value ?? "").trim();
    if (!text) return null;
    return /^0{1,7}([.]0{1,3})?$/.test(text) ? 0 : qtyFor(material, text);
  };
  const total = parse(limits.total);
  const stores = Object.fromEntries(Object.entries(limits.stores).map(([store, value]) => {
    check(locations.includes(store), "Choose a valid inventory location");
    return [store, parse(value)];
  }).filter(([, value]) => value !== null));
  // A full edit replaces legacy per-line minimums, including cleared inputs.
  for (const line of s.stock)
    if (line.materialId === material.materialId) delete line.minimum;
  if (total === null && !Object.keys(stores).length) delete material.stockLimits;
  else material.stockLimits = { total, stores };
}
function qtyFor(item, v) {
  if (item && item.allowDecimal === false)
    check(
      /^\d{1,7}$/.test(String(v)) && +v > 0,
      "Enter a whole number for " + item.name,
    );
  return qty(v);
}
function name(v) {
  check(
    typeof v === "string" && v.trim() && v.length < 160,
    "Enter a name or reason",
  );
  return v.trim();
}
const milli = (n) => Math.round(Number(n) * 1000);
function saleReturnedMilli(s, saleId, line) {
  let total = 0;
  const sale = s.sales.find((x) => x.id === saleId);
  for (const r of s.returns || []) {
    if (r.sale !== saleId || ["Cancelled", "Rejected"].includes(r.state)) continue;
    if (Array.isArray(r.lines)) {
      for (const l of r.lines)
        if (l.product === line.product) total += milli(l.n);
    } else {
      // Returns recorded before item-level returns existed covered the whole order.
      for (const sl of sale?.lines || [])
        if (sl.product === line.product) total += milli(sl.n);
    }
  }
  return total;
}
function saleGross(sale) {
  return (
    sale.total ||
    sale.lines.reduce(
      (n, l) => n + (l.amount ?? Math.round(l.price * l.n)),
      0,
    )
  );
}
const hash = (pw, salt) => scryptSync(pw, salt, 32);
function credential(pw) {
  check(
    typeof pw === "string" && pw.length >= 4,
    "Use at least 4 characters",
  );
  let salt = randomBytes(16).toString("hex");
  return { salt, hash: hash(pw, salt).toString("hex") };
}
function matches(u, pw) {
  return (
    !!u &&
    u.active &&
    timingSafeEqual(Buffer.from(u.hash, "hex"), hash(String(pw), u.salt))
  );
}
// The Android caller commits the entire draft and command queue together in
// the private Android cache. Discard the draft if validation or persistence fails.
function create(file, draft = null) {
  const business=require('./business'),dailySales=require('./daily-sales');
  const day=()=>business.dateAt(Date.now(),loadCutoff());
  function loadCutoff(){
    if(draft)return draft.state.dailyConfig?.cutoff??6;
    const row=db.prepare("select json_extract(body,'$.dailyConfig.cutoff') as cutoff,json_extract(body,'$.dailyConfig.pendingCutoff.at') as pending from snapshots where id=1").get();
    return row?.pending&&row.pending<=Date.now()?6:row?.cutoff??6
  }
  const db = draft ? null : new DatabaseSync(file);
  // Set the busy handler before WAL/schema creation. If two processes open the
  // same database at startup, journal_mode=WAL can briefly need an exclusive lock.
  db?.exec("pragma busy_timeout=15000");
  db?.exec("pragma journal_mode=WAL");
  db?.exec(
    "create table if not exists snapshots (id integer primary key, body text); create table if not exists commands(id text primary key, actor text, version integer); create table if not exists sessions(token text primary key, user text, platform text, role text, expires integer); create index if not exists sessions_user on sessions(user); create table if not exists change_events(id integer primary key autoincrement, at integer);",
  );
  db?.exec("CREATE TABLE IF NOT EXISTS meal_exceptions(time TEXT, date TEXT, actor TEXT, target INTEGER, detail TEXT)");
  const changeSeq = () => db.prepare("select coalesce(max(id),0) as seq from change_events").get().seq;
  const notifyChange = () => db.prepare("insert into change_events(at) values(?)").run(Date.now());
  db?.prepare(
    "update sessions set role = case role when 'Auditor' then 'F&B' when 'Purchaser' then 'Finance & Accounting' else role end where role in ('Auditor','Purchaser')",
  ).run();
  const sessions = {
    put(token, user, platform, role, expires) {
      db.prepare("delete from sessions where expires<=?").run(Math.floor(Date.now() / 1000));
      db.prepare("insert or replace into sessions(token,user,platform,role,expires) values(?,?,?,?,?)").run(token, user, platform, role, expires);
    },
    get(token) {
      const row = db.prepare("select token,user,platform,role,expires from sessions where token=?").get(token);
      return row ? { ...row } : null;
    },
    delete(token) {
      db.prepare("delete from sessions where token=?").run(token);
    },
    setRole(token, role) {
      db.prepare("update sessions set role=? where token=?").run(role, token);
    },
    userTokens(user) {
      return db.prepare("select token from sessions where user=?").all(user).map((row) => row.token);
    },
    deleteUser(user) {
      db.prepare("delete from sessions where user=?").run(user);
    },
  };
  const upgrading=file!==":memory:" && !!db.prepare("select 1 from snapshots where id=1 and (json_extract(body,'$.allowancePlans') is null or (json_extract(body,'$.productRulesVersion') is null and json_extract(body,'$.baseline') is null) or json_extract(body,'$.inventoryVersion') is null or json_extract(body,'$.collectionsVersion') is null or json_extract(body,'$.pt') is null or (json_extract(body,'$.ops') is null and json_extract(body,'$.opsReplica') is null))").get();
  if (upgrading) {
    if(db.prepare("select 1 from sqlite_master where type='table' and name='outbox'").get()&&db.prepare("select 1 from outbox limit 1").get())throw Error("Synchronize outstanding receipts before migrating allowances");
    db.prepare("VACUUM INTO ?").run(file+".before-inventory-"+Date.now()+".sqlite");
  }
  const receipts=draft ? {
    summary:date=>draft.state.invoiceTotals?.[date]||{amount:0,count:0,pending:true},
    totals:()=>Object.keys(draft.state.invoiceTotals||{}).map(day=>({day}))
  } : require("./receipts")(db);
  function load() {
    if(draft)return draft.cloneState ? draft.cloneState() : structuredClone(draft.state);
    const state = JSON.parse(
      db.prepare("select body from snapshots where id=1").get()?.body || "null",
    );
    if (state && !state.categories) {
      state.categories = [];
      for (const product of state.products) {
        const label = product.category?.trim() || "Uncategorized";
        let group = state.categories.find(
          (g) => g.name.toLowerCase() === label.toLowerCase(),
        );
        if (!group) {
          group = {
            id: state.categories.length + 1,
            name: label,
            position: state.categories.length + 1,
            scope: "Both",
            color: ["blue", "green", "coral", "gold"][
              state.categories.length % 4
            ],
            active: true,
          };
          state.categories.push(group);
        }
        product.categoryId = group.id;
        product.category = group.name;
      }
    }
    if (state) {
      const roleMergeMigrated = !state.roleMergeVersion;
      let menuMigrated = false;
      if (state.menuCategoryVersion !== 1) {
        state.settings ||= {};
        if (!["product", "separate"].includes(state.settings.menuCategoryMode))
          state.settings.menuCategoryMode = "product";
        state.menuCategories ||= [];
        for (const product of state.products || [])
          if (product.menuCategoryId === undefined) product.menuCategoryId = null;
        state.menuCategoryVersion = 1;
        menuMigrated = true;
      }
      for (const k of [
        "customers",
        "suppliers",
        "orders",
        "counts",
        "imports",
        "loans",
        "returns",
        "requests",
        "stockTransfers",
        "payroll",
        "attendance",
        "funds",
        "proofs",
        "purchases",
        "audit",
        "bankAccounts",
        "bankLines",
        "budgets",
        "periods",
        "leaves",
        "penalties",
        "supplierReturns",
        "extractions",
      ])
        state[k] ||= [];
      for (const purchase of state.purchases || []) {
        purchase.documents ||= [];
        purchase.edits ||= [];
        if (!Array.isArray(purchase.payments)) purchase.payments = purchase.payment && typeof purchase.payment === "object" ? [{ ...purchase.payment, amount: Number(purchase.payment.amount ?? purchase.payment.actual ?? 0) }] : [];
        purchase.paidAmount = purchase.payments.reduce((n, p) => n + (Number(p?.amount ?? p?.actual) || 0), 0);
        purchase.balanceDue = Math.max(0, (purchase.net || 0) + (purchase.vat || 0) - purchase.paidAmount);
      }
      for (const supplier of state.suppliers || []) {
        if (!Array.isArray(supplier.bankAccounts)) supplier.bankAccounts = [];
      }
      state.financeVersion ||= 1;
      for (const person of state.people || []) {
        person.documents ||= [];
        person.leaveDays ??= 0;
        person.pensionable ??= true;
        person.code ||= "EMP-" + String(person.id).padStart(4, "0");
      }
      state.mapping ||= {};
      state.accounts ||= {};
      for (const [code, label] of Object.entries(accounts))
        if (!state.accounts[code]) state.accounts[code] = label;
      const staffFoodVersion = state.staffFoodVersion || 0;
      if (staffFoodVersion < 2 && Array.isArray(state.rolePermissions?.["Staff Kitchen"]))
        state.rolePermissions["Staff Kitchen"] = state.rolePermissions["Staff Kitchen"].filter((k) => k !== "staff_food.post");
      state.staffFoodVersion = 2;
      stations.migrate(state);
      const categoryMigrated = categoryVisibility.init(state);
      const stockWorkspaceMigrated = stockOps.migrate(state);
      const workPtMigrated = !state.workPtSchema;
      normalizeAccess(state);
      inventory.migrate(state,accessOf);
      let tableKeysMissing = false;
      const seenTableKeys = new Set();
      for (const table of state.tables || []) {
        if (!menu.validKey(table.publicKey) || seenTableKeys.has(table.publicKey)) {
          tableKeysMissing = true;
          break;
        }
        seenTableKeys.add(table.publicKey);
      }
      collections.init(state);operations.init(state);pt.init(state);workSchedule.init(state);require('./meals').init(state);
      units.init(state);fifo.init(state);delivery.init(state);attendance.init(state);staffFood.init(state);
      require('./work-schedule').init(state);
      if(state.dailyConfig?.pendingCutoff?.at<=Date.now()){state.dailyConfig.cutoff=state.dailyConfig.pendingCutoff.value;delete state.dailyConfig.pendingCutoff}
      if(state.dailyConfig)business.open(state,business.dateAt(Date.now(),state.dailyConfig.cutoff));
      const cashMigrated = state.dailyConfig
        ? dailySales.migrateCash(state, business.dateAt(Date.now(), state.dailyConfig.cutoff))
        : false;
      const allowanceMigrated = dailySales.migrate(state);
      // Persist migrated table QR keys immediately so two reads never return different keys.
      const migrated=productsV2.migrate(state);
      const stationMigrated=stations.migrate(state);
      const staffFoodMigrated = staffFoodVersion < 2;
      staffFood.init(state);
      if (staffFoodMigrated) state.staffFoodVersion = 2;
      if (roleMergeMigrated) state.roleMergeVersion = 1;
      if(migrated && upgrading) state.version++;
      if (migrated || stationMigrated || staffFoodMigrated || categoryMigrated || stockWorkspaceMigrated || tableKeysMissing || cashMigrated || allowanceMigrated || menuMigrated || roleMergeMigrated || workPtMigrated) save(state);
    }
    return state;
  }
  function save(s) {
    if(draft){draft.state=s;return;}
    db.prepare("insert or replace into snapshots values(1,?)").run(
      JSON.stringify(s),
    );
  }
  // Store the migrated snapshot only after a successful SQLite backup.
  if(upgrading) save(load());
  function setup(user, pw, demo) {
    check(!load(), "Already configured");
    let s = {
      inventoryVersion: 1,
      menuCategoryVersion: 1,
      menuCategories: [],
      version: 1,
      accounts: { ...accounts },
      roles: structuredClone(roles),
      users: [
        { user: name(user), ...credential(pw), active: true, role: "Admin" },
      ],
      settings: {
        company: "Sheger Gebeta",
        invoice: "VAT Invoice",
        other: "Non-invoice",
        vat: "15",
        cap: 5,
        daily: 20,
        offlineHours: 24,
        menuCategoryMode: "product",
      },
      accessSchema: ACCESS_SCHEMA,
      permissionSchema: PERMISSION_SCHEMA,
      roleMergeVersion: 1,
      rolePermissions: Object.fromEntries(
        Object.keys(roles).map((r) => [
          r,
          r === "Admin"
            ? adminPermissions()
            : permissions.permissionsFromLegacy(defaultAccess(r).views, defaultAccess(r).actions, r),
        ]),
      ),
      roleMeta: Object.fromEntries(
        Object.keys(roles).map((r) => [r, permissionMetaFor(r, { builtin: true })]),
      ),
      access: Object.fromEntries(
        Object.keys(roles).map((r) => [
          r,
          r === "Admin"
            ? { views: nonPosViews(), actions: [...ACTION_KEYS] }
            : defaultAccess(r),
        ]),
      ),
      people: [],
      stock: [],
      products: [],
      sales: [],
      journals: [],
      moves: [],
      funds: [],
      tickets: [],
      purchases: [],
      proofs: [],
      requests: [],
      stockTransfers: [],
      returns: [],
      attendance: [],
      payroll: [],
      customers: [],
      suppliers: [],
      orders: [],
      loans: [],
      counts: [],
      imports: [],
      bankAccounts: [],
      bankLines: [],
      budgets: [],
      periods: [],
      leaves: [],
      penalties: [],
      supplierReturns: [],
      extractions: [],
      mapping: {},
      closed: [],
      audit: [],
      demo: !!demo,
      categoryVisibility: { version: 1, hidden: {} },
      stations: stations.builtins(),
      wastageRecords: [],
      priceHistory: [],
      staffFoodProducts: [],
      staffFoodServes: [],
      staffFoodLimits: [],
    };
    stations.migrate(s);
    s.stationStockVersion = 1;
    staffFood.init(s);
    if (demo) {
      s.people.push(
        {
          id: 1,
          name: "Hana Bekele",
          role: "Waiter",
          cash: 1000000,
          salary: 1000000,
          meal: 15000,
          active: true,
        },
        {
          id: 2,
          name: "Daniel Tadesse",
          role: "Chef",
          cash: 0,
          salary: 1400000,
          meal: 20000,
          active: true,
        },
      );
      s.stock = [
        ["Beer", "Bar", "bottle", 120, 6500],
        ["Beef", "Butcher", "kg", 40, 85000],
        ["Onion", "Kitchen", "kg", 20, 8000],
        ["Cooking oil", "Kitchen", "L", 10, 14000],
        ["Beer", "Store", "bottle", 240, 6500],
        ["Sparkling water", "Bar", "bottle", 48, 3000],
        ["Cola", "Bar", "bottle", 48, 3500],
        ["Water 500 ml", "Bar", "bottle", 72, 1500],
        ["Coffee", "Bar", "g", 3000, 120],
        ["Tea", "Bar", "g", 1200, 80],
        ["Chicken", "Kitchen", "kg", 15, 49000],
        ["Injera", "Kitchen", "piece", 100, 2000],
        ["Lentils", "Kitchen", "kg", 20, 15000],
        ["Bread", "Kitchen", "piece", 60, 1200],
      ].map(([name, store, unit, q, cost], i) => ({
        id: i + 1,
        name,
        store,
        unit,
        q: q * 1000,
        cost,
        buyingPrice: cost,
        buyingUnit: unit,
      }));
      units.init(s);
      fifo.init(s);
      delivery.init(s);
      s.products = [
        ["Draft beer", "Beverages", "Main", "Bar", 120, [[1, 1000]]],
        [
          "Tibs",
          "Food",
          "Main",
          "Kitchen",
          500,
          [
            [3, 150],
            [4, 25],
          ],
        ],
        [
          "Beef tibs",
          "Meat",
          "Butcher",
          "Butcher",
          650,
          [
            [2, 250],
            [3, 40],
            [4, 15],
          ],
        ],
        ["Beef by weight", "Meat", "Butcher", "Butcher", 1400, [[2, 1000]]],
        ["Sparkling water", "Soft drinks", "Main", "Bar", 60, [[6, 1000]]],
        ["Cola", "Soft drinks", "Main", "Bar", 75, [[7, 1000]]],
        ["Water 500 ml", "Soft drinks", "Main", "Bar", 40, [[8, 1000]]],
        ["Coffee", "Hot drinks", "Main", "Bar", 55, [[9, 10000]]],
        ["Tea", "Hot drinks", "Main", "Bar", 35, [[10, 4000]]],
        [
          "Chicken tibs",
          "Food",
          "Main",
          "Kitchen",
          470,
          [
            [11, 250],
            [3, 50],
            [4, 20],
          ],
        ],
        [
          "Misir wot",
          "Food",
          "Main",
          "Kitchen",
          220,
          [
            [13, 120],
            [3, 60],
            [4, 20],
          ],
        ],
        ["Injera", "Sides", "Main", "Kitchen", 45, [[12, 1000]]],
        ["Bread", "Sides", "Main", "Kitchen", 25, [[14, 1000]]],
        [
          "Kitfo",
          "Meat",
          "Butcher",
          "Butcher",
          550,
          [
            [2, 250],
            [4, 10],
          ],
        ],
        [
          "Gored gored",
          "Meat",
          "Butcher",
          "Butcher",
          580,
          [
            [2, 300],
            [3, 30],
          ],
        ],
      ].map(([name, category, terminal, station, price, recipe], i) => ({
        id: i + 1,
        name,
        category,
        sku: "P-" + String(i + 1).padStart(4, "0"),
        unit: i === 3 ? "kg" : "piece",
        favorite: [0, 1, 3, 5, 6].includes(i),
        terminal,
        station,
        price: price * 100,
        recipe,
        active: true,
      }));
      const stockByStore = {};
      let stock = 0;
      for (const i of s.stock) {
        const value = Math.round((i.cost * i.q) / 1000);
        stock += value;
        stockByStore[i.store] = (stockByStore[i.store] || 0) + value;
      }
      post(s, user, day(), "Opening balances", [
        [1000, 5000000],
        [1030, 1000000],
        ...stockLinesByStore(
          Object.entries(stockByStore).map(([store, value]) => ({ store, value })),
        ),
        [3000, -6000000 - stock],
      ]);
    }
    units.init(s);
    fifo.init(s);
    delivery.init(s);
    pt.init(s);
    attendance.init(s);
    staffFood.init(s);
    s.staffFoodVersion = 2;
    save(s);
  }
  function post(s, actor, date, memo, lines, extra = {}) {
    lines = lines.filter((l) => l[1] !== 0);
    check(!dateLocked(s, date), "Business day locked");
    check(
      lines.length > 1 &&
        lines.every(([a, n]) => s.accounts[a] && Number.isSafeInteger(n)) &&
        lines.reduce((v, l) => v + l[1], 0) === 0,
      "Unbalanced or invalid journal",
    );
    let j = {
      id: s.journals.length + 1,
      date,
      memo,
      lines,
      actor,
      state: "Posted",
      ...(extra.manual ? { requestedAt: new Date().toISOString() } : {}),
      ...extra,
    };
    s.journals.push(j);
    return j;
  }
  db?.exec(
    "create table if not exists outbox(sequence integer primary key autoincrement, event text unique, actor text, body text)",
  );
  db?.exec(
    "create table if not exists menu_assets(hash text primary key, mime text, bytes blob, width integer, height integer, size integer, created_at text)",
  );
  const files=draft ? {} : require("./purchase-reader").storage(db,load);
  function queue() {
    return db.prepare("select * from outbox order by sequence").all();
  }
  function run(user, c, enqueue = false, verified = null, role = null, extracted = null, options = {}) {
    const originalCommand=c;
    if(c.action==="collect" && c.grouped && !c.provider && Array.isArray(c.transfers) && !c.transfers.length && verified==null)verified=[];
    db?.exec("BEGIN IMMEDIATE");
    try {
      let s = load(),
        u = s.users.find((x) => x.user === user && x.active);
      check(u, "Sign in again");
      if(role){check((u.roles||[u.role]).includes(role),"Role access revoked");u={...u,role}}
      check(
        typeof c.key === "string" && c.key.length >= 12,
        "Missing request ID",
      );
      const paymentReview = options.androidPayment && !enqueue && !draft &&
        c.action==="purchase" && c.purchaseVersion===3 && c.op==="review" &&
        c.decision==="approve" && c.slipId && (s.purchaseReviews||[]).find(q=>q.id===+c.reviewId);
      if(options.androidPayment){
        check(paymentReview?.workflow===1 && paymentReview.kind==="Purchase" &&
          paymentReview.revision===c.revision && paymentReview.amount===c.expectedAmount,
          "Purchase changed. Refresh the inbox.");
      }
      let prev = db?.prepare("select * from commands where id=?").get(c.key);
      if (prev) {
        check(prev.actor === user);
        if(paymentReview)check(paymentReview.paymentCommandKey===c.key,"Duplicate payment identifier");
        if(c.action==="employeeSale")check(s.sales.some(x=>x.eventKey===c.key&&x.mealInfo&&x.employee===+c.employee&&x.terminal===c.terminal),"Duplicate checkout identifier");
        db.exec("COMMIT");
        return paymentReview ? s : undefined;
      }
      // Add and edit share the user command. Only a still-unused name can
      // proceed from an older form. BEGIN IMMEDIATE keeps that check atomic.
      const freshAccount = c.action === "user" && (!c.op || c.op==="create") && u.role === "Admin" &&
        Number.isSafeInteger(c.version) && c.version > 0 && c.version < s.version &&
        typeof c.newPassword === "string" && c.newPassword.length > 0 &&
        !s.users.some(x => x.user === name(c.user));
      // A new receipt appends a pending review, never an approval or edit.
      // Validate its evidence, supplier, prices and duplicates against the
      // snapshot loaded inside BEGIN IMMEDIATE, even after unrelated writes.
      const newReceipt = options.androidReceipt === true && !enqueue && !draft &&
        c.action === "purchase" && c.op === "record" && c.purchaseVersion === 3 &&
        c.evidenceVersion === 2 && c.invoiceId && !c.returnId && !c.reviewId &&
        ["Invoice","Non-invoice","Without invoice"].includes(c.invoice) &&
        Number.isSafeInteger(c.version) && c.version > 0 && c.version < s.version;
      check(
        s.version === c.version || freshAccount || newReceipt ||
          (paymentReview && Number.isSafeInteger(c.version) && c.version>0 && c.version<s.version),
        "Another user changed the records. Refresh and review before saving.",
      );
      const admin = u.role === "Admin",
        cashierQueue = !!enqueue && String(u.role || "").endsWith("cashier"),
        access = accessOf(s, u.role),
        canAct = (a) => admin || access.actions.includes(a),
        canPerm = (k) => admin || (access.permissions || []).includes(k),
        requirePerm = (k) => check(canPerm(k), "Permission denied: " + (permissions.get(k)?.label || k) + " (" + k + ")"),
        need = () => {};
      if(u.role==="Supervisor")check(c.action==="fixedAsset" ||
        (c.action==="dailySales" && c.op==="recordLoss" && c.kind==="stock" && ["Cash","Penalty"].includes(c.decision)),"Permission denied");
      const capability=c.action==="transfer"&&["receive","reject","cancel"].includes(c.op)?"confirmTransfer":({cashierDamage:"refund",specialSale:'sale',matchSpecial:'settle',employeeSale:'sale',collect:"settle",declarePayment:"settle",moveVisit:"settle",closeVisit:"settle",openDay:"close",assignVisit:"settle",replenish:"replace",materialUpdate:"stock"})[c.action]||c.action;
      const stockRequest=u.role==="Stock" && canPerm("buy_requests.view") && c.action==="purchase" &&
        c.op==="record" && c.purchaseVersion===3 && c.evidenceVersion===2 && c.invoice==="Pending documents";
      check(stockRequest||c.action==="foodBatch"||c.action==="dailySales"||c.action==="operations"||canAct(capability) ||
        (c.action==="fixedAsset" && c.op==="confirmCash" && u.role==="Main cashier"), "Permission denied: " + (ACTION_DEFS[c.action] || c.action));
      // A review records a new decision, even when an older client sends the request date.
      const decisionOnly = admin && (
        ["approveOrder","approveBudget","reviewLeave","approvePenalty","wastageApprove"].includes(c.action) ||
        (c.action === "reviewSpecial" && c.decision === "Approved")
      );
      const d = decisionOnly || (c.action==="purchase" && c.op==="review") || c.action === "reviewSpecial" ? day() : c.date || day();
      check(
        /^\d{4}-\d\d-\d\d$/.test(d) &&
          new Date(d).toISOString().startsWith(d) &&
          d <= day(),
        "Invalid or future business date",
      );
      check(
        decisionOnly || !dateLocked(s, d) || (c.action==="operations"&&/^invoice(Upload|Map|Confirm|Exception|Approve|Reject)$/.test(c.op)) ||
          ["reopen", "closePeriod", "reopenPeriod"].includes(c.action) ||
          d===day()&&(["user","role","backup","restoreBackup","settings"].includes(c.action)||c.action==="operations"&&["read","late","settings","archiveMeals","archiveReceipt","archiveSubmit","archiveConfirm"].includes(c.op)),
        "Day or accounting period is locked. Request reopening.",
      );
      const find = (a, id) => {
        let r = a.find((x) => x.id === +id);
        check(r, "Record missing");
        return r;
      };
      const add = (a, fields) => {
        let r = { id: a===s.moves?(a.at(-1)?.id||0)+1:a.length+1, date: d, actor: user, ...fields };
        if([s.orders,s.journals,s.payroll,s.penalties,s.leaves,s.requests,s.ops?.reports,s.ops?.transfers,s.ops?.handovers,s.ops?.differences].includes(a))r.requestRole=u.role;
        if (r.requestRole || a === s.budgets || a === s.purchaseReviews)
          r.requestedAt ??= new Date().toISOString();
        a.push(r);
        return r;
      };
      const takeSupplier = (input) => {
        const blank = {
          tin: "",
          phone: "",
          email: "",
          termsDays: 0,
          address: "",
          category: "",
          notes: "",
          active: true,
        };
        if (
          input.supplierId === "unknown" ||
          String(input.supplier || "")
            .trim()
            .toLowerCase() === "unknown"
        ) {
          let rec = s.suppliers.find((x) => x.name.toLowerCase() === "unknown");
          if (!rec) rec = add(s.suppliers, { ...blank, name: "Unknown" });
          check(rec.active, "Supplier is inactive");
          return rec;
        }
        if (input.supplierChoice === "new" || input.newSupplier) {
          check(u.role!=="F&B" || flow?.post?.evidenceVersion===2,"Select a registered supplier");
          const label = name(input.supplier || input.newSupplier);
          const tin = String(input.tin || "").trim();
          check(!tin || /^\d{10}$/.test(tin), "Use the ten digit supplier TIN");
          check(
            !s.suppliers.some((x) =>
              tin ? x.tin === tin : x.name.trim().toLowerCase() === label.toLowerCase(),
            ),
            "Supplier with this TIN or name already exists",
          );
          const accounts=Array.isArray(input.bankAccounts)?input.bankAccounts.map(a=>{
            const bank=name(a.bank),number=String(a.number||"").replace(/[ -]/g,"");
            check(bank.length<=80&&/^\+?\d{4,32}$/.test(number),"Check account or wallet number");
            const holderName=String(a.holderName||a.accountHolder||a.holder||"").trim().slice(0,160);
            check(holderName,"Enter the bank account holder name");
            return {bank,number,holderName};
          }):[];
          const morInfo=input.mor&&typeof input.mor==="object"?input.mor:null;
          const printed=String(input.supplierPrinted||"").trim().slice(0,160);
          return add(s.suppliers, {
            ...blank,
            name: label,
            tin,
            category:supplierCategories.selected(s,input.supplierCategory),
            address:String(input.address||"").trim().slice(0,240),
            phone: String(input.phone || "").trim().slice(0, 40),
            bankAccounts:accounts,
            ...(morInfo?{mor:morInfo,morName:morInfo.name||"",morStatus:morInfo.status||"unverified",morVerifiedAt:morInfo.status==="verified"?morInfo.fetchedAt||null:null}:{}),
            ...(printed&&printed.toLowerCase()!==label.toLowerCase()?{aliases:[printed]}:{}),
          });
        }
        if (input.supplierId) {
          const rec = find(s.suppliers, input.supplierId);
          check(rec.active, "Supplier is inactive");
          return rec;
        }
        const label = name(input.supplier);
        const tin = String(input.tin || "").trim();
        check(!tin || /^\d{10}$/.test(tin), "Use the ten digit supplier TIN");
        let rec = s.suppliers.find((x) =>
          tin ? x.tin === tin : x.name.trim().toLowerCase() === label.toLowerCase(),
        );
        if (rec) {
          check(rec.active, "Supplier is inactive");
          return rec;
        }
        check(u.role!=="F&B","Select a registered supplier");
        return add(s.suppliers, { ...blank, name: label, tin, auto: true });
      };
      const journal = (m, l, opts) => post(s, user, d, m, l, opts);
      const purchaseRef = (invoice, ref) => {
        check(["Invoice", "Non-invoice"].includes(invoice), "Choose Invoice or Non-invoice");
        if (invoice === "Invoice") return name(ref);
        let n = 1;
        const used = new Set((s.purchases || []).map((x) => x.ref));
        while (used.has("NI-" + String(n).padStart(4, "0"))) n++;
        return "NI-" + String(n).padStart(4, "0");
      };
      const lineAmount = (row) => money(row.amount ?? row.net ?? row.gross);
      const baseQty = (i, row) => {
        const pack = row.pack
          ? find(i.packs || [], row.pack)
          : { factor: 1000, label: row.unit || i.unit };
        const q =
          row.unit && !row.pack
            ? (qtyFor(i, row.qty), units.toBaseMilli(s, i, row.qty, row.unit))
            : (qtyFor(i, row.qty) * pack.factor) / 1000;
        check(Number.isSafeInteger(q) && q > 0, "Check pack conversion precision");
        return { q, pack };
      };
      const reservedPurchasePaymentAccounts = () =>
        new Set([
          ...Object.keys(accounts).map(Number).filter((n) => n >= 1000 && n < 2000),
          1110,
          1120,
          1130,
          1140,
          1150,
        ]);
      const ensurePurchasePaymentAccount = (supplierCredit = false) => {
        const field = supplierCredit ? "supplierCreditAccount" : "purchasePaymentAccount";
        if (s[field]) {
          const code = Number(s[field]);
          check(
              Number.isInteger(code) &&
              /^1\d{3}$/.test(String(code)) &&
              s.accounts[code] &&
              !reservedPurchasePaymentAccounts().has(code) &&
              code !== +(supplierCredit ? s.purchasePaymentAccount || 0 : s.supplierCreditAccount || 0) &&
              s.accounts[code] ===
                (supplierCredit ? "Supplier credits receivable" : "Purchase payment clearing"),
            "Purchase payment account is invalid",
          );
          return code;
        }
        const reserved = reservedPurchasePaymentAccounts();
        for (let code = 1110; code <= 1999; code++) {
          if (reserved.has(code) || s.accounts[code]) continue;
          s.accounts[code] = supplierCredit ? "Supplier credits receivable" : "Purchase payment clearing";
          s[field] = code;
          return code;
        }
        check(false, "No unused 1xxx account is available for purchase payments");
      };
      const purchasePaymentAccountFor = (b) => {
        const explicit = Number(b?.paymentAccount);
        if (
          Number.isInteger(explicit) &&
          /^1\d{3}$/.test(String(explicit)) &&
          s.accounts[explicit] &&
          explicit === Number(s.purchasePaymentAccount) &&
          s.accounts[explicit] === "Purchase payment clearing"
        )
          return explicit;
        check(b.state !== "Paid", "Review this historical payment before reversing it");
        return 2000;
      };
      const paidPurchaseJournal = (memo, lines) => {
        const account = ensurePurchasePaymentAccount();
        const total = lines.reduce((n, [, value]) => n + value, 0);
        return {
          account,
          entry: journal(memo, [...lines, [account, -total]]),
        };
      };
      // A material can be stocked at a new location as part of the posting.
      // Only copy catalog fields. Quantities, thresholds and FIFO layers are local.
      const destItem = (source, {item, store}) => {
        let found = item ? find(s.stock, item) : null;
        const location = store ?? found?.store;
        check(inventory.locationsOf(s).includes(location), "Choose a valid inventory location");
        writable(location);
        if (found) check(found.store === location, "Destination location changed");
        else found = s.stock.find(x => x.name === source.name && x.store === location);
        if (found) {
          check(found.name === source.name && found.unit === source.unit,
            "Choose matching item and unit at another location");
          return found;
        }
        return productsV2.at(s,source,location);
      };
      const receivePurchaseLines = (input, ref, supplier, serverPriced = false) => {
        let allocations = [],
          net = 0;
        for (const row of input) {
          const source = productsV2.source(s,row.item);
          if(source.store) writable(source.store);
          if(u.role==="F&B"&&require("./meat").meat(source))check(!row.pack&&(!row.unit||row.unit==="kg")&&((row.splits?.length===1&&row.splits[0].store==="Butcher")||(!row.splits?.length&&source.store==="Butcher")),"Receive measured kilograms at Butcher");
          const line = baseQty(source, row);
          let priceData = null;
          let amount = serverPriced ? 0 : lineAmount(row);
          if (serverPriced) {
            let factor = row.pack
              ? line.pack.factor
              : units.unitFactorMilli(s, source, row.unit || source.unit);
            let priceCents;
            let priceSource;
            if (flow?.post && row.receiptRate) {
              priceCents = row.receiptRate.cents;
              factor = row.receiptRate.basis;
              priceSource = "Receipt";
            } else if (row.overridePrice !== undefined && row.overridePrice !== null && row.overridePrice !== "") {
              check(canAct("purchasePriceOverride"), "Permission denied: purchasePriceOverride");
              priceCents = money(row.overridePrice, true);
              priceSource = "Override";
            } else {
              const rate = units.buyingRate(source);
              priceCents = rate.priceCents;
              factor = rate.factor;
              priceSource = rate.legacy ? "Legacy buying rate" : "Stored buying rate";
            }
            amount = units.amountAtPrice(line.q, priceCents, factor);
            check(amount > 0, "Amount must be positive");
            if (row.amount !== undefined && row.amount !== null && row.amount !== "")
              check(money(row.amount, true) === amount, "Line amount does not match the computed purchase price");
            priceData = {
              originalPrice: units.buyingRate(source),
              enteredQty: row.qty,
              enteredUnit: line.pack.label || row.unit || source.unit,
              priceCents,
              priceFactor: factor,
              priceSource,
              overridePrice: priceSource === "Override" ? priceCents : null,
            };
          }
          const splits =
            Array.isArray(row.splits) && row.splits.length
              ? row.splits
              : [{ item: source.id, pack: row.pack, qty: row.qty, unit: row.unit }];
          let splitBase = 0;
          const prepared = [];
          for (const split of splits) {
            const dest = destItem(source, split);
            // A single location can take the original line in its source pack,
            // even when that location uses different pack IDs.
            const wholeLine = splits.length === 1 && split.qty == null;
            const conv = wholeLine ? line : baseQty(dest, split);
            check(dest.allowDecimal !== false || conv.q % 1000 === 0, "Enter a whole number for " + dest.name);
            check(
              (!allocations.some((l) => l.itemId === dest.id && !l.mini) || (flow?.post && row.mini)) &&
                !prepared.some((p) => p.dest.id === dest.id),
              "Combine repeated material and location",
            );
            splitBase += conv.q;
            prepared.push({ dest, conv, split: wholeLine ? row : split });
          }
          check(splitBase === line.q, "Location quantities must equal the purchase quantity");
          let assigned = 0, received = 0;
          prepared.forEach((part, idx) => {
            // Cumulative rounding keeps the last share nonnegative even at one cent.
            received += part.conv.q;
            const share = units.amountAtPrice(received, amount, line.q) - assigned;
            assigned += share;
            const priorCost = part.dest.cost;
            movement(part.dest.id, part.conv.q, "Purchase " + ref, ref, supplier);
            const batch = fifo.receive(s, part.dest, part.conv.q, share, "Purchase " + ref, d);
            allocations.push({
              ...(row.mini && flow?.post ? {mini:row.mini}:{}),
              item: part.dest.name,
              store: part.dest.store,
              itemId: part.dest.id,
              move: s.moves.length,
              priorCost,
              batchId: batch.id,
              qty: part.conv.q,
              unit: part.dest.unit,
              pack: part.conv.pack.label,
              factor: part.conv.pack.factor,
              received: part.split.qty,
              net: share,
              vat: 0,
              ...(priceData
                ? {
                    originalPrice: priceData.originalPrice,
                    enteredQty: priceData.enteredQty,
                    enteredUnit: priceData.enteredUnit,
                    priceCents: priceData.priceCents,
                    priceFactor: priceData.priceFactor,
                    priceSource: priceData.priceSource,
                    overridePrice: priceData.overridePrice,
                  }
                : {}),
            });
            net += share;
          });
        }
        return { allocations, net, vat: 0 };
      };
      const rights=inventory.rights(u,s);
      const writable=loc=>check(stockRequest ? loc==="Store" : rights[loc]==="write" || (u.role==="F&B" && c.action==="purchase" && rights[loc]==="read"),"Permission denied for inventory "+loc);
      const movement = (id, n, reason, reference, other) => {
        let i = find(s.stock, id);
        if(!["sale","employeeSale","specialSale","cancelSale","return","refund","staffFoodServe"].includes(c.action))writable(i.store);
        // Orders always flow at the counter. Stock is allowed to go negative on
        // sales and is reconciled by later purchases, transfers or counts.
        if(!["sale","employeeSale","specialSale"].includes(c.action))check(i.q + n >= 0, "Insufficient " + i.name + " at " + i.store);
        i.q += n;
        add(s.moves, {
          stockId:i.id, type:inventory.typeOf(["employeeSale","specialSale"].includes(c.action)?"sale":c.action,n), time:new Date().toISOString(),
          transaction:c.key, reference:reference??c.ref??c.id??c.key,
          source:n<0?i.store:other, destination:n>0?i.store:other,
          before:i.q-n,after:i.q,
          item: i.name,
          store: i.store,
          unit: i.unit,
          qty: n,
          reason,
          actor: user || "",
        });
      };
      const balance = (a) =>
        s.journals
          .filter((j) => j.state === "Posted" && business.activeDrawerEntry(s, a, j))
          .flatMap((j) => j.lines)
          .reduce((n, [id, v]) => n + (+id === +a ? v : 0), 0);
      const authorize = () =>
        check(admin && matches(u, c.password), "Admin password required");
      let detail = "",
        backupPassphrase = null;
      const categoryFields = (input) => {
        let label = name(input.name).replace(/\s+/g, " ");
        check(label.length <= 40, "Keep category names under 41 characters");
        check(
          !s.categories.some(
            (g) =>
              g.id !== +input.id &&
              g.name.normalize("NFKC").toLowerCase() ===
                label.normalize("NFKC").toLowerCase(),
          ),
          "Category name already in use",
        );
        let scope = input.scope || "Both",
          color = input.color || "blue",
          position = Number(input.position || s.categories.length + 1);
        check(
          ["Main", "Butcher", "Both"].includes(scope) &&
            ["blue", "green", "gold", "coral", "violet", "teal"].includes(
              color,
            ) &&
            Number.isInteger(position) &&
            position > 0,
          "Invalid category options",
        );
        const current = input.id ? find(s.categories, input.id) : null;
        const rawParent =
          input.parentId !== undefined ? input.parentId : current?.parentId;
        let parentId = null;
        if (rawParent !== null && rawParent !== undefined && rawParent !== "" && +rawParent !== 0) {
          const parent = find(s.categories, rawParent);
          let cursor = parent.id,
            seen = new Set();
          while (cursor) {
            check(
              !current || cursor !== current.id,
              "Category cannot be placed inside itself or a subcategory",
            );
            check(!seen.has(cursor), "Circular category hierarchy");
            seen.add(cursor);
            cursor = s.categories.find((g) => g.id === cursor)?.parentId || null;
          }
          check(
            parent.scope === "Both" || parent.scope === scope,
            "Subcategory counter must fit its parent category",
          );
          check(
            parent.active || input.active === false,
            "Parent category is archived",
          );
          parentId = parent.id;
        }
        return {
          name: label,
          scope,
          color,
          position,
          active: input.active !== false,
          parentId,
        };
      };
      const cashEvent=(kind,fields)=>add(s.cashEvents,{kind,time:new Date().toISOString(),...fields});
      if(s.dailyConfig){
        if(c.action==="operations"&&["open","close","issue","finish","pay"].includes(c.op)||["deliverySettle","matchSpecial"].includes(c.action))throw Error("Use Daily sales");
        if(["sale","specialSale","employeeSale"].includes(c.action))check(!c.provider,"Record transfers through daily totals");
      }
      if (!decisionOnly) operations.guard(s,c,d,day(),u);
      if(["settle","cancelSale"].includes(c.action))check(!s.sales.find(x=>x.id===+c.id)?.grouped,"Review payment allocations first");
      const purchasing = require("./purchase-flow");
      const flow = c.action==="purchase" && c.purchaseVersion===3
        ? purchasing.prepare({s,c,user,role:u.role,admin,d,find,add,files,writable,money,movement,stockAccount:(store)=>stockAccount(store,s),journal}) : null;
      if(flow?.post)c={action:"purchase",date:d,version:c.version,key:c.key,...flow.post};
      if(flow&&!flow.post)detail=flow.detail;
      else switch (c.action) {
        case "cashierDamage":
          check(!enqueue && d===day() && u.role==="Main cashier","Use the Main cashier online today");
          detail=fixedAssets.apply({s,c:{...c,op:"cashierDamage"},admin:false,add,check,find,journal,money,u,d});
          break;
        case "fixedAsset":
          check(c.op!=="cashierDamage","Use Refunds");
          if(c.op==="confirmCash")check(d===day() && u.role==="Main cashier","Use the Main cashier online today");
          else check(d===day() && (admin || (!enqueue && u.role==="Supervisor")),"Use Admin or Supervisor today");
          detail=fixedAssets.apply({s,c,admin,add,check,find,journal,money,u,d});
          break;
        case "foodBatch":
          check(!enqueue && d===day(),"Use the current day online");
          detail=require("./food-batch").apply({s,c,u,d,check,add,find,journal,stockAccount,dateLocked,qtyFor,money,postOn:(date,m,l)=>post(s,user,date,m,l)});
          break;
        case "dailySales":
          check(!cashierQueue&&d===day(),"Use current business day online");
          if (["approveStation","recordLoss","decideLoss","closeCounter","confirmCashLoss"].includes(c.op)) {
            check((!enqueue || admin) && s.dailyConfig,"Connect to review the audit");
            detail=require("./station-audit").apply({s,c,d,u,admin,canAct,check,find,add,journal,stockAccount,dateLocked});
            break;
          }
          if (["acceptCounter","depositWallet","reviewDeposit","fundMain","sendAdmin"].includes(c.op)) {
            check((!enqueue || admin) && s.dailyConfig, "Connect to the server with daily sales enabled");
            detail = require("./cashier-audit").apply({s,c,d,u,admin,check,find,add,journal,balance,money,canAct});
            break;
          }
          if(c.op==="vip"){
            check(admin,"Administrator required");
            vipPricing.configure(s,c);
            detail="VIP rates "+s.vip.version;
            break;
          }
          dailySales.apply({s,c,d,u,admin,check,find,add,journal,balance,money,requirePerm});
          detail=c.op;break;
        case "mealPlan":case "assignMeals":
          check((admin||(c.action==="assignMeals"&&canAct("assignMeals")))&&!cashierQueue&&d===day(),"Allowance administration requires online access");
          require("./meals").configure({s,c,d,add,money,find,check,notify:operations.notify});break;
        case "operations":
          check(!cashierQueue,"Online only");
          detail=operations.apply({s,c,d,today:day(),user,u,check,find,add,journal,transferJournal:(date,m,l)=>post(s,user,date,m,l,{operation:c.key}),balance,money,qty,qtyFor,verified,canAct});break;
        case "ptDeposit": case "ptCost": case "ptPurchase": case "ptMaterial": case "ptApprove": case "ptApproveAll": case "ptReverse": case "ptCategory":
          check(!cashierQueue,"PT entries require a connection");
          detail=pt.apply({action:c.action,s,c,d,today:day(),user,role:u.role,admin,check,find,add,journal,balance,money,name});break;
        case "deliveryApp": {
          check(admin || canAct("deliveryApp"), "Permission denied");
          const nameText = name(c.name);
          const existing = c.id ? find(s.deliveryApps, c.id) : null;
          const markup =
            c.markup === undefined ? existing?.markup || 0 : +c.markup;
          const commission =
            c.commission === undefined
              ? existing?.commission || 0
              : +c.commission;
          check(
            [markup, commission].every(
              (x) => Number.isFinite(x) && x >= 0,
            ) &&
              markup <= 1000 &&
              commission < 100,
            "Check markup and commission percentages",
          );
          if (existing) {
            existing.name = nameText;
            existing.code = String(c.code || "").trim().slice(0, 40);
            existing.notes = String(c.notes || "").trim().slice(0, 200);
            existing.active = c.active !== false;
            existing.markup = markup;
            existing.commission = commission;
            deliveryPricing.configureFixed(s, existing, c.fixedPrices);
            deliveryPricing.configureDefaults(s, existing, c.defaultProducts);
            detail = existing.name;
          } else {
            check(
              !s.deliveryApps.some((a) => a.name.toLowerCase() === nameText.toLowerCase()),
              "Delivery app already exists",
            );
            const app = add(s.deliveryApps, {
              name: nameText,
              code: String(c.code || "").trim().slice(0, 40),
              notes: String(c.notes || "").trim().slice(0, 200),
              active: true,
              markup,
              commission,
              fixedPrices: {},
              defaultProducts: [],
            });
            deliveryPricing.configureFixed(s, app, c.fixedPrices);
            deliveryPricing.configureDefaults(s, app, c.defaultProducts);
            detail = app.name;
          }
          break;
        }
        case "deliverySettle": {
          check(admin || canAct("deliverySettle"), "Permission denied");
          const app = find(s.deliveryApps, c.app);
          const dates = Array.isArray(c.dates) ? c.dates.filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)) : [];
          check(dates.length, "Select at least one business date");
          const due = delivery.outstanding(s, app.id, dates);
          const amount = money(c.amount);
          check(amount <= due, "Settlement exceeds the unpaid delivery total");
          const allocations = delivery.applySettlement(s, app, dates, amount);
          const rec = add(s.deliverySettlements, {
            app: app.id,
            name: app.name,
            dates,
            amount,
            ref: String(c.ref || "").trim().slice(0, 80),
            allocations,
          });
          journal("Delivery settlement · " + app.name, [
            [1040, amount],
            [1070, -amount],
          ]);
          detail = app.name + " · " + rec.id;
          break;
        }
        case "paymentPolicy":case "registerTable":case "rotateTableKey":case "openDay":case "collect":case "declarePayment":case "moveVisit":case "assignVisit":case "closeVisit":case "replenish":case "correctPayment":
          detail=collections.apply({s,c,d,user,u,check,find,add,journal,balance,money,verified,canAct,dateLocked});break;
        case "user": {
          authorize();
          check(!c.op || ["create","update","delete"].includes(c.op),"Unknown user action");
          const id=name(c.user);
          const original=c.op==="update"?name(c.originalUser):id;
          const old=s.users.find(x=>x.user===original);
          check(original!==user && id!==user,"Cannot change your own access here");
          if(c.op==="update" || c.op==="delete")check(old,"Account no longer exists. Refresh the user list.");
          if(c.op==="create" || original!==id)
            check(!s.users.some(x=>x.user.toLowerCase()===id.toLowerCase()),"Username already exists");
          const waiters=s.dailyConfig?.waiters;
          const linkedId=old?.employeeId || waiters?.[original];
          if(c.op==="delete" || original!==id){
            check(!(s.ops?.days||[]).some(day=>day.assignment && [day.assignment.from,day.assignment.to].includes(original)),
              "Resolve the pending cash handover first");
          }
          if(c.op==="delete"){
            check(!linkedId || !s.people.find(p=>p.id===linkedId)?.cash,"Return working money before deleting this login");
            if(waiters)delete waiters[original];
            s.users.splice(s.users.indexOf(old),1);
            detail="Deleted user · "+original;
            break;
          }
          check(Object.hasOwn(s.roles, c.role));
          const assigned=[...new Set([c.role,...(c.roles||[])])];
          check(assigned.every(r=>Object.hasOwn(s.roles,r)));
          let values = { user: id, role: c.role, roles:assigned, active: c.active !== false };
          if(s.dailyConfig&&c.employeeId!==undefined){
            const person=c.employeeId?find(s.people,c.employeeId):null;
            check(!person||!s.users.some(a=>a!==old&&a.employeeId===person.id),"Employee already has an account");
            if(linkedId && (person?.id!==linkedId || !assigned.includes("Waiter") || !values.active))
              check(!s.people.find(p=>p.id===linkedId)?.cash,"Return working money before changing this login");
            if(person){
              check(!person.cash||assigned.includes("Waiter"),"Return working money before changing roles");
              person.role=assigned.includes("Waiter")?"Waiter":c.role;
            }
            values.employeeId=person?.id||null;
            delete s.dailyConfig.waiters[original];
            if(person&&assigned.includes("Waiter"))s.dailyConfig.waiters[id]=person.id;
          }else if(original!==id && waiters && Object.hasOwn(waiters,original)){
            waiters[id]=waiters[original];
            delete waiters[original];
          }
          if(c.inventory!==undefined){
            const grants=inventory.none(s);
            for(const loc of inventory.locationsOf(s)){
              const level=c.inventory[loc]??"none";
              check(["none","read","write"].includes(level),"Invalid inventory access");
              grants[loc]=level;
            }
            values.inventory={...grants,cost:c.inventory.cost===true,value:c.inventory.value===true};
          } else if(!old) values.inventory=inventory.none(s);
          if (!old || (typeof c.newPassword==="string" && c.newPassword.trim()))
            Object.assign(values, credential(c.newPassword));
          if (old) Object.assign(old, values);
          else s.users.push(values);
          detail = (original!==id?original+" → ":"")+id + " · " + assigned.join(", ")+(values.inventory?" · Inventory "+JSON.stringify(values.inventory):"");
          break;
        }
        case "role": {
          authorize();
          normalizeAccess(s);
          const now = new Date().toISOString();
          if (["create", "duplicate", "update", "rename", "delete"].includes(c.op)) {
            if (c.op === "create" || c.op === "duplicate") {
              const roleName = validRoleName(c.name || c.role);
              check(roleName !== "Admin", "Admin role is protected");
              check(
                !Object.keys(s.roles).some((r) => r.toLowerCase() === roleName.toLowerCase()),
                "Role already exists",
              );
              let inputs = Array.isArray(c.permissions) ? c.permissions : [];
              if (c.op === "duplicate") {
                const source = c.copyFrom || c.fromRole || "";
                check(Object.hasOwn(s.roles, source), "Copy-from role not found");
                if (!Array.isArray(c.permissions)) inputs = [...(s.rolePermissions[source] || [])];
              } else if (c.copyFrom) {
                check(Object.hasOwn(s.roles, c.copyFrom), "Copy-from role not found");
                inputs = [...new Set([...(s.rolePermissions[c.copyFrom] || []), ...inputs])];
              }
              const perms = permissions.restrictRoleKeys(roleName, normalizePermissionInput(inputs));
              const platforms = validateRolePlatforms(c.platforms, perms);
              s.roles[roleName] = [];
              s.rolePermissions[roleName] = perms;
              s.roleMeta[roleName] = {
                builtin: false,
                description: String(c.description || "").trim().slice(0, 240),
                platforms,
                createdAt: now,
                updatedAt: now,
                createdBy: user,
              };
              s.access[roleName] = permissions.deriveLegacyPermissions(perms);
              detail = `created role ${roleName} · ${perms.length} permissions`;
              break;
            }
            if (c.op === "update") {
              const roleName = validRoleName(c.role || c.name);
              check(roleName !== "Admin" && Object.hasOwn(s.roles, roleName), "Role not found");
              let perms = s.rolePermissions[roleName] || [];
              if (Array.isArray(c.permissions)) perms = normalizePermissionInput(c.permissions);
              else if (c.copyFrom) {
                check(Object.hasOwn(s.roles, c.copyFrom), "Copy-from role not found");
                perms = [...(s.rolePermissions[c.copyFrom] || [])];
              } else perms = normalizePermissionInput(perms);
              perms = permissions.restrictRoleKeys(roleName, perms);
              const meta = s.roleMeta[roleName] || permissionMetaFor(roleName);
              const platforms = validateRolePlatforms(
                c.platforms !== undefined ? c.platforms : meta.platforms,
                perms,
              );
              s.rolePermissions[roleName] = perms;
              s.roleMeta[roleName] = {
                ...meta,
                builtin: BUILTIN_ROLE_NAMES.has(roleName),
                description: c.description !== undefined ? String(c.description).trim().slice(0, 240) : (meta.description || ""),
                platforms,
                updatedAt: now,
              };
              s.access[roleName] = permissions.deriveLegacyPermissions(perms);
              const derived = permissions.deriveLegacyPermissions(perms);
              detail = `${perms.length} permissions · ${derived.views.length} views, ${derived.actions.length} actions`;
              break;
            }
            if (c.op === "rename") {
              const oldName = validRoleName(c.role);
              const newName = validRoleName(c.name);
              check(!BUILTIN_ROLE_NAMES.has(oldName), "Default roles cannot be renamed");
              check(Object.hasOwn(s.roles, oldName), "Role not found");
              check(newName !== "Admin" && !Object.hasOwn(s.roles, newName), "Role already exists");
              check(!s.users.some((x) => (x.roles || [x.role]).includes(oldName)), "Reassign users before renaming this role");
              s.roles[newName] = s.roles[oldName];
              delete s.roles[oldName];
              s.rolePermissions[newName] = s.rolePermissions[oldName];
              delete s.rolePermissions[oldName];
              s.roleMeta[newName] = { ...s.roleMeta[oldName], updatedAt: now };
              delete s.roleMeta[oldName];
              if (s.denied?.[oldName]) { s.denied[newName] = s.denied[oldName]; delete s.denied[oldName]; }
              s.access[newName] = permissions.deriveLegacyPermissions(s.rolePermissions[newName]);
              delete s.access[oldName];
              detail = `renamed role ${oldName} to ${newName}`;
              break;
            }
            if (c.op === "delete") {
              const roleName = validRoleName(c.role);
              check(!BUILTIN_ROLE_NAMES.has(roleName), "Default roles cannot be deleted");
              check(Object.hasOwn(s.roles, roleName), "Role not found");
              check(!s.users.some((x) => (x.roles || [x.role]).includes(roleName)), "Reassign users before deleting this role");
              delete s.roles[roleName];
              delete s.rolePermissions[roleName];
              delete s.roleMeta[roleName];
              delete s.access[roleName];
              if (s.denied) delete s.denied[roleName];
              detail = `deleted role ${roleName}`;
              break;
            }
          }
          // Legacy role editor API: {role, views, actions} or {role, permissions, denied}
          check(c.role !== "Admin" && Object.hasOwn(s.roles, c.role));
          let next;
          if (Array.isArray(c.views) || Array.isArray(c.actions)) {
            check(
              Array.isArray(c.views) && Array.isArray(c.actions),
              "Choose both views and actions",
            );
            check(
              c.views.every((v) => VIEW_KEYS.includes(v)),
              "Unknown view in role",
            );
            check(
              c.actions.every(
                (a) => ACTION_KEYS.includes(a) && !ADMIN_ONLY.has(a),
              ),
              "That action can only be used by Admin",
            );
            check(
              !c.actions.includes("sale") || c.role.endsWith("cashier"),
              "Sales actions belong to Windows cashiers",
            );
            check(
              !c.views.includes("pos") || c.role.endsWith("cashier"),
              "POS view belongs to Windows cashiers",
            );
            next = {
              views: [...new Set(c.views)],
              actions: [...new Set(c.actions)],
            };
          } else {
            check(Array.isArray(c.permissions), "Permissions required");
            check(
              !c.permissions.includes("pos") || c.role.endsWith("cashier"),
              "POS permission belongs to Windows cashiers",
            );
            check(
              c.permissions.every(
                (p) => Object.values(roles).flat().includes(p) && p !== "*",
              ),
            );
            check(Array.isArray(c.denied || []), "Invalid denied actions");
            next = legacyAccess(c.permissions, c.denied || []);
            check(
              !next.views.includes("pos") || c.role.endsWith("cashier"),
              "POS permission belongs to Windows cashiers",
            );
            s.roles[c.role] = c.permissions;
            s.denied ||= {};
            s.denied[c.role] = c.denied || [];
          }
          const preserved = (s.rolePermissions[c.role] || []).filter((k) => {
            const def = permissions.get(k);
            return def && !def.legacy.views.length && !def.legacy.actions.length;
          });
          const converted = permissions.permissionsFromLegacy(next.views, next.actions);
          const merged = permissions.restrictRoleKeys(c.role, permissions.allKeys().filter((k) => new Set([...converted, ...preserved]).has(k)));
          s.rolePermissions[c.role] = merged;
          s.roleMeta[c.role] = permissionMetaFor(c.role, {
            ...s.roleMeta[c.role],
            builtin: BUILTIN_ROLE_NAMES.has(c.role),
          });
          s.access[c.role] = next;
          detail =
            next.views.length + " views, " + next.actions.length + " actions";
          break;
        }
        case "customer": {
          const label = name(c.name);
          const phone = String(c.phone || "").trim().slice(0, 40);
          const email = String(c.email || "").trim().slice(0, 120);
          if (email) check(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), "Check email address");
          const tin = String(c.tin || "").trim();
          check(!tin || /^\d{10}$/.test(tin), "Use the ten digit customer TIN");
          check(
            !s.customers.some(
              (x) =>
                x.id !== +c.id &&
                x.name.trim().toLowerCase() === label.toLowerCase() &&
                (x.phone || "") === phone,
            ),
            "Customer already exists",
          );
          const fields = {
            name: label,
            phone,
            email,
            tin,
            address: String(c.address || "").trim().slice(0, 240),
            creditLimit: money(c.creditLimit || 0, true),
            notes: String(c.notes || "").trim().slice(0, 300),
            active: c.active !== false,
          };
          if (c.id) {
            const current = find(s.customers, c.id);
            const changed = (keys) => keys.some((k) => (current[k] ?? "") !== (fields[k] ?? ""));
            if (changed(["name", "phone", "email", "address", "notes"])) requirePerm("customers.edit.basic");
            if ((current.tin ?? "") !== fields.tin) requirePerm("customers.edit.tax");
            if ((current.creditLimit ?? 0) !== fields.creditLimit) requirePerm("customers.edit.credit");
            if (!!current.active !== !!fields.active)
              requirePerm(fields.active ? "customers.activate" : "customers.deactivate");
            detail = JSON.stringify(current);
            Object.assign(current, fields);
          } else {
            requirePerm("customers.create");
            add(s.customers, fields);
          }
          break;
        }
        case "supplier": {
          if(["categoryCreate","categoryRename","categoryDelete"].includes(c.op)){
            requirePerm("suppliers.edit.basic");
            detail=supplierCategories.manage(s,c);
            break;
          }
          s.supplierCategories=supplierCategories.list(s);
          let supplierId = c.id;
          const label = name(c.name);
          const phone = String(c.phone || "").trim().slice(0, 40);
          const email = String(c.email || "").trim().slice(0, 120);
          if (email) check(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), "Check email address");
          const tin = String(c.tin || "").trim();
          check(!tin || /^\d{10}$/.test(tin), "Use the ten digit supplier TIN");
          const terms = Number(c.termsDays ?? (supplierId?find(s.suppliers,supplierId).termsDays:0) ?? 0);
          check(Number.isInteger(terms) && terms >= 0 && terms <= 180, "Payment terms must be 0–180 days");
          check(
            !s.suppliers.some(
              (x) =>
                x.id !== +supplierId &&
                (tin
                  ? x.tin === tin
                  : x.name.trim().toLowerCase() === label.toLowerCase()),
            ),
            "Supplier with this TIN or name already exists",
          );
          const morInput = c.mor && typeof c.mor === "object" ? c.mor : null;
          const mor = morInput ? {
            status: ["verified","not_found","mismatch","unavailable","invalid"].includes(morInput.status) ? morInput.status : "verified",
            tin: String(morInput.tin || tin || "").replace(/\D/g,"").slice(0,10) || null,
            name: String(morInput.name || "").trim().slice(0,200) || null,
            nameAmharic: String(morInput.nameAmharic || "").trim().slice(0,200) || null,
            taxAuthority: String(morInput.taxAuthority || "").trim().slice(0,120) || null,
            taxCenter: String(morInput.taxCenter || "").trim().slice(0,120) || null,
            region: String(morInput.region || "").trim().slice(0,120) || null,
            orders: Array.isArray(morInput.orders) ? morInput.orders.slice(0,50) : [],
            source: String(morInput.source || "").slice(0,240) || null,
            fetchedAt: String(morInput.fetchedAt || new Date().toISOString()).slice(0,40),
            checkedBy: String(morInput.checkedBy || user || "").slice(0,120) || null,
          } : undefined;
          const printedName = String(c.supplierPrinted || "").trim().slice(0,160);
          const existingAliases = supplierId ? (find(s.suppliers, supplierId).aliases || []) : [];
          const aliases = [...new Set([...existingAliases, ...(printedName && printedName.toLowerCase() !== label.toLowerCase() ? [printedName] : [])])].slice(0,30);
          const fields = {
            name: label,
            tin,
            phone,
            email,
            termsDays: terms,
            ...(aliases.length ? { aliases } : {}),
            ...(mor ? { mor, morName: mor.name || "", morStatus: mor.status, morVerifiedAt: mor.status === "verified" ? mor.fetchedAt : null } : {}),
            ...(Array.isArray(c.materialIds)?{materialIds:[...new Set(c.materialIds.map(id=>{check(s.materials.some(m=>m.materialId===+id),"Check supplier material");return +id}))]}:{}),
            address: String(c.address || "").trim().slice(0, 240),
            category: c.category===undefined && supplierId ? find(s.suppliers,supplierId).category||"" :
              supplierCategories.selected(s,c.category),
            notes: String(c.notes || "").trim().slice(0, 300),
            active: c.active !== false,
          };
          if(mor && mor.tin && tin && mor.tin !== tin) check(false,"MOR response TIN differs from supplier TIN");
          if(mor && mor.status==="verified" && !mor.name) check(false,"MOR did not return a business name");
          if(mor && mor.status==="verified" && tin && mor.tin!==tin) check(false,"MOR response TIN differs from supplier TIN");
          if(c.bankAccounts!==undefined){
            if(supplierId)requirePerm("suppliers.edit.basic");
            check(Array.isArray(c.bankAccounts)&&c.bankAccounts.length<=50,"Check supplier accounts");
            fields.bankAccounts=c.bankAccounts.map(a=>{
              const bank=name(a.bank),number=String(a.number||"").replace(/[ -]/g,"");
              check(bank.length<=80 && /^\+?\d{4,32}$/.test(number),"Check account or wallet number");
              const holderName=String(a.holderName||a.accountHolder||a.holder||"").trim().slice(0,160);
              return {bank,number,...(holderName?{holderName}:{}),...(a.id?{id:a.id}:{})};
            });
            check(new Set(fields.bankAccounts.map(a=>a.bank.toLowerCase()+"|"+a.number)).size===fields.bankAccounts.length,"Duplicate supplier account");
          }
          if (supplierId) {
            const current = find(s.suppliers, supplierId);
            const changed = (keys) => keys.some((k) => (current[k] ?? "") !== (fields[k] ?? ""));
            if (changed(["name", "phone", "email", "address", "category", "notes"])) requirePerm("suppliers.edit.basic");
            if ((current.tin ?? "") !== fields.tin) requirePerm("suppliers.edit.tax");
            if ((current.termsDays ?? 0) !== fields.termsDays) requirePerm("suppliers.edit.terms");
            if (fields.materialIds !== undefined && JSON.stringify(current.materialIds || []) !== JSON.stringify(fields.materialIds || [])) {
              requirePerm("suppliers.edit.materials");
            }
            if (!!current.active !== !!fields.active)
              requirePerm(fields.active ? "suppliers.activate" : "suppliers.deactivate");
            detail = JSON.stringify(current);
            if (!mor && (current.tin || "") !== tin) {
              // Verification of the previous TIN cannot follow a supplier edit.
              for (const k of ["mor","morName","morStatus","morVerifiedAt"]) delete current[k];
            }
            Object.assign(current, fields);
          } else {
            requirePerm("suppliers.create");
            const created=add(s.suppliers, fields);
            supplierId=created.id;
          }
          if(c.miniChanges?.length){
            requirePerm("suppliers.edit.materials");
            const supplier=find(s.suppliers,supplierId);
            check(Array.isArray(c.miniChanges) && c.miniChanges.length<=100,"Check mini materials");
            for(const change of c.miniChanges){
              const old=s.miniMaterials?.find(m=>m.id===+change.miniId);
              check((!change.miniId || old?.supplierId===supplier.id) &&
                (change.remove || supplier.materialIds?.includes(+change.materialId)),"Choose this supplier’s material");
              require("./mini-materials").save(s,{...change,supplierId:supplier.id},money);
            }
          }
          break;
        }
        case "bankAccount": {
          const label = name(c.name), bank = name(c.bank), last4 = String(c.last4 || "").trim();
          check(/^\d{4}$/.test(last4), "Enter the last 4 digits of the bank account");
          check(
            !s.bankAccounts.some((x) => x.id !== +c.id && x.name.toLowerCase() === label.toLowerCase()),
            "Bank account name already exists",
          );
          const fields = { name: label, bank, last4, currency: "ETB", active: c.active !== false };
          if (c.id) {
            const row = find(s.bankAccounts, c.id);
            detail = JSON.stringify(row);
            Object.assign(row, fields);
          } else add(s.bankAccounts, fields);
          break;
        }
        case "bankLine": {
          const acct = find(s.bankAccounts, c.accountId);
          check(acct.active, "Bank account is inactive");
          const txnDate = c.txnDate || d;
          check(/^\d{4}-\d{2}-\d{2}$/.test(txnDate) && txnDate <= day(), "Check statement line date");
          const n = money(c.amount);
          check(["Deposit", "Withdrawal"].includes(c.direction), "Choose Deposit or Withdrawal");
          const amount = c.direction === "Withdrawal" ? -n : n;
          const ref = String(c.ref || "").trim().slice(0, 80);
          const desc = name(c.description).slice(0, 160);
          check(
            !s.bankLines.some(
              (x) => x.accountId === acct.id && x.txnDate === txnDate && x.amount === amount && x.ref === ref && x.description === desc,
            ),
            "This statement line already exists",
          );
          add(s.bankLines, { accountId: acct.id, accountName: acct.name, txnDate, description: desc, ref, amount, state: "Unmatched" });
          detail = acct.name + " · ETB " + (amount / 100).toFixed(2);
          break;
        }
        case "deleteBankLine": {
          const line = find(s.bankLines, c.id);
          check(line.state === "Unmatched", "Unmatch the statement line before deleting it");
          s.bankLines = s.bankLines.filter((x) => x.id !== line.id);
          detail = "Deleted statement line #" + line.id;
          break;
        }
        case "reconcileBank": {
          const line = find(s.bankLines, c.id);
          if (c.journal === null || c.journal === undefined || c.journal === "") {
            check(line.state === "Matched", "Statement line is not matched");
            detail = "Unmatched statement line #" + line.id;
            delete line.journal;
            delete line.matchedBy;
            delete line.matchedAt;
            line.state = "Unmatched";
            break;
          }
          const j = find(s.journals, c.journal);
          check(j.state === "Posted", "Only posted journals can match a bank statement");
          const effect = j.lines.reduce((sum, [a, v]) => sum + (+a === 1040 ? v : 0), 0);
          check(effect === line.amount, "Journal bank effect does not equal the statement amount");
          check(effect !== 0, "Journal does not move the Bank account");
          check(
            !s.bankLines.some((x) => x.id !== line.id && x.state === "Matched" && x.journal === j.id),
            "That bank journal is already matched to another statement line",
          );
          line.state = "Matched";
          line.journal = j.id;
          line.matchedBy = user;
          line.matchedAt = new Date().toISOString();
          detail = "Line #" + line.id + " ↔ journal #" + j.id;
          break;
        }
        case "depositBank": {
          const acct = find(s.bankAccounts, c.accountId);
          check(acct.active, "Bank account is inactive");
          const amount = money(c.amount), ref = name(c.ref).slice(0, 100);
          check(balance(1050) >= amount, "Bank clearing has insufficient verified collections for this deposit");
          const j = journal("Bank deposit · " + acct.name + " · " + ref, [
            [1040, amount],
            [1050, -amount],
          ]);
          detail = "ETB " + (amount / 100).toFixed(2) + " · journal #" + j.id;
          break;
        }
        case "budget": {
          const year = Number(c.year);
          check(Number.isInteger(year) && year >= 2000 && year <= 2200, "Choose a budget year");
          const label = name(c.name).slice(0, 100);
          const input = Array.isArray(c.lines) ? c.lines : [];
          check(input.length > 0 && input.length <= 200, "Add at least one budget line");
          const seen = new Set();
          const lines = [];
          for (const row of input) {
            const code = String(row.account || "");
            check(s.accounts[code], "Unknown budget account " + code);
            check(+code >= 4000, "Budgets compare revenue and expense accounts (4000 and above)");
            check(!seen.has(code), "Combine repeated budget accounts");
            seen.add(code);
            lines.push({ account: code, amount: money(row.amount, true) });
          }
          if (c.id) {
            const b = find(s.budgets, c.id);
            check(b.state === "Draft", "Approved budgets are read-only; create a new version");
            check(!s.budgets.some((x) => x.id !== b.id && x.year === year && x.name.toLowerCase() === label.toLowerCase()), "Budget name already exists for this year");
            detail = JSON.stringify(b);
            Object.assign(b, { name: label, year, lines });
          } else {
            check(!s.budgets.some((x) => x.year === year && x.name.toLowerCase() === label.toLowerCase()), "Budget name already exists for this year");
            add(s.budgets, { name: label, year, lines, state: "Draft" });
          }
          break;
        }
        case "approveBudget": {
          const b = find(s.budgets, c.id);
          check(b.state === "Draft", "Budget is not a draft");
          check(b.actor !== user, "A second authorized user must approve this budget");
          b.state = "Approved";
          b.approvedBy = user;
          b.approvedAt = new Date().toISOString();
          detail = b.name + " · " + b.year;
          break;
        }
        case "closePeriod": {
          const start = c.start, end = c.end;
          check(/^\d{4}-\d{2}-\d{2}$/.test(start || "") && /^\d{4}-\d{2}-\d{2}$/.test(end || ""), "Choose the accounting period start and end");
          check(start <= end && end <= day(), "Check the accounting period range");
          check(
            (s.periods || []).every((p) => p.status !== "Closed" || end < p.start || start > p.end),
            "Period overlaps an already closed accounting period",
          );
          check(
            s.journals.every((j) => j.date < start || j.date > end || j.state !== "Draft"),
            "Post or reject draft journals inside this period first",
          );
          check(
            s.sales.every((x) => x.date < start || x.date > end || (x.state !== "Pending"&&x.special?.status!=="Pending")),
            "Resolve pending customer payments inside this period first",
          );
          check(
            s.returns.every((r) => r.date < start || r.date > end || r.state !== "Received"),
            "Refund received returns inside this period first",
          );
          const label = String(c.name || "").trim().slice(0, 80) || (start.slice(0, 7) === end.slice(0, 7) ? start.slice(0, 7) : start + " to " + end);
          const p = add(s.periods, {
            name: label,
            start,
            end,
            status: "Closed",
            closedBy: user,
            closedAt: new Date().toISOString(),
            note: String(c.note || "").trim().slice(0, 300),
          });
          s.periods.filter((x) => x.id !== p.id && x.start === start && x.end === end && x.status === "Open").forEach((x) => (x.status = "Superseded"));
          detail = label + " · " + start + " to " + end;
          break;
        }
        case "reopenPeriod": {
          authorize();
          const p = find(s.periods, c.id);
          check(p.status === "Closed", "Accounting period is not closed");
          p.status = "Open";
          p.reopenedBy = user;
          p.reopenedAt = new Date().toISOString();
          p.reopenReason = name(c.reason).slice(0, 200);
          detail = p.name;
          break;
        }
        case "settings":
          authorize();
          if (c.op === "categoryVisibility") {
            const target = String(c.target || "").trim();
            check(inventory.locationsOf(s).includes(target), "Choose a valid stock or station");
            const keys = categoryVisibility.saveHidden(s, target, c.hidden);
            detail = target + " material categories · " + keys.length + " hidden";
            break;
          }
          const offlineHours = Math.round(
            Number(c.offlineHours ?? s.settings?.offlineHours ?? 24),
          );
          check(
            +c.vat >= 0 &&
              +c.vat <= 100 &&
              c.invoice !== c.other &&
              +c.cap > 0 &&
              +c.daily >= +c.cap &&
              offlineHours >= 1 &&
              offlineHours <= 168,
            "Check VAT, labels, return caps and offline hours",
          );
          if(c.companyTin)check(/^\d{10}$/.test(String(c.companyTin).trim().replace(/[ -]/g,"")),"Enter the 10-digit company TIN");
          s.settings = {
            ...require("./tickets").progressSettings(s.settings,c,d),
            company: name(c.company),
            companyAddress: String(c.companyAddress ?? s.settings.companyAddress ?? "").trim().slice(0,250),
            companyTin: String(c.companyTin ?? s.settings.companyTin ?? "").trim().replace(/[ -]/g,"").slice(0,30),
            companyName: String(c.companyName ?? s.settings.companyName ?? "").trim().slice(0,160),
            invoice: name(c.invoice),
            other: name(c.other),
            vat: String(c.vat),
            cap: +c.cap,
            daily: +c.daily,
            offlineHours,
          };
          stations.migrate(s);
          break;
        case "station": {
          authorize();
          stations.migrate(s);
          if (c.op === "update") {
            const st = stations.get(s, c.id);
            check(st, "Station not found");
            if (c.progress !== undefined) {
              st.progress = c.progress === true || c.progress === "on";
              if (st.progress) st.progressFrom = st.progressFrom || d;
              if (st.id === "Kitchen") s.settings.progressKitchen = st.progress;
              if (st.id === "Bar") s.settings.progressBar = st.progress;
            }
            if (!st.builtin && c.name) {
              const next = stations.validName(c.name);
              check(!s.stations.some((x) => x.id !== st.id && x.name.toLowerCase() === next.toLowerCase()), "Station already exists");
              st.name = next;
            }
            if (!st.builtin && Array.isArray(c.platforms)) st.platforms = c.platforms.filter((p) => ["windows", "android"].includes(p));
            if (!st.builtin && st.role && s.roleMeta[st.role]) s.roleMeta[st.role].platforms = st.platforms;
            detail = st.name;
            break;
          }
          const stationName = stations.validName(c.name);
          check(!s.stations.some((x) => x.name.toLowerCase() === stationName.toLowerCase() || x.id.toLowerCase() === stationName.toLowerCase()), "Station already exists");
          check(!Object.keys(s.roles).some((r) => r.toLowerCase() === stationName.toLowerCase()), "A role with this name already exists");
          const ownInventory = c.ownInventory !== false && c.ownInventory !== "off";
          const progress = c.progress === true || c.progress === "on";
          const platforms = Array.isArray(c.platforms) && c.platforms.length
            ? c.platforms.filter((p) => ["windows", "android"].includes(p))
            : ["windows", "android"];
          check(platforms.length, "Choose Windows, Android, or both");
          const account = ownInventory ? stations.nextAccount(s) : null;
          const st = {
            id: stationName,
            name: stationName,
            builtin: false,
            ownInventory,
            progress,
            progressFrom: progress ? d : "",
            role: stationName,
            platforms,
            account,
            active: true,
          };
          s.stations.push(st);
          stations.registerStationPermissions(st);
          if (ownInventory) s.accounts[account] = stationName + " inventory";
          const perms = stations.rolePermissions(st);
          s.roles[stationName] = [];
          s.rolePermissions[stationName] = perms;
          s.roleMeta[stationName] = {
            builtin: false,
            description: stationName + " station tickets" + (ownInventory ? " and inventory" : ""),
            platforms,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            createdBy: user,
            station: stationName,
          };
          s.access[stationName] = permissions.deriveLegacyPermissions(perms);
          if (ownInventory && s.rolePermissions.Stock) {
            const slug = stations.slug(stationName);
            s.rolePermissions.Stock = permissions.expandDependencies([
              ...(s.rolePermissions.Stock || []),
              "inventory.location." + slug + ".read",
              "inventory.location." + slug + ".write",
            ]);
            s.access.Stock = permissions.deriveLegacyPermissions(s.rolePermissions.Stock);
          }
          detail = stationName;
          break;
        }
        case "staffFoodProduct": {
          check(admin || canPerm("staff_food.products.edit"), "Permission denied: Edit staff food products");
          detail = staffFood.saveProduct(s, c, () => true);
          break;
        }
        case "staffFoodProgram": {
          check(admin || canPerm("staff_food.program.edit"), "Permission denied: Edit staff food program");
          detail = staffFood.saveProgram(s, c);
          break;
        }
        case "staffFoodLimit": {
          check(admin || canPerm("staff_food.limits.edit"), "Permission denied: Edit staff food limits");
          detail = staffFood.saveLimit(s, c);
          break;
        }
        case "staffFoodServe": {
          check(admin || canPerm("staff_food.post"), "Permission denied: Issue staff food");
          detail = staffFood.serve({ s, c, d, user, check, find, movement, journal, stockAccount: (store) => stockAccount(store, s) }).detail;
          break;
        }
        case "staffFoodReprint": {
          check(admin || canPerm("staff_food.post"), "Permission denied: Reprint staff food slip");
          detail = staffFood.reprint({ s, c, d, user, check, find, movement, journal, stockAccount: (store) => stockAccount(store, s) }).detail;
          break;
        }
        case "wastageApprove": {
          authorize();
          const rec = find(s.wastageRecords || [], c.id);
          check(rec.state === "Pending", "This wastage record is already reviewed");
          rec.state = "Approved";
          rec.reviewedBy = user;
          rec.reviewedAt = new Date().toISOString();
          detail = rec.name + " · " + rec.store;
          break;
        }
        case "supplierReturn": {
          const b = find(s.purchases, c.id);
          check(b.state !== "Reversed", "Cannot return a reversed purchase");
          check(b.kind !== "Asset", "Equipment returns need an asset disposal workflow");
          const allocs = b.allocations || [b];
          check(allocs.length > 0, "Nothing left to return on this bill");
          const reason = name(c.reason).slice(0, 160);
          const input = Array.isArray(c.lines) ? c.lines : [];
          check(input.length > 0, "Enter the quantities returned to the supplier");
          const ref = "SR-" + String((s.supplierReturns?.length || 0) + 1).padStart(4, "0");
          // Returning goods creates a claim against the supplier. No cash has
          // been received. Historical unpaid bills still reduce payables.
          const creditAccount = b.state === "Paid" ? ensurePurchasePaymentAccount(true) : 2000;
          const used = new Set();
          let rows = [], netTotal = 0, vatTotal = 0;
          for (const row of input) {
            const idx = +row.index;
            check(Number.isInteger(idx) && idx >= 0 && idx < allocs.length, "Check supplier return line");
            check(!used.has(idx), "Combine repeated return lines");
            used.add(idx);
            const a = allocs[idx];
            const iReturn = find(s.stock, allocs[idx].itemId);
            const q = qtyFor(iReturn, row.qty);
            const prev = (s.supplierReturns || [])
              .filter((r) => r.purchaseId === b.id && r.state === "Posted")
              .flatMap((r) => r.lines)
              .filter((l) => l.allocIndex === idx);
            const prevQty = prev.reduce((n, l) => n + l.qty, 0);
            const prevNet = prev.reduce((n, l) => n + l.net, 0);
            const prevVat = prev.reduce((n, l) => n + l.vat, 0);
            const remainingQty = Math.min(a.qty,a.correctedQty??a.qty) - prevQty;
            check(q <= remainingQty, "Return quantity exceeds the quantity still on this bill");
            const remNet = a.net - prevNet, remVat = (a.vat || 0) - prevVat;
            let net, vat;
            if (q === a.qty-prevQty) {
              net = remNet;
              vat = remVat;
            } else {
              net = Math.round((a.net * (prevQty + q)) / a.qty) - prevNet;
              vat = Math.round(((a.vat || 0) * (prevQty + q)) / a.qty) - prevVat;
            }
            const i = find(s.stock, a.itemId);
            movement(i.id, -q, "Supplier return " + ref + " · " + reason,ref,b.supplier);
            const {value,layers} = fifo.consume(s, i, q);
            rows.push({
              ...(b.purchaseType?{returnedLayers:layers.map(({batchId,qty})=>({batchId,qty}))}:{}),
              allocIndex: idx,
              itemId: i.id,
              name: i.name,
              store: i.store,
              unit: i.unit,
              qty: q,
              net,
              vat,
              value,
            });
            netTotal += net;
            vatTotal += vat;
          }
          const valueTotal = rows.reduce((n, r) => n + r.value, 0);
          const ret = add(s.supplierReturns, {
            purchaseId: b.id,
            ref,
            supplier: b.supplier,
            supplierId: b.supplierId || null,
            tin: b.tin || "",
            lines: rows,
            net: netTotal,
            vat: vatTotal,
            total: netTotal + vatTotal,
            reason,
            kind: "Supplier credit",
            creditAccount,
            state: "Posted",
          });
          const credit = journal("Supplier return " + ref + " · " + b.supplier, [
            [creditAccount, netTotal + vatTotal],
            ...stockLinesByStore(rows.map((r) => ({ store: r.store, value: -r.value }))),
            [1090, -vatTotal],
            [5060, valueTotal - netTotal],
          ]);
          ret.journal = credit.id;
          detail = ref + " · ETB " + ((netTotal + vatTotal) / 100).toFixed(2);
          break;
        }
        case "account":
          need("journal");
          check(
            /^[1-5]\d{3}$/.test(c.code) && !s.accounts[c.code],
            "Use an unused four-digit code",
          );
          s.accounts[c.code] = name(c.name);
          break;
        case "draft": {
          need("journal");
          const controlAccounts = [1030, 1060, 1080, 1100, 2000, 2020, 2030];
          if (s.purchasePaymentAccount)
            controlAccounts.push(+s.purchasePaymentAccount);
          if (s.supplierCreditAccount)
            controlAccounts.push(+s.supplierCreditAccount);
          if(s.paymentDifferenceAccount)controlAccounts.push(+s.paymentDifferenceAccount);
          check(
            c.lines.every((l) => !controlAccounts.includes(+l[0])),
            "Use the source workflow for control accounts",
          );
          let lines = c.lines.map((l) => [
            +l[0],
            money(l[1] || 0, true) - money(l[2] || 0, true),
          ]);
          check(
            c.lines.every((l) => !!+l[1] !== !!+l[2]),
            "Each row needs one debit or credit",
          );
          if (c.id) {
            let old = find(s.journals, c.id);
            check(
              old.state === "Draft" && !s.closed.includes(old.date),
              "Only open drafts can be edited",
            );
            detail = JSON.stringify(old);
            let draft = journal(name(c.memo), lines, {
              state: "Draft",
              manual: true,
            });
            s.journals.pop();
            Object.assign(old, draft, { id: old.id });
          } else journal(name(c.memo), lines, { state: "Draft", manual: true });
          break;
        }
        case "post":
        case "reject":
        case "reverse": {
          need("journal");
          let j = find(s.journals, c.id);
          check(
            j.manual,
            "Use the original workflow to correct system entries",
          );
          if (c.action === "reverse") {
            check(j.state === "Posted" && !j.reversed && !j.reversal);
            let r = journal(
              "Reverse #" + j.id + " · " + name(c.reason),
              j.lines.map(([a, v]) => [a, -v]),
              { reversal: j.id },
            );
            j.reversed = r.id;
          } else {
            check(j.state === "Draft", "Journal already reviewed");
            check(
              j.actor !== user,
              "A second authorized user must review this journal",
            );
            if (admin && c.reviewToday === true && j.date < d && d === day()) {
              if (c.action === "post") {
                j.requestDate = j.date;
                j.date = d;
              }
            } else check(!dateLocked(s, j.date), "Original journal period is locked");
            j.state = c.action === "post" ? "Posted" : "Rejected";
            j.reviewedBy = user;
            j.reason = c.reason || "";
          }
          break;
        }
        case "employeeCategory": {
          requirePerm("employees.categories.manage");
          workSchedule.init(s);
          detail = c.op === "delete"
            ? workSchedule.deleteCategory(s, c, check)
            : workSchedule.saveCategory(s, c, check, (v, label, max = 80) => name(v).slice(0, max));
          break;
        }
        case "employeeWork": {
          requirePerm("employees.work.manage");
          workSchedule.init(s);
          detail = workSchedule.saveWork(s, { ...c, actor: user }, check, name, () => attendance.recalculate(s, { force: true }));
          break;
        }
        case "person": {
          need("employees");
          const txt = (v, fb = "", max = 120) => String(v ?? fb).trim().slice(0, max);
          let prior = c.id ? find(s.people, c.id) : null;
          const code =
            txt(c.code, prior?.code || "EMP-" + String(s.people.length + 1).padStart(4, "0"), 24).toUpperCase() || "EMP-" + String(s.people.length + 1).padStart(4, "0");
          check(
            !s.people.some((x) => x.id !== +c.id && x.code && x.code.toUpperCase() === code.toUpperCase()),
            "Employee code already in use",
          );
          const tin = txt(c.tin, prior?.tin || "", 20);
          check(!tin || /^\d{10}$/.test(tin), "Use the ten digit employee TIN");
          const startDate = txt(c.startDate, prior?.startDate || "", 10);
          const contractEnd = txt(c.contractEnd, prior?.contractEnd || "", 10);
          for (const v of [startDate, contractEnd].filter(Boolean))
            check(/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)), "Check contract dates");
          check(!startDate || !contractEnd || startDate <= contractEnd, "Contract end must be after the start date");
          const email = txt(c.email, prior?.email || "", 120);
          if (email) check(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), "Check employee email");
          const leaveDays = Number(c.leaveDays ?? prior?.leaveDays ?? 0);
          check(Number.isInteger(leaveDays) && leaveDays >= 0 && leaveDays <= 365, "Annual leave entitlement must be 0–365 days");
          const rawCategory = c.categoryId === undefined ? prior?.categoryId : c.categoryId;
          const categoryId = rawCategory === "" || rawCategory == null ? null : +rawCategory;
          if (categoryId) {
            workSchedule.init(s);
            check(s.employeeCategories.some((x) => x.id === categoryId), "Choose a valid employee category");
          }
          let fields = {
            code,
            name: name(c.name),
            role: name(c.role),
            categoryId,
            salary: c.salary === undefined ? (prior?.salary || 0) : money(c.salary, true),
            meal: c.meal === undefined ? (prior?.meal || 0) : money(c.meal, true),
            active: c.active !== false,
            mealRates: prior?.mealRates ? { ...prior.mealRates } : {},
            phone: txt(c.phone, prior?.phone || "", 40),
            email,
            tin,
            pensionNo: txt(c.pensionNo, prior?.pensionNo || "", 40),
            department: txt(c.department, prior?.department || "", 80),
            startDate,
            contractType: ["Permanent", "Contract", "Probation", "Daily"].includes(txt(c.contractType, prior?.contractType || "Permanent", 20))
              ? txt(c.contractType, prior?.contractType || "Permanent", 20)
              : "Permanent",
            contractEnd,
            bankName: txt(c.bankName, prior?.bankName || "", 80),
            bankAccount: txt(c.bankAccount, prior?.bankAccount || "", 40),
            address: txt(c.address, prior?.address || "", 200),
            emergencyName: txt(c.emergencyName, prior?.emergencyName || "", 80),
            emergencyPhone: txt(c.emergencyPhone, prior?.emergencyPhone || "", 40),
            leaveDays,
            pensionable:
              c.pensionable === undefined
                ? prior?.pensionable !== false
                : c.pensionable === true || c.pensionable === "true" || c.pensionable === "on" || c.pensionable === "1",
            notes: txt(c.notes, prior?.notes || "", 300),
            documents: prior?.documents || [],
          };
          for (let [id, rate] of Object.entries(c.mealRates || {})) {
            find(s.products, id);
            check(Number.isInteger(+rate) && +rate >= 0 && +rate <= 100);
            fields.mealRates[id] = +rate;
          }
          if (c.mealRates !== undefined) {
            // Explicit meal-rate update replaces the previous map.
            fields.mealRates = {};
            for (let [id, rate] of Object.entries(c.mealRates || {})) {
              find(s.products, id);
              check(Number.isInteger(+rate) && +rate >= 0 && +rate <= 100);
              fields.mealRates[id] = +rate;
            }
          }
          if (prior) {
            const changed = (keys) => keys.some((k) => JSON.stringify(prior[k] ?? null) !== JSON.stringify(fields[k] ?? null));
            if (changed(["code", "name", "role", "categoryId", "phone", "email", "tin", "pensionNo", "department", "startDate", "contractType", "contractEnd", "bankName", "bankAccount", "address", "emergencyName", "emergencyPhone", "leaveDays", "notes"])) {
              requirePerm("employees.edit.basic");
            }
            if (changed(["salary", "meal", "mealRates", "pensionable"])) requirePerm("employees.edit.compensation");
            if (!!prior.active !== !!fields.active)
              requirePerm(fields.active ? "employees.activate" : "employees.deactivate");
            check(
              !prior.cash || (fields.active && fields.role === prior.role),
              "Settle cash first",
            );
            detail = JSON.stringify(prior);
            Object.assign(prior, fields);
          } else {
            requirePerm("employees.create");
            add(s.people, { ...fields, cash: 0 });
            s.penalties ||= [];
            s.leaves ||= [];
          }
          break;
        }
        case "employeeDoc": {
          const p = find(s.people, c.person);
          const exp = String(c.expiry || "").trim();
          if (exp) check(/^\d{4}-\d{2}-\d{2}$/.test(exp), "Check document expiry date");
          p.documents ||= [];
          p.documents.push({
            id: (p.documents.at(-1)?.id || 0) + 1,
            name: name(c.docType).slice(0, 80),
            number: String(c.docNumber || "").trim().slice(0, 80),
            expiry: exp,
            verified: c.verified === true || c.verified === "true" || c.verified === "on" || c.verified === "1",
            notes: String(c.notes || "").trim().slice(0, 200),
            actor: user,
            at: new Date().toISOString(),
          });
          detail = p.name + " · " + c.docType;
          break;
        }
        case "punch": {
          need("employees");
          let p = find(s.people, c.id);
          check(p.active);
          let last = s.attendance.filter((a) => a.person === p.id).at(-1);
          add(s.attendance, {
            person: p.id,
            name: p.name,
            time: new Date().toISOString(),
            type: last?.type === "In" ? "Out" : "In",
          });
          attendance.recalculate(s);
          break;
        }
        case "attendanceShift":
          detail = attendance.saveShift(s, c);
          break;
        case "attendanceGroup":
          detail = attendance.saveGroup(s, c);
          break;
        case "attendanceAssign":
          detail = attendance.saveAssignment(s, c);
          break;
        case "attendanceMap":
          detail = attendance.saveMapping(s, c);
          break;
        case "attendanceHoliday":
          detail = attendance.saveHoliday(s, c);
          break;
        case "attendanceCorrection":
          detail = attendance.saveCorrection(s, c, user);
          break;
        case "attendanceRecalculate":
          attendance.recalculate(s, { force: true });
          detail = "Attendance recalculated";
          break;
        case "attendancePolicy":
          authorize();
          detail = attendance.savePolicy(s, c);
          break;
        case "attendanceCollector":
          authorize();
          if (c.op === "enable") detail = attendance.collectorEnable(s, c, user);
          else if (c.op === "disable") detail = attendance.collectorDisable(s, c, user);
          else check(false, "Choose enable or disable");
          break;
        case "leave": {
          const p = find(s.people, c.person);
          check(p.active, "Employee is inactive");
          const type = String(c.type || "Annual");
          check(["Annual", "Sick", "Unpaid", "Other"].includes(type), "Choose a leave type");
          check(/^\d{4}-\d{2}-\d{2}$/.test(c.from || "") && /^\d{4}-\d{2}-\d{2}$/.test(c.to || ""), "Choose leave start and end dates");
          check(c.from <= c.to, "Leave end must be on or after the start date");
          const days = eachDate(c.from, c.to).length;
          check(days >= 1 && days <= 60, "Leave request must be 1–60 days");
          if (type === "Annual" && p.leaveDays > 0) {
            const used = s.leaves
              .filter((l) => l.person === p.id && l.type === "Annual" && !["Rejected", "Cancelled"].includes(l.state) && l.from.slice(0, 4) === c.from.slice(0, 4))
              .reduce((a, l) => a + l.days, 0);
            check(used + days <= p.leaveDays, "Annual leave balance exceeded (" + (p.leaveDays - used) + " days remaining)");
          }
          const req = add(s.leaves, {
            person: p.id,
            name: p.name,
            type,
            from: c.from,
            to: c.to,
            days,
            reason: name(c.reason).slice(0, 200),
            state: "Requested",
          });
          detail = p.name + " · " + type + " · " + days + "d";
          break;
        }
        case "reviewLeave": {
          const l = find(s.leaves, c.id);
          check(l.actor!==user && l.state === "Requested", "Leave request has already been reviewed");
          check(["Approved", "Rejected"].includes(c.decision), "Choose Approve or Reject");
          l.state = c.decision;
          l.reviewedBy = user;
          l.reviewedAt = new Date().toISOString();
          l.reviewNote = String(c.note || "").trim().slice(0, 200);
          detail = l.name + " · " + c.decision;
          break;
        }
        case "penalty": {
          const p = find(s.people, c.person);
          check(p.active, "Employee is inactive");
          const amount = money(c.amount);
          const due = String(c.responseDue || "").trim();
          if (due) check(/^\d{4}-\d{2}-\d{2}$/.test(due), "Check response due date");
          const pen = add(s.penalties, {
            person: p.id,
            name: p.name,
            amount,
            reason: name(c.reason).slice(0, 200),
            evidence: String(c.evidence || "").trim().slice(0, 200),
            responseDue: due,
            state: "Draft",
          });
          detail = p.name + " · ETB " + (amount / 100).toFixed(2);
          break;
        }
        case "approvePenalty": {
          const pen = find(s.penalties, c.id);
          check(pen.state === "Draft", "Penalty has already been reviewed");
          check(pen.actor !== user, "A second authorized user must review a penalty");
          check(["Approved", "Rejected"].includes(c.decision), "Choose Approve or Reject");
          pen.state = c.decision;
          pen.reviewedBy = user;
          pen.reviewedAt = new Date().toISOString();
          pen.reviewNote = String(c.note || "").trim().slice(0, 200);
          detail = pen.name + " · " + c.decision;
          break;
        }
        case "payroll": {
          need("payroll");
          const period = attendance.parsePeriod(c.period);
          const includeAttendance = c.includeAttendance === true || c.includeAttendance === "true" || c.includeAttendance === "on" || c.includeAttendance === 1;
          const applyPenalties = includeAttendance && (c.applyPenalties === true || c.applyPenalties === "true" || c.applyPenalties === "on" || c.applyPenalties === 1);
          if (includeAttendance && c.android) check(false, "Attendance payroll adjustments can only be applied on the desktop app");
          const targets =
            c.id === "all" || c.all
              ? s.people.filter((p) => p.active && p.salary > 0)
              : [find(s.people, c.id)];
          check(targets.length > 0, "No active salaried employees");
          const monthStart = period.start;
          const monthEnd = period.end;
          let made = 0;
          for (const p of targets) {
            check(
              p.active && p.salary && !s.payroll.some((x) => {
                if (x.person !== p.id) return false;
                if (x.period === period.key) return true;
                const r = attendance.payrollRange(x);
                return r && r.start <= period.end && r.end >= period.start;
              }),
              "Invalid or duplicate payroll for " + p.name,
            );
            const unpaidLeaveDates = new Set();
            for (const l of s.leaves.filter((l) => l.person === p.id && l.type === "Unpaid" && l.state === "Approved" && l.from <= monthEnd && l.to >= monthStart))
              for (const day of eachDate(l.from > monthStart ? l.from : monthStart, l.to < monthEnd ? l.to : monthEnd))
                unpaidLeaveDates.add(day);
            const unpaidLeaveDays = Math.min(period.days, unpaidLeaveDates.size);
            let att = null;
            if (includeAttendance)
              att = attendance.payrollSummary(s, p, period, { includeAttendance: true, applyPenalties });
            const unpaidAbsenceDays = att ? att.unpaidAbsenceDays : 0;
            const unpaidDays = Math.min(period.days, unpaidLeaveDays + unpaidAbsenceDays);
            const base = p.salary;
            const pagume = period.calendar === "Ethiopian" && period.month === 13;
            const pagumeMode = s.attendanceConfig?.pagumeMode || "separate-prorated";
            let g;
            if (pagume && pagumeMode === "separate-prorated")
              g = Math.round((base * Math.max(0, period.days - unpaidDays)) / 30);
            else if (pagume)
              g = Math.round((base * Math.max(0, period.days - unpaidDays)) / period.days);
            else g = unpaidDays ? Math.round((base * (30 - unpaidDays)) / 30) : base;
            const [, rate, offset] = [
              [200000, 0, 0],
              [400000, 15, 300],
              [700000, 20, 500],
              [1000000, 25, 850],
              [1400000, 30, 1350],
              [Infinity, 35, 2050],
            ].find(([max]) => g <= max);
            const tax = Math.round((g * rate) / 100) - offset * 100;
            const pensionable = p.pensionable !== false;
            const employee = pensionable ? Math.round(g * 0.07) : 0;
            const employer = pensionable ? Math.round(g * 0.11) : 0;
            const pens = s.penalties.filter((x) => x.person === p.id && x.state === "Approved" && !x.payrollId &&
              !s.payroll.some(row=>row.state==="Draft" && row.penaltyIds?.includes(x.id)));
            const penalty = pens.reduce((a, x) => a + x.amount, 0);
            let attendanceDeduction = 0;
            if (att && applyPenalties) {
              const policy = attendance.policyFor(s, period.end);
              attendance.capDeduction(att, g, policy.maxDeductionPercent);
              const available = Math.max(0, g - tax - employee - penalty);
              attendanceDeduction = Math.min(att.deduction, available);
              if (attendanceDeduction < att.deduction) {
                let remain = attendanceDeduction;
                const lines = [];
                for (const line of att.lines || []) {
                  const amt = Math.min(line.amount, remain);
                  if (amt > 0) lines.push({ ...line, amount: amt });
                  remain -= amt;
                  if (remain <= 0) break;
                }
                att.lines = lines;
                att.capApplied = true;
              }
              att.deduction = attendanceDeduction;
            }
            const net = g - tax - employee - penalty - attendanceDeduction;
            check(net >= 0, "Deductions exceed net pay for " + p.name);
            add(s.payroll, {
              person: p.id,
              name: p.name,
              period: period.key,
              calendar: period.calendar,
              periodLabel: period.label,
              periodStart: period.start,
              periodEnd: period.end,
              periodDays: period.days,
              baseSalary: base,
              unpaidDays,
              unpaidLeaveDays,
              unpaidAbsenceDays,
              gross: g,
              pensionable,
              tax,
              employee,
              employer,
              penalty,
              penaltyIds: pens.map((x) => x.id),
              attendanceDeduction,
              attendance: att,
              net,
              state: "Draft",
            });
            made++;
          }
          detail = period.label + " · " + made + (made === 1 ? " employee" : " employees");
          break;
        }
        case "release": {
          need("pay");
          let p = find(s.payroll, c.id);
          check(
            p.actor !== user && p.state === "Draft",
            "Requires a different reviewer and open draft",
          );
          check(p.net >= 0, "Net pay cannot be negative");
          journal("Payroll " + p.period + " · " + p.name, [
            [5020, p.gross],
            [5030, p.employer],
            [2050, -p.employer - p.employee],
            [2040, -p.tax],
            [2030, -p.net],
            ...(p.penalty ? [[4020, -p.penalty]] : []),
            ...(p.attendanceDeduction ? [[4030, -p.attendanceDeduction]] : []),
          ]);
          p.state = "Posted";
          p.postedBy = user;
          p.postedAt = new Date().toISOString();
          for (const pen of s.penalties.filter((x) => (p.penaltyIds || []).includes(x.id))) {
            pen.state = "Deducted";
            pen.payrollId = p.id;
          }
          break;
        }
        case "loan": {
          need("pay");
          let p = find(s.people, c.person),
            n = money(c.amount);
          check(
            p.active && balance(1000) >= n,
            "Check employee and safe balance",
          );
          s.loans ??= [];
          detail = name(c.reason);
          let l = add(s.loans, {
            person: p.id,
            name: p.name,
            principal: n,
            remaining: n,
            reason: detail,
            history: [],
          });
          journal("Staff loan #" + l.id + " · " + p.name, [
            [1100, n],
            [1000, -n],
          ]);
          break;
        }
        case "repay": {
          need("pay");
          let l = find(s.loans || [], c.id),
            n = money(c.amount);
          check(n <= l.remaining, "Repayment exceeds balance");
          l.remaining -= n;
          l.history.push({ date: d, actor: user, amount: n });
          journal("Loan repayment #" + l.id, [
            [1000, n],
            [1100, -n],
          ]);
          break;
        }
        case "cashMove": {
          need("pay");
          let from = +c.from,
            to = +c.to,
            n = money(c.amount);
          check(
            [1000, 1010, 1020, 1040].includes(from) &&
              [1000, 1010, 1020, 1040].includes(to) &&
              from !== to,
            "Choose two different cash accounts",
          );
          check(balance(from) >= n, "Insufficient source balance");
          detail = name(c.reason);
          journal("Internal cash transfer · " + detail, [
            [from, -n],
            [to, n],
          ]);
          break;
        }
        case "countCash": {
          need("close");
          let account = +c.account,
            actual = money(c.amount, true);
          check([1000, 1010, 1020].includes(account));
          let expected = s.journals
            .filter((j) => j.state === "Posted" && j.date <= d && business.activeDrawerEntry(s, account, j))
            .flatMap((j) => j.lines)
            .reduce((n, [a, v]) => n + (a === account ? v : 0), 0);
          s.counts ??= [];
          add(s.counts, {
            account,
            actual,
            expected,
            variance: actual - expected,
            notes: actual === expected ? "" : name(c.reason),
          });
          break;
        }
        case "fund": {
          need("funds");
          let p = find(s.people, c.person),
            n = money(c.amount),
            back = c.kind === "Return";
          check(p.active && p.role === "Waiter");
          check(back ? p.cash >= n : balance(1000) >= n, "Insufficient cash");
          if (back) n = -n;
          p.cash += n;
          cashEvent(c.kind,{waiter:p.id,amount:n});
          add(s.funds, {
            person: p.id,
            name: p.name,
            amount: n,
            kind: back ? "Return" : "Issue",
          });
          journal("Waiter cash · " + p.name, [
            [1030, n],
            [1000, -n],
          ]);
          break;
        }

        case "minimum": {
          check(admin,"Permission denied");
          const line=find(s.stock,c.item);
          const material = s.materials.find(m=>m.materialId===line.materialId);
          const value = c.qty === "" ? null : String(c.qty)==="0" ? 0 : qtyFor(line, c.qty);
          delete line.minimum;
          if (value == null) {
            if (material.stockLimits) delete material.stockLimits.stores[line.store];
          } else {
            material.stockLimits ??= {total:null, stores:{}};
            material.stockLimits.stores[line.store] = value;
          }
          detail=line.name+" · "+line.store+" minimum "+(value == null ? "cleared" : value/1000);
          break;
        }
        case "stock": {
          if(c.op==="materialCategory"){
            check(admin||inventory.locationsOf(s).some(loc=>rights[loc]==="write"),"Stock access required");
            const categories=s.materialCategories||=[];
            const parentOf=(id)=>categories.find(x=>x.id===+id)?.parentId||null;
            const descendants=(id)=>{
              const out=new Set();
              const walk=(pid)=>{
                for(const g of categories)if((g.parentId||null)===pid&&!out.has(g.id)){out.add(g.id);walk(g.id)}
              };
              walk(+id);
              return out;
            };
            if(c.remove||c.delete){
              const current=find(categories,c.id);
              const parent=current.parentId||null;
              for(const g of categories)if((g.parentId||null)===current.id)g.parentId=parent;
              const move=(row)=>{if(row&&+row.materialCategory===current.id)row.materialCategory=parent};
              for(const m of s.materials||[])move(m);
              for(const line of s.stock||[])move(line);
              s.materialCategories=categories.filter(x=>x.id!==current.id);
              if(s.categoryVisibility?.hidden)
                for(const [target,keys] of Object.entries(s.categoryVisibility.hidden)){
                  const next=(keys||[]).filter(k=>String(k)!==String(current.id));
                  if(next.length)s.categoryVisibility.hidden[target]=next;
                  else delete s.categoryVisibility.hidden[target];
                }
              detail="Deleted "+current.name;
              break;
            }
            const label=name(c.name).trim();
            const current=c.id?find(categories,c.id):null;
            const parentId=c.parentId===undefined?(current?.parentId||null):(c.parentId?+c.parentId:null);
            if(parentId){
              find(categories,parentId);
              check(+c.id!==parentId,"A category cannot be its own parent");
              if(c.id)check(!descendants(+c.id).has(parentId),"Choose a parent outside this category");
            }
            check(label&&!categories.some(x=>x.id!==+c.id&&(x.parentId||null)===(parentId||null)&&x.name.toLowerCase()===label.toLowerCase()),"Enter a unique category name");
            if(current){current.name=label;current.parentId=parentId}
            else categories.push({id:categories.reduce((n,x)=>Math.max(n,x.id),0)+1,name:label,parentId});
            detail=label;
            break;
          }
          need("stock");
          let item = name(c.name),
            store = c.store ? name(c.store) : null,
            unit = name(c.unit);
          if(store) check(inventory.locationsOf(s).includes(store));
          else {
            check(inventory.locationsOf(s).some(loc=>rights[loc]==="write"),"Permission denied for inventory");
            check(!s.materials.some(m=>!m.retired&&m.name.toLowerCase()===item.toLowerCase()),"Material already exists");
            const retired=s.materials.find(m=>m.retired&&m.name.toLowerCase()===item.toLowerCase());
            if(retired)check(retired.unit===unit,"Use the previous base unit for retained stock");
          }
          check(
            !s.stock.some((x) => x.name === item && x.store === store),
            "Location already has this item",
          );
          if (store) writable(store);
          const buyingUnit = String(c.buyingUnit || unit).trim() || unit;
          const draft = { name: item, unit, packs: [], defaultPack: null, packTree: null };
          if (c.packTree) units.applyPackTree(s, draft, c.packTree);
          const buyingPriceCents =
            c.buyingPrice === undefined || c.buyingPrice === ""
              ? 0
              : money(c.buyingPrice, true);
          const buyingPrice = units.setBuyingPrice(
            s,
            draft,
            buyingPriceCents,
            buyingUnit,
          );
          const isSpecial = c.special === true || c.special === "on" || c.special === "true";
          const specialItems = isSpecial && Array.isArray(c.specialItems)
            ? stockOps.parseSpecialItems(s, c.specialItems, null)
            : [];
          const definition = {
            materialCategory:c.materialCategory?find(s.materialCategories||[],c.materialCategory).id:null,
            name: item,
            store,
            unit,
            q: 0,
            cost: buyingPrice,
            buyingPrice,
            buyingUnit,
            buyingPriceExact: draft.buyingPriceExact,
            buyingPriceFactor: draft.buyingPriceFactor,
            aliases: String(c.aliases || "")
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
              .slice(0, 12),
            packs: draft.packs,
            packTree: draft.packTree,
            defaultPack: draft.defaultPack,
            allowDecimal: units.parseAllowDecimal(
              c.allowDecimal,
              units.defaultAllowDecimal(s, unit),
            ),
            wastageThreshold: c.wastageThreshold == null || c.wastageThreshold === "" ? 5 : Number(c.wastageThreshold),
            special: isSpecial,
            specialItems,
          };
          units.stockUnits(definition,c);
          check(definition.wastageThreshold >= 0 && definition.wastageThreshold <= 100, "Check wastage threshold");
          const material = productsV2.link(s,definition);
          if(!store && material.retired){
            // Explicitly re-adding a catalog entry preserves stock and historical IDs.
            delete material.retired;
            delete definition.retired;
            for(const row of s.stock.filter(i=>i.materialId===material.materialId))delete row.retired;
            productsV2.syncDefinition(s,definition);
          }
          if(c.processUse!==undefined){check(admin,"Admin required");require("./food-batch").setUse(s,material,c.processUse.enabled,c.processUse.direct)}
          setStockLimits(s, material, c.stockLimits, admin);
          wastage.recordPrice(s, s.materials.find(m=>m.materialId===definition.materialId) || definition, user, new Date().toISOString());
          if(store) add(s.stock,definition);
          break;
        }
        case "deleteMaterial": {
          check(admin,"Admin required");
          const mat=s.materials.find(m=>m.materialId===c.materialId);
          check(mat && !mat.retired && mat.name===c.name && mat.unit===c.unit,"Material changed. Refresh and review.");
          const lines=s.stock.filter(i=>i.materialId===mat.materialId);
          const ids=new Set(lines.map(i=>i.id));
          check(typeof c.removeBalances==="boolean" && Array.isArray(c.removeStock) &&
            (c.removeBalances || !c.removeStock.length),"Confirm stock choice");
          const seen=new Set();
          for(const {id,q} of c.removeStock){
            check(ids.has(id)&&!seen.has(id)&&Number.isSafeInteger(q)&&q>0,"Invalid stock removal");
            seen.add(id);
            const item=find(lines,id);
            movement(id,-q,"Material removed",mat.name);
            s.moves.at(-1).type="Stock adjustment";
            const {value}=fifo.consume(s,item,q);
            if(value)journal("Material removal · "+item.name+" · "+item.store,
              [[stockAccount(item.store,s),-value],[5060,value]]);
          }
          mat.retired=true;
          for(const line of lines){
            line.retired=true;
            if(c.removeBalances && !line.q) line.removedBalance=true;
          }
          for(const list of [s.products,s.staffFoodProducts||[]]){
            for(const p of list){
              if(!p.recipe?.some(([id])=>ids.has(id)))continue;
              if(list===s.products)productsV2.remember(s,p);
              if(ids.has(p.recipe[0][0]))p.cratePack=null;
              if(p.recipeInputs)p.recipeInputs=p.recipeInputs.filter((_,i)=>!ids.has(p.recipe[i]?.[0]));
              p.recipe=p.recipe.filter(([id])=>!ids.has(id));
              p.revision=(p.revision||1)+1;
            }
          }
          detail=mat.name+" · "+seen.size+" stock adjustments";
          break;
        }
        case "materialUpdate": {
          need("stock");
          if(c.op==="mini"){
            check(admin,"Administrator required");
            detail=require("./mini-materials").save(s,c,money);
            break;
          }
          if (c.op === "regroup") {
            check(admin, "Administrator required");
            const categories = s.materialCategories || [];
            const target = find(categories, c.materialCategory);
            const source = c.fromCategory ? find(categories, c.fromCategory).id : null;
            check(source !== target.id, "Choose a different destination category");
            check(Array.isArray(c.materialIds) && c.materialIds.length &&
              c.materialIds.every(id => Number.isSafeInteger(id) && id > 0),
              "Select materials to regroup");
            const ids = new Set(c.materialIds);
            const definitions = s.materials.filter(m => ids.has(m.materialId));
            check(definitions.length === ids.size, "Material unavailable. Refresh and try again.");
            const lines = s.stock.filter(i => ids.has(i.materialId));
            const valid = new Set(categories.map(g => g.id));
            for (const row of [...definitions, ...lines]) {
              if (row.store) writable(row.store);
              const current = valid.has(row.materialCategory) ? row.materialCategory : null;
              check(current === source, "A material changed category. Refresh and review your selection.");
            }
            for (const row of [...definitions, ...lines]) row.materialCategory = target.id;
            detail = "Regroup materials " + [...ids].join(", ") + " from " +
              (source || "Uncategorized") + " to " + target.name + " #" + target.id;
            break;
          }
          if (c.wastageThresholdAll !== undefined) {
            check(admin, "Administrator required");
            const threshold = Number(c.wastageThresholdAll);
            check(threshold >= 0 && threshold <= 100, "Check wastage threshold");
            for (const row of [
              ...(s.materials || []),
              ...(s.stock || []),
            ])
              row.wastageThreshold = threshold;
            detail = "Wastage threshold · all materials";
            if (
              c.item === undefined ||
              c.item === null ||
              c.item === ""
            )
              break;
          }
          const i = materialSource(s, c);
          if(i.store) writable(i.store);
          for(const row of s.stock.filter(row=>row.materialId===i.materialId)) writable(row.store);
          check(inventory.locationsOf(s).some(loc=>rights[loc]==="write"),"Permission denied");
          if (c.name !== undefined) {
            const nextName = name(c.name);
            check(nextName && nextName.length <= 120, "Enter material name");
            i.name = nextName;
          }
          if (c.unit !== undefined) {
            const nextUnit = name(c.unit);
            check(nextUnit, "Choose base unit");
            i.unit = nextUnit;
          }
          if (c.aliases !== undefined)
            i.aliases = String(c.aliases || "")
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
              .slice(0, 12);
          if (c.packTree !== undefined) {
            if (c.packTree) units.applyPackTree(s, i, c.packTree);
            else {
              i.packTree = null;
              i.packs = [];
              i.defaultPack = null;
            }
          }
          units.stockUnits(i,c);
          if (c.defaultPack) {
            find(i.packs || [], c.defaultPack);
            i.defaultPack = +c.defaultPack;
          }
          if (c.allowDecimal !== undefined)
            i.allowDecimal = units.parseAllowDecimal(c.allowDecimal, i.allowDecimal !== false);
          if(c.materialCategory!==undefined)i.materialCategory=c.materialCategory?find(s.materialCategories||[],c.materialCategory).id:null;
          if (c.wastageThreshold !== undefined) {
            const threshold = Number(c.wastageThreshold);
            check(threshold >= 0 && threshold <= 100, "Check wastage threshold");
            i.wastageThreshold = threshold;
          }
          if (c.special !== undefined) {
            const special = c.special === true || c.special === "on" || c.special === "true";
            i.special = special;
            if (!special) i.specialItems = [];
            else if (c.specialItems !== undefined)
              i.specialItems = stockOps.parseSpecialItems(s, c.specialItems, i.materialId);
          } else if (c.specialItems !== undefined) {
            i.specialItems = stockOps.parseSpecialItems(s, c.specialItems, i.materialId);
            if (i.specialItems.length) i.special = true;
          }
          check(
            !s.materials.some(
              (m) =>
                m.materialId !== i.materialId &&
                m.name.toLowerCase() === i.name.toLowerCase() &&
                m.unit === i.unit,
            ) &&
              !s.stock.some(
                (row) =>
                  row.materialId !== i.materialId &&
                  row.name.toLowerCase() === i.name.toLowerCase() &&
                  row.unit === i.unit,
              ),
            "Material already exists",
          );
          for (const row of s.stock.filter(
            (row) => row.materialId === i.materialId,
          )) {
            check(
              !s.stock.some(
                (other) =>
                  other !== row &&
                  other.materialId !== i.materialId &&
                  other.store === row.store &&
                  other.name.toLowerCase() === i.name.toLowerCase() &&
                  other.unit === i.unit,
              ),
              "Location already has this item",
            );
          }
          if (c.buyingPrice !== undefined && c.buyingPrice !== "") {
            const priceCents = money(c.buyingPrice, true);
            const nextUnit = String(c.buyingUnit || i.buyingUnit || i.unit).trim() || i.unit;
            const currentRate = units.buyingRate(i);
            const changedPrice =
              priceCents !== currentRate.priceCents ||
              nextUnit !== (currentRate.unit || i.unit);
            if (changedPrice)
              check(admin || canAct("materialPrice"), "Permission denied: Edit material buying price");
            units.setBuyingPrice(s, i, priceCents, nextUnit);
            wastage.recordPrice(s, i, user, new Date().toISOString());
          } else if (c.unit !== undefined && i.buyingPrice != null) {
            i.buyingUnit = i.unit;
            i.buyingPriceExact = i.buyingPrice;
            i.buyingPriceFactor = 1000;
          }
          if(c.processUse!==undefined){check(admin,"Admin required");require("./food-batch").setUse(s,i,c.processUse.enabled,c.processUse.direct)}
          setStockLimits(s, s.materials.find(m=>m.materialId===i.materialId), c.stockLimits, admin);
          productsV2.syncDefinition(s,i,["name","unit","materialCategory","aliases","packTree","packs","defaultPack","displayUnit","entryUnits","allowDecimal","wastageThreshold","buyingPrice","buyingUnit","buyingPriceExact","buyingPriceFactor","special","specialItems"]);
          for(const row of s.stock.filter(row=>row.materialId===i.materialId)) fifo.refreshItem(s,row);
          detail = i.name;
          break;
        }
        case "materialPrice": {
          need("stock");
          const i = materialSource(s, c);
          if(i.store) writable(i.store);
          for(const row of s.stock.filter(row=>row.materialId===i.materialId)) writable(row.store);
          check(inventory.locationsOf(s).some(loc=>rights[loc]==="write"),"Permission denied");
          const buyingUnit = String(c.buyingUnit || i.unit).trim() || i.unit;
          units.setBuyingPrice(
            s,
            i,
            money(c.buyingPrice, true),
            buyingUnit,
          );
          productsV2.syncDefinition(s,i,["buyingPrice","buyingUnit","buyingPriceExact","buyingPriceFactor"]);
          wastage.recordPrice(s, i, user, new Date().toISOString());
          for(const row of s.stock.filter(row=>row.materialId===i.materialId)) fifo.refreshItem(s,row);
          detail = i.name;
          break;
        }
        case "unitCatalog": {
          check(admin, "Permission denied");
          const next = Array.isArray(c.units) ? c.units : [];
          check(next.length && next.length <= 80, "Add between 1 and 80 units");
          const cleaned = next.map((u, i) => ({
            id: +u.id || i + 1,
            name: name(u.name),
            family: ["mass", "volume", "count", "pack"].includes(u.family)
              ? u.family
              : "count",
            factor: u.family === "pack" ? 0 : Number(u.factor),
            aliases: String(u.aliases || "")
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
              .slice(0, 12),
          }));
          units.assertCatalog(cleaned);
          s.units = cleaned;
          detail = cleaned.length + " units";
          break;
        }
        case "deleteHierarchy": {
          check(admin,"Admin required");
          const tree=find(s.packTrees,c.id);
          // RPC encoders can reorder object fields. Compare the ordered levels,
          // including aliases, independently of object key order.
          check(tree.name===c.name && Array.isArray(c.levels) && tree.levels.length===c.levels.length &&
            tree.levels.every((level,index)=>{
              const other=c.levels[index];
              return other && level.label===other.label && level.count===other.count &&
                JSON.stringify(level.aliases||[])===JSON.stringify(other.aliases||[]);
            }),"Hierarchy changed. Refresh and review.");
          units.reapplyTree(s,tree,true);
          s.lastTreeId=Math.max(s.lastTreeId||0,tree.id);
          s.packTrees=s.packTrees.filter(t=>t!==tree);
          detail=tree.name;
          break;
        }
        case "pack": {
          if (!c.item) {
            check(admin || canAct("pack") || canAct("unitCatalog"), "Permission denied");
            const tree = {
              id: c.id ? find(s.packTrees, c.id).id : 0,
              name: name(c.name),
              baseUnit: name(c.baseUnit),
              levels: (Array.isArray(c.levels) ? c.levels : []).map((level) => ({
                label: name(level.label),
                count: Number(level.count),
                aliases: units.parseAliases(level.aliases),
              })),
            };
            units.assertTree(tree, s.packTrees);
            if (c.id) {
              const current = find(s.packTrees, c.id);
              Object.assign(current, tree, { id: current.id });
              units.reapplyTree(s, current);
              detail = current.name;
            } else {
              const saved = add(s.packTrees, {
                id: Math.max(s.lastTreeId||0,...s.packTrees.map(t=>t.id))+1,
                name: tree.name,
                baseUnit: tree.baseUnit,
                levels: tree.levels,
              });
              detail = saved.name;
            }
            break;
          }
          need("stock");
          let i = find(s.stock, c.item),
            label = name(c.label);
          writable(i.store);
          i.packs ??= [];
          check(
            label !== i.unit && !i.packs.some((p) => p.label === label),
            "Unit already exists",
          );
          let factor =
            (qty(c.factor) *
              (c.parent ? find(i.packs, c.parent).factor : 1000)) /
            1000;
          check(
            Number.isSafeInteger(factor) && factor > 0,
            "Factor cannot be represented in base units",
          );
          const pack = {
            id: i.packs.length + 1,
            label,
            factor,
            aliases: String(c.aliases || "")
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
              .slice(0, 8),
          };
          i.packs.push(pack);
          if (c.makeDefault || !i.defaultPack) i.defaultPack = pack.id;
          detail = label + " = " + factor / 1000 + " " + i.unit;
          break;
        }
        case "asset":
        case "purchase": {
          need("purchases");
          const invoice = c.invoice;
          let ref = flow?.post && invoice==="Invoice" && !c.ref ? "" : purchaseRef(invoice, c.ref);
          const supplierRec = takeSupplier(c);
          let supplier = supplierRec.name,
            tin = supplierRec.tin || String(c.tin || "").trim();
          const supplierId = supplierRec.id;
          if(invoice==="Invoice"&&!flow)purchasing.assertUnique(s,purchasing.identity(s,{ref,tin,supplierId}));
          check(
            !s.purchases.some(
              (x) =>
                ref && x.ref === ref &&
                ((tin && x.tin === tin) ||
                  x.supplier.toLowerCase() === supplier.toLowerCase()) &&
                x.state !== "Reversed",
            ),
            "Duplicate supplier reference",
          );
          if(c.action==="asset"){
            check(c.pricingVersion == null, "Versioned pricing is only supported for inventory purchases");
            const tag=name(c.tag).toUpperCase(),net=lineAmount(c),vat=0;
            const lifeMonths=Number(c.lifeMonths||60);
            const salvage=money(c.salvage||0,true);
            check(Number.isInteger(lifeMonths)&&lifeMonths>=1&&lifeMonths<=600,"Useful life must be 1–600 months");
            check(salvage<net,"Salvage value must be less than cost");
            check(!s.purchases.some(b=>b.tag===tag&&b.state!=="Reversed"),"Asset tag already registered");
            const asset=add(s.purchases,{kind:"Asset",tag,item:name(c.item),store:name(c.location),unit:"asset",qty:1000,supplier,supplierId,tin,ref,net,vat,invoice,lifeMonths,salvage,accumulated:0,depreciationMonths:0,lastDepreciated:"",documents:[],state:"Paid"});
            const memo="Equipment · "+tag+" · "+ref;
            let paid;
            if(c.op==="buy"){
              check(admin && d===day(),"Admin required today");
              check(net===money(c.price)*Number(c.qty),"Check purchase total");
              const account=Number(c.source);
              check([1000,1040].includes(account) && balance(account)>=net,"Insufficient safe or bank balance");
              asset.qty=Number(c.qty)*1000;
              detail=fixedAssets.apply({s,c,admin,add,check,find,journal,money,u,d,purchase:asset});
              paid={account,entry:journal(memo,[[1200,net],[account,-net]])};
            }else paid=paidPurchaseJournal(memo,[[1200,net]]);
            asset.paymentAccount=paid.account;
            asset.journalId=paid.entry.id;
            asset.journal=paid.entry.id;
            break;
          }
          let input = c.allocations || [c];
          check(
            input.length && input.length <= 100,
            "Choose up to 100 allocations",
          );
          check(
            c.pricingVersion == null || c.pricingVersion === 1,
            "Unsupported purchase pricing version",
          );
          const hasOverride = input.some(
            (row) => row.overridePrice !== undefined && row.overridePrice !== null && row.overridePrice !== "",
          );
          check(
            !hasOverride || c.pricingVersion === 1,
            "Price overrides require pricingVersion 1",
          );
          check(
            !c.extractionId || (!hasOverride && c.pricingVersion == null),
            "Receipt imports keep their extracted prices",
          );
          // Older authorized clients and receipt imports supplied line totals.
          // Omitting the version must never grant permission to set prices.
          const serverPriced = !c.extractionId &&
            (!canAct("purchasePriceOverride") ||
              c.pricingVersion === 1 ||
              input.some(row => row.amount == null));
          const posted = receivePurchaseLines(input, ref, supplier, serverPriced);
          const allocations = posted.allocations,
            net = posted.net,
            vat = 0;
          if (c.gross !== undefined && c.gross !== null && c.gross !== "")
            check(
              net === money(c.gross),
              "Allocation total must equal the purchase total",
            );
          let extraction = null;
          if (c.extractionId) {
            extraction = find(s.extractions, c.extractionId);
            check(extraction.state !== "Posted", "This receipt suggestion has already been posted");
          }
          let first = allocations[0];
          const documents = [];
          if (extraction?.image) {
            documents.push({
              id: 1,
              kind: invoice === "Invoice" ? "Invoice" : "Other",
              fileName: extraction.fileName || "receipt",
              mime: extraction.mime || "image/jpeg",
              hash: extraction.imageHash,
              bytes: Buffer.from(extraction.image, "base64").length,
              data: extraction.image,
              actor: user,
              at: new Date().toISOString(),
            });
          }
          const batch = add(s.purchases, {
            ...first,
            supplier,
            supplierId,
            tin,
            ref,
            allocations,
            net,
            vat,
            invoice,
            extractionId: extraction ? extraction.id : null,
            documents,
            state: "Paid",
            ...(serverPriced ? { pricingVersion: 1 } : {}),
          });
          if (extraction) {
            extraction.state = "Posted";
            extraction.purchaseId = batch.id;
            extraction.postedBy = user;
            extraction.postedAt = new Date().toISOString();
          }
          flow?.after(batch);
          if(batch.purchaseType) for(const [line,a] of allocations.entries()){
            const layer=s.batches.find(x=>x.id===a.batchId);
            if(layer)layer.origin={purchaseId:batch.id,type:batch.purchaseType,batchId:layer.id,line:line+1};
          }
          const variance=flow?.payment?.difference||0;
          if(variance){
            let code=s.paymentDifferenceAccount;
            if(!code){
              code=2060;
              while(s.accounts[code])code++;
              s.paymentDifferenceAccount=code;
              s.accounts[code]="Purchase payment differences";
            }
            batch.differenceAccount=code;
          }
          const paid = paidPurchaseJournal("Purchase · " + supplier + " " + ref, [
            ...(variance?[[batch.differenceAccount,variance]]:[]),
            ...stockLinesByStore(
              allocations.map((a) => ({ store: a.store, value: a.net })),
            ),
          ]);
          batch.paymentAccount = paid.account;
          batch.journalId = paid.entry.id;
          batch.journal = paid.entry.id;
          const overrides = new Set(allocations.filter(a => a.priceSource === "Override").map(a => {
            const old = a.originalPrice;
            return a.item + " · ETB " + (old.priceCents / 100).toFixed(2) + "/" + old.unit +
              " → ETB " + (a.priceCents / 100).toFixed(2) + "/" + a.enteredUnit;
          }));
          detail = ref + " · Paid ETB " + (net / 100).toFixed(2) +
            (overrides.size ? " · Price override · " + [...overrides].join(", ") : "");
          break;
        }
        case "purchaseDoc": {
          need("purchases");
          const b = find(s.purchases, c.id);
          check(b.state !== "Reversed", "Reversed purchases cannot take documents");
          if(b.purchaseType==="Pending documents" || b.documentsCompletedAt){
            check(u.role==="Finance & Accounting","Finance & Accounting required for additional documents");
            check(c.kind!=="Invoice","Use Complete documents for a receipt");
          }
          if(b.purchaseType){
            const reserve=(b.purchaseType==="Pending documents"?3:0)+Number(b.slipStatus!=="Bank slip attached")+Number(b.checkStatus==="Pending")+(b.purchaseType==="Purchase voucher"?["Seller ID front","Seller ID back"].filter(k=>!b.documents.some(x=>x.kind===k)).length:0);
            check((b.documents||[]).length<20-reserve,"Reserve space for missing payment documents");
          }
          if(["Bank slip pending","Bank slip in review"].includes(b.slipStatus))
            check((b.documents||[]).length<19,"Reserve the final document slot for the bank slip");
          const kind = String(c.kind || "Other");
          if(c.fileId){
            const f=files.read(c.fileId,user,admin);
            check(["Other","Withholding","Other payment"].includes(f.kind),"Use the invoice review form");
            if(!admin)for(const row of b.allocations||[])writable(row.store);
            b.documents||=[];
            check(b.documents.length<20,"Maximum 20 documents");
            if(!b.documents.some(x=>x.fileId===f.id))b.documents.push({id:b.documents.length+1,fileId:f.id,kind:f.kind,mime:f.mime,hash:f.hash,fileName:f.fileName,bytes:f.size,actor:user,at:new Date().toISOString()});
            break;
          }
          check(
            ["Invoice", "Withholding", "Other payment", "Other"].includes(kind),
            "Choose a document type",
          );
          const mime = String(c.mime || "");
          check(
            ["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(mime),
            "Choose a JPEG, PNG, WebP or PDF file",
          );
          const data = String(c.data || "");
          check(data && data.length < 6_000_000, "Choose a file under 4 MB");
          const buf = Buffer.from(data, "base64");
          check(buf.length > 0 && buf.length <= 4_000_000, "Choose a file under 4 MB");
          b.documents ||= [];
          check(b.documents.length < 20, "This purchase already has 20 documents");
          b.documents.push({
            id: (b.documents.at(-1)?.id || 0) + 1,
            kind,
            fileName: String(c.fileName || "document").trim().slice(0, 120) || "document",
            mime,
            hash: require("node:crypto").createHash("sha256").update(buf).digest("hex"),
            bytes: buf.length,
            data,
            actor: user,
            at: new Date().toISOString(),
          });
          detail = b.ref + " · " + kind;
          break;
        }
        case "cancelPurchase": {
          need("pay");
          let b = find(s.purchases, c.id);
          check(
            ["Unpaid", "Recorded", "Paid"].includes(b.state) && !s.closed.includes(b.date),
            "Only recorded bills in open periods can be reversed",
          );
          check(!b.fixedId,"Use the fixed asset register for linked equipment");
          check(!b.accumulated, "Asset has depreciation posted. Use disposal workflow.");
          check(!b.orderId, "PO-linked receipts are corrected through the purchase order workflow");
          check(!(s.supplierReturns || []).some(r => r.purchaseId === b.id && r.state === "Posted"),
            "This purchase already has a supplier return");
          detail = name(c.reason);
          const settlementAccount = purchasePaymentAccountFor(b);
          for (let row of b.kind==="Asset"?[]:b.allocations || [b]) {
            let i = find(s.stock, row.itemId);
            check(
              row.move ===
                s.moves
                  .filter((x) => x.store === i.store && x.item === i.name)
                  .at(-1)?.id,
              "Stock moved after receiving. Use a supplier return.",
            );
            movement(
              i.id,
              -row.qty,
              "Reverse receipt " + b.ref + " · " + detail,
            );
            if (row.batchId) fifo.reverseBatch(s, i, row.batchId, row.qty);
            else i.cost = row.priorCost;
            fifo.refreshItem(s, i);
          }
          for(const q of s.purchaseReviews||[])if(q.purchaseId===b.id&&q.state==="Pending")q.state="Cancelled";
          b.state = "Reversed";
          b.reversedBy = user;
          b.reason = detail;
          const reverseStock =
            b.kind === "Asset"
              ? [[1200, -b.net]]
              : stockLinesByStore(
                  (b.allocations || [b]).map((row) => ({
                    store: row.store || find(s.stock, row.itemId).store,
                    value: -row.net,
                  })),
                );
          const reversal = journal("Reverse purchase " + b.ref + " · " + detail, [
            ...reverseStock,
            [1090, -b.vat],
            ...(b.payment?.difference?[[b.differenceAccount,-b.payment.difference]]:[]),
            [settlementAccount, (b.payment?.difference ? b.payment.actual : (b.net + b.vat))],
          ]);
          b.reversedJournalId = reversal.id;
          break;
        }
        case "payBill": {
          check(false, "Purchases are recorded without a separate payment");
          break;
        }
        case "order": {
          const supplierRec = takeSupplier(c);
          check(supplierRec.active, "Supplier is inactive");
          const input = c.lines || [];
          check(Array.isArray(input) && input.length && input.length <= 50, "Add at least one order line");
          check(["Invoice", "Non-invoice"].includes(c.invoice || "Invoice"), "Choose Invoice or Non-invoice");
          const expectedDate = c.expectedDate || d;
          check(/^\d{4}-\d{2}-\d{2}$/.test(expectedDate) && !Number.isNaN(Date.parse(expectedDate)), "Check expected date");
          const seen = new Set();
          let lines = [], net = 0, vat = 0;
          for (const row of input) {
            const i = productsV2.source(s,row.item);
            check(!seen.has(i.id), "Combine repeated materials in the order");
            seen.add(i.id);
            const pack = row.pack ? find(i.packs || [], row.pack) : null;
            const q = pack
              ? Math.round((qtyFor(i, row.qty) * pack.factor) / 1000)
              : row.unit
                ? (qtyFor(i, row.qty), units.toBaseMilli(s, i, row.qty, row.unit))
                : qtyFor(i, row.qty),
              amount = lineAmount(row),
              tax = 0;
            check(Number.isSafeInteger(q) && q > 0, "Check pack conversion precision");
            lines.push({ item: i.id, name: i.name, store: i.store, unit: i.unit, qty: q, net: amount, vat: tax, receivedQty: 0, receivedNet: 0, receivedVat: 0 });
            net += amount;
            vat += tax;
          }
          const o = add(s.orders, {
            supplierId: supplierRec.id,
            supplier: supplierRec.name,
            tin: supplierRec.tin || "",
            invoice: c.invoice || "Invoice",
            expectedDate,
            notes: String(c.notes || "").trim().slice(0, 300),
            lines,
            net,
            vat,
            state: "Draft",
            receipts: [],
          });
          detail = "PO-" + String(o.id).padStart(4, "0");
          break;
        }
        case "approveOrder": {
          const o = find(s.orders, c.id);
          check(o.state === "Draft", "Only a draft purchase order can be approved");
          check(o.actor !== user, "A second authorized user must approve this purchase order");
          o.state = "Approved";
          o.approvedBy = user;
          o.approvedAt = new Date().toISOString();
          detail = "PO-" + String(o.id).padStart(4, "0");
          break;
        }
        case "cancelOrder": {
          const o = find(s.orders, c.id);
          check(["Draft", "Approved"].includes(o.state) && !(o.receipts || []).length, "Orders with receipts cannot be cancelled");
          o.state = "Cancelled";
          o.cancelReason = name(c.reason);
          o.cancelledBy = user;
          detail = "PO-" + String(o.id).padStart(4, "0");
          break;
        }
        case "receiveOrder": {
          const o = find(s.orders, c.id);
          check(["Approved", "Partially received"].includes(o.state), "Only an approved purchase order can be received");
          const ref = purchaseRef(c.invoice, c.ref);
          if(c.invoice==="Invoice")purchasing.assertUnique(s,purchasing.identity(s,{ref,supplierId:o.supplierId,tin:o.tin}));
          check(
            !s.purchases.some(
              (x) =>
                x.ref === ref &&
                (x.supplierId === o.supplierId ||
                  x.supplier.toLowerCase() === o.supplier.toLowerCase()) &&
                x.state !== "Reversed",
            ),
            "Duplicate supplier reference",
          );
          const input = Array.isArray(c.lines) ? c.lines : [];
          check(input.length, "Enter the quantities received");
          const used = new Set(), created = [];
          let net = 0, vat = 0;
          for (const row of input) {
            const idx = +row.line;
            check(Number.isInteger(idx) && idx >= 0 && idx < o.lines.length, "Check purchase order line");
            check(!used.has(idx), "Combine repeated order lines");
            used.add(idx);
            const l = o.lines[idx];
            const refMaterial=productsV2.source(s,l.item);
            const i = l.item<0?destItem(refMaterial,{store:row.store}):refMaterial;
            if(l.item<0){l.item=i.id;l.store=i.store}
            const q = qtyFor(i, row.qty);
            const remaining = l.qty - l.receivedQty;
            check(q <= remaining, "Quantity exceeds the outstanding order");
            const amount = lineAmount(row), tax = 0;
            const remTotal = l.net - l.receivedNet + (l.vat - l.receivedVat);
            if (q === remaining) {
              check(amount === remTotal, "Final receipt must take the remaining amount");
            } else {
              check(amount < remTotal, "Check partial receipt amounts");
            }
            check(i.name === l.name && i.store === l.store && i.unit === l.unit, "Inventory material changed since this order was raised");
            const priorCost = i.cost;
            movement(i.id, q, "Purchase " + ref + " · PO-" + String(o.id).padStart(4, "0"),ref,o.supplier);
            const batch = fifo.receive(s, i, q, amount, "PO " + ref, d);
            l.receivedQty += q;
            l.receivedNet += amount;
            l.receivedVat += 0;
            created.push({
              item: i.name,
              store: i.store,
              itemId: i.id,
              move: s.moves.length,
              priorCost,
              batchId: batch.id,
              qty: q,
              unit: i.unit,
              pack: l.unit,
              factor: 1000,
              received: q / 1000,
              net: amount,
              vat: tax,
            });
            net += amount;
            vat += tax;
          }
          const po = "PO-" + String(o.id).padStart(4, "0");
          const purchase = add(s.purchases, {
            ...created[0],
            allocations: created,
            supplier: o.supplier,
            supplierId: o.supplierId,
            tin: o.tin,
            ref,
            orderId: o.id,
            invoice: c.invoice,
            net,
            vat,
            documents: [],
            state: "Paid",
          });
          const paid = paidPurchaseJournal("Purchase · " + o.supplier + " " + ref + " · " + po, [
            ...stockLinesByStore(
              created.map((a) => ({ store: a.store, value: a.net })),
            ),
          ]);
          purchase.paymentAccount = paid.account;
          purchase.journalId = paid.entry.id;
          purchase.journal = paid.entry.id;
          o.receipts ||= [];
          o.receipts.push({ purchaseId: purchase.id, ref, date: d, by: user, net, vat, journalId: paid.entry.id, paymentAccount: paid.account });
          o.state = o.lines.every((l) => l.receivedQty === l.qty)
            ? "Received"
            : "Partially received";
          detail = po + " → batch " + String(purchase.id).padStart(4, "0");
          break;
        }
        case "depreciate": {
          check(/^\d{4}-(0[1-9]|1[0-2])$/.test(c.month || ""), "Choose a depreciation month");
          check(c.month < day().slice(0, 7), "Depreciate after the acquisition month and not in a future month");
          const [yy, mm] = c.month.split("-").map(Number);
          const postingDate =
            c.month + "-" + String(new Date(Date.UTC(yy, mm, 0)).getUTCDate()).padStart(2, "0");
          let total = 0, count = 0;
          for (const a of s.purchases.filter(
            (x) =>
              x.kind === "Asset" &&
              x.state !== "Reversed" &&
              x.date.slice(0, 7) < c.month &&
              x.lastDepreciated !== c.month &&
              fixedAssets.remaining(x) > fixedAssets.salvage(x) &&
              (x.depreciationMonths || 0) < (x.lifeMonths || 60),
          )) {
            const base = Math.floor((fixedAssets.bookCost(a) - fixedAssets.salvage(a) - (a.opening ? (a.openingDepreciation||0) : 0)) / (a.lifeMonths || 60));
            const remaining = fixedAssets.remaining(a) - fixedAssets.salvage(a);
            const leftMonths = (a.lifeMonths || 60) - (a.depreciationMonths || 0);
            const amount = leftMonths <= 1 ? remaining : Math.min(base, remaining);
            if (amount > 0) {
              a.accumulated = (a.accumulated || 0) + amount;
              a.depreciationMonths = (a.depreciationMonths || 0) + 1;
              a.lastDepreciated = c.month;
              a.depreciationStart = a.depreciationStart || c.month;
              total += amount;
              count++;
            }
          }
          check(total > 0, "Nothing to depreciate for " + c.month);
          post(s, user, postingDate, "Depreciation · " + c.month, [
            [5070, total],
            [1210, -total],
          ]);
          detail = count + " assets · " + c.month;
          break;
        }
        case "request": {
          need("request");
          detail = stockOps.applyRequest({
            s, c, d, user, u, admin, check, find, add, baseQty, rights,
          });
          break;
        }
        case "approveRequest": {
          check(canAct("approveRequest"), "Permission denied: Approve stock request");
          detail = stockOps.applyApproveRequest({
            s, c, d, user, u, admin, check, find, add, journal, stockAccount,
            baseQty, rights, movement,
          });
          break;
        }
        case "transfer":
        case "confirmTransfer": {
          need("stock");
          detail = stockOps.applyTransfer({
            s, c, d, user, u, admin, check, find, add, journal, stockAccount,
            baseQty, qtyFor, writable, rights, movement,
          });
          break;
        }
        case "count":
        case "waste": {
          need("stock");
          if (c.kind === "add" && Array.isArray(c.additions)) {
            check(admin, "Administrator required");
            const material =
              (s.materials || []).find(
                (m) => m.materialId === +c.materialId,
              ) ||
              (s.stock || []).find((m) => m.materialId === +c.materialId);
            check(material, "Choose a material");
            const rows = c.additions;
            check(
              rows.length > 0 && rows.length <= 100,
              "Add at least one stock location",
            );
            const seen = new Set();
            const reason = name(c.reason);
            const reference =
              String(c.reference || "").trim().slice(0, 120) ||
              "Manual add";
            for (const row of rows) {
              const store = name(row.store);
              check(
                store && inventory.locationsOf(s).includes(store),
                "Choose a valid inventory location",
              );
              check(!seen.has(store), "Use one line per location");
              seen.add(store);
              writable(store);
              const i = destItem(material, { store });
              const { q } = baseQty(i, {
                qty: row.qty,
                pack: row.pack,
                unit: row.unit,
              });
              movement(i.id, q, reason, reference);
              const mv = s.moves.at(-1);
              if (mv) mv.type = "Manual add";
              const unitCost = i.cost || i.buyingPrice || 0;
              const value = Math.round((q * unitCost) / 1000);
              fifo.receive(s, i, q, value, "Manual add", d);
              if (value)
                journal(
                  "Manual stock add · " +
                    i.name +
                    " · " +
                    i.store +
                    " · " +
                    reason,
                  [
                    [stockAccount(i.store, s), value],
                    [5060, -value],
                  ],
                );
            }
            detail =
              material.name +
              " · " +
              rows.length +
              (rows.length === 1 ? " location" : " locations") +
              " · " +
              reason;
            break;
          }
          if (c.kind === "add" || c.kind === "decrease") {
            check(admin, "Administrator required");
            const batch=c.adjustments || [c];
            check(Array.isArray(batch) && batch.length && batch.length<=100,"Select up to 100 materials");
            const original=c;
            for(const adjustment of batch){
            c={...adjustment,reason:original.reason,reference:original.reference,kind:original.kind};
            const add = c.kind === "add";
            let i = c.item ? find(s.stock, c.item) : null;
            if (i && c.store && i.store !== name(c.store)) i = null;
            const store = c.store ? name(c.store) : i?.store;
            check(
              store && inventory.locationsOf(s).includes(store),
              "Choose a valid inventory location",
            );
            writable(store);
            if (!i) {
              const material =
                c.materialId != null
                  ? (s.materials || []).find((m) => m.materialId === +c.materialId) ||
                    s.stock.find((x) => x.materialId === +c.materialId)
                  : null;
              check(material, add ? "Choose a material" : "Select stock at this location");
              i = add
                ? destItem(material, { store })
                : s.stock.find(
                    (x) => x.materialId === material.materialId && x.store === store,
                  );
              check(i, "No stock at this location for " + material.name);
            }
            const { q } = baseQty(i, { qty: c.qty, pack: c.pack });
            const delta = add ? q : -q;
            if (!add) check(i.q >= q, "Insufficient " + i.name + " at " + i.store);
            const reason = name(c.reason);
            const reference =
              String(c.reference || "").trim().slice(0, 120) ||
              (add ? "Manual add" : "Stock adjustment");
            movement(i.id, delta, reason, reference);
            const mv = s.moves.at(-1);
            if (mv) mv.type = add ? "Manual add" : "Stock adjustment";
            if (add) {
              const unitCost = i.cost || i.buyingPrice || 0;
              const value = Math.round((delta * unitCost) / 1000);
              fifo.receive(s, i, delta, value, "Manual add", d);
              if (value)
                journal(
                  "Manual stock add · " +
                    i.name +
                    " · " +
                    i.store +
                    " · " +
                    reason,
                  [
                    [stockAccount(i.store, s), value],
                    [5060, -value],
                  ],
                );
            } else {
              const consumed = fifo.consume(s, i, -delta);
              if (consumed.value)
                journal(
                  "Stock decrease · " +
                    i.name +
                    " · " +
                    i.store +
                    " · " +
                    reason,
                  [
                    [stockAccount(i.store, s), -consumed.value],
                    [5060, consumed.value],
                  ],
                );
            }
            detail = i.name + " · " + delta / 1000 + " " + i.unit + " · " + i.store;
            }
            c=original;
            if(batch.length>1)detail=batch.length+" stock adjustments · "+name(c.reason);
            break;
          }
          let i = find(s.stock, c.item);
          writable(i.store);
          let q =
            c.action === "count"
              ? (+c.qty === 0 ? 0 : qtyFor(i, c.qty)) - i.q
              : -qtyFor(i, c.qty);
          check(q, "Count matches. No adjustment needed.");
          movement(i.id, q, name(c.reason));
          let value = 0;
          if (q > 0) {
            const unitCost = i.cost || i.buyingPrice || 0;
            value = fifo.receive(s, i, q, Math.round((q * unitCost) / 1000), c.action, d)
              ? Math.round((q * unitCost) / 1000)
              : 0;
          } else value = -fifo.consume(s, i, -q).value;
          if (value)
            journal(c.action + " · " + i.name + " · " + c.reason, [
              [stockAccount(i.store, s), value],
              [c.action === "count" ? 5060 : 5010, -value],
            ]);
          break;
        }
        case "category": {
          let fields = categoryFields(c);
          if (c.id) {
            const current = find(s.categories, c.id);
            if ((current.name || "") !== (fields.name || "")) requirePerm("categories.edit.basic");
            if ((current.scope || "Both") !== (fields.scope || "Both")) requirePerm("categories.edit.scope");
            if ((current.parentId || null) !== (fields.parentId || null)) requirePerm("categories.edit.basic");
            if (!!current.active !== !!fields.active)
              requirePerm(fields.active ? "categories.activate" : "categories.archive");
            const descendants = [];
            for (const g of s.categories) {
              if (g.id === current.id) continue;
              let cursor = g.parentId,
                seen = new Set();
              while (cursor && !seen.has(cursor)) {
                if (cursor === current.id) {
                  descendants.push(g);
                  break;
                }
                seen.add(cursor);
                cursor = s.categories.find((x) => x.id === cursor)?.parentId || null;
              }
            }
            for (const g of descendants) {
              check(
                fields.active || !g.active,
                "Archive or move active subcategories first",
              );
              check(
                fields.scope === "Both" || fields.scope === g.scope,
                "Subcategory counter does not fit this category scope",
              );
            }
            for (const p of s.products.filter(
              (p) => p.categoryId === current.id,
            )) {
              check(
                !p.active ||
                  (fields.active &&
                    (fields.scope === "Both" || p.terminal === fields.scope)),
                "Reassign or archive active products before hiding their category",
              );
              p.category = fields.name;
            }
            detail = JSON.stringify({ before: { ...current }, after: fields });
            Object.assign(current, fields);
          } else {
            requirePerm("categories.create");
            add(s.categories, fields);
            detail = fields.name;
          }
          if (s.dailyConfig) dailySales.validateConfig(s);
          break;
        }
        case "mergeCategory": {
          const from = find(s.categories, c.id),
            to = find(s.categories, c.to);
          check(
            from.id !== to.id && to.active && from.active,
            "Choose another active category",
          );
          check(
            !s.categories.some((g) => g.parentId === from.id),
            "Move or merge subcategories before merging this category",
          );
          for (const p of s.products.filter((p) => p.categoryId === from.id)) {
            check(
              to.scope === "Both" || to.scope === p.terminal,
              "Destination does not cover the product counter",
            );
            p.categoryId = to.id;
            p.category = to.name;
          }
          from.active = false;
          detail = from.name + " -> " + to.name;
          if (s.dailyConfig) dailySales.validateConfig(s);
          break;
        }
        case "product": {
          const service=!!c.isService, defaultQty=Number(c.defaultQty??1),age=Number(c.age||0);
          const existingProduct = c.id ? find(s.products, c.id) : null;
          if (
            existingProduct &&
            c.menuImage !== undefined &&
            (c.menuImage || "") !== (existingProduct.menuImage || "")
          ) requirePerm("products.edit.menu_image");
          const station=productsV2.route(c.terminal,c.station,s);
          const mixStations=productsV2.mixMode(s,c.terminal,station,c.mixStations);
          c.mixStations=mixStations;
          check(!c.id || !c.revision || existingProduct.revision===+c.revision,"Product changed. Reopen it before saving.");
          check(c.terminal==="Main"||!service,"Services require Main");
          check(!c.unit || c.unit==="piece","Use whole portions and set weight in the recipe");
          check(Number.isInteger(age)&&age>=0&&age<=99,"Check age limit");
          check(Number.isInteger(defaultQty)&&defaultQty>0&&defaultQty<=1000,"Use whole portions");
          check(!c.image||(/^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(c.image)&&c.image.length<20000),"Invalid image");
          check(!c.color||/^#[a-f0-9]{6}$/i.test(c.color));
          const {recipe,recipeInputs}=service?{recipe:[],recipeInputs:[]}:
            productsV2.recipe(s,c,station,loc=>admin || ["read","write"].includes(rights[loc]));
          require("./food-batch").validateRecipe(s,recipe);
          if (c.categoryId === "new") requirePerm("categories.create");
          const group =
            c.categoryId === "new"
              ? add(s.categories, categoryFields({ name: c.newCategory }))
              : find(s.categories, c.categoryId);
          check(
            c.active === false ||
              (group.active &&
                (group.scope === "Both" || group.scope === c.terminal)),
            "Choose an active category for this counter",
          );
          const sku = existingProduct?.sku || productsV2.code(s),
            barcode = String(c.barcode || "").trim();
          for (const key of [sku, barcode].filter(Boolean)) {
            check(
              key.length <= 60 &&
                !s.products.some(
                  (p) =>
                    p.id !== +c.id &&
                    [p.sku, p.barcode].some(
                      (x) => x && x.toUpperCase() === key.toUpperCase(),
                    ),
                ),
              "SKU or barcode already in use",
            );
          }
          check(!barcode||barcode!==sku,"SKU or barcode already in use");
          const menuData = menu.menuFields(c, existingProduct);
          if (menuData.menuCategoryId != null)
            check(
              (s.menuCategories || []).some((g) => g.id === menuData.menuCategoryId),
              "Choose a valid menu category",
            );
          check(
            !menuData.menuImage ||
              !!(draft && s.products.some(p=>p.menuImage===menuData.menuImage)) || !!db?.prepare("select 1 from menu_assets where hash=?").get(menuData.menuImage),
            "Menu image is missing. Upload it again.",
          );
          let fields = {
            name: name(c.name),
            category: group.name,
            categoryId: group.id,
            ...menuData,
            sku,
            barcode,
            aliases: String(c.aliases || "")
              .trim()
              .slice(0, 200),
            favorite: !!c.favorite, isService:service, age, defaultQty, image:c.image||"",color:c.color||"",description:String(c.description||"").trim().slice(0,500),comment:String(c.comment||"").trim().slice(0,500),taxExempt:!!c.taxExempt,allowanceOnly:!!c.allowanceOnly,
            unit:"piece", reviewRecipe:false,
            price:money(c.price),station,terminal:c.terminal,recipe,recipeInputs,mixStations,
            revision:(existingProduct?.revision||0)+1,
            cratePack:existingProduct?.cratePack??null,
            active: c.active !== false,
          };
          if (c.id) {
            let old = existingProduct;
            const changed = (keys) => keys.some((k) => JSON.stringify(old?.[k] ?? null) !== JSON.stringify(fields[k] ?? null));
            if (changed(["name", "categoryId", "sku", "barcode", "aliases", "description", "comment", "favorite", "color", "image"])) {
              requirePerm("products.edit.basic");
            }
            if ((old?.price ?? 0) !== fields.price) requirePerm("products.edit.price");
            if (!!old?.taxExempt !== !!fields.taxExempt) requirePerm("products.edit.tax");
            if (changed(["terminal", "station", "mixStations", "isService", "age", "defaultQty", "allowanceOnly"])) requirePerm("products.edit.settings");
            if (JSON.stringify(old?.recipe || []) !== JSON.stringify(fields.recipe || []) ||
                JSON.stringify(old?.recipeInputs || []) !== JSON.stringify(fields.recipeInputs || [])) {
              requirePerm("products.edit.recipe");
            }
            if (changed(["menuVisible", "menuName", "menuDescription", "menuCategoryId"])) requirePerm("products.edit.menu_listing");
            if ((old?.menuImage || "") !== (fields.menuImage || "")) requirePerm("products.edit.menu_image");
            if (!!old?.active !== !!fields.active)
              requirePerm(fields.active ? "products.activate" : "products.archive");
            productsV2.remember(s,old);
            detail = JSON.stringify(old);
            Object.assign(old, fields);
          } else {
            requirePerm("products.create");
            add(s.products, fields);
          }
          if (s.dailyConfig) dailySales.validateConfig(s);
          break;
        }
        case "menuSettings": {
          check(admin, "Admin access required");
          if (c.op === "menuCategory") {
            const label = name(c.name).slice(0, 60);
            s.menuCategories ||= [];
            const current = c.id ? find(s.menuCategories, c.id) : null;
            check(
              !s.menuCategories.some(
                (x) =>
                  x !== current &&
                  x.name.normalize("NFKC").toLowerCase() ===
                    label.normalize("NFKC").toLowerCase(),
              ),
              "Menu category name already in use",
            );
            const position =
              c.position === undefined || c.position === "" || c.position === null
                ? current?.position ??
                  s.menuCategories.reduce((m, x) => Math.max(m, +x.position || 0), 0) + 1
                : Number(c.position);
            check(
              Number.isInteger(position) && position > 0,
              "Check menu category display order",
            );
            const active =
              c.active === undefined ? current?.active !== false : !!c.active;
            if (current) Object.assign(current, { name: label, position, active });
            else
              s.menuCategories.push({
                id: s.menuCategories.reduce((m, x) => Math.max(m, +x.id || 0), 0) + 1,
                name: label,
                position,
                active,
              });
            detail = label;
            break;
          }
          if (c.op === "menuCategoryRemove") {
            const current = find(s.menuCategories, c.id);
            for (const p of s.products || [])
              if (p.menuCategoryId === current.id) p.menuCategoryId = null;
            s.menuCategories = s.menuCategories.filter((x) => x.id !== current.id);
            detail = current.name;
            break;
          }
          if (c.op === "menuAssign") {
            const category = find(s.menuCategories, c.category);
            const ids = [
              ...new Set((Array.isArray(c.products) ? c.products : []).map(Number)),
            ];
            const selected = new Set(ids);
            for (const id of ids) {
              const product = find(s.products, id);
              product.menuCategoryId = category.id;
            }
            for (const p of s.products || [])
              if (p.menuCategoryId === category.id && !selected.has(p.id))
                p.menuCategoryId = null;
            detail = category.name + " - " + ids.length + " products";
            break;
          }
          if (c.op) throw Error("Unknown menu operation");
          const mode =
            c.categoryMode === undefined
              ? s.settings?.menuCategoryMode || "product"
              : c.categoryMode;
          check(
            ["product", "separate"].includes(mode),
            "Choose a menu category mode",
          );
          s.menuSite = menu.normalizeSettings(c, s.menuSite || {});
          s.settings = { ...(s.settings || {}), menuCategoryMode: mode };
          if (mode === "separate") {
            s.menuCategories ||= [];
            if (!s.menuCategories.length && (s.categories || []).length) {
              s.menuCategories = s.categories.map((g) => ({
                id: g.id,
                name: g.name,
                position: g.position || 1,
                active: g.active !== false,
              }));
              for (const p of s.products || [])
                if (
                  p.menuCategoryId == null &&
                  s.menuCategories.some((m) => m.id === p.categoryId)
                )
                  p.menuCategoryId = p.categoryId;
            }
          }
          detail =
            s.menuSite.siteUrl +
            " - " +
            mode +
            " - " +
            s.menuSite.poster.paper +
            " - " +
            s.menuSite.poster.qrSizeMm +
            " mm";
          break;
        }
        case "receiptSettings": {
          authorize();
          const old = s.template || {};
          const flag = (v, fallback) =>
            v === undefined
              ? fallback !== false
              : v === true || v === 1 || v === "1" || v === "true" || v === "on";
          const val = (v, fallback) => (v === undefined ? fallback : v);
          const clean = (v, fallback = "", max = 160) =>
            String(val(v, fallback) ?? "").trim().slice(0, max);
          const integer = (v, fallback, min, max, label) => {
            const n = Number(val(v, fallback));
            check(Number.isInteger(n) && n >= min && n <= max, "Check " + label);
            return n;
          };
          const paper = String(val(c.paper, old.paper || "80"));
          check(["58", "80"].includes(paper), "Choose 58 mm or 80 mm paper");
          const fontSize = Number(val(c.fontSize, old.fontSize || 12));
          check([10, 12, 14, 16].includes(fontSize), "Check receipt text size");
          const cols = c.columns || {};
          const pickup = c.pickup || {};
          const logo = String(val(c.logo, old.logo || ""));
          check(
            !logo ||
              (/^data:image\/(png|jpeg);base64,[a-zA-Z0-9+/=]+$/.test(logo) &&
                logo.length < 60000),
            "Receipt logo must be a small PNG or JPEG",
          );
          const header = clean(c.header, old.header || s.settings.company, 120);
          check(header, "Enter receipt heading");
          const footer = clean(c.footer, old.footer ?? "Thank you", 240);
          const colPrice = flag(
            c.col_price !== undefined ? c.col_price : cols.price !== undefined ? cols.price : c.showPrice,
            old.columns?.price ?? old.showPrice ?? false,
          );
          const next = {
            paper,
            fontSize,
            fontFamily: ["mono", "sans", "serif"].includes(val(c.fontFamily, old.fontFamily))
              ? val(c.fontFamily, old.fontFamily)
              : "mono",
            pageLines: integer(c.pageLines, old.pageLines || 20, 1, 100, "items per page"),
            bottomFeedLines: integer(c.bottomFeedLines, old.bottomFeedLines || 0, 0, 12, "bottom feed lines"),
            align: ["left", "center"].includes(val(c.align, old.align)) ? val(c.align, old.align) : "center",
            dividerChar: clean(c.dividerChar, old.dividerChar || "-", 3) || "-",
            header,
            title: clean(c.title, old.title || "", 80),
            address: clean(c.address, old.address || "", 200),
            phone: clean(c.phone, old.phone || "", 80),
            taxId: clean(c.taxId, old.taxId || "", 120),
            logo: flag(c.showLogo, old.showLogo ?? false) ? logo : logo,
            showLogo: flag(c.showLogo, old.showLogo ?? false),
            voucher: flag(c.voucher, old.voucher !== false),
            voucherLabel: clean(c.voucherLabel, old.voucherLabel || "Sales voucher", 50) || "Sales voucher",
            prefix: clean(c.prefix, old.prefix ?? "SV", 16) || "SV",
            codeDigits: integer(c.codeDigits, old.codeDigits || 3, 3, 8, "order code digits"),
            showDate: flag(c.showDate, old.showDate !== false),
            showTerminal: flag(c.showTerminal, old.showTerminal !== false),
            showWaiter: flag(c.showWaiter, old.showWaiter !== false),
            showCustomer: flag(c.showCustomer, old.showCustomer !== false),
            showTable: flag(c.showTable, old.showTable !== false),
            showInvoice: flag(c.showInvoice, old.showInvoice !== false),
            showOrderCode: flag(c.showOrderCode, old.showOrderCode !== false),
            columns: {
              qty: flag(c.col_qty !== undefined ? c.col_qty : cols.qty, old.columns?.qty ?? true),
              price: colPrice,
              amount: flag(c.col_amount !== undefined ? c.col_amount : cols.amount, old.columns?.amount ?? true),
            },
            showPrice: colPrice,
            showSubtotal: flag(c.showSubtotal, old.showSubtotal !== false),
            showDiscount: flag(c.showDiscount, old.showDiscount !== false),
            showMeal: flag(c.showMeal, old.showMeal !== false),
            showTax: flag(c.showTax, old.showTax !== false),
            taxLabel: clean(c.taxLabel, old.taxLabel || "VAT included", 50) || "VAT included",
            showNote: flag(c.showNote, old.showNote !== false),
            showPaymentSummary: flag(c.showPaymentSummary, old.showPaymentSummary === true),
            showCopyMark: flag(c.showCopyMark, old.showCopyMark !== false),
            copyLabel: clean(c.copyLabel, old.copyLabel || "COPY", 24) || "COPY",
            footer,
            footer2: clean(c.footer2, old.footer2 || "", 240),
            pickup: {
              enabled: flag(c.pickupEnabled !== undefined ? c.pickupEnabled : pickup.enabled, old.pickup?.enabled ?? old.pickupEnabled ?? true),
              title: clean(c.pickupTitle !== undefined ? c.pickupTitle : pickup.title, old.pickup?.title || "Pickup slip", 60) || "Pickup slip",
              showItems: flag(c.pickupShowItems !== undefined ? c.pickupShowItems : pickup.showItems, old.pickup?.showItems ?? true),
              showTotal: flag(c.pickupShowTotal !== undefined ? c.pickupShowTotal : pickup.showTotal, old.pickup?.showTotal ?? false),
              footer: clean(c.pickupFooter !== undefined ? c.pickupFooter : pickup.footer, old.pickup?.footer || "Present this slip when collecting your order.", 200),
            },
            pickupEnabled: flag(c.pickupEnabled !== undefined ? c.pickupEnabled : pickup.enabled, old.pickup?.enabled ?? true),
            revision: (old.revision || 0) + 1,
          };
          next.showWaiter = next.showWaiter;
          s.template = next;
          break;
        }
        case "resetCode": {
          need("pos");
          check(admin || u.role === "Butcher cashier");
          detail = name(c.reason);
          s.series = {
            date: d,
            number: s.series?.date === d ? s.series.number + 1 : 1,
          };
          break;
        }
        case "reviewSpecial":
          check(admin&&!cashierQueue,"Admin review required")
          detail=require("./special").review({s,c,d,user,check,find,journal,notify:operations.notify,add})
          break
        case "matchSpecial":
          check(!enqueue&&canAct("fetchProof")&&d===day(),"Online cashier required")
          detail=require("./special").match({s,c,d,user,u,check,find,journal,add,verified,money,balance})
          break
        case "specialSale":
        case "employeeSale":
        case "sale": {
          const simple=!!s.dailyConfig&&(!c.catalog||c.dailyVersion===1);
          const special=c.action==="specialSale"
          if (special) {
            check(d === day() && canAct("discount") && canAct("settle"),
              "Current day and special discount permission required");
            check(!+c.discount && !c.employee && !c.provider && !c.proof && !c.deliveryAppId,
              "Use a cash order for a special discount");
          }
          const meal=c.action==="employeeSale";
          if(meal)check((!enqueue || (s.mealReplica?.day===d && !c.provider && !c.proof))&&d===day()&&c.employee&&!c.catalog&&!+c.discount&&!c.customer&&!c.table&&(!c.provider||canAct("settle")&&canAct("fetchProof")),"Use online employee checkout");
          else check(!c.employee,"Use Employee Allowance");
          need("pos");
          let terminal = c.terminal,
            drawer = terminal === "Main" ? 1010 : 1020;
          check(
            ["Main", "Butcher"].includes(terminal) &&
              (admin || u.role === terminal + " cashier"),
            "Wrong terminal",
          );
          const deliveryApp = c.deliveryAppId
            ? find(s.deliveryApps, c.deliveryAppId)
            : null;
          const vip=c.vip===true;
          const activeRates=s.vip||{version:0};
          const saleRates=vip&&c.catalog&&c.vipVersion!==activeRates.version
            ? s.vipHistory?.find(v=>v.version===c.vipVersion):activeRates;
          if(vip){
            check(!deliveryApp&&!meal,"VIP is for regular customers only");
            check(saleRates&&(!c.catalog||c.vipVersion===saleRates.version),"Review the saved VIP rates");
          }
          const vipChanges=[];
          if (deliveryApp) {
            check(deliveryApp.active !== false, "Delivery app is inactive");
            if(simple)check(terminal==="Main"&&!meal&&!special,"Use Main cashier for delivery");
            c.invoice = "Invoice";
            c.service = "Delivery";
            c.table = "";
          }
          let waiter = meal
            ? { id: null, name: "Employee meal · " + find(s.people, c.employee).name }
            : deliveryApp
              ? { id: null, name: "Delivery · " + deliveryApp.name }
              : find(s.people, c.waiter);
          check(
            meal || deliveryApp || (waiter.active && waiter.role === "Waiter"),
            "Choose active waiter",
          );
          if(!simple)check(["Invoice", "Non-invoice"].includes(c.invoice));
          check(
            Array.isArray(c.cart) &&
              new Set(c.cart.map((row) => +row[0])).size === c.cart.length,
            "Combine duplicate sale lines",
          );
          const saleCart = c.cart.map(([pid, n]) => [+pid, n]);
          if (deliveryApp) {
            for (const item of deliveryApp.defaultProducts || []) {
              const pid = +item.productId;
              const qty = Number(item.qty);
              check(
                Number.isInteger(pid) &&
                  pid > 0 &&
                  Number.isInteger(qty) &&
                  qty >= 1 &&
                  qty <= 1000,
                "Check the delivery app default products",
              );
              const existing = saleCart.find((row) => row[0] === pid);
              if (existing) {
                if (existing[1] < qty) existing[1] = qty;
              } else {
                saleCart.push([pid, qty]);
              }
            }
          }
          let total = 0,
            cost = 0,
            lines = [],
            priceVariance = 0,
            id = Math.max(s.saleHighWater||0,s.sales.at(-1)?.id || 0) + 1;
          const quotedCatalog = Array.isArray(c.catalog) ? c.catalog : null;
          for (let [pid, n] of saleCart) {
            const current = find(s.products,pid);
            const quoted = quotedCatalog?.find(x=>+x.id===+pid);
            const p = productsV2.versionFor(s,current,quoted);
            check(
              (current.active || quoted) && (p.terminal===terminal||p.terminal==="Both") &&
              (quoted && p.unit==="kg" ? typeof n==="number" && /^\d+(\.\d{1,3})?$/.test(String(n)) : Number.isInteger(n)) && n>0 && n<=1000,
              "Product is not available for this counter",
            );
            check(
              !quoted ||
                (Number.isSafeInteger(quoted.price) && quoted.price > 0),
              "Check offline price snapshot",
            );
            const basePrice = quoted ? quoted.price : p.price;
            const vipFixed = vip ? (saleRates.fixedPrices?.[pid] ?? saleRates.fixedPrices?.[String(pid)]) : undefined;
            const vipRate = vip && vipFixed == null ? vipPricing.rate(saleRates,terminal,pid) : null;
            const defaultProduct = deliveryApp ? deliveryPricing.defaultFor(deliveryApp, pid) : null;
            const deliveryApplyMarkup = defaultProduct ? defaultProduct.applyMarkup !== false : true;
            const deliveryFixed = deliveryApp && deliveryApplyMarkup
              ? (deliveryApp.fixedPrices?.[pid] ?? deliveryApp.fixedPrices?.[String(pid)])
              : undefined;
            const unitPrice = vip?vipPricing.price(saleRates,terminal,pid,basePrice):deliveryApp?deliveryPricing.price(deliveryApp,pid,basePrice,deliveryApplyMarkup):basePrice;
            check(!p.age||Number(c.ageConfirmed?.[pid])===p.age,"Confirm minimum age before sale");
            let used = p.recipe.map(([item, q]) => {
              const scaled = Math.round(q * n);
              check(
                scaled > 0 && Math.abs(q * n - scaled) < 1e-7,
                "This quantity exceeds ingredient precision. Choose a smaller base unit.",
              );
              let i = find(s.stock, item);
              movement(item, -scaled, "Sale #" + id,id);
              const taken = fifo.consume(s, i, scaled);
              cost += taken.value;
              return { item, q: scaled, value: taken.value, store: i.store, layers: taken.layers };
            });
            const amount = Math.round((unitPrice * Math.round(n * 1000)) / 1000);
            if (!meal) check(!p.allowanceOnly, "Employee allowance required for this product");
            const normalNow=vip?vipPricing.price(activeRates,terminal,pid,current.price):current.price;
            priceVariance += amount - Math.round(normalNow*Math.round(n*1000)/1000);
            if (vip && saleRates.version !== activeRates.version) {
              const updated = vipPricing.price(activeRates,terminal,pid,basePrice);
              if (updated !== unitPrice)
                vipChanges.push(p.name+" ETB "+(unitPrice/100).toFixed(2)+" to "+(updated/100).toFixed(2));
            }
            const note = String(c.notes?.[pid] || "")
              .trim()
              .slice(0, 150);
            total += amount;
            lines.push({
              product: p.id, isService:!!p.isService, taxExempt:!!p.taxExempt, age:p.age||0,
              amount,
              category: p.category,
              categoryId: p.categoryId,
              unit: p.unit || "piece",
              note,
              name: p.name,
              price: unitPrice,
              ...(vip?{basePrice,vipRate,vipFixed}:{}),
              ...(deliveryApp?{
                basePrice,
                deliveryFixed:deliveryApplyMarkup?(deliveryFixed??null):null,
                deliveryMarkup:deliveryApplyMarkup?(deliveryFixed==null?(deliveryApp.markup||0):null):0,
                ...(defaultProduct?{
                  deliveryDefault:true,
                  deliveryDefaultQty:+defaultProduct.qty,
                  deliveryApplyMarkup,
                }:{}),
              }:{}),
              catalogPrice: current.price,
              buyingValue:simple?Math.round((require("./staff-prices").price(s,current)??0)*n):undefined,
              n,
              station: p.station,
              used,
            });
            if (!p.isService && stations.ticketStations(s).includes(p.station))
              add(s.tickets, {
                sale: id,
                product: p.id,
                station:p.station,
                name: p.name,
                n,
                waiter: waiter.name,
                note,
                unit: p.unit || "piece",
                table: String(c.table || "")
                  .trim()
                  .slice(0, 32),
                service: deliveryApp
                  ? "Delivery"
                  : c.service === "Dine-in"
                    ? "Dine-in"
                    : "Pickup",
                state: "New",
              });
          }
          check(total > 0, "Empty order");
          const staffCheckout=meal&&!!(simple||s.allowanceConfig||s.mealReplica?.accounts?.some(a=>a.id===+c.employee && a.staff));
          const payment=meal?require(staffCheckout?"./staff-prices":"./meals").checkout({s,c,d,lines,total,check,find,verified,money,add,id}):null;
          if(staffCheckout)total=lines.reduce((n,l)=>n+l.amount,0);
          const covered=payment?.mealInfo.covered||0;
          let discount = money(c.discount || 0, true),
            discountReason = "";
          if (discount) {
            check(
              canAct("discount"),
              "Permission denied: Apply order discount",
            );
            check(
              discount <= total - covered,
              "Discount cannot exceed the payable amount",
            );
            discountReason = name(c.discountReason).slice(0, 120);
          }
          let customerRec = null;
          if (c.customer) {
            customerRec = find(s.customers, c.customer);
            check(customerRec.active, "Customer is inactive");
          }
          const requested=special?money(c.requested):0
          let due = total - covered - discount-requested;
          if(special)check(due>=0&&due===c.expectedDue&&money(c.paid,true)===due,"Review paid amount and requested discount")
          const visit=simple?{mode:meal?"employee":deliveryApp?"delivery":"daily"}:meal?{mode:"employee"}:deliveryApp?{mode:"delivery"}:collections.attach(s,c,d,check);
          const mode=visit.mode;
          const workflow=s.opsReplica||s.ops;
          const shift=deliveryApp?null:operations.active(workflow,waiter.id);
          if(!deliveryApp&&workflow.days.length&&mode==="float")check(shift&&shift.date===d&&(!c.shift||shift.id===c.shift),"Issue working money to this waiter first");
          check(simple||meal||deliveryApp||["float","closing","collection"].includes(mode),"Invalid workflow");
          if(!special&&!deliveryApp&&mode==="float"){
            waiter.cash-=due;
            cashEvent("Drawer handover",{sale:id,waiter:waiter.id,amount:-due,drawer});
          }
          const taxable=lines.reduce((n,l)=>n+(l.taxExempt?0:l.amount),0);
          let tax = Math.round(
            ((meal?lines.reduce((a,l)=>a+(l.taxExempt?0:l.amount-l.covered),0):due*taxable/total) * Number(s.settings.vat)) / (100 + Number(s.settings.vat)),
          );
          let series =
            terminal === "Butcher" && s.series?.date === d
              ? s.series.number
              : 0;
          check(
            c.expectedDue === undefined || c.expectedDue === due,
            "Total changed. Review the amount before receiving cash.",
          );
          const voucherCount = Math.max(
            1,
            receiptSplit.splitSale({ terminal, lines }).length,
          );
          let sale = add(s.sales, {
            shift:mode==="float"?shift?.id:undefined,visit:visit.key,mode,tableConflict:visit.conflict,
            time: saleTimestamp(c.time),
            service: deliveryApp
              ? "Delivery"
              : c.service === "Dine-in"
                ? "Dine-in"
                : "Pickup",
            table: String(c.table || "")
              .trim()
              .slice(0, 32),
            id,
            template: s.template,
            series,
            eventKey: c.key,
            terminal,
            drawer,
            waiter: waiter.id,
            name: waiter.name,
            employee: +c.employee || null,
            ...(c.discountOnly ? { employeeDiscount: true } : {}),
            invoice:simple?undefined:deliveryApp ? "Invoice" : c.invoice,
            dailyVersion:simple?1:undefined,
            deliveryMarkup:deliveryApp?.markup,deliveryCommission:deliveryApp?.commission,
            tender: deliveryApp ? "delivery" : undefined,
            deliveryAppId: deliveryApp ? deliveryApp.id : undefined,
            deliveryApp: deliveryApp ? deliveryApp.name : undefined,
            deliveryDue: deliveryApp ? due-(simple?Math.round(due*(deliveryApp.commission||0)/100):0) : undefined,
            deliverySettled: deliveryApp ? 0 : undefined,
            lines,
            total,
            gross: total,
            covered,
            discount,
            discountReason,
            customer: customerRec?.id || null,
            customerName: customerRec?.name || "",
            priceVariance,
            ...(vip?{vip:true,vipVersion:saleRates.version}:{}),
            due,
            tax,
            cost,
            cash: 0,
            bank: 0,
            tip: 0,
            refundedAmount: 0,
            state: simple || deliveryApp || !(due && !special) ? "Settled" : "Pending",...payment,
            ...(special?{cash:due,settledAt:new Date().toISOString(),special:{status:"Pending",amount:requested,paid:due,reason:name(c.discountReason).slice(0,160)}}:{}),
            voucherCount,
            code: nextSaleCode(s, d, terminal, series),
          });
          let net = due - tax,
            drink = meal?Math.round(net*lines.reduce((a,l)=>a+(l.station==="Bar"?l.amount-l.covered:0),0)/(due||1)):Math.round((net * sumDrink(lines)) / total);
          function sumDrink(items) {
            return items.reduce(
              (n, l) => n + (l.station === "Bar" ? l.amount : 0),
              0,
            );
          }
          if(staffCheckout&&!simple){
            check(!c.provider,"Record employee payments at checkout");
            payment.cash=sale.cash=due;
          }
          if(vip&&c.expectedDue!=null)check(c.expectedDue===due,"VIP price changed. Review the order");
          if(vipChanges.length&&!enqueue)operations.notify(s.ops,["Admin"],
            "VIP rate change · "+sale.code+" · "+terminal+" · "+user+" · "+vipChanges.join(" / ")+" · Paid ETB "+(due/100).toFixed(2),d,"vip:"+c.key);
          if(special){
            const fullTax=Math.round(taxable*Number(s.settings.vat)/(100+Number(s.settings.vat)))
            Object.assign(sale.special,{fullTax,fullDrink:Math.round((total-fullTax)*sumDrink(lines)/total),paidDrink:drink})
            cashEvent("Special discount · paid cash",{sale:id,waiter:waiter.id,drawer,cash:due,amount:0})
            if (!enqueue) operations.notify(s.ops,["Admin"],"Special discount #"+id+" · ETB "+requested/100,d)
          }
          if(meal&&sale.cash)cashEvent("Employee payment",{sale:id,employee:sale.employee,amount:sale.cash,drawer});
          if (due || cost) {
            const cogsByStore = {};
            for (const l of lines)
              for (const z of l.used) {
                const acct = stockAccount(z.store, s);
                cogsByStore[acct] = (cogsByStore[acct] || 0) + z.value;
              }
            let j = journal("Sale #" + id + " · " + waiter.name, [
              [drawer, simple?(deliveryApp?0:due):meal||special?sale.cash:deliveryApp?0:mode==="float"?due:0],[1050,meal?sale.bank:0],
              [1030, !special&&!deliveryApp&&mode==="float"?-due:0],
              [1070, deliveryApp ? sale.deliveryDue : 0], [5050,deliveryApp?due-sale.deliveryDue:0],
              [1060, simple||deliveryApp ? 0 : meal ? due-(payment?.cash||0)-(payment?.bank||0) : special?0:due],
              [4000, -net + drink],
              [4010, -drink],
              [2010, -tax],
              [5000, cost-(sale.staffCost||0)],[5040,sale.staffCost||0],
              ...Object.entries(cogsByStore)
                .filter(([, value]) => value !== 0)
                .map(([acct, value]) => [+acct, -value]),
            ]);
            sale.journal = j.id;
          }
          break;
        }
        case "cancelSale": {
          need("refund");
          let x = find(s.sales, c.id);
          check(
            !u.role.endsWith("cashier") || u.role === x.terminal + " cashier",
            "Wrong counter",
          );
          check(
            (x.dailyVersion&&x.mode==="daily"&&!x.special&&x.date===d&&x.state==="Settled"&&!s.returns.some(r=>r.sale===x.id&&!["Cancelled","Rejected"].includes(r.state))||x.state==="Pending"||x.tender==="delivery"&&x.state==="Settled"&&!(x.deliverySettled||0)||x.mealInfo&&x.state==="Settled"&&x.date===d&&!x.bank&&!s.returns.some(r=>r.sale===x.id&&!["Cancelled","Rejected"].includes(r.state))) && !dateLocked(s,x.date) && (x.journal||x.mealInfo&&!x.due&&!x.cost),
            "Only pending open sales can be cancelled",
          );
          let tickets = s.tickets.filter((t) => t.sale === x.id);
          check(
            tickets.every((t) => t.state === "New"),
            "Order already accepted. Review goods received and waste.",
          );
          if(x.tender!=="delivery"&&(x.mode||"float")==="float")check(balance(x.drawer) >= x.due, "Insufficient cash in drawer");
          detail = name(c.reason);
          for (let t of tickets) t.state = "Cancelled";
          for (let l of x.lines)
            for (let z of l.used) {
              movement(z.item, z.q, "Cancelled #" + x.id);
              fifo.restore(s, find(s.stock, z.item), z.layers, "Cancelled #" + x.id, d);
            }
          if(x.tender!=="delivery"&&(x.mode||"float")==="float"){find(s.people, x.waiter).cash += x.due;cashEvent("Cancellation",{sale:x.id,waiter:x.waiter,amount:x.due,drawer:x.drawer})}
          if(x.mealInfo){check(canAct("correctMeal"),"Employee reversal approval required");check(balance(x.drawer)>=x.cash,"Insufficient drawer cash");if(x.cash)cashEvent("Employee cancellation",{sale:x.id,employee:x.employee,amount:-x.cash,drawer:x.drawer})}
          if(x.journal){let orig = find(s.journals, x.journal);
          let reversal = journal(
            "Cancel sale #" + x.id + " · " + detail,
            orig.lines.map(([a, v]) => [a, -v]),
            { reversal: orig.id },
          );
          orig.reversed = reversal.id;}
          Object.assign(x, {
            state: "Cancelled",
            reason: detail,
            cancelledBy: user,
          });
          break;
        }
        case "ticket": {
          need("tickets");
          let t = find(s.tickets, c.id);
          check(require("./tickets").tracked(s.settings,t,s), "Progress tracking is off for this ticket");
          const stationRole = stations.stationForRole(s, u.role);
          check(!stationRole || t.station === stationRole, "Wrong station");
          let next = {
            New: "Accepted",
            Accepted: "Preparing",
            Preparing: "Ready",
            Ready: "Handed over",
          }[t.state];
          check(next);
          t.state = next;
          break;
        }
        case "extractReceipt": {
          check(extracted, "Receipt extraction requires the server reader adapter");
          check(s.gemini, "Configure the receipt reader in Settings first");
          check(extracted.lines.length > 0, "No purchase lines were legible on this receipt");
          const image = String(c.image || "");
          const digest = require("node:crypto").createHash("sha256").update(image).digest("hex");
          const rec = add(s.extractions, {
            imageHash: digest,
            image,
            mime: ["image/jpeg", "image/png", "image/webp"].includes(c.mime) ? c.mime : "image/jpeg",
            fileName: String(c.fileName || "").trim().slice(0, 120),
            supplier: extracted.supplier.name || "",
            tin: extracted.supplier.tin || "",
            vatId: extracted.supplier.vatId || "",
            reference: extracted.reference || extracted.fs || "",
            dateRaw: extracted.dateRaw || "",
            currency: extracted.currency || "ETB",
            lines: extracted.lines,
            subtotal: extracted.subtotal,
            discount: extracted.discount,
            service: extracted.service,
            vat: extracted.vat,
            gross: extracted.gross,
            warnings: extracted.warnings,
            needsReview: true,
            model: s.gemini.model,
            state: "Suggested",
          });
          detail = (rec.supplier || "Unknown supplier") + " · " + rec.lines.length + " suggested lines";
          break;
        }
        case "configureGemini": {
          authorize();
          const secret = String(c.secret || "").trim();
          const keyLooksOpenRouter = /^sk-or-/.test(secret);
          let provider = String(c.provider || "").trim().toLowerCase();
          if (!["", "gemini", "openrouter"].includes(provider))
            throw Error("Choose a receipt reader provider");
          if (!provider) provider = keyLooksOpenRouter ? "openrouter" : "gemini";
          if (provider === "gemini" && keyLooksOpenRouter) provider = "openrouter";
          const reuse=!secret&&s.gemini?.secret&&provider===s.gemini.provider;
          if (!reuse && provider === "openrouter")
            check(
              /^sk-or-(?:v1-)?[A-Za-z0-9_-]{16,}$/.test(secret),
              "Enter an OpenRouter API key (starts with sk-or-)",
            );
          else if(!reuse)
            check(/^[A-Za-z0-9_-]{20,}$/.test(secret), "Enter the Google AI Studio API key");
          const defaultModel =
            provider === "openrouter" ? "google/gemini-2.5-flash-lite" : "gemini-2.5-flash-lite";
          let model = String(c.model || defaultModel).trim();
          if (provider === "openrouter" && !model.includes("/") && /^gemini/i.test(model))
            model = "google/" + model;
          check(
            /^[A-Za-z0-9][A-Za-z0-9._:/@-]{2,119}$/.test(model),
            "Check the model name",
          );
          const agentModel=String(c.agentModel||s.gemini?.agentModel||require("./purchase-reader").defaultAgent).trim();
          check(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{2,119}$/.test(agentModel),"Check the matching model");
          s.gemini = {
            provider,
            model,agentModel,
            secret: reuse?s.gemini.secret:require("./proofs").protect(secret),
          };
          break;
        }
        case "disableGemini":
          authorize();
          delete s.gemini;
          break;
        case "backup": {
          authorize();
          check(String(c.passphrase || "").length >= 8, "Use a backup passphrase of at least 8 characters");
          check(file !== ":memory:", "Encrypted file backups need a file database");
          backupPassphrase = String(c.passphrase);
          detail = "Pending encrypted backup";
          break;
        }
        case "restoreBackup": {
          authorize();
          const restored = readEncryptedBackup(file, c.fileName, c.passphrase);
          check(
            restored && Array.isArray(restored.users) && Array.isArray(restored.people) && Array.isArray(restored.journals || []),
            "Backup does not contain a valid Sheger Gebeta database",
          );
          check(
            restored.users.some((x) => x.user === user && x.active && (x.roles || [x.role]).includes("Admin")),
            "Backup does not contain your active Admin account",
          );
          for(const f of restored.purchaseFiles||[]){
            const bytes=Buffer.from(f.data,"base64");
            check(bytes.length<=4000000&&require("node:crypto").createHash("sha256").update(bytes).digest("hex")===f.hash,"Damaged purchase document");
            db.prepare("INSERT OR REPLACE INTO purchase_files VALUES (?,?,?,?,?,?,?,?,?,?)").run(f.id,f.owner,f.kind,f.mime,f.filename,f.hash,bytes,f.status,f.result,f.created);
          }
          delete restored.purchaseFiles;
          const restoredAssets = Array.isArray(restored.menuAssets) ? restored.menuAssets : [];
          delete restored.menuAssets;
          const oldVersion = s.version || 1;
          for (const key of Object.keys(s)) delete s[key];
          Object.assign(s, restored);
          normalizeAccess(s);
          attendance.init(s);
          attendance.collectorDisable(s, {}, user);
          const insertAsset = db.prepare(
            "insert or ignore into menu_assets(hash,mime,bytes,width,height,size,created_at) values(?,?,?,?,?,?,?)",
          );
          for (const asset of restoredAssets) {
            const hash = menu.imageHash(asset?.hash);
            const bytes =
              typeof asset?.data === "string" && asset.data.length <= 700_000
                ? Buffer.from(asset.data, "base64")
                : null;
            if (!hash || !bytes || !["image/jpeg", "image/png", "image/webp"].includes(asset.mime)) continue;
            insertAsset.run(
              hash,
              asset.mime,
              bytes,
              Math.max(1, Math.min(4000, Math.round(Number(asset.width) || 1))),
              Math.max(1, Math.min(4000, Math.round(Number(asset.height) || 1))),
              bytes.length,
              asset.createdAt || new Date().toISOString(),
            );
          }
          s.version = oldVersion;
          detail = path.basename(String(c.fileName)) + " · attendance agent must reconnect";
          break;
        }
        case "configureProof": {
          authorize();
          const secret = String(c.secret || "").trim();
          check(
            /^mk_live_[A-Za-z0-9_-]+$/.test(secret) &&
              (c.bank==="COMPANY" || /^\d{6,30}$/.test(c.account)) &&
              ["COMPANY","CBE", "CBEBIRR", "BOA", "TELEBIRR", "AWASH", "DASHEN"].includes(
                c.bank,
              ),
            "Check key, bank and full receiving account",
          );
          s.payproof = {
            bank: c.bank,
            account: c.account,
            secret: require("./proofs").protect(secret),
          };
          for (let p of s.proofs)
            if (p.state === "Verified") p.state = "Review";
          break;
        }
        case "disableProof":
          authorize();
          delete s.payproof;
          for (let p of s.proofs)
            if (p.state === "Verified") p.state = "Review";
          break;
        case "fetchProof": {
          need("bank");
          check(
            verified && s.payproof,
            "Only server-confirmed proofs can be saved",
          );
          let old = s.proofs.find(
            (p) =>
              p.provider === verified.provider ||
              (p.bank === verified.bank && p.ref === verified.ref),
          );
          let value = { ...verified, amount: money(verified.amount) };
          if (old) {
            check(
              old.state === "Review" && old.provider === verified.provider,
              "Duplicate proof or reference",
            );
            Object.assign(old, value);
          } else add(s.proofs, value);
          detail = verified.provider;
          break;
        }
        case "proof": {
          need("bank");
          check(s.demo, "Manual proof simulation is limited to demo databases");
          let ref = name(c.ref).toUpperCase();
          check(!s.proofs.some((p) => p.ref === ref), "Reference already used");
          add(s.proofs, {
            ref,
            bank: name(c.bank),
            amount: money(c.amount),
            state: "Simulated",
          });
          break;
        }
        case "settle": {
          need("bank");
          let x = find(s.sales, c.id);
          check(x.state === "Pending", "Already settled");
          check(
            !u.role.endsWith("cashier") || u.role === x.terminal + " cashier",
            "Wrong terminal",
          );
          check(!x.mode||x.mode==="float","Use table collections");
          let cash = money(c.cash, true),
            bank = x.due - cash,
            tip = 0;
          check(bank >= 0);
          if (bank) {
            let p = find(s.proofs, c.proof);
            check(
              ((p.state === "Simulated" && s.demo) ||
                (p.state === "Verified" && !!s.payproof)) &&
                p.amount >= bank,
              "Missing, insufficient or used proof",
            );
            tip = p.amount - bank;
            p.state = "Connected";
            p.sale = x.id;
            x.proof = p.id;
          } else check(!c.proof, "Remove bank proof for cash sale");
          find(s.people, x.waiter).cash += cash;
          cashEvent("Customer payment",{sale:x.id,waiter:x.waiter,amount:cash,cash,bank,tip,drawer:x.drawer});
          Object.assign(x, { cash, bank, tip, state: "Settled" });
          journal("Settlement #" + x.id, [
            [1030, cash],
            [1050, bank + tip],
            [2020, -tip],
            [1060, -x.due],
          ]);
          break;
        }
        case "replace":
        case "tip": {
          need("pay");
          let x = find(s.sales, c.id),
            tip = c.action === "tip",
            n = tip ? x.tip-(x.retained||0) : collections.remaining(x),
            key = tip ? "tipPaid" : "replaced";
          check(
            x.state === "Settled" && n && !x[key] && balance(x.drawer) >= n,
            "Insufficient drawer cash or already paid",
          );
          x[key] = true;
          cashEvent(tip?"Tip payout":"Reimbursement",{sale:x.id,waiter:x.waiter,amount:tip?0:n,paid:n,drawer:x.drawer});
          if (!tip) find(s.people, x.waiter).cash += n;
          journal(c.action + " · #" + x.id, [
            [x.drawer, -n],
            [tip ? 2020 : 1030, n],
          ]);
          break;
        }
        case "return": {
          const result = require("./refunds").request({
            s, c, d, user, u, admin, check, find, add,
            canAct, name, dateLocked, late: c.late === true, today: day(),
            productRulesAt: productsV2.at,
            movement, fifo, journal, balance, stockLinesByStore, cashEvent,
          });
          detail = result.detail;
          if (c.direct === true && u.role === "Butcher cashier" && result.ret) {
            detail += " - " + require("./refunds").decide({
              s, c: { ...c, id: result.ret.id, decision: "Approve" }, d, user, u, admin,
              check, find, add, canAct, dateLocked, late: c.late === true, today: day(),
              productRulesAt: productsV2.at,
              movement, fifo, journal, balance, stockLinesByStore, cashEvent,
            });
          }
          break;
        }
        case "refund": {
          detail = require("./refunds").decide({
            s, c, d, user, u, admin, check, find, add,
            canAct, dateLocked, late: c.late === true, today: day(),
            productRulesAt: productsV2.at,
            movement, fifo, journal, balance, stockLinesByStore, cashEvent,
          });
          break;
        }
        case "importReport": {
          need("close");
          let r = c.report;
          check(
            r &&
              /^[a-f0-9]{64}$/.test(r.hash) &&
              Array.isArray(r.rows) &&
              r.rows.length > 0 &&
              r.rows.length <= 1500,
          );
          s.imports ??= [];
          check(!s.imports.some((x) => x.hash === r.hash), "Already imported");
          check(
            r.start <= r.end &&
              r.rows.reduce((n, x) => n + x.amount, 0) === r.net,
            "Invalid reporting interval or total",
          );
          check(
            r.rows.every(
              (x) =>
                /^P-[0-9]+$/.test(x.code) &&
                Number.isSafeInteger(x.amount) &&
                Number.isFinite(+x.qty),
            ),
          );
          add(s.imports, {
            hash: r.hash,
            start: r.start,
            end: r.end,
            rows: r.rows,
            net: r.net,
            tax: r.tax,
            gross: r.gross,
          });
          detail = r.hash;
          break;
        }
        case "mapArticle": {
          need("close");
          check(/^P-[0-9]+$/.test(c.code));
          let p = find(s.products, c.product);
          s.mapping ??= {};
          detail =
            c.code + " · " + (s.mapping[c.code] || "unmapped") + " → " + p.id;
          s.mapping[c.code] = p.id;
          break;
        }
        case "close": {
          check(!s.ops?.auditLosses?.some(x=>x.businessDay===d && require("./station-audit").unresolved(x)),"Resolve audit shortages before closing");
          check(!s.visits.some(v=>!v.closed&&v.date<=d),"Close open table visits first");
          need("close");
          for (let account of [1010, 1020]) {
            let counted = (s.counts || [])
              .filter((x) => x.account === account && x.date === d)
              .at(-1);
            let lines = s.journals
              .filter((j) => j.state === "Posted" && j.date <= d && business.activeDrawerEntry(s, account, j))
              .flatMap((j) => j.lines)
              .filter(([a]) => a === account);
            if (lines.length)
              check(
                counted &&
                  counted.actual === lines.reduce((a, [, n]) => a + n, 0),
                "Count both active drawers and resolve cash differences first",
              );
          }
          check(
            !s.sales.some(
              (x) =>
                x.date === d &&
                (x.special?.status==="Pending"||x.state === "Pending" ||
                  (x.bank && !x.replaced) ||
                  (x.tip && !x.tipPaid)),
            ) &&
              !s.journals.some((x) => x.date === d && x.state === "Draft") &&
              !s.returns.some((x) => x.date === d && x.state === "Received") &&
              !s.tickets.some((x) => x.date === d && require("./tickets").tracked(s.settings,x,s) && !["Handed over","Cancelled"].includes(x.state)),
            "Resolve outstanding sales, service, returns, payouts and draft journals first",
          );
          detail = name(c.reason);
          s.cashClosings ||= [];
          add(s.cashClosings,{time:new Date().toISOString(),holders:{...Object.fromEntries(s.people.filter(p=>p.role==="Waiter"&&p.active).map(p=>[p.id,p.cash])),Main:balance(1010),Butcher:balance(1020)}});
          s.closed.push(d);
          break;
        }
        case "reopen":
          authorize();
          detail = name(c.reason);
          s.closed = s.closed.filter((x) => x !== d);
          const closing=s.cashClosings?.findLast(x=>x.date===d&&!x.reopened);if(closing)closing.reopened=true;
          break;
        default:
          throw Error("Unknown command");
      }
      if(s.ops?.days.some(x=>x.date===d&&x.status==="Open")){
        const o=s.ops;
        if(balance(1010)<o.settings.minimum)operations.notify(o,["Admin","Main cashier"],"Main drawer below minimum",d,d+":drawer");
        for(const t of o.shifts.filter(t=>!t.end))if(find(s.people,t.waiter).cash<=o.settings.low)operations.notify(o,["Main cashier"],"Low working cash · "+t.name,d,d+":low:"+t.id);
      }
      if (enqueue) {
        if(s.officeReplica)s.pendingRefresh=true;
        let event = { ...(flow ? originalCommand : c), date: d };
        if (["sale","employeeSale","specialSale"].includes(c.action)){
          const saved=s.sales.find(x=>x.eventKey===c.key);
          if(saved.vip)event.vipVersion=saved.vipVersion;
          event.dailyVersion=saved.dailyVersion;event.paymentMode=saved.mode;event.shift=saved.shift;
          if(saved.time)event.time=saved.time;
          if(saved.visit===c.key)event.newVisit=true;
          else if(saved.visit)event.visit=saved.visit;
        }
        if (c.action === "sale" || c.action === "specialSale")
          event.catalog = c.cart.map(([id]) => {const {image,comment,description,...item}=find(s.products,id);return item});
        if(c.action==="collect")event.saleKeys=c.ids.map(id=>find(s.sales,id).eventKey);
        if (c.action === "settle") event.saleKey = find(s.sales, c.id).eventKey;
        if(draft)draft.event=event;
        else db.prepare("insert into outbox(event,actor,body) values (?,?,?)").run(
          c.key,
          user,
          JSON.stringify(event),
        );
      }
      if(["approveOrder","approveBudget","reviewLeave","approvePenalty","release","post","reject"].includes(c.action)){
        const records={approveOrder:s.orders,approveBudget:s.budgets,reviewLeave:s.leaves,approvePenalty:s.penalties,release:s.payroll,post:s.journals,reject:s.journals}
        const row=find(records[c.action],c.id)
        row.reviewedBy=user;row.reviewedAt=new Date().toISOString()
        operations.notify(s.ops,[],(ACTION_DEFS[c.action]||c.action)+" #"+row.id+" · "+row.state,d)
        Object.assign(s.ops.alerts.at(-1),{person:row.actor,forRole:row.requestRole})
      }
      if(paymentReview){
        check(paymentReview.state==="Approved" && paymentReview.paymentId && paymentReview.purchaseId,
          "Payment was not recorded");
        paymentReview.paymentCommandKey=originalCommand.key;
      }
      if(["product","category","mergeCategory","productV2"].includes(c.action))dailySales.validateConfig(s);
      s.version++;
      add(s.audit, {
        time: new Date().toISOString(),
        action: c.action,role:u.role,
        target: c.id || "",
        detail,
      });
      save(s);
      if (backupPassphrase) {
        const assetHashes = [
          ...new Set((s.products || []).map((p) => menu.imageHash(p.menuImage)).filter(Boolean)),
        ];
        const assetQuery = db.prepare(
          "select hash,mime,bytes,width,height,size,created_at from menu_assets where hash=?",
        );
        const menuAssets = assetHashes
          .map((hash) => assetQuery.get(hash))
          .filter(Boolean)
          .map((asset) => ({
            hash: asset.hash,
            mime: asset.mime,
            width: asset.width,
            height: asset.height,
            size: asset.size,
            createdAt: asset.created_at,
            data: Buffer.from(asset.bytes).toString("base64"),
          }));
        const savedDocs=new Set([...s.purchases,...(s.purchaseReviews||[]).flatMap(q=>[q,...(q.previousSubmissions||[])])].flatMap(x=>[x.invoiceId,...(x.documents||[]).map(f=>f.fileId)]).filter(Boolean));
        const docQuery=db.prepare("SELECT * FROM purchase_files WHERE id=?");
        const purchaseFiles=[...savedDocs].map(id=>docQuery.get(id)).filter(Boolean).map(({bytes,...row})=>({...row,data:Buffer.from(bytes).toString("base64")}));
        const info = writeEncryptedBackup(
          file,
          {...s,menuAssets,purchaseFiles},
          backupPassphrase,
        );
        s.backups ||= [];
        s.backups.push({ ...info, actor: user });
        if (s.audit?.length)
          s.audit[s.audit.length - 1].detail =
            info.fileName + " · " + info.bytes + " bytes · v" + info.version;
        save(s);
      }
      if(draft)return;
      db.prepare("insert into commands values(?,?,?)").run(
        c.key,
        user,
        s.version,
      );
      notifyChange();
      db.exec("COMMIT");
      if(paymentReview)return s;
    } catch (e) {
      db?.exec("ROLLBACK");
      if(c?.action==="employeeSale"&&!enqueue){
        const detail=/duplicate|already connected/i.test(e.message)?"Duplicate payment":/changed|Refresh/i.test(e.message)?"Stale checkout":/Insufficient/.test(e.message)?"Insufficient stock":"Checkout validation failed";
        db.prepare("INSERT INTO meal_exceptions VALUES(?,?,?,?,?)").run(new Date().toISOString(),day(),user,Number.isSafeInteger(+c.employee)?+c.employee:null,detail);
      }
      throw e;
    }
  }
  function agent(c) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const s = load();
      check(s, "Not configured");
      const out = attendance.agent(s, c);
      if (out.changed) {
        s.version++;
        notifyChange();
      }
      out.version = s.version;
      save(s);
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function view(user, role = null, filters = {}, deferReports = false) {
    let s = load(),
      u = s.users.find((x) => x.user === user && x.active);
    check(u, "Account disabled");
      if(role){check((u.roles||[u.role]).includes(role),"Role access revoked");u={...u,role}}
    const access = accessOf(s, u.role),
      permissions = legacyTokens(access),
      admin = u.role === "Admin",
      hasView = (...list) =>
        admin || list.some((x) => access.views.includes(x)),
      hasAction = (...list) =>
        admin || list.some((x) => access.actions.includes(x)),
      hasPerm = (...list) =>
        admin || list.some((x) => (access.permissions || []).includes(x));
    let out = {
      day: day(),
      template: s.template,
      version: s.version,
      settings: s.settings,
      closed: s.closed,
      periods: s.periods || [],
      permissions,
      permissionKeys: access.permissions || [],
      views: access.views,
      actions: access.actions,
      roleTraits: access.traits || {},
      rolePlatforms: access.platforms || [],
      role: u.role,
      user,
      demo: s.demo,
      stations: s.stations || stations.builtins(),
    };
    if(u.role==="Main cashier" && hasAction("refund")){
      out.damagePicker=s.damagePicker || fixedAssets.damagePicker(s,user);
    }
    if(admin || (u.role==="Supervisor" && hasAction("fixedAsset")))
      out.fixedAssets=fixedAssets.project(s,admin,user);
    if(admin || (u.role==="Supervisor" && hasAction("fixedAsset"))){
      out.productDamage=require("./station-audit").productDamageCatalog(s,out.day,user);
      out.materialCategories=s.materialCategories||[];
    }
    if(admin || (u.role==="Supervisor" && hasAction("fixedAsset")) || (u.role==="Main cashier" && hasAction("refund"))){
      out.fixedCashRequests=(s.fixedAssets?.events||[]).filter(e=>e.kind==="Damage" && e.route==="cash" && e.state==="Pending")
        .slice().reverse().map(e=>{
          const unit=e.unit||fixedAssets.price(s,e.fixedId);
          return {id:e.id,item:e.item,qty:e.qty,location:e.location,unit,amount:unit*e.qty,
            paidBy:e.paidBy,person:e.person,employee:e.employee,date:e.date,actor:e.actor,note:e.note};
        });
    }
    if(u.role==="Supervisor"){
      out.settings={company:s.settings.company};
      delete out.template;
      delete out.periods;
      delete out.stations;
      return out;
    }
    const roleBuiltin = s.roleMeta?.[u.role]?.builtin !== false;
    const fullPeople = hasView("employees", "attendance", "payroll") ||
      hasAction("person", "employeeDoc", "punch", "payroll", "release");
    if (admin) {
      out.roles = s.roles;
      out.access = normalizeAccess(s);
      out.viewOptions = VIEW_DEFS;
      out.actionOptions = ACTION_DEFS;
      out.adminOnly = [...ADMIN_ONLY];
      out.permissionCatalog = require("./permissions").PERMISSIONS;
      out.wastageRecords = s.wastageRecords || [];
      out.priceHistory = s.priceHistory || [];
      out.permissionCategories = require("./permissions").CATEGORIES;
      out.rolePermissions = s.rolePermissions;
      out.roleMeta = s.roleMeta;
      out.permissionSchema = s.permissionSchema;
      out.backups = s.backups || [];
      out.users = s.users.map(({ user, active, role, roles,inventory,employeeId }) => ({
        employeeId,
        inventory,
        roles: roles || [role],
        user,
        active,
        role,
      }));
    }
    if (
      hasView("ledger", "journal", "reports", "overview", "close", "payroll", "taxes", "assets", "bankrec", "budgets", "periods", "aging") ||
      hasAction(
        "draft",
        "post",
        "reject",
        "reverse",
        "account",
        "release",
        "payBill",
        "cashMove",
        "countCash",
        "depreciate",
        "depositBank",
        "reconcileBank",
        "budget",
        "approveBudget",
        "closePeriod",
      )
    )
      Object.assign(out, { accounts: s.accounts, journals: s.journals });
    if (
      fullPeople ||
      hasView("pos", "funds", "close", "leaves", "penalties", "staffFood") ||
      hasAction("sale", "fund", "replace", "tip", "loan", "repay", "leave", "reviewLeave", "penalty", "approvePenalty", "staffFoodServe")
    )
      out.people = s.people.map((p) => {
        let row = fullPeople
          ? p
          : {
              id: p.id,
              code: p.code,
              name: p.name,
              role: p.role,
              cash: p.cash,
              active: p.active,
              meal: p.meal,
              mealRates: p.mealRates,
              leaveDays: p.leaveDays || 0,
            };
        if (!admin && !roleBuiltin && !hasPerm("employees.compensation.view")) {
          const { salary, meal, mealRates, ...basic } = row;
          row = basic;
        }
        return row;
      });
    if (
      hasView("pos", "sales", "overview", "funds", "bank", "refund", "close", "payroll", "taxes", "customers", "aging", "bankrec") ||
      hasAction("sale", "settle", "cancelSale", "refund", "replace", "tip")
    )
      out.sales = s.sales.filter(
        (x) =>
          !u.role.endsWith("cashier") || (u.role===x.terminal+" cashier"&&(business.saleDate(s.dailyConfig,x)===out.day||x.state==="Pending")),
      );
    if (hasAction("loan", "repay") || hasView("funds"))
      out.loans = s.loans || [];
    if (
      hasView("close") ||
      hasAction("countCash", "importReport", "mapArticle", "close")
    ) {
      out.counts = s.counts || [];
      out.imports = s.imports || [];
      out.mapping = s.mapping || {};
      out.catalog = s.products.map(({ id, name }) => ({ id, name }));
    }
    if (
      hasView("pos", "products", "categories") ||
      hasAction("sale", "product", "category", "mergeCategory")
    ) {
      out.products = s.products.filter(p=>!u.role.endsWith("cashier")||p.terminal==="Both"||p.terminal===u.role.split(" ")[0]);
      out.categories = s.categories;
      out.menuCategories = s.menuCategories || [];
      out.menuCategoryMode = s.settings?.menuCategoryMode || "product";
      const amounts=new Map(s.stock.map(i=>[i.id,i.q]));
      out.lowPortions={};out.sellable=Object.fromEntries(out.products.map(p=>{
        const needs=new Map();
        for(const [id,n] of p.recipe)needs.set(id,(needs.get(id)||0)+n);
        out.lowPortions[p.id]=[...needs].some(([id,q])=>amounts.get(id)<6*q);return [p.id,[...needs].every(([id,q])=>amounts.get(id)>=(p.unit==="kg"?1:q))];
      }));
    }
    if (hasView("employees") || hasAction("person"))
      out.mealProducts = s.products.map(({ id, name }) => ({ id, name }));
    if (
      hasView("bank") ||
      hasAction("settle", "fetchProof", "replace", "tip")
    ) {
      out.proofs = s.proofs.filter(p=>s.demo||p.state!=="Simulated");
      out.proofEnabled = !!s.payproof || !!s.proofEnabled;
    }
    const stationId = stations.stationForRole(s, u.role);
    const stationWorkspaceId = stationId && stationId !== "StaffKitchen" ? stationId : null;
    const butcherInventory = u.role === "Butcher cashier";
    const visibilityTarget = categoryVisibility.targetForRole(s, u.role);
    const boardStation = stationWorkspaceId || (butcherInventory ? "Butcher" : null);
    if (boardStation)
      out.stationBoard = stockOps.stationBoard(s, u, out.day, boardStation);
    const inv=inventory.query(s,u,out.day,filters);
    const {stock,...summary}=inv;
    out.views=out.views.filter(v=>v!=="stock");
    if(inv.stores.length){
      out.inventory=summary;
      if(!stationWorkspaceId)out.views.push("stock");
    }
    if(inv.stores.length||stationWorkspaceId||butcherInventory||hasView("stock","request","purchases","products","close")||hasAction("purchase","request","order","transfer","approveRequest")||hasPerm("inventory.materials.view","inventory.request.view")){
      const canSeeCost = admin || inv.access.cost || hasAction("materialPrice") || hasPerm("inventory.materials.cost.view");
      out.materials = (s.materials||[]).filter(m=>!m.retired && (u.role==="Stock" || u.role==="F&B" || inv.stores.some(loc=>inv.access[loc]==="write")) && !stock.some(i=>i.materialId===m.materialId) && categoryVisibility.materialAllowed(s, visibilityTarget, m)).map(m=>{
        const {stockLimits,...visible}=m;
        const {buyingPrice,buyingPriceExact,buyingPriceFactor,buyingUnit,...basic}=visible;
        return canSeeCost || u.role==="Stock"?visible:basic;
      });
      if(u.role==="Stock"){
        out.purchaseCatalog=out.materials;
        out.materials=[];
        out.storeDispatch=inventory.rights(u,s).Store!=="read" && hasAction("transfer");
      }
      const restrictedStock = !!out.stationBoard?.restricted || butcherInventory;
      const stationStock = butcherInventory
        ? stock.filter((item) => item.store === "Butcher")
        : stock;
      out.stock=stationStock.filter(i=>!i.removedBalance||i.q)
        .filter((i) => categoryVisibility.materialAllowedById(s, visibilityTarget, i.materialId))
        .map(item=>{
        if(canSeeCost)return item;
        const {buyingPriceExact,buyingPriceFactor,...projected}=item;
        return projected;
      });
      if (restrictedStock) {
        // Restricted station views never receive live stock quantities on the
        // device. They work from the latest approved audit closing and the
        // transfers after that closing.
        out.stock = out.stock.map((item) => {
          const { q, cost, value, batches, status, minimum, batchRemain, batchValue, nextCost, buyingPrice, buyingUnit, buyingPriceExact, buyingPriceFactor, ...visible } = item;
          return visible;
        });
      }
      out.materialsCatalog = stockOps.materialCatalog(s, visibilityTarget);
      if (hasAction("transfer") || stationWorkspaceId || butcherInventory) {
        // Lightweight levels used by the transfer preview so every role can see
        // how much the selected destination already holds. Restricted stations
        // never see their own live quantities.
        const ownStore = restrictedStock ? (stationWorkspaceId || "Butcher") : null;
        out.stockAvailability = (s.stock || [])
          .filter((i) => (u.role!=="Stock" || i.store==="Store") && !(ownStore && i.store === ownStore))
          .filter((i) => categoryVisibility.materialAllowedById(s, visibilityTarget, i.materialId))
          .map((i) => ({
            stockId: i.id,
            materialId: i.materialId,
            store: i.store,
            name: i.name,
            unit: i.unit,
            q: i.q,
            allowDecimal: i.allowDecimal !== false,
          }));
      }
    }
    if(out.products){
      out.availability=Object.fromEntries(stock.map(i=>[i.id,{name:i.name,q:i.q,unit:i.unit}]));
      out.products=out.products.map(p=>p.recipe.some(([id])=>!out.availability[id])?{...p,recipe:[],recipeInputs:[],restrictedRecipe:true}:p);
    }
    if(["Admin","Finance & Accounting","F&B"].includes(u.role)){
      out.butcherPortions=s.sales.filter(x=>x.terminal==="Butcher"&&x.state!=="Cancelled"&&x.lines.every(l=>l.unit!=="kg")).flatMap(x=>x.lines.map(l=>({
        date:x.date,id:x.id,name:l.name,n:l.n,employee:!!x.employee,
        usage:inv.stores.includes("Butcher")?(l.used||[]).filter(z=>z.store==="Butcher").map(z=>{
          const item=s.stock.find(i=>i.id===z.item)
          return [item?.name,z.q,item?.unit]
        }):undefined
      })))
    }
    if(out.sales)for(const sale of out.sales){
      sale.cashier = sale.actor || "";
      for(const line of sale.lines||[]){
        const stores = [];
        for(const z of line.used||[]){
          const item=(s.stock||[]).find(i=>i.id===z.item);
          const store=z.store || item?.store || "";
          if(store && !stores.includes(store)) stores.push(store);
        }
        line.sourceStores = stores;
      }
    }
    if(!admin&&out.sales)for(const sale of out.sales){
      for(const line of sale.lines||[]){
        delete line.used; if(!hasPerm("sales.daily.report")&&!inv.access.cost)delete line.buyingValue;
        if(!inv.access.cost){delete line.cost;delete line.staffCost}
      }
      if(!inv.access.cost){if(!hasPerm("sales.daily.report"))delete sale.cost;delete sale.staffCost;for(const l of sale.lines)delete l.staffCost}
    }
    if(u.role!=="F&B"&&(hasView("stock","request")||hasAction("request","transfer","count","waste","approveRequest")||stationWorkspaceId))
      out.requests=(s.requests||[]).filter(x =>
        admin || hasAction("approveRequest") || inv.stores.includes(x.store) ||
        (stationWorkspaceId && x.store === stationWorkspaceId) ||
        (butcherInventory && x.store === "Butcher") || x.actor === user);
    if (out.requests) {
      const seesStore = admin || hasAction("approveRequest") || inv.stores.includes("Store");
      out.requests = out.requests.map((r) => ({
        ...r,
        from: r.from || "Store",
        lines: Array.isArray(r.lines)
          ? r.lines.map((l) => ({
              ...l,
              ...(seesStore
                ? {
                    available: (() => {
                      const line = (s.stock || []).find(
                        (i) => i.store === "Store" && i.materialId === l.materialId,
                      );
                      return line ? line.q : 0;
                    })(),
                  }
                : {}),
            }))
          : r.lines,
      }));
    }
    if (hasView("stock","request") || hasAction("request","transfer","approveRequest") || stationWorkspaceId || butcherInventory) {
      const canSeeValue = admin || inv.access.cost || hasPerm("inventory.materials.cost.view");
      const visibleStore = (loc) => admin || hasAction("approveRequest") || inv.stores.includes(loc) || (stationWorkspaceId && loc === stationWorkspaceId) || (butcherInventory && loc === "Butcher");
      out.stockTransfers = (s.stockTransfers || [])
        .filter(t => u.role==="Stock" ? t.from==="Store" || t.to==="Store" : visibleStore(t.to) || visibleStore(t.from) || (t.actor === user && visibleStore(t.from)))
        .map(t => ({
          ...t,
          lines: (t.lines || []).map(({ value, sourceLayers, ...line }) => canSeeValue ? { ...line, value } : line),
        }));
    }
    const ticketsAllowed = u.role!=="F&B" && !(u.role === "Bar" || (out.stationBoard && out.stationBoard.kind === "custom"));
    if (ticketsAllowed && (hasView("tickets", "close") || hasAction("ticket", "countCash", "close"))) {
      let list = s.tickets.filter((t) => !stationId || t.station === stationId);
      out.tickets = list.map(t => ({
        ...t,
        tracked: require("./tickets").tracked(s.settings, t, s),
        ingredients: stockOps.ticketRecipe(s, t),
      }));
    }
    if (admin || hasView("stock") || hasAction("transfer", "stock"))
      out.wastageRecords = (s.wastageRecords || []).filter((r) => admin || inv.stores.includes(r.store));
    const canSeeReturns =
      hasView("refund", "close") ||
      hasAction("return", "refund") ||
      u.role === "F&B" ||
      u.role === "Admin";
    if (canSeeReturns) {
      let list = s.returns || [];
      if (u.role.endsWith("cashier")) {
        const term = u.role.split(" ")[0];
        list = list.filter((r) => {
          const sale = s.sales.find((a) => a.id === r.sale);
          return ((sale && sale.terminal) || r.terminal || r.station) === term;
        });
      } else if (stationWorkspaceId && !admin) {
        list = list.filter(
          (r) =>
            r.station === stationWorkspaceId ||
            r.actor === user ||
            r.requestRole === u.role ||
            (Array.isArray(r.sourceStores) && r.sourceStores.includes(stationWorkspaceId)) ||
            (r.lines || []).some((l) => l.station === stationWorkspaceId),
        );
      }
      out.returns = list.map((r) => {
        const sale = s.sales.find((a) => a.id === r.sale);
        const copy = {
          ...r,
          terminal: r.terminal || sale?.terminal || "",
          station: r.station || (r.lines || [])[0]?.station || "",
          saleCashier: sale?.actor || "",
          saleWaiterId: sale?.waiter ?? null,
          saleWaiterName: sale?.name || "",
          originalDate: sale ? business.saleDate(s.dailyConfig, sale) : r.date,
        };
        copy.lines = (r.lines || []).map((l) => {
          const restock = Array.isArray(l.restock) ? l.restock : [];
          const restockStores = [
            ...new Set(restock.map((z) => z.store).filter(Boolean)),
          ];
          const line = { ...l, restockStores };
          if (!admin) {
            if (!inv.access.cost) {
              delete line.cost;
              delete line.staffCost;
            }
            line.restock = restock.map(({ value, ...z }) => z);
          }
          return line;
        });
        if (!admin && !inv.access.cost) delete copy.cost;
        return copy;
      });
    }
    const needsRefundLookup =
      hasAction("return", "refund") || u.role.endsWith("cashier") || u.role === "Admin";
    if (needsRefundLookup) {
      const refundSales = s.sales
        .filter(
          (x) =>
            ["Settled", "Partly refunded"].includes(x.state) &&
            business.saleDate(s.dailyConfig, x) === out.day &&
            (x.due > 0 || x.mealInfo) &&
            (!u.role.endsWith("cashier") ||
              x.terminal === u.role.split(" ")[0]) &&
            (!stationWorkspaceId ||
              x.mealInfo ||
              (x.lines || []).some((l) => l.station === stationWorkspaceId)),
        )
        .slice(-100);
      const mapped = refundSales.map((x) => ({
        id: x.id,
        terminal: x.terminal,
        cashier: x.actor || "",
        date: business.saleDate(s.dailyConfig, x) || x.date,
        code: x.code,
        state: x.state,
        due: x.due,
        refundedAmount: x.refundedAmount || 0,
        tax: x.tax || 0,
        waiter: x.waiter,
        waiterId: x.waiter,
        waiterName: x.name || "",
        mealInfo: x.mealInfo ? { name: x.mealInfo.name } : null,
        lines: (x.lines || [])
          .filter(
            (l) =>
              !stationWorkspaceId || x.mealInfo || l.station === stationWorkspaceId,
          )
          .map((l) => {
            const stores = [];
            for (const z of l.used || []) {
              const item = (s.stock || []).find((i) => i.id === z.item);
              const store = z.store || item?.store || "";
              if (store && !stores.includes(store)) stores.push(store);
            }
            return {
              product: l.product,
              name: l.name,
              n: l.n,
              unit: l.unit,
              station: l.station,
              price: l.price,
              amount: l.amount,
              covered: l.covered || 0,
              taxExempt: !!l.taxExempt,
              sourceStores: stores,
              returned:
                require("./refunds").saleReturnedMilli(s, x.id, l) / 1000,
            };
          }),
      }));
      if (!out.sales || stationWorkspaceId) out.returnableSales = mapped;
      out.refundWaiters = (s.people || [])
        .filter((p) => p.active !== false && p.role === "Waiter")
        .map((p) => ({ id: p.id, name: p.name }));
    }
    if(deferReports && admin)out.reportsDeferred=true;
    if (hasView("audit") && !out.reportsDeferred) {
      out.audit=s.audit;
      if(admin)out.audit=s.audit.concat(draft ? [] : db.prepare("SELECT *, 'Rejected employee meal' AS action FROM meal_exceptions ORDER BY rowid DESC LIMIT 500").all()).sort((a,b)=>String(a.time).localeCompare(String(b.time)))
    }
    if (hasView("payroll")) out.payroll = s.payroll;
    if (hasView("employees", "attendance") || hasAction("person", "punch", "attendanceMapping", "attendanceSchedule", "attendanceCorrection"))
      out.attendance = s.attendance;
    if (hasView("employees", "attendance") || hasAction("person", "employeeCategory", "employeeWork", "attendanceSchedule")) {
      workSchedule.init(s);
      out.employeeCategories = s.employeeCategories || [];
      out.employeeWork = Object.fromEntries((s.people || []).map((p) => [p.id, workSchedule.project(s, p.id)]));
    }
    Object.assign(
      out,
      attendance.viewFor(s, { admin, views: access.views, actions: access.actions }),
    );
    if (
      hasView("purchases", "orders", "assets", "suppliers", "taxes", "aging") ||
      hasAction("purchase", "asset", "purchaseDoc", "cancelPurchase", "payBill", "order", "receiveOrder", "depreciate", "supplierReturn")
    )
      out.purchases = s.purchases;
    if (hasView("purchases") || hasAction("supplierReturn"))
      out.supplierReturns = s.supplierReturns || [];
    if (out.purchases || out.accounts) {
      out.purchasePaymentAccount = s.purchasePaymentAccount || null;
      out.supplierCreditAccount = s.supplierCreditAccount || null;
    }
    if(u.role==="Stock")out.suppliers=s.suppliers.filter(x=>x.active).map(({id,name,active,materialIds})=>({id,name,active,materialIds}));
    if(u.role==="Stock" || hasAction("purchase","purchaseDoc"))out.purchaseReviews=(s.purchaseReviews||[]).filter(q=>admin||q.actor===user||(u.role==="F&B" && q.workflow===1));
    out.agentModel=s.gemini?.agentModel||require("./purchase-reader").defaultAgent;
    out.geminiEnabled = !!s.gemini;
    out.geminiProvider = s.gemini?.provider || (s.gemini ? "gemini" : "");
    out.geminiModel = s.gemini?.model || "";
    if (hasView("purchases") || hasAction("extractReceipt", "purchase"))
      out.extractions = s.extractions || [];
    if (hasView("bankrec") || hasAction("bankAccount", "bankLine", "deleteBankLine", "reconcileBank", "depositBank")) {
      out.bankAccounts = s.bankAccounts || [];
      out.bankLines = s.bankLines || [];
    }
    if (hasView("budgets") || hasAction("budget", "approveBudget"))
      out.budgets = s.budgets || [];
    if (
      hasView("leaves", "penalties", "employees", "payroll") ||
      hasAction("leave", "reviewLeave", "penalty", "approvePenalty", "payroll")
    ) {
      out.leaves = s.leaves || [];
      out.penalties = s.penalties || [];
    }
    if (hasView("customers") || hasAction("sale", "customer"))
      out.customers = s.customers;
    if (
      hasView("suppliers", "orders") ||
      hasAction("supplier", "order", "receiveOrder") ||
      (hasView("purchases") || hasAction("purchase", "asset"))
    )
      out.suppliers = admin || u.role==="F&B" || hasAction("supplier") ? s.suppliers :
        s.suppliers.map(({bankAccounts,...supplier})=>supplier);
    if(out.suppliers)out.supplierCategories=supplierCategories.list(s);
    if (
      hasView("orders") ||
      hasAction("order", "approveOrder", "receiveOrder", "cancelOrder")
    )
      out.orders = s.orders;
    if (
      hasView("funds") ||
      hasAction("fund", "replace", "tip", "loan", "repay")
    )
      out.funds = s.funds;
    if(hasView("pos","sales","funds","close","settings")||hasAction("sale","settle")){
      out.collectionPolicy=s.collectionPolicy;out.tables=s.tables;
      out.visits=collections.project(s);
      if(s.sharedVisits)for(const v of out.visits){
        const other=s.sharedVisits.find(t=>t.key===v.key);
        if(other){v.count+=other.count;v.total+=other.total;v.outstanding+=other.outstanding;v.counters=[...new Set([...v.counters,...other.counters])];v.waiters=[...new Set([...v.waiters,...other.waiters])];v.awaiting||=other.awaiting}
      }
    }
    if(hasView("funds","close")){out.cashEvents=s.cashEvents;out.openings=s.openings;out.cashClosings=s.cashClosings||[];out.drawers={Main:balanceView(1010),Butcher:balanceView(1020)}}
    if(["Admin","Finance & Accounting","HR","F&B","Main cashier","Butcher cashier"].includes(u.role)||hasView("meals")||hasPerm("allowances.view")||hasAction("assignMeals"))out.meals=s.mealReplica||require("./meals").project(s,out.day,u.role,hasAction("assignMeals"),access);
    if (hasView("staffFood") || hasPerm("staff_food.view") || hasAction("staffFoodServe", "staffFoodProduct", "staffFoodProgram", "staffFoodLimit"))
      out.staffFood = staffFood.project(s, u.role, admin || hasPerm("staff_food.products.edit") || hasPerm("staff_food.program.edit") || hasPerm("staff_food.limits.edit"), admin || hasPerm("staff_food.post"), admin || hasPerm("staff_food.analysis.view"));
      out.operations=operations.view(s,u,access);
      if(s.dailyConfig&&out.operations?.invoiceDays){
        for(const d of Object.keys(out.operations.invoiceDays)){
          if(d<s.dailyConfig.since)continue;
          const invoice=receipts.summary(d);
          const sold=s.sales.filter(x=>business.saleDate(s.dailyConfig,x)===d&&x.state!=="Cancelled").reduce((n,x)=>n+x.due,0);
          out.operations.invoiceDays[d]={cenet:true,...invoice,sold,other:sold-invoice.amount};
        }
      }
    if (hasView("ptcosts", "cashflow") || hasAction("ptCost", "ptPurchase", "ptMaterial", "ptApprove", "ptApproveAll", "ptDeposit", "ptReverse", "ptCategory"))
      out.pt = pt.project(s, out.day);
    out.inbox=require("./inbox").project(s,u,access,out.day);
    if(admin||hasAction("sale"))out.vip=s.vip||{version:0,general:0,products:{}};
    out.materialCategories=categoryVisibility.filterCategories(s,visibilityTarget,s.materialCategories||[]);
    if(admin||u.role==="F&B")out.categoryVisibility=structuredClone(s.categoryVisibility||{version:1,hidden:{}});
    out.units = s.units || [];
    out.packTrees = s.packTrees || [];
    if(admin || u.role==="Stock" || hasAction("purchase","supplier") || u.role==="Finance & Accounting")out.miniMaterials=require("./mini-materials").list(s);
    if (admin || hasView("settings", "tables", "products"))
      out.menuSite = menu.publicSiteSettings(s.menuSite);
    if (
      hasView("delivery", "pos", "sales", "opAudit") ||
      hasAction("sale", "deliverySettle", "dailyAudit")
    )
      out.delivery = delivery.project(s, u.role, access);
    if(hasAction("dailyAudit")){out.proofEnabled=!!s.payproof;out.proofs=s.proofs.filter(p=>s.demo||p.state!=="Simulated")}
    if((u.role==="F&B"||hasAction("dailyAudit"))&&out.operations){
      const dates=new Set([out.day,...out.operations.days.map(a=>a.date),...out.operations.historical.map(a=>a.date)])
      for(const field of ["sales","butcherPortions","visits","cashEvents","cashClosings","openings"])if(out[field])out[field]=out[field].filter(x=>dates.has(x.date))
      for(const field of ["vouchers","drawer","shifts","events","cashEvents","transfers","handovers","custody","moves"])if(out.operations[field])out.operations[field]=out.operations[field].filter(x=>dates.has(x.date))
    }
    if (s.dailyConfig && out.sales)
      out.sales = out.sales.map(x => ({ ...x, businessDate: business.saleDate(s.dailyConfig, x) }));
    out.dailySales=dailySales.project(s,u,out,admin||hasPerm("sales.daily.report"),receipts,balanceView);
    if (out.dailySales?.enabled) require("./station-audit").project(s,out,filters);
    require("./food-batch").project(s,out,filters);
    function balanceView(account){return s.journals.filter(j=>j.state==="Posted"&&business.activeDrawerEntry(s,account,j)).flatMap(j=>j.lines).reduce((n,[a,v])=>n+(a===account?v:0),0)}
    return out;
  }
  function menuUser(user, role) {
    let s = load(),
      u = s.users.find((x) => x.user === user && x.active);
    check(u, "Sign in again");
    if (role) {
      check((u.roles || [u.role]).includes(role), "Role access revoked");
      u = { ...u, role };
    }
    const access = accessOf(s, u.role);
    check(
      u.role === "Admin" ||
        (access.permissions || []).some((k) => ["products.create", "products.edit.menu_image"].includes(k)) ||
        access.actions.includes("product"),
      "Permission denied",
    );
    return u;
  }
  function menuAssetGet(user, role, c) {
    menuUser(user, role);
    const hash = menu.imageHash(c?.hash);
    check(hash, "Choose a valid menu image");
    const row = db
      .prepare("select hash,mime,bytes,width,height,size from menu_assets where hash=?")
      .get(hash);
    check(row, "Menu image not found");
    return {
      hash: row.hash,
      mime: row.mime,
      width: row.width,
      height: row.height,
      size: row.size,
      dataUrl: "data:" + row.mime + ";base64," + Buffer.from(row.bytes).toString("base64"),
    };
  }
  function menuAssetPut(user, role, c) {
    menuUser(user, role);
    const asset = menu.decodeImage(c?.dataUrl);
    const width = Number(c?.width),
      height = Number(c?.height);
    check(
      Number.isInteger(width) && width >= 1 && width <= 4000 &&
        Number.isInteger(height) && height >= 1 && height <= 4000,
      "Check the menu image dimensions",
    );
    db.prepare(
      "insert or ignore into menu_assets(hash,mime,bytes,width,height,size,created_at) values(?,?,?,?,?,?,?)",
    ).run(
      asset.hash,
      asset.mime,
      asset.bytes,
      width,
      height,
      asset.size,
      new Date().toISOString(),
    );
    return { hash: asset.hash, mime: asset.mime, width, height, size: asset.size };
  }
  function publicMenu(tableKey = "") {
    // The website can be live before the owner finishes the Windows setup.
    const s = load() || {};
    const lookup = db.prepare("select width,height from menu_assets where hash=?");
    return menu.publicMenu(s, tableKey, (hash) => lookup.get(hash));
  }
  function publicMedia(rawHash) {
    const hash = menu.imageHash(rawHash);
    check(hash, "Menu image not found");
    const s = load() || {};
    const referenced = (s.products || []).some(
      (p) =>
        p.active !== false &&
        p.menuVisible !== false &&
        !p.allowanceOnly &&
        p.menuImage === hash &&
        (s.categories || []).some((category) => category.id === p.categoryId && category.active !== false),
    );
    check(referenced, "Menu image not found");
    const asset = db
      .prepare("select mime,bytes,width,height,size from menu_assets where hash=?")
      .get(hash);
    check(asset, "Menu image not found");
    return {
      hash,
      mime: asset.mime,
      base64: Buffer.from(asset.bytes).toString("base64"),
      width: asset.width,
      height: asset.height,
      size: asset.size,
    };
  }
  if(draft)return {run,view};
  return {
    load,
    sessions,
    changeSeq,
    notifyChange,
    receipts,
    recordFeed(date,terminal,id,rows){
      db.exec("BEGIN IMMEDIATE");
      try{
        const s=load(),now=Date.now();
        if(s.dailyConfig?.[terminal]===id){
          const beforeDrawer = terminal === "Main" && rows ? business.mainMoney(s,date)?.available : null;
          const feed=(s.transferFeed??={})[date]??={};
          const old=feed[terminal]?.id===id?feed[terminal]:{id,rows:[],posted:feed[terminal]?.posted||0};
          const other=feed[terminal==="Main"?"Butcher":"Main"];
          if(rows?.some(row=>other?.rows.some(x=>x.provider===row.provider)))rows=null;
          if(rows&&terminal==="Main"&&(s.deliveryLinks||[]).some(l=>l.paidDate===date&&l.status!=="Rejected"&&!rows.some(r=>r.provider===l.provider&&r.amount===l.amount)))rows=null;
          feed[terminal]=rows?{id,rows,checked:now,synced:now}:{...old,checked:now,failed:true};
          const total=rows?.reduce((n,r)=>n+r.amount,0);
          const reserved=(s.deliveryLinks||[]).filter(l=>l.paidDate===date&&l.status!=="Rejected"&&terminal==="Main").reduce((n,l)=>n+l.amount,0);
          const delta=total-reserved-(old.posted||0);
          feed[terminal].posted=old.posted||0;
          if(rows&&delta&&(dateLocked(s,date)||total<reserved))feed[terminal].failed=true;
          if(rows&&delta&&!dateLocked(s,date)&&total>=reserved){
            post(s,"PayProof",date,"Daily transfers · "+terminal,[[terminal==="Main"?1010:1020,-delta],[1050,delta]]);
            feed[terminal].posted=total-reserved;
          }
          // A zero-bank refresh can release newly confirmed cash to the cashier.
          if(rows && (delta || (beforeDrawer != null && beforeDrawer !== business.mainMoney(s,date)?.available))) s.version++;
          save(s);
        }
        db.exec("COMMIT")
      }catch(e){db.exec("ROLLBACK");throw e}
    },
    setup,
    run,
    agent,
    view,
    queue,
    devices:require("./cashier-devices")(db),
    purchaseFile:files.rpc,
    menuAssetGet,
    menuAssetPut,
    publicMenu,
    publicMedia,
    revoke(snapshot) {
      // Leave queued receipts intact while invalidating the cached session.
      save(snapshot);
    },
    install(snapshot) {
      check(queue().length === 0, "Cannot refresh while unsynced sales exist");
      save(snapshot);
    },
    ack(event) {
      db.prepare("delete from outbox where event=?").run(event);
    },
    close: () => db.close(),
  };
}
module.exports = {
  create,
  matches,
  day,
  accessOf,
  ACTION_DEFS,
  ADMIN_ONLY,
  ACTION_KEYS,
  VIEW_KEYS,
};
