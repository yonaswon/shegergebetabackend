const business = require("./business");
const { notify, receiptPhoto } = require("./operations");
const sum = (rows, key) => rows.reduce((n, x) => n + (x[key] || 0), 0);
const counters = ["Main", "Butcher"];

// PayProof identifies a counter. Do not allocate the same feed to each login.
function positions(s, today) {
  const cfg = s.dailyConfig, ops = s.ops;
  const groups = new Map(), byId = new Map();
  function get(date, terminal) {
    const key = date + "/" + terminal;
    if (!groups.has(key)) groups.set(key, {
      date, terminal, sales:0, delivery:0, pending:0, refunds:0, received:0,
      staff:new Map(), matched:0, count:0, latest:0
    });
    return groups.get(key);
  }
  for (const terminal of counters) get(today, terminal);
  for (const x of s.sales) {
    byId.set(x.id,x);
    if (x.state === "Cancelled" || !counters.includes(x.terminal)) continue;
    const date = business.saleDate(cfg,x);
    if (date < cfg.since && !x.dailyVersion) continue;
    const row = get(date,x.terminal);
    row.count++;
    row.latest = Math.max(row.latest,Date.parse(x.time)||0);
    const actor = x.actor || "Unassigned";
    if (!row.staff.has(actor)) row.staff.set(actor,{actor,sales:0,delivery:0,pending:0});
    const staff = row.staff.get(actor);
    if (x.deliveryAppId || x.tender === "delivery") {
      row.delivery += x.due;
      staff.delivery += x.due;
      continue;
    }
    const pending = x.special?.status === "Pending" ? x.special.amount : 0;
    row.pending += pending;
    staff.pending += pending;
    row.sales += x.due + pending;
    staff.sales += x.due + pending;
    if (x.state === "Pending") row.unsettled = true;
  }
  for (const r of s.returns || []) {
    const x = byId.get(r.sale);
    if (!r.refundedAt || !x || x.deliveryAppId || x.state === "Cancelled") continue;
    const date = business.businessDate(cfg,Date.parse(r.refundedAt));
    if (date >= cfg.since) get(date,x.terminal).refunds += r.refundAmount ?? r.amount ?? 0;
  }
  for (const link of s.deliveryLinks || []) {
    if (link.status === "Rejected") continue;
    const row = get(link.paidDate,"Main");
    row.matched += link.amount;
    if (link.status !== "Confirmed") row.deliveryReview = true;
  }
  for (const [date, feed] of Object.entries(s.transferFeed || {}))
    for (const terminal of counters) if (feed[terminal]?.rows.length) get(date,terminal);
  for (const receipt of ops.cashCollections || []) {
    const row = get(receipt.businessDay,receipt.terminal);
    row.received += receipt.amount;
    row.acceptedBy = receipt.actor;
    row.lastId = receipt.id;
  }
  for (const {date} of [...groups.values()])
    for (const terminal of counters) get(date,terminal);
  for (const r of ops.auditLosses || []) {
    const row=get(r.businessDay,r.kind==="cash"?r.location:"Main");
    if (["Pending","Penalty required"].includes(r.status)) {
      if (r.kind==="cash") row.lossPending=true;
      else for (const terminal of counters) get(r.businessDay,terminal).stockPending=true;
    } else if (r.kind==="cash") row.shortage=(row.shortage||0)+r.amount;
  }
  const days = new Map(ops.days.map(day=>[day.date,day]));
  return [...groups.values()].map(row => {
    const {date,terminal} = row;
    row.staff = [...row.staff.values()];
    const day = days.get(date);
    const legacy = day?.checks?.[terminal+" cash"];
    const feed = s.transferFeed?.[date]?.[terminal];
    const mapped = cfg[terminal];
    const verified = feed?.synced && feed.id === mapped && !feed.failed;
    row.transfers = mapped ? (verified ? sum(feed.rows,"amount") : null) : 0;
    row.mapped = !!mapped;
    row.synced = verified ? feed.synced : null;
    row.net = row.transfers == null ? null :
      row.sales - row.pending - row.transfers + row.matched - row.refunds - (row.shortage||0);
    row.remaining = row.net == null ? null : row.net - row.received;
    row.audited = !!legacy || (!!row.lastId && row.remaining === 0 && !row.pending && !row.unsettled);
    if (legacy) {
      row.acceptedBy = legacy.user;
      row.received = legacy.amount;
      row.remaining = 0;
    }
    row.block = row.audited ? "Audited" :
      date > today ? "Future business day" :
      day && !day.automaticSales ? "Use the original audit" :
      day?.assignment || ops.differences.some(x=>x.date===date && x.counter===terminal && !x.resolved) ? "Resolve custody review" :
      ops.late.some(x=>x.original?.date===date && x.original?.terminal===terminal && !x.resolved) ? "Review late vouchers" :
      ops.transfers.some(x=>x.date===date && ["Disputed","In transit"].includes(x.status)) ? "Resolve cash transfer" :
      !row.count && !row.refunds && !row.transfers && !row.lastId ? "No sales" :
      row.lossPending ? "Awaiting shortage decision" :
      row.pending ? "Awaiting discount approval" :
      row.unsettled ? "Awaiting cashier payment" :
      row.deliveryReview ? "Awaiting delivery review" :
      mapped && (!verified || feed.synced < row.latest ||
        (date === today && Date.now() - feed.synced > 60000)) ? "Refresh PayProof" :
      row.remaining < 0 ? "Review cash difference" : "";
    return row;
  }).sort((a,b)=>b.date.localeCompare(a.date) || counters.indexOf(a.terminal)-counters.indexOf(b.terminal));
}

function wallet(s, actor) {
  const received = sum((s.ops.cashCollections || []).filter(x=>x.actor===actor),"amount");
  const deposits = (s.ops.walletDeposits || []).filter(x=>x.actor===actor);
  const balance = received - sum(deposits.filter(x=>x.status==="Approved"),"amount");
  const pending = sum(deposits.filter(x=>x.status==="Pending"),"amount");
  return {actor, balance, pending, available:balance-pending};
}

function project(s,u,today) {
  const admin = u.role==="Admin";
  const visible = x=>admin || x.actor===u.user;
  const receipts = (s.ops.cashCollections || []).filter(visible).reverse();
  const deposits = (s.ops.walletDeposits || []).filter(visible).map(({photo,...row})=>row).reverse();
  const actors = admin ? [...new Set(receipts.map(r=>r.actor))] : [u.user];
  return {
    rows:positions(s,today), wallets:actors.map(actor=>wallet(s,actor)), receipts, deposits,
    working:business.mainMoney(s,today)?.working ?? 0,
    banks:admin ? [] : s.bankAccounts.filter(a=>a.active!==false).map(a=>[a.id,bankLabel(a)])
  };
}
const bankLabel = a => a.name+" · "+a.bank+" · "+a.last4;

function apply({s,c,d,u,admin,check,find,add,journal,balance,money,canAct}) {
  const o = s.ops, time = new Date().toISOString();
  const receipts = o.cashCollections ??= [], deposits = o.walletDeposits ??= [];
  if (c.op === "reviewDeposit") {
    check(admin,"Administrator required");
    const row = find(deposits,c.id);
    check(row.status==="Pending" && row.actor!==u.user,"Another user must review a pending deposit");
    const reason = String(c.reason||"").trim().slice(0,200);
    check(c.decision==="Approved" || (c.decision==="Rejected" && reason),"Choose a decision and explain any rejection");
    if (c.decision==="Approved") {
      check(wallet(s,row.actor).balance >= row.amount,"Insufficient auditor balance");
      row.journal = journal("Auditor deposit · "+row.bank+" · "+row.ref,
        [[1140,-row.amount],[1040,row.amount]],{bankAccount:row.account}).id;
    }
    Object.assign(row,{status:c.decision,reason,reviewedAt:time,reviewer:u.user,reviewDate:d});
    return "Auditor deposit #"+row.id+" "+c.decision;
  }
  check(u.role==="Auditor" && canAct("dailyAudit"),"Auditor required");
  if (c.op==="acceptCounter") {
    const row = positions(s,d).find(x=>x.date===c.businessDay && x.terminal===c.terminal);
    check(row && !row.block,row?.block || "Choose a cashier day");
    const amount = money(c.amount,true);
    check(amount===row.remaining && (c.lastId || 0)===(row.lastId || 0),"Cash changed. Review the counter again");
    const account = row.terminal==="Main" ? 1010 : 1020;
    const drawer = account===1010 ? business.mainMoney(s,d) : null;
    const working = drawer?.working || 0;
    const reserved = sum(o.transfers.filter(t=>t.from===row.terminal && t.status==="Pending"),"amount");
    check(!amount || balance(account)-working-reserved >= amount,"Not enough drawer cash after retaining working money");
    const memo = "Cashier audit · "+row.date+" · "+row.terminal;
    const entry = amount ? journal(memo,[[account,-amount],[1140,amount]]) : null;
    add(receipts,{businessDay:row.date,terminal:row.terminal,amount,time,staff:row.staff,
      sales:row.sales,transfers:row.transfers,delivery:row.delivery,matched:row.matched,
      refunds:row.refunds,shortage:row.shortage||0,working,journal:entry?.id});
    notify(o,[row.terminal+" cashier","Admin"],memo+" accepted by "+u.user,d);
    return memo;
  }
  check(c.op==="depositWallet","Unknown wallet operation");
  const amount = money(c.amount);
  check(amount<=wallet(s,u.user).available,"Amount exceeds unreserved auditor balance");
  const account = find(s.bankAccounts,c.account);
  check(account.active!==false,"Choose an active company bank account");
  const ref = String(c.ref||"").trim().toUpperCase();
  check(ref && ref.length<=100,"Enter the bank receipt reference");
  const duplicate = x=>x.account===account.id && x.ref.trim().toUpperCase()===ref;
  check(!deposits.some(x=>x.status!=="Rejected" && duplicate(x)) &&
    !o.handovers.some(x=>x.status!=="Disputed" && x.parts.some(p=>p.bank && duplicate(p))),"Bank reference already submitted");
  const row = add(deposits,{amount,account:account.id,bank:bankLabel(account),ref,
    photo:receiptPhoto(c.photo,true,check),status:"Pending",requestedAt:time});
  notify(o,["Admin"],"Auditor bank deposit #"+row.id+" · "+u.user,d);
  return "Auditor deposit #"+row.id;
}
module.exports = {project,apply,positions};
