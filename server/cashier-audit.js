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
      staff:new Map(), matched:0, count:0, latest:0, unpaid:0, recordedBank:0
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
    if(x.state==="Pending"){
      row.unsettled=true;
      row.unpaid+=Math.max(0,x.due-(x.cash||0)-(x.bank||0));
    }
    if(!x.dailyVersion && !cfg[x.terminal])row.recordedBank+=x.bank||0;
  }
  for(const recovery of s.damageRecoveries||[]){
    if(recovery.route!=="cash" || recovery.date<cfg.since)continue;
    const row=get(recovery.date,"Main");
    row.damageCash=(row.damageCash||0)+recovery.amount;
    (row.damageLines ||= []).push(recovery);
  }
  for(const recovery of s.shortageRecoveries||[]){
    if(recovery.route!=="cash" || recovery.date<cfg.since)continue;
    const row=get(recovery.date,"Main");
    row.shortageCash=(row.shortageCash||0)+recovery.amount;
    (row.shortageLines ||= []).push(recovery);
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
  const movements=business.counterTransfers(s);
  const working=business.workingDays(s,today);
  for(const date of movements.keys())if(date>=cfg.since)get(date,"Main");
  for (const receipt of ops.cashCollections || []) {
    const row = get(receipt.businessDay,receipt.terminal);
    row.received += receipt.amount;
    row.acceptedBy = receipt.actor;
    row.lastId = receipt.id;
    row.confirmedDeficit=receipt.deficit;
  }
  for (const {date} of [...groups.values()])
    for (const terminal of counters) get(date,terminal);
  for (const r of ops.auditLosses || []) {
    const row=get(r.businessDay,r.kind==="cash"?r.location:"Main");
    if (["Pending","Penalty required","Cash pending"].includes(r.status)) {
      if (r.kind==="cash") row.lossPending=true;
      else for (const terminal of counters) get(r.businessDay,terminal).stockPending=true;
      if (r.status==="Cash pending") row.cashPending=true;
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
    const movement=movements.get(date);
    row.sent=movement?.[terminal].sent||0;
    row.incoming=movement?.[terminal].incoming||0;
    row.adjusted=row.transfers==null?null:row.transfers-row.matched+row.sent-row.incoming;
    if(terminal==="Main" && working.has(date)){
      const {opening,total,closing}=working.get(date);
      row.working={opening,total,closing};
    }
    row.mapped = !!mapped;
    row.synced = verified ? feed.synced : null;
    row.net = row.transfers == null ? null :
      row.sales + (row.damageCash||0) + (row.shortageCash||0) - row.pending - row.unpaid - row.recordedBank - row.adjusted - row.refunds - (row.shortage||0);
    row.remaining = row.net == null ? null : row.net - row.received;
    if(terminal==="Butcher" && row.remaining<0){
      row.difference=-row.remaining;
      row.remaining=0;
    }
    row.deficit=terminal==="Main" && row.remaining<0 && !row.received;
    row.audited = !!legacy || (!row.difference && !!row.lastId && (row.remaining===0 ||
      (row.deficit && row.confirmedDeficit===row.remaining)) && !row.pending && !row.unsettled);
    if(movement?.pending || row.pending)row.audited=false;
    if(row.audited && row.deficit)row.remaining=0;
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
      movement?.pending ? "Resolve cash transfer" :
      row.lossPending ? row.cashPending ? "Awaiting cash payment" : "Awaiting shortage decision" :
      row.pending ? "Awaiting discount approval" :
      row.unsettled ? "Awaiting cashier payment" :
      row.deliveryReview ? "Awaiting delivery review" :
      mapped && (!verified || feed.synced < row.latest ||
        (date === today && Date.now() - feed.synced > 60000)) ? "Refresh PayProof" :
      row.difference || (row.remaining < 0 && !row.deficit) ? "Review cash difference" : "";
    return row;
  }).sort((a,b)=>b.date.localeCompare(a.date) || counters.indexOf(a.terminal)-counters.indexOf(b.terminal));
}

function butcherAvailable(s,date){
  const row=positions(s,date).find(r=>r.date===date && r.terminal==="Butcher");
  const reserved=sum(s.ops.transfers.filter(t=>t.from==="Butcher" && t.status==="Pending"),"amount");
  return Math.max(0,(row?.remaining||0)-reserved);
}

// Account 1140 belongs to the team. Actors identify who posted each entry.
function wallet(s) {
  const received = sum(s.ops.cashCollections || [],"amount");
  const deposits = s.ops.walletDeposits || [];
  const balance = received - sum(deposits.filter(x=>x.status==="Approved"),"amount");
  const pending = sum(deposits.filter(x=>x.status==="Pending"),"amount");
  return {actor:"F&B", balance, pending, available:balance-pending};
}

function teamDeposit(row,user) {
  if(row.actor===user) return row;
  const {photo,ref,reason,...entry}=row;
  return entry;
}

function project(s,u,today) {
  const admin = u.role==="Admin";
  const shared = admin || ["F&B","Finance & Accounting"].includes(u.role);
  const receipts = shared ? [...(s.ops.cashCollections || [])].reverse() : [];
  const deposits = shared ? (s.ops.walletDeposits || []).map(({photo,...row})=>
    admin ? row : teamDeposit(row,u.user)).reverse() : [];
  const funds=business.mainMoney(s,today);
  const waiterCash=s.people.filter(p=>p.role==="Waiter" && p.cash>0).map(p=>({name:p.name,amount:p.cash}));
  return {
    ...(admin?{waiterCash}:{}),
    rows:positions(s,today), wallets:shared ? [wallet(s)] : [], receipts, deposits,
    working:funds?.working ?? -sum(waiterCash,"amount"),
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
      check(wallet(s).balance >= row.amount,"Insufficient Finance & Accounting balance");
      if(row.destination==="Admin")
        row.journal=journal("F&B cash handed to Admin #"+row.id,[[1140,-row.amount],[1000,row.amount]]).id;
      else row.journal = journal("Finance & Accounting deposit · "+row.bank+" · "+row.ref,
        [[1140,-row.amount],[1040,row.amount]],{bankAccount:row.account}).id;
    }
    Object.assign(row,{status:c.decision,reason,reviewedAt:time,reviewer:u.user,reviewDate:d});
    return "Finance & Accounting deposit #"+row.id+" "+c.decision;
  }
  check(["Finance & Accounting","F&B"].includes(u.role),"Finance & Accounting required");
  if (c.op==="acceptCounter") {
    const row = positions(s,d).find(x=>x.date===c.businessDay && x.terminal===c.terminal);
    check(row && !row.block,row?.block || "Choose a cashier day");
    const amount = money(c.amount,true);
    if(row.deficit)check(c.deficit===row.remaining,"Deficit changed. Review the counter again");
    check(amount===Math.max(0,row.remaining) && (c.lastId || 0)===(row.lastId || 0),"Cash changed. Review the counter again");
    const account = row.terminal==="Main" ? 1010 : 1020;
    const drawer = account===1010 ? business.mainMoney(s,d) : null;
    const working = Math.max(0,drawer?.working || 0);
    const memo = "Cashier audit · "+row.date+" · "+row.terminal;
    const entry = amount ? journal(memo,[[account,-amount],[1140,amount]]) : null;
    add(receipts,{businessDay:row.date,terminal:row.terminal,amount,time,staff:row.staff,
      deficit:row.deficit?row.remaining:undefined,sent:row.sent,incoming:row.incoming,adjusted:row.adjusted,
      sales:row.sales,transfers:row.transfers,delivery:row.delivery,matched:row.matched,
      refunds:row.refunds,damageCash:row.damageCash||0,shortage:row.shortage||0,working,journal:entry?.id});
    notify(o,[row.terminal+" cashier","Admin"],memo+" accepted by "+u.user,d);
    return memo;
  }
  check(["depositWallet","fundMain","sendAdmin"].includes(c.op),"Unknown wallet operation");
  const amount = money(c.amount);
  check(amount<=wallet(s).available,"Amount exceeds unreserved Finance & Accounting balance");
  if(c.op==="fundMain"){
    const day=o.days.find(x=>x.date===d);
    check(day?.automaticSales && day.status==="Open","Choose an open business day");
    const entry=journal("F&B funding Main working cash",[[1140,-amount],[1010,amount]]);
    o.workingCash=(o.workingCash??day.workingCash??0)+amount;
    day.workingCash=o.workingCash;
    add(o.events,{kind:"F&B working cash",from:1140,to:1010,amount,time,journal:entry.id});
    add(deposits,{destination:"Main",amount,bank:"Main working cash",ref:"Journal #"+entry.id,
      status:"Approved",requestedAt:time,reviewedAt:time,journal:entry.id});
    return "Working cash funded from F&B";
  }
  if(c.op==="sendAdmin"){
    const note=String(c.note||"").trim();
    check(note && note.length<=250,"Enter a note up to 250 characters");
    const row=add(deposits,{destination:"Admin",amount,bank:"Admin",ref:note,
      photo:receiptPhoto(c.photo,true,check),status:"Pending",requestedAt:time});
    notify(o,["Admin"],"F&B transfer to Admin #"+row.id+" · "+u.user,d);
    return "F&B transfer to Admin #"+row.id;
  }
  const account = find(s.bankAccounts,c.account);
  check(account.active!==false,"Choose an active company bank account");
  const ref = String(c.ref||"").trim().toUpperCase();
  check(ref && ref.length<=100,"Enter the bank receipt reference");
  const duplicate = x=>x.account===account.id && x.ref.trim().toUpperCase()===ref;
  check(!deposits.some(x=>x.status!=="Rejected" && duplicate(x)) &&
    !o.handovers.some(x=>x.status!=="Disputed" && x.parts.some(p=>p.bank && duplicate(p))),"Bank reference already submitted");
  const row = add(deposits,{amount,account:account.id,bank:bankLabel(account),ref,
    photo:receiptPhoto(c.photo,true,check),status:"Pending",requestedAt:time});
  notify(o,["Admin"],"Finance & Accounting bank deposit #"+row.id+" · "+u.user,d);
  return "Finance & Accounting deposit #"+row.id;
}
module.exports = {project,apply,positions,butcherAvailable,teamDeposit};
