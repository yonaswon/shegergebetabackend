const hour = 3600000;
const ADDIS_OFFSET_MS = 3 * hour;
function dateAt(ms = Date.now(), cutoff = 6) {
  return new Date(ms + (3 - cutoff) * hour).toISOString().slice(0, 10);
}
/** ISO timestamp written with the Africa/Addis_Ababa (+03:00) offset. */
function addisIso(value = Date.now()) {
  const ms =
    typeof value === "number"
      ? value
      : value instanceof Date
        ? value.getTime()
        : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + ADDIS_OFFSET_MS).toISOString().replace("Z", "+03:00");
}
const start = (date, cutoff = 6) =>
  Date.parse(date + "T00:00:00Z") + (cutoff - 3) * hour;
function split(from, to, cutoff = 6) {
  const result = [];
  for (let t = from; t < to;) {
    const date = dateAt(t, cutoff),
      end = Math.min(to, start(date, cutoff) + 24 * hour);
    result.push({ date, minutes: (end - t) / 60000 });
    t = end;
  }
  return result;
}
function scheduled(s, now = Date.now()) {
  const { resolveShift } = require("./attendance");
  const result = [];
  for (const person of s.people.filter(
    (p) => p.active && p.role === "Waiter",
  )) {
    for (const day of [dateAt(now, 0), dateAt(now - 24 * hour, 0)]) {
      const shift = resolveShift(s, person.id, day)?.shift;
      const wd = new Date(day).getUTCDay();
      for (const seg of shift?.segments || []) {
        if (!seg.days.includes(wd)) continue;
        const from = Date.parse(day + "T" + seg.start + ":00+03:00");
        let to = Date.parse(day + "T" + seg.end + ":00+03:00");
        if (to <= from) to += 24 * hour;
        if (from <= now && now < to) result.push(person.id);
      }
    }
  }
  return [...new Set(result)];
}
// An operational drawer can start a new cash period without rewriting the
// original double-entry journals, sales, bank records or closed-day reports.
function activeDrawerEntry(s, account, j) {
  const start = s.ops?.butcherDrawerSince;
  return +account !== 1020 || !start || j.date >= start;
}
function open(s, date) {
  if (!s.dailyConfig) return;
  if (s.opsReplica) {
    if (!s.opsReplica.days.some((x) => x.date === date))
      s.opsReplica.days.push({ date, status: "Open", auto: true });
    return;
  }
  const o = s.ops;
  const current = o.days.find((d) => d.date === date);
  if (current?.status === "Open" && date >= s.dailyConfig.since) {
    current.dailyV2 = false;
    current.automaticSales = true;
  }
  const balance = (a) =>
    s.journals
      .filter((j) => j.state === "Posted" && activeDrawerEntry(s, a, j))
      .flatMap((j) => j.lines)
      .reduce((n, [id, v]) => (id === a ? n + v : n), 0);
  const opening = balance(1010),
    butcher = balance(1020);
  // The boundary closes the reporting period, never a physical count or handover.
  for (const old of o.days.filter(
    (x) => x.date < date && x.status === "Open" && x.automaticSales,
  )) {
    Object.assign(old, {
      status: (o.auditLosses||[]).some(r=>r.businessDay===old.date && ["Pending","Penalty required"].includes(r.status))
        ? "Review" : "Closed",
      auditStores: require("./inventory").locationsOf(s),
      closedBy: "System",
      closed: new Date(start(date, s.dailyConfig.cutoff)).toISOString(),
      auto: true,
      expected: [opening, butcher],
      diff: [0, 0],
      hold: 0,
      reserved: [
        [1010, 0],
        [1020, 0],
      ],
      snapshot: s.stock
        .filter((i) => ["Bar", "Butcher"].includes(i.store))
        .map(({ id, q, cost, store, name, unit }) => ({
          id,
          q,
          cost,
          store,
          name,
          unit,
        })),
    });
  }
  if (current) return;
  o.days.push({
    id: o.days.length + 1,
    date,
    status: "Open",
    auto: true,
    automaticSales: true,
    dailyV2: false,
    actor: "System",
    opening,
    butcher,
    previous: [opening, butcher],
    differences: [0, 0],
    workingCash: o.workingCash ?? o.days.at(-1)?.workingCash ?? 0,
    target: o.settings.target,
    opened: new Date(start(date, s.dailyConfig.cutoff)).toISOString(),
    settings: { ...o.settings },
    checks: {},
    history: [],
  });
}
function cutoffAt(cfg, ms) {
  if (!cfg?.cutoffs?.length) return cfg?.cutoff ?? 6;
  return (
    cfg.cutoffs.findLast((item) => item.at <= ms)?.value ?? cfg.cutoffs[0].value
  );
}
function businessDate(cfg, ms = Date.now()) {
  return dateAt(ms, cutoffAt(cfg, ms));
}
// A business date is a reporting key. Never rewrite the voucher or journal date.
const SalesDay = require("../desktop/ui/sales-day");
function saleDate(cfg, sale) {
  return cfg ? SalesDay.key(sale, cfg.cutoff) : sale.date;
}
// The December 26 opening is the reconciled baseline. Keep the original
// funding and journals intact. Recompute each day's loss once, even if a
// previous day's PayProof feed, delivery match or offline voucher changes.
const workingSince = "2026-12-26";
// Group by the original business date, even when acceptance crosses cutoff.
function counterTransfers(s) {
  const byDay=new Map();
  for(const t of s.ops?.transfers||[]){
    if(!["Accepted","Received","Pending","Disputed","In transit"].includes(t.status))continue;
    if(!byDay.has(t.date))byDay.set(t.date,{Main:{sent:0,incoming:0},Butcher:{sent:0,incoming:0}});
    const day=byDay.get(t.date);
    if(!["Accepted","Received"].includes(t.status)){day.pending=true;continue}
    const from=t.from==="Main"?"Main":"Butcher";
    day[from].sent+=t.amount;
    day[from==="Main"?"Butcher":"Main"].incoming+=t.amount;
  }
  return byDay;
}
function workingDays(s, today) {
  const cfg=s.dailyConfig, o=s.ops, days=new Map();
  if (!cfg || !o) return days;
  const since=cfg.since>workingSince?cfg.since:workingSince;
  const inRange=date=>date>=since && date<=today;
  const get=date=>{
    if(!days.has(date)) days.set(date,{date,sales:0,refunds:0,advances:0,adjustments:0});
    return days.get(date);
  };
  get(today);
  for(const d of o.days||[]) if(inRange(d.date)) get(d.date);
  for(const date of Object.keys(s.transferFeed||{})) if(inRange(date)) get(date);
  const movements=counterTransfers(s);
  for(const date of movements.keys())if(inRange(date))get(date);
  const mainSales=new Set();
  for(const x of s.sales) {
    if(x.terminal!=="Main" || x.deliveryAppId || x.tender==="delivery" || x.state==="Cancelled") continue;
    mainSales.add(x.id);
    const date=saleDate(cfg,x);
    if(!inRange(date) && date!==today || !x.dailyVersion) continue;
    const row=get(date),feed=s.transferFeed?.[date]?.Main;
    const amount=x.state==="Pending"?(x.cash||0)+(x.bank||0):x.due;
    // Never release today's unverified sales to a cashier.
    if(date===today && cfg.Main && !(feed?.id===cfg.Main && feed.synced && Date.parse(x.time)<=feed.synced)) continue;
    row.sales+=amount;
  }
  for(const r of s.returns||[]) {
    if(!r.refundedAt || !mainSales.has(r.sale)) continue;
    const date=r.businessDate||businessDate(cfg,Date.parse(r.refundedAt));
    if(inRange(date)||date===today) get(date).refunds+=r.refundAmount??r.amount??0;
  }
  for(const e of o.events||[]) {
    if(!inRange(e.date)) continue;
    if(e.from===1140 && e.to===1010)get(e.date).fromWallet=(get(e.date).fromWallet||0)+e.amount;
    if([2070,1140].includes(e.from) && e.to===1010 || e.kind==="receiveReserve") get(e.date).advances+=e.amount;
    if(e.kind==="Fund change") get(e.date).adjustments+=e.to===1010?e.amount:-e.amount;
  }
  // Walk funding backwards from the actual funded balance, independent of
  // reserve targets or missing business days. Then carry deficits forward.
  const ordered=[...days.values()].sort((a,b)=>a.date.localeCompare(b.date));
  let funded=o.workingCash??0,loss=0;
  for(let i=ordered.length-1;i>=0;i--) {
    const row=ordered[i];
    row.funded=funded;
    funded-=row.advances+row.adjustments;
  }
  for(const row of ordered) {
    const feed=s.transferFeed?.[row.date]?.Main;
    const mapped=cfg.Main && feed?.id===cfg.Main;
    const transfers=mapped?feed.posted||0:0;
    const movement=movements.get(row.date)?.Main;
    row.net=row.sales-transfers-row.refunds-(movement?.sent||0)+(movement?.incoming||0);
    row.deficit=Math.min(0,row.net);
    row.total=row.funded+loss;
    row.opening=row.total-row.advances-row.adjustments;
    row.closing=row.total+row.deficit;
    loss+=row.deficit;
  }
  return days;
}
function mainMoney(s,date,days) {
  if (!s.dailyConfig || !s.ops) return null;
  const issued = s.people.reduce((sum, p) =>
    sum + (p.role === "Waiter" ? Math.max(0, p.cash || 0) : 0), 0);
  const row=(days||workingDays(s,date)).get(date);
  if(s.ops.workingCash==null && row.closing>=0)return null;
  const float=row.total-issued, cashSales=row.net;
  let reserved=0;
  for (const t of s.ops.transfers || []) {
    if (t.status === "Pending" && t.from === "Main") reserved += t.amount;
  }
  const accepted = (s.ops.cashCollections || []).reduce((n, row) =>
    n + (row.businessDay === date && row.terminal === "Main" ? row.amount : 0), 0);
  const missing=(s.ops.auditLosses||[]).reduce((n,r)=>n+(r.businessDay===date && r.kind==="cash" &&
    r.location==="Main" && ["Approved","Penalty"].includes(r.status) ? r.amount : 0),0);
  const drawer = float + cashSales - accepted - missing;
  return {
    funded: row.total,
    issued,
    working: float + row.deficit,
    drawer: Math.max(0, drawer),
    available: Math.max(0, drawer - reserved),
    reserved,
  };
}
module.exports = {
  activeDrawerEntry,
  counterTransfers,
  mainMoney,
  workingDays,
  dateAt,
  addisIso,
  start,
  scheduled,
  split,
  open,
  cutoffAt,
  businessDate,
  saleDate,
};
