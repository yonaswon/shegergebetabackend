// Only collections with stable order are eligible. Credentials, permissions,
// configuration and all other fields always come from the current server.
const {createHash}=require("node:crypto");
const fields=["sales","moves","journals","tickets","audit","purchases","products","stock","materials","cashEvents"];
const width=48;
function ordered(value){
  if(Array.isArray(value))return value.map(ordered);
  if(value && typeof value==="object"){
    const out=Object.create(null);
    for(const k of Object.keys(value).sort())out[k]=ordered(value[k]);
    return out;
  }
  return value;
}
function digest(rows){
  // The Elixir relay may change the order of JSON object keys.
  return createHash("sha256").update(JSON.stringify(ordered(rows))).digest("hex");
}
function manifest(snapshot){
  const hashes={};
  for(const field of fields){
    const rows=snapshot[field];
    if(!Array.isArray(rows)||!rows.length)continue;
    hashes[field]=[];
    for(let start=0;start<rows.length;start+=width)
      hashes[field].push(digest(rows.slice(start,start+width)));
  }
  return hashes;
}
function encode(snapshot,known){
  const base={...snapshot},blocks={};
  for(const field of fields){
    const rows=base[field];
    if(!Array.isArray(rows)||!Array.isArray(known?.[field]))continue;
    const parts=[];
    for(let i=0;i<rows.length;i+=width){
      const chunk=rows.slice(i,i+width);
      const hash=known[field][parts.length];
      parts.push(typeof hash==="string" && hash===digest(chunk)?hash:chunk);
    }
    delete base[field];
    blocks[field]=parts;
  }
  return {format:"office-blocks-1",base,blocks};
}
function decode(reply,current,known){
  if(reply?.format!=="office-blocks-1")return reply;
  const snapshot={...reply.base};
  for(const [field,parts] of Object.entries(reply.blocks)){
    if(!fields.includes(field)||!Array.isArray(parts))throw Error("Unexpected sync collection");
    snapshot[field]=parts.flatMap((part,index)=>{
      if(Array.isArray(part))return part;
      if(typeof part!=="string"||known?.[field]?.[index]!==part)
        throw Error("Saved records changed during sync");
      return current[field].slice(index*width,(index+1)*width);
    });
  }
  return snapshot;
}
module.exports={manifest,encode,decode};
