// Use integer hundredths of one percent and cents on both sides of checkout.
const GebetaVIP = (() => {
  const rate=(rules,terminal,id)=>rules?.products?.[id] ?? rules?.products?.[String(id)] ?? rules?.[terminal] ?? rules?.general ?? 0;
  function unit(cents,bps) {
    const amount=Math.round(cents*(10000+bps)/10000);
    if(!Number.isSafeInteger(amount)||amount<0)throw Error("Invalid VIP price");
    return amount;
  }
  function fixedPrice(value) {
    const text = String(value ?? "").trim();
    if (!text) return null;
    if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(text) || Number(text) <= 0)
      throw Error("Enter a positive VIP price in Birr with up to two decimals");
    return Math.round(Number(text) * 100);
  }
  function price(rules,terminal,id,base) {
    const fixed=rules?.fixedPrices?.[id]??rules?.fixedPrices?.[String(id)];
    return fixed ?? unit(base,rate(rules,terminal,id));
  }
  function percent(value){
    if(value==null||String(value).trim()==="")return null;
    if(!/^\d+(\.\d{1,2})?$/.test(String(value))||Number(value)>1000)
      throw Error("Enter a percentage from 0 to 1000 with up to two decimal places");
    return Math.round(Number(value)*100);
  }
  function configure(s,c){
    const prev=s.vip||{version:0,general:0,products:{}};
    const next={version:prev.version+1,general:percent(c.general)??0,Main:percent(c.Main),Butcher:percent(c.Butcher),products:{}};
    for(const [id,v] of Object.entries(c.products||{})){
      if(!s.products.some(p=>String(p.id)===id))throw Error("Unknown VIP product");
      const n=percent(v);
      if(n!==null)next.products[id]=n;
    }
    // Older settings clients only send percentages. Preserve fixed prices
    // unless a client provides the complete replacement map.
    next.fixedPrices = {...prev.fixedPrices};
    if (c.fixedPrices !== undefined) {
      if (!c.fixedPrices || typeof c.fixedPrices !== "object" || Array.isArray(c.fixedPrices))
        throw Error("Invalid VIP prices");
      next.fixedPrices = {};
      const ids = new Set(s.products.map(p => String(p.id)));
      for (const [id, value] of Object.entries(c.fixedPrices)) {
        if (!ids.has(id)) throw Error("Unknown VIP product");
        const cents = fixedPrice(value);
        if (cents != null) next.fixedPrices[id] = cents;
      }
    }
    (s.vipHistory||=[]).push(prev);
    s.vip=next;
  }
  return {rate,unit,price,fixedPrice,percent,configure};
})();
if(typeof module!=="undefined")module.exports=GebetaVIP;
