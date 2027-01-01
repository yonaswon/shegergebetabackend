// Central detailed permission catalog for Sheger Gebeta.
// Every UI gate and backend check should reference a key in this registry.
// Legacy views/actions are derived from these keys for compatibility with
// existing clients, saved sessions and older migrations.

const CATEGORIES = [
  { id: "core", label: "Dashboard & navigation", description: "Overview, workspace shortcuts, global search and inbox" },
  { id: "sales", label: "Sales & POS", description: "Point of sale, receipts, collections, tables and visits" },
  { id: "cash", label: "Cash & daily operations", description: "Drawers, waiter funds, transfers, daily close and audit" },
  { id: "banking", label: "Banking & PayProof", description: "Bank proofs, payment verification and delivery settlements" },
  { id: "audit", label: "Audit & stock verification", description: "Daily audit, custody, handover and stock verification" },
  { id: "catalog", label: "Products & menu", description: "Products, prices, menu listing, categories and website QR" },
  { id: "inventory", label: "Inventory & materials", description: "Stock, materials, units, packs, transfers and counts" },
  { id: "suppliers", label: "Suppliers & customers", description: "Supplier and customer records and credit" },
  { id: "purchasing", label: "Purchasing & assets", description: "Purchases, receipts, supplier returns, orders and assets" },
  { id: "accounting", label: "Accounting", description: "Ledger, journals, reports, banks, budgets, periods and PT costs" },
  { id: "people", label: "People & HR", description: "Employees, attendance, leave, penalties, payroll and allowances" },
  { id: "delivery", label: "Delivery apps", description: "Delivery app configuration, balances and settlements" },
  { id: "sms", label: "Bank SMS", description: "SMS source settings and mobile bank SMS message screen" },
  { id: "administration", label: "Administration", description: "Roles, users, settings, backups and integrations" },
];

const LEGACY_VIEW_KEYS = [
  "overview", "pos", "sales", "funds", "bank", "tickets", "refund", "close",
  "products", "categories", "stock", "units", "delivery", "request", "purchases",
  "orders", "suppliers", "ledger", "journal", "reports", "taxes", "cashflow",
  "ptcosts", "assets", "bankrec", "budgets", "periods", "aging", "customers",
  "employees", "leaves", "penalties", "attendance", "payroll", "users", "audit", "settings",
  "staffFood",
];

const LEGACY_ACTION_KEYS = [
  "dayOps", "shiftOps", "dispatchCash", "receiveCash", "dailyAudit", "approveStock",
  "submitCount", "barWaste", "handover", "ptDeposit", "ptCost", "ptPurchase", "ptMaterial",
  "ptApprove", "ptApproveAll", "ptReverse", "ptCategory", "employeeCategory", "employeeWork",
  "reviewSpecial", "sale", "correctMeal", "assignMeals", "mealPlan",
  "discount", "paymentPolicy", "registerTable", "rotateTableKey", "menuSettings",
  "correctPayment", "settle", "cancelSale", "return", "refund", "resetCode", "ticket",
  "fund", "replace", "tip", "countCash", "cashMove", "fetchProof", "purchase",
  "purchasePriceOverride", "fixedAsset", "asset", "purchaseDoc", "cancelPurchase", "payBill", "order",
  "approveOrder", "receiveOrder", "cancelOrder", "depreciate", "supplierReturn",
  "customer", "supplier", "stock", "materialUpdate", "pack", "unitCatalog",
  "materialPrice", "deliveryApp", "deliverySettle", "waste", "count", "transfer",
  "request", "approveRequest", "confirmTransfer", "product", "category", "mergeCategory", "receiptSettings", "person",
  "station", "wastageApprove",
  "staffFoodProduct", "staffFoodProgram", "staffFoodLimit", "staffFoodServe", "staffFoodReprint",
  "employeeDoc", "punch", "attendanceShift", "attendanceGroup", "attendanceAssign",
  "attendanceHoliday", "attendanceMap", "attendanceSchedule", "attendanceMapping", "attendancePolicy", "attendanceCorrection",
  "attendanceRecalculate", "attendanceCollector", "leave", "reviewLeave", "penalty",
  "approvePenalty", "payroll", "release", "loan", "repay", "draft", "post", "reject",
  "reverse", "account", "importReport", "mapArticle", "extractReceipt", "backup",
  "restoreBackup", "bankAccount", "bankLine", "deleteBankLine", "reconcileBank",
  "depositBank", "budget", "approveBudget", "closePeriod", "reopenPeriod", "close",
  "reopen", "configureProof", "disableProof", "configureGemini", "disableGemini",
  "user", "role", "settings", "proof",
];

const list = [];
const byKey = new Map();
const LEGACY_ACTION_TO_PERMISSIONS = new Map();
const LEGACY_VIEW_TO_PERMISSIONS = new Map();
function add(key, label, category, opts = {}) {
  if (!key || byKey.has(key)) throw new Error("Duplicate permission key: " + key);
  if (!CATEGORIES.some((c) => c.id === category)) throw new Error("Unknown category for " + key);
  const def = {
    key,
    label,
    description: opts.description || "",
    category,
    kind: opts.kind || "action",
    screen: opts.screen || null,
    risk: opts.risk || "low",
    requires: opts.requires || [],
    legacy: {
      views: opts.views || [],
      actions: opts.actions || [],
      tokens: opts.tokens || [],
    },
    adminOnly: !!opts.adminOnly,
    platforms: opts.platforms || ["windows", "android"],
  };
  list.push(def);
  byKey.set(key, def);
  for (const action of def.legacy.actions) {
    if (!LEGACY_ACTION_TO_PERMISSIONS.has(action)) LEGACY_ACTION_TO_PERMISSIONS.set(action, []);
    LEGACY_ACTION_TO_PERMISSIONS.get(action).push(def.key);
  }
  for (const view of def.legacy.views) {
    if (!LEGACY_VIEW_TO_PERMISSIONS.has(view)) LEGACY_VIEW_TO_PERMISSIONS.set(view, []);
    LEGACY_VIEW_TO_PERMISSIONS.get(view).push(def.key);
  }
}
function ensure(key, label, category, opts = {}) {
  if (byKey.has(key)) return byKey.get(key);
  add(key, label, category, opts);
  return byKey.get(key);
}

// ---- Screen / list views ----
const VIEWS = {
  overview: ["dashboard.view", "View dashboard overview", "core"],
  pos: ["pos.view", "Open Point of Sale", "sales"],
  sales: ["sales.view", "View sales & collections", "sales"],
  funds: ["waiter_funds.view", "View waiter funds", "cash"],
  bank: ["bank_proofs.view", "View bank proofs", "banking"],
  tickets: ["tickets.view", "View station tickets", "sales"],
  refund: ["refunds.view", "View returns & refunds", "sales"],
  close: ["daily_close.view", "View daily close", "cash"],
  products: ["products.view", "View products list", "catalog"],
  categories: ["categories.view", "View categories", "catalog"],
  stock: ["inventory.view", "View inventory overview", "inventory"],
  units: ["inventory.units.view", "View units", "inventory"],
  delivery: ["delivery_apps.view", "View delivery apps", "delivery"],
  request: ["inventory.request.view", "View stock requests", "inventory"],
  purchases: ["purchases.view", "View purchases & assets", "purchasing"],
  orders: ["orders.view", "View purchase orders", "purchasing"],
  suppliers: ["suppliers.view", "View suppliers list", "suppliers"],
  ledger: ["ledger.view", "View general ledger", "accounting"],
  journal: ["journal.view", "View journal entries", "accounting"],
  reports: ["reports.view", "View financial statements", "accounting"],
  taxes: ["taxes.view", "View tax report", "accounting"],
  cashflow: ["cashflow.view", "View cash flow", "accounting"],
  ptcosts: ["pt_costs.view", "View PT costs", "accounting"],
  assets: ["assets.view", "View fixed assets", "accounting"],
  bankrec: ["bankrec.view", "View bank reconciliation", "accounting"],
  budgets: ["budgets.view", "View budgets", "accounting"],
  periods: ["periods.view", "View accounting periods", "accounting"],
  aging: ["aging.view", "View AR / AP aging", "accounting"],
  customers: ["customers.view", "View customers", "suppliers"],
  employees: ["employees.view", "View employees", "people"],
  leaves: ["leave.view", "View leave", "people"],
  penalties: ["penalties.view", "View penalties", "people"],
  attendance: ["attendance.view", "View attendance", "people"],
  payroll: ["payroll.view", "View payroll", "people"],
  staffFood: ["staff_food.view", "Open staff food", "people"],
  users: ["users_roles.view", "View roles & users", "administration"],
  audit: ["audit_history.view", "View audit history", "administration"],
  settings: ["settings.view", "View settings", "administration"],
};
for (const [legacy, [key, label, category]] of Object.entries(VIEWS)) {
  add(key, label, category, { kind: "view", screen: legacy, views: [legacy] });
}

// Extra screens that are not in the legacy VIEW_KEYS list.
add("actions.view", "Open actions workspace", "core", { kind: "view", screen: "actions" });
add("tables.view", "Open table management", "sales", { kind: "view", screen: "tables" });
add("inbox.view", "Open inbox", "core", { kind: "view", screen: "opInbox" });
add("cash_ops.view", "Open working money & shifts", "cash", { kind: "view", screen: "ops" });
add("cash_drawers.view", "Open cash drawers & transfers", "cash", { kind: "view", screen: "opDrawer" });
add("audit_calendar.view", "Open audit calendar", "audit", { kind: "view", screen: "opCalendar" });
add("daily_audit.view", "Open daily audit", "audit", { kind: "view", screen: "opAudit" });
add("stock_verification.view", "Open stock verification", "audit", { kind: "view", screen: "opStock" });
add("allowances.view", "Open employee allowances", "people", { kind: "view", screen: "meals" });
add("buy_requests.view", "Open purchase requests", "purchasing", { kind: "view", screen: "buyRequests" });
add("inventory.materials.view", "View materials list", "inventory", { kind: "view", screen: "materials" });

// ---- Sales, POS and tables ----
add("pos.sale.create", "Create a POS sale", "sales", { actions: ["sale"], description: "Create a sale/receipt at a counter.", risk: "medium" });
add("pos.terminal.main", "Use Main counter", "sales", { description: "Operate the Main point of sale." });
add("pos.terminal.butcher", "Use Butcher counter", "sales", { description: "Operate the Butcher point of sale." });
add("sales.daily.report","Daily sales and Excel export","sales",{kind:"view",requires:["sales.view"]});
add("sales.detail.view", "Open sale / receipt details", "sales", { kind: "view", screen: "sales", requires: ["sales.view"] });
add("sales.receipt.print", "Print sales receipts", "sales", { kind: "action" });
add("sales.payment.collect", "Collect and classify customer payment", "sales", { actions: ["settle"] });
add("sales.discount.apply", "Apply order discount", "sales", { actions: ["discount"] });
add("sales.discount.special", "Review special discount", "sales", { actions: ["reviewSpecial"], adminOnly: true });
add("sales.cancel", "Cancel sale before preparation", "sales", { actions: ["cancelSale"] });
add("sales.return.receive", "Receive bar return", "sales", { actions: ["return"] });
add("sales.refund.pay", "Pay customer refund", "sales", { actions: ["refund"] });
add("sales.special.sale", "Create special sale", "sales", { actions: [] });
add("sales.special.settle", "Settle special payment", "sales", { actions: [] });
add("sales.employee.sale", "Create employee allowance sale", "sales", { actions: [] });
add("sales.collection_policy.manage", "Manage payment settings", "sales", { actions: ["paymentPolicy"], adminOnly: true });
add("sales.code.reset", "Reset pickup code series", "sales", { actions: ["resetCode"] });
add("sales.table.register", "Register or manage tables", "sales", { actions: ["registerTable"], adminOnly: true });
add("sales.table.qr.rotate", "Reset table QR code", "sales", { actions: ["rotateTableKey"], adminOnly: true });
add("sales.visit.open", "Open table visit", "sales", { actions: [] });
add("sales.visit.collect", "Collect table visit payment", "sales", { actions: [] });
add("sales.visit.declare_payment", "Declare table payment", "sales", { actions: [] });
add("sales.visit.move", "Move table visit", "sales", { actions: [] });
add("sales.visit.assign", "Assign table visit", "sales", { actions: [] });
add("sales.visit.close", "Close table visit", "sales", { actions: [] });
add("sales.visit.replenish", "Replenish table visit", "sales", { actions: [] });
add("sales.payment.correct", "Reverse/correct payment", "sales", { actions: ["correctPayment"], adminOnly: true });
add("tickets.advance", "Advance a station ticket", "sales", { actions: ["ticket"] });
add("tickets.station.bar", "Operate Bar station tickets", "sales", { description: "See and advance Bar station tickets." });
add("tickets.station.kitchen", "Operate Kitchen station tickets", "sales", { description: "See and advance Kitchen station tickets." });
add("tickets.station.all", "See all station tickets", "sales", { description: "See tickets for both Bar and Kitchen." });
add("stations.manage", "Manage preparation stations", "administration", { actions: ["station"], adminOnly: true });
add("inventory.wastage.approve", "Approve station wastage", "inventory", { actions: ["wastageApprove"], adminOnly: true });

// ---- Cash, drawers, operations and audit ----
add("cash.day_ops", "Open and reconcile business days", "cash", { actions: ["dayOps"] });
add("cash.day.close", "Close business day", "cash", { actions: ["close"] });
add("cash.day.reopen", "Reopen business day", "cash", { actions: ["reopen"], adminOnly: true });
add("cash.shift_ops", "Manage waiter shifts and funds", "cash", { actions: ["shiftOps"] });
add("cash.transfer.dispatch", "Dispatch Butcher cash", "cash", { actions: ["dispatchCash"] });
add("cash.transfer.receive", "Receive drawer transfers", "cash", { actions: ["receiveCash"] });
add("cash.fund", "Issue or return waiter cash", "cash", { actions: ["fund"] });
add("cash.replace", "Pay waiter replacement", "cash", { actions: ["replace"] });
add("cash.tip", "Pay tips", "cash", { actions: ["tip"] });
add("cash.move", "Transfer cash", "cash", { actions: ["cashMove"] });
add("cash.count", "Count drawer or safe", "cash", { actions: ["countCash"] });
add("cash.reserve_minimum.set", "Set cash reserve target", "cash", { actions: [] });
add("daily_close.import_invoice_summary", "Import invoice summary", "cash", { actions: ["importReport"] });
add("daily_close.map_invoice_article", "Map invoice article", "cash", { actions: ["mapArticle"] });
add("daily_audit.perform", "Perform daily audit", "audit", { actions: ["dailyAudit"] });
add("daily_audit.approve_stock", "Approve stock and wastage", "audit", { actions: ["approveStock"] });
add("daily_audit.butcher_count", "Submit Butcher count", "audit", { actions: ["submitCount"] });
add("daily_audit.bar_waste", "Propose Bar wastage", "audit", { actions: ["barWaste"] });
add("daily_audit.handover", "Submit revenue handover", "audit", { actions: ["handover"] });
add("daily_audit.correction", "Review daily audit corrections", "audit", { actions: [] });
add("daily_audit.invoice_upload", "Upload daily audit invoice summary", "audit", { actions: [] });
add("daily_audit.archive_confirm", "Confirm audit handover", "audit", { actions: [], adminOnly: true });
add("daily_audit.meals_review", "Review employee allowance reversals", "audit", { actions: ["correctMeal"] });
add("bank_proofs.verify", "Verify bank transfer", "banking", { actions: ["fetchProof"] });
add("bank_proofs.simulate", "Use simulated proof (training)", "banking", { actions: ["proof"], adminOnly: true });

// ---- Bank proofs / PayProof / delivery ----
add("payproof.configure", "Configure PayProof", "banking", { actions: ["configureProof"], adminOnly: true });
add("payproof.disable", "Disable PayProof", "banking", { actions: ["disableProof"], adminOnly: true });
add("delivery_apps.configure", "Configure delivery apps", "delivery", { actions: ["deliveryApp"], adminOnly: true });
add("delivery_apps.settle", "Settle delivery app balances", "delivery", { actions: ["deliverySettle"] });

// ---- Products, categories, menu ----
add("products.detail.view", "Open product details", "catalog", { kind: "view", screen: "products", requires: ["products.view"] });
add("products.create", "Create new product", "catalog", { actions: ["product"], risk: "medium" });
add("products.edit.basic", "Edit product basic details", "catalog", { actions: ["product"], description: "Name, category, SKU/barcode, aliases, description, colour." });
add("products.edit.price", "Edit product selling price", "catalog", { actions: ["product"], risk: "high" });
add("products.edit.tax", "Edit product tax-exempt flag", "catalog", { actions: ["product"] });
add("products.edit.settings", "Edit product counter, station and portion settings", "catalog", { actions: ["product"] });
add("products.edit.recipe", "Edit product recipe", "catalog", { actions: ["product"] });
add("products.edit.menu_listing", "Edit product menu listing", "catalog", { actions: ["product"], description: "Menu visibility, menu name and menu description." });
add("products.edit.menu_image", "Edit product menu image", "catalog", { actions: ["product"] });
add("products.archive", "Archive product", "catalog", { actions: ["product"] });
add("products.activate", "Activate product", "catalog", { actions: ["product"] });
add("products.recipe.review", "Review converted recipe", "catalog", { actions: [] });
add("categories.create", "Create category", "catalog", { actions: ["category"] });
add("categories.edit.basic", "Edit category name", "catalog", { actions: ["category"] });
add("categories.edit.scope", "Edit category counter scope", "catalog", { actions: ["category"] });
add("categories.archive", "Archive category", "catalog", { actions: ["category"] });
add("categories.activate", "Activate category", "catalog", { actions: ["category"] });
add("categories.merge", "Merge categories", "catalog", { actions: ["mergeCategory"], risk: "high" });
add("menu_site.view", "View menu website and QR settings", "catalog", { kind: "view", screen: "menu_site" });
add("menu_site.settings.edit", "Edit menu website and QR settings", "catalog", { actions: ["menuSettings"], adminOnly: true });
add("menu_site.qr.download", "Download menu/table QR posters", "catalog", { actions: [] });

// ---- Inventory, materials, stock, units ----
add("inventory.detail.view", "Open inventory item details", "inventory", { kind: "view", screen: "stock", requires: ["inventory.view"] });
add("inventory.materials.create", "Register material", "inventory", { actions: ["stock"] });
add("inventory.materials.edit.basic", "Edit material basic details", "inventory", { actions: ["materialUpdate"] });
add("inventory.materials.price.edit", "Edit material buying price", "inventory", { actions: ["materialPrice"], risk: "high" });
add("inventory.materials.cost.view", "View material unit costs", "inventory", { kind: "view", data: true });
add("inventory.materials.value.view", "View inventory values", "inventory", { kind: "view", data: true });
add("inventory.request.create", "Create stock request", "inventory", { actions: ["request"] });
add("inventory.request.approve", "Approve stock requests", "inventory", { actions: ["approveRequest"], description: "Approve, adjust or reject station stock requests and move stock from the source store." });
add("inventory.transfer.create", "Transfer stock", "inventory", { actions: ["transfer"] });
add("inventory.transfer.confirm", "Confirm and receive transferred stock", "inventory", { actions: ["confirmTransfer"] });
add("inventory.count.adjust", "Adjust stock count", "inventory", { actions: ["count"] });
add("inventory.waste.record", "Record waste", "inventory", { actions: ["waste"] });
add("inventory.pack.manage", "Manage pack hierarchy", "inventory", { actions: ["pack"] });
add("inventory.units.manage", "Configure unit catalog", "inventory", { actions: ["unitCatalog"], adminOnly: true });
for (const loc of [
  ["store", "Main Store"],
  ["bar", "Bar"],
  ["kitchen", "Kitchen"],
  ["butcher", "Butcher"],
  ["staffkitchen", "Staff Kitchen"],
]) {
  add(`inventory.location.${loc[0]}.read`, `Read ${loc[1]} inventory`, "inventory", { kind: "view", data: true });
  add(`inventory.location.${loc[0]}.write`, `Write ${loc[1]} inventory`, "inventory", { risk: "medium" });
}

// ---- Suppliers ----
add("suppliers.detail.view", "Open supplier details", "suppliers", { kind: "view", screen: "suppliers", requires: ["suppliers.view"] });
add("suppliers.create", "Create supplier", "suppliers", { actions: ["supplier"] });
add("suppliers.edit.basic", "Edit supplier basic details", "suppliers", { actions: ["supplier"], description: "Name, phone, email, address, category and notes." });
add("suppliers.edit.tax", "Edit supplier TIN", "suppliers", { actions: ["supplier"] });
add("suppliers.edit.terms", "Edit supplier payment terms", "suppliers", { actions: ["supplier"] });
add("suppliers.edit.materials", "Edit supplier materials", "suppliers", { actions: ["supplier"] });
add("suppliers.activate", "Activate supplier", "suppliers", { actions: ["supplier"] });
add("suppliers.deactivate", "Deactivate supplier", "suppliers", { actions: ["supplier"] });
add("suppliers.return.create", "Create supplier return", "suppliers", { actions: ["supplierReturn"] });

// ---- Customers ----
add("customers.detail.view", "Open customer details", "suppliers", { kind: "view", screen: "customers", requires: ["customers.view"] });
add("customers.create", "Create customer", "suppliers", { actions: ["customer"] });
add("customers.edit.basic", "Edit customer basic details", "suppliers", { actions: ["customer"], description: "Name, phone, email, address and notes." });
add("customers.edit.tax", "Edit customer TIN", "suppliers", { actions: ["customer"] });
add("customers.edit.credit", "Edit customer credit limit", "suppliers", { actions: ["customer"], risk: "high" });
add("customers.activate", "Activate customer", "suppliers", { actions: ["customer"] });
add("customers.deactivate", "Deactivate customer", "suppliers", { actions: ["customer"] });

// ---- Purchasing, orders, assets ----
add("purchases.detail.view", "Open purchase details", "purchasing", { kind: "view", screen: "purchases", requires: ["purchases.view"] });
add("purchases.create", "Record inventory purchase", "purchasing", { actions: ["purchase"], risk: "medium" });
add("purchases.price_override", "Override purchase price", "purchasing", { actions: ["purchasePriceOverride"], risk: "high" });
add("purchases.attach_document", "Attach purchase document", "purchasing", { actions: ["purchaseDoc"] });
add("purchases.reverse", "Reverse supplier bill", "purchasing", { actions: ["cancelPurchase"], risk: "high" });
add("purchases.pay_bill", "Pay supplier bill", "purchasing", { actions: ["payBill"] });
add("purchases.receipt_scan", "Scan supplier receipt with AI", "purchasing", { actions: ["extractReceipt"] });
add("assets.supervise", "Report damage and record penalties", "purchasing", { actions: ["fixedAsset"] });
add("assets.register", "Register equipment purchase", "purchasing", { actions: ["asset"] });
add("assets.depreciate", "Post monthly depreciation", "purchasing", { actions: ["depreciate"] });
add("orders.create", "Create purchase order", "purchasing", { actions: ["order"] });
add("orders.approve", "Approve purchase order", "purchasing", { actions: ["approveOrder"] });
add("orders.receive", "Receive against purchase order", "purchasing", { actions: ["receiveOrder"] });
add("orders.cancel", "Cancel purchase order", "purchasing", { actions: ["cancelOrder"] });

// ---- Accounting ----
add("journal.draft", "Draft journal entry", "accounting", { actions: ["draft"] });
add("journal.post", "Post journal entry", "accounting", { actions: ["post"], risk: "high" });
add("journal.reject", "Reject journal entry", "accounting", { actions: ["reject"] });
add("journal.reverse", "Reverse journal entry", "accounting", { actions: ["reverse"], risk: "high" });
add("accounts.create", "Add accounting account", "accounting", { actions: ["account"] });
add("reports.export", "Export financial reports", "accounting", { kind: "view" });
add("pt_costs.deposit", "Deposit PT funds", "accounting", { actions: ["ptDeposit"], adminOnly: true });
add("pt_costs.cost.record", "Record PT cost", "accounting", { actions: ["ptCost"] });
add("pt_costs.purchase.record", "Record PT material purchase", "accounting", { actions: ["ptPurchase"] });
add("pt_costs.materials.manage", "Manage PT materials and services", "accounting", { actions: ["ptMaterial"] });
add("pt_costs.approve", "Approve or reject PT costs", "accounting", { actions: ["ptApprove", "ptApproveAll"] });
add("pt_costs.cost.reverse", "Reverse PT cost", "accounting", { actions: ["ptReverse"] });
add("pt_costs.categories.manage", "Manage PT categories", "accounting", { actions: ["ptCategory"] });
add("bank_accounts.manage", "Add or edit bank account", "accounting", { actions: ["bankAccount"] });
add("bank_statement_lines.create", "Add bank statement line", "accounting", { actions: ["bankLine"] });
add("bank_statement_lines.delete", "Delete unmatched bank line", "accounting", { actions: ["deleteBankLine"] });
add("bankrec.reconcile", "Match or unmatch bank statement", "accounting", { actions: ["reconcileBank"] });
add("bank_deposit.record", "Record bank deposit from clearing", "accounting", { actions: ["depositBank"] });
add("budgets.create_edit", "Create or edit budget", "accounting", { actions: ["budget"] });
add("budgets.approve", "Approve budget", "accounting", { actions: ["approveBudget"] });
add("periods.close", "Close accounting period", "accounting", { actions: ["closePeriod"], risk: "high" });
add("periods.reopen", "Reopen accounting period", "accounting", { actions: ["reopenPeriod"], adminOnly: true });

// ---- People / HR ----
add("employees.detail.view", "Open employee profile", "people", { kind: "view", screen: "employees", requires: ["employees.view"] });
add("employees.categories.manage", "Manage employee categories", "people", { actions: ["employeeCategory"] });
add("employees.work.manage", "Manage employee work calendar, off days and working times", "people", { actions: ["employeeWork"] });
add("employees.compensation.view", "View employee pay and compensation", "people", { kind: "view", data: true });
add("employees.create", "Create employee", "people", { actions: ["person"] });
add("employees.edit.basic", "Edit employee basic details", "people", { actions: ["person"] });
add("employees.edit.compensation", "Edit employee salary and compensation", "people", { actions: ["person"], risk: "high" });
add("employees.edit.inventory_access", "Edit employee inventory access", "people", { actions: [] });
add("employees.activate", "Activate employee", "people", { actions: ["person"] });
add("employees.deactivate", "Deactivate employee", "people", { actions: ["person"] });
add("employees.document.upload", "Upload employee document", "people", { actions: ["employeeDoc"] });
add("attendance.record", "Record attendance punch", "people", { actions: ["punch"] });
add("attendance.shift.manage", "Manage attendance shifts", "people", { actions: ["attendanceShift", "attendanceSchedule"] });
add("attendance.group.manage", "Manage attendance groups", "people", { actions: ["attendanceGroup"] });
add("attendance.assign", "Assign attendance shifts to employees", "people", { actions: ["attendanceAssign"] });
add("attendance.holiday.manage", "Manage attendance holidays", "people", { actions: ["attendanceHoliday"] });
add("attendance.map_devices", "Map attendance device users", "people", { actions: ["attendanceMap", "attendanceMapping"] });
add("attendance.policy.manage", "Edit attendance rules and penalties", "people", { actions: ["attendancePolicy"], adminOnly: true });
add("attendance.correction.create", "Add attendance correction", "people", { actions: ["attendanceCorrection"] });
add("attendance.recalculate", "Recalculate attendance", "people", { actions: ["attendanceRecalculate"] });
add("attendance.collector.choose", "Choose attendance computer", "people", { actions: ["attendanceCollector"], adminOnly: true });
add("leave.request", "Request employee leave", "people", { actions: ["leave"] });
add("leave.review", "Approve or reject leave", "people", { actions: ["reviewLeave"] });
add("penalties.record", "Record employee penalty", "people", { actions: ["penalty"] });
add("penalties.approve", "Approve employee penalty", "people", { actions: ["approvePenalty"] });
add("payroll.calculate", "Calculate payroll", "people", { actions: ["payroll"] });
add("payroll.release", "Post payroll", "people", { actions: ["release"], risk: "high" });
add("payroll.loan.issue", "Issue staff loan", "people", { actions: ["loan"] });
add("payroll.loan.repay", "Record loan repayment", "people", { actions: ["repay"] });
add("allowances.assign", "Assign employee allowances", "people", { actions: ["assignMeals"] });
add("allowances.plan.manage", "Manage employee allowance plans", "people", { actions: ["mealPlan"], adminOnly: true });
add("staff_food.products.edit", "Edit staff food products and recipes", "people", { actions: ["staffFoodProduct"], requires: ["staff_food.view"] });
add("staff_food.program.edit", "Edit staff food weekly program and meal times", "people", { actions: ["staffFoodProgram"], requires: ["staff_food.view"] });
add("staff_food.limits.edit", "Edit staff food employee limits", "people", { actions: ["staffFoodLimit"], requires: ["staff_food.view"] });
add("staff_food.post", "Issue staff food at the post", "people", { actions: ["staffFoodServe", "staffFoodReprint"], requires: ["staff_food.view"] });
add("staff_food.analysis.view", "View staff food analysis", "people", { kind: "view", requires: ["staff_food.view"] });

// ---- SMS ----
add("bank_sms.settings.view", "View SMS source settings", "sms", { kind: "view", screen: "smsSettings" });
add("bank_sms.source.manage", "Enable or manage this phone SMS source", "sms", { screen: "smsSettings" });
add("bank_sms.sources.view", "View linked SMS sources", "sms", { kind: "view" });
add("bank_sms.sources.revoke_any", "Revoke another user's SMS source", "sms", { adminOnly: true });
add("bank_sms.messages.view", "View bank SMS messages", "sms", { kind: "view", screen: "bankSms" });
add("bank_sms.messages.summary.view", "View SMS credit/debit totals", "sms", { kind: "view", screen: "bankSms" });
add("bank_sms.messages.filter", "Filter bank SMS by date, direction, bank or category", "sms", { kind: "view", screen: "bankSms" });
add("bank_sms.messages.search", "Search bank SMS messages", "sms", { kind: "view", screen: "bankSms" });
add("bank_sms.messages.detail", "Open bank SMS message details", "sms", { kind: "view", screen: "bankSms" });
add("bank_sms.messages.body.view", "View full raw SMS text", "sms", { kind: "view", screen: "bankSms", risk: "high" });
add("bank_sms.messages.sensitive.view", "View sensitive OTP/PIN SMS content", "sms", { kind: "view", screen: "bankSms", risk: "high", adminOnly: true });
add("bank_sms.messages.enrich", "Refresh receipt details from SMS link", "sms", { screen: "bankSms" });
add("bank_sms.messages.export", "Export bank SMS messages", "sms", { screen: "bankSms" });

// ---- Administration ----
add("users.create", "Create user", "administration", { actions: ["user"], adminOnly: true });
add("users.edit.basic", "Edit user basic status", "administration", { actions: ["user"], adminOnly: true });
add("users.edit.roles", "Assign roles to user", "administration", { actions: ["user"], adminOnly: true });
add("users.edit.inventory_access", "Edit user inventory access", "administration", { actions: ["user"], adminOnly: true });
add("users.reset_password", "Reset user password", "administration", { actions: ["user"], adminOnly: true });
add("users.activate", "Activate user", "administration", { actions: ["user"], adminOnly: true });
add("users.deactivate", "Deactivate user", "administration", { actions: ["user"], adminOnly: true });
add("roles.create", "Create custom role", "administration", { actions: ["role"], adminOnly: true });
add("roles.edit", "Edit role permissions", "administration", { actions: ["role"], adminOnly: true });
add("roles.duplicate", "Duplicate role", "administration", { actions: ["role"], adminOnly: true });
add("roles.rename", "Rename custom role", "administration", { actions: ["role"], adminOnly: true });
add("roles.delete", "Delete custom role", "administration", { actions: ["role"], adminOnly: true });
add("settings.company.edit", "Edit company settings", "administration", { actions: ["settings"], adminOnly: true });
add("settings.receipt.design", "Edit receipt design", "administration", { actions: ["receiptSettings"], adminOnly: true });
add("settings.printers.manage", "Configure printers and test print", "administration", { actions: [], adminOnly: true });
add("settings.payproof.configure", "Configure PayProof credentials", "administration", { actions: ["configureProof"], adminOnly: true });
add("settings.payproof.disable", "Disable PayProof", "administration", { actions: ["disableProof"], adminOnly: true });
add("settings.receipt_reader.configure", "Configure receipt reader", "administration", { actions: ["configureGemini"], adminOnly: true });
add("settings.receipt_reader.disable", "Disable receipt reader", "administration", { actions: ["disableGemini"], adminOnly: true });
add("settings.backups.view", "View backup history", "administration", { actions: [] });
add("settings.backup.create", "Create encrypted backup", "administration", { actions: ["backup"], adminOnly: true });
add("settings.backup.restore", "Restore encrypted backup", "administration", { actions: ["restoreBackup"], adminOnly: true });

// Exports / helpers. The registry is validated in tests against ledger VIEW_KEYS/ACTION_KEYS.
for (const def of list) {
  for (const action of def.legacy.actions) {
    if (!LEGACY_ACTION_TO_PERMISSIONS.has(action)) LEGACY_ACTION_TO_PERMISSIONS.set(action, []);
    if (!LEGACY_ACTION_TO_PERMISSIONS.get(action).includes(def.key))
      LEGACY_ACTION_TO_PERMISSIONS.get(action).push(def.key);
  }
  for (const view of def.legacy.views) {
    if (!LEGACY_VIEW_TO_PERMISSIONS.has(view)) LEGACY_VIEW_TO_PERMISSIONS.set(view, []);
    if (!LEGACY_VIEW_TO_PERMISSIONS.get(view).includes(def.key))
      LEGACY_VIEW_TO_PERMISSIONS.get(view).push(def.key);
  }
}

const SMS_SOURCE_KEYS = new Set(["bank_sms.settings.view", "bank_sms.source.manage"]);
const STOCK_ROLE_KEYS = new Set([
  "buy_requests.view",
  "inventory.view",
  "inventory.transfer.create",
  "inventory.transfer.confirm",
  "inventory.request.approve",
]);
function restrictRoleKeys(role, keys) {
  const list = Array.isArray(keys) ? keys : [];
  if (role === "Admin") return list;
  if(role==="F&B"){
    const allowed=list.filter(k=>{
      if(k==="pt_costs.approve") return true;
      const def=byKey.get(k);
      if(!def || ["accounting","customers"].includes(def.category))return false;
      if(/^(bank_sms|tickets|customers|inventory\.request|assets|orders)\./.test(k) || k.startsWith("allowances.")&&k!=="allowances.view")return false;
      if(["inventory","suppliers"].includes(def.category))return def.kind==="view" && !k.endsWith(".write");
      return !def.legacy.actions.some(a=>["supplier","supplierReturn","assignMeals","materialUpdate","materialPrice","stock","waste","count","pack","unitCatalog","approveRequest","request","asset","payBill","cancelPurchase"].includes(a));
    });
    return [...new Set([...allowed,"inventory.view","inventory.units.view","purchases.view","purchases.create","purchases.receipt_scan","suppliers.view","allowances.view"])];
  }
  if (role === "Stock") return list.filter((k) => STOCK_ROLE_KEYS.has(k));
  if (role === "SMS") return list.filter((k) => SMS_SOURCE_KEYS.has(k));
  return list.filter((k) => !SMS_SOURCE_KEYS.has(k));
}

const BUILTIN_EXTRA_PERMISSIONS = {
  Supervisor: ["assets.supervise"],
  Admin: ["*"],
  Bar: [
    "inventory.transfer.confirm",
    "sales.return.receive",
  ],
  Chef: [
    "inventory.request.view",
    "inventory.request.create",
    "inventory.transfer.create",
    "inventory.transfer.confirm",
    "sales.return.receive",
  ],
  "Butcher cashier": [
    "sales.return.receive",
    "inventory.request.view",
    "inventory.request.create",
    "inventory.transfer.confirm",
  ],
  Stock: [
    "inventory.request.approve",
    "inventory.transfer.confirm",
  ],
  "F&B": ["purchases.create","purchases.receipt_scan","allowances.view","pt_costs.approve"],
  HR: ["employees.categories.manage", "employees.work.manage"],
  "Staff Kitchen": [
    "staff_food.view",
    "inventory.view",
    "inventory.request.view",
    "inventory.request.create",
    "inventory.location.staffkitchen.read",
    "inventory.location.staffkitchen.write",
    "inventory.transfer.create",
    "inventory.transfer.confirm",
    "inventory.count.adjust",
    "inventory.waste.record",
  ],
  "Staff Food": ["staff_food.view", "staff_food.post"],
  "Finance & Accounting": [
    "pt_costs.cost.record", "pt_costs.purchase.record", "pt_costs.materials.manage", "pt_costs.categories.manage",
    "employees.categories.manage", "employees.work.manage",
    "bank_sms.messages.view", "bank_sms.messages.summary.view", "bank_sms.messages.filter",
    "bank_sms.messages.search", "bank_sms.messages.detail", "bank_sms.messages.body.view",
    "bank_sms.messages.enrich", "bank_sms.messages.export",
  ],
  SMS: ["bank_sms.settings.view", "bank_sms.source.manage"],
};
for (const role of Object.keys(VIEWS)) {
  // no-op: placeholder for symmetry
}

const BUILTIN_ROLE_TRAITS = {
  Supervisor: { mobile: true, windows: true },
  Admin: { cashier: false, terminal: "Main", mainCashier: true, butcherCashier: true, auditor: true, hr: true, bar: true, kitchen: true, finance: true, mobile: true, windows: true },
  "Finance & Accounting": { finance: true, mobile: true, windows: true },
  "Main cashier": { cashier: true, terminal: "Main", mainCashier: true, mobile: false, windows: true },
  "Butcher cashier": { cashier: true, terminal: "Butcher", butcherCashier: true, mobile: false, windows: true },
  Bar: { bar: true, mobile: true, windows: false },
  Chef: { kitchen: true, mobile: true, windows: true },
  "Staff Kitchen": { kitchen: true, mobile: true, windows: true },
  "Staff Food": { mobile: true, windows: true },
  "F&B": { auditor: true, mobile: true, windows: true },
  Stock: { mobile: true, windows: true },
  SMS: { mobile: true },
  HR: { hr: true, mobile: true, windows: true },
  Waiter: { mobile: true, windows: true },
};

const BUILTIN_PLATFORMS = {
  "Main cashier": ["windows"],
  "Butcher cashier": ["windows"],
  Bar: ["android"],
  SMS: ["android"],
};

function get(key) {
  return byKey.get(key) || null;
}
function isKnown(key) {
  return byKey.has(key);
}
function allKeys() {
  return list.map((d) => d.key);
}
function expandDependencies(keys) {
  const out = new Set();
  const visit = (key) => {
    if (out.has(key) || !byKey.has(key)) return;
    const def = byKey.get(key);
    out.add(key);
    for (const dep of def.requires || []) visit(dep);
  };
  for (const key of keys || []) visit(key);
  return [...out];
}
function permissionsFromLegacy(views = [], actions = [], role = null) {
  const out = new Set();
  for (const v of views || []) {
    for (const key of LEGACY_VIEW_TO_PERMISSIONS.get(v) || []) out.add(key);
  }
  for (const a of actions || []) {
    for (const key of LEGACY_ACTION_TO_PERMISSIONS.get(a) || []) out.add(key);
  }
  if (role) for (const key of BUILTIN_EXTRA_PERMISSIONS[role] || []) if (key !== "*") out.add(key);
  // Keep registry order deterministic.
  return allKeys().filter((k) => out.has(k));
}
function deriveLegacyPermissions(keys = []) {
  const set = new Set(expandDependencies(keys));
  const views = new Set();
  const actions = new Set();
  const tokens = new Set();
  for (const key of set) {
    const def = byKey.get(key);
    if (!def) continue;
    for (const v of def.legacy.views) views.add(v);
    for (const a of def.legacy.actions) actions.add(a);
    for (const t of def.legacy.tokens) tokens.add(t);
  }
  return {
    views: LEGACY_VIEW_KEYS.filter((v) => views.has(v)),
    actions: LEGACY_ACTION_KEYS.filter((a) => actions.has(a)),
    tokens: [...tokens],
  };
}
function traitsFor(keys = [], role = null) {
  const base = BUILTIN_ROLE_TRAITS[role] || {};
  const set = new Set(keys || []);
  const traits = { ...base };
  if (set.has("pos.view") || set.has("pos.sale.create")) traits.cashier = true;
  if (set.has("pos.terminal.main")) { traits.terminal = "Main"; traits.mainCashier = true; }
  if (set.has("pos.terminal.butcher")) { traits.terminal = "Butcher"; traits.butcherCashier = true; }
  if (set.has("tickets.station.bar")) traits.bar = true;
  if (set.has("tickets.station.kitchen")) traits.kitchen = true;
  if (set.has("daily_audit.perform") || set.has("daily_audit.approve_stock")) traits.auditor = true;
  if (set.has("allowances.assign")) traits.hr = true;
  if (set.has("cash.transfer.dispatch")) traits.butcherCashier = true;
  if (set.has("cash.transfer.receive")) traits.mainCashier = true;
  if (set.has("bank_sms.messages.view")) traits.mobile = true;
  return traits;
}
function platformsForPermissions(keys = []) {
  const set = new Set(keys);
  if (set.has("pos.view") || set.has("pos.sale.create") || set.has("pos.terminal.main") || set.has("pos.terminal.butcher")) {
    return ["windows"];
  }
  return ["windows", "android"];
}
function validateRegistry() {
  const errors = [];
  const keys = new Set(list.map((d) => d.key));
  if (keys.size !== list.length) errors.push("Duplicate permission keys");
  for (const def of list) {
    if (!CATEGORIES.some((c) => c.id === def.category)) errors.push(`Unknown category on ${def.key}`);
    for (const dep of def.requires) if (!keys.has(dep)) errors.push(`Unknown dependency ${dep} on ${def.key}`);
  }
  for (const v of LEGACY_VIEW_KEYS) {
    if (!LEGACY_VIEW_TO_PERMISSIONS.has(v)) errors.push(`No permission maps legacy view ${v}`);
  }
  for (const a of LEGACY_ACTION_KEYS) {
    if (!LEGACY_ACTION_TO_PERMISSIONS.has(a)) errors.push(`No permission maps legacy action ${a}`);
  }
  // Ensure conversions are reversible for every legacy key.
  for (const v of LEGACY_VIEW_KEYS) {
    const keysForView = LEGACY_VIEW_TO_PERMISSIONS.get(v) || [];
    if (!keysForView.some((k) => byKey.get(k).legacy.views.includes(v))) errors.push(`Bad view mapping ${v}`);
  }
  for (const a of LEGACY_ACTION_KEYS) {
    const keysForAction = LEGACY_ACTION_TO_PERMISSIONS.get(a) || [];
    if (!keysForAction.length) errors.push(`Bad action mapping ${a}`);
  }
  return errors;
}

module.exports = {
  CATEGORIES,
  PERMISSIONS: list,
  LEGACY_VIEW_KEYS,
  LEGACY_ACTION_KEYS,
  BUILTIN_EXTRA_PERMISSIONS,
  BUILTIN_ROLE_TRAITS,
  BUILTIN_PLATFORMS,
  get,
  isKnown,
  ensure,
  allKeys,
  expandDependencies,
  permissionsFromLegacy,
  deriveLegacyPermissions,
  restrictRoleKeys,
  traitsFor,
  platformsForPermissions,
  validateRegistry,
};
