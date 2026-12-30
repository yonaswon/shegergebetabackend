function saleFields(p) {
  if (!p) return null;
  const {
    id,
    name,
    price,
    terminal,
    station,
    recipe,
    active,
    unit = "piece",
  } = p;
  return { id, name, price, terminal, station, recipe, active, unit,age:p.age,taxExempt:p.taxExempt,isService:p.isService };
}
// Private storage adapter launched and supervised by the Elixir backend.
const { create, matches, accessOf } = require("./ledger");
const menu = require("./menu");
const store = create(process.env.SG_DB || "data/company.sqlite");
async function fetchSiteInfo(rawUrl) {
  const base = menu.normalizeSiteUrl(rawUrl);
  if (!base) throw Error("Enter the website address first");
  let response;
  try {
    response = await fetch(base + "/api/site-info", {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    throw Error("Cannot reach the website at " + base + ". Start it or check the address.");
  }
  if (!response.ok) throw Error("The website answered with status " + response.status);
  const body = await response.json().catch(() => null);
  if (!body || typeof body.siteUrl !== "string") throw Error("That address is not the Sheger Gebeta website");
  const siteUrl = menu.normalizeSiteUrl(body.siteUrl);
  if (!siteUrl) throw Error("The website did not return a valid frontend address");
  return {
    siteUrl,
    menuPath: typeof body.menuPath === "string" ? body.menuPath : "/menu",
    checkedAt: new Date().toISOString(),
  };
}
// Cashier replicas keep only the material definitions needed for special
// conversions (special materials and the items they can convert to/from), plus
// real stock identities for other locations so destination previews work.
function replicaSpecialMaterials(r) {
  const defs = r.materials || [];
  const special = defs.filter((m) => m.special || (m.specialItems || []).length);
  if (!special.length) return [];
  const targets = new Set(
    special.flatMap((m) => (m.specialItems || []).map((x) => x.materialId)),
  );
  return defs
    .filter((m) => special.includes(m) || targets.has(m.materialId))
    .map((m) => ({
      materialId: m.materialId,
      name: m.name,
      unit: m.unit,
      materialCategory: m.materialCategory ?? null,
      special: m.special === true,
      specialItems: (m.specialItems || []).map((x) => ({
        materialId: x.materialId,
        rate: x.rate || 1000,
      })),
      packs: (m.packs || []).map((p) => ({ ...p })),
      defaultPack: m.defaultPack ?? null,
      displayUnit: m.displayUnit, entryUnits: m.entryUnits,
      packTree: m.packTree ?? null,
      allowDecimal: m.allowDecimal !== false,
      aliases: [...(m.aliases || [])],
    }));
}

function replicaStock(r, grants) {
  const required = new Set(
    (r.products || []).flatMap((p) => (p.recipe || []).map(([id]) => id)),
  );
  return (r.stock || [])
    .filter((i) => required.has(i.id) || ["read", "write"].includes(grants[i.store]))
    .map((i) => {
      if (!["read", "write"].includes(grants[i.store]))
        // Keep material identity and available quantity for recipes and
        // destination previews, but hide cost layers for other inventories.
        return {
          id: i.id,
          store: i.store,
          name: i.name,
          unit: i.unit,
          materialId: i.materialId,
          q: i.q,
          cost: 0,
          allowDecimal: i.allowDecimal !== false,
          packs: i.packs || [],
          displayUnit: i.displayUnit, entryUnits: i.entryUnits,
          aliases: i.aliases || [],
          ...(i.special ? { special: true, specialItems: i.specialItems || [] } : {}),
        };
      return grants.cost || grants.value ? i : { ...i, cost: 0 };
    });
}

const REPLICA_SCHEMA = 2;

if (!process.env.SG_TEST_ROOT && !process.env.SG_DB && (!process.env.SG_PORT || process.env.SG_PORT === "4488")) {
  if(require("node:fs").existsSync("data/wifi-server.json")) require("./wifi")();
  else require("./usb-link")();
}
let pending = Buffer.alloc(0);
let smsPendingEnqueued = false;
function officeReplicaFor(user, role, r = store.load()) {
  if(role==="Supervisor")throw Error("Office replica unavailable");
  if(role!=="Admin")delete r.fixedAssets;
  const u0 = r.users.find((x) => x.user === user && x.active);
  if (!u0 || role.endsWith("cashier") || !(u0.roles || [u0.role]).includes(role))
    throw Error("Office replica unavailable");
  const signed = { ...u0, role, roles: u0.roles || [u0.role] };
  r.users = [
    signed,
    ...r.users
      .filter((x) => x.user !== user)
      .map(({ hash, salt, ...account }) => account),
  ];
  r.proofEnabled = !!r.payproof;
  delete r.payproof;
  if (r.gemini)
    r.gemini = {
      provider: r.gemini.provider,
      model: r.gemini.model,
      agentModel: r.gemini.agentModel,
    };
  if (role !== "Admin" && r.ops) {
    const auditRole = role === "F&B";
    const walletRole = role === "Finance & Accounting" || role === "F&B";
    const {teamDeposit} = require("./cashier-audit");
    r.ops.walletDeposits = walletRole ? (r.ops.walletDeposits || []).map(x=>teamDeposit(x,user)) : [];
    if (!auditRole) {
      delete r.ops.stockAudits;
      r.ops.auditLosses=(r.ops.auditLosses||[]).map(({businessDay,kind,location,amount,status})=>({businessDay,kind,location,amount,status}));
    }
    if (!walletRole)
      r.ops.cashCollections = (r.ops.cashCollections || []).map(({businessDay,terminal,amount})=>({businessDay,terminal,amount}));
  }
  r.officeReplica = true;
  r.replicaSchema = REPLICA_SCHEMA;
  r.syncedAt = new Date().toISOString();
  r.baseline = {
    cash: Object.fromEntries((r.people || []).map((p) => [p.id, p.cash])),
    stock: Object.fromEntries((r.stock || []).map((i) => [i.id, i.q])),
  };
  return r;
}
function cashierAssets(r, role, user){
  delete r.miniMaterials;
  delete r.damageRecoveries;
  if(role==="Main cashier" && accessOf(r,role).actions.includes("refund")){
    r.damagePicker=require("./fixed-assets").damagePicker(r,user);
  }
}
function replicaFor(user, role) {
  const r = store.load();
  cashierAssets(r,role,user);
  if(role!=="Admin")delete r.fixedAssets;
  const u0 = r.users.find((x) => x.user === user && x.active);
  if (!u0 || !role.endsWith("cashier") || !(u0.roles || [u0.role]).includes(role))
    throw Error("Only cashier accounts can provision terminals");
  const u = { ...u0, role, roles: [role] };
  const today = require("./business").dateAt(Date.now(), r.dailyConfig?.cutoff);
  const terminal = role.split(" ")[0];
  if(r.dailyConfig){
    const view=store.view(user,role);
    r.mealReplica=view.meals;
    r.dailyReplica=view.dailySales;
    r.opsReplica=view.operations;
    r.dailyConfig={cutoff:r.dailyConfig.cutoff};
    delete r.transferFeed;delete r.deliveryLinks;
  }else if(r.allowanceConfig){
    const view=store.view(user,role);
    r.mealReplica=view.meals;
    r.dailyReplica=view.dailySales;
    delete r.allowanceConfig;
  }else r.mealReplica=require("./meals").project(r,today,role);
  r.opsReplica??=require("./operations").view(r,u,accessOf(r,role))||{days:r.ops.days.map(({date,status})=>({date,status})),shifts:[]};
  r.inboxReplica=require("./inbox").project(r,u,accessOf(r,role),today);
  delete r.ops;
  r.proofEnabled = !!r.payproof;
  delete r.payproof;
  r.demo=false;r.proofs=r.proofs.map(p=>p.state==="Simulated"?{id:p.id,state:"Simulated"}:p);r.imports = [];delete r.paymentGroups;
  r.suppliers = [];
  r.orders = [];
  r.bankAccounts = [];
  r.bankLines = [];
  r.budgets = [];
  r.leaves = [];
  r.penalties = [];
  r.supplierReturns = [];
  r.extractions = [];
  delete r.gemini;
  r.loans = [];
  r.counts = [];
  r.users = [u];
  r.roles = { [u.role]: r.roles[u.role] };
  r.syncedAt=new Date().toISOString();
  const grants=require("./inventory").rights(u, r);
  r.moves=r.moves.filter(m=>["read","write"].includes(grants[m.store]));
  r.access = { [u.role]: accessOf(r, u.role) };
  r.people = r.people.map(
    ({ id, name, role, active, cash, meal, mealRates, code }) => ({code,
      id,
      name,
      role,
      active,
      cash,
      meal,
      mealRates,
    }),
  );
  r.products = r.products.filter(x => x.terminal === terminal || x.terminal==="Both");
  r.specialMaterials = replicaSpecialMaterials(r);
    delete r.processing;
  delete r.vipHistory; delete r.previousRecipes; delete r.materials; delete r.codeHistory; delete r.catalogWarnings;
  r.replicaSchema = REPLICA_SCHEMA;
  r.units = r.units || [];
  r.packTrees = r.packTrees || [];
  r.deliveryApps = r.deliveryApps || [];
  r.batches = (r.batches || []).filter((b) => r.stock.some((i) => i.id === b.itemId));
  r.stock = replicaStock(r, grants);
  r.orders=[];
  r.sharedVisits=require("./collections").project({...r,sales:r.sales.filter(x=>x.terminal!==terminal)});
  r.cashEvents=[];r.openings=[];r.cashClosings=[];
  r.saleHighWater=r.sales.at(-1)?.id||0;
  r.sales = r.sales.filter((x) => x.terminal === terminal && (require("./business").saleDate(r.dailyConfig,x)===today||x.state==="Pending"));
  r.tickets = [];
  r.returns = r.returns.filter((x) => r.sales.some((y) => y.id === x.sale));
  for (let k of [
    "audit",
    "attendance",
    "attendanceConfig",
    "attendanceMappings",
    "attendanceGroups",
    "attendanceShifts",
    "attendanceAssignments",
    "attendancePolicies",
    "attendanceCorrections",
    "attendanceHolidays",
    "attendancePunches",
    "attendanceDays",
    "payroll",
    "purchases",
    "purchaseReviews",
    "funds",
    "requests",
    "journals",
  ])
    r[k] = k === "attendanceConfig" || k.startsWith("attendance") && k !== "attendance" ? undefined : [];
  return r;
}
function smsStore() {
  const mod = require("./sms");
  if (!smsPendingEnqueued) {
    smsPendingEnqueued = true;
    try { mod.enqueuePendingEnrichment({ inferredOnly: true, limit: 250 }); } catch {}
  }
  return mod;
}
async function dispatch({ op, user, command: c, version, platform, role }) {
  c ||= {};
  // Sessions live in SQLite so blue/green backend instances accept the same
  // tokens during and after a zero-downtime switch.
  if (op === "sessionPut") {
    store.sessions.put(c.token, c.user, c.platform, c.role, c.expires);
    return { ok: true };
  }
  if (op === "sessionGet") return { session: store.sessions.get(c.token) };
  if (op === "sessionDelete") {
    if (c.token) store.sessions.delete(c.token);
    return { ok: true };
  }
  if (op === "sessionSetRole") {
    store.sessions.setRole(c.token, c.role);
    return { ok: true };
  }
  if (op === "sessionUserTokens") return { tokens: store.sessions.userTokens(c.user) };
  if (op === "sessionDeleteUser") {
    store.sessions.deleteUser(c.user);
    return { ok: true };
  }
  if (op === "changeSeq") return { seq: store.changeSeq() };
  let state = store.load();
  if (["devicePush","deviceStatus"].includes(op)) {
    if(platform!=="windows"||!state)throw Error("Paired Windows required");
    const verified=store.devices.handle(op,c,state);
    if(op==="deviceStatus")return verified;
    if(!c.event?.key || c.event.provider || c.event.proof)throw Error("Invalid offline receipt");
    return dispatch({...verified,platform,op:"push",command:c.event});
  }
  if(op==="cenet")return store.receipts.receive(state,c);
  if (op === "smsSourceAuth") return smsStore().authSource(c.token);
  if (op === "smsSourceTouch") return smsStore().touchSource(c.token);
  if (op === "smsIngest") {
    const out = smsStore().ingest(c.token, c);
    if (!out.error) store.notifyChange();
    return out;
  }
  if (op === "publicMenu") return store.publicMenu(c.table || "");
  if (op === "publicMedia") return store.publicMedia(c.hash || "");
  if (op === "configured") return { setup: !state };
  if (op === "attendanceAgent") return store.agent(c);
  if (op === "setup") {
    store.setup(user, c.password, !!process.env.SG_TEST_ROOT&&c.demo);
    state = store.load();
  }
  let u = state?.users.find((x) => x.user === user && x.active);
  if (!u || ((op === "login" || op === "setup") && !matches(u, c.password)))
    throw Error("Check username or password");
  const rolePlatforms=(r)=>{
    const metaPlatforms=state?.roleMeta?.[r]?.platforms;
    if(Array.isArray(metaPlatforms)&&metaPlatforms.length)return metaPlatforms;
    if(r==="Bar")return ["android"];
    if(r.endsWith("cashier"))return ["windows"];
    return ["windows","android"];
  };
  const roleOptions=(u.roles||[u.role]).filter(r=>rolePlatforms(r).includes(platform));
  if(!roleOptions.length) throw Error(platform==="android"?"This role is available on Windows only":"This role is available on Android only");
  role=op==="switchRole"||op==="login"?c.role||roleOptions[0]:role||roleOptions[0];
  if(!roleOptions.includes(role))throw Error("Role access revoked");
  u={...u,role,roles:[role]};
  // Android already renders its own Admin replica. Sign in before fetching
  // workspace data so returning devices can open their durable local copy.
  if(platform==="android" && op==="login" && c.workspaceStart===1)
    return {workspaceStart:1,user,role,roleOptions,version:state.version,day:require('./business').dateAt(Date.now(),state.dailyConfig?.cutoff)};
  // Only clients that can render their own ledger request this handshake.
  // Authentication, platform checks and session issuance are unchanged.
  if(platform==="windows" && op==="login" && c.localLogin===1 && role!=="Supervisor"){
    return {localLogin:1,user,role,roleOptions,version:state.version,replicaSchema:REPLICA_SCHEMA};
  }
  if(["deviceAdmin","deviceEnroll"].includes(op)){
    if(platform!=="windows")throw Error("Paired Windows required");
    const result=store.devices.handle(op,c,state,u);
    if(op==="deviceAdmin"&&c.scope&&result.accounts){
      const snapshots={};
      for(const terminal of ["Main","Butcher"]){
        const account=result.accounts.find(a=>a.role===terminal+" cashier");
        if(account) snapshots[terminal]=replicaFor(account.user,account.role);
      }
      return {...result,snapshots};
    }
    return result;
  }
  const accessKeys=()=>accessOf(state,role).permissions||[];
  if (op === "smsSourceRegister") {
    if (!smsStore().permissionAllowed({ role, permissionKeys: accessKeys() }, "bank_sms.source.manage")) throw Error("Permission denied");
    return smsStore().registerSource({ user, role, platform, command: c });
  }
  if (op === "smsSourceStatus") return smsStore().sourceStatus({ user, role, command: c });
  if (op === "smsSourceRevoke") {
    if (c.id !== undefined && !smsStore().permissionAllowed({ role, permissionKeys: accessKeys() }, "bank_sms.source.manage") && !smsStore().permissionAllowed({ role, permissionKeys: accessKeys() }, "bank_sms.sources.revoke_any")) throw Error("Permission denied");
    return smsStore().revokeSource({ user, role, command: c });
  }
  if (op === "smsList") return smsStore().listMessages({ user, role, command: c, permissionKeys: accessKeys() });
  if (op === "smsMessage") return smsStore().getMessage({ user, role, command: c, permissionKeys: accessKeys() });
  if (op === "smsEnrich") return smsStore().requestEnrich({ user, role, command: c, permissionKeys: accessKeys() });
  if (op==="purchaseFile"){
    const access=accessOf(state,role);
    const admin=role==="Admin";
    if(!admin&&!access.actions.some(a=>["purchase","purchaseDoc"].includes(a)))throw Error("Permission denied");
    return store.purchaseFile(user,admin,c);
  }
  if (op === "menuAssetPut") return store.menuAssetPut(user, role, c);
  if (op === "menuAssetGet") return store.menuAssetGet(user, role, c);
  if (op === "siteInfo") {
    if (role !== "Admin") throw Error("Admin access required");
    return fetchSiteInfo(c.url);
  }
  const today=require("./business").dateAt(Date.now(),state.dailyConfig?.cutoff);
  if(op==="payproof"&&c.daily){
    if(c.daily==="employees"){
      if(role!=="Admin")throw Error("Administrator required");
      return {employees:await require("./transfer-feed").employees(state.payproof)}
    }
    if(!state.dailyConfig||!(role==="Admin"||role==="F&B"||role.endsWith("cashier")||accessKeys().includes("sales.daily.report")))throw Error("Permission denied");
    const feed=require("./transfer-feed");
    const business=require("./business");
    const requested=/^\d{4}-\d{2}-\d{2}$/.test(c.businessDay||"") ? c.businessDay : today;
    const yesterday=business.dateAt(Date.now()-86400000,state.dailyConfig.cutoff);
    if(c.daily==="backfill"){
      if(role!=="Admin")throw Error("Administrator required");
      const dates=feed.daysSince(state,today);
      await feed.refreshDays(store,state,dates,{force:true});
      const latest=store.view(user,role);
      return {daily:latest.dailySales,day:today,version:latest.version,backfilled:dates.length};
    }
    // Refresh today, yesterday and the selected day on every daily request.
    // PayProof verification can arrive late, so cached rows are never final.
    const dates=[today,yesterday,requested].filter(d=>d>=state.dailyConfig.since);
    const failed=Object.keys(state.transferFeed||{}).filter(d=>Object.values(state.transferFeed[d]).some(x=>x.failed));
    await feed.refreshDays(store,state,[...dates,...failed.slice(-2)],{force:true});
    const latest=store.view(user,role);
    return {daily:latest.dailySales,day:today,version:latest.version};
  }
  if(["command","push"].includes(op)&&(c.action==="proof"||c.action==="settle"&&state.proofs?.some(p=>p.id===+c.proof&&p.state==="Simulated")))throw Error("Use a verified transfer");
  if(op==="ptEvidence"){
    const access=accessOf(state,role);
    if(!(role==="Admin"||access.views.includes("ptcosts")||access.actions.includes("ptCost")||access.actions.includes("ptReverse")))throw Error("Permission denied");
    return require("./pt").evidence(state,c.record,c.id,c.fileId);
  }
  if(op==="invoiceEvidence"){
    const a=state.ops.invoiceReviews?.[c.date];
    const allowed = role==="Admin" || (accessOf(state,role).actions.includes("dailyAudit")&&!state.ops.archives?.some(a=>a.date===c.date&&a.status==="Audited")&&!state.ops.days.some(a=>a.date===c.date&&require("./daily").complete(a)));
    if(!allowed||!a?.history.some(h=>h.hash===c.hash)||!/^[0-9a-f]{64}$/.test(c.hash))throw Error("No authorized invoice evidence");
    return {pdf:state.ops.invoiceFiles[c.hash]};
  }
  if (["printers","printReceipt","printTest","parse"].includes(op)) {
    if(role!=="Admin")throw Error("Admin access required");
    if(op==="parse")return require("../desktop/parse")(c);
    const printer=require("../desktop/printer");
    if(op==="printers")return printer.list();
    if(op==="printTest")return printer.printTest(c);
    const sale=state.sales.find(x=>x.id===c.sale?.id);
    if(!sale)throw Error("Saved receipt required");
    return printer.printReceipt({sale,template:state.template,printer:c.printer,options:c.options});
  }
  if(op==="payproof"||op==="command"&&(c.action==="matchSpecial"||c.action==="employeeSale"||c.action==="collect"||c.action==="operations"&&c.op==="correct")&&c.provider){
    const access=accessOf(state,role).actions;
    if(!access.includes("fetchProof")&&!access.includes("dailyAudit"))throw Error("Permission denied");
    if(op==="payproof")return require("./proofs").list(state.payproof,c,state.proofs);
    if(!access.includes("settle")&&!(c.op==="correct"&&access.includes("dailyAudit")))throw Error("Permission denied");
    const proof=await require("./proofs").lookup(state.payproof,c.provider);
    if(String(proof.receiverId||"")!==String(c.receiverId||"")||proof.ref!==c.transferReference||proof.bank!==c.transferBank)throw Error("Transfer details changed. Refresh PayProof.");
    store.run(user,c,false,proof,role);
  }else if (op === "command") {
    if(c.catalog) throw Error("Use terminal sync for queued receipts");
    if(c.action==="product" && c.catalogVersion!==2) throw Error("Update Sheger Gebeta before editing products.");
    // Legacy interactive clients must pass the same rate and amount checks.
    // Reviewed receipt imports have their own totals and a validated extraction.
    if(c.action==="purchase"){
      if(c.op==="record" && c.evidenceVersion!==1)
        throw Error("Update the app to attach required purchase documents");
      if(c.purchaseVersion!==3 && (role!=="Admin"||c.extractionId))throw Error("Update the app and use Record purchase for receipt review.");
      if(c.invoice==="Invoice"&&c.allocations?.some(x=>x.overridePrice!=null))throw Error("Invoice amounts come from the verified receipt");
      c.pricingVersion=1;
    }
    if(c.action==="purchaseDoc"&&c.kind==="Invoice")throw Error("Use the invoice attachment review screen.");
    if(c.action==="extractReceipt")throw Error("Update the app and use Record purchase to read invoices.");
    if(c.action==="collect"&&c.grouped){
      if(c.provider||!Array.isArray(c.transfers)||c.transfers.length>30||!accessOf(state,role).actions.includes("settle"))throw Error("Choose up to 30 verified transfers");
      if(c.transfers.length&&!accessOf(state,role).actions.includes("fetchProof"))throw Error("Permission denied");
      const payments=[];for(let i=0;i<c.transfers.length;i+=4)payments.push(...await Promise.all(c.transfers.slice(i,i+4).map(t=>require("./proofs").lookup(state.payproof,t.provider))));
      store.run(user,c,false,payments,role);return {...store.view(user,role),roleOptions};
    }
    if(c.action==="operations"&&c.op==="invoiceUpload"){
      if(!accessOf(state,role).actions.includes("dailyAudit"))throw Error("Daily audit permission required");
      store.run(user,c,false,require("../desktop/parse")({base64:c.pdf}),role);
      return {...store.view(user,role),roleOptions};
    }
    if(c.action==="settle"&&c.proof)throw Error("Use Payments to verify the transfer before connecting it");
    if (c.action === "fetchProof") {
      if (!accessOf(state, u.role).actions.includes("fetchProof"))
        throw Error("Permission denied");
      const proof = await require("./proofs").lookup(
        state.payproof,
        c.provider,
      );
      store.run(user, c, false, proof,role);
    } else if (c.action === "extractReceipt") {
      if (!accessOf(state, u.role).actions.includes("extractReceipt"))
        throw Error("Permission denied");
      if (!state.gemini) throw Error("Configure the receipt reader in Settings first");
      const extracted = await require("./ocr").extract(state.gemini, c.image, c.mime || "image/jpeg");
      store.run(user, c, false, null, role, extracted);
    } else store.run(user,c,false,null,role);
  }
  // Only acknowledge after normal authorization, validation and commit.
  // A replica refresh reconciles the queue after all outstanding saves.
  if (platform==="android" && role==="Admin" && op==="command" && c.androidAck===1)
    return {saved:true,key:c.key};
  if (op === "push") {
    if (!u.role.endsWith("cashier")) {
      if (
        ["fetchProof", "extractReceipt"].includes(c.action) ||
        (role!=="Admin" && (c.action==="fixedAsset" || (c.action==="asset" && c.op==="buy"))) ||
        (role!=="Admin" && c.action === "dailySales" && ["acceptCounter","depositWallet","reviewDeposit","fundMain","sendAdmin","approveStation","recordLoss","decideLoss","closeCounter"].includes(c.op)) ||
        (c.action === "operations" && c.op === "invoiceUpload") ||
        (c.action === "collect" && c.grouped && (role!=="Admin" || c.provider || !Array.isArray(c.transfers) || c.transfers.length)) ||
        (c.action === "settle" && c.proof)
      )
        throw Error("This action requires a connection");
      store.run(user, { ...c, version: state.version }, false, null, role);
      return {};
    }
    if (
      !["sale", "employeeSale", "specialSale", "settle", "collect", "count", "waste"].includes(c.action) ||
      (["employeeSale", "specialSale"].includes(c.action) && (c.provider || c.proof || c.terminal+" cashier" !== u.role))
    )
      throw Error("Invalid terminal command");
    const quotedSale = c.action === "sale" || c.action === "specialSale";
    if (c.action === "specialSale" && (!c.date || !c.key || !Number.isSafeInteger(c.expectedDue)))
      throw Error("Invalid special discount receipt");
    if(state.ops.days.length&&c.date&& (quotedSale&&c.shift&&!state.ops.shifts.some(t=>t.id===c.shift&&!t.end&&t.waiter===+c.waiter)||c.date<today||state.ops.days.some(x=>x.date===c.date&&x.status!=="Open"))){
      store.run(user,{action:"operations",op:"late",key:c.key,version:state.version,date:today,original:c},false,null,role);
      return {review:true}
    }
    if (quotedSale) {
      let previous = state.sales.find((x) => x.eventKey === c.key);
      if (!previous) {
        // A queued receipt was already paid and printed at the terminal price.
        // Validate that every quoted product exists and has a sensible snapshot;
        // the ledger records any difference from the current catalog for review.
        if (
          !Array.isArray(c.catalog) ||
          c.catalog.length !== c.cart.length ||
          !c.catalog.every(
            (p) =>
              p &&
              state.products.some((row) => row.id === p.id) &&
              Number.isSafeInteger(p.price) &&
              p.price > 0,
          )
        )
          throw Error("Offline receipt has an invalid catalog snapshot");
      }
    }
    if(c.action==="collect"){
      if(c.provider||c.close&&c.visit||!Array.isArray(c.saleKeys))throw Error("Shared close or bank payment requires connection");
      c.ids=c.saleKeys.map(key=>{const row=state.sales.find(x=>x.eventKey===key);if(!row||!key)throw Error("Synchronize vouchers first");return row.id});
    }
    if (c.action === "settle") {
      if(c.proof)throw Error("Use Payments to verify the transfer before connecting it");
      let original = state.sales.find((x) => x.eventKey === c.saleKey);
      if (!original) throw Error("Waiting for original sale");
      c.id = original.id;
    }
    if (c.action === "employeeSale") {
      if (!c.date || !c.key || !c.quote || c.catalog) throw Error("Invalid allowance receipt");
      if (state.ops.late.some(r=>r.original?.key===c.key && r.actor===user)) return {review:true};
      try {
        store.run(user, {...c, queuedAllowance:true, version:state.version},false,null,role);
      } catch (err) {
        if (!/Allowance changed|Stop:|Select only|requires an employee allowance|Total changed/i.test(err.message)) throw err;
        // Keep the printed receipt for reconciliation without blocking other sales.
        store.run(user,{action:"operations",op:"late",key:c.key,version:state.version,
          date:today,original:c,reason:err.message},false,null,role);
        return {review:true};
      }
    } else store.run(user, { ...c, version: state.version },false,null,role);
    if (c.ackOnly === true) return {ok:true};
  }
  if (op === "version") return { version: state.version, day:today };
  if (op === "replica") {
    if(platform==="android"){
      if(role!=="Admin")throw Error("Admin required");
      const snapshot=officeReplicaFor(user,role,state);
      for(const account of snapshot.users){delete account.hash;delete account.salt;}
      if(snapshot.attendanceConfig?.collector)delete snapshot.attendanceConfig.collector.agents;
      snapshot.invoiceTotals={};
      for(const {day} of store.receipts.totals())snapshot.invoiceTotals[day]=store.receipts.summary(day);
      return snapshot;
    }
    if (!u.role.endsWith("cashier")) {
      const snapshot=officeReplicaFor(user,role,state);
      if(platform==="windows" && role==="Admin" && c.blocksV1)
        return require("./replica-sync").encode(snapshot,c.blocksV1);
      return snapshot;
    }
    const r = state,
      terminal = u.role.split(" ")[0];
    cashierAssets(r,role,user);
    if(r.dailyConfig){
      const view=store.view(user,role);
      r.mealReplica=view.meals;
      r.dailyReplica=view.dailySales;
      r.opsReplica=view.operations;
      r.dailyConfig={cutoff:r.dailyConfig.cutoff};
      delete r.transferFeed;delete r.deliveryLinks;
    }else if(r.allowanceConfig){
      const view=store.view(user,role);
      r.mealReplica=view.meals;
      r.dailyReplica=view.dailySales;
      delete r.allowanceConfig;
    }else r.mealReplica=require("./meals").project(r,today,role);
    r.opsReplica??=require("./operations").view(r,u,accessOf(r,role))||{days:r.ops.days.map(({date,status})=>({date,status})),shifts:[]};
    r.inboxReplica=require("./inbox").project(r,u,accessOf(r,role),today);
    delete r.ops;
    r.proofEnabled = !!r.payproof;
    delete r.payproof;
    r.demo=false;r.proofs=r.proofs.map(p=>p.state==="Simulated"?{id:p.id,state:"Simulated"}:p);r.imports = [];delete r.paymentGroups;
    r.suppliers = [];
    r.orders = [];
    r.bankAccounts = [];
    r.bankLines = [];
    r.budgets = [];
    r.leaves = [];
    r.penalties = [];
    r.supplierReturns = [];
    r.extractions = [];
    delete r.gemini;
    r.loans = [];
    r.counts = [];
    r.users = [u];
    // Account credentials are only consumed by the paired Windows terminal.

    delete r.fixedAssets;
    r.roles = { [u.role]: r.roles[u.role] };
    r.syncedAt=new Date().toISOString();
    const grants=require("./inventory").rights(u, r);
    r.moves=r.moves.filter(m=>["read","write"].includes(grants[m.store]));
    r.access = { [u.role]: accessOf(r, u.role) };
    r.people = r.people.map(
      ({ id, name, role, active, cash, meal, mealRates, code }) => ({code,
        id,
        name,
        role,
        active,
        cash,
        meal,
        mealRates,
      }),
    );
    r.products = r.products.filter(x => x.terminal === terminal || x.terminal==="Both");
    r.specialMaterials = replicaSpecialMaterials(r);
    delete r.processing;
    delete r.vipHistory; delete r.previousRecipes; delete r.materials; delete r.codeHistory; delete r.catalogWarnings;
    r.replicaSchema = REPLICA_SCHEMA;
    r.units = r.units || [];
    r.packTrees = r.packTrees || [];
    r.deliveryApps = r.deliveryApps || [];
    r.batches = (r.batches || []).filter((b) => r.stock.some((i) => i.id === b.itemId));
    // Only the private Windows ledger needs offline ingredient reserves.
    r.stock = replicaStock(r, grants);
    r.orders=[];
    r.sharedVisits=require("./collections").project({...r,sales:r.sales.filter(x=>x.terminal!==terminal)});
    r.cashEvents=[];r.openings=[];r.cashClosings=[];
    r.saleHighWater=r.sales.at(-1)?.id||0;
    r.sales = r.sales.filter((x) => x.terminal === terminal && (require("./business").saleDate(r.dailyConfig,x)===today||x.state==="Pending"));
    r.tickets = [];
    r.returns = r.returns.filter((x) => r.sales.some((y) => y.id === x.sale));
    for (let k of [
      "audit",
      "attendance",
      "attendanceConfig",
      "attendanceMappings",
      "attendanceGroups",
      "attendanceShifts",
      "attendanceAssignments",
      "attendancePolicies",
      "attendanceCorrections",
      "attendanceHolidays",
      "attendancePunches",
      "attendanceDays",
      "payroll",
      "purchases",
      "purchaseReviews",
      "funds",
      "requests",
      "journals",
    ])
      r[k] = k === "attendanceConfig" || k.startsWith("attendance") && k !== "attendance" ? undefined : [];
    return r;
  }
  return {...store.view(user,role,op==="inventory"?c:{},platform==="android" && op==="login" && role==="Admin" && c.fastStart===1),roleOptions};
}
process.stdin.on("data", async (buf) => {
  pending = Buffer.concat([pending, buf]);
  while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE()) {
    let end = 4 + pending.readUInt32BE(),
      result;
    try {
      result = await dispatch(JSON.parse(pending.subarray(4, end)));
    } catch (e) {
      result = { error: e.message };
    }
    pending = pending.subarray(end);
    let data = Buffer.from(JSON.stringify(result)),
      header = Buffer.alloc(4);
    header.writeUInt32BE(data.length);
    process.stdout.write(Buffer.concat([header, data]));
  }
});
