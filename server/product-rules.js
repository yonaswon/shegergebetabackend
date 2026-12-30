// Stock IDs identify physical balances. Material IDs identify a catalog entry.
// A negative picker ID refers to a material that has no stock at this location.
const units = require("./units");
const stations = require("./stations");
const inventory = require("./inventory");
const normalized = text => String(text).trim().toLowerCase();
const same = (a,b) => normalized(a.name) === normalized(b.name) && a.unit === b.unit;
const definitionKeys = ["materialCategory","name","unit","aliases","packs","defaultPack","packTree","displayUnit","entryUnits",
  "allowDecimal","buyingUnit","buyingPriceExact","buyingPriceFactor","buyingPrice","wastageThreshold","special","specialItems"];
function copyFields(source, keys=definitionKeys) {
  return structuredClone(Object.fromEntries(keys.filter(k => source[k] !== undefined).map(k=>[k,source[k]])));
}
function link(s,row) {
  const existing = s.materials.find(m=>same(m,row));
  if (existing) {
    row.materialId=existing.materialId;
    if(existing.retired)row.retired=true;
    return existing;
  }
  const materialId = (s.materials.at(-1)?.materialId || 0)+1;
  row.materialId=materialId;
  const entry={...copyFields(row),materialId,id:-materialId};
  s.materials.push(entry);
  return entry;
}
function source(s,id) {
  const line=(+id<0?s.materials:s.stock).find(i=>i.id===+id);
  if (!line) throw Error("Material is unavailable");
  return line;
}
function at(s,material,store) {
  if (!inventory.locationsOf(s).includes(store)) throw Error("Invalid inventory location");
  const existing=s.stock.find(i=>i.store===store && normalized(i.name)===normalized(material.name));
  if (existing) {
    if (!same(existing,material)) throw Error("Choose matching item and unit at another location");
    return existing;
  }
  const line={...copyFields(material),...(material.retired?{retired:true}:{}),id:(s.stock.at(-1)?.id||0)+1,store,
    materialId:material.materialId,q:0,cost:material.buyingPrice??material.cost??0};
  s.stock.push(line);
  return line;
}
function syncDefinition(s,line,keys=definitionKeys) {
  for (const row of [...s.materials,...s.stock]) {
    if (row.materialId===line.materialId && row!==line)
      Object.assign(row,copyFields(line,keys));
  }
}
function code(s) {
  let result;
  do {
    result=String(s.nextProductCode++).padStart(3,"0");
  } while(s.products.some(p=>p.barcode===result||p.sku===result));
  return result;
}
function snapshot(p) {
  const keys=["id","name","station","terminal","recipe","unit","taxExempt","isService","age","category","categoryId","price","revision","mixStations"];
  return copyFields(p,keys);
}
function remember(s,p) {
  (s.previousRecipes[p.id] ||= []).push(snapshot(p));
}
function versionFor(s,current,quoted) {
  if (!quoted) return current;
  const versions=[current,...(s.previousRecipes?.[current.id]||[])];
  const match=versions.find(p=>p.revision===quoted.revision && p.price===quoted.price &&
    p.terminal===quoted.terminal && p.station===quoted.station &&
    !!p.mixStations===!!quoted.mixStations &&
    JSON.stringify(p.recipe)===JSON.stringify(quoted.recipe));
  if (!match) throw Error("Offline recipe changed. Review this receipt before synchronizing.");
  return match;
}
function mixMode(s,terminal,station,mixStations) {
  if (terminal==="Both") return false;
  if (station==="Bar" || station==="Direct") return false;
  if (!stations.hasInventory(s, station==="Direct"?"Butcher":station)) return true;
  if (terminal==="Butcher") return station!=="Direct";
  return !!mixStations;
}
function route(terminal,station,s) {
  if (terminal==="Both" && station==="Kitchen") return "Kitchen";
  if (terminal==="Butcher" && station==="Direct") return "Direct";
  const allowed=stations.ticketStations(s||{stations:stations.builtins()});
  if (terminal==="Butcher" && allowed.includes(station)) return station;
  if (terminal==="Main" && allowed.includes(station)) return station;
  throw Error("Check station and counter");
}
function recipe(s,c,station,canUse) {
  if(!Array.isArray(c.recipe) || !c.recipe.length) throw Error("Add ingredients");
  const entered=[];
  const mixed=mixMode(s,c.terminal,station,c.mixStations);
  const rows=c.recipe.map(([id,qty,unit,location])=>{
    const mat=source(s,id);
    const store=mixed ? location || mat.store : station==="Direct"?"Butcher":station;
    if (mixed && !inventory.locationsOf(s).includes(store)) throw Error("Choose a valid inventory for each ingredient");
    if (!mixed && location && location!==store) throw Error("Ingredient location does not match the product route");
    if (!canUse(store) || (mat.store&&!canUse(mat.store))) throw Error("Permission denied for recipe inventory");
    const dest=at(s,mat,store);
    const label=unit || mat.unit;
    if(c.catalogVersion===2 && label!==mat.unit && !(mat.packs||[]).some(p=>p.label===label))
      throw Error("Choose a unit from this material’s hierarchy");
    const factor=units.unitFactorMilli(s,mat,label);
    const milli=Math.round(+qty*1000);
    if(!/^\d+(\.\d{1,3})?$/.test(String(qty)) || !Number.isSafeInteger(milli*factor) ||
        (milli*factor)%1000 || milli<=0) throw Error("Check recipe quantity and precision");
    const q=milli*factor/1000;
    if (dest.allowDecimal===false && q%1000) throw Error("Enter a whole number for "+mat.name);
    entered.push({qty:+qty,unit:label,store,factor});
    return [dest.id,q];
  });
  if(new Set(rows.map(([id])=>id)).size!==rows.length) throw Error("Combine repeated recipe lines");
  return {recipe:rows,recipeInputs:entered};
}
function migrate(s) {
  if(s.productRulesVersion===2 || s.opsReplica || s.baseline) return false;
  s.materials=[];
  s.previousRecipes={};
  s.codeHistory=[];
  s.catalogWarnings=[];
  s.nextProductCode=1;
  for(const row of s.stock) {
    const first=link(s,row);
    if(first.buyingPrice!==row.buyingPrice || first.packTree!==row.packTree)
      s.catalogWarnings.push({stock:row.id,reason:"Existing location rate or pack differs"});
  }
  const sorted=[...s.products].sort((a,b)=>a.id-b.id);
  const barcodes=new Set(sorted.map(p=>p.barcode).filter(Boolean));
  for(const p of sorted) {
    const sku=String(s.nextProductCode++).padStart(3,"0");
    if(barcodes.has(sku)) throw Error("Resolve barcode conflict before renumbering: "+sku);
    s.codeHistory.push({id:p.id,previous:p.sku,sku});
    remember(s,p);
    p.sku=sku;
    p.revision=1;
    if(p.unit==="kg" && p.defaultQty && p.defaultQty!==1) {
      p.reviewRecipe=true;
      s.catalogWarnings.push({product:p.id,reason:"Review old weight default"});
    }
    p.unit="piece";
    if (!Number.isInteger(p.defaultQty)) p.defaultQty=1;
    if(p.isService) continue;
    const inputs=p.recipe.map(([id])=>source(s,id));
    if (p.terminal==="Butcher") p.station=p.station==="Kitchen" || inputs.some(i=>i.store==="Kitchen") ? "Kitchen":"Direct";
    if (p.terminal==="Both") p.station="Kitchen";
    p.mixStations = p.terminal==="Butcher" && p.station==="Kitchen";
    route(p.terminal,p.station,s);
    p.recipe=p.recipe.map(([id,q],i)=>{
      const from=inputs[i];
      const mixed=p.mixStations;
      const store=mixed?from.store:p.station==="Direct"?"Butcher":p.station;
      if (mixed && !inventory.locationsOf(s).includes(store)) throw Error("Review ingredient source for "+p.name);
      const dest=at(s,from,store);
      if(dest.id!==id) s.catalogWarnings.push({product:p.id,from:id,to:dest.id,reason:"Route correction"});
      return [dest.id,q];
    });
  }
  s.productRulesVersion=2;
  return true;
}
module.exports={link,source,at,syncDefinition,code,remember,versionFor,route,recipe,migrate,same,mixMode};
