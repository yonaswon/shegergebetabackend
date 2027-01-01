const { rights } = require("./inventory");
const { remaining } = require("./collections");
const daily=require("./daily")
const { mainMoney, activeDrawerEntry } = require("./business");
const custody=require("./custody")
const auditBoard=require("./audit")
const defs = {
  dayOps: "Open and reconcile business days",
  shiftOps: "Manage waiter shifts and funds",
  dispatchCash: "Dispatch Butcher cash",
  receiveCash: "Receive drawer transfers",
  dailyAudit: "Audit cash and correct payments",
  approveStock: "Review stock and wastage",
  submitCount: "Submit Butcher count",
  barWaste: "Propose Bar wastage",
  handover: "Submit revenue handover",
};
const grants = {
  "Main cashier": ["dayOps", "shiftOps", "receiveCash"],
  "Butcher cashier": ["dispatchCash", "submitCount"],
  Bar: ["barWaste"],
  "F&B": ["dailyAudit", "approveStock", "handover"],
};
const extensions = Object.fromEntries(
  Object.entries(grants).map(([r, actions]) => [r, { views: [], actions }]),
);
const permissions = {
  open: "dayOps",
  close: "dayOps",
  reopen: "dayOps",
  assume: "shiftOps",
  issue: "shiftOps",
  finish: "shiftOps",
  pay: "shiftOps",
  settleAdjustment: "shiftOps",
  dispatch: "dispatchCash",
  receive: "receiveCash",
  requestTransfer: "dispatchCash",
  acceptTransfer: "receiveCash",
  rejectTransfer: "receiveCash",
  cancelTransfer: "dispatchCash",
  count: "submitCount",
  waste: "barWaste",
  review: "approveStock",
  matches: "approveStock",
  stock: "approveStock",
  difference:"dailyAudit",takeCustody:"dailyAudit",verify: "dailyAudit",
  deliveryConfirm: "dailyAudit",
  releaseReceipts: "dailyAudit",
  archiveMeals:"dailyAudit",archiveReceipt: "dailyAudit",
  archiveSubmit: "dailyAudit",
  resolve: "dailyAudit",
  reviewLate: "dailyAudit",
  correct: "dailyAudit",
  submit: "handover",
};
const defaults = {
  target: 20000000,
  issue: 1000000,
  low: 200000,
  minimum: 2000000,
  butcher: 0,
  extra: true,
  partial: true,
  assume: false,
  auto: false,
  audit: true,
  confirm: true,
};
function init(s) {
  if (s.opsReplica) return;
  s.ops ??= {
    settings: { ...defaults },
    days: [],
    shifts: [],
    events: [],
    transfers: [],
    reports: [],
    handovers: [],
    alerts: [],
    late: [],
  };
  for(const day of s.ops.days)if(day.status==="Open"&&day.dailyV2===undefined){day.dailyV2=true;day.target=day.settings?.target??s.ops.settings.target}
  s.ops.settings.auto=false;s.ops.settings.assume=false
  custody.initialize(s.ops)
  Object.assign(s.accounts, {
    1140:"Cash with Finance & Accounting",
    1110: "Drawer transit",
    1120: "Cash held for audit",
    1130: "Handover transit",
    2060: "Correction payable",
    2070: "Working cash advanced by Admin",
    5080: "Cash differences",
  });
}
const sum = (rows, key) => rows.reduce((n, r) => n + (r[key] || 0), 0);
const active = (o, id) => o.shifts.find((t) => !t.end && t.waiter === +id);
function position(s, t) {
  const rows = s.sales.filter(
    (x) => x.shift === t.id && x.state !== "Cancelled",
  );
  const available = t.end
    ? t.available
    : s.people.find((p) => p.id === t.waiter).cash;
  const pending=rows.filter(x=>x.state==="Pending").reduce((n,x)=>n+x.due-x.cash-x.bank,0);
  const tips = rows.reduce(
    (n, x) => n + (x.tipPaid ? 0 : (x.tip || 0) - (x.retained || 0)),
    0,
  );
  const due = rows.reduce((n, x) => n + (x.bank ? remaining(x) : 0), 0);
  return {
    ...t,
    available,
    pending,
    tips,
    due,
    orders: sum(rows, "due"),
    bank: sum(rows, "bank"),
    cash: sum(rows, "cash"),
    expected: available,
    net: Math.max(0, available - tips),tipOutstanding:Math.max(0,tips-Math.max(0,available)),
  };
}
function notify(o, who, text, date, key) {
  if (key && o.alerts.some((a) => a.key === key)) return;
  o.alerts.push({
    id: o.alerts.length + 1,
    who,
    text,
    date,
    key,
    read: [],
    time: new Date().toISOString(),
  });
}
function receiptPhoto(src, required, check) {
    if (!src && !required) return null;
    check(
      typeof src === "string" &&
        src.length < 1500000 &&
        /^data:image\/(jpeg|png);base64,[a-zA-Z0-9+/]+=*$/.test(src),
      "Select a JPEG or PNG photograph",
    );
    const bytes = Buffer.from(src.split(",")[1], "base64");
    check(
      bytes.length > 100 &&
        (bytes.readUInt16BE() === 65496 || bytes.readUInt32BE() === 2303741511),
      "Invalid image",
    );
    return src;
}
function guard(s, c, d, today, u) {
  const o = s.opsReplica || s.ops,
    day = o.days.find((x) => x.date === d);
  if (c.action === "operations") return;
  const lateAdminRefund =
    u?.role === "Admin" && c.late === true && ["return", "refund"].includes(c.action);
  if (
    day &&
    day.status !== "Open" &&
    !lateAdminRefund &&
    ![
      "ticket",
      "punch",
      "user",
      "role",
      "backup",
      "restoreBackup",
      "settings",
      "reopenPeriod",
    ].includes(c.action)
  )
    throw Error("Day closed. Use Daily Audit.");
  if (o.archives?.some((x) => x.date === d && x.status === "Audited"))
    throw Error("Historical audit locked");
  if (!o.days.length) return;
  if (["post", "reject", "reverse"].includes(c.action)) {
    const j = s.journals.find((j) => j.id === +c.id);
    const reviewToday = u.role === "Admin" && c.reviewToday === true &&
      ["post", "reject"].includes(c.action) && j?.manual && j.state === "Draft" &&
      j.date < d && d === today;
    if (!reviewToday && j && o.days.some((a) => a.date === j.date && a.status !== "Open"))
      throw Error("Original journal day closed");
  }
  if (c.action === "closePeriod") {
    const counters=s.dailyConfig ? require("./cashier-audit").positions(s,today) : [];
    for (const a of o.days.filter(a=>a.date>=c.start && a.date<=c.end)) {
      const complete = a.automaticSales && !a.handover && a.status!=="Audited"
        ? a.date<today && !require("./station-audit").calendar(s,a,counters,a.auditStores || require("./inventory").locationsOf(s)).pending
        : daily.complete(a);
      if (!complete) throw Error("Complete daily audits before closing the period");
    }
  }
  if (["replace", "replenish"].includes(c.action))
    throw Error("Use waiter shift replenishment");
  if (c.action === "tip" && !["Admin", "Main cashier"].includes(u.role))
    throw Error("Use Main cashier");
  if (["return", "refund"].includes(c.action)) {
    const sale = s.sales.find(
      (x) =>
        x.id ===
        (c.action === "return"
          ? +c.id
          : s.returns.find((r) => r.id === +c.id)?.sale),
    );
    if (sale && o.days.some((a) => a.date === sale.date && a.status !== "Open"&&!a.automaticSales))
      throw Error("Original sale closed. Request a correction.");
  }
  if (
    [
      "close",
      "reopen",
      "openDay",
      "fund",
      "countCash",
      "correctPayment",
    ].includes(c.action)
  )
    throw Error("Use Daily Operations");
  if (
    c.action === "cashMove" &&
    [1010, 1020].some((a) => [+c.from, +c.to].includes(a))
  )
    throw Error("Use drawer operations");
  if (
    [
      "sale","employeeSale","specialSale","matchSpecial",
      "settle",
      "collect",
      "replace",
      "replenish",
      "tip",
      "cancelSale",
      "refund",
      "declarePayment",
      "closeVisit",
      "moveVisit",
      "assignVisit",
    ].includes(c.action) &&
    !(lateAdminRefund && c.action === "refund")
  ) {
    if (day?.status !== "Open" || d !== today)
      throw Error("Open the current business day first");
    for (const id of c.action === "collect" || c.action === "declarePayment"
      ? c.ids || []
      : ["settle", "cancelSale"].includes(c.action)
        ? [c.id]
        : []) {
      const x = s.sales.find((x) => x.id === +id);
      if (x && (x.managedDate || x.date) !== d && !(c.action==="collect"&&o.days.some(a=>a.date===(x.managedDate||x.date)&&a.status==="Open")))
        throw Error("Use the original business date");
    }
  }
  const adminStockAdjustment =
    u.role === "Admin" && ["add", "decrease"].includes(c.kind);
  if (
    ["waste", "count"].includes(c.action) &&
    !adminStockAdjustment &&
    ["Bar", "Butcher"].includes(s.stock.find((i) => i.id === +c.item)?.store)
  )
    throw Error("Submit stock for approval");
}
function apply({
  s,
  c,
  d,
  today,
  user,
  u,
  check,
  find,
  add,
  journal,
  transferJournal,
  balance,
  money,
  qty,
  qtyFor,
  verified,
  canAct,
}) {
  const o = s.ops,
    k = o.settings,
    admin = u.role === "Admin",
    time = new Date().toISOString(),
    op = c.op,
    role = u.role;
  const permit = (a) => admin || canAct(a);
  const reason = String(c.reason || "").trim(),
    why = () => {
      check(reason, "Enter a reason");
      return reason;
    };
  const record = (kind, more = {}) =>
    add(o.events, { kind, time, reason, key: c.key, ...more });
  const alert = (who, text, key) => notify(o, who, text, d, key);
  const post = (memo, lines) => {
    if (lines.some(([, v]) => v))
      return journal(memo, lines, { operation: c.key });
  };
  const move = (a, b, n, memo) => {
    check(
      Number.isSafeInteger(n) && n >= 0 && balance(a) >= n,
      "Insufficient cash",
    );
    return post(memo, [
      [a, -n],
      [b, n],
    ]);
  };
  const drawer = account => balance(account)-s.journals.filter(j=>j.state==="Posted"&&j.date>d&&activeDrawerEntry(s,account,j)).flatMap(j=>j.lines).reduce((n,[id,v])=>n+(id===account?v:0),0);
  const count = (account, n) => {
    const diff = n - drawer(account);
    if (diff) {
      why();
      post("Count Â· " + reason, [
        [account, diff],
        [5080, -diff],
      ]);
      record("Count difference", { account, diff });
      alert(["F&B"], "Drawer count difference");
    }
    return diff;
  };
  let auditDay=o.days.find(a=>a.date===d)
  if(!auditDay&&d<today&&/^invoice/.test(op)&&s.sales.some(x=>x.date===d)){
    o.archives??=[];auditDay=o.archives.find(a=>a.date===d)||add(o.archives,{status:"Review",checks:{}})
    check(auditDay.status!=="Audited","Historical review complete");auditDay.legacy=true
  }
  const dailyResult=daily.apply({s,c,d,today,u,user,check,canAct,money,verified},auditDay,alert,post,record)
  if(dailyResult)return dailyResult
  if(op==="assume"||c.assume===true)throw Error("Confirm cash or connect PayProof first")
  if (op === "read") {
    const a = find(o.alerts, c.id);
    check(a.who.includes(role) || a.person === user);
    check(!a.forRole||a.forRole===role);if (!a.read.includes(user+"|"+role)) a.read.push(user+"|"+role);
    return "Read";
  }
  if (op === "settings") {
    check(!c.auto&&!c.assume,"Automatic settlement is disabled");
    check(
      c.confirm !== false && c.audit !== false,
      "Independent review and Admin confirmation required",
    );
    check(admin && d === today);
    why();
    const previous = { ...k };
    for (const [key, v] of Object.entries(defaults))
      if (Object.hasOwn(c, key)) {
        if (typeof v === "boolean") {
          check(typeof c[key] === "boolean");
          k[key] = c[key];
        } else k[key] = money(c[key], true);
      }
    record("Settings", { previous, next: { ...k } });
    return reason;
  }
  if (op === "late") {
    check(
      c.original &&
        ["settle", "collect", "sale", "employeeSale", "specialSale", "count", "waste"].includes(
          c.original.action,
        ),
      "Invalid late entry",
    );
    check(
      (role.endsWith("cashier") && d === today && c.original?.date < today) ||
        (role === c.original.terminal+" cashier" && d === today && c.original.date === today &&
          c.original.action === "employeeSale" && !!reason) ||
        (role.endsWith("cashier") &&
          d === today &&
          (o.days.some((x) => x.date === today && x.status !== "Open") ||
            (c.original.shift &&
              o.shifts.some((t) => t.id === c.original.shift && t.end)))),
    );
    add(o.late, { original: c.original, time, reason });
    alert(["F&B", "Admin"], (reason ? "Offline allowance needs review · " + reason + " · " : "Late offline receipt for ") + c.original.date);
    return "Offline review";
  }
  check(
    (op==="recount"&&(canAct("dayOps")||canAct("dispatchCash")))||
    (["requestTransfer","acceptTransfer","rejectTransfer","cancelTransfer"].includes(op) &&
      ((role==="Main cashier" && canAct("receiveCash")) || (role==="Butcher cashier" && canAct("dispatchCash")))) ||
    permit(["count","waste"].includes(op)&&c.store?c.store==="Bar"?"barWaste":"submitCount":permissions[op]) ||
      (op === "correct" &&
        d === today &&
        (role.endsWith("cashier") || canAct("settle")) &&
        canAct("settle")),
    "Permission denied",
  );
  let day = o.days.find((x) => x.date === d);
  if (op === "adminCash") {
    check(
      admin && d === today && (!day || day.status === "Open"),
      "Admin only · current open date required",
    );
    const n = money(c.amount);
    why();
    post("Working cash received from Admin · " + reason, [
      [1010, n],
      [2070, -n],
    ]);
    o.workingCash =
      (o.workingCash ?? day?.workingCash ?? o.days.at(-1)?.workingCash ?? 0) +
      n;
    if (day) day.workingCash = o.workingCash;
    record("Working cash received from Admin", {
      from: 2070,
      to: 1010,
      amount: n,
      balance: balance(1010),
    });
    alert(
      ["Main cashier", "F&B"],
      "Working cash received from Admin · ETB " + (n / 100).toFixed(2),
    );
    return reason;
  }
  if (["archiveMeals","archiveReceipt", "archiveSubmit", "archiveConfirm"].includes(op)) {
    const source = c.businessDate;
    check(
      d === today &&
        source < today &&
        !o.days.some((a) => a.date === source) &&
        (s.closed.includes(source) || s.sales.some((x) => x.date === source)),
      "Choose a historical date",
    );
    o.archives ||= [];
    let a = o.archives.find((x) => x.date === source);
    if (!a) a = add(o.archives, { date: source, status: "Review", checks: {} });
    check(a.status !== "Audited", "Already audited");
    why();
    if(op!=="archiveConfirm"){check(!a.owner||a.owner===user,"Another F&B user owns the day");a.owner=user}
    if(op==="archiveMeals"){
      check(a.status==="Review"&&s.sales.some(x=>x.mealInfo&&x.date===source&&x.state!=="Cancelled"))
      a.checks["Employee allowances"]={time,user,reason}
    } else if (op === "archiveReceipt") {
      check(a.status === "Review" && ["Main", "Butcher"].includes(c.counter));
      a.checks[c.counter] = {
        amount: money(c.amount, true),
        time,
        user,
        reason,
      };
    } else if (op === "archiveSubmit") {
      check(!s.sales.some(x=>x.mealInfo&&x.date===source&&x.state!=="Cancelled")||a.checks["Employee allowances"],"Review employee allowances first");
      check(
        a.status === "Review" && a.checks.Main && a.checks.Butcher,
        "Confirm both cashier receipts first",
      );
      check(
        !s.sales.some((x) => x.date === source && (x.state === "Pending"||x.special?.status==="Pending")),
        "Resolve outstanding vouchers first",
      );
      a.status = "Submitted";
      a.submittedBy = user;
      a.submitted = time;
      a.reference = reason;
      alert(["Admin"], "Historical cash review Â· " + source);
    } else {
      check(
        admin && a.status === "Submitted" && a.submittedBy !== user,
        "Independent Admin required",
      );
      check(c.dispute||a.checks.Invoice||!s.sales.some(x=>x.date===source),"Confirm invoice reconciliation first");
      a.status = c.dispute ? "Review" : "Audited";
      a.reviewedBy = user;
      a.reviewed = time;
      a.response = reason;
      if (!c.dispute && !s.closed.includes(source)) s.closed.push(source);
    }
    record(op, {
      businessDate: source,
      counter: c.counter,
      amount: a.checks[c.counter]?.amount,
    });
    return source + " Â· " + reason;
  }
  const waiters = s.people.filter((p) => p.role === "Waiter");
  function start(p, n, imported = false) {
    return add(o.shifts, {
      waiter: p.id,
      name: p.name,
      start: time,
      issued: n,
      initial: n,
      imported,
      batch: c.key,
      label: String(c.label || ""),
    });
  }
  const pending = (t) =>
    s.sales.filter(
      (x) =>
        (x.managedDate || x.date) === d &&
        x.state === "Pending" &&
        (!t || x.shift === t.id),
    );
  function finish(t, input) {
    check(!s.sales.some(x=>x.shift===t.id&&x.special?.status==="Pending"),"Admin must review special discounts before shift close");
    check(!t.end && t.date === d, "Shift already closed");
    const p = find(s.people, t.waiter),
      before = position(s, t);
    check(!before.pending,"Confirm unsettled receipts first");
    const retained = Math.min(before.tips, Math.max(0, p.cash)),
      expected = p.cash - retained,
      actual = money(input, true),
      diff = actual - expected;
    if (diff) {
      why();
      alert(["F&B"], "Shift difference Â· " + p.name);
    }
    let left = retained;
    for (const x of s.sales.filter(
      (x) =>
        x.shift === t.id &&
        ["Settled", "Partly refunded", "Refunded"].includes(x.state),
    )) {
      if (x.bank && !x.replaced) {
        x.offset = remaining(x);
        x.replaced = true;
      }
      if (left && x.tip && !x.tipPaid) {
        const part = Math.min(left, x.tip - (x.retained || 0));
        x.retained = (x.retained || 0) + part;
        left -= part;
        x.tipPaid = x.retained === x.tip;
      }
    }
    post("Return Â· " + p.name, [
      [1030, -p.cash],
      [1010, actual],
      [2020, retained],
      [5080, -diff],
    ]);
    Object.assign(t, {
      end: time,
      closedBy: user,
      available: p.cash,
      expectedReturn: expected,
      actual,
      diff,
      retained,
      offset: before.due,
      unverified: false,
      reason,
    });
    record("Shift return", {
      shift: t.id,
      waiter: t.waiter,
      amount: actual,
      diff,
      unverified: false,
    });
    p.cash = 0;
  }
  if (op === "open") {
    check(
      d === today && !day,
      "Day already opened or previous day still open",
    );
    const first = !o.days.length;
    for(const prior of o.days.filter(a=>a.status==="Open"&&!a.boundary)){
      prior.boundary={time,main:balance(1010),butcher:balance(1020)};prior.snapshot=s.stock.filter(i=>["Bar","Butcher"].includes(i.store)).map(({id,q,cost,store,name,unit})=>({id,q,cost,store,name,unit}))
    }
    const opening = money(c.main, true),
      butcher = money(c.butcher, true);
    const previous = [balance(1010), balance(1020)];
    const differences = [count(1010, opening), count(1020, butcher)];
    day = add(o.days, {
      status: "Open",dailyV2:true,target:k.target,
      opening,
      workingCash: o.workingCash ?? o.days.at(-1)?.workingCash ?? opening,
      butcher,
      previous,
      differences,
      opened: time,
      settings: { ...k },
      checks: {},
      history: [],
    });
    if (first) {
      for (const x of s.sales.filter(
        (x) =>
          x.date < d && x.state === "Pending" && !s.closed.includes(x.date),
      )) {
        x.managedDate = d;
        record("Imported open receipt", {
          sale: x.id,
          waiter: x.waiter,
          original: x.date,
          amount: x.due,
        });
      }
    }
    if (first)
      for (const p of waiters) {
        const rows = s.sales.filter(
          (x) =>
            (x.managedDate || x.date) === d &&
            x.waiter === p.id &&
            (x.mode || "float") === "float",
        );
        if (p.cash || rows.length) {
          const t = start(p, p.cash, true);
          for (const x of rows) x.shift = t.id;
        }
      }
    record("Day opened", { opening, butcher, previous, differences });
    return d;
  }
  const reportStore=c.store||(op==="count"?"Butcher":"Bar");
  if(["count","waste"].includes(op))check(["Bar","Butcher"].includes(reportStore)&&(admin||role===(reportStore==="Bar"?"Bar":"Butcher cashier")),"Wrong location");
  const stockOp=["waste","count","review","matches","stock"].includes(op)
  check(
    day && (day.status !== "Audited"||stockOp),
    "Open a business day first or request formal correction",
  );
  const result=custody.run({s,day,c,role,user,time,op,check,why,move,record,alert,add,find,money,admin,reason})
  if(result)return result
  if(stockOp){
    const location =op==="stock"?c.section:op==="review"?find(o.reports,c.id).store:op==="matches"?(c.store||"Butcher"):reportStore
    check(!day.checks[location],"Stock audit already confirmed")
  }
  if (op === "reopen") {
    check(!o.differences.some(x=>x.date===d&&!x.resolved),"Resolve cashier differences first")
    check(
      !day.checks["Main cash"] && !day.checks["Butcher cash"],
      "F&B must return accepted cash before reopening",
    );
    check(
      d === today && ["Closed", "Review"].includes(day.status) && !day.auto,
      "Cannot reopen",
    );
    why();
    for (const [account, n] of day.reserved)
      if (n) move(1120, account, n, "Reopen day");
    day.history.push({ ...day, history: undefined });
    check(!day.checks.Invoice,"Confirmed invoice day requires formal correction");
    delete day.closed;
    delete day.snapshot;
    day.status = "Open";
    day.checks = {};
    day.reserved = [];
    day.hold = 0;
    record("Reopened");
    return reason;
  }
  if (
    [
      "issue",
      "finish",
      "pay",
      "settleAdjustment",
      "dispatch",
      "receive",
      "requestTransfer",
      "acceptTransfer",
      "rejectTransfer",
      "cancelTransfer",
      "assume",
      "close",
      "fund",
    ].includes(op)
  ) {
    check(
      day.status === "Open" && (d === today || (["close","finish","receive"].includes(op) && d < today)),
      "Day is not open",
    );
    switch (op) {
      case "fund": {
        check(admin);
        why();
        const n = money(c.amount),
          source = +c.source;
        check([1000, 1040].includes(source));
        const a = c.withdraw ? [1010, source] : [source, 1010];
        move(...a, n, reason);
        o.workingCash =
          (o.workingCash ?? day.workingCash ?? k.target) +
          (c.withdraw ? -n : n);
        check(o.workingCash >= 0, "Withdrawal exceeds working cash");
        day.workingCash = o.workingCash;
        record("Fund change", { from: a[0], to: a[1], amount: n });
        break;
      }
      case "issue": {
        check(
          Array.isArray(c.rows) &&
            c.rows.length > 0 &&
            new Set(c.rows.map((r) => +r.id)).size === c.rows.length,
          "Choose distinct waiters",
        );
        for (const row of c.rows) {
          const p = find(waiters, row.id),
            n = money(row.amount);
          check(p.active, "Inactive waiter");
          let t = active(o, p.id);
          if (t) {
            check(t.date===d,"Close this waiterâ€™s previous shift first");
            check(k.extra && +row.shift === t.id, "Confirm additional funding");
            t.issued += n;
          } else {
            check(!row.shift && !p.cash, "Review existing balance");
            t = start(p, n);
          }
          move(1010, 1030, n, "Issue Â· " + p.name);
          p.cash += n;
          record(row.shift ? "Additional funding" : "Working money", {
            waiter: p.id,
            shift: t.id,
            amount: n,
            balance: p.cash,
          });
        }
        break;
      }
      case "settleAdjustment": {
        const e = find(o.events, c.id);
        check(
          e.kind === "Correction" && e.liability > 0 && !e.paid,
          "No replacement owed",
        );
        why();
        move(1010, 2060, e.liability, "Payment correction #" + e.sale);
        record("Correction paid", {
          sale: e.sale,
          waiter: e.waiter,
          amount: e.liability,
          original: e.id,
        });
        e.paid = time;
        e.paidBy = user;
        break;
      }
      case "pay": {
        const t = find(o.shifts, c.id),
          tip = c.tip === true,
          n = money(c.amount);
        check((t.date === d && !t.end) || (tip && t.date <= d));
        const a = position(s, t),
          max = tip ? a.tips : a.due;
        check(
          n <= max && (tip || k.partial || n === max),
          "Check outstanding amount",
        );
        move(
          1010,
          tip ? 2020 : 1030,
          n,
          tip ? "Tip payout" : "Bank replacement",
        );
        let left = n;
        for (const x of s.sales.filter(
          (x) =>
            x.shift === t.id &&
            ["Pending","Settled", "Partly refunded", "Refunded"].includes(x.state),
        )) {
          if (tip && !x.tipPaid && x.tip) {
            const part = Math.min(left, x.tip - (x.retained || 0));
            x.retained = (x.retained || 0) + part;
            x.tipPaid = x.retained === x.tip;
            left -= part;
          }
          if (!tip && x.bank && !x.replaced) {
            const part = Math.min(left, remaining(x));
            x.reimbursed = (x.reimbursed || 0) + part;
            x.replaced = x.reimbursed === x.bank;
            left -= part;
          }
        }
        check(!left);
        if (!tip) find(waiters, t.waiter).cash += n;
        record(tip ? "Tip paid" : "Replacement", {
          waiter: t.waiter,
          shift: t.id,
          amount: n,
        });
        break;
      }
      case "finish":
        check(c.rows?.length);
        for (const r of c.rows) finish(find(o.shifts, r.id), r.actual, false);
        break;
      case "dispatch": {
        const n = money(c.amount);
        if(s.dailyConfig)check(n<=require("./cashier-audit").butcherAvailable(s,d),"Insufficient Butcher drawer cash");
        move(1020, 1110, n, "Butcher dispatch");
        add(o.transfers, { amount: n, status: "In transit", time });
        alert(["Main cashier"], "Incoming Butcher transfer");
        break;
      }
      case "requestTransfer": {
        check(
          (role === "Butcher cashier" && canAct("dispatchCash")) || (role === "Main cashier" && canAct("receiveCash")),
          "Cashier required to request a transfer",
        );
        const from = role.split(" ")[0], to = from === "Main" ? "Butcher" : "Main";
        const n = money(c.amount);
        const pendingOut = (o.transfers || [])
          .filter((r) => r.version === 2 && r.status === "Pending" && (r.from || "Butcher") === from)
          .reduce((sum, r) => sum + r.amount, 0);
        const counter=s.dailyConfig && require("./cashier-audit").positions(s,d).find(x=>x.date===d && x.terminal===from);
        if(counter){
          check(!counter.audited,"Cash already audited");
          if(from==="Butcher")check(counter.block!=="Refresh PayProof","Refresh PayProof before transferring cash");
        }
        const available = from === "Main"
          ? mainMoney(s, d)?.available ?? (balance(1010) - pendingOut)
          : Math.min(balance(1020),counter ? counter.remaining??0 : Infinity) - pendingOut;
        check(
          n <= available,
          "Available " + from + " drawer cash is ETB " + (Math.max(0, available) / 100).toFixed(2),
        );
        const r = add(o.transfers, {
          version: 2, from, to,
          amount: n,
          note: String(c.note || "").trim().slice(0, 240),
          status: "Pending",
          requestedAt: time,
        });
        alert([to + " cashier", "Admin"], "Transfer request #" + r.id + " Â· ETB " + (n / 100).toFixed(2) + " awaiting acceptance", "transfer-request-" + r.id);
        record("Transfer requested", { transfer: r.id, amount: n });
        detail = "Transfer #" + r.id + " requested";
        break;
      }
      case "acceptTransfer": {
        const r = find(o.transfers, c.id);
        const reverse = r.version === 2 && r.from === "Main";
        const source = reverse ? 1010 : 1020, dest = reverse ? 1020 : 1010;
        const sender = reverse ? "Main" : "Butcher", recipient = reverse ? "Butcher" : "Main";
        check(admin || (role === recipient + " cashier" && canAct(reverse ? "dispatchCash" : "receiveCash")), recipient + " cashier required");
        if (r.version !== 2) {
          check(r.status === "In transit", "Legacy transfer is not pending");
          move(1110, 1010, r.amount, "Butcher transfer #" + r.id + " received");
          Object.assign(r, { status: "Received", receiver: user, updated: time, actual: r.amount });
          alert(["Butcher cashier"], "Transfer #" + r.id + " received Â· Main added ETB " + (r.amount / 100).toFixed(2));
          detail = "Legacy transfer #" + r.id + " received";
          break;
        }
        check(r.status === "Pending", "Transfer is no longer pending");
        const funds = reverse ? mainMoney(s,r.date,require("./business").workingDays(s,d)) : null;
        check((funds?.drawer ?? balance(source)) >= r.amount, "Insufficient " + sender + " drawer cash");
        if(s.dailyConfig && !reverse){
          const counter=require("./cashier-audit").positions(s,d).find(x=>x.date===r.date && x.terminal==="Butcher");
          check(counter && counter.remaining>=r.amount,"Insufficient Butcher drawer cash for this day");
        }
        const j = transferJournal(r.date,sender + " → " + recipient + " transfer #" + r.id + " accepted", [[source,-r.amount],[dest,r.amount]]);
        Object.assign(r, {
          status: "Accepted",
          decidedBy: user,
          decidedAt: time,
          journal: j?.id,
        });
        alert([sender + " cashier"], "Transfer #" + r.id + " accepted Â· ETB " + (r.amount / 100).toFixed(2) + " added to " + recipient, "transfer-accepted-" + r.id);
        record("Transfer accepted", { transfer: r.id, amount: r.amount, from: source, to: dest, journal: j?.id });
        detail = "Transfer #" + r.id + " accepted";
        break;
      }
      case "rejectTransfer": {
        const r = find(o.transfers, c.id);
        const reverse = r.version === 2 && r.from === "Main";
        const source = reverse ? 1010 : 1020, dest = reverse ? 1020 : 1010;
        const sender = reverse ? "Main" : "Butcher", recipient = reverse ? "Butcher" : "Main";
        check(admin || (role === recipient + " cashier" && canAct(reverse ? "dispatchCash" : "receiveCash")), recipient + " cashier required");
        why();
        if (r.version !== 2) {
          check(r.status === "In transit", "Legacy transfer is not pending");
          move(1110, 1020, r.amount, "Butcher transfer #" + r.id + " returned");
          Object.assign(r, { status: "Returned", receiver: user, updated: time, reason, actual: 0 });
        } else {
          check(r.status === "Pending", "Transfer is no longer pending");
          Object.assign(r, { status: "Rejected", decidedBy: user, decidedAt: time, reason });
        }
        alert([sender + " cashier"], "Transfer #" + r.id + " returned to " + sender + " · " + reason);
        record("Transfer rejected", { transfer: r.id, amount: r.amount });
        detail = "Transfer #" + r.id + " rejected";
        break;
      }
      case "cancelTransfer": {
        const r = find(o.transfers, c.id);
        check(r.version === 2 && r.status === "Pending" && r.actor === user && role === (r.from || "Butcher")+" cashier", "Only the cashier who requested it can cancel a pending transfer");
        Object.assign(r, {
          status: "Cancelled",
          decidedBy: user,
          decidedAt: time,
          reason: String(c.reason || "").trim().slice(0, 200),
        });
        alert([(r.to || "Main")+" cashier", "Admin"], "Transfer #" + r.id + " cancelled by " + role);
        record("Transfer cancelled", { transfer: r.id, amount: r.amount });
        detail = "Transfer #" + r.id + " cancelled";
        break;
      }
      case "receive": {
        const r = find(o.transfers, c.id);
        check(["In transit", "Disputed"].includes(r.status));
        const actual = money(c.actual, true);
        if (actual !== r.amount || c.returned) why();
        if (c.returned) {
          move(1110, 1020, r.amount, "Returned");
          r.status = "Returned";
        } else if (actual !== r.amount) r.status = "Disputed";
        else {
          move(1110, 1010, r.amount, "Received");
          r.status = "Received";
        }
        Object.assign(r, { actual, reason, receiver: user, updated: time });
        alert(["Butcher cashier"], r.status + " Â· transfer " + r.id);
        break;
      }
      case "close": {
        check(!o.auditLosses?.some(x=>x.businessDay===d && require("./station-audit").unresolved(x)),"Resolve audit shortages before closing");
        check(!s.sales.some(x=>x.date===d&&x.special?.status==="Pending"),"Admin must review pending special discounts before closing");
        check(!s.returns.some(r=>r.date===d&&r.state==="Received"&&s.sales.some(x=>x.id===r.sale&&x.mealInfo)),"Complete employee meal refunds before closing");
        check(
            !o.transfers.some((r) =>r.date===d&&
              ["In transit", "Disputed"].includes(r.status),
            ),
            "Resolve cash in transit",
          );
        check(
          !(o.transfers || []).some((r) => r.version === 2 && r.date === d && r.status === "Pending"),
          "Resolve pending Butcher â†’ Main transfer requests first",
        );
        check(!pending().length,"Confirm remaining payments");
        for (const t of o.shifts.filter((t) => !t.end && t.date === d))
          finish(t, c.returns?.[t.id]);
        for (const v of s.visits.filter((v) => !v.closed && v.date <= d)) {
          v.closed = time;
          v.closedBy = user;
        }
        const main = money(c.main, true),
          butcher = money(c.butcher, true);
        check(!o.days.some(a=>a.date<d&&a.status==="Open"),"Settle earlier days first");
        const expected = [drawer(1010), drawer(1020)],
          diff = [count(1010, main), count(1020, butcher)];
        const workingCash = day.target ?? o.workingCash ?? day.workingCash ?? k.target;
        const hold = Math.max(0, main - workingCash) + butcher;
        const b = butcher,
          reserved = [
            [1010, hold - b],
            [1020, b],
          ];
        for (const [a, n] of reserved)
          if (n) move(a, 1120, n, "Reserve for audit");
        Object.assign(day, {
          status: "Closed",
          closed: time,
          closedBy: user,
          main,
          countedButcher: butcher,
          expected,
          diff,
          hold,
          reserved,
          auto:false,
          workingCash,
          shortage: Math.max(0, workingCash - main),
          settings: { ...k },
          snapshot: day.snapshot || s.stock
            .filter((i) => ["Bar", "Butcher"].includes(i.store))
            .map(({ id, q, cost, store, name, unit }) => ({
              id,
              q,
              cost,
              store,
              name,
              unit,
            })),
        });
        if(s.sales.some(x=>x.date===d&&x.mealInfo&&x.state!=="Cancelled"))alert(["F&B"],"Review employee allowances")
        alert(
          ["F&B", "Admin"],
          "Day ready for audit",
        );
        break;
      }
    }
    record(op);
    return op;
  }

  check(day.status !== "Submitted" || op === "confirm" || stockOp, "Handover pending");
  const picture = (src, required = false) => receiptPhoto(src,required,check);
  const reviewable = ["Closed", "Review"].includes(day.status)||stockOp&&!!day.closed;
  if (op === "waste" || op === "count") {
    const store = reportStore;
    check(rights(u,s)[store] === "write", "Inventory write permission required");
    const items = (day.snapshot || s.stock).filter((i) => i.store === store);
    if (op === "count") {
      const previous = o.reports.filter(
        (r) => r.batch && r.batch === (store==="Bar"?day.barCount:day.count) && r.store === store && r.date === d,
      );
      check(
        !previous.length ||
          previous.some((r) => ["Rejected", "Recount"].includes(r.status)),
        "Count already submitted",
      );
      check(
        items.length &&
          items.length === c.rows?.length &&
          !o.reports.some(
            (r) => r.date === d && r.store === store && r.status === "Pending",
          ),
        "Review existing count or submit every item",
      );
      for (const i of items) {
        const r = c.rows.find((x) => +x.id === i.id);
        check(r, "Missing count");
        const prior = previous.find(
          (a) => a.stock === i.id && a.status === "Approved",
        );
        if (prior) {
          check(
            Math.round(+r.qty * 1000) === prior.actual,
            "Keep approved values for " + i.name,
          );
          continue;
        }
        const actual = String(r.qty) === "0" ? 0 : (qtyFor ? qtyFor(i, r.qty) : qty(r.qty)),
          diff = actual - i.q;
        check(
          !diff || String(r.reason || "").trim(),
          "Explain stock difference",
        );
        add(o.reports, {
          store,
          time,
          stock: i.id,
          name: i.name,
          unit: i.unit,
          expected: i.q,
          actual,
          diff,
          reason: r.reason,
          cost: i.cost,
          status: "Pending",
          batch: c.key,
        });
      }
      if(store==="Bar")day.barCount=c.key;else day.count = c.key;
    } else {
      const i = find(items, c.id);
      add(o.reports, {
        store,
        time,
        stock: i.id,
        name: i.name,
        unit: i.unit,
        expected: i.q,
        diff: -(qtyFor ? qtyFor(i, c.qty) : qty(c.qty)),
        reason: why(),
        notes: c.notes,
        photo: picture(c.photo),
        cost: i.cost,
        status: "Pending",
      });
    }
    delete day.checks[store];
    alert(["F&B", "Admin"], store + " stock submitted");
    return store;
  }
  if (op === "correct") {
    why();
    const x = find(s.sales, c.ids[0]);
    check(
      !day.checks[x.terminal+" cash"] && (x.managedDate || x.date) === d &&
        x.assumed &&
        !x.corrected &&
        x.state === "Settled" &&
        (butcher || role !== "Butcher cashier" || x.terminal === "Butcher"),
      "Invalid assumed payment",
    );
    check(
      verified?.state === "Verified" &&
        verified.provider === c.provider &&
        !s.proofs.some(
          (p) =>
            p.provider === verified.provider ||
            (p.bank === verified.bank && p.ref === verified.ref),
        ),
      "Verified unused PayProof required",
    );
    const amount = money(verified.amount),
      cash = money(c.cash, true),
      bank = x.due - cash,
      tip = amount - bank;
    check(
      bank > 0 && tip >= 0 && amount === money(c.confirmedAmount),
      "Check amount",
    );
    const t = o.shifts.find((t) => t.id === x.shift),
      live = t && !t.end;
    if (live) {
      const p = find(waiters, x.waiter);
      p.cash -= bank;
    }
    const proof = add(s.proofs, {
      ...verified,
      amount,
      state: "Connected",
      sale: x.id,
      sales: [x.id],
      paymentKey: c.key,
    });
    const shortage = t?.end
      ? Math.max(0, -t.diff - (t.appliedShortage || 0))
      : 0;
    const matched = Math.min(bank, shortage);
    if (t?.end) {
      t.correctedReturn = (t.correctedReturn ?? t.expectedReturn) - bank;
      t.appliedShortage = (t.appliedShortage || 0) + matched;
    }
    post("Payment correction #" + x.id, [
      [1050, amount],
      [2020, -tip],
      [5080, -matched],
      [live ? 1030 : 2060, -bank + matched],
    ]);
    record("Correction", {
      sale: x.id,
      waiter: x.waiter,
      previous: x.cash,
      bank,
      tip,
      proof: proof.id,
      liability: live ? 0 : bank - matched,
      matched,
      expectedReturn: t?.correctedReturn,
    });
    Object.assign(x, {
      corrected: true,
      assumed: false,
      cash,
      bank,
      tip,
      proof: proof.id,
      replaced: !live,
    });
    day.checks = Object.fromEntries(
      Object.entries(day.checks).filter(([k]) => !["Sales","Bank","Waiters"].includes(k)),
    );
    return reason;
  }
  if (op === "matches") {
    const store=c.store||"Butcher",batch=store==="Bar"?day.barCount:day.count;
    check(["Bar","Butcher"].includes(store)&&rights(u,s)[store] !== "none" && batch);
    const matches = o.reports.filter(
      (r) =>
        r.batch === batch && r.store===store &&
        r.date === d &&
        !r.diff &&
        r.status === "Pending",
    );
    check(
      matches.length && matches.every((r) => r.actor !== user),
      "Independent review required",
    );
    for (const r of matches)
      Object.assign(r, { status: "Approved", reviewed: time, reviewer: user });
    record("Confirmed matching counts", { batch });
    return d;
  }
  if (op === "review") {
    const r = find(o.reports, c.id);
    check(!r.food,"Review this entry in the butcher audit");
    check(
      r.date === d &&
        r.status === "Pending" &&
        r.actor !== user &&
        (rights(u,s)[r.store] === "write" || (role==="F&B" && rights(u,s)[r.store]==="read")),
      "Independent authorized stock reviewer required",
    );
    check(["Approved", "Rejected", "Recount"].includes(c.status));
    if (c.status === "Approved" && r.diff) {
      const i = find(s.stock, r.stock);
      check(
        i.store === r.store && i.unit === r.unit && i.q + r.diff >= 0,
        "Stock changed. Reconcile current inventory.",
      );
      const value = Math.round((r.diff * r.cost) / 1000);
      post("Stock review Â· " + r.name, [
        [r.store === "Bar" ? 1081 : 1083, value],
        [r.diff < 0 ? 5010 : 5060, -value],
      ]);
      add(s.moves, {
        stockId: i.id,
        item: i.name,
        store: i.store,
        unit: i.unit,
        qty: r.diff,
        type: r.diff < 0 ? "Waste" : "Count adjustment",
        transaction: c.key,
        reference: r.id,
        time,
        before: i.q,
        after: i.q + r.diff,
        reason: r.reason,
      });
      i.q += r.diff;
      if(day.snapshot){const saved=day.snapshot.find(item=>item.id===i.id);if(saved)saved.q+=r.diff}
    } else if (c.status !== "Approved") {
      why();
      alert([], r.name + " Â· " + reason);
      o.alerts.at(-1).person = r.actor;o.alerts.at(-1).forRole=r.requestRole;
    }
    Object.assign(r, {
      status: c.status,
      reviewed: time,
      reviewer: user,
      response: reason,
    });
    delete day.checks[r.store];
    return r.name;
  }
  check(reviewable || op === "confirm", "Close the business day first");
  if (op === "reviewLate") {
    check(permit("dailyAudit"));
    why();
    const r = find(o.late, c.id);
    check(r.original.date === d && !r.resolved);
    Object.assign(r, { resolved: time, reviewer: user, reason });
    check(!day.checks["Main cash"]&&!day.checks["Butcher cash"],"Return receipts before adjusting late vouchers")
    for(const key of ["Sales","Bank","Waiters"])delete day.checks[key];
    record("Late voucher decision", { reference: r.original.key });
    return reason;
  }
  if (op === "resolve") {
    why();
    const t = find(o.shifts, c.id);
    check(t.date === d && t.unverified);
    const actual = money(c.actual, true);
    t.unverified = false;
    t.verifiedBy = user;
    t.verifiedAt = time;
    t.verifiedAmount = actual;
    const diff = actual - t.actual;
    if (diff) {
      const reserve = Math.max(-day.reserved[0][1], diff),
        missing = reserve - diff;
      post("Automatic return difference", [
        [1120, reserve],
        [2060, -missing],
        [5080, -diff],
      ]);
      day.hold += reserve;
      let delta = reserve;
      for (const part of day.reserved) {
        const change = Math.max(-part[1], delta);
        part[1] += change;
        delta -= change;
      }
      day.shortage += missing;
    }
    record("Verified automatic return", { shift: t.id, actual, diff });
    delete day.checks["Main cash"];
    delete day.checks["Butcher cash"];
    return reason;
  }
  if (op === "releaseReceipts") {
    check(
      reviewable &&
        (day.checks["Main cash"] || day.checks["Butcher cash"]),
    );
    why();
    record("Returned cash to drawers for reopening", {
      receipts: [day.checks["Main cash"], day.checks["Butcher cash"]],
    });
    if(day.automaticSales){
      for(const [account,n] of day.reserved)if(n)move(1120,account,n,"Return released drawer cash");
      day.hold=0;day.reserved=[[1010,0],[1020,0]];
    }
    delete day.checks["Main cash"];
    delete day.checks["Butcher cash"];
    return reason;
  }
  if (op === "deliveryConfirm") {
    check(day && ["Closed", "Review"].includes(day.status), "Close the business day first");
    const app = find(s.deliveryApps || [], c.app);
    const rows = require("./delivery").dayRows(s, d).filter((r) => r.id === app.id);
    check(rows.length, "No delivery sales for this app on the selected date");
    day.deliveryChecks ||= {};
    check(!day.deliveryChecks[app.id], "Delivery app already confirmed");
    day.deliveryChecks[app.id] = { time, user, reason: String(c.reason || "").trim().slice(0, 200) };
    const allApps = require("./delivery").dayRows(s, d);
    if (allApps.every((x) => day.deliveryChecks?.[x.id]))
      day.checks["Delivery apps"] = { time, user, reason: "All delivery apps confirmed", auto: true };
    day.status = "Review";
    record("Confirmed delivery app " + app.name, { app: app.id, total: rows[0].total });
    return app.name;
  }
  if (op === "verify" || op === "stock") {
    const key = c.section;
    if (op === "stock") {
      check(!o.reports.some(r=>r.date===d&&r.store===key&&r.actor===user),"Independent stock reviewer required");
      check(
        ["Bar", "Butcher"].includes(key) && rights(u,s)[key] !== "none",
        "Location access required",
      );
      check(
        !o.reports.some(
          (r) => r.date === d && r.store === key && r.status === "Pending",
        ),
        "Review pending reports",
      );
      if(key==="Bar"&&day.dailyV2&&day.snapshot.some(i=>i.store===key))check(day.barCount&&o.reports.filter(r=>r.batch===day.barCount).every(r=>r.status==="Approved"),"Complete Bar count first");
      if (key === "Butcher" && day.snapshot.some((i) => i.store === key))
        check(
          day.count &&
            o.reports
              .filter((r) => r.batch === day.count)
              .every((r) => r.status === "Approved"),
          "Complete Butcher count first",
        );
    } else {
      check(
        ["Sales", "Main cash", "Butcher cash", "Waiters", "Bank","Employee allowances","Delivery apps","PT costs"].includes(key),
      );
      if (key === "PT costs")
        check(require("./pt").hasActivity(s, d), "No PT costs on this date");
      if (key === "Delivery apps") {
        const rows = require("./delivery").dayRows(s, d);
        check(
          rows.every((r) => day.deliveryChecks?.[r.id]),
          "Confirm each delivery app first",
        );
      }
      if (key === "Waiters")
        check(
          !o.shifts.some((t) => t.date === d && (t.unverified||day.automaticSales&&!t.end)),
          "Verify outstanding returns first",
        );
      if (key === "Main cash" || key === "Butcher cash") {
        const account = key === "Main cash" ? 1010 : 1020;
        const amount = money(c.amount, true);
        check(
          !o.shifts.some((t) => t.date === d && t.unverified),
          "Verify automatic waiter returns before accepting cash",
        );
        check(!day.automaticSales || !s.dailyConfig || !s.sales.some(x=>x.terminal===key.split(" ")[0] &&
          x.state!=="Cancelled" && require("./business").saleDate(s.dailyConfig,x)===d),"Accept sales cash in Cashiers");
        check(!(o.cashCollections || []).some(r=>r.businessDay===d && r.terminal===key.split(" ")[0]),"Cash already accepted in Cashiers");
        if(day.automaticSales){
          check(amount<=Math.max(0,balance(account)),"Amount exceeds available drawer cash");
          day.reserved.find(([a])=>a===account)[1]=amount;
          day.hold+=amount;
          if(amount)move(account,1120,amount,"Physical handover to audit");
        }
        const expected = day.reserved.find(([a]) => a === account)[1];
        check(
          amount === expected,
          "Received amount must match the collected cash for this drawer",
        );
        check(!day.checks[key], "Cash already accepted");

        check(
          !o.transfers.some(
            (r) =>
              r.date === d && ["In transit", "Disputed"].includes(r.status),
          ),
          "Resolve transfer first",
        );
        if (day.auto || day.diff.some(Boolean)) why();
        if(key==="Main cash"&&day.shortage){check(!pending().length,"Finish payment reconciliation");daily.request(s,day,alert)}
      }
    }
    if(key.endsWith(" cash")){
      day.owner=user
      const n=money(c.amount,true)
      if(n)move(1120,1140,n,"Accepted "+key+" Â· "+user)
      record("Cash accepted",{counter:key.split(" ")[0],amount:n,owner:user,cashier:day.closedBy})
      alert([key.split(" ")[0]+" cashier"],key+" accepted by "+user)
    }
    day.checks[key] = {
      time,
      user,
      reason,
      ...(key.endsWith(" cash") ? { amount: money(c.amount, true) } : {}),
    };
    if(!stockOp)day.status = "Review";
    daily.finalize(s,day)
    record("Verified " + key, { amount: day.checks[key].amount });
    return key;
  }
  if (op === "submit") {
    check(!o.auditLosses?.some(x=>x.businessDay===d && require("./station-audit").unresolved(x)),"Resolve audit shortages before closing");
    const invoices = s.sales.filter(
      (x) => require("./business").saleDate(s.dailyConfig,x) === d && x.state !== "Cancelled",
    );
    check(
      invoices.every((x) => x.special?.status!=="Pending"&&(x.tender==="delivery"||x.state !== "Pending" && (x.dailyVersion===1||x.cash + x.bank === x.due))),
      "Payments do not reconcile",
    );
    check(
      !o.late.some((r) => r.original.date === d && !r.resolved),
      "Review late receipts first",
    );
    check(
      auditBoard.submitReady(s, day),
      "Complete audit checklist (including delivery apps and PT costs when present)",
    );
    check(Array.isArray(c.parts), "Enter the handover parts");
    const parts = c.parts.map((p) => {
      const amount = money(p.amount),
        bank = p.method === "Bank";
      check(
        bank
          ? s.bankAccounts.some(
              (a) => a.id === +p.account && a.active !== false,
            )
          : s.users.some(
              (a) =>
                a.active &&
                (a.roles || [a.role]).includes("Admin") &&
                a.user === p.admin &&
                a.user !== user,
            ),
        "Select destination",
      );
      check(String(p.ref || "").trim(), "Reference required");
      return {
        amount,
        bank,
        account: bank ? +p.account : null,
        admin: bank ? null : p.admin,
        ref: p.ref,
        photo: picture(p.photo, bank),
      };
    });
    check(sum(parts, "amount") === day.hold, "Handover must equal cash held");
    check(new Set(parts.filter(p=>!p.bank).map(p=>p.admin)).size<=1,"Choose one receiving Admin")
    const refs=parts.filter(p=>p.bank).map(p=>p.account+"-"+p.ref.trim().toUpperCase())
    check(new Set(refs).size===refs.length&&!o.handovers.some(h=>h.status!=="Disputed"&&h.parts.some(p=>p.bank&&refs.includes(p.account+"-"+p.ref.trim().toUpperCase()))),"Bank reference already submitted")
    if (day.hold) move(1140, 1130, day.hold, "Revenue dispatched");
    record("Revenue dispatched",{amount:day.hold,owner:user})
    day.handover = add(o.handovers, {
      time,
      parts,
      amount: day.hold,
      status: "Submitted",
      notes: c.notes,
    }).id;
    day.status = "Submitted";
    alert(["Admin"], "Confirm revenue handover");
    return d;
  }
  if (op === "confirm") {
    check(
      !o.late.some((r) => r.original.date === d && !r.resolved) || c.dispute,
      "Review new offline entries before confirmation",
    );
    const h = find(o.handovers, day.handover);
    check(
      admin &&
        day.status === "Submitted" &&
        h.actor !== user &&
        h.parts.every((p) => p.bank || p.admin === user),
      "Independent receiving Admin required",
    );
    if (c.dispute) {
      why();
      if (h.amount) move(1130, 1140, h.amount, "Disputed handover");
      day.status = "Review";
      alert(["F&B"], "Disputed handover");
    } else {
      for (const p of h.parts)
        move(1130, p.bank ? 1040 : 1000, p.amount, "Confirmed Â· " + p.ref);
      day.status = "Audited";
      day.confirmed = time;
      day.admin = user;
      daily.finalize(s,day);
      alert(["F&B", "Admin"], "Financial audit confirmed");
    }
    record(c.dispute?"Handover disputed":"Handover confirmed",{amount:h.amount,owner:h.actor})
    Object.assign(h, {
      status: c.dispute ? "Disputed" : "Confirmed",
      receiver: user,
      received: time,
      reason,
    });
    return day.status;
  }
  throw Error("Unknown operation");
}
function view(s, u, access) {
  if (s.opsReplica) return s.opsReplica;
  const role = u.role,
    o = s.ops,
    admin = role === "Admin",
    audit = admin || access.actions.includes("dailyAudit"),
    customRole = !grants[role] && role !== "Admin",
    main = role === "Main cashier" || (customRole && (access.actions.includes("dayOps") || access.actions.includes("shiftOps") || access.actions.includes("receiveCash"))),
    butcher = role === "Butcher cashier" || (customRole && (access.actions.includes("dispatchCash") || access.actions.includes("submitCount")));
  if (!admin && !Object.keys(defs).some((a) => access.actions.includes(a))) return;
  const today=require("./business").dateAt(Date.now(),s.dailyConfig?.cutoff),hidden=new Set(o.days.filter(d=>daily.complete(d)).map(d=>d.date));
  for(const a of o.archives||[])if(a.status==="Audited")hidden.add(a.date)
  const working = audit || main ? require("./business").workingDays(s,today) : new Map();
  const funds = audit || main ? mainMoney(s, today,working) : null;
  const auditorLike = role === "F&B" || (customRole && access.actions.includes("dailyAudit"));
  const visible=d=>!auditorLike||d===today||!hidden.has(d)
  const g = rights(u,s),
    allowed = (store) =>
      g[store] !== "none" &&
      (audit ||
        (butcher && store === "Butcher") ||
        (role === "Bar" && store === "Bar"));
  const balances = [1010, 1020, 1120, 1130].map((a) =>
    s.journals
      .filter((j) => j.state === "Posted" && activeDrawerEntry(s, a, j))
      .flatMap((j) => j.lines)
      .reduce((n, [id, v]) => n + (+id === a ? v : 0), 0),
  );
  const stock = s.stock
    .filter((i) => allowed(i.store))
    .map(({ id, name, store, unit, q, cost }) => ({
      id,
      name,
      store,
      unit,
      q,
      cost: g.cost ? cost : undefined,
    }));
  return {
    auditDays: audit || (main && role !== "Main cashier") ? auditBoard.days(s, today) : undefined,
    funding:audit||main?o.funding||[]:undefined,
    invoiceCatalog:audit?s.products.map(({id,name})=>({id,name})):undefined,
    invoiceDays:audit?Object.fromEntries([...new Set([today,...o.days.map(a=>a.date),...s.sales.map(x=>require("./business").saleDate(s.dailyConfig,x))])].filter(visible).map(d=>[d,daily.project(s,d)])):undefined,
    deliveryDays:audit?Object.fromEntries([...new Set([today,...o.days.map(a=>a.date),...s.sales.map(x=>require("./business").saleDate(s.dailyConfig,x))])].filter(visible).map(d=>[d,require("./delivery").dayRows(s,d)])):undefined,
    settings: audit || main ? o.settings : undefined,
    differences:o.differences.filter(x=>audit||role===x.counter+" cashier"),
    ...(audit?{custody:o.days.filter(a=>admin||a.owner===u.user).map(a=>({date:a.date,owner:a.owner,held:custody.held(a),transit:a.status==="Submitted"?a.hold:0,disputed:o.handovers.find(h=>h.id===a.handover)?.status==="Disputed"})),auditors:admin?s.users.filter(x=>x.active&&(x.roles||[x.role]).includes("F&B")).map(x=>x.user):[]}:{}),
    workingCash: audit || main ? funds?.funded ?? o.workingCash : undefined,
    availableFloat: funds ? Math.max(0,funds.working) : undefined,
    mainDrawer: funds?.available,
    mainBeforeReservations: funds?.drawer,
    ...(role==="Butcher cashier" && s.dailyConfig && !s.opsReplica?
      {butcherAvailable:Math.min(Math.max(0,balances[1]),require("./cashier-audit").butcherAvailable(s,today))}:{}),
    historical: audit
      ? [...new Set([...s.closed, ...s.sales.map((x) => x.date)])]
          .filter((date) => visible(date)&&!o.days.some((a) => a.date === date))
          .map((date) => {
            const close = s.cashClosings?.findLast(
              (x) => x.date === date && !x.reopened,
            );
            return {
              date,
              legacy: true,
              status: "Unaudited",
              checks: {},
              cashierClosed: s.closed.includes(date),
              main: close?.holders.Main,
              countedButcher: close?.holders.Butcher,
              ...o.archives?.find((a) => a.date === date),
            };
          })
      : [],
    alerts: (o.alerts || [])
      .filter((a) => a.who.includes(role) || a.person === u.user&&(!a.forRole||a.forRole===role))
      .map(({ id, text, date, read }) => ({
        id,
        text,
        date,
        read: Array.isArray(read) ? read.includes(u.user)||read.includes(u.user+"|"+role) : !!read,
      })),
    days: o.days.filter(a=>visible(a.date)).map(({ snapshot, history, ...x }) =>
      audit || main
        ? {
            ...x,complete:!!daily.complete(x),
            ...(working.has(x.date)?{workingCash:working.get(x.date).total}:{}),
            snapshot: snapshot
              ?.filter((i) => allowed(i.store))
              .map((i) => ({ ...i, cost: g.cost ? i.cost : undefined })),
          }
        : {
            date: x.date,
            status: x.status,
            butcher: butcher ? x.butcher : undefined,checks:x.checks,closed:x.closed,snapshot:snapshot?.filter(i=>allowed(i.store)).map(({cost,...i})=>i),
          },
    ),
    rights: { Bar: g.Bar, Butcher: g.Butcher },
    stock,
    moves: s.moves.filter((m) => allowed(m.store)),
    reports: o.reports
      .filter((r) => visible(r.date)&&allowed(r.store) && (audit || r.actor === u.user))
      .map((r) => ({ ...r, cost: g.cost ? r.cost : undefined })),
    ...(audit || main || butcher
      ? {
          butcherDrawerSince: o.butcherDrawerSince,
          balances: butcher ? [null, balances[1]] : balances,
          transfers: o.transfers,
          shifts: o.shifts.map((t) =>
            butcher
              ? { id: t.id, waiter: t.waiter, end: t.end, date: t.date }
              : position(s, t),
          ),
          drawer: s.journals
            .filter((j) => j.state === "Posted")
            .flatMap((j) =>
              j.lines
                .filter(([a]) => (a === 1020 && activeDrawerEntry(s, a, j)) || (!butcher && a === 1010))
                .map(([account, amount]) => ({
                  account,
                  amount,
                  date: j.date,
                  actor: j.actor,
                  memo: j.memo,
                  id: j.id,
                })),
            ),
          vouchers: s.sales
            .map(x=>({...x,date:require("./business").saleDate(s.dailyConfig,x)}))
            .filter((x) => visible(x.date)&&(audit||(x.terminal+" cashier"===role&&(x.date===today||x.state==="Pending"||o.days.some(a=>a.date===x.date&&a.status==="Open")))))
            .map(
              ({
                id,
                date,
                managedDate,
                terminal,
                name,
                waiter,
                shift,
                due,
                cash,
                bank,
                tip,
                state,
                table,
                assumed,
                proof,
                refundedAmount,
                covered,total,special,invoice,
                discount,
                replaced,
                time, code, lines, tax, tender, mode, paymentKey, declaredBank, refundedTax, priceVariance, mealInfo,
              }) => ({
                id,
                date,
                managedDate,
                terminal,
                name,
                waiter,
                shift,
                due,
                cash,
                bank,
                tip,
                state,
                table,
                assumed,
                proof,
                refundedAmount,
                covered,total,special,invoice,
                discount,
                replaced,
                time, code, tax, tender, mode, paymentKey, declaredBank, refundedTax, priceVariance, mealInfo: !!mealInfo,
                lines: (lines || []).map(({ product, name, n, price, amount, covered, discount, unit }) => ({ product, name, n, price, amount, covered, discount, unit })),
              }),
            ),
        }
      : {}),
    ...(audit || main
      ? {
          waiters: s.people
            .filter((p) => p.role === "Waiter" && p.active)
            .map(({ id, name, code, cash }) => ({ id, name, code, cash })),
          events: o.events,
          cashEvents: s.cashEvents,
        }
      : {}),
    ...(audit
      ? {
          late: o.late,
          handovers: o.handovers.map(h=>admin||h.actor===u.user?h:{...h,parts:h.parts.map(({photo,...rest})=>rest)}),
          admins: s.users
            .filter((a) => a.active && (a.roles || [a.role]).includes("Admin"))
            .map((a) => a.user),
          banks: s.bankAccounts
            .filter((a) => a.active !== false)
            .map((a) => [a.id, a.name]),
        }
      : {}),
  };
}
module.exports = { receiptPhoto, init, guard, apply, view, active, extensions, defs, notify };
