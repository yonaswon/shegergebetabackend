const {locationsOf} = require("./inventory");
const {saleDate} = require("./business");
const fifo = require("./fifo");
const {positions} = require("./cashier-audit");
const {notify} = require("./operations");
const unresolved = r => ["Pending","Penalty required","Cash pending"].includes(r.status);
const losses = s => s.ops.auditLosses || [];
const matching = (s,date,kind,location) => losses(s).filter(r =>
  r.businessDay===date && r.kind===kind && r.location===location);

// Latest stock audit that still describes the store: no movement for the store
// happened on or before the audit day after the audit was taken.
function validClosing(s,store,day,before=false){
  const audits=(s.ops?.stockAudits||[]).filter(a=>a.store===store && a.businessDay &&
    (!day || (before ? a.businessDay<day : a.businessDay<=day)));
  const valid=audits.filter(a=>{
    const moves=(s.moves||[]).filter(m=>m.store===store);
    if(a.lastMove!==undefined&&a.lastMove!==null)
      return !moves.some(m=>m.date<=a.businessDay && (m.id||0)>(a.lastMove||0));
    // Older audits without lastMove compare same-day movement time only.
    if(!a.time)return true;
    return !moves.some(m=>m.date===a.businessDay && m.time && String(m.time)>String(a.time));
  });
  return valid.sort((a,b)=>String(b.businessDay).localeCompare(String(a.businessDay)) || (b.id||0)-(a.id||0))[0] || null;
}

function ledger(s,date,store) {
  const approved = validClosing(s,store,date,true);
  const materialDefs = new Map((s.materials || []).map((m) => [m.materialId, m]));
  const rows = new Map(s.stock.filter(x=>x.store===store).map(x=>[x.id,{
    id:x.id, materialId:x.materialId, name:x.name, unit:x.unit,
    materialCategory:x.materialCategory ?? materialDefs.get(x.materialId)?.materialCategory ?? null,
    previous:approved?.balances[x.id] ?? null, closing:x.q, incoming:0, outgoing:0,
    transfers:0, sold:0, moves:[], prices:[]
  }]));
  const sales=new Map(s.sales.map(x=>[x.id,saleDate(s.dailyConfig,x)]));
  for (const m of s.moves) {
    const row = rows.get(m.stockId);
    if (!row || m.store!==store) continue;
    const movementDay=m.type==="Sale" ? sales.get(+m.reference) || m.date : m.date;
    if (movementDay<date) continue;
    if (movementDay>date) { row.closing-=m.qty; continue; }
    if (m.qty>0) row.incoming+=m.qty;
    else row.outgoing-=m.qty;
    const type=m.reason==="Replenishment wastage"?"Waste":m.reason==="Replenishment count"?"Count adjustment":m.type;
    if (type==="Transfer in") row.transfers+=m.qty;
    if (type==="Sale") row.sold-=m.qty;
    row.moves.push({id:m.id,time:m.time,type,qty:m.qty,source:m.source,
      destination:m.destination,reason:m.reason,actor:m.actor,reference:m.reference});
  }
  const materialIds=new Map(s.stock.map(x=>[x.id,x.materialId]));
  const byMaterial=new Map(s.stock.filter(x=>x.store===store && x.materialId).map(x=>[x.materialId,x.id]));
  for (const p of s.products) {
    if (!p.active || !p.price || p.isService) continue;
    for (const [id,units] of p.recipe || []) {
      const row=rows.get(id) || rows.get(byMaterial.get(materialIds.get(id)));
      if (row && units>0 && !row.prices.some(x=>x.product===p.id))
        row.prices.push({product:p.id,name:p.name,price:p.price,units});
    }
  }
  const reviewed=review(s,date,store);
  for(const row of rows.values()){
    row.opening=row.closing-row.incoming+row.outgoing;
    row.onHand=reviewed?.balances?.[row.id]??null;
    row.waste=row.moves.filter(m=>/waste|wastage/i.test(m.type)&&m.qty<0).reduce((n,m)=>n-m.qty,0);
    row.purchases=row.moves.filter(m=>/^Purchase/i.test(m.type||m.reason)&&m.qty>0).reduce((n,m)=>n+m.qty,0);
    row.allowed=require("./category-visibility").materialAllowed(s,store,row);
  }
  return {date,store,previousDate:approved?.businessDay,rows:[...rows.values()]};
}

function cashProducts(s, date, terminal) {
  const used = new Map();
  for (const r of matching(s,date,"cash",terminal))
    for (const line of r.lines) used.set(line.sale+"-"+line.product,
      (used.get(line.sale+"-"+line.product)||0)+line.qty);
  const products=[];
  for (const sale of s.sales) {
    if (sale.terminal!==terminal || sale.deliveryAppId || sale.state!=="Settled" ||
        sale.special?.status==="Pending" || !sale.due || saleDate(s.dailyConfig,sale)!==date) continue;
    for (const l of sale.lines) {
      const returned = (s.returns||[]).filter(r=>r.sale===sale.id && !["Cancelled","Rejected"].includes(r.state))
        .flatMap(r=>r.lines||[]).filter(x=>x.product===l.product).reduce((n,x)=>n+Number(x.n||0),0);
      const max=Math.round((l.n-returned)*1000)-(used.get(sale.id+"-"+l.product)||0);
      if (max>0 && l.price>0 && l.amount>(l.covered||0)) products.push({
        sale:sale.id,product:l.product,name:l.name,price:l.price,units:1000,max,unit:l.unit || "piece"
      });
    }
  }
  return products;
}

function review(s,date,store) {
  if (s.ops?.reports?.some(r=>r.date===date && r.store===store && r.status==="Pending")) return null;
  const snapshot=(s.ops?.stockAudits||[]).findLast(a=>a.businessDay===date && a.store===store);
  if (!snapshot || s.moves.some(m=>m.store===store && m.date<=date && m.id>snapshot.lastMove)) return null;
  return snapshot;
}
function calendar(s,day,counters,stores) {
  const date=day.date, items=[];
  const add=(section,key,label,done,detail,waiting,amount)=>{
    items.push({section,key,label,group:section==="cash"?"Cash accepted":"Stock",
      state:done?"done":waiting?"awaiting_admin":"action",done,summary:detail,amount});
  };
  for (const terminal of ["Main","Butcher"]) {
    const row=counters.find(r=>r.date===date && r.terminal===terminal);
    const waiting=matching(s,date,"cash",terminal).some(unresolved);
    const empty=!row || row.block==="No sales";
    add("cash",terminal+" cash",terminal+" cash",!waiting && (empty || row.audited),
      empty?"No sales":row.audited?"Accepted by "+row.acceptedBy:row.block || "Confirm receipt",
      waiting || row?.pending, row?.audited?row.received:row?.remaining);
  }
  for (const store of stores) {
    const pendingWaste=s.ops.reports.some(r=>r.food==="extra"&&r.store===store&&r.date===date&&r.status==="Pending");
    const confirmed=review(s,date,store), waiting=pendingWaste||matching(s,date,"stock",store).some(unresolved);
    add("stock",store,(store==="Store"?"Main Store":store)+" stock",!!confirmed && !waiting,
      pendingWaste?"Wastage awaiting admin":waiting?"Shortage awaiting decision":confirmed?"Approved by "+confirmed.actor:"Review materials and movements",waiting);
  }
  const open=items.filter(i=>!i.done);
  const state=!open.length?"audited":open.some(i=>i.state==="awaiting_admin")?"awaiting_admin":"awaiting_audit";
  return {date,stationAudit:true,state,label:state==="audited"?"Audited":state==="awaiting_admin"?"Awaiting Admin":"Awaiting audit",
    items,required:items.length,pending:open.length,done:items.length-open.length,
    nextAction:open.find(i=>i.state==="action") || null,totals:{counted:items.slice(0,2).reduce((n,i)=>n+(i.done?i.amount||0:0),0)}};
}

function productDamageCatalog(s,day,user){
  const locations=locationsOf(s);
  const rows=locations.flatMap(store=>ledger(s,day,store).rows
    .filter(r=>r.closing>0 && r.prices.length).map(r=>({...r,store})));
  return {locations,rows,
    history:losses(s).filter(r=>r.kind==="stock" && r.actor===user).slice().reverse()};
}
function project(s,out,filters) {
  if((out.role==="Admin"||out.role==="Main cashier") && s.ops?.auditLosses)
    out.shortageCashRequests=losses(s).filter(r=>r.status==="Cash pending").slice().reverse();
  if (out.role.endsWith(" cashier") && s.ops && out.dailySales?.enabled) {
    const terminal=out.role.split(" ")[0];
    out.dailySales.counterDays=positions(s,out.day).filter(r=>r.terminal===terminal && r.count).map(r=>{
      const close=s.ops.days.find(x=>x.date===r.date)?.counterClosures?.[terminal];
      const pending=losses(s).some(x=>x.businessDay===r.date && unresolved(x));
      return {date:r.date,pending,accepted:r.audited,closed:!!close && r.audited && close.receipt===r.lastId && !pending};
    });
  }
  const data=out.dailySales?.custody;
  if (!data || !out.operations?.auditDays || !s.ops) return;
  const stores=locationsOf(s);
  for (const day of s.ops.days) {
    if (!day.automaticSales || day.handover || (day.status==="Audited" && !day.stationAudit)) continue;
    out.operations.auditDays[day.date]=calendar(s,day,data.rows,stores);
  }
  data.losses=losses(s);
  data.employees=s.people.filter(p=>p.active && p.salary>0).map(p=>[p.id,p.name+" · "+p.role]);
  const {auditDate:date,auditStore:store,auditCounter:terminal}=filters;
  if (!out.operations.auditDays[date]?.stationAudit) return;
  if (stores.includes(store)) out.stationStock=ledger(s,date,store);
  if (["Main","Butcher"].includes(terminal)) out.lossProducts=cashProducts(s,date,terminal);
}

function apply(ctx) {
  const {s,c,d,u,admin,canAct,check,find,add,journal,stockAccount,dateLocked}=ctx;
  const o=s.ops, time=new Date().toISOString();
  const auditor=u.role==="F&B" && canAct("dailyAudit");
  const supervisor=u.role==="Supervisor" && canAct("fixedAsset");
  const decision=c.op==="decideLoss";
  const history=o.auditLosses??=[];
  function deductStock(loss,transaction){
    const stock=ledger(s,loss.businessDay,loss.location);
    let value=0;
    for(const l of loss.lines){
      const item=find(s.stock,l.item);
      check(item.store===loss.location && item.q>=l.qty && stock.rows.find(r=>r.id===l.item)?.closing>=l.qty,
        "Stock changed. Check the missing quantity");
      const before=item.q;
      item.q-=l.qty;
      value+=fifo.consume(s,item,l.qty).value;
      add(s.moves,{date:loss.businessDay,recordedDate:d,time,stockId:item.id,item:item.name,unit:item.unit,store:loss.location,
        type:"Audit shortage",qty:-l.qty,source:loss.location,reason:loss.reason,reference:"Shortage #"+loss.id,
        transaction,before,after:item.q});
    }
    return value;
  }
  if (c.op==="confirmCashLoss") {
    check(u.role==="Main cashier","Main cashier required");
    const loss=find(history,c.id);
    check(loss.status==="Cash pending","Choose a pending cash payment");
    const date=loss.businessDay;
    const day=o.days.find(x=>x.date===date);
    check(day?.automaticSales && date<=d && !dateLocked(s,date) &&
      !["Submitted","Audited"].includes(day.status),"Choose an open audit date");
    if (loss.kind==="cash") {
      const row=positions(s,d).find(r=>r.date===date && r.terminal===loss.location);
      check(row && !row.pending && !row.unsettled && !row.deliveryReview && row.remaining>=loss.amount,"Reconcile counter cash first");
      loss.journal=journal("Cash shortage #"+loss.id+" · "+loss.location+" · "+date,
        [[loss.location==="Main"?1010:1020,-loss.amount],[5060,loss.amount]]).id;
    } else {
      const value=deductStock(loss,c.key);
      if (value) loss.journal=journal("Stock shortage #"+loss.id+" · "+loss.location+" · "+date,
        [[stockAccount(loss.location,s),-value],[5060,value]]).id;
    }
    s.accounts[4190]??="Asset damage recovery";
    check(s.accounts[4190]==="Asset damage recovery","Check recovery account");
    const payer=loss.paidBy==="employee"?(loss.employee||"Employee"):"Customer";
    const rec=add(s.shortageRecoveries??=[],{time,date:d,businessDay:date,amount:loss.amount,route:"cash",
      lossId:loss.id,location:loss.location,kind:loss.kind,actor:u.user,paidBy:loss.paidBy,
      ...(loss.person?{person:loss.person,employee:loss.employee}:{}),
      items:(loss.lines||[]).map(l=>({id:l.item,product:l.product,name:l.material||l.name,qty:l.qty,
        unit:l.qty?Math.round(l.amount*1000/l.qty):0}))});
    rec.journal=journal("Shortage cash #"+loss.id+" · "+loss.location+" · "+payer,
      [[1010,loss.amount],[4190,-loss.amount]]).id;
    Object.assign(loss,{status:"Approved",payment:"cash",recovery:rec.id,reviewedAt:time,reviewer:u.user});
    if(day.status==="Review" && day.auto && !losses(s).some(x=>x.businessDay===date && unresolved(x)))
      day.status="Closed";
    return "Shortage #"+loss.id+" cash received";
  }
  if (c.op==="closeCounter") {
    const terminal=u.role==="Main cashier"?"Main":u.role==="Butcher cashier"?"Butcher":null;
    check(terminal,"Cashier required");
    const day=o.days.find(x=>x.date===c.businessDay);
    check(day?.automaticSales && day.date<=d,"Select a valid day");
    check(!losses(s).some(r=>r.businessDay===day.date && unresolved(r)),"Resolve audit shortages before closing");
    const row=positions(s,d).find(r=>r.date===day.date && r.terminal===terminal);
    check(row?.audited,"The F&B role must accept cash first");
    const closed=day.counterClosures??={};
    check(!closed[terminal] || closed[terminal].receipt!==row.lastId,"Already closed");
    closed[terminal]={actor:u.user,time,receipt:row.lastId};
    return terminal+" cashier closed · "+day.date;
  }
  check(decision?admin:admin || auditor || (c.op==="recordLoss" && c.kind==="stock" && supervisor) ||
    (c.op==="recordLoss" && c.kind==="cash" && u.role==="Finance & Accounting"),"Permission denied");
  if(supervisor)check(c.op==="recordLoss" && c.kind==="stock" && ["Cash","Penalty"].includes(c.decision),
    "Supervisor records product damage as cash payment or salary penalty");
  const request=decision?find(history,c.id):null;
  const date=request?.businessDay || c.businessDay;
  const day=o.days.find(x=>x.date===date);
  check(day?.automaticSales && date<=d && !dateLocked(s,date) &&
    !["Submitted","Audited"].includes(day.status),"Choose an open audit date");
  const stores=locationsOf(s);
  const loc=request?.location || c.location;
  if (c.op==="approveStation") {
    check(stores.includes(loc),"Invalid inventory");
    check(!review(s,date,loc),"Stock already approved");
    check(!matching(s,date,"stock",loc).some(unresolved),"Resolve shortages first");
    check(!o.reports.some(r=>r.date===date && r.store===loc && r.status==="Pending"),"Resolve stock reports first");
    const stock=ledger(s,date,loc);
    check(c.revision===s.version,"Stock changed. Review the updated balances");
    add(o.stockAudits??=[],{businessDay:date,store:loc,time,lastMove:s.moves.at(-1)?.id||0,
      balances:Object.fromEntries(stock.rows.map(r=>[r.id,r.closing]))});
    return "Stock approved · "+date+" · "+loc;
  }

  let loss=request;
  if (decision) {
    check(unresolved(loss) && loss.actor!==u.user,"A different Admin must review an open request");
    check(loss.status==="Pending" ? ["Approve","Reject"].includes(c.decision) : c.decision==="Penalty",
      "Select a valid decision");
    if (c.decision==="Reject") {
      check(String(c.note||"").trim(),"Explain the rejection");
      Object.assign(loss,{status:"Penalty required",rejection:String(c.note).trim().slice(0,250),rejectedBy:u.user,rejectedAt:time});
      return "Shortage #"+loss.id+" needs employee assignment";
    }
  } else {
    check(c.op==="recordLoss" && ["cash","stock"].includes(c.kind) && ["Penalty","Request","Cash"].includes(c.decision),"Choose a shortage type");
    const amountOnly=c.kind==="cash" && c.lines==null;
    if(!amountOnly)check(typeof c.reason==="string" && c.reason.trim(),"Explain the shortage");
    if(!amountOnly)check(Array.isArray(c.lines) && c.lines.length && c.lines.length<=100,"List missing products");
    const cash=c.kind==="cash";
    const payCash=c.decision==="Cash";
    let payer;
    if(payCash){
      check(["employee","customer"].includes(c.paidBy),"Choose who paid in cash");
      if(c.paidBy==="employee"){payer=find(s.people,c.person);check(payer.active,"Employee is inactive");}
    }
    check(cash?["Main","Butcher"].includes(loc):stores.includes(loc),"Invalid location");
    check(!matching(s,date,c.kind,loc).some(unresolved),"Resolve the open request first");
    check(cash || !review(s,date,loc),"Stock already approved");
    const choices=amountOnly?[]:cash?cashProducts(s,date,loc):ledger(s,date,loc).rows;
    const seen=new Set();
    const lines=(c.lines||[]).map(input=>{
      const key=cash?input.sale+"-"+input.product:input.item;
      check(!seen.has(key),"Combine duplicate lines");seen.add(key);
      const item=cash?choices.find(p=>p.sale===input.sale && p.product===input.product):choices.find(r=>r.id===input.item);
      const price=cash?item:item?.prices.find(p=>p.product===input.product);
      check(item && price,"Choose a linked selling product");
      if (!cash) check(input.expected===item.closing,"Stock changed. Check the missing quantity again");
      const qty=input.qty;
      check(Number.isSafeInteger(qty) && qty>0 && qty<=(cash?item.max:item.closing) &&
        (!cash || item.unit==="kg" || qty%1000===0),"Check missing quantity");
      const amount=Math.round(qty*price.price/price.units);
      check(Number.isSafeInteger(amount) && amount>0,"Check selling price");
      return {sale:item.sale,item:item.id,expected:input.expected,material:cash?undefined:item.name,unit:item.unit,
        product:price.product,name:price.name,price:price.price,units:price.units,qty,amount};
    });
    const amount=amountOnly?c.amount:lines.reduce((n,x)=>n+x.amount,0);
    check(Number.isSafeInteger(amount) && amount>0 && amount===c.amount,"Price changed. Check the total");
    if (cash && !payCash) {
      const row=positions(s,d).find(r=>r.date===date && r.terminal===loc);
      check(row && !row.block && amount<=row.remaining,"Shortage exceeds available cash or the counter needs review");
    }
    loss=add(history,{businessDay:date,location:loc,kind:c.kind,amount,lines,requestedAt:time,
      reason:amountOnly?"Cash shortage":c.reason.trim().slice(0,250),status:payCash?"Cash pending":"Pending",
      ...(payCash?{paidBy:c.paidBy,...(payer?{person:payer.id,employee:payer.name}:{})}:{})});
    if (payCash) {
      notify(o,["Main cashier"],"Cash payment for "+loc+" shortage #"+loss.id+" · "+(payer?payer.name:"Customer"),d);
      notify(o,["Admin"],"Cash payment pending Main cashier · "+loc+" shortage #"+loss.id,d);
      return "Cash payment requested #"+loss.id;
    }
    if (c.decision==="Request") {
      notify(o,["Admin"],"Review "+loc+" shortage #"+loss.id,d);
      return "Shortage requested #"+loss.id;
    }
  }

  const penalty=c.decision==="Penalty";
  if (penalty) {
    const person=(s.people||[]).find(p=>p.id===+c.person);
    check(person && person.active && person.salary>0,"Select an active salaried employee");
    const pen=add(s.penalties,{person:person.id,name:person.name,amount:loss.amount,state:"Approved",
      reason:loc+" shortage · "+date+" · "+loss.reason,evidence:"Audit shortage #"+loss.id,
      auditLoss:loss.id,reviewedBy:u.user,reviewedAt:time});
    loss.penalty=pen.id;loss.employee=person.name;
  }
  if (loss.kind==="cash") {
    const row=positions(s,d).find(r=>r.date===date && r.terminal===loc);
    check(row && !row.pending && !row.unsettled && !row.deliveryReview && row.remaining>=loss.amount,"Reconcile counter cash first");
    loss.journal=journal("Cash shortage #"+loss.id+" · "+loc+" · "+date,
      [[loc==="Main"?1010:1020,-loss.amount],[5060,loss.amount]]).id;
  } else {
    const value=deductStock(loss,c.key);
    if (value) loss.journal=journal("Stock shortage #"+loss.id+" · "+loc+" · "+date,
      [[stockAccount(loc,s),-value],[5060,value]]).id;
  }
  Object.assign(loss,{status:penalty?"Penalty":"Approved",reviewedAt:time,reviewer:u.user});
  if(day.status==="Review" && day.auto && !losses(s).some(x=>x.businessDay===date && unresolved(x)))
    day.status="Closed";
  return "Shortage #"+loss.id+" · "+loss.status;
}
module.exports={ledger,review,project,apply,calendar,unresolved,validClosing,productDamageCatalog};
