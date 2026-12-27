// A reporting date names the start of the interval, even after midnight.
// Addis Ababa is UTC+03:00 year round. Never use the device's time zone.
const SalesDay = (() => {
  const hour = 3600000;
  function instant(value) {
    if (typeof value === "number") return value;
    if (!value) return NaN;
    const text = String(value).trim();
    if (/^\d{13}$/.test(text)) return Number(text);
    if (!/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d/.test(text)) return NaN;
    const iso = text.replace(" ", "T");
    return Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : iso + "+03:00");
  }
  function key(sale, cutoff = 6) {
    const ms = instant(sale.time);
    return Number.isFinite(ms)
      ? new Date(ms + (3 - cutoff) * hour).toISOString().slice(0,10)
      : sale.businessDate || sale.date;
  }
  function local(value) {
    const ms = instant(value);
    return Number.isFinite(ms) ? new Date(ms + 3 * hour).toISOString().slice(0,16).replace("T"," ") : "";
  }
  function period(from, through, cutoff = 6) {
    if (!from && !through) return "All business days";
    const time = Number(cutoff) === 0 ? " 00:00" : " 06:00";
    const end = through && new Date(Date.parse(through+"T00:00:00Z")+86400000).toISOString().slice(0,10);
    return (from ? from + time : "Earliest") + " to " + (end ? end + time : "Latest") + " · Addis Ababa";
  }
  return {instant,key,local,period};
})();
if (typeof module !== "undefined") module.exports = SalesDay;
