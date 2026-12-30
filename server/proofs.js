const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PREFIX = "sgc1.";
let cachedKey = null;
let cachedKeyPath = "";

function keyPath() {
  if (process.env.SG_CREDENTIAL_KEY_FILE) return path.resolve(process.env.SG_CREDENTIAL_KEY_FILE);
  if (process.env.SG_KEY) return path.resolve(process.env.SG_KEY);
  const root = process.env.SG_TEST_ROOT
    ? process.env.SG_TEST_ROOT
    : process.env.SG_DB
      ? path.dirname(path.resolve(process.env.SG_DB))
      : path.join(process.cwd(), "data");
  return path.join(root, "bridge.key");
}

function credentialKey() {
  const file = keyPath();
  if (cachedKey && cachedKeyPath === file) return cachedKey;
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8").trim();
  } catch {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      raw = crypto.randomBytes(32).toString("base64url");
      fs.writeFileSync(file, raw, { mode: 0o600, flag: "wx" });
    } catch {
      raw = fs.readFileSync(file, "utf8").trim();
    }
  }
  if (!raw) throw Error("Credential protection key is empty");
  cachedKey = crypto.createHash("sha256").update("shegergebeta-credential-v1\0").update(raw).digest();
  cachedKeyPath = file;
  return cachedKey;
}

function windowsDpapi(value, decrypt) {
  const helper = path.join(__dirname, "..", ".tools", "windows", "GebetaCrypto.exe");
  if (fs.existsSync(helper)) {
    let x = spawnSync(helper, [decrypt ? "unprotect" : "protect"], {
      input: value,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    if (x.status !== 0 || !x.stdout)
      throw Error("Windows credential protection failed" + (x.stderr ? ": " + String(x.stderr).trim() : ""));
    return x.stdout;
  }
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

/**
 * Encrypt credentials for storage with a server-local AES-256-GCM key.
 * The key file is derived from the pairing key when present, so it works on
 * both the Linux server and Windows workstations without DPAPI/PowerShell.
 * Legacy Windows DPAPI values remain readable on Windows.
 */
function protect(value, decrypt = false) {
  const text = String(value ?? "");
  if (decrypt && text.startsWith(PREFIX)) {
    try {
      const [iv, tag, data] = text.slice(PREFIX.length).split(".");
      if (!iv || !tag || !data) throw Error("invalid envelope");
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        credentialKey(),
        Buffer.from(iv, "base64url"),
      );
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([
        decipher.update(Buffer.from(data, "base64url")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      throw Error("Stored credential could not be decrypted on this server. Set it again in Settings.");
    }
  }
  if (decrypt) {
    if (process.platform === "win32") return windowsDpapi(text, true);
    throw Error("Stored credential was protected on another server. Set it again in Settings.");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", credentialKey(), iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return (
    PREFIX +
    [iv.toString("base64url"), tag.toString("base64url"), data.toString("base64url")].join(".")
  );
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
    // PayProof approval is authoritative for daily totals. Account matching is
    // kept as a separate flag so missing receiver metadata never drops a
    // verified transfer from the counter feed.
    verified: true,
    accountMatch: !!match,
    receiverMissing: !receiver,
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
      signal: AbortSignal.timeout(3500),
    });
    if (response.ok) return await response.json();
  } catch {
    throw Object.assign(Error("PayProof unreachable. Retry when online."), {code:"PAYPROOF_OFFLINE"});
  }
  const error = Error("PayProof request failed (" + response.status + ")");
  if (response.status >= 500 || response.status === 429) error.code = "PAYPROOF_OFFLINE";
  throw error;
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
module.exports = { windowsDpapi, request, protect, normalize, lookup, list };
