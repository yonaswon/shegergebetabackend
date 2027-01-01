"use strict";
// Register entries retain their original invoice totals. Location balances and
// retirements refer to those entries, never to material inventory.
const locations = ["Store","In Use"];
const bookCost = a => a.net - (a.retiredCost || 0);
const salvage = a => (a.salvage || 0) - (a.retiredSalvage || 0);
const remaining = a => bookCost(a) - (a.accumulated || 0);
const batches = s => s.purchases.filter(a=>a.kind==="Asset" && a.state!=="Reversed");
const active = (s,id) => batches(s).filter(a=>a.fixedId===id).sort((a,b)=>a.date.localeCompare(b.date)||a.id-b.id);
function price(s,id) {
  const rows=active(s,id);
  return (rows.filter(a=>!a.opening).at(-1)||rows.at(-1))?.pieceCost || 0;
}
function placesFor(admin,a){
  return Object.fromEntries((admin?locations:["In Use"]).map(loc=>[loc,a.pieces[loc]-a.held[loc]]));
}
// Older companies stored the category path on each item. Keep those paths
// selectable without changing the item or its accounting history.
function catalog(f) {
  const groups=new Map();
  for(const {category,sub} of [...(f.categories||[]),...f.items]){
    if(!groups.has(category))groups.set(category,new Set());
    if(sub)groups.get(category).add(sub);
  }
  return Array.from(groups,([name,subs])=>({name,subcategories:[...subs]}));
}
function project(s,admin,user) {
  const f=s.fixedAssets||{items:[],events:[]};
  const items=f.items.map(item=>{
    const rows=active(s,item.id);
    const tags=rows.filter(a=>a.pieces["In Use"]>a.held["In Use"]||admin&&a.pieces.Store>a.held.Store).map(a=>({id:a.id,tag:a.tag,available:placesFor(admin,a)}));
    const counts=Object.fromEntries(locations.map(loc=>[loc,rows.reduce((x,a)=>({
      count:x.count+a.pieces[loc], held:x.held+a.held[loc]
    }),{count:0,held:0})]));
    if(!admin) delete counts.Store;
    return {id:item.id,name:item.name,category:item.category,sub:item.sub,counts,tags,price:price(s,item.id),...(admin?{book:rows.reduce((n,a)=>n+remaining(a),0)}:{})};
  }).filter(x=>admin||x.counts["In Use"].count>0);
  return {items,...(admin?{categories:catalog(f)}:{}),employees:s.people.filter(p=>p.active).map(({id,name})=>({id,name})),
    events:admin?[...f.events].reverse():f.events.filter(e=>e.actor===user).reverse().map(
      ({id,item,qty,person,employee,amount,state,date,kind,reason,rejection})=>({id,item,qty,person,employee,amount,state,date,kind,reason,rejection}))};
}
// The Main Cashier damage list must show every registered fixed asset, including
// pieces kept in Store, with the combined available quantity and latest cost.
function damagePicker(s,user) {
  const f=s.fixedAssets||{items:[],events:[]};
  const items=f.items.map(item=>{
    const rows=active(s,item.id);
    const counts=Object.fromEntries(locations.map(loc=>[loc,rows.reduce((x,a)=>({
      count:x.count+a.pieces[loc], held:x.held+a.held[loc]
    }),{count:0,held:0})]));
    const available=locations.reduce((n,loc)=>n+counts[loc].count-counts[loc].held,0);
    return {id:item.id,name:item.name,category:item.category,sub:item.sub,counts,available,price:price(s,item.id)};
  });
  const history=(s.damageRecoveries||[]).map(({id,date,time,actor,amount,route,items,employee,paidBy})=>({
    id,date,time,actor,amount,route,items,paidBy,...(actor===user && employee ? {employee} : {})
  }));
  return {items,history,employees:s.people.filter(p=>p.active).map(({id,name})=>({id,name}))};
}
function apply({s,c,admin,add,check,find,journal,money,u,d,purchase}) {
  const f=s.fixedAssets??={items:[],events:[]};
  const time=new Date().toISOString();
  const text=(v,label)=>{const x=String(v??"").trim();check(x && x.length<=160,"Enter "+label+" (up to 160 characters)");return x};
  const number=(v,min=1,max=1000000)=>{
    check(/^\d+$/.test(String(v)) && +v>=min && +v<=max,"Enter whole pieces or months from "+min+" to "+max);
    return +v;
  };
  const anyLocation=c.op==="damage" && c.anyLocation===true;
  const loc=c.location||(c.op==="open"?"Store":"In Use");
  const event=fields=>add(f.events,{time,...fields});
  function penalty(e,amount,reason) {
    const p=find(s.people,c.person);
    check(p.active,"Employee is inactive");
    const row=add(s.penalties,{person:p.id,name:p.name,amount,reason,state:"Approved",
      fixedEvent:e.id,reviewer:u.user,reviewedAt:time,reviewedBy:u.user});
    Object.assign(e,{penalty:row.id,employee:p.name,person:p.id,amount,reason});
  }
  function retire(e) {
    let total=0,dep=0;
    for(const part of e.parts) {
      const a=find(s.purchases,part.id);
      const location=part.location||e.location;
      const n=a.pieces.Store+a.pieces["In Use"];
      check(a.state!=="Reversed" && a.held[location]>=part.qty && a.pieces[location]>=part.qty,"Review the asset count");
      const share=v=>Number(BigInt(v)*BigInt(part.qty)/BigInt(n));
      const cost=a.pieceCost*part.qty;
      const accumulated=share(a.accumulated||0);
      const residual=Math.min(cost-accumulated,Math.max(share(salvage(a)),salvage(a)-(remaining(a)-cost+accumulated)));
      if(a.opening)a.openingDepreciation-=share(a.openingDepreciation);
      a.retiredCost=(a.retiredCost||0)+cost;
      a.retiredSalvage=(a.retiredSalvage||0)+residual;
      a.retiredDepreciation=(a.retiredDepreciation||0)+accumulated;
      a.accumulated=(a.accumulated||0)-accumulated;
      a.pieces[location]-=part.qty;
      a.held[location]-=part.qty;
      Object.assign(part,{cost,accumulated});
      total+=cost;dep+=accumulated;
    }
    s.accounts[5190]??="Fixed asset loss";
    check(s.accounts[5190]==="Fixed asset loss","Account 5190 is already in use");
    e.journal=journal("Asset damage #"+e.id+" · "+e.item,[[1200,-total],[1210,dep],[5190,total-dep]]).id;
    e.loss=total-dep;
    e.state="Approved";
  }
  if(c.op==="cashierDamage"){
    check(u.role==="Main cashier" && ["cash","penalty"].includes(c.route),"Main cashier required");
    check(Array.isArray(c.items) && c.items.length && c.items.length<=100,"Choose up to 100 damaged items");
    let payer;
    if(c.route==="cash"){
      check(["employee","customer"].includes(c.paidBy),"Choose who paid for the damage");
      if(c.paidBy==="employee"){
        payer=find(s.people,c.person);
        check(payer.active,"Employee is inactive");
      }
    }
    const seen=new Set(), entries=[];
    let total=0;
    for(const row of c.items){
      const item=find(f.items,row.fixedId), qty=number(row.qty), unit=price(s,item.id);
      check(!seen.has(item.id) && unit>0 && unit===row.unit,"Check duplicate item or updated asset price");
      seen.add(item.id);
      apply({s,c:{op:"damage",route:"confirm",fixedId:item.id,qty,location:"In Use",anyLocation:true},
        admin:true,add,check,find,journal,money,u,d});
      const loss=f.events.at(-1);
      Object.assign(loss,{route:c.route,unit,recovery:unit*qty});
      entries.push(loss);
      total+=unit*qty;
    }
    check(Number.isSafeInteger(total) && total===c.total,"Review the latest damage total");
    const rec=add(s.damageRecoveries ||= [],{time,amount:total,route:c.route,
      items:entries.map(e=>({id:e.id,name:e.item,qty:e.qty,unit:e.unit}))});
    const reason="Asset damage #"+rec.id+" · "+entries.map(e=>e.item+" × "+e.qty).join(", ").slice(0,140);
    if(c.route==="cash"){
      rec.paidBy=c.paidBy;
      if(payer) Object.assign(rec,{person:payer.id,employee:payer.name});
      s.accounts[4190]??="Asset damage recovery";
      check(s.accounts[4190]==="Asset damage recovery","Check recovery account");
      rec.journal=journal(reason,[[1010,total],[4190,-total]]).id;
    }else{
      penalty(entries[0],total,reason);
      Object.assign(rec,{employee:entries[0].employee,person:entries[0].person,penalty:entries[0].penalty});
    }
    for(const e of entries)Object.assign(e,{recoveryId:rec.id,paidBy:rec.paidBy,employee:rec.employee,person:rec.person,penalty:rec.penalty,amount:e.recovery});
    return reason;
  }
  if(c.op==="confirmCash"){
    check(u.role==="Main cashier","Main cashier required");
    const e=find(f.events,c.id);
    check(e.kind==="Damage" && e.route==="cash" && e.state==="Pending","Choose a pending cash damage report");
    const unit=e.unit||price(s,e.fixedId);
    const total=unit*e.qty;
    check(unit>0 && Number.isSafeInteger(total) && total>0,"Check the damage total");
    retire(e);
    Object.assign(e,{amount:total,recovery:total});
    s.accounts[4190]??="Asset damage recovery";
    check(s.accounts[4190]==="Asset damage recovery","Check recovery account");
    const rec=add(s.damageRecoveries ||= [],{time,amount:total,route:"cash",paidBy:e.paidBy,
      ...(e.person?{person:e.person,employee:e.employee}:{}),
      items:[{id:e.id,name:e.item,qty:e.qty,unit}]});
    rec.journal=journal("Asset damage #"+rec.id+" · "+e.item,[[1010,total],[4190,-total]]).id;
    Object.assign(e,{recoveryId:rec.id,paidBy:e.paidBy,employee:e.employee,person:e.person});
    return "Asset damage #"+rec.id;
  }
  if(c.op==="category"){
    check(admin,"Admin required");
    const name=text(c.name,"a category name");
    const parent=String(c.parent||"").trim();
    const groups=catalog(f);
    const group=groups.find(g=>g.name===parent);
    check(!parent||group,"Select an existing parent category");
    const siblings=group?group.subcategories:groups.map(g=>g.name);
    check(!siblings.some(n=>n.toLowerCase()===name.toLowerCase()),"This category already exists");
    add(f.categories??=[],{category:parent||name,sub:parent?name:""});
    return "Asset category · "+[parent,name].filter(Boolean).join(" / ");
  }
  if(c.op==="penalty") {
    const e=event({kind:"Direct penalty",state:"Approved"});
    penalty(e,money(c.amount),text(c.reason,"a reason"));
    return "Direct penalty #"+e.id;
  }
  if(c.op==="review") {
    check(admin,"Admin approval required");
    const e=find(f.events,c.id);
    check(e.state==="Pending" && e.kind==="Damage" && e.actor!==u.user,"Another Admin must review a pending report");
    check(e.route!=="cash","Cash damage is confirmed by the Main cashier");
    if(c.decision==="Approved")retire(e);
    else {
      check(c.decision==="Rejected","Choose a decision");
      e.rejection=text(c.reason,"a rejection reason");
      for(const part of e.parts)find(s.purchases,part.id).held[part.location||e.location]-=part.qty;
      e.state="Rejected";
    }
    Object.assign(e,{reviewer:u.user,reviewedAt:time});
    return "Damage #"+e.id+" "+e.state;
  }
  check(anyLocation || locations.includes(loc),"Choose Store or In Use");
  if(["open","link","buy"].includes(c.op)) {
    check(admin,"Admin required");
    const a=purchase|| (c.op==="link"?find(s.purchases,c.purchase):null);
    check(c.op!=="buy"||purchase,"Use equipment purchase");
    if(a)check(a.kind==="Asset" && a.state!=="Reversed" && !a.fixedId,"Choose an unlinked asset");
    let item;
    if(+c.fixedId)item=find(f.items,c.fixedId);
    else {
      const name=text(c.item||a?.item,"an asset name"),category=text(c.category,"a category"),sub=String(c.sub||"").trim();
      const group=catalog(f).find(g=>g.name===category);
      check(group && (!sub || group.subcategories.includes(sub)),"Choose a saved category and matching subcategory");
      check(!f.items.some(x=>[x.name,x.category,x.sub].join("|").toLowerCase()===[name,category,sub].join("|").toLowerCase()),"Select the existing asset");
      item=add(f.items,{name,category,sub});
    }
    if(purchase)purchase.item=item.name;
    const qty=number(c.qty), store=number(c.storeQty??(loc==="Store"?qty:0),0,qty);
    let batch=a;
    if(!batch){
      let tag=String(c.tag||"").trim();
      if(!tag){
        const taken=new Set(s.purchases.map(b=>b.tag));
        let serial=s.purchases.length+1;
        do { tag="FA-"+String(serial++).padStart(6,"0"); } while(taken.has(tag));
      }
      tag=text(tag,"a tag").toUpperCase();
      const net=money(c.price)*qty;
      check(Number.isSafeInteger(net)&&!batches(s).some(b=>b.tag===tag),"Check tag and total cost");
      const accumulated=money(c.accumulated||0,true),lifeMonths=number(c.lifeMonths??60,1,600);
      check(accumulated<=net,"Prior depreciation exceeds cost");
      const j=journal("Opening equipment · "+tag,[[1200,net],[1210,-accumulated],[3000,accumulated-net]]);
      batch=add(s.purchases,{kind:"Asset",opening:true,openingDepreciation:accumulated,item:item.name,tag,store:loc,supplier:"Opening balance",ref:"OPEN-"+tag,
        unit:"asset",qty:qty*1000,net,vat:0,invoice:"Non-invoice",lifeMonths,salvage:0,accumulated,
        depreciationMonths:0,lastDepreciated:"",documents:[],state:"Opening",journal:j.id,journalId:j.id});
    }
    check(batch.net>0 && batch.net%qty===0,"Cost must divide evenly into whole cents per piece");
    Object.assign(batch,{fixedId:item.id,pieceCost:batch.net/qty,pieces:{Store:store,"In Use":qty-store},held:{Store:0,"In Use":0}});
    event({kind:{buy:"Purchase",open:"Opening",link:"Linked"}[c.op],item:item.name,fixedId:item.id,qty,location:store+" Store · "+(qty-store)+" In Use",parts:[{id:batch.id,qty}],state:"Recorded"});
    return "Registered "+item.name+" × "+qty;
  }
  check(admin || (c.op==="damage" && loc==="In Use"),"Supervisors can report In Use assets only");
  check(["move","damage"].includes(c.op),"Choose an asset action");
  const item=find(f.items,c.fixedId),qty=number(c.qty),parts=[];
  const target=loc==="Store"?"In Use":"Store";
  let left=qty,estimate=0;
  const places=anyLocation?["In Use","Store"]:[loc];
  for(const where of places) for(const a of active(s,item.id)){
    if(c.batch && a.id!==Number(c.batch))continue;
    const take=Math.min(left,a.pieces[where]-a.held[where]);
    if(!take)continue;
    parts.push({id:a.id,qty:take,...(anyLocation?{location:where}:{})});
    if(c.op==="move"){a.pieces[where]-=take;a.pieces[target]+=take}
    else {
      estimate+=Math.round(remaining(a)*take/(a.pieces.Store+a.pieces["In Use"]));
      a.held[where]+=take;
    }
    left-=take;if(!left)break;
  }
  check(!left,"Insufficient available pieces");
  const used=anyLocation?[...new Set(parts.map(p=>p.location))]:[loc];
  const base={item:item.name,fixedId:item.id,location:used.join(" + "),qty,parts};
  if(c.op==="move"){
    event({...base,kind:"Transfer",target,state:"Recorded"});
    return "Moved "+qty+" to "+target;
  }
  const e=event({...base,kind:"Damage",estimate,state:"Pending",note:String(c.note||"").trim().slice(0,200)});
  if(c.route==="cash"){
    check(["employee","customer"].includes(c.paidBy),"Choose who paid for the damage");
    let person=null;
    if(c.paidBy==="employee"){
      person=find(s.people,c.person);
      check(person.active,"Employee is inactive");
    }
    const unit=price(s,item.id);
    check(unit>0 && (!c.unit || unit===+c.unit) && Number.isSafeInteger(unit*qty),
      "Price changed. Refresh and review the cash damage");
    Object.assign(e,{route:"cash",paidBy:c.paidBy,unit,amount:unit*qty,...(person?{person:person.id,employee:person.name}:{})});
  }else if(c.route==="penalty"){
    const unit=price(s,item.id);
    check(unit && unit===+c.unit && Number.isSafeInteger(unit*qty),"Price changed. Refresh and review the penalty");
    e.unit=unit;
    penalty(e,unit*qty,"Damage · "+item.name+" × "+qty+" · #"+e.id);
    retire(e);
  }else if(admin && c.route==="confirm")retire(e);
  else check(!admin && c.route==="request","Choose a damage decision");
  return "Damage #"+e.id+" · "+item.name;
}
module.exports={apply,project,damagePicker,bookCost,salvage,remaining};
