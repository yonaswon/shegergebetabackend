const { dateAt, start, businessDate } = require("./business");
const { timingSafeEqual } = require("node:crypto");
function receipts(db) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS cenet_receipts(code TEXT PRIMARY KEY, issued INTEGER, day TEXT, amount INTEGER, void INTEGER); CREATE TABLE IF NOT EXISTS cenet_sync(id INTEGER PRIMARY KEY, since INTEGER, synced INTEGER)",
  );
  function receive(s, c) {
    const token = process.env.SG_CENET_TOKEN || "",
      given = String(c.token || "");
    if (
      token.length < 32 ||
      Buffer.byteLength(token) !== Buffer.byteLength(given) ||
      !timingSafeEqual(Buffer.from(token), Buffer.from(given))
    )
      throw Error("Reader not authorized");
    if (!s?.dailyConfig) throw Error("Configure daily operations first");
    const now = Date.now(),
      cutoff = s.dailyConfig.cutoff;
    db.prepare("INSERT OR IGNORE INTO cenet_sync VALUES(1,?,NULL)").run(
      start(dateAt(now, cutoff), cutoff),
    );
    const { since } = db
      .prepare("SELECT since FROM cenet_sync WHERE id=1")
      .get();
    if (c.type === "sync")
      db.prepare("UPDATE cenet_sync SET synced=? WHERE id=1").run(now);
    else if (c.type === "receipt") {
      const { code, issued, amount, voided } = c;
      if (
        !/^CS_[A-Za-z0-9_.-]{1,140}$/.test(code) ||
        !Number.isSafeInteger(issued) ||
        issued > now + 300000 ||
        !Number.isSafeInteger(amount) ||
        amount < 0 ||
        typeof voided !== "boolean"
      )
        throw Error("Invalid receipt");
      // Historical receipts are backfilled into their own business day, so the
      // first connection date no longer discards older invoices from the export.
      const day = businessDate(s.dailyConfig, issued);
      const old = db
        .prepare("SELECT * FROM cenet_receipts WHERE code=?")
        .get(code);
      if (old && !voided && (old.amount !== amount || old.issued !== issued)) {
        if (!old.void) throw Error("Conflicting receipt");
        // A void record arrived before its original: keep the receipt's own values.
        db.prepare(
          "UPDATE cenet_receipts SET issued=?,day=?,amount=? WHERE code=?",
        ).run(issued, day, amount, code);
      } else {
        db.prepare(
          "INSERT INTO cenet_receipts VALUES(?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET void=max(void,excluded.void)",
        ).run(code, issued, day, amount, +voided);
      }
    } else if (c.type !== "hello") throw Error("Unknown message");
    return { ok: true, since };
  }
  function summary(day) {
    const row = db
      .prepare(
        "SELECT count(*) AS count,coalesce(sum(amount),0) AS amount FROM cenet_receipts WHERE day=? AND void=0",
      )
      .get(day);
    const sync = db.prepare("SELECT * FROM cenet_sync WHERE id=1").get();
    return {
      ...row,
      ...sync,
      pending: !sync?.synced || Date.now() - sync.synced > 45000,
    };
  }
  const totals=()=>db.prepare("SELECT DISTINCT day FROM cenet_receipts").all();
  return { receive, summary, totals };
}
module.exports = receipts;
