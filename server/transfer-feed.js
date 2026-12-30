const { dateAt } = require("./business");
const { request, normalize } = require("./proofs");
async function employees(config) {
  const r = await request(config, "employees/");
  if (!Array.isArray(r.employees)) throw Error("Invalid employee list");
  return r.employees
    .map((e) => ({
      id: String(e.id ?? e.employee_id),
      name: String(e.name || e.full_name || e.username || e.id),
    }))
    .filter((e) => /^\d+$/.test(e.id));
}
async function fetchRows(config, id, date, cutoff, get = request) {
  const rows = [],
    seen = new Set(),
    pages = new Set(),
    providers = new Set();
  const shift = (n) =>
    new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
  let page = 1;
  while (page) {
    if (pages.has(page) || pages.size > 200)
      throw Error("Incomplete transfer pages");
    pages.add(page);
    const params = new URLSearchParams({
      employee_id: id,
      date_from: shift(-1),
      date_to: shift(1),
      date_field: "transaction_date",
      status: "VERIFIED",
      page,
      page_size: 100,
      include_images: false,
      sort_by: "transaction_date",
      sort_dir: "desc",
    });
    const response = await get(config, "verifications/?" + params);
    if (
      !Array.isArray(response.verifications) ||
      (response.has_more && !response.next_page)
    )
      throw Error("Incomplete PayProof results");
    for (const entry of response.verifications) {
      const r = normalize(entry, config.bank, config.account);
      // The list contract can omit employee_id when employee_id filters the request.
      if (r.employee != null && String(r.employee) !== String(id))
        throw Error("Unexpected PayProof employee");
      // PayProof status VERIFIED is authoritative. Receiver/account metadata is
      // only a matching hint and must never discard an approved transfer.
      if (!r.verified) continue;
      const time = Date.parse(
        r.transactionDate.replace(
          /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d(?:\.\d+)?)$/,
          "$1T$2+03:00",
        ),
      );
      if (!Number.isFinite(time)) throw Error("Missing transfer date");
      const key = r.bank + "/" + r.ref;
      if (
        (typeof cutoff === "object"
          ? require("./business").businessDate(cutoff, time)
          : dateAt(time, cutoff)) !== date ||
        seen.has(key) ||
        providers.has(r.provider)
      )
        continue;
      providers.add(r.provider);
      seen.add(key);
      rows.push({
        date,
        time,
        provider: r.provider,
        bank: r.bank,
        ref: r.ref,
        amount: Math.round(+r.amount * 100),
        receiverReview: r.state !== "Verified",
        ...(r.state !== "Verified" ? { review: r.receiverMissing ? "Receiver account missing" : "Receiver account mismatch" } : {}),
      });
    }
    page = response.has_more ? response.next_page : null;
  }
  return rows;
}
const running = new Map();
async function refresh(store, state, date, opts = {}) {
  const cfg = state.dailyConfig;
  if (!cfg || !state.payproof) return false;
  const force = opts.force === true;
  const changed = [];
  for (const terminal of ["Main", "Butcher"]) {
    const id = cfg[terminal];
    if (!id) continue;
    const key = date + terminal + id;
    if (running.has(key)) { changed.push(false); continue; }
    const prev = state.transferFeed?.[date]?.[terminal];
    if (
      !force &&
      prev?.id === id &&
      Date.now() - prev.checked < (prev.failed ? 15000 : 4000)
    ) { changed.push(false); continue; }
    running.set(key, true);
    try {
      const rows = await fetchRows(state.payproof, id, date, cfg);
      store.recordFeed(date, terminal, id, rows);
      changed.push(true);
    } catch (error) {
      store.recordFeed(date, terminal, id, null);
      // Fail this batch once. The next five-second poll starts normally.
      if (error.code === "PAYPROOF_OFFLINE") throw error;
      changed.push(false);
    } finally {
      running.delete(key);
    }
  }
  return changed.some(Boolean);
}
async function refreshDays(store, state, dates, opts = {}) {
  let any = false;
  for (const date of [...new Set(dates)].filter(Boolean).sort()) {
    if (await refresh(store, state, date, opts)) any = true;
  }
  return any;
}
function daysSince(state, today) {
  const since = state.dailyConfig?.since;
  if (!since || !today) return [];
  const out = [];
  let t = Date.parse(since + "T00:00:00Z"), end = Date.parse(today + "T00:00:00Z");
  while (t <= end && out.length < 400) {
    out.push(new Date(t).toISOString().slice(0, 10));
    t += 86400000;
  }
  return out;
}
module.exports = { employees, fetchRows, refresh, refreshDays, daysSince };
