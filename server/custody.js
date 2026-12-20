// All values are integer cents. Cash moves only on an explicit receipt or return.
const drawers=["Main","Butcher"]
const label=counter=>counter+" cash"
function estimate(day,counter){
 return day.reserved.find(([id])=>id===(counter==="Main"?1010:1020))[1]
}
function initialize(o){
 o.differences??=[]
 for(const day of o.days){
 if(day.custodyVersion)continue
 day.custodyVersion=1
 const receipts=drawers.map(counter=>day.checks[label(counter)]).filter(Boolean)
 if(!receipts.length)continue
 const owners=new Set(receipts.map(x=>x.user))
 if(day.status==="Submitted"||day.status==="Audited"){
 day.owner=o.handovers.find(h=>h.id===day.handover)?.actor||receipts[0].user
 continue
 }
 if(owners.size===1&&receipts[0].user&&drawers.every(counter=>{
 const x=day.checks[label(counter)]
 return !x||x.amount===estimate(day,counter)
 })){
 day.owner=receipts[0].user
 day.legacyCustody=receipts.reduce((n,x)=>n+x.amount,0)
 }else{
 day.legacyReview=receipts
 for(const counter of drawers)delete day.checks[label(counter)]
 }
 }
}
function held(day){
 return ["Submitted","Audited"].includes(day.status)?0:drawers.reduce((n,k)=>n+(day.checks[label(k)]?.amount||0),0)
}
function run({s,day,c,role,user,time,op,check,why,move,record,alert,add,find,money,admin,reason}){
 const o=s.ops
 const issue=counter=>o.differences.find(x=>x.date===day.date&&x.counter===counter&&!x.resolved)
 const collect=op==="verify"&&drawers.map(label).includes(c.section)
 const owns=()=>check(!day.owner||day.owner===user,"This date belongs to another Auditor")
 if(day.legacyCustody){
 move(1120,1140,day.legacyCustody,"Migrate verified cashier receipts")
 record("Imported custody",{owner:day.owner,amount:day.legacyCustody})
 day.legacyCustody=0
 }
 if(["submit","releaseReceipts"].includes(op)||collect||op==="difference")owns()
 if(day.assignment&&["submit","releaseReceipts","verify","difference","reopen","correct"].includes(op))throw Error("Resolve custody reassignment first")
 if(op==="assignCustody"||op==="takeCustody"){
 check(["Closed","Review"].includes(day.status)&&day.owner)
 why()
 if(op==="assignCustody"){
 check(admin&&!day.assignment&&day.owner!==c.to&&s.users.some(x=>x.user===c.to&&x.active&&(x.roles||[x.role]).includes("Auditor")),"Choose another active Auditor")
 day.assignment={from:day.owner,to:c.to,amount:held(day),user,time,reason}
 record("Custody assigned",{from:day.owner,to:c.to,amount:day.assignment.amount})
 alert([],"Custody transfer awaiting receipt")
 Object.assign(o.alerts.at(-1),{person:c.to,forRole:"Auditor"})
 }else{
 const a=day.assignment
 check(a?.to===user&&a.amount===held(day)&&role==="Auditor","Assigned Auditor required")
 if(!c.reject){check(money(c.amount,true)===a.amount,"Confirm the full cash amount");day.owner=user}
 record(c.reject?"Custody transfer rejected":"Custody transfer received",{...a,originalTime:a.time,time,reason})
 delete day.assignment
 }
 return reason
 }
 if(op==="difference"||op==="recount"){
 check(["Closed","Review"].includes(day.status)&&drawers.includes(c.counter)&&!day.checks[label(c.counter)],"Receipt unavailable")
 why()
 const counter=c.counter,amount=money(c.amount,true),expected=estimate(day,counter)
 if(op==="difference"){
 check(amount!==expected&&!issue(counter),"Report a new mismatch only")
 add(o.differences,{counter,expected,amount,reason,time})
 alert([counter+" cashier"],"Recount requested · "+counter)
 }else{
 const x=find(o.differences,c.id)
 check((role===counter+" cashier"||admin)&&x===issue(counter)&&amount===expected,"Responsible cashier must present the correct amount")
 Object.assign(x,{resolved:time,cashier:user,response:reason,corrected:amount})
 alert(["Auditor"],counter+" recount ready")
 }
 record(op,{counter,amount,expected})
 return reason
 }
 if(collect){
 const counter=c.section.split(" ")[0]
 check(!issue(counter),"Wait for cashier recount")
 check(!day.legacyReview||reason,"Document the historical custody review")
 }
 if(op==="releaseReceipts"){
 if(held(day))move(1140,1120,held(day),"Auditor returned collections")
 delete day.owner
 }
 if(op==="submit"){
 check(day.owner===user&&held(day)===day.hold&&drawers.every(k=>!issue(k)&&day.checks[label(k)]?.amount===estimate(day,k)),"Accept both drawers and resolve all discrepancies first")
 }
}
module.exports={initialize,held,run}

