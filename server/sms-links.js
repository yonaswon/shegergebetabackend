// Receipt-link enrichment for Sheger Gebeta SMS sources.
// Fetches only allow-listed bank receipt hosts and extracts structured details.
const zlib = require("node:zlib");
const { getCatalog, extractLinkReference, validReferenceValue } = require("./sms-parser");

const MAX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;
const REDIRECT_LIMIT = 2;

function allowedHosts() {
  const catalog = getCatalog();
  const hosts = new Set(catalog.linkHosts || []);
  for (const bank of catalog.banks || []) for (const h of bank.linkHosts || []) hosts.add(h);
  // Feedback/survey hosts are not receipt providers.
  hosts.delete("customerfeedback.bankofabyssinia.com");
  return hosts;
}

function isAllowedHost(url) {
  try {
    const uri = new URL(url);
    if (!/^https?:$/i.test(uri.protocol)) return false;
    const host = uri.hostname.toLowerCase();
    if (!allowedHosts().has(host)) return false;
    if (/^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

function decodeEntities(text) {
  return String(text || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[\u00a0]/g, " ");
}

function stripTags(html) {
  return decodeEntities(String(html || "").replace(/<[^>]+>/g, " ")).replace(/[ \t]+/g, " ").trim();
}

function htmlTableRows(html) {
  const cleaned = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  const rows = [];
  for (const rm of cleaned.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [];
    for (const m of rm[1].matchAll(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)) {
      for (const line of stripTags(m[1]).split(/\r?\n/)) {
        const value = line.replace(/\s+/g, " ").trim();
        if (value && value !== ":" && value !== "：") cells.push(value);
      }
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function htmlPlainLines(html) {
  let text = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<head[\s\S]*?<\/head>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:tr|div|p|li|h\d|table)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  text = decodeEntities(text);
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line && line !== ":" && line !== "：");
}

function pairsFromRows(rows) {
  const fields = {};
  const looksLikeLabel = (s) => /[:：]\s*$|^[^0-9]*\b(?:invoice|payment|amount|tax|duty|fee|vat|discount|name|number|status|account|type|mode|reason|channel|note|word|period|party|balance|reference|branch|address|tel|tin|charge|total)\b/i.test(s);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.length === 1) continue;
    if (row.length === 2) {
      fields[row[0]] = row[1];
      continue;
    }
    // Multi-column tables often put labels in one row and values in the next row.
    const next = rows[i + 1];
    if (next && next.length === row.length) {
      const labelCount = row.filter(looksLikeLabel).length;
      if (labelCount >= Math.ceil(row.length / 2) && next.every((v) => v && !looksLikeLabel(v))) {
        for (let j = 0; j < row.length; j++) fields[row[j]] = next[j];
        i++;
        continue;
      }
    }
    for (let j = 0; j + 1 < row.length; j += 2) {
      if (row[j] && row[j + 1]) fields[row[j]] = row[j + 1];
    }
  }
  return fields;
}

function pairsFromLines(lines, knownLabels = []) {
  const known = new Set(knownLabels.map((x) => x.toLowerCase()));
  const isLabel = (line) => {
    const lower = line.toLowerCase().replace(/[:：]+$/g, "").trim();
    if (known.has(lower)) return true;
    return false;
  };
  const fields = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inline = line.match(/^([^:：]{2,80})[:：]\s*(.+)$/);
    if (inline) {
      fields[inline[1].trim()] = inline[2].trim();
      continue;
    }
    if (isLabel(line)) {
      const key = line.replace(/[:：]+$/g, "").trim();
      let j = i + 1;
      while (j < lines.length && (lines[j] === ":" || lines[j] === "：")) j++;
      if (j < lines.length && !isLabel(lines[j])) {
        fields[key] = lines[j];
        i = j;
      }
    }
  }
  return fields;
}

function num(value) {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const m = String(value).replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function normalizeKey(key) {
  return String(key || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^a-z0-9%/.\u1200-\u137f ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function pickField(fields, patterns, excludePatterns = []) {
  const entries = Object.entries(fields || {});
  const excludes = excludePatterns.map((p) => (p instanceof RegExp ? p : new RegExp(p, "i")));
  const usable = (v) => v != null && String(v).trim() !== "" && String(v).trim() !== "-";
  for (const pattern of patterns) {
    const re = pattern instanceof RegExp ? pattern : new RegExp(pattern, "i");
    for (const [k, v] of entries) {
      const norm = normalizeKey(k);
      if (excludes.some((rx) => rx.test(norm) || rx.test(String(k)))) continue;
      if (re.test(norm) || re.test(String(k))) {
        if (usable(v)) return String(v).trim();
      }
    }
  }
  return null;
}

const RECEIPT_AMOUNT_EXCLUDES = [/word/i, /charge/i, /fee/i, /vat/i, /tax/i, /duty/i, /balance/i, /discount/i, /limit/i];

function extractCommonReceiptDetails(fields, text, provider) {
  const get = (patterns, excludePatterns = []) => pickField(fields, patterns, excludePatterns);
  const UNIT = String.raw`(?:\s+(?:etb|birr|br))?`;
  const amountRaw =
    get([
      new RegExp(String.raw`^(?:settled|paid|transferred|transaction|transfer)\s+amount${UNIT}$`, "i"),
      new RegExp(String.raw`^amount${UNIT}$`, "i"),
      new RegExp(String.raw`^total\s+paid(?:\s+amount)?${UNIT}$`, "i"),
      new RegExp(String.raw`^total\s+amount${UNIT}$`, "i"),
      new RegExp(String.raw`^total${UNIT}$`, "i"),
    ], RECEIPT_AMOUNT_EXCLUDES) ||
    (text.match(/(?:amount|total)[^\n]{0,24}?([\d,]+(?:\.\d{2})?)/i) || [])[1];
  const ftFromText = (String(text || "").match(/\b((?:FT|TT|CFT|DTT)[A-Z0-9]{5,})\b/i) || [])[1] || null;
  const reference =
    get([
      /^(?:transaction\s+)?reference(?:\s*(?:no|number|id))?$/i,
      /^(?:transaction|txn|trx|transfer)\s*(?:id|no|number|reference)$/i,
      /^(?:payment|transfer)\s*(?:reference|ref)$/i,
      /^invoice\s*(?:no|number)$/i,
      /^receipt\s*(?:no|number)$/i,
      /^ft\s*(?:reference|ref)$/i,
      /^reference\b/i,
    ], [/original/i]) || ftFromText || null;
  const receiverName =
    get([
      /^(?:receiver|beneficiary|credited\s+party|recipient|payee)\s*name$/i,
      /^(?:receiver|beneficiary|credited\s+party|recipient|payee)$/i,
      /(?:receiver|beneficiary|credited\s+party|recipient|payee).*name/i,
    ], [/account|acct|bank|number|no\b|phone|mobile|tin/i]) ||
    get([/(?:credited\s+party|receiver|beneficiary)/i], [/account|acct|bank|number|no\b|phone|mobile|tin/i]);
  const payerName =
    get([
      /^(?:sender|payer|remitter|originator)\s*name$/i,
      /^(?:sender|payer|remitter|originator)$/i,
      /(?:sender|payer|remitter|originator).*name/i,
      /^source\s+account\s+name$/i,
    ], [/account\s*no|acct\s*no|account\s*number|phone|mobile|tin/i]) ||
    get([/(?:sender|payer|remitter|originator)/i], [/account|acct|bank|number|no\b|phone|mobile|tin|type/i]);
  const payerAccount = get([
    /^(?:sender|payer|source)s?\s*(?:account|acct)(?:\s*(?:no|number))?$/i,
    /^from\s*(?:account|acct)$/i,
  ], [/name/i]);
  const receiverAccount = get([
    /^(?:receiver|beneficiary|credited\s+party|recipient|payee)s?\s*(?:account|acct)(?:\s*(?:no|number))?$/i,
    /^to\s*(?:account|acct)$/i,
  ], [/name/i]);
  const reason =
    get([
      /^(?:(?:payment|transfer|transaction)\s+)?reason\b/i,
      /^(?:purpose|description|transaction\s+description|narration|narrative)\b/i,
      /^(?:remarks?|note)$/i,
    ], [/type|code/i]) || null;
  const receiverNote = get([/^receiver\s+note$/i, /^customer\s+note$/i, /^note$/i, /^remarks?$/i]) || null;
  const date = get([
    /^(?:transaction|payment|transfer|transferred|value)\s+date(?:\s+(?:&\s*|and\s+)?time)?$/i,
    /^date(?:\s+(?:&\s*|and\s+)?time)?$/i,
    /^time$/i,
  ], [/validity|expiry|expiration|due/i]);
  const status = get([/^(?:transaction\s+)?status$/i, /^status$/i]);
  const feeRaw = get([
    new RegExp(String.raw`^(?:(?:service|transaction)\s+)?(?:charge|fee)${UNIT}$`, "i"),
    new RegExp(String.raw`^commission(?:\s+or\s+service\s+charge)?${UNIT}$`, "i"),
  ], [/vat|total|words?/i]);
  const vatRaw = get([
    new RegExp(String.raw`^(?:\+?\s*15%\s*)?vat${UNIT}$`, "i"),
    /^(?:\+?\s*15%\s*)?vat\s+on\b/i,
  ], [/reg|registration|number|no\b|date|tin|id/i]);
  const totalRaw = get([
    new RegExp(String.raw`^total\s+paid(?:\s+amount)?${UNIT}$`, "i"),
    new RegExp(String.raw`^total\s+amount(?:\s+debited)?${UNIT}$`, "i"),
    new RegExp(String.raw`^total${UNIT}$`, "i"),
  ], [/word/i]);
  const balanceRaw = get([
    new RegExp(String.raw`^(?:(?:available|current|new|updated|account|remaining|your)\s+)?balance${UNIT}$`, "i"),
  ], [/word/i]);
  const receiverBank = get([/^(?:receiver|beneficiary)s?\s*bank(?:\s*name)?$/i, /^destination\s+bank$/i, /^bank\s*name$/i], [/code|swift|branch/i]);
  const mode = get([/^payment\s+(?:mode|channel)$/i, /^(?:mode|channel)$/i]);
  const type = get([/^transaction\s+type$/i, /^type$/i], [/account/i]);
  const words = get([/^(?:total\s+)?amount\s+in\s+words$/i, /^amount\s+in\s+word$/i]);
  return {
    reference,
    transactionId: reference,
    amount: num(amountRaw),
    currency: "ETB",
    fee: num(feeRaw),
    serviceFee: num(feeRaw),
    vat: num(vatRaw),
    totalAmount: num(totalRaw),
    balance: num(balanceRaw),
    payerName,
    senderName: payerName,
    payerAccount,
    senderAccount: payerAccount,
    receiverName,
    receiverAccount,
    receiverBank,
    date,
    status,
    reason,
    paymentReason: reason,
    receiverNote,
    narrative: reason,
    transactionType: type,
    paymentMode: mode,
    amountInWords: words,
  };
}

// ---------- PDF text extraction ----------
function extractPdfFragments(buf) {
  const fragments = [];
  let idx = 0;
  let streamNo = 0;
  while ((idx = buf.indexOf("stream", idx)) >= 0) {
    let start = idx + 6;
    while (buf[start] === 13 || buf[start] === 10 || buf[start] === 32) start++;
    const end = buf.indexOf("endstream", start);
    if (end < 0) break;
    let s = "";
    try {
      s = zlib.inflateSync(buf.subarray(start, end)).toString("latin1");
    } catch {
      s = buf.subarray(start, end).toString("latin1");
    }
    if (/BT\b[\s\S]*\bET\b/.test(s)) {
      const blocks = s.match(/BT\b[\s\S]*?\bET\b/g) || [];
      for (const b of blocks) {
        let x = 0;
        let y = 0;
        const tm = b.match(/([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+Tm/);
        if (tm) {
          x = parseFloat(tm[5]);
          y = parseFloat(tm[6]);
        }
        const td = b.match(/([-\d.]+)\s+([-\d.]+)\s+Td/);
        if (td && !tm) {
          x += parseFloat(td[1]);
          y += parseFloat(td[2]);
        }
        let text = "";
        for (const tk of b.match(/<([0-9A-Fa-f]+)>/g) || []) {
          const hex = tk.slice(1, -1);
          if (hex.length % 2) continue;
          text += Buffer.from(hex, "hex").toString("latin1");
        }
        for (const m of b.matchAll(/\((?:\\.|[^\\)])*\)/g)) {
          text += m[0].slice(1, -1).replace(/\\([()\\])/g, "$1");
        }
        text = text.replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim();
        if (text) fragments.push({ x, y, text, streamNo });
      }
    }
    streamNo++;
    idx = end + 9;
  }
  return fragments;
}

function layoutRowsFromFragments(fragments) {
  const sorted = [...fragments].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const f of sorted) {
    let row = rows.find((r) => Math.abs(r.y - f.y) < 3 && r.streamNo === f.streamNo);
    if (!row) {
      row = { y: f.y, streamNo: f.streamNo, items: [] };
      rows.push(row);
    }
    row.items.push(f);
  }
  rows.sort((a, b) => a.streamNo - b.streamNo || b.y - a.y);
  return rows.map((r) => {
    const items = r.items.sort((a, b) => a.x - b.x);
    const cells = [];
    for (const item of items) {
      if (cells.length && /^[\s:：]+$/.test(item.text)) {
        cells[cells.length - 1] += item.text;
      } else {
        cells.push(item.text);
      }
    }
    return cells.map((c) => c.replace(/\s+/g, " ").trim()).filter(Boolean);
  }).filter((cells) => cells.length);
}

function pdfPlainText(rows) {
  return rows.map((cells) => cells.join(" | ")).join("\n");
}

function parseCbeReceiptPdf(buf) {
  const fragments = extractPdfFragments(buf);
  const rows = layoutRowsFromFragments(fragments);
  const text = pdfPlainText(rows);
  const fields = {};
  const addPairs = (cells) => {
    if (cells.length < 2) return;
    if (cells.length === 2) {
      const label = cells[0].replace(/[:：]+\s*$/, "").trim();
      if (label && label.length < 90) fields[label] = cells[1].trim();
      return;
    }
    // CBE receipts draw two label/value columns per row.
    for (let i = 0; i + 1 < cells.length; i += 2) {
      const label = cells[i].replace(/[:：]+\s*$/, "").trim();
      const value = cells[i + 1].trim();
      if (label && value && label.length < 90) fields[label] = value;
    }
  };
  for (const cells of rows) addPairs(cells);
  // Receiver name/value can continue on the next row when the PDF wraps text.
  let receiverName = pickField(fields, [/^receiver$/i]);
  if (receiverName) {
    const rowIdx = rows.findIndex((c) => /^receiver$/i.test(c[0]));
    let cursor = rowIdx + 1;
    while (cursor < rows.length && rows[cursor].length === 1 && !/^(?:account|payment|reference|reason|transferred|commission|15%|total|amount|vat|tin|branch)\b/i.test(rows[cursor][0])) {
      const cont = rows[cursor][0];
      if (/ As per Customer Request/i.test(receiverName)) break;
      receiverName += " " + cont;
      cursor++;
    }
  }
  // Collect Account rows in document order: first payer, second receiver.
  const accountRows = rows.filter((c) => /^account$/i.test(c[0]) && c[1]).map((c) => c[1]);
  const payerName = pickField(fields, [/^payer$/i]);
  const reference = pickField(fields, [/^reference no/i, /vat receipt no/i]) || (text.match(/\bFT[A-Z0-9]{6,}\b/) || [])[0] || null;
  const transferredRaw = pickField(fields, [/transferred amount/i, /^amount$/i]);
  const feeRaw = pickField(fields, [/commission or service charge/i, /service charge/i]);
  const vatRaw = pickField(fields, [/15% vat on commission/i, /^vat$/i]);
  const totalRaw = pickField(fields, [/total amount debited/i, /^total/i]);
  let receiverNote = null;
  if (receiverName) {
    const split = receiverName.split(/\s+As per Customer Request\s*/i);
    if (split.length > 1) {
      receiverName = split[0].trim();
      receiverNote = ("As per Customer Request " + split.slice(1).join(" ")).trim();
    }
  }
  fields["Payer Account"] = accountRows[0] || null;
  fields["Receiver Account"] = accountRows[1] || null;
  const serviceDescription = pickField(fields, [/reason.*type/i, /reason/i]);
  const details = {
    provider: "cbe",
    bankKey: "cbe",
    bankName: "Commercial Bank of Ethiopia",
    receiptType: "branch_receipt",
    reference,
    transactionId: reference,
    customerName: pickField(fields, [/^customer name/i]),
    branch: pickField(fields, [/^branch$/i]),
    senderName: payerName,
    payerName,
    senderAccount: accountRows[0] || null,
    payerAccount: accountRows[0] || null,
    receiverName: receiverName || null,
    receiverAccount: accountRows[1] || null,
    receiverNote,
    date: pickField(fields, [/payment date/i]),
    amount: num(transferredRaw),
    fee: num(feeRaw),
    serviceFee: num(feeRaw),
    vat: num(vatRaw),
    totalAmount: num(totalRaw),
    amountInWords: pickField(fields, [/amount in word/i]),
    serviceDescription,
    reason: serviceDescription,
    paymentReason: serviceDescription,
    narrative: serviceDescription,
    currency: "ETB",
    fields,
  };
  return {
    status: details.amount != null || details.reference ? "ok" : "parse_failed",
    provider: "cbe",
    details,
    rawText: text.slice(0, 4000),
  };
}

function parseMpesaReceiptPdf(buf) {
  const fragments = extractPdfFragments(buf);
  const rows = layoutRowsFromFragments(fragments);
  const text = pdfPlainText(rows);
  const all = rows.map((cells) => cells.join(" ")).join("\n");
  const getAfterLabel = (labelPattern) => {
    const re = new RegExp(labelPattern + String.raw`\s*(?:\|\s*)?([^\n|]+)`, "i");
    const m = all.match(re);
    return m ? m[1].trim() : null;
  };
  // Many values sit in the same layout row after the label; use row-aware extraction too.
  const rowValue = (labelRe) => {
    for (const cells of rows) {
      for (let i = 0; i < cells.length; i++) {
        if (labelRe.test(cells[i])) {
          const rest = cells.slice(i + 1).map((x) => x.trim()).filter((x) => x && x !== ":");
          if (rest.length) return rest.join(" ");
        }
      }
    }
    return null;
  };
  const transactionId = (rowValue(/\/\s*TRANSACTION ID/i) || getAfterLabel("TRANSACTION ID") || "").match(/[A-Z0-9]{6,}/)?.[0] || null;
  const receiptFromText = (text.match(/\b[A-Z0-9]{10,16}\b/g) || []).find((x) => x !== transactionId && /^S[A-Z0-9]+$/.test(x));
  let receiptNo = rowValue(/\/\s*RECEIPT NO/i) || getAfterLabel("RECEIPT NO");
  const receiptFromRow = receiptFromText || (receiptNo && receiptNo.match(/\bS[A-Z0-9]{8,}\b/)?.[0]);
  if (!receiptFromRow) {
    // Also look on the line following RECEIPT NO (three-column PDF row).
    const m = all.match(/\/\s*RECEIPT NO[\s\S]{0,140}?\b(S[A-Z0-9]{8,})\b/);
    if (m) receiptNo = m[1];
    else if (!receiptNo || /[\/|]/.test(receiptNo) || /Þ|«/.test(receiptNo)) receiptNo = null;
  } else receiptNo = receiptFromRow;
  const date = (text.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/) || [])[0] || (() => {
    const raw = rowValue(/\/\s*PAYMENT DATE/i) || getAfterLabel("PAYMENT DATE");
    return raw && /\d{1,4}[\/-]\d{1,2}[\/-]\d{1,4}/.test(raw) ? raw : null;
  })();
  const totalRaw = rowValue(/\/\s*TOTAL$/i) || getAfterLabel("TOTAL");
  const serviceFeeRaw = rowValue(/\/\s*SERVICE FEE/i) || getAfterLabel("SERVICE FEE");
  const vatRaw = rowValue(/\/\s*\+\s*15%\s*VAT/i) || getAfterLabel("\\+ 15% VAT");
  const plan = (all.match(/\b\d{9,12}_[^\n|]+/) || [])[0] || null;
  const details = {
    provider: "mpesa",
    bankKey: "mpesa",
    bankName: "M-PESA",
    receiptType: "mpesa_receipt",
    reference: transactionId || null,
    receiptNo,
    transactionId: transactionId || null,
    payerName: rowValue(/\/\s*PAYER NAME/i) || getAfterLabel("PAYER NAME"),
    payerPhone: rowValue(/\/\s*PAYER PHONE NUMBER/i) || getAfterLabel("PAYER PHONE NUMBER"),
    payerTin: rowValue(/\/\s*PAYER TIN NO/i) || getAfterLabel("PAYER TIN NO"),
    receiverName: rowValue(/\/\s*RECEIVER BUSINESS NAME/i) || getAfterLabel("RECEIVER BUSINESS NAME"),
    receiverNumber: rowValue(/\/\s*RECEIVER BUSINESS NUMBER/i) || getAfterLabel("RECEIVER BUSINESS NUMBER"),
    account: (all.match(/M-PESA\s+[A-Za-z ]*Account/i) || [])[0] || null,
    date,
    serviceFee: num(serviceFeeRaw),
    vat: num(vatRaw),
    totalAmount: num(totalRaw),
    amount: num(totalRaw),
    totalInWords: rowValue(/\/\s*TOTAL AMOUNT IN WORDS/i) || getAfterLabel("TOTAL AMOUNT IN WORDS"),
    transactionType: rowValue(/\/\s*TRANSACTION TYPE/i) || getAfterLabel("TRANSACTION TYPE"),
    paymentChannel: rowValue(/\/\s*PAYMENT CHANNEL/i) || getAfterLabel("PAYMENT CHANNEL"),
    paymentReason: rowValue(/\/\s*PAYMENT REASON/i) || getAfterLabel("PAYMENT REASON"),
    validityPeriod: rowValue(/\/\s*VALIDITY PERIOD/i) || getAfterLabel("VALIDITY PERIOD"),
    plan,
    currency: "ETB",
  };
  // Fill missing reason from the plan text when the receipt prints '- - -'.
  if ((!details.paymentReason || /^[-\s]+$/.test(details.paymentReason)) && plan) details.paymentReason = plan;
  return {
    status: details.amount != null || details.reference ? "ok" : "parse_failed",
    provider: "mpesa",
    details,
    rawText: text.slice(0, 4000),
  };
}

function fieldsFromPdfRows(rows) {
  const fields = {};
  const addPairs = (cells) => {
    if (!cells || cells.length < 2) return;
    if (cells.length === 2) {
      const label = cells[0].replace(/[:：]+\s*$/, "").trim();
      if (label && label.length < 90) fields[label] = cells[1].trim();
      return;
    }
    for (let i = 0; i + 1 < cells.length; i += 2) {
      const label = cells[i].replace(/[:：]+\s*$/, "").trim();
      const value = cells[i + 1].trim();
      if (label && value && label.length < 90) fields[label] = value;
    }
  };
  for (const cells of rows) addPairs(cells);
  return fields;
}

function parseGenericPdf(buf, provider = "generic_pdf") {
  const fragments = extractPdfFragments(buf);
  const rows = layoutRowsFromFragments(fragments);
  const text = pdfPlainText(rows);
  const fields = fieldsFromPdfRows(rows);
  const common = extractCommonReceiptDetails(fields, text, provider);
  const ref = common.reference || (text.match(/\b(?:FT|TT|CFT|DTT)[A-Z0-9]{5,}\b/) || [])[0] || null;
  const amountMatch = text.match(/(?:amount|total|debited|credited)[^\n]{0,40}?([\d,]+(?:\.\d{2})?)\s*(?:ETB|Birr|Br)?/i);
  const amount = common.amount != null ? common.amount : num(amountMatch?.[1]);
  return {
    status: amount != null || ref ? "ok" : "parse_failed",
    provider,
    details: {
      ...common,
      provider,
      reference: ref,
      transactionId: ref,
      amount,
      currency: common.currency || "ETB",
      fields: { ...fields, lines: rows.slice(0, 80).map((r) => r.join(" | ")) },
    },
    rawText: text.slice(0, 4000),
  };
}

// ---------- HTML receipt parsers ----------
function parseAwashHtml(html) {
  const rows = htmlTableRows(html);
  const fields = pairsFromRows(rows);
  const lines = htmlPlainLines(html);
  for (const [k, v] of Object.entries(pairsFromLines(lines))) if (!fields[k]) fields[k] = v;
  const get = (...names) => {
    for (const n of names) {
      const hit = pickField(fields, [new RegExp("^" + n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", "i")]);
      if (hit != null) return hit;
    }
    return null;
  };
  const common = extractCommonReceiptDetails(fields, lines.join("\n"), "awash");
  const statusOk = !/not\s+correct|invalid|failed|expired/i.test(html.slice(0, 3000));
  const amount = num(get("Amount")) ?? common.amount;
  const senderName = get("Sender Name", "Customer Name") || common.payerName || common.senderName;
  const receiverName = get("Receiver Name") || common.receiverName;
  const reason = get("Reason") || common.reason;
  const details = {
    provider: "awash",
    bankKey: "awash",
    bankName: "Awash Bank",
    receiptType: "awash_receipt",
    reference: get("Transaction ID", "Transaction ID:") || common.reference,
    transactionId: get("Transaction ID", "Transaction ID:") || common.reference,
    date: get("Transaction Date") || common.date,
    transactionType: get("Transaction Type") || common.transactionType,
    amount,
    currency: "ETB",
    fee: num(get("Charge", "Service Charge")) ?? common.fee,
    serviceFee: num(get("Charge", "Service Charge")) ?? common.fee,
    vat: num(get("VAT")) ?? common.vat,
    edrrf: num(get("EDRRF Contribution")),
    senderName,
    payerName: senderName,
    senderAccount: get("Sender Account", "Account No") || common.payerAccount,
    payerAccount: get("Sender Account", "Account No") || common.payerAccount,
    receiverName,
    receiverAccount: get("Receiver Account") || common.receiverAccount,
    receiverBank: common.receiverBank,
    branch: get("Branch"),
    reason,
    paymentReason: reason,
    receiverNote: common.receiverNote,
    narrative: reason,
    companyName: get("Company Name"),
    fields,
  };
  return { status: statusOk && (amount != null || details.reference) ? "ok" : "parse_failed", provider: "awash", details };
}

function parseTelebirrHtml(html) {
  if (/This request is not correct/i.test(html)) {
    return { status: "invalid_or_expired", provider: "telebirr", details: { reason: "This request is not correct" } };
  }
  const rows = htmlTableRows(html);
  const fields = pairsFromRows(rows);
  const get = (patterns) => pickField(fields, patterns);
  const invoiceNo = get([/invoice no/i, /የክፍያ ቁጥር/i]);
  const settled = get([/settled amount/i, /የተከፈለው መጠን/i]);
  const total = get([/total paid amount/i, /ጠቅላላ የተከፈለ/i]) || settled;
  const serviceFee = get([/(?:^|\/)\s*service\s+fee\s*$/i, /service fee$/i]);
  const vat = get([/(?:^|\/)\s*15%\s/i, /^15%.*vat/i]);
  const serviceFeeVat = get([/service\s+fee\s+vat/i]);
  const paymentReason = get([/payment reason/i]) || null;
  const customerNote = get([/customer note/i]) || null;
  const details = {
    provider: "telebirr",
    bankKey: "telebirr",
    bankName: "telebirr (Ethio telecom)",
    receiptType: "telebirr_receipt",
    reference: invoiceNo || null,
    transactionId: invoiceNo || null,
    invoiceNo: invoiceNo || null,
    status: get([/transaction status/i, /የክፍያው ሁኔታ/i]) || null,
    payerName: get([/payer name/i, /የከፋይ ስም/i]),
    senderName: get([/payer name/i, /የከፋይ ስም/i]),
    payerAccount: get([/payer telebirr no/i, /የከፋይ ቴሌብር ቁ/i]),
    payerAccountType: get([/payer account type/i, /የከፋይ አካውንት አይነት/i]),
    receiverName: get([/credited party name/i, /የገንዘብ ተቀባይ ስም/i]),
    receiverAccount: get([/credited party account no/i, /የገንዘብ ተቀባይ ቴሌብር ቁ/i]),
    airtimeFor: get([/airtime\/package purchased for/i, /የአየር ሰአት.*የተገዛለት/i]) || null,
    date: get([/payment date/i, /የክፍያ ቀን/i]),
    amount: num(settled),
    totalAmount: num(total),
    serviceFee: num(serviceFee),
    vat: num(vat),
    exciseTax: num(get([/excise tax/i])),
    stampDuty: num(get([/stamp duty/i])),
    discount: num(get([/discount amount/i])),
    serviceFeeVat: num(serviceFeeVat),
    amountInWords: get([/total amount in word/i]) || null,
    paymentMode: get([/payment mode/i]) || null,
    paymentReason,
    reason: paymentReason,
    narrative: paymentReason,
    paymentChannel: get([/payment channel/i]) || null,
    customerNote,
    receiverNote: customerNote,
    currency: "ETB",
    fields,
  };
  const ok = details.amount != null || details.reference;
  return { status: ok ? "ok" : "parse_failed", provider: "telebirr", details };
}

function parseBoaSlipJson(payload) {
  if (!payload || !Array.isArray(payload.body) || !payload.body.length) {
    return { status: "invalid_or_expired", provider: "boa", details: { reason: "No slip details returned" } };
  }
  const row = payload.body[0];
  const reference = row["Transaction Reference"] || row["Reference"] || row["Transaction ID"] || row["Txn Ref"] || null;
  const payerName = row["Payer's Name"] || row["Payer Name"] || row["Source Account Name"] || null;
  const narrative = row["Narrative"] || row["Reason"] || row["Remarks"] || null;
  const details = {
    provider: "boa",
    bankKey: "boa",
    bankName: "Bank of Abyssinia",
    receiptType: "boa_slip",
    reference,
    transactionId: reference,
    date: row["Transaction Date"] || null,
    transactionType: row["Transaction Type"] || null,
    amount: num(row["Transferred Amount"]),
    currency: row.currency || "ETB",
    fee: num(row["Service Charge"]),
    serviceFee: num(row["Service Charge"]),
    vat: num(row["VAT (15%)"]),
    totalAmount: num(row["Total Amount including VAT"]),
    payerName,
    senderName: payerName,
    payerAccount: row["Source Account"] || null,
    senderAccount: row["Source Account"] || null,
    receiverName: row["Receiver's Name"] || row["Receiver Name"] || row["Beneficiary Name"] || null,
    receiverAccount: row["Receiver's Account"] || row["Receiver Account"] || null,
    narrative,
    reason: narrative,
    paymentReason: narrative,
    receiverNote: row["Note"] || null,
    address: row["Address"] || null,
    receiverBank: row["Bank name"] || row["Receiver Bank"] || null,
    amountInWords: row["Transferred Amount in word"] || null,
    tel: row["Tel."] || null,
    fields: row,
  };
  return { status: details.amount != null || details.reference ? "ok" : "parse_failed", provider: "boa", details };
}

function parseGenericHtml(html, provider) {
  if (/not\s+correct|receipt\s+link\s+is\s+not\s+correct|invalid\s+link|expired/i.test(html.slice(0, 4000))) {
    return { status: "invalid_or_expired", provider, details: { reason: "Receipt page reported invalid/expired link" } };
  }
  const rows = htmlTableRows(html);
  const fields = pairsFromRows(rows);
  const lines = htmlPlainLines(html);
  for (const [k, v] of Object.entries(pairsFromLines(lines))) if (!fields[k]) fields[k] = v;
  const get = (patterns, excludes = []) => pickField(fields, patterns, excludes);
  const text = lines.join("\n");
  const common = extractCommonReceiptDetails(fields, text, provider);
  const bankKey = provider === "cbe_mbreciept" ? "cbe" : provider === "cbe_birr" ? "cbe_birr" : provider;
  const details = {
    provider,
    bankKey,
    reference:
      common.reference ||
      get([/^(?:transaction\s+)?reference\b/i, /^(?:transaction|txn|trx)\s*(?:id|no|number)$/i, /^invoice\s*(?:no|number)$/i]) ||
      (text.match(/\b((?:FT|TT|CFT|DTT)[A-Z0-9]{5,})\b/i) || [])[1] ||
      null,
    transactionId:
      common.reference ||
      get([/^(?:transaction\s+)?reference\b/i, /^(?:transaction|txn|trx)\s*(?:id|no|number)$/i, /^invoice\s*(?:no|number)$/i]) ||
      (text.match(/\b((?:FT|TT|CFT|DTT)[A-Z0-9]{5,})\b/i) || [])[1] ||
      null,
    amount: common.amount ?? num(get([/amount/i, /total/i], RECEIPT_AMOUNT_EXCLUDES)),
    currency: common.currency || "ETB",
    fee: common.fee,
    serviceFee: common.serviceFee,
    vat: common.vat,
    totalAmount: common.totalAmount,
    balance: common.balance,
    payerName: common.payerName,
    senderName: common.payerName,
    payerAccount: common.payerAccount,
    senderAccount: common.payerAccount,
    receiverName: common.receiverName,
    receiverAccount: common.receiverAccount,
    receiverBank: common.receiverBank,
    date: common.date,
    status: common.status,
    narrative: common.reason,
    reason: common.reason,
    paymentReason: common.paymentReason,
    receiverNote: common.receiverNote,
    transactionType: common.transactionType,
    paymentMode: common.paymentMode,
    amountInWords: common.amountInWords,
    fields,
  };
  return {
    status: details.amount != null || details.reference ? "ok" : (Object.keys(fields).length ? "parse_failed" : "invalid_or_expired"),
    provider,
    details,
    rawText: text.slice(0, 4000),
  };
}

async function fetchWithAllowlist(startUrl) {
  let url = startUrl;
  for (let hop = 0; hop <= REDIRECT_LIMIT; hop++) {
    if (!isAllowedHost(url)) {
      return { error: "blocked_host", message: "Receipt host is not allow-listed", url };
    }
    let res;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      res = await fetch(url, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36",
          Accept: "text/html,application/json,application/pdf;q=0.9,*/*;q=0.8",
        },
      });
    } catch (e) {
      const cause = e?.cause?.code || e?.cause?.message || "";
      return { error: "network_error", message: (e?.name === "AbortError" ? "Request timed out" : e.message) + (cause ? " (" + cause + ")" : ""), url };
    } finally {
      clearTimeout(timer);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) return { error: "http_error", status: res.status, message: "Redirect without Location", url };
      const next = new URL(loc, url).href;
      if (!isAllowedHost(next)) return { error: "blocked_redirect", message: "Redirect left allow-listed receipt hosts", url: next };
      url = next;
      continue;
    }
    const length = Number(res.headers.get("content-length") || 0);
    if (length > MAX_BYTES) return { error: "response_too_large", status: res.status, url };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) return { error: "response_too_large", status: res.status, url };
    return { url, status: res.status, headers: res.headers, buf, contentType: res.headers.get("content-type") || "" };
  }
  return { error: "too_many_redirects", url };
}

async function enrichUrl(rawUrl) {
  const url = String(rawUrl || "").trim();
  const fetchedAt = new Date().toISOString();
  if (!url) return { status: "unsupported", url, fetchedAt, details: { reason: "No URL" } };
  let uri;
  try {
    uri = new URL(url);
  } catch {
    return { status: "unsupported", url, fetchedAt, details: { reason: "Invalid URL" } };
  }
  if (!isAllowedHost(url)) {
    return { status: "unsupported", url, fetchedAt, details: { reason: "Host is not an allow-listed bank receipt host" } };
  }
  const host = uri.hostname.toLowerCase();
  const fetched = await fetchWithAllowlist(url);
  if (fetched.error) {
    return {
      status: fetched.error === "network_error" ? "network_error" : fetched.error === "blocked_host" || fetched.error === "blocked_redirect" ? "blocked" : fetched.error === "response_too_large" ? "too_large" : "http_error",
      url,
      finalUrl: fetched.url || url,
      httpStatus: fetched.status || null,
      fetchedAt,
      error: fetched.message || fetched.error,
      details: { reason: fetched.message || fetched.error, errorCode: fetched.error },
    };
  }
  if (fetched.status >= 400) {
    return { status: "http_error", url, finalUrl: fetched.url, httpStatus: fetched.status, contentType: fetched.contentType, fetchedAt, error: "HTTP " + fetched.status, details: { httpStatus: fetched.status } };
  }
  const buf = fetched.buf;
  const contentType = fetched.contentType.toLowerCase();
  const isPdf = contentType.includes("pdf") || buf.subarray(0, 5).toString("latin1") === "%PDF-";
  const text = isPdf ? "" : buf.toString("utf8");

  try {
    let parsed;
    if (host === "awashpay.awashbank.com") {
      parsed = parseAwashHtml(text);
    } else if (host === "transactioninfo.ethiotelecom.et") {
      parsed = isPdf ? parseGenericPdf(buf, "telebirr") : parseTelebirrHtml(text);
    } else if (host === "cs.bankofabyssinia.com") {
      const trx = uri.searchParams.get("trx");
      if (!trx) {
        parsed = { status: "invalid_or_expired", provider: "boa", details: { reason: "Missing trx parameter" } };
      } else {
        const apiUrl = "https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=" + encodeURIComponent(trx);
        const api = await fetchWithAllowlist(apiUrl);
        if (api.error) {
          return { status: api.error === "network_error" ? "network_error" : "http_error", url, fetchedAt, error: api.message, details: { reason: api.message } };
        }
        if (api.status >= 400) return { status: "http_error", url, httpStatus: api.status, fetchedAt, error: "BOA API HTTP " + api.status, details: { httpStatus: api.status } };
        let payload = null;
        try { payload = JSON.parse(api.buf.toString("utf8")); } catch {}
        parsed = parseBoaSlipJson(payload);
      }
    } else if (host === "apps.cbe.com.et" || host === "apps.cbe.come.et") {
      if (isPdf) {
        parsed = parseCbeReceiptPdf(buf);
      } else {
        const tryJson = (() => { try { return JSON.parse(text); } catch { return null; } })();
        if (tryJson && tryJson.status === "failed") {
          parsed = { status: "invalid_or_expired", provider: "cbe", details: { reason: tryJson.message || "Receipt link is not correct" } };
        } else {
          parsed = parseGenericHtml(text, "cbe");
        }
      }
    } else if (host === "m-pesabusiness.safaricom.et") {
      const pathMatch = uri.pathname.match(/\/receipt\/([^/]+)/i);
      if (!pathMatch) {
        parsed = { status: "invalid_or_expired", provider: "mpesa", details: { reason: "Missing receipt id" } };
      } else {
        const trxNo = decodeURIComponent(pathMatch[1]).replace(/[.,;:)]+$/, "");
        const apiUrl = "https://m-pesabusiness.safaricom.et/api/receipt/getReceipt?trxNo=" + encodeURIComponent(trxNo);
        const api = await fetchWithAllowlist(apiUrl);
        if (api.error) return { status: api.error === "network_error" ? "network_error" : "http_error", url, fetchedAt, error: api.message, details: { reason: api.message } };
        if (api.status >= 400) return { status: "http_error", url, httpStatus: api.status, fetchedAt, error: "M-PESA API HTTP " + api.status, details: { httpStatus: api.status } };
        let payload = null;
        try { payload = JSON.parse(api.buf.toString("utf8")); } catch {}
        if (!payload || String(payload.responseCode) !== "0" || !payload.base64Data) {
          parsed = { status: "invalid_or_expired", provider: "mpesa", details: { reason: payload?.responseDescription || "Receipt not available" } };
        } else {
          const pdf = Buffer.from(payload.base64Data, "base64");
          parsed = parseMpesaReceiptPdf(pdf);
          parsed.urlReceipt = trxNo;
        }
      }
    } else if (host === "mbreciept.cbe.com.et") {
      parsed = isPdf ? parseCbeReceiptPdf(buf) : parseGenericHtml(text, "cbe_mbreciept");
      if (parsed.details && !parsed.details.reference) {
        const token = decodeURIComponent(uri.pathname.split("/").filter(Boolean)[0] || "");
        if (/^[A-Za-z0-9_-]{6,}$/.test(token)) parsed.details.reference = token;
      }
      if (!isPdf && parsed.details) parsed.details.bankKey = "cbe";
    } else if (host === "cbepay1.cbe.com.et") {
      parsed = isPdf ? parseCbeReceiptPdf(buf) : parseGenericHtml(text, "cbe_birr");
      if (parsed.details && !parsed.details.reference) parsed.details.reference = uri.searchParams.get("TID") || null;
    } else if (host === "receipt.dashensuperapp.com" || host === "share.zemenbank.com" || host === "dashboard.zemenbank.com") {
      if (isPdf) parsed = parseGenericPdf(buf, host.includes("dashen") ? "dashen" : "zemen");
      else parsed = parseGenericHtml(text, host.includes("dashen") ? "dashen" : "zemen");
    } else {
      if (isPdf) parsed = parseGenericPdf(buf);
      else parsed = parseGenericHtml(text, "generic");
    }
    if (parsed && parsed.status === "ok" && parsed.details) {
      if (parsed.details.reference) parsed.details.reference = validReferenceValue(parsed.details.reference) || parsed.details.reference;
      if (parsed.details.transactionId) parsed.details.transactionId = validReferenceValue(parsed.details.transactionId) || parsed.details.transactionId;
      if (!parsed.details.reference) {
        const linkedRef = extractLinkReference(url);
        if (linkedRef && /^(?:FT|TT|CFT|DTT)/i.test(linkedRef)) parsed.details.reference = linkedRef;
      }
      if (!parsed.details.transactionId && parsed.details.reference) parsed.details.transactionId = parsed.details.reference;
      if (!parsed.details.bankKey) parsed.details.bankKey = parsed.provider === "cbe_mbreciept" ? "cbe" : parsed.provider === "cbe_birr" ? "cbe_birr" : parsed.provider;
      if (!parsed.details.bankName) {
        const catalog = getCatalog();
        const bank = (catalog.banks || []).find((b) => b.key === parsed.details.bankKey);
        if (bank) parsed.details.bankName = bank.name;
      }
    }
    return {
      ...parsed,
      url,
      finalUrl: fetched.url,
      httpStatus: fetched.status,
      contentType,
      fetchedAt,
      bytes: buf.length,
    };
  } catch (e) {
    return { status: "parse_failed", url, finalUrl: fetched.url, httpStatus: fetched.status, contentType, fetchedAt, error: e.message, details: { reason: "Parser error: " + e.message } };
  }
}

module.exports = {
  allowedHosts,
  isAllowedHost,
  enrichUrl,
  extractPdfFragments,
  layoutRowsFromFragments,
  parseCbeReceiptPdf,
  parseMpesaReceiptPdf,
  parseTelebirrHtml,
  parseAwashHtml,
  parseBoaSlipJson,
  parseGenericHtml,
  parseGenericPdf,
  extractCommonReceiptDetails,
  // exported for offline tests with saved fixtures
  _htmlTableRows: htmlTableRows,
  _htmlPlainLines: htmlPlainLines,
};
