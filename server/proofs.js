const { spawnSync } = require("node:child_process");
function protect(value, decrypt = false) {
  const operation = decrypt
    ? `[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($v),$null,'CurrentUser'))`
    : `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v),$null,'CurrentUser'))`;
  const cmd =
    "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$v=[Console]::In.ReadToEnd();[Console]::Out.Write(" +
    operation +
    ")";
  let x = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", cmd],
    { input: value, encoding: "utf8", windowsHide: true, timeout: 10000 },
  );
  if (x.status !== 0 || !x.stdout)
    throw Error("Windows credential protection failed");
  return x.stdout;
}
function normalize(data, bank, account) {
  const v = data.verification || {};
  if (data.outcome !== "success" || v.status !== "VERIFIED")
    throw Error("Verification is pending or unsuccessful");
  const accountInfo = v.receiver_account;
  const structured = accountInfo && typeof accountInfo === "object";
  const recipient = structured
    ? accountInfo.account_number
    : accountInfo || v.receiver?.account;
  const code = String(
    v.bank_name || accountInfo?.bank_name || "",
  ).toUpperCase();
  const ref = String(v.reference_number || "")
    .trim()
    .toUpperCase();
  const receiver = String(recipient || "").replace(/\s/g, "");
  const receiverBank = String(accountInfo?.bank_name || code).toUpperCase();
  const domestic = ["CBE", "CBEBIRR", "BOA", "TELEBIRR", "AWASH", "DASHEN"];
  // Merchant responses can omit currency and identify the originating bank separately.
  const assumedETB =
    v.currency == null &&
    structured &&
    !!accountInfo.id &&
    domestic.includes(receiverBank) &&
    domestic.includes(code);
  const match =
    (assumedETB || v.currency === "ETB") &&
    !v.is_duplicate &&
    !!receiver &&
    (bank === "COMPANY"
      ? structured && !!accountInfo.id && !!accountInfo.bank_name
      : receiver === account && bank === receiverBank);
  if (
    !ref ||
    !v.id ||
    !code ||
    !/^\d{1,10}(\.\d{1,2})?$/.test(String(v.amount)) ||
    Number(v.amount) <= 0
  )
    throw Error("Incomplete verification record");
  return {
    ref,
    bank: code,
    receiverBank,
    assumedETB,
    receiverId: accountInfo?.id || null,
    receiverName: String(accountInfo?.account_name || ""),
    verifiedAt: v.verified_at,
    employee: v.employee_id || v.employee?.id,
    provider: String(v.id),
    amount: v.amount,
    state: match ? "Verified" : "Review",
    sender: String(
      v.payer?.official_receipt?.name ||
        v.payer?.ocr?.name ||
        v.from_name ||
        v.sender_name ||
        v.sender?.name ||
        "",
    ),
    destination: receiver.slice(-4),
    transactionDate: String(v.transaction_date || ""),
  };
}
const pages = new Map();
async function pageRequest(config, path) {
  const cacheKey = require("crypto")
    .createHash("sha256")
    .update(config?.secret || "")
    .update(path)
    .digest("hex");
  const cached = pages.get(cacheKey);
  if (cached && cached.until > Date.now()) return cached.data;
  const data = await request(config, path);
  for (const [k, v] of pages) if (v.until < Date.now()) pages.delete(k);
  if (pages.size >= 12) pages.delete(pages.keys().next().value);
  pages.set(cacheKey, { data, until: Date.now() + 10000 });
  return data;
}
async function request(config, path) {
  if (!config) throw Error("Set up PayProof in Settings");
  const token = protect(config.secret, true);
  let response;
  try {
    response = await fetch("https://api.payproof.et/api/merchant/v1/" + path, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(7000),
    });
  } catch {
    throw Error("PayProof unreachable. Retry when online.");
  }
  if (!response.ok)
    throw Error("PayProof request failed (" + response.status + ")");
  return response.json();
}
async function lookup(config, id) {
  if (!/^\d{1,18}$/.test(String(id))) throw Error("Select a verification");
  const row = normalize(
    await request(config, "verifications/" + id + "/"),
    config.bank,
    config.account,
  );
  if (row.provider !== String(id)) throw Error("Verification ID mismatch");
  return row;
}
async function list(config, q, proofs) {
  if (q.test) {
    const result = await request(config, "employees/");
    if (!Array.isArray(result.employees))
      throw Error("Unexpected PayProof response");
    return { employees: result.employees.length };
  }
  if (
    ![q.from, q.to].every((x) => /^\d{4}-\d\d-\d\d$/.test(x)) ||
    q.from > q.to
  )
    throw Error("Invalid date range");
  const params = new URLSearchParams({
    date_field: q.field === "verified_at" ? q.field : "transaction_date",
    date_from: q.from,
    date_to: q.to,
    page: String(Math.max(1, parseInt(q.page) || 1)),
    page_size: "100",
    include_images: "false",
    sort_by: "transaction_date",
    sort_dir: "desc",
  });
  for (const k of ["bank_name", "employee_id", "status"])
    if (q[k]) params.set(k, q[k]);
  const data = await pageRequest(config, "verifications/?" + params);
  if (!Array.isArray(data.verifications))
    throw Error("Unexpected PayProof response");
  const rows = data.verifications.map((entry) => {
    const v = entry.verification || {};
    let row;
    try {
      row = normalize(entry, config.bank, config.account);
    } catch {
      row = {
        provider: String(v.id || ""),
        ref: String(v.reference_number || ""),
        bank: String(v.bank_name || ""),
        amount: v.amount || 0,
        state:
          v.status === "VERIFIED" ? "Review" : String(v.status || "Review"),
        transactionDate: v.transaction_date,
      };
    }
    const p = proofs.find(
      (p) =>
        p.provider === row.provider ||
        (p.bank === row.bank && p.ref === row.ref),
    );
    if (p && p.state !== "Verified") row.state = p.state;
    return { ...row, amount: Math.round(Number(row.amount) * 100) };
  });
  return {
    rows,
    next: data.has_more ? data.next_page : null,
    total: data.total_count,
  };
}
module.exports = { protect, normalize, lookup, list };
