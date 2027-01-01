const units = require("./units");
const catalog = require("./product-rules");
const ensure = (test, message) => { if (!test) throw Error(message); };
function list(s) {
  const parents = new Map((s.materials||[]).filter(m=>!m.retired).map(m=>[m.materialId,m]));
  return (s.miniMaterials||[]).filter(m=>!m.deleted && parents.get(m.parentId)?.unit===m.parentUnit);
}
function save(s,c,money) {
  const parent=catalog.source(s,-Number(c.materialId));
  ensure(!parent.retired,"Choose an active material");
  const rows=s.miniMaterials ||= [];
  const old=rows.find(x=>x.id===+c.miniId && x.parentId===parent.materialId && !x.deleted);
  ensure(!c.miniId || old,"Refresh mini materials");
  if(c.remove){
    ensure(old,"Select a mini material");
    old.deleted=true;
    return "Removed "+old.name+" from "+parent.name;
  }
  const name=String(c.name||"").trim(),unit=String(c.unit||"").trim();
  ensure(name && name.length<=120 && unit && unit.length<=40,"Enter name and unit");
  ensure(!rows.some(m=>!m.deleted && m!==old && (m.supplierId||null)===(c.supplierId||old?.supplierId||null) && units.norm(m.name)===units.norm(name)),
    "Mini material name already used");
  const conversion=Number(c.conversion);
  ensure(conversion>0 && /^\d{1,7}(\.\d{1,6})?$/.test(String(c.conversion)),"Enter the conversion to "+parent.unit);
  const id=old?.id ?? -(1000000000+rows.length+1);
  const m={id,supplierId:c.supplierId||old?.supplierId||null,materialId:-id,parentId:parent.materialId,parentUnit:parent.unit,
    name,unit,conversion,allowDecimal:c.allowDecimal===true,packs:[],
    aliases:String(c.aliases||"").split(",").map(x=>x.trim()).filter(Boolean).slice(0,30)};
  units.applyPackTree(s,m,+c.packTree||null);
  units.setBuyingPrice(s,m,money(c.buyingPrice),c.buyingUnit||unit);
  if(old)Object.assign(old,m);else rows.push(m);
  return name+" → "+parent.name;
}
function source(s,id) {
  if (+id > -1000000000) return catalog.source(s,id);
  const m=list(s).find(x=>x.id===+id);
  ensure(m,"Mini material changed or removed. Refresh the purchase.");
  return m;
}
function convert(s,row) {
  const mini=source(s,row.item);
  if(!mini.parentId)return row;
  const parent=source(s,-mini.parentId);
  function measure(part) {
    const p=part.pack ? mini.packs.find(x=>x.id===+part.pack):null;
    ensure(!part.pack || p,"Check mini material pack");
    ensure(/^\d{1,7}(\.\d{1,3})?$/.test(String(part.qty)) && +part.qty>0 &&
      (mini.allowDecimal||Number.isInteger(+part.qty)),"Check quantity for "+mini.name);
    const raw=+part.qty*(p?.factor||1000);
    const q=Math.round(raw*mini.conversion);
    ensure(Number.isSafeInteger(raw) && Number.isSafeInteger(q) && q>0 &&
      Math.abs(q-raw*mini.conversion)<0.000001 && (parent.allowDecimal!==false||q%1000===0),
      "Cannot represent converted quantity in "+parent.unit);
    return {q,raw};
  }
  const {q,raw}=measure(row);
  const rate=units.buyingRate(mini);
  const amount=row.receiptRate?.amount ?? units.amountAtPrice(raw,rate.priceCents,rate.factor);
  const splits=row.splits.map(x=>({store:x.store,...(row.splits.length===1?{}:{qty:String(measure(x).q/1000)})}));
  row.mini={...mini,entered:row.qty,enteredUnit:mini.packs.find(x=>x.id===+row.pack)?.label||mini.unit,convertedQty:q,amount};
  return {item:parent.id,qty:String(q/1000),splits,mini:row.mini,receiptRate:{cents:amount,basis:q}};
}
module.exports={list,save,source,convert};
