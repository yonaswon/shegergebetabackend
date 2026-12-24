// Use integer hundredths of one percent and cents on both sides of checkout.
const GebetaVIP = (() => {
  const rate=(rules,terminal,id)=>rules?.products?.[id] ?? rules?.[terminal] ?? rules?.general ?? 0;
  function unit(cents,bps) {
    const amount=Math.round(cents*(10000+bps)/10000);
    if(!Number.isSafeInteger(amount)||amount<0)throw Error("Invalid VIP price");
    return amount;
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
    (s.vipHistory||=[]).push(prev);
    s.vip=next;
  }
  return {rate,unit,percent,configure};
})();
if(typeof module!=="undefined")module.exports=GebetaVIP;
