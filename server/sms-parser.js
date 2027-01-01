// Parses Ethiopian bank / wallet SMS using the catalog learned from Totals
// (MIT, https://github.com/detached-space/totals) and device-tested extensions.
// Pure module: no database or network access.
const fs = require("node:fs");
const path = require("node:path");

let catalogCache = null;
const regexCache = new Map();
const bankIndexCache = new Map();

function getCatalog() {
  if (!catalogCache) {
    const file = path.join(__dirname, "sms", "catalog.json");
    catalogCache = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  return catalogCache;
}

function normalizeToken(value) {
  return String(value == null ? "" : value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function compileRegex(regex, flags = "ims") {
  const key = flags + "\u0000" + regex;
  if (!regexCache.has(key)) regexCache.set(key, new RegExp(regex, flags));
  return regexCache.get(key);
}

function bankFromSender(sender, catalog = getCatalog()) {
  const normalized = normalizeToken(sender);
  if (!normalized) return null;
  if ((catalog.ignoreSenderPatterns || []).some((p) => normalized === normalizeToken(p) || normalized.startsWith(normalizeToken(p)))) return null;
  let best = null;
  for (const bank of catalog.banks) {
    for (const exact of bank.exactAliases || []) {
      if (normalized === normalizeToken(exact)) {
        const score = 10000 + normalized.length;
        if (!best || score > best.score) best = { bank, score, exact: true };
      }
    }
    for (const alias of bank.aliases || []) {
      const norm = normalizeToken(alias);
      if (!norm || norm.length < 5) continue;
      if (normalized === norm || normalized.startsWith(norm)) {
        const exact = normalized === norm;
        const score = (exact ? 5000 : 1000) + norm.length;
        if (!best || score > best.score || (score === best.score && norm.length > best.aliasLength)) {
          best = { bank, score, exact, aliasLength: norm.length };
        }
      }
    }
  }
  return best ? best.bank : null;
}

function resolveBank(sender, catalog = getCatalog()) {
  const bank = bankFromSender(sender, catalog);
  return bank ? { id: bank.id, key: bank.key, name: bank.name, shortName: bank.shortName, bank } : null;
}

function patternsForBank(bankKey, catalog = getCatalog()) {
  if (!bankIndexCache.has(bankKey)) {
    const list = catalog.patterns
      .map((p, index) => ({ p, index }))
      .filter((x) => x.p.bankKey === bankKey)
      .sort((a, b) => (a.p.priority ?? 10) - (b.p.priority ?? 10) || a.index - b.index)
      .map((x) => x.p);
    bankIndexCache.set(bankKey, list);
  }
  return bankIndexCache.get(bankKey);
}

const URL_RE = /https?:\/\/[^\s<>"']+/gi;
const BAD_LINK_HOSTS = /(?:^|\.)(?:forms\.gle|bit\.ly|tiny\.one|shorturl\.at|t\.me|facebook\.com|instagram\.com|tiktok\.com|youtube\.com|youtu\.be|x\.com|twitter\.com|linkedin\.com|play\.google\.com|apps\.apple\.com|appgallery\.huawei\.com|onelink\.to|whatsapp\.com|mcnpkmnf81rz7s-0mxl8ql8p6yz8\.pub\.sfmc-content\.com|mpesaconsumerappet\.page\.link)$/i;

function cleanUrl(raw) {
  if (!raw) return null;
  let value = String(raw).trim().replace(/[\].,;:)\s]+$/g, "");
  // Keep balanced parentheses out of the tail; strip trailing punctuation only.
  try {
    const uri = new URL(value);
    if (!/^https?:$/i.test(uri.protocol)) return null;
    return uri.href;
  } catch {
    return null;
  }
}

function extractUrls(body) {
  const seen = new Set();
  const out = [];
  for (const m of String(body || "").matchAll(URL_RE)) {
    const cleaned = cleanUrl(m[0]);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function isReceiptHost(url, bank) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (BAD_LINK_HOSTS.test(host)) return false;
    if ((bank?.linkHosts || []).includes(host)) return true;
    return (getCatalog().linkHosts || []).includes(host);
  } catch {
    return false;
  }
}

const BAD_REFERENCE_WORDS = new Set([
  "is", "are", "was", "were", "be", "been", "being", "no", "number", "id", "ref",
  "reference", "to", "from", "for", "at", "on", "in", "by", "of", "and", "or", "the",
  "this", "that", "your", "with", "transaction", "account", "balance", "birr", "etb",
  "amount", "via", "using", "you", "has", "have", "had", "successfully", "transferred",
  "credited", "debited", "received", "paid", "sent", "bank", "message", "sms", "please",
]);

function normalizeCbeReference(value) {
  const text = String(value || "").trim();
  // CBE receipt URLs append a numeric branch code to the 12-character FT/TT reference.
  const m = text.match(/^((?:FT|TT|CFT|DTT)[A-Z0-9]{10})\d+$/i);
  return m ? m[1] : text;
}

function validReferenceValue(value) {
  if (value == null) return null;
  let text = String(value).trim().replace(/^[:：#-]+/, "").replace(/[.,;:]+$/, "");
  if (!text || text.length < 3 || text.length > 80) return null;
  if (/\s/.test(text) || !/^[A-Za-z0-9@._-]+$/.test(text)) return null;
  if (BAD_REFERENCE_WORDS.has(text.toLowerCase())) return null;
  if (text.length <= 3 && /^[A-Za-z]+$/.test(text)) return null;
  return normalizeCbeReference(text);
}
function extractReferenceFromBody(body) {
  const text = String(body || "").replace(/https?:\/\/\S+/gi, " ");
  const patterns = [
    /(?:transaction|txn|trx|transfer|payment|receipt|confirmation)\s*(?:id|no\.?|number|ref(?:erence)?)\s*(?:(?:is|was|[:：#-])\s*)?(?!(?:is|was|are|be|has|have|no|number|the)\b)([A-Z0-9@._-]{3,64})/gi,
    /(?:reference|ref|ft\s*ref(?:erence)?|receipt\s*(?:no\.?|number)|invoice\s*(?:no\.?|number)|confirmation\s*(?:code|number))\s*(?:(?:is|was|[:：#-])\s*)?(?!(?:is|was|no|number|the)\b)([A-Z0-9@._-]{3,64})/gi,
    /(?:የክፍያ|የግብይት|የሂሳብ\s*እንቅስቃሴ|የኮንትራት|የግዢ)\s*ቁጥር(?:ዎ)?\s*(?:፡|:|is)?\s*([A-Z0-9@._-]{3,64})/gi,
    /(?:ቁጥርዎ|ቁጠር|ግብይት\s*ቁጥር)\s*(?:፡|:|is)?\s*([A-Z0-9@._-]{3,64})/gi,
    /\b((?:FT|TT|CFT|DTT)[A-Z0-9]{5,})\b/gi,
  ];
  for (const re of patterns) {
    for (const match of text.matchAll(re)) {
      const ref = validReferenceValue(match[1] || match[0]);
      if (ref) return ref;
    }
  }
  return null;
}
function firstValidReference(fields, names) {
  for (const name of names) {
    const ref = validReferenceValue(fields[name]);
    if (ref) return ref;
  }
  return null;
}
const REFERENCE_FIELD_NAMES = [
  "reference", "ftReference", "transactionId", "transactionNumber", "txnId", "txnReference",
  "receiptNumber", "receiptNo", "invoiceNo", "paymentReference", "paymentRef", "referenceNo",
  "referenceNumber", "transactionReference", "confirmationCode", "transactionCode",
  "receiptId", "receiptRef", "originalReference", "billNumber", "loanId",
  "reference2", "reference3", "reversedReference",
];

const PLACEHOLDER_NAMES = new Set([
  "is", "was", "are", "were", "the", "a", "an", "your", "you", "account", "bank",
  "customer", "dear", "sir", "madam", "none", "null", "na", "n/a", "-", "--",
]);

function cleanPartyName(value) {
  if (value == null) return null;
  let text = String(value)
    .replace(/[\u00a0]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[:：,;.\-–—\s]+/, "")
    .replace(/[:：,;.\-–—\s]+$/, "");
  if (!text || text.length > 200) return null;
  if (PLACEHOLDER_NAMES.has(text.toLowerCase())) return null;
  return text;
}

function looksLikeAccount(value) {
  const text = String(value || "").trim();
  if (!text || text.length > 40) return false;
  if (!/^[+\d][\d\s*Xx\-/]*$/.test(text)) return false;
  if (/[A-Za-z]{2,}/.test(text)) return false;
  return (text.match(/\d/g) || []).length >= 4;
}

function firstPartyName(fields, names) {
  for (const name of names) {
    const value = cleanPartyName(fields[name]);
    if (!value) continue;
    if (looksLikeAccount(value)) continue;
    return value;
  }
  return null;
}

function firstAccountValue(fields, names) {
  for (const name of names) {
    const raw = fields[name];
    if (raw == null) continue;
    const value = String(raw).trim();
    if (!value) continue;
    if (looksLikeAccount(value) || /^[\dXx*\-/ ]{4,}$/.test(value)) return value;
  }
  return null;
}

function extraReferenceList(fields, primary) {
  const out = [];
  for (const name of REFERENCE_FIELD_NAMES) {
    const value = validReferenceValue(fields[name]);
    if (value && value !== primary && !out.includes(value)) out.push(value);
  }
  return out;
}

const CBE_RECEIPT_HOSTS = new Set([
  "apps.cbe.com.et",
  "apps.cbe.come.et",
  "mbreciept.cbe.com.et",
  "cbepay1.cbe.com.et",
]);

function extractReceiptToken(link) {
  if (!link) return null;
  try {
    const uri = new URL(link);
    const host = uri.hostname.toLowerCase();
    const segments = uri.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
    if (host === "mbreciept.cbe.com.et") {
      const token = (segments[0] || "").trim();
      if (/^[A-Za-z0-9_-]{6,}$/.test(token)) return token;
    }
    if (host === "cbepay1.cbe.com.et") {
      const tid = uri.searchParams.get("TID") || segments[0] || "";
      if (/^[A-Za-z0-9_-]{6,}$/.test(tid)) return tid;
    }
    if (host === "apps.cbe.com.et" || host === "apps.cbe.come.et") {
      const id = uri.searchParams.get("id");
      if (id && /^[A-Za-z0-9_&-]{6,}$/.test(id)) return id;
      const branchIndex = segments.findIndex((s) => /^branchreceipt$/i.test(s));
      if (branchIndex >= 0 && segments[branchIndex + 1] && /^[A-Za-z0-9_&-]{6,}$/.test(segments[branchIndex + 1])) {
        return segments[branchIndex + 1];
      }
    }
  } catch {}
  return null;
}

function extractLinkReference(link) {
  if (!link) return null;
  let uri;
  try {
    uri = new URL(link);
  } catch {
    return null;
  }
  const host = uri.hostname.toLowerCase();
  const isCbeHashHost = CBE_RECEIPT_HOSTS.has(host);
  const segments = uri.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  for (let i = 0; i < segments.length; i++) {
    const ft = segments[i].match(/\b((?:FT|TT|CFT|DTT)[A-Z0-9]{5,})\b/i);
    if (ft) return validReferenceValue(ft[1]);
  }
  for (const key of ["id", "reference", "trx", "TID", "tid"]) {
    const value = uri.searchParams.get(key);
    if (!value) continue;
    const ft = value.match(/\b((?:FT|TT|CFT|DTT)[A-Z0-9]{5,})\b/i);
    if (ft) return validReferenceValue(ft[1]);
    // CBE mbreciept/apps/cbepay links carry a URL hash, not the FT reference.
    if (isCbeHashHost) continue;
    const ref = validReferenceValue(value);
    if (ref) return ref;
  }
  for (let i = 0; i < segments.length; i++) {
    if (/^(?:receipt|receipts|branchreceipt|rt)$/i.test(segments[i]) && segments[i + 1]) {
      const next = segments[i + 1];
      const ft = next.match(/\b((?:FT|TT|CFT|DTT)[A-Z0-9]{5,})\b/i);
      if (ft) return validReferenceValue(ft[1]);
      if (!isCbeHashHost) {
        const ref = validReferenceValue(next);
        if (ref) return ref;
      }
    }
  }
  const pathMatch = uri.pathname.match(/\/((?:FT|TT|CFT|DTT)[A-Z0-9]{5,})/i);
  if (pathMatch) return validReferenceValue(pathMatch[1]);
  return null;
}

function linkReferenceHint(link) {
  if (!link) return null;
  try {
    const uri = new URL(link);
    const host = uri.hostname.toLowerCase();
    if (!CBE_RECEIPT_HOSTS.has(host)) return null;
    const segments = uri.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
    const raw = uri.searchParams.get("id") || uri.searchParams.get("TID") || uri.searchParams.get("tid") || segments.at(-1) || "";
    const compact = String(raw).replace(/[^A-Za-z0-9]/g, "");
    if (compact.length < 8) return null;
    return compact.slice(-8).toUpperCase();
  } catch {
    return null;
  }
}
function chooseTransactionLink(body, urls, bank, reference) {
  if (!urls.length) return null;
  const normalizedRef = String(reference || "").toLowerCase();
  let best = null;
  let bestScore = -Infinity;
  urls.forEach((url, index) => {
    let score = 0;
    let host = "";
    let pathname = "";
    try {
      const uri = new URL(url);
      host = uri.hostname.toLowerCase();
      pathname = uri.pathname.toLowerCase() + uri.search.toLowerCase();
    } catch {}
    if (isReceiptHost(url, bank)) score += 100;
    if (bank?.linkHosts?.includes(host)) score += 20;
    if (/(receipt|reciept|branchreceipt|slip|rt\/|awashpay|mbreciept|cbepay)/i.test(pathname)) score += 30;
    if (/(?:id|trx|tid|reference)=/i.test(pathname)) score += 10;
    if (normalizedRef && url.toLowerCase().includes(normalizedRef)) score += 50;
    if (BAD_LINK_HOSTS.test(host) || /feedback|customerfeedback|survey/i.test(host + pathname)) score -= 120;
    score += index * 0.01; // prefer later URLs on a tie (receipt usually comes after feedback)
    if (score > bestScore) {
      bestScore = score;
      best = url;
    }
  });
  return best && (bestScore > -50) ? best : null;
}

function inferTransactionLink(bank, reference) {
  if (!bank || !reference) return null;
  const ref = validReferenceValue(reference);
  if (!ref) return null;
  // Telebirr receipt URLs are deterministic from the 10-character transaction number.
  // Other banks send a receipt URL directly in the SMS; do not guess their URLs.
  if (bank.key === "telebirr") {
    const template =
      (bank.linkTemplates || []).find((t) => t.name === "telebirr-receipt")?.template ||
      "https://transactioninfo.ethiotelecom.et/receipt/{reference}";
    return template.replace("{reference}", encodeURIComponent(ref));
  }
  return null;
}

function parseNumber(value) {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const s = String(value).replace(/,/g, "").replace(/\s+/g, "").trim();
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

const NUMERIC_GROUP_RE = /^(?:amount|balance|serviceCharge|ServiceCharge|servicecharge|service_charge|vat|VAT|disasterFund|disasterRecovery|totalAmount|totalFees|loanAmount|remaining|fee|limit|limitAmount|overdraft|paidAmount|amount2|amount3|amount4|balance2|feeAmount|charge)$/;
const FIELD_ALIASES = {
  serviceCharge: ["serviceCharge", "ServiceCharge", "servicecharge", "service_charge"],
  fee: ["serviceCharge", "ServiceCharge", "servicecharge", "service_charge", "fee", "charge", "totalFees"],
  vat: ["vat", "VAT"],
  totalAmount: ["totalAmount", "total"],
};

function firstGroup(groups, names) {
  for (const name of names) {
    if (groups[name] != null && String(groups[name]).trim() !== "") return groups[name];
  }
  return null;
}

function buildTransaction(bank, pattern, match, message, context) {
  const rawGroups = match.groups || {};
  const fields = {};
  for (const [key, value] of Object.entries(rawGroups)) {
    if (value == null || String(value).trim() === "") continue;
    fields[key] = NUMERIC_GROUP_RE.test(key) ? parseNumber(value) : String(value).trim();
  }
  const amount = parseNumber(fields.amount);
  if (amount == null) return null;
  if ("balance" in rawGroups && rawGroups.balance != null && parseNumber(rawGroups.balance) == null) return null;

  const bankMask = bank.maskPattern || 0;
  const rawAccount = fields.account != null ? String(fields.account).trim() : null;
  let accountNumber = null;
  if (rawAccount) {
    const accountBase = rawAccount.split(/[\/\s]/)[0];
    accountNumber = bank.uniformMasking && bankMask > 0 && /^[0-9Xx*]+$/.test(accountBase) && accountBase.length >= bankMask
      ? accountBase.slice(-bankMask)
      : rawAccount;
  }
  if (pattern.hasAccount && "account" in rawGroups && !accountNumber) return null;

  let reference = firstValidReference(fields, REFERENCE_FIELD_NAMES);
  let referenceSource = reference ? "pattern" : null;
  if (!reference) {
    const bodyReference = extractReferenceFromBody(message.body);
    if (bodyReference) {
      reference = bodyReference;
      referenceSource = "body";
    }
  }
  const urls = [...(context.urls || extractUrls(message.body))];
  let link = chooseTransactionLink(message.body, urls, bank, reference);
  let linkSource = link ? "sms" : null;
  if (!reference && link) {
    const linked = validReferenceValue(extractLinkReference(link));
    if (linked) {
      reference = linked;
      referenceSource = "link";
    }
  }
  const receiptToken = link ? extractReceiptToken(link) : null;
  const receiptHash = receiptToken;
  if (link && receiptHash && reference && bank.key === "cbe") {
    const nonFt = !/^(?:FT|TT|CFT|DTT)/i.test(reference);
    const matchesHash = reference === receiptHash || receiptHash.startsWith(reference);
    if (nonFt && matchesHash) {
      // A URL hash/token is kept as the unique receipt hash, never as the transaction ID.
      reference = null;
      referenceSource = null;
    }
  }
  if (!link && bank.key === "telebirr" && reference) {
    const inferred = inferTransactionLink(bank, reference);
    if (inferred) {
      link = inferred;
      linkSource = "inferred";
      urls.push(inferred);
    }
  }
  if (reference) {
    fields.reference = reference;
    if (/^(?:FT|TT|CFT|DTT)/i.test(reference) && !fields.ftReference) fields.ftReference = reference;
  } else {
    delete fields.reference;
  }
  if (pattern.refRequired && !reference && !link) return null;
  const referenceList = extraReferenceList(fields, reference);

  let direction = String(pattern.type || "").toUpperCase();
  const directionField = String(fields.direction || fields.type || "").toLowerCase();
  if (/debit|withdraw|outward/.test(directionField)) direction = "DEBIT";
  else if (/credit|deposit|inward/.test(directionField)) direction = "CREDIT";
  direction = direction === "CREDIT" ? "credit" : "debit";

  const serviceCharge = parseNumber(firstGroup(rawGroups, FIELD_ALIASES.serviceCharge));
  const fee = parseNumber(firstGroup(rawGroups, FIELD_ALIASES.fee));
  const vat = parseNumber(firstGroup(rawGroups, FIELD_ALIASES.vat));
  const disasterRecovery = parseNumber(firstGroup(rawGroups, ["disasterRecovery", "disasterFund"]));
  const totalAmount = parseNumber(firstGroup(rawGroups, FIELD_ALIASES.totalAmount));
  const balance = parseNumber(rawGroups.balance);

  const holder = cleanPartyName(fields.holder);
  let senderName = null;
  let senderAccount = null;
  let senderBank = cleanPartyName(firstGroup(rawGroups, ["senderBank", "sourceBank"]));
  let receiverName = null;
  let receiverAccount = null;
  let receiverBank = cleanPartyName(firstGroup(rawGroups, ["receiverBank", "destinationBank", "bankName"]));

  if (direction === "credit") {
    for (const key of ["creditor", "sender", "senderName", "payer", "source", "from", "agent"]) {
      const value = cleanPartyName(fields[key]);
      if (!value) continue;
      if (looksLikeAccount(value)) {
        if (!senderAccount) senderAccount = value;
      } else if (!senderName) {
        senderName = value;
      }
    }
    senderAccount = firstAccountValue(rawGroups, ["senderAccount", "senderAccountNumber", "fromAccount", "senderPhone"]) || senderAccount;
    receiverName = holder || firstPartyName(rawGroups, ["receiver", "receiverName", "creditor", "beneficiary"]) || null;
    receiverAccount = firstAccountValue(rawGroups, ["receiverAccount", "receiverAccountNumber", "toAccount"]) || (receiverName ? (rawAccount || accountNumber) : null);
    if (!receiverBank && holder && firstGroup(rawGroups, ["receiverBank"])) receiverBank = cleanPartyName(fields.receiverBank);
  } else {
    senderName = holder || null;
    if (!senderName) {
      for (const key of ["sender", "senderName"]) {
        const value = cleanPartyName(fields[key]);
        if (value && !looksLikeAccount(value)) { senderName = value; break; }
      }
    }
    senderAccount = firstAccountValue(rawGroups, ["senderAccount", "senderAccountNumber", "fromAccount"]) || rawAccount || accountNumber || null;
    for (const key of ["receiver", "receiverName", "creditor", "merchant", "beneficiary", "name"]) {
      const value = cleanPartyName(fields[key]);
      if (!value) continue;
      if (looksLikeAccount(value)) {
        if (!receiverAccount) receiverAccount = value;
      } else if (!receiverName) {
        receiverName = value;
      }
    }
    receiverAccount = firstAccountValue(rawGroups, ["receiverAccount", "receiverAccountNumber", "toAccount", "bankAccount", "phone"]) || receiverAccount;
  }

  const description = cleanPartyName(firstGroup(rawGroups, ["description", "serviceDescription", "narrative", "note", "receiverNote"]));
  const reason = cleanPartyName(firstGroup(rawGroups, ["reason", "paymentReason", "purpose"])) || description || null;
  const note = cleanPartyName(firstGroup(rawGroups, ["receiverNote", "customerNote", "narrative", "note", "notes"])) || null;

  let counterpartyKind = null;
  let counterpartyName = null;
  let counterpartyAccount = null;
  let counterpartyBank = null;
  if (direction === "credit") {
    counterpartyKind = "creditor";
    counterpartyName = senderName;
    counterpartyAccount = senderAccount;
    counterpartyBank = senderBank;
  } else {
    counterpartyKind = "receiver";
    counterpartyName = receiverName;
    counterpartyAccount = receiverAccount;
    counterpartyBank = receiverBank;
  }

  const linkHost = link ? new URL(link).hostname.toLowerCase() : null;
  const occurredAtMs = context.occurredAtMs != null && Number.isFinite(context.occurredAtMs)
    ? context.occurredAtMs
    : Date.parse(message.date || "") || null;

  const missingDetails = [];
  if (!reference) missingDetails.push("reference");
  if (!balance && balance !== 0) missingDetails.push("balance");
  if (!accountNumber) missingDetails.push("account");
  if (!counterpartyName && !counterpartyAccount) missingDetails.push("counterparty");
  if (fee == null && serviceCharge == null) missingDetails.push("fee");
  if (!link) missingDetails.push("receiptLink");

  const counterparty = counterpartyName || counterpartyAccount
    ? { role: counterpartyKind || (direction === "credit" ? "creditor" : "receiver"), name: counterpartyName || null, account: counterpartyAccount || null, bank: counterpartyBank || null }
    : null;

  return {
    kind: "transaction",
    status: "parsed",
    category: "transaction",
    direction,
    type: direction.toUpperCase(),
    bank: { id: bank.id, key: bank.key, name: bank.name, shortName: bank.shortName },
    bankId: bank.id,
    bankKey: bank.key,
    bankName: bank.name,
    amount,
    currency: String(fields.currency || "ETB").toUpperCase(),
    balance: balance == null ? null : balance,
    currentBalance: balance == null ? null : balance,
    fee: fee == null ? serviceCharge : fee,
    serviceCharge: serviceCharge == null ? fee : serviceCharge,
    vat,
    disasterRecovery,
    totalAmount,
    loanAmount: parseNumber(rawGroups.loanAmount),
    loanId: cleanPartyName(rawGroups.loanId),
    remaining: parseNumber(rawGroups.remaining),
    account: rawAccount,
    accountNumber,
    reference,
    transactionId: reference,
    references: referenceList,
    ftReference: /^(?:FT|TT|CFT|DTT)/i.test(reference || "") ? reference : (firstValidReference(fields, ["ftReference"]) || null),
    receiptToken,
    receiptHash,
    linkReferenceHint: linkReferenceHint(link),
    referenceSource,
    counterparty,
    sender: senderName,
    senderName,
    senderAccount,
    senderBank,
    receiver: receiverName,
    receiverName,
    receiverAccount,
    receiverBank,
    creditor: direction === "credit" ? senderName : cleanPartyName(fields.creditor),
    holder,
    merchant: cleanPartyName(fields.merchant),
    paymentCategory: cleanPartyName(fields.category),
    plate: cleanPartyName(fields.plate),
    reason,
    note,
    receiverNote: note,
    description,
    date: cleanPartyName(firstGroup(rawGroups, ["date"])),
    time: cleanPartyName(firstGroup(rawGroups, ["time"])),
    occurredAt: occurredAtMs ? new Date(occurredAtMs).toISOString() : null,
    smsTimestampMs: occurredAtMs,
    link,
    transactionLink: link,
    linkSource,
    linkHost,
    links: urls,
    patternId: pattern.id,
    patternDescription: pattern.description,
    situation: pattern.situation || pattern.description,
    patternSource: pattern.source,
    fields,
    missingDetails,
    enrichmentNeeded: Boolean(link && isReceiptHost(link, bank)),
    enriched: false,
  };
}

const GENERIC_DETAIL_PATTERNS = {
  balances: [
    /(?:current|available|updated|new|account|your|reward|M-PESA|link bank|outstanding|credit)\s*(?:balance|limit|loan balance)?\s*(?:is|is\s*now|is\s*:|\:)?\s*(?:ETB|Birr|Br\.?)?\s*(-?[\d,]+(?:\.\d+)?)/gi,
    /ቀሪ\s*(?:ሂሳብ|ቀሪ)(?:ዎ)?\s*(?:ነው)?\s*[:：]?\s*([\d,]+(?:\.\d+)?)/g,
    /(?:balance|bal\.?)\s*(?:is|:)?\s*(?:ETB|Birr|Br\.?)?\s*(-?[\d,]+(?:\.\d+)?)/gi,
  ],
  amounts: [
    /(?:ETB|Birr|Br\.?|ብር)\s*([\d,]+(?:\.\d+)?)/gi,
    /([\d,]+(?:\.\d+)?)\s*(?:ETB|Birr|Br\.?|ብር)/gi,
  ],
  references: [
    /(?:Txn\s*ID|Transaction\s*(?:number|no\.?|id)|Ref(?:erence)?(?:\s*No\.?)?|Invoice\s*No\.?|Receipt\s*(?:number|no\.?)|Recharge\s*Ref|contract\s+number|የክፍያ\s*ቁጥር|የኮንትራት\s*ቁጥር)\s*[:：#-]?\s*([A-Z0-9@._-]{3,})/gi,
    /\b(FT[A-Z0-9]{6,})\b/g,
  ],
  dates: [
    /\b\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?)?\b/gi,
    /\b\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\b/g,
    /\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}\b/gi,
  ],
  phones: [/\+?251\d{9}\b|\b09\d{8}\b|\b07\d{8}\b/g],
  emails: [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi],
};

function extractGenericDetails(body) {
  const text = String(body || "");
  const collect = (regexes, numeric = false) => {
    const seen = new Set();
    const out = [];
    for (const re of regexes) {
      for (const m of text.matchAll(re)) {
        const raw = m[1] != null ? m[1] : m[0];
        const value = numeric ? parseNumber(raw) : String(raw).trim();
        if (value == null || value === "" || value === 0 && numeric) continue;
        const key = String(value);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(value);
        if (out.length >= 12) return out;
      }
    }
    return out;
  };
  const links = extractUrls(text);
  const details = {
    links,
    linkHosts: [...new Set(links.map((u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } }).filter(Boolean))],
    amounts: collect(GENERIC_DETAIL_PATTERNS.amounts, true),
    balances: collect(GENERIC_DETAIL_PATTERNS.balances, true),
    references: collect(GENERIC_DETAIL_PATTERNS.references, false).filter((v) => !/^(?:am|pm|etb|birr)$/i.test(v)),
    dates: collect(GENERIC_DETAIL_PATTERNS.dates, false),
    phones: collect(GENERIC_DETAIL_PATTERNS.phones, false),
    emails: collect(GENERIC_DETAIL_PATTERNS.emails, false),
  };
  return details;
}

function noticePatternsForBank(bankKey, catalog = getCatalog()) {
  const cacheKey = "notice:" + bankKey;
  if (!bankIndexCache.has(cacheKey)) {
    const list = catalog.noticePatterns.filter((n) => (n.bankKeys || []).includes(bankKey) || (n.bankKeys || []).includes("*"));
    bankIndexCache.set(cacheKey, list);
  }
  return bankIndexCache.get(cacheKey);
}

const TELEBIRR_NON_LEDGER_PATTERNS = [
  /\bATM\s+withdraw(?:al)?\s+secret\s+code\s+is\s+(\d{4,8})\b/i,
  /ከቴሌ\s*ብር\s+ሂሳብዎ\s+[\d,.]+\s+ብር\s+በኤ\.ቲ\.ኤም\s+ገንዘብ\s+ወጪ\s+ማድረጊያ\s+የሚስጥር\s+ቁጥርዎ\s+\d+/,
  /you\s+have\s+received\s+ETB\s+[\d,.]+\s+airtime\s+from\s+\S+[\s\S]*?transaction\s+number\s+is\s+([A-Z0-9@-]+)/i,
  /[\d,.]+\s*ብር[\s\S]*?ተሞልቶሎታል[\s\S]*?ቁጥርዎ\s+([A-Z0-9@-]+)/,
];

// Mirrors Totals SmsMessageClassifier: these notifications do not move the wallet balance.
function isTelebirrNonLedger(bank, body) {
  if (!bank || bank.key !== "telebirr") return false;
  return TELEBIRR_NON_LEDGER_PATTERNS.some((re) => re.test(body));
}

const SECRET_KEY_RE = /(pin|otp|passcode|password|secret|verificationcode|^code$)/i;

function classifyNotice(bank, body, message, catalog = getCatalog(), context = {}) {
  const patterns = noticePatternsForBank(bank.key, catalog);
  let matchedPattern = null;
  let match = null;
  for (const pattern of patterns) {
    try {
      const re = compileRegex(pattern.regex, "ims");
      const m = re.exec(body);
      if (m) {
        matchedPattern = pattern;
        match = m;
        break;
      }
    } catch {
      // Skip an invalid catalog regex; tests assert all compile.
    }
  }
  if (!matchedPattern) return null;
  const groups = match.groups || {};
  const fields = {};
  for (const [key, value] of Object.entries(groups)) {
    if (value == null || String(value).trim() === "") continue;
    if (SECRET_KEY_RE.test(key) || /(?:pin|otp|passcode|password|code)/i.test(key)) {
      fields[key] = "[redacted]";
      continue;
    }
    fields[key] = NUMERIC_GROUP_RE.test(key)
      ? parseNumber(value)
      : String(value).trim();
  }
  const generic = extractGenericDetails(body);
  const occurredAtMs = context.occurredAtMs != null && Number.isFinite(context.occurredAtMs)
    ? context.occurredAtMs
    : Date.parse(message.date || "") || null;
  const amount = parseNumber(fields.amount ?? fields.amount2 ?? fields.amount3 ?? fields.amount4 ?? generic.amounts[0]);
  const balance = parseNumber(fields.balance ?? fields.balance2 ?? fields.currentBalance ?? fields.remaining ?? fields.loanBalance ?? generic.balances[0]);
  const category = matchedPattern.category || "other_notice";
  const reference =
    firstValidReference(fields, REFERENCE_FIELD_NAMES) ||
    validReferenceValue(extractReferenceFromBody(body)) ||
    validReferenceValue(generic.references[0]) ||
    null;
  const urls = [...(context.urls || extractUrls(body))];
  let link = chooseTransactionLink(body, urls, bank, reference);
  let linkSource = link ? "sms" : null;
  const receiptToken = link ? extractReceiptToken(link) : null;
  const receiptHash = receiptToken;
  let resolvedReference = reference;
  if (!resolvedReference && link) {
    const linked = validReferenceValue(extractLinkReference(link));
    if (linked) resolvedReference = linked;
  }
  if (resolvedReference && link && receiptHash && bank.key === "cbe") {
    const nonFt = !/^(?:FT|TT|CFT|DTT)/i.test(resolvedReference);
    if (nonFt && (resolvedReference === receiptHash || receiptHash.startsWith(resolvedReference))) resolvedReference = null;
  }
  if (!link && bank.key === "telebirr" && category === "airtime_receipt" && resolvedReference) {
    const inferred = inferTransactionLink(bank, resolvedReference);
    if (inferred) {
      link = inferred;
      linkSource = "inferred";
      urls.push(inferred);
    }
  }
  if (resolvedReference) fields.reference = resolvedReference;
  else if (fields.reference != null && !validReferenceValue(fields.reference)) delete fields.reference;
  const linkHost = link ? new URL(link).hostname.toLowerCase() : null;
  const result = {
    kind: "notice",
    status: "classified",
    category,
    title: matchedPattern.title || matchedPattern.id,
    bank: { id: bank.id, key: bank.key, name: bank.name, shortName: bank.shortName },
    bankId: bank.id,
    bankKey: bank.key,
    bankName: bank.name,
    amount: amount == null ? null : amount,
    currency: "ETB",
    balance: balance == null ? null : balance,
    reference: resolvedReference == null ? null : String(resolvedReference),
    transactionId: resolvedReference == null ? null : String(resolvedReference),
    receiptToken,
    receiptHash,
    linkReferenceHint: linkReferenceHint(link),
    referenceSource: resolvedReference ? (reference ? "pattern" : (link ? "link" : null)) : null,
    direction: category === "cashback_notice" || category === "reversal_notice" ? "credit" : null,
    ledgerAffecting: false,
    fields,
    genericDetails: generic,
    link,
    transactionLink: link,
    linkSource,
    linkHost,
    links: urls,
    occurredAt: occurredAtMs ? new Date(occurredAtMs).toISOString() : null,
    smsTimestampMs: occurredAtMs,
    noticePatternId: matchedPattern.id,
    situation: category,
    enrichmentNeeded: Boolean(link && isReceiptHost(link, bank)),
    enriched: false,
  };
  return result;
}

/**
 * Parse one SMS message. Deterministic and pure.
 * @param {{sender:string, body:string, date?:number|string, id?:any}} message
 * @returns {object}
 */
function parseMessage(message) {
  const catalog = getCatalog();
  const sender = String(message?.sender ?? message?.address ?? "");
  const body = String(message?.body ?? "").trim();
  const base = {
    sender,
    messageId: message?.id ?? message?.externalId ?? null,
    smsTimestampMs: (() => {
      if (typeof message?.date === "number") return message.date;
      if (typeof message?.date === "string" && /^\d+$/.test(message.date)) return Number(message.date);
      const parsed = Date.parse(message?.date || "");
      return Number.isFinite(parsed) ? parsed : null;
    })(),
  };
  const bank = bankFromSender(sender, catalog);
  if (!bank) {
    return { ...base, matched: false, status: "ignored", reason: "unknown_sender", bank: null, kind: "ignored" };
  }
  const context = { occurredAtMs: base.smsTimestampMs, urls: extractUrls(body) };
  // Totals classifies Telebirr ATM authorization and airtime acknowledgements before debiting/crediting.
  if (isTelebirrNonLedger(bank, body)) {
    const preclassified = classifyNotice(bank, body, { ...message, body, date: base.smsTimestampMs ?? message?.date }, catalog, context);
    if (preclassified) return { ...base, matched: true, ...preclassified };
  }
  let lastError = null;
  for (const pattern of patternsForBank(bank.key, catalog)) {
    let re;
    try {
      re = compileRegex(pattern.regex, "ims");
    } catch (e) {
      lastError = e;
      continue;
    }
    const match = re.exec(body);
    if (!match) continue;
    const parsed = buildTransaction(bank, pattern, match, { ...message, body, date: base.smsTimestampMs ?? message?.date }, context);
    if (parsed) {
      return { ...base, matched: true, ...parsed };
    }
  }
  const notice = classifyNotice(bank, body, { ...message, body, date: base.smsTimestampMs ?? message?.date }, catalog, context);
  if (notice) {
    return { ...base, matched: true, ...notice };
  }
  // Guaranteed catalog fallback; should only happen with a broken catalog.
  return {
    ...base,
    matched: true,
    kind: "notice",
    status: "classified",
    category: "other_notice",
    title: "Unclassified bank message",
    bank: { id: bank.id, key: bank.key, name: bank.name, shortName: bank.shortName },
    bankId: bank.id,
    bankKey: bank.key,
    bankName: bank.name,
    amount: null,
    balance: null,
    reference: null,
    fields: {},
    genericDetails: extractGenericDetails(body),
    links: context.urls,
    link: chooseTransactionLink(body, context.urls, bank, null),
    occurredAt: base.smsTimestampMs ? new Date(base.smsTimestampMs).toISOString() : null,
    smsTimestampMs: base.smsTimestampMs,
    situation: "other_notice",
    enrichmentNeeded: false,
    enriched: false,
    error: lastError ? String(lastError.message) : undefined,
  };
}

function validateCatalog(catalog = getCatalog()) {
  const errors = [];
  const bankKeys = new Set(catalog.banks.map((b) => b.key));
  for (const p of catalog.patterns) {
    try {
      new RegExp(p.regex, "ims");
    } catch (e) {
      errors.push(`pattern ${p.id}: ${e.message}`);
    }
    if (!bankKeys.has(p.bankKey)) errors.push(`pattern ${p.id}: unknown bank ${p.bankKey}`);
  }
  for (const n of catalog.noticePatterns) {
    try {
      new RegExp(n.regex, "ims");
    } catch (e) {
      errors.push(`notice ${n.id}: ${e.message}`);
    }
  }
  return errors;
}

module.exports = {
  getCatalog,
  normalizeToken,
  resolveBank,
  parseMessage,
  extractUrls,
  extractLinkReference,
  linkReferenceHint,
  extractReferenceFromBody,
  extractGenericDetails,
  inferTransactionLink,
  isReceiptHost,
  validateCatalog,
  validReferenceValue,
};
